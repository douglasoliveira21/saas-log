-- Emissão de boleto e Pix pelo banco (Sicoob): dados extras do convênio e as cobranças emitidas.
ALTER TABLE bank_integrations
  ADD COLUMN client_number text,                       -- número do cliente/beneficiário no Sisbr (numeroCliente)
  ADD COLUMN settlement_account_id uuid,               -- conta financeira que recebe a baixa automática
  ADD COLUMN fine_pct numeric(5,2) NOT NULL DEFAULT 0, -- multa após o vencimento (%)
  ADD COLUMN interest_month_pct numeric(5,2) NOT NULL DEFAULT 0, -- juros de mora (% ao mês)
  ADD COLUMN boleto_with_pix boolean NOT NULL DEFAULT true,       -- boleto híbrido (QR Code Pix no boleto)
  ADD COLUMN use_fiscal_certificate boolean NOT NULL DEFAULT true, -- usa o certificado A1 já cadastrado no fiscal
  ADD COLUMN boleto_webhook_id text,
  ADD COLUMN pix_webhook_at timestamp,
  ADD COLUMN last_test_at timestamp,
  ADD COLUMN last_test_result text;

CREATE TABLE bank_charges (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title_id uuid NOT NULL,
  kind text NOT NULL,                 -- BOLETO | PIX
  provider text NOT NULL DEFAULT 'SICOOB',
  environment text NOT NULL,
  status text NOT NULL DEFAULT 'PENDING', -- PENDING | ISSUED | PAID | CANCELLED | FAILED
  amount numeric(14,2) NOT NULL,
  due_date timestamp,
  our_number text,                    -- nossoNumero (boleto)
  digitable_line text,
  barcode text,
  txid text,                          -- Pix
  pix_copy_paste text,
  pdf bytea,
  paid_amount numeric(14,2),
  paid_at timestamp,
  settlement_id uuid,
  error text,
  bank_status text,
  last_checked_at timestamp,
  created_by_id uuid,
  created_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT bank_charges_title_fk FOREIGN KEY (tenant_id, title_id) REFERENCES financial_titles(tenant_id, id),
  CONSTRAINT bank_charges_kind_ck CHECK (kind IN ('BOLETO', 'PIX')),
  CONSTRAINT bank_charges_status_ck CHECK (status IN ('PENDING', 'ISSUED', 'PAID', 'CANCELLED', 'FAILED'))
);
CREATE UNIQUE INDEX bank_charges_tenant_id_uq ON bank_charges (tenant_id, id);
CREATE UNIQUE INDEX bank_charges_our_number_uq ON bank_charges (tenant_id, our_number) WHERE our_number IS NOT NULL;
CREATE UNIQUE INDEX bank_charges_txid_uq ON bank_charges (tenant_id, txid) WHERE txid IS NOT NULL;
-- no máximo uma cobrança viva (emitindo ou emitida) por título e tipo: evita boleto em dobro
CREATE UNIQUE INDEX bank_charges_one_live_uq ON bank_charges (tenant_id, title_id, kind) WHERE status IN ('PENDING', 'ISSUED');
CREATE INDEX bank_charges_open_idx ON bank_charges (tenant_id, status, last_checked_at);

GRANT SELECT, INSERT, UPDATE ON bank_charges TO dh_app;
ALTER TABLE bank_charges ENABLE ROW LEVEL SECURITY;
ALTER TABLE bank_charges FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON bank_charges TO dh_app
  USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());

-- Varredura periódica: empresas com cobrança em aberto (sem expor dados de outras empresas).
CREATE FUNCTION list_bank_charge_tenants() RETURNS TABLE (tenant_id uuid)
LANGUAGE sql SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT DISTINCT tenant_id FROM bank_charges WHERE status IN ('ISSUED', 'PENDING')
$$;
REVOKE ALL ON FUNCTION list_bank_charge_tenants() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION list_bank_charge_tenants() TO dh_app;

-- Novo aviso ao cliente: boleto emitido (e-mail com o PDF).
ALTER TABLE notification_rules DROP CONSTRAINT notification_rules_valid;
ALTER TABLE notification_rules ADD CONSTRAINT notification_rules_valid CHECK (type IN ('INVOICE_DUE', 'ORDER_STATUS', 'INVOICE_ISSUED', 'BOLETO_ISSUED', 'COLLECTION') AND days_before BETWEEN 0 AND 30 AND min_overdue_days BETWEEN 1 AND 90 AND repeat_every_days BETWEEN 1 AND 90);
