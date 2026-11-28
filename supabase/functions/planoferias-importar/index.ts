/* ============================================================
   PlanoFerias — Edge Function "planoferias-importar"
   ------------------------------------------------------------
   Recebe documentos (capturas de ecrã, PDF, CSV/TXT) + a lista de
   movimentos já registados na app e pede a uma IA que proponha o
   que criar/corrigir. NÃO escreve nada nas tabelas da app: devolve
   propostas e é a app (js/app.js) que as mostra para revisão e só
   grava as que o utilizador aprovar.

   Dois motores, escolhidos pelo utilizador em cada importação
   (`motor` no pedido):
   - "gemini" (por omissão) — mesma estratégia das funções irmãs
     (sugerir-vinho, ...): GEMINI_MODEL se estiver definido, depois o
     ponteiro "gemini-flash-latest", outros flash descobertos na API e,
     em último caso, "gemini-flash-lite-latest". Só ponteiros/descoberta,
     nunca nomes de versão fixos (a Google reforma-os).
   - "claude" — Claude Haiku 5.5, com structured outputs (o JSON vem
     garantido pelo schema).

   Segurança:
   - Só os 2 membros do PlanoFerias podem chamar (verifica-se
     planoferias.is_member() com o JWT do próprio utilizador — o
     projeto Supabase é partilhado com outras apps, por isso um JWT
     válido não chega).
   - As chaves vivem nos segredos GEMINI_API_KEY / ANTHROPIC_API_KEY das
     Edge Functions (os mesmos das outras apps do projeto).
   - O prompt de sistema é montado aqui; o cliente só manda dados.

   Registo: cada análise (ok ou erro) fica em `ia_uso.registos`, o
   registo central de acessos à IA partilhado pelas apps do projeto
   (painel AI-API-Control): uma linha por chamada, de UMA conta (google
   ou anthropic, que o painel tira do `modelo`), com a `funcionalidade`
   = alvo ("conta" / "penas"). Nunca deita a resposta abaixo por falhar.

   Deploy: ver db/README.md (secção "Importação com IA").
   ============================================================ */

import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

const GAPI = "https://generativelanguage.googleapis.com/v1beta";
// Teto POSITIVO de raciocínio — nunca ilimitado (dava "200 vazio" nas
// funções irmãs). Emparelhar previsões com movimentos reais pede algum.
const THINKING_BUDGET = 4096;
const CLAUDE_MODELO = "claude-haiku-5-5";
// O Haiku é rápido e barato: "high" dá-lhe folga para emparelhar bem sem
// se aproximar do limite de tempo.
const CLAUDE_EFFORT = "high" as const;
// Limite de 150 s das Edge Functions (plano grátis): deixa margem para responder.
const PRAZO_MS = 135_000;
const MAX_FICHEIROS = 10;
const MAX_CARACTERES_FICHEIROS = 18_000_000; // base64; o Gemini aceita até ~20 MB por pedido

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

class ErroAnalise extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

/* ---------- pedido (vindo da app) ---------- */

const Pedido = z.object({
  alvo: z.enum(["conta", "penas"]),
  motor: z.enum(["gemini", "claude"]).default("gemini"),
  hoje: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  quem_importa: z.string().max(40),
  notas: z.string().max(4000).default(""),
  saldo_app_hoje: z.number().nullable().optional(),
  existentes: z.array(z.record(z.string(), z.unknown())).max(3000),
  ficheiros: z.array(z.object({
    nome: z.string().max(200),
    tipo: z.enum(["image/jpeg", "image/png", "image/webp", "image/gif", "application/pdf", "text/plain"]),
    dados: z.string().min(1),
  })).min(1).max(MAX_FICHEIROS),
});
type Pedido = z.infer<typeof Pedido>;

/* ---------- resposta (schema do structured output do Claude; o Gemini
   recebe a mesma forma descrita no prompt e passa por normalizar()) ---------- */

const camposComuns = {
  origem: z.string().describe("A linha do documento tal como aparece (abreviada)"),
  acao: z.enum(["criar", "corrigir", "ok"]),
  ref_id: z.string().nullable().describe("id do registo existente (corrigir/ok); null em criar"),
  data: z.string().describe("AAAA-MM-DD"),
  descricao: z.string(),
};
const camposFinais = {
  motivo: z.string().describe("1 frase curta a justificar a decisão"),
  confianca: z.enum(["alta", "media", "baixa"]),
};
const PropostaConta = z.object({
  ...camposComuns,
  tipo: z.enum(["contribuicao", "receita", "despesa"]),
  pessoa: z.enum(["Diogo", "Margarida", "Comum"]),
  valor: z.number().describe("Euros, sempre positivo; o sentido vem do tipo"),
  ...camposFinais,
});
const PropostaPenas = z.object({
  ...camposComuns,
  tipo: z.enum(["carregamento", "pagamento"]),
  valor: z.number().describe("Euros, sempre positivo. Num pagamento: o TOTAL pago (parte Edenred + parte da conta de férias + parte paga de outra forma)"),
  base: z.number().nullable().describe("Mensalidade base quando há itens discriminados; senão null"),
  itens: z.array(z.object({ d: z.string(), v: z.number() })).describe("Extras (+) e descontos (−) do pagamento; [] se não houver"),
  ferias: z.number().nullable().describe("Parte paga pela conta de férias, só se for conhecida; senão null"),
  ...camposFinais,
});
const resultadoDe = <T extends z.ZodType>(proposta: T) => z.object({
  resumo: z.string(),
  saldo_documento: z.object({ valor: z.number(), data: z.string() }).nullable(),
  propostas: z.array(proposta),
  avisos: z.array(z.string()),
});
const ResultadoConta = resultadoDe(PropostaConta);
const ResultadoPenas = resultadoDe(PropostaPenas);

/* ---------- prompts ---------- */

const REGRAS_GERAIS = `És o assistente de importação da app "Plano de Férias", usada por um casal (Diogo e Margarida, Portugal) para planear o dinheiro das férias. Recebes documentos (capturas de ecrã de apps bancárias, extratos em PDF/CSV, faturas ou recibos) e, em JSON, os movimentos que já estão registados na app. O teu trabalho é identificar cada movimento real que aparece nos documentos, compará-lo com os registos existentes e propor só o necessário para a app ficar igual à realidade. O utilizador revê tudo antes de gravar.

Regras gerais:
- Lê todas as linhas visíveis de todos os documentos. Ignora linhas cortadas ou ilegíveis e menciona-as em "avisos". Se o mesmo movimento aparece em mais do que um documento (ex.: capturas sobrepostas), conta-o uma só vez.
- Datas em AAAA-MM-DD. "Hoje", "Ontem" e datas sem ano interpretam-se a partir de "hoje" no contexto.
- "valor" é sempre positivo (em euros, número com ponto decimal, sem símbolo); o sentido vem de "tipo".
- Cada movimento real dá exatamente uma proposta:
  - "ok": já está registado corretamente (ref_id = id do registo).
  - "corrigir": corresponde a um registo existente (previsto ou lançado à mão) mas a data, o valor ou a descrição não batem com a realidade. ref_id = id do registo; devolve o registo completo tal como deve ficar, mantendo os campos que não mudam.
  - "criar": não há nenhum registo correspondente (ref_id = null).
- Correspondência: muitos registos são previsões com data aproximada (ex.: fim do mês) e valor estimado. Um movimento real corresponde ao registo com o mesmo significado (descrição semelhante, mesmo mês ou o mês ao lado, valor igual ou parecido). Prefere corrigir uma previsão a criar um duplicado. Cada registo existente só pode ser usado uma vez; emparelha por ordem cronológica (o 1.º movimento real de um tipo fica com a 1.ª previsão ainda por confirmar desse tipo, e assim por diante).
- Registos existentes que não aparecem nos documentos: não proponhas nada (os documentos só mostram uma janela de tempo). Nunca proponhas eliminar.
- Descrições curtas, em português de Portugal, no estilo das que já existem. Ao corrigir, mantém a descrição do registo, salvo se estiver claramente errada.
- "motivo": uma frase curta (ex.: "Previsto 590 € a 31/10; pago 704,99 € a 30/10"). "origem": a linha do documento, abreviada.
- "confianca": "alta" quando não há dúvida; "media" quando a correspondência é provável; "baixa" quando é um palpite.
- "saldo_documento": se o documento mostra um saldo (saldo atual/disponível, ou o saldo após o movimento mais recente), indica o valor e a data a que se refere; senão null.
- "resumo": 1 ou 2 frases sobre o que encontraste.
- "avisos": o que não consegues resolver sozinho (linhas ilegíveis, diferenças em movimentos automáticos, saldos que não batem...). Pode ficar vazio.
- As "notas" do utilizador têm prioridade sobre estas regras.`;

const SYSTEM_CONTA = `${REGRAS_GERAIS}

Alvo desta importação: CONTA DE FÉRIAS (conta bancária onde o casal junta o dinheiro das férias).

Campos de cada proposta:
- "tipo":
  - "contribuicao": dinheiro que o Diogo ou a Margarida põem na conta (normalmente transferências de uma conta pessoal). "pessoa" = quem transferiu.
  - "receita": outras entradas (reembolsos, devoluções, juros...). "pessoa" = "Comum".
  - "despesa": saídas (voos, alojamentos, parques, transferências para pagar despesas das férias...). "pessoa" = "Comum".
- Quem é quem: "quem_importa" é quem está a usar a app e tirou as capturas. Numa app bancária, a conta do próprio ("Pessoal", "Principal", "Conta à ordem"...) é de "quem_importa". Transferências vindas de outra pessoa identificada por nome ou iniciais são do outro membro do casal, salvo indicação em contrário nas notas.
- Descrição de uma contribuição: termina com o nome da pessoa (ex.: "Reforço Verão Diogo"). Duas pessoas a transferir no mesmo dia com a mesma referência são dois movimentos separados.

Movimentos automáticos: os registos com "auto": true são gerados pela app — a poupança mensal ("Poupança Diogo" / "Poupança Margarida", num dia fixo de cada mês) e a parte das mensalidades do Edenred paga por esta conta ("Penas: ..."). Não podem ser corrigidos aqui. Se um movimento do documento corresponde a um deles, usa "ok" com o ref_id do automático, mesmo que a data difira uns dias; se o valor for diferente, usa na mesma "ok" e explica a diferença em "avisos".

Formato da resposta: só um objeto JSON, sem texto à volta, com exatamente esta forma:
{"resumo": "...", "saldo_documento": {"valor": 1706.77, "data": "AAAA-MM-DD"} ou null, "propostas": [{"origem": "...", "acao": "criar" | "corrigir" | "ok", "ref_id": "id do registo" ou null, "data": "AAAA-MM-DD", "descricao": "...", "tipo": "contribuicao" | "receita" | "despesa", "pessoa": "Diogo" | "Margarida" | "Comum", "valor": 250.0, "motivo": "...", "confianca": "alta" | "media" | "baixa"}], "avisos": ["..."]}`;

const SYSTEM_PENAS = `${REGRAS_GERAIS}

Alvo desta importação: CARTÃO EDENRED "Penas" — cartão Edenred (carregado pela empresa) usado para pagar o colégio da filha (ex.: "COLÉGIO PENAS REAL ...").

Campos de cada proposta:
- "tipo": "carregamento" (entrada no cartão, ex.: "Carregamento") ou "pagamento" (saída: mensalidades, seguros, material...).
- ATENÇÃO: a app Edenred mostra os pagamentos com "+" e a verde, tal como os carregamentos. Decide o sentido pela descrição e pelo saldo após cada movimento (o saldo desce num pagamento e sobe num carregamento) — nunca pelo sinal ou pela cor.

Como a app regista um pagamento: "valor_total" é o total pago; parte sai do cartão ("parte_edenred") e o resto da conta de férias ("parte_conta_ferias"), porque o cartão nunca fica negativo. Às vezes o utilizador indicou à mão que uma parte foi paga de outra forma ("parte_outra_via", com o meio em "outra_via", ex.: cartão de crédito) — essa parte não sai do cartão nem da conta de férias, e a app mantém-na sozinha ao corrigir.
- Numa lista de movimentos do Edenred, o valor de um pagamento é só a parte paga pelo cartão: compara-o com "parte_edenred" do registo. Se o registo tem parte_conta_ferias = 0 e parte_outra_via = 0, o "valor" proposto é o valor do cartão. Senão, o "valor" proposto é o valor do cartão + parte_conta_ferias + parte_outra_via (mantém a parte da conta de férias em "ferias"), a não ser que o documento ou as notas digam outra coisa.
- Numa fatura ou recibo do colégio, o valor é o total. Se discriminar extras (seguro, atividades...) ou descontos, usa "base" = mensalidade base e "itens" = [{"d": descrição, "v": +extra ou −desconto}], de forma a que base + soma(itens) = valor.
- "ferias": null (a app calcula a divisão sozinha), exceto no caso acima ou se o documento/notas disserem quanto pagou a conta de férias.
- "base" null e "itens" [] quando não há discriminação. Ao corrigir sem mudar o total, copia "base" e "itens" do registo.
- Descrições no estilo das existentes ("Carregamento Edenred", "Mensalidade Nov/26"...). Ao corrigir uma previsão, mantém a descrição dela.
- "saldo_documento": a lista do Edenred mostra o saldo após cada movimento; usa o saldo após o movimento mais recente, com a data desse movimento.

Formato da resposta: só um objeto JSON, sem texto à volta, com exatamente esta forma:
{"resumo": "...", "saldo_documento": {"valor": 516.77, "data": "AAAA-MM-DD"} ou null, "propostas": [{"origem": "...", "acao": "criar" | "corrigir" | "ok", "ref_id": "id do registo" ou null, "data": "AAAA-MM-DD", "descricao": "...", "tipo": "carregamento" | "pagamento", "valor": 704.99, "base": número ou null, "itens": [{"d": "...", "v": -75.75}], "ferias": número ou null, "motivo": "...", "confianca": "alta" | "media" | "baixa"}], "avisos": ["..."]}`;

/* ---------- acesso ---------- */

async function isMember(authorization: string, apikey: string): Promise<boolean> {
  const url = Deno.env.get("SUPABASE_URL");
  const r = await fetch(`${url}/rest/v1/rpc/is_member`, {
    method: "POST",
    headers: { apikey, Authorization: authorization, "Content-Type": "application/json", "Content-Profile": "planoferias" },
    body: "{}",
  });
  if (!r.ok) return false;
  return (await r.json()) === true;
}

/* Email de quem chamou, para a coluna `quem` do registo. O JWT já foi
   validado pelo PostgREST no is_member(); aqui só se lê o payload. */
function emailDoJwt(authorization: string): string | null {
  try {
    const b64 = authorization.replace(/^Bearer\s+/i, "").split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const payload = JSON.parse(atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4)));
    return typeof payload.email === "string" ? payload.email.toLowerCase() : null;
  } catch (_) { return null; }
}

/* ---------- registo central (ia_uso) ---------- */

type Uso = { entrada: number; saida: number; pensamento: number };
type Tentativa = { modelo: string; estado: number | string; uso?: Uso };
type Registo = { modelo: string | null; uso: Uso; tentativas: Tentativa[] };
const novoRegisto = (): Registo => ({ modelo: null, uso: { entrada: 0, saida: 0, pensamento: 0 }, tentativas: [] });
function somarUso(reg: Registo, u: Uso) {
  reg.uso.entrada += u.entrada; reg.uso.saida += u.saida; reg.uso.pensamento += u.pensamento;
}

const sbServico = () => ({ url: Deno.env.get("SUPABASE_URL"), srv: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "" });

/* Preços por modelo, da MESMA tabela que o painel usa (ia_uso.precos, na
   moeda da conta) × câmbio da conta (ia_uso.contas) → euros. Lidos uma vez
   por worker; se falharem, o custo estimado fica null (o painel pesa na
   mesma pelos tokens). Mesma escolha da ia_uso.preco_de(): nome exato, senão
   o padrão com '*' mais comprido que encaixe. */
type Preco = { modelo: string; conta: string; eur_entrada_1m: number; eur_saida_1m: number; eur_pensamento_1m: number | null };
let _precos: { precos: Preco[]; cambio: Record<string, number> } | null = null;
async function tabelaPrecos(): Promise<typeof _precos> {
  if (_precos) return _precos;
  const { url, srv } = sbServico();
  if (!url || !srv) return null;
  try {
    const h = { apikey: srv, Authorization: `Bearer ${srv}`, "Accept-Profile": "ia_uso" };
    const [rp, rc] = await Promise.all([
      fetch(`${url}/rest/v1/precos?select=modelo,conta,eur_entrada_1m,eur_saida_1m,eur_pensamento_1m`, { headers: h, signal: AbortSignal.timeout(5_000) }),
      fetch(`${url}/rest/v1/contas?select=conta,eur_por_unidade`, { headers: h, signal: AbortSignal.timeout(5_000) }),
    ]);
    if (!rp.ok || !rc.ok) return null;
    const precos = (await rp.json()) as Preco[];
    const cambio: Record<string, number> = {};
    for (const c of (await rc.json()) as { conta: string; eur_por_unidade: number }[]) cambio[c.conta] = Number(c.eur_por_unidade);
    _precos = { precos, cambio };
  } catch (_) { return null; }
  return _precos;
}
async function custoEstimadoEur(modelo: string | null, u: Uso): Promise<number | null> {
  const t = await tabelaPrecos();
  if (!t || !modelo) return null;
  const nome = modelo.split(" + ")[0].trim();
  const p = t.precos.find((x) => x.modelo === nome)
    ?? t.precos.filter((x) => x.modelo.includes("*") && new RegExp("^" + x.modelo.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$").test(nome))
      .sort((a, b) => b.modelo.length - a.modelo.length)[0];
  if (!p) return null;
  const naMoeda = (u.entrada * Number(p.eur_entrada_1m) + u.saida * Number(p.eur_saida_1m)
    + u.pensamento * Number(p.eur_pensamento_1m ?? p.eur_saida_1m)) / 1_000_000;
  return Math.round(naMoeda * (t.cambio[p.conta] ?? 1) * 1_000_000) / 1_000_000;
}

async function registarIaUso(a: {
  estado: "ok" | "erro"; funcionalidade: string; reg: Registo; ms: number; quem: string | null;
  erro?: string; detalhe: Record<string, unknown>;
}): Promise<void> {
  try {
    const { url, srv } = sbServico();
    if (!url || !srv) return;
    const u = a.reg.uso;
    const custo = await custoEstimadoEur(a.reg.modelo, u);
    const r = await fetch(`${url}/rest/v1/registos`, {
      method: "POST",
      headers: {
        apikey: srv, Authorization: `Bearer ${srv}`,
        "Content-Type": "application/json", "Content-Profile": "ia_uso", Prefer: "return=minimal",
      },
      signal: AbortSignal.timeout(5_000),
      body: JSON.stringify({
        app: "planoferias", funcao: "planoferias-importar", funcionalidade: a.funcionalidade,
        estado: a.estado, modelo: a.reg.modelo, pesquisa_web: false,
        tokens_entrada: u.entrada || null, tokens_saida: u.saida || null, tokens_pensamento: u.pensamento || null,
        tokens_total: (u.entrada + u.saida + u.pensamento) || null,
        custo_estimado_eur: custo, duracao_ms: a.ms, quem: a.quem,
        erro: a.estado === "erro" ? (a.erro ?? "").slice(0, 500) || null : null,
        detalhe: { ...a.detalhe, pesquisa: false, tentativas: a.reg.tentativas, custo_estimado_eur: custo, ms: a.ms },
      }),
    });
    if (!r.ok) console.log("[importar] ia_uso falhou:", r.status, (await r.text().catch(() => "")).slice(0, 200));
  } catch (e) {
    console.log("[importar] ia_uso erro:", String((e as Error)?.message ?? e).slice(0, 200));
  }
}

/* ---------- Gemini: escolha do modelo (mesma estratégia das funções irmãs) ---------- */

let _flash: string[] | null = null;
function rankFlash(names: string[]): string[] {
  const ok = [...new Set(names.filter((n) => n.includes("flash") && !/(lite|8b|image|tts|live|audio|embed|exp|preview|thinking)/.test(n)))];
  const score = (n: string) => n === "gemini-flash-latest" ? 100 : parseFloat(n.match(/^gemini-(\d+(?:\.\d+)?)-flash$/)?.[1] ?? "0");
  return ok.sort((a, b) => score(b) - score(a) || a.localeCompare(b));
}
async function descobrirFlash(key: string, signal: AbortSignal): Promise<string[]> {
  if (_flash) return _flash;
  try {
    const names: string[] = [];
    let page = "";
    for (let i = 0; i < 3; i++) {
      const r = await fetch(`${GAPI}/models?pageSize=200${page ? `&pageToken=${page}` : ""}`, { headers: { "x-goog-api-key": key }, signal });
      if (!r.ok) break;
      const d = await r.json();
      for (const m of d.models ?? []) {
        if ((m.supportedGenerationMethods ?? []).includes("generateContent")) names.push(String(m.name).replace(/^models\//, ""));
      }
      page = d.nextPageToken ?? "";
      if (!page) break;
    }
    const ranked = rankFlash(names);
    if (ranked.length) _flash = ranked;
  } catch (_) { /* fica só com os ponteiros */ }
  return _flash ?? [];
}

/* ---------- resposta do modelo ---------- */

function extrairJson(txt: string): unknown | null {
  const s = String(txt || "").trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch (_) { /* segue */ }
  const semFences = s.replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
  try { return JSON.parse(semFences); } catch (_) { /* segue */ }
  const ini = semFences.indexOf("{");
  if (ini < 0) return null;
  let nivel = 0, emString = false, escape = false;
  for (let i = ini; i < semFences.length; i++) {
    const c = semFences[i];
    if (escape) { escape = false; continue; }
    if (c === "\\") { escape = true; continue; }
    if (c === '"') { emString = !emString; continue; }
    if (emString) continue;
    if (c === "{") nivel++;
    else if (c === "}" && --nivel === 0) {
      try { return JSON.parse(semFences.slice(ini, i + 1)); } catch (_) { return null; }
    }
  }
  return null;
}

// deno-lint-ignore no-explicit-any
type Qualquer = any;
const txt = (v: unknown) => (v == null ? "" : String(v)).trim();
const semAcentos = (v: unknown) => txt(v).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
function num(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = txt(v).replace(/[€\s]/g, "");
  if (!s) return null;
  const n = parseFloat(/,\d{1,2}$/.test(s) ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}
const umDe = <T extends string>(v: unknown, opcoes: readonly T[], def: T): T => {
  const s = semAcentos(v);
  return (opcoes.find((o) => semAcentos(o) === s) ?? def);
};

/* Põe a resposta do modelo na forma que a app espera (sem rebentar com
   pequenas variações: acentos, números em texto, campos em falta...).
   Devolve null se nem sequer houver uma lista de propostas. */
function normalizar(j: Qualquer, alvo: Pedido["alvo"]) {
  if (!j || typeof j !== "object" || !Array.isArray(j.propostas)) return null;
  const propostas = j.propostas.filter((p: Qualquer) => p && typeof p === "object").map((p: Qualquer) => {
    const comum = {
      origem: txt(p.origem),
      acao: umDe(p.acao, ["criar", "corrigir", "ok"] as const, "criar"),
      ref_id: p.ref_id == null || txt(p.ref_id) === "" || semAcentos(p.ref_id) === "null" ? null : txt(p.ref_id),
      data: txt(p.data).slice(0, 10),
      descricao: txt(p.descricao),
      valor: Math.abs(num(p.valor) ?? 0),
      motivo: txt(p.motivo),
      confianca: umDe(p.confianca, ["alta", "media", "baixa"] as const, "media"),
    };
    if (alvo === "conta") {
      return { ...comum, tipo: umDe(p.tipo, ["contribuicao", "receita", "despesa"] as const, "despesa"), pessoa: umDe(p.pessoa, ["Diogo", "Margarida", "Comum"] as const, "Comum") };
    }
    const itens = (Array.isArray(p.itens) ? p.itens : [])
      .map((i: Qualquer) => ({ d: txt(i?.d), v: num(i?.v) }))
      .filter((i: { d: string; v: number | null }) => i.d && i.v != null && Math.abs(i.v) > 0.005);
    const ferias = num(p.ferias);
    return {
      ...comum,
      tipo: umDe(p.tipo, ["carregamento", "pagamento"] as const, "pagamento"),
      base: num(p.base),
      itens,
      ferias: ferias == null ? null : Math.abs(ferias),
    };
  });
  const sd = j.saldo_documento;
  const sdValor = sd && typeof sd === "object" ? num(sd.valor) : null;
  return {
    resumo: txt(j.resumo),
    saldo_documento: sdValor != null && /^\d{4}-\d{2}-\d{2}$/.test(txt(sd.data).slice(0, 10)) ? { valor: sdValor, data: txt(sd.data).slice(0, 10) } : null,
    propostas,
    avisos: (Array.isArray(j.avisos) ? j.avisos : []).map(txt).filter(Boolean),
  };
}

/* ---------- análise ---------- */

const systemDe = (p: Pedido) => p.alvo === "conta" ? SYSTEM_CONTA : SYSTEM_PENAS;
const contextoDe = (p: Pedido) => "Contexto da app (JSON):\n" + JSON.stringify({
  alvo: p.alvo,
  hoje: p.hoje,
  quem_importa: p.quem_importa,
  notas: p.notas || null,
  saldo_app_hoje: p.saldo_app_hoje ?? null,
  existentes: p.existentes,
}) + "\n\nAnalisa os documentos acima e devolve só o JSON pedido.";
const textoDoc = (nome: string, dados: string) => `<documento nome="${nome.replace(/"/g, "'")}">\n${dados}\n</documento>`;

async function analisarGemini(p: Pedido, key: string, reg: Registo) {
  const fim = Date.now() + PRAZO_MS;
  const parts: Qualquer[] = [];
  p.ficheiros.forEach((f, i) => {
    parts.push({ text: `Documento ${i + 1}: ${f.nome}` });
    parts.push(f.tipo === "text/plain" ? { text: textoDoc(f.nome, f.dados) } : { inline_data: { mime_type: f.tipo, data: f.dados } });
  });
  parts.push({ text: contextoDe(p) });
  const corpoBase = { system_instruction: { parts: [{ text: systemDe(p) }] }, contents: [{ role: "user", parts }] };
  const motivos: string[] = [];
  let chaveRecusada = false;

  const tentar = async (m: string, pensar: boolean): Promise<Qualquer | null> => {
    const resta = fim - Date.now();
    if (resta < 5_000) { motivos.push(`sem tempo (${m})`); return null; }
    reg.modelo = m;
    const generationConfig: Record<string, unknown> = { response_mime_type: "application/json" };
    if (pensar) generationConfig.thinkingConfig = { thinkingBudget: THINKING_BUDGET };
    let r: Response;
    try {
      r = await fetch(`${GAPI}/models/${m}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        signal: AbortSignal.timeout(resta),
        body: JSON.stringify({ ...corpoBase, generationConfig }),
      });
    } catch (e) {
      const motivo = e instanceof Error && e.name === "TimeoutError" ? "timeout" : "sem ligação";
      motivos.push(`${motivo} (${m})`); reg.tentativas.push({ modelo: m, estado: motivo });
      return null;
    }
    // Um 400 com thinkingConfig pode ser só o modelo a recusá-lo: repete sem ele.
    if (r.status === 400 && pensar) { reg.tentativas.push({ modelo: m, estado: "400 (repete sem raciocínio)" }); return await tentar(m, false); }
    if (r.status === 401 || r.status === 403) chaveRecusada = true;
    if (!r.ok) { motivos.push(`HTTP ${r.status} (${m})`); reg.tentativas.push({ modelo: m, estado: r.status }); return null; }
    const d = await r.json();
    const cand = d?.candidates?.[0];
    const um = d?.usageMetadata ?? {};
    const uso = { entrada: um.promptTokenCount ?? 0, saida: um.candidatesTokenCount ?? 0, pensamento: um.thoughtsTokenCount ?? 0 };
    somarUso(reg, uso);
    reg.tentativas.push({ modelo: m, estado: cand?.finishReason ?? 200, uso });
    console.log("[importar]", p.alvo, m, cand?.finishReason, JSON.stringify(um));
    const texto = (cand?.content?.parts ?? []).filter((x: Qualquer) => !x?.thought).map((x: Qualquer) => x?.text ?? "").join("").trim();
    // Um 200 vazio não é "não há nada" — passa ao modelo seguinte.
    if (!texto) { motivos.push(`${cand?.finishReason || d?.promptFeedback?.blockReason || "vazio"} (${m})`); return null; }
    const res = normalizar(extrairJson(texto), p.alvo);
    if (!res) { motivos.push(`resposta ilegível (${m})`); return null; }
    return { ...res, modelo: m };
  };

  const tentados = new Set<string>();
  const correr = async (lista: (string | undefined)[]) => {
    for (const m of lista) {
      if (!m || tentados.has(m)) continue;
      tentados.add(m);
      const res = await tentar(m, true);
      if (res) return res;
      if (chaveRecusada) return null;
    }
    return null;
  };

  const res = await correr([Deno.env.get("GEMINI_MODEL"), "gemini-flash-latest"])
    ?? (chaveRecusada ? null : await correr(await descobrirFlash(key, AbortSignal.timeout(Math.max(1_000, Math.min(10_000, fim - Date.now()))))))
    ?? (chaveRecusada ? null : await correr([Deno.env.get("GEMINI_CHEAP_MODEL") || "gemini-flash-lite-latest"]));
  if (res) return res;
  if (chaveRecusada) throw new ErroAnalise("A chave GEMINI_API_KEY foi recusada pela Google.", 500);
  const soLimites = motivos.length > 0 && motivos.every((x) => x.startsWith("HTTP 429"));
  throw new ErroAnalise(
    soLimites ? "Limite de pedidos do Gemini atingido — tenta daqui a um minuto." : "O Gemini não conseguiu analisar os documentos (" + motivos.join("; ") + "). Tenta outra vez.",
    soLimites ? 429 : 502,
  );
}

async function analisarClaude(p: Pedido, key: string, reg: Registo) {
  reg.modelo = CLAUDE_MODELO;
  const content: Anthropic.ContentBlockParam[] = [];
  p.ficheiros.forEach((f, i) => {
    content.push({ type: "text", text: `Documento ${i + 1}: ${f.nome}` });
    if (f.tipo === "application/pdf") content.push({ type: "document", title: f.nome, source: { type: "base64", media_type: "application/pdf", data: f.dados } });
    else if (f.tipo === "text/plain") content.push({ type: "text", text: textoDoc(f.nome, f.dados) });
    else content.push({ type: "image", source: { type: "base64", media_type: f.tipo, data: f.dados } });
  });
  content.push({ type: "text", text: contextoDe(p) });

  const client = new Anthropic({ apiKey: key, timeout: PRAZO_MS, maxRetries: 1 });
  let msg;
  try {
    const stream = client.messages.stream({
      model: CLAUDE_MODELO,
      max_tokens: 16000,
      output_config: { effort: CLAUDE_EFFORT, format: zodOutputFormat(p.alvo === "conta" ? ResultadoConta : ResultadoPenas) },
      system: systemDe(p),
      messages: [{ role: "user", content }],
    });
    msg = await stream.finalMessage();
  } catch (e) {
    reg.tentativas.push({ modelo: CLAUDE_MODELO, estado: e instanceof Anthropic.APIError ? (e.status ?? "erro") : "erro" });
    throw e;
  }
  const uso = { entrada: msg.usage.input_tokens ?? 0, saida: msg.usage.output_tokens ?? 0, pensamento: 0 };
  somarUso(reg, uso);
  reg.tentativas.push({ modelo: CLAUDE_MODELO, estado: msg.stop_reason ?? 200, uso });
  console.log("[importar]", p.alvo, msg.model, msg.stop_reason, JSON.stringify(msg.usage));
  if (msg.stop_reason === "refusal") throw new ErroAnalise("O Claude recusou analisar estes documentos. Experimenta com o Gemini.", 422);
  if (msg.stop_reason === "max_tokens") throw new ErroAnalise("Resposta demasiado longa — tenta com menos documentos de cada vez.", 422);
  const res = normalizar(msg.parsed_output, p.alvo);
  if (!res) throw new ErroAnalise("O Claude não devolveu um resultado válido. Tenta outra vez.", 502);
  return { ...res, modelo: CLAUDE_MODELO };
}

/* Mensagem e estado HTTP para o utilizador (e para o registo). */
function erroInfo(e: unknown): { status: number; msg: string } {
  if (e instanceof ErroAnalise) return { status: e.status, msg: e.message };
  if (e instanceof Anthropic.AuthenticationError) return { status: 500, msg: "A chave ANTHROPIC_API_KEY foi recusada pela Anthropic." };
  if (e instanceof Anthropic.PermissionDeniedError) return { status: 500, msg: "A chave da Anthropic não tem acesso ao Claude Haiku." };
  if (e instanceof Anthropic.RateLimitError) return { status: 429, msg: "Limite de pedidos do Claude atingido — tenta daqui a um minuto." };
  if (e instanceof Anthropic.BadRequestError) return { status: 400, msg: "A Anthropic recusou o pedido: " + e.message };
  if (e instanceof Anthropic.APIConnectionTimeoutError) return { status: 504, msg: "A análise demorou demasiado. Tenta com menos documentos de cada vez." };
  if (e instanceof Anthropic.APIConnectionError) return { status: 502, msg: "Não foi possível contactar a Anthropic." };
  if (e instanceof Anthropic.APIError) return { status: 502, msg: `Erro da Anthropic (${e.status ?? "?"}): ${e.message}` };
  // Ex.: a resposta do Claude não validou contra o schema (o SDK lança AnthropicError).
  if (e instanceof Anthropic.AnthropicError) return { status: 502, msg: "O Claude devolveu uma resposta num formato inesperado. Tenta outra vez." };
  return { status: 500, msg: "Erro inesperado: " + (e instanceof Error ? e.message : String(e)) };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "Método não suportado" }, 405);

  const authorization = req.headers.get("Authorization") ?? "";
  if (!authorization.startsWith("Bearer ")) return json({ error: "Sem sessão iniciada" }, 401);
  const apikey = Deno.env.get("SUPABASE_ANON_KEY") ?? req.headers.get("apikey") ?? "";
  try {
    if (!(await isMember(authorization, apikey))) return json({ error: "Esta conta não tem acesso ao Plano de Férias" }, 403);
  } catch (_e) {
    return json({ error: "Não foi possível validar o acesso" }, 502);
  }

  let corpo: unknown;
  try { corpo = await req.json(); } catch (_e) { return json({ error: "Pedido inválido (JSON)" }, 400); }
  const v = Pedido.safeParse(corpo);
  if (!v.success) return json({ error: "Pedido inválido: " + v.error.issues.map((i) => i.path.join(".") + " " + i.message).join("; ") }, 400);
  const p = v.data;
  const tamanho = p.ficheiros.reduce((s, f) => s + f.dados.length, 0);
  if (tamanho > MAX_CARACTERES_FICHEIROS) return json({ error: "Ficheiros demasiado grandes — envia menos de cada vez." }, 413);

  // A partir daqui cada pedido fica no registo central, corra bem ou mal.
  const t0 = Date.now(), reg = novoRegisto(), quem = emailDoJwt(authorization);
  if (p.motor === "claude") reg.modelo = CLAUDE_MODELO;
  const detalhe: Record<string, unknown> = {
    alvo: p.alvo, motor: p.motor, funcionalidade: p.alvo,
    ficheiros: p.ficheiros.length, tipos: [...new Set(p.ficheiros.map((f) => f.tipo))],
    kb: Math.round(tamanho * 0.75 / 1024), existentes: p.existentes.length, com_notas: !!p.notas,
  };
  const registar = (estado: "ok" | "erro", extra: Record<string, unknown>, erro?: string) =>
    registarIaUso({ estado, funcionalidade: p.alvo, reg, ms: Date.now() - t0, quem, erro, detalhe: { ...detalhe, ...extra } });

  const keyNome = p.motor === "claude" ? "ANTHROPIC_API_KEY" : "GEMINI_API_KEY";
  const key = Deno.env.get(keyNome);
  if (!key) {
    const msg = `Falta configurar o segredo ${keyNome} (Supabase → Edge Functions → Secrets).`;
    await registar("erro", { passo: "sem_chave" }, msg);
    return json({ error: msg }, 500);
  }

  try {
    const res = p.motor === "claude" ? await analisarClaude(p, key, reg) : await analisarGemini(p, key, reg);
    const porAcao: Record<string, number> = {};
    for (const x of res.propostas) porAcao[x.acao] = (porAcao[x.acao] ?? 0) + 1;
    await registar("ok", { propostas: res.propostas.length, por_acao: porAcao, avisos: res.avisos.length, com_saldo: !!res.saldo_documento });
    return json({ ...res, uso: { entrada: reg.uso.entrada, saida: reg.uso.saida + reg.uso.pensamento } });
  } catch (e) {
    const { status, msg } = erroInfo(e);
    if (!(e instanceof ErroAnalise)) console.error("[importar] erro", e);
    await registar("erro", { passo: "analise" }, msg);
    return json({ error: msg }, status);
  }
});
