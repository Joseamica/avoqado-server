-- hz:9d7aece9:D2 (fase 3b de Facturación): la configuración fiscal de un comercio es de UNA sucursal, y el QR del ticket del negocio deja de
-- depender de sus comercios. Tabla chica (una fila por comercio agregado en Facturación).

-- 1. La sucursal de cada fila es la de su RFC.
ALTER TABLE "MerchantFiscalConfig" ADD COLUMN "venueId" TEXT;
UPDATE "MerchantFiscalConfig" c SET "venueId" = e."venueId" FROM "FiscalEmisor" e WHERE e."id" = c."fiscalEmisorId";
ALTER TABLE "MerchantFiscalConfig" ALTER COLUMN "venueId" SET NOT NULL;

-- 2. Una por (sucursal, comercio) en vez de una por comercio en toda la plataforma.
DROP INDEX "MerchantFiscalConfig_merchantAccountId_key";
DROP INDEX "MerchantFiscalConfig_ecommerceMerchantId_key";
CREATE UNIQUE INDEX "MerchantFiscalConfig_venueId_merchantAccountId_key" ON "MerchantFiscalConfig"("venueId", "merchantAccountId");
CREATE UNIQUE INDEX "MerchantFiscalConfig_venueId_ecommerceMerchantId_key" ON "MerchantFiscalConfig"("venueId", "ecommerceMerchantId");

-- 3. La fila de una sucursal nunca apunta al RFC de otra.
CREATE UNIQUE INDEX "FiscalEmisor_id_venueId_key" ON "FiscalEmisor"("id", "venueId");
ALTER TABLE "MerchantFiscalConfig" DROP CONSTRAINT "MerchantFiscalConfig_fiscalEmisorId_fkey";
ALTER TABLE "MerchantFiscalConfig" ADD CONSTRAINT "MerchantFiscalConfig_fiscalEmisorId_venueId_fkey"
  FOREIGN KEY ("fiscalEmisorId", "venueId") REFERENCES "FiscalEmisor"("id", "venueId") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 4. El interruptor del negocio arranca con lo que HOY le resulta a lo cobrado sin terminal, para que nada cambie al publicar: prendido sólo si
-- algún comercio factura y todos los que facturan tienen la autofactura. No se toca un RFC sin comercios (ya lo eligió su dueño) ni un negocio
-- con varios RFC (lo cobrado sin terminal no se factura, y un comercio nuevo nacería prendido).
UPDATE "FiscalEmisor" e SET "autofacturaSinComercio" = r."prendido"
FROM (
  SELECT "fiscalEmisorId", coalesce(bool_and("autofacturaEnabled") FILTER (WHERE "facturacionEnabled"), false) AS "prendido"
  FROM "MerchantFiscalConfig" GROUP BY "fiscalEmisorId"
) r
WHERE r."fiscalEmisorId" = e."id" AND e."autofacturaSinComercio" <> r."prendido"
  AND NOT EXISTS (SELECT 1 FROM "FiscalEmisor" otro WHERE otro."venueId" = e."venueId" AND otro."id" <> e."id");
