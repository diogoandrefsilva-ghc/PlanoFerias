-- =====================================================================
-- PlanoFerias — migração: "pago de outra forma" nos movimentos Edenred
-- Para uma BD que já existia antes desta coluna (numa BD limpa basta o
-- schema.sql, que já a inclui). Idempotente — pode correr-se de novo.
-- =====================================================================

ALTER TABLE planoferias.penas ADD COLUMN IF NOT EXISTS outra_via numeric NOT NULL DEFAULT 0;
ALTER TABLE planoferias.penas ADD COLUMN IF NOT EXISTS outra_via_desc text;

DO $$ BEGIN
  ALTER TABLE planoferias.penas ADD CONSTRAINT penas_outra_via_check CHECK (outra_via >= 0);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
