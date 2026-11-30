-- Vincula o motorista a um veículo já cadastrado na frota.
ALTER TABLE "drivers" ADD COLUMN "vehicle_id" UUID;

CREATE INDEX "drivers_tenant_id_vehicle_id_idx" ON "drivers"("tenant_id", "vehicle_id");

ALTER TABLE "drivers" ADD CONSTRAINT "drivers_tenant_id_vehicle_id_fkey"
  FOREIGN KEY ("tenant_id", "vehicle_id") REFERENCES "vehicles"("tenant_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Aproveita cadastros antigos: placa digitada no motorista que corresponde a um veículo da frota.
UPDATE "drivers" d SET "vehicle_id" = v."id"
FROM "vehicles" v
WHERE d."vehicle_id" IS NULL AND d."plate" IS NOT NULL AND v."tenant_id" = d."tenant_id"
  AND upper(replace(replace(d."plate", '-', ''), ' ', '')) = upper(replace(replace(v."plate", '-', ''), ' ', ''));
