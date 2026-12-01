-- Venda por caixa fechada ou por unidade. O estoque e a quantidade do item continuam sempre em UNIDADES;
-- o produto guarda quantas unidades tem em cada caixa e o item guarda como foi vendido (para exibir e conferir o preço).
ALTER TABLE products ADD COLUMN units_per_box integer;
ALTER TABLE products ADD CONSTRAINT products_units_per_box_ck CHECK (units_per_box IS NULL OR (units_per_box >= 2 AND units_per_box <= 100000));

ALTER TABLE sales_order_items
  ADD COLUMN sell_mode text NOT NULL DEFAULT 'UNIT',
  ADD COLUMN pack_size integer,
  ADD COLUMN pack_price numeric(14,2);
ALTER TABLE sales_order_items ADD CONSTRAINT sales_order_items_sell_mode_ck CHECK (sell_mode IN ('UNIT', 'PACK') AND (sell_mode = 'UNIT' OR (pack_size >= 2 AND pack_price IS NOT NULL)));

ALTER TABLE quote_items
  ADD COLUMN sell_mode text NOT NULL DEFAULT 'UNIT',
  ADD COLUMN pack_size integer,
  ADD COLUMN pack_price numeric(14,2);
ALTER TABLE quote_items ADD CONSTRAINT quote_items_sell_mode_ck CHECK (sell_mode IN ('UNIT', 'PACK') AND (sell_mode = 'UNIT' OR (pack_size >= 2 AND pack_price IS NOT NULL)));
