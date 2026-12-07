-- Marca de impressão do pedido: a equipe vê na lista de vendas o que já foi impresso, sem reimprimir à toa.
ALTER TABLE "sales_orders"
  ADD COLUMN "printed_at" TIMESTAMP(3),
  ADD COLUMN "printed_by_id" UUID,
  ADD COLUMN "print_count" INTEGER NOT NULL DEFAULT 0;
