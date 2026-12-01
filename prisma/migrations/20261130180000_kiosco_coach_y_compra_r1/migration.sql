-- Kiosco (30-nov-2026), correcciones de la revisión de código r1.
--
-- 1. La foto del recibo al entregar (r1 #16). Opcional, sin valor por defecto ni relleno: en PostgreSQL agregar una columna
--    así no reescribe la tabla. null = compras de antes: el recibo usa el catálogo.
ALTER TABLE "CreditPackPurchase" ADD COLUMN "receiptSnapshot" JSONB;

-- 2. El registro por actionId también guarda el fallo de un PIN malo (sin persona), para no contarlo dos veces (r1 #2).
ALTER TABLE "KioskCoachAction" ALTER COLUMN "staffId" DROP NOT NULL;
