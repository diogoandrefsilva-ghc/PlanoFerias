/* ============================================================
   PlanoFerias — Edge Function "planoferias-importar"
   ------------------------------------------------------------
   Recebe documentos (capturas de ecrã, PDF, CSV/TXT) + a lista de
   movimentos já registados na app e pede ao Claude que proponha
   o que criar/corrigir. NÃO escreve nada na BD: devolve propostas
   e é a app (js/app.js) que as mostra para revisão e só grava as
   que o utilizador aprovar.

   Segurança:
   - Só os 2 membros do PlanoFerias podem chamar (verifica-se
     planoferias.is_member() com o JWT do próprio utilizador — o
     projeto Supabase é partilhado com outras apps, por isso um JWT
     válido não chega).
   - A chave da Anthropic vive no segredo ANTHROPIC_API_KEY das Edge
     Functions (nunca no frontend).
   - O prompt de sistema é montado aqui; o cliente só manda dados.

   Deploy: ver db/README.md (secção "Importação com IA").
   ============================================================ */

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

const MODEL = "claude-opus-5-5";
// "medium" mantém a resposta dentro do limite de 150 s das Edge Functions
// (plano grátis). Se a qualidade das correspondências não chegar, experimentar "high".
const EFFORT = "medium" as const;
const MAX_FICHEIROS = 10;
const MAX_CARACTERES_FICHEIROS = 22 * 1024 * 1024; // ~16 MB em binário (base64)

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json" } });
}

class ErroImport extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

/* ---------- pedido (vindo da app) ---------- */

const Pedido = z.object({
  alvo: z.enum(["conta", "penas"]),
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

/* ---------- resposta (structured output do Claude) ---------- */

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
  valor: z.number().describe("Euros, sempre positivo. Num pagamento: o TOTAL pago (parte Edenred + parte da conta de férias)"),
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
- "valor" é sempre positivo (em euros); o sentido vem de "tipo".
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

Movimentos automáticos: os registos com "auto": true são gerados pela app — a poupança mensal ("Poupança Diogo" / "Poupança Margarida", num dia fixo de cada mês) e a parte das mensalidades do Edenred paga por esta conta ("Penas: ..."). Não podem ser corrigidos aqui. Se um movimento do documento corresponde a um deles, usa "ok" com o ref_id do automático, mesmo que a data difira uns dias; se o valor for diferente, usa na mesma "ok" e explica a diferença em "avisos".`;

const SYSTEM_PENAS = `${REGRAS_GERAIS}

Alvo desta importação: CARTÃO EDENRED "Penas" — cartão Edenred (carregado pela empresa) usado para pagar o colégio da filha (ex.: "COLÉGIO PENAS REAL ...").

Campos de cada proposta:
- "tipo": "carregamento" (entrada no cartão, ex.: "Carregamento") ou "pagamento" (saída: mensalidades, seguros, material...).
- ATENÇÃO: a app Edenred mostra os pagamentos com "+" e a verde, tal como os carregamentos. Decide o sentido pela descrição e pelo saldo após cada movimento (o saldo desce num pagamento e sobe num carregamento) — nunca pelo sinal ou pela cor.

Como a app regista um pagamento: "valor_total" é o total pago; parte sai do cartão ("parte_edenred") e o resto da conta de férias ("parte_conta_ferias"), porque o cartão nunca fica negativo.
- Numa lista de movimentos do Edenred, o valor de um pagamento é só a parte paga pelo cartão: compara-o com "parte_edenred" do registo. Se o registo tem parte_conta_ferias = 0, o "valor" proposto é o valor do cartão. Se tinha parte_conta_ferias > 0, mantém essa parte em "ferias" e soma-a ao valor do cartão, a não ser que o documento ou as notas digam outra coisa.
- Numa fatura ou recibo do colégio, o valor é o total. Se discriminar extras (seguro, atividades...) ou descontos, usa "base" = mensalidade base e "itens" = [{"d": descrição, "v": +extra ou −desconto}], de forma a que base + soma(itens) = valor.
- "ferias": null (a app calcula a divisão sozinha), exceto no caso acima ou se o documento/notas disserem quanto pagou a conta de férias.
- "base" null e "itens" [] quando não há discriminação. Ao corrigir sem mudar o total, copia "base" e "itens" do registo.
- Descrições no estilo das existentes ("Carregamento Edenred", "Mensalidade Nov/26"...). Ao corrigir uma previsão, mantém a descrição dela.
- "saldo_documento": a lista do Edenred mostra o saldo após cada movimento; usa o saldo após o movimento mais recente, com a data desse movimento.`;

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

/* ---------- análise ---------- */

function conteudo(p: Pedido): Anthropic.Beta.BetaContentBlockParam[] {
  const blocos: Anthropic.Beta.BetaContentBlockParam[] = [];
  p.ficheiros.forEach((f, i) => {
    blocos.push({ type: "text", text: `Documento ${i + 1}: ${f.nome}` });
    if (f.tipo === "application/pdf") {
      blocos.push({ type: "document", title: f.nome, source: { type: "base64", media_type: "application/pdf", data: f.dados } });
    } else if (f.tipo === "text/plain") {
      blocos.push({ type: "text", text: `<documento nome="${f.nome.replace(/"/g, "'")}">\n${f.dados}\n</documento>` });
    } else {
      blocos.push({ type: "image", source: { type: "base64", media_type: f.tipo, data: f.dados } });
    }
  });
  const contexto = {
    alvo: p.alvo,
    hoje: p.hoje,
    quem_importa: p.quem_importa,
    notas: p.notas || null,
    saldo_app_hoje: p.saldo_app_hoje ?? null,
    existentes: p.existentes,
  };
  blocos.push({
    type: "text",
    text: "Contexto da app (JSON):\n" + JSON.stringify(contexto) + "\n\nAnalisa os documentos acima e devolve as propostas.",
  });
  return blocos;
}

async function analisar(p: Pedido, apiKey: string) {
  const client = new Anthropic({ apiKey, timeout: 140_000, maxRetries: 2 });
  const schema = p.alvo === "conta" ? ResultadoConta : ResultadoPenas;
  const stream = client.beta.messages.stream({
    model: MODEL,
    max_tokens: 32000,
    // Se o modelo recusar por política, o servidor tenta um modelo alternativo.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    output_config: { effort: EFFORT, format: betaZodOutputFormat(schema) },
    system: p.alvo === "conta" ? SYSTEM_CONTA : SYSTEM_PENAS,
    messages: [{ role: "user", content: conteudo(p) }],
  });
  const msg = await stream.finalMessage();
  console.log("[importar]", p.alvo, msg.model, msg.stop_reason, JSON.stringify(msg.usage));
  if (msg.stop_reason === "refusal") throw new ErroImport("O modelo recusou analisar estes documentos.", 422);
  if (msg.stop_reason === "max_tokens") throw new ErroImport("Resposta demasiado longa — tenta com menos documentos de cada vez.", 422);
  if (!msg.parsed_output) throw new ErroImport("A IA não devolveu um resultado válido. Tenta outra vez.", 502);
  return {
    ...msg.parsed_output,
    modelo: msg.model,
    uso: { entrada: msg.usage.input_tokens, saida: msg.usage.output_tokens },
  };
}

function erroParaResposta(e: unknown): Response {
  if (e instanceof ErroImport) return json({ error: e.message }, e.status);
  if (e instanceof Anthropic.AuthenticationError) return json({ error: "A chave ANTHROPIC_API_KEY é inválida (Supabase → Edge Functions → Secrets)." }, 500);
  if (e instanceof Anthropic.PermissionDeniedError) return json({ error: "A chave da Anthropic não tem acesso a este modelo." }, 500);
  if (e instanceof Anthropic.RateLimitError) return json({ error: "Limite de pedidos da API da Anthropic atingido — tenta daqui a um minuto." }, 429);
  if (e instanceof Anthropic.BadRequestError) return json({ error: "A API da Anthropic recusou o pedido: " + e.message }, 400);
  if (e instanceof Anthropic.APIConnectionTimeoutError) return json({ error: "A análise demorou demasiado. Tenta com menos documentos de cada vez." }, 504);
  if (e instanceof Anthropic.APIConnectionError) return json({ error: "Não foi possível contactar a API da Anthropic." }, 502);
  if (e instanceof Anthropic.APIError) return json({ error: `Erro da API da Anthropic (${e.status ?? "?"}): ${e.message}` }, 502);
  console.error("[importar] erro inesperado", e);
  // Ex.: a resposta não validou contra o schema (o SDK lança AnthropicError).
  if (e instanceof Anthropic.AnthropicError) return json({ error: "A IA devolveu uma resposta num formato inesperado. Tenta outra vez." }, 502);
  return json({ error: "Erro inesperado: " + (e instanceof Error ? e.message : String(e)) }, 500);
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

  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) return json({ error: "Falta configurar o segredo ANTHROPIC_API_KEY (Supabase → Edge Functions → Secrets)." }, 500);

  let corpo: unknown;
  try { corpo = await req.json(); } catch (_e) { return json({ error: "Pedido inválido (JSON)" }, 400); }
  const v = Pedido.safeParse(corpo);
  if (!v.success) return json({ error: "Pedido inválido: " + v.error.issues.map((i) => i.path.join(".") + " " + i.message).join("; ") }, 400);
  const tamanho = v.data.ficheiros.reduce((s, f) => s + f.dados.length, 0);
  if (tamanho > MAX_CARACTERES_FICHEIROS) return json({ error: "Ficheiros demasiado grandes — envia menos de cada vez." }, 413);

  try {
    return json(await analisar(v.data, apiKey));
  } catch (e) {
    return erroParaResposta(e);
  }
});
