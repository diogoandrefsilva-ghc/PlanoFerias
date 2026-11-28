-- =====================================================================
-- PlanoFerias — registo no catálogo do `ia_uso` (registo central de
-- acessos à IA, partilhado pelas apps do projeto; painel AI-API-Control).
--
-- O schema `ia_uso` NÃO é desta app (vive no mesmo projeto Supabase e é
-- gerido pelo AI-API-Control). Aqui só se declara a função da importação
-- com IA e as suas funcionalidades, para o painel as mostrar com nome.
-- Idempotente: pode voltar a correr-se.
--
-- Cada análise grava uma linha em `ia_uso.registos` a partir da Edge
-- Function (supabase/functions/planoferias-importar), com:
--   app = 'planoferias', funcao = 'planoferias-importar',
--   funcionalidade = 'conta' | 'penas', modelo = o modelo que respondeu
--   (gemini-flash-latest, ..., claude-haiku-5-5 — é o modelo que diz ao
--   painel de que conta é a linha: google ou anthropic), tokens e custo
--   estimado pelas tabelas ia_uso.precos × ia_uso.contas.
-- =====================================================================

INSERT INTO ia_uso.funcoes (funcao, grounding, nota, app) VALUES
  ('planoferias-importar', false, 'PlanoFerias: prints/PDF/CSV → propostas de movimentos (Gemini ou Claude Haiku, à escolha); nunca pesquisa', 'planoferias')
ON CONFLICT (funcao) DO NOTHING;

INSERT INTO ia_uso.funcionalidades (funcao, chave, nome) VALUES
  ('planoferias-importar', 'conta', 'Importar movimentos · conta de férias'),
  ('planoferias-importar', 'penas', 'Importar movimentos · Edenred Penas')
ON CONFLICT (funcao, chave) DO NOTHING;
