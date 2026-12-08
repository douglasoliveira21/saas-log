-- ICMS-ST cobrado anteriormente (CST 60 / CSOSN 500): valores por unidade informados na nota de venda.
ALTER TABLE products
  ADD COLUMN st_ret_base numeric(14,4),
  ADD COLUMN st_ret_pct numeric(7,4),
  ADD COLUMN st_ret_substitute numeric(14,4),
  ADD COLUMN st_ret_value numeric(14,4),
  ADD COLUMN st_ret_fcp_pct numeric(7,4),
  ADD CONSTRAINT products_st_ret_nonneg CHECK (
    coalesce(st_ret_base, 0) >= 0 AND coalesce(st_ret_substitute, 0) >= 0 AND coalesce(st_ret_value, 0) >= 0
    AND coalesce(st_ret_pct, 0) BETWEEN 0 AND 100 AND coalesce(st_ret_fcp_pct, 0) BETWEEN 0 AND 100);
