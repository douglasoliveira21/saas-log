REVOKE UPDATE, DELETE ON customer_credit_entries FROM dh_app;
ALTER TABLE sales_orders ADD CONSTRAINT sales_orders_payment_term_fkey FOREIGN KEY (tenant_id, payment_term_id) REFERENCES payment_terms(tenant_id, id);
