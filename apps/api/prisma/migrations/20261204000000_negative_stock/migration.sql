-- Venda com estoque negativo: o saldo pode ficar abaixo de zero, mas só quando a transação autoriza
-- (confirmação de pedido com a opção ligada). Qualquer outra redução abaixo de zero continua barrada pelo banco.
ALTER TABLE stock_balances DROP CONSTRAINT stock_on_hand_nonneg, DROP CONSTRAINT stock_available_nonneg;

CREATE FUNCTION stock_guard_negative() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  before_av integer := 0;
  after_av integer := NEW.on_hand - NEW.reserved - NEW.blocked;
BEGIN
  IF TG_OP = 'UPDATE' THEN before_av := OLD.on_hand - OLD.reserved - OLD.blocked; END IF;
  IF after_av < 0 AND after_av < before_av AND current_setting('app.allow_negative_stock', true) IS DISTINCT FROM 'on' THEN
    RAISE EXCEPTION 'stock_available_nonneg: disponível ficaria negativo' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;

CREATE TRIGGER stock_guard_negative BEFORE INSERT OR UPDATE ON stock_balances
  FOR EACH ROW EXECUTE FUNCTION stock_guard_negative();
