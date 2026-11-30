ALTER TABLE customers ADD COLUMN credit_approved BOOLEAN NOT NULL DEFAULT false;
-- Clientes existentes preservam a política anterior. Clientes novos exigem autorização explícita.
UPDATE customers SET credit_approved = true;
ALTER TABLE sales_orders ADD COLUMN payment_term_id UUID, ADD COLUMN payment_term_name TEXT, ADD COLUMN payment_offsets INTEGER[] NOT NULL DEFAULT '{}';
ALTER TABLE negotiations ADD COLUMN down_payment DECIMAL(14,2) NOT NULL DEFAULT 0;
CREATE TABLE payment_terms (id UUID PRIMARY KEY, tenant_id UUID NOT NULL REFERENCES tenants(id), name TEXT NOT NULL, days INTEGER[] NOT NULL, active BOOLEAN NOT NULL DEFAULT true, seller_available BOOLEAN NOT NULL DEFAULT false, customer_id UUID, created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TIMESTAMP(3) NOT NULL, UNIQUE(tenant_id,id), FOREIGN KEY(tenant_id,customer_id) REFERENCES customers(tenant_id,id), CHECK(cardinality(days) BETWEEN 1 AND 36 AND 0 <= ALL(days) AND 1095 >= ALL(days)));
CREATE INDEX payment_terms_tenant_id_active_idx ON payment_terms(tenant_id,active);
CREATE TABLE customer_credit_entries (id UUID PRIMARY KEY, tenant_id UUID NOT NULL REFERENCES tenants(id), customer_id UUID NOT NULL, order_id UUID, return_id UUID, title_id UUID, amount DECIMAL(14,2) NOT NULL CHECK(amount <> 0), reason TEXT NOT NULL, created_by_id UUID, created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(tenant_id,return_id), FOREIGN KEY(tenant_id,customer_id) REFERENCES customers(tenant_id,id), FOREIGN KEY(tenant_id,order_id) REFERENCES sales_orders(tenant_id,id), FOREIGN KEY(tenant_id,return_id) REFERENCES return_requests(tenant_id,id), FOREIGN KEY(tenant_id,title_id) REFERENCES financial_titles(tenant_id,id));
CREATE INDEX customer_credit_entries_tenant_id_customer_id_idx ON customer_credit_entries(tenant_id,customer_id);
CREATE TABLE title_boleto_files (id UUID PRIMARY KEY, tenant_id UUID NOT NULL REFERENCES tenants(id), title_id UUID NOT NULL, content BYTEA NOT NULL, created_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(tenant_id,title_id), FOREIGN KEY(tenant_id,title_id) REFERENCES financial_titles(tenant_id,id));
GRANT SELECT, INSERT, UPDATE, DELETE ON payment_terms TO dh_app;
ALTER TABLE payment_terms ENABLE ROW LEVEL SECURITY; ALTER TABLE payment_terms FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payment_terms TO dh_app USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON customer_credit_entries TO dh_app;
ALTER TABLE customer_credit_entries ENABLE ROW LEVEL SECURITY; ALTER TABLE customer_credit_entries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON customer_credit_entries TO dh_app USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON title_boleto_files TO dh_app;
ALTER TABLE title_boleto_files ENABLE ROW LEVEL SECURITY; ALTER TABLE title_boleto_files FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON title_boleto_files TO dh_app USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
