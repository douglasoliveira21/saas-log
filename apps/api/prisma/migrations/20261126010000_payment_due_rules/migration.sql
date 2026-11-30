-- Regras de vencimento do boleto (padrão da empresa, por vendedor ou por cliente).
ALTER TABLE "sales_orders" ADD COLUMN "due_day" INTEGER;
ALTER TABLE sales_orders ADD CONSTRAINT sales_orders_due_day CHECK (due_day IS NULL OR due_day BETWEEN 1 AND 31);

CREATE TABLE "payment_due_rules" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "salesperson_id" UUID,
    "customer_id" UUID,
    "days" INTEGER[],
    "min_days" INTEGER NOT NULL DEFAULT 1,
    "locked" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "payment_due_rules_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "payment_due_rules_tenant_id_idx" ON "payment_due_rules"("tenant_id");
-- Uma regra por alvo
CREATE UNIQUE INDEX payment_due_rules_default_key ON payment_due_rules(tenant_id) WHERE salesperson_id IS NULL AND customer_id IS NULL;
CREATE UNIQUE INDEX payment_due_rules_salesperson_key ON payment_due_rules(tenant_id, salesperson_id) WHERE salesperson_id IS NOT NULL;
CREATE UNIQUE INDEX payment_due_rules_customer_key ON payment_due_rules(tenant_id, customer_id) WHERE customer_id IS NOT NULL;

ALTER TABLE "payment_due_rules" ADD CONSTRAINT "payment_due_rules_tenant_id_salesperson_id_fkey" FOREIGN KEY ("tenant_id", "salesperson_id") REFERENCES "salespeople"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "payment_due_rules" ADD CONSTRAINT "payment_due_rules_tenant_id_customer_id_fkey" FOREIGN KEY ("tenant_id", "customer_id") REFERENCES "customers"("tenant_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;

GRANT SELECT, INSERT, UPDATE, DELETE ON payment_due_rules TO dh_app;
ALTER TABLE payment_due_rules ENABLE ROW LEVEL SECURITY; ALTER TABLE payment_due_rules FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON payment_due_rules TO dh_app USING (tenant_id = app_tenant_id()) WITH CHECK (tenant_id = app_tenant_id());
ALTER TABLE payment_due_rules ADD CONSTRAINT payment_due_rules_valid CHECK (
  NOT (salesperson_id IS NOT NULL AND customer_id IS NOT NULL)
  AND days IS NOT NULL AND cardinality(days) BETWEEN 1 AND 31 AND 1 <= ALL (days) AND 31 >= ALL (days)
  AND min_days BETWEEN 0 AND 90
);
