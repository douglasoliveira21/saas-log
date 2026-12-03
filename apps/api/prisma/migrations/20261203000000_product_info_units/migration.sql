-- Unidades dentro do pacote, apenas informativo (mostra quanto sai cada unidade). Não altera venda, estoque nem nota.
ALTER TABLE products ADD COLUMN info_units integer;
ALTER TABLE products ADD CONSTRAINT products_info_units_ck CHECK (info_units IS NULL OR (info_units >= 2 AND info_units <= 100000));
