-- Varias cajas por sucursal, parte 1 «Caja que no falla» (spec 2026-12-03, D-M1…D-M4; hz:de3ca3e4:D1).
-- Todo ADITIVO: `cashRegisterId = NULL` es la «Caja principal», así que ninguna fila existente cambia de significado y los
-- caminos que no conocen las columnas (el binario viejo durante el despliegue, SoftRestaurant) siguen escribiendo en la principal.
-- Va en UNA transacción explícita (BEGIN … COMMIT): el DROP y el CREATE de cada único conviven en ella y no hay ventana sin
-- «una abierta». `lock_timeout` acota cada espera de candado a 5 s: si una tabla caliente está ocupada, la migración falla
-- entera (nada queda a medias) y se reintenta, en vez de formar una fila de escrituras detrás de ella.
-- `Payment` va AL FINAL: es la tabla más escrita y así su candado se toma lo más tarde posible y dura lo menos posible.
--
-- Rollback (no se corre):
--   DROP INDEX "CashDrawerSession_cashRegisterId_open_key", "Shift_cashRegisterId_open_key";
--   (recrear "CashDrawerSession_venueId_open_key" y "Shift_venueId_open_key" sin «AND "cashRegisterId" IS NULL»)
--   ALTER TABLE … DROP COLUMN … de cada columna nueva; DROP TABLE "CashRegister";

BEGIN;
SET LOCAL lock_timeout = '5s';

-- 1) Las cajas EXTRA. La principal no tiene fila.
CREATE TABLE "CashRegister" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "suggestedStartingAmount" DECIMAL(12,2),
    "archivedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "CashRegister_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "CashRegister_venueId_idx" ON "CashRegister"("venueId");
CREATE UNIQUE INDEX "CashRegister_venueId_name_key" ON "CashRegister"("venueId", "name");
ALTER TABLE "CashRegister" ADD CONSTRAINT "CashRegister_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 2) Columnas. Anulables o con default constante: en Postgres es sólo metadato, no reescribe la tabla.
ALTER TABLE "VenueSettings" ADD COLUMN "fondoSugeridoCajaPrincipal" DECIMAL(12,2);
ALTER TABLE "CashDrawerSession" ADD COLUMN "cashRegisterId" TEXT;
ALTER TABLE "Shift" ADD COLUMN "cashRegisterId" TEXT;
ALTER TABLE "Terminal" ADD COLUMN "cashRegisterId" TEXT,
ADD COLUMN "sinCaja" BOOLEAN NOT NULL DEFAULT false;

-- 3) Llaves foráneas, sin cascada: una caja se archiva, nunca se borra.
ALTER TABLE "CashDrawerSession" ADD CONSTRAINT "CashDrawerSession_cashRegisterId_fkey" FOREIGN KEY ("cashRegisterId") REFERENCES "CashRegister"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Shift" ADD CONSTRAINT "Shift_cashRegisterId_fkey" FOREIGN KEY ("cashRegisterId") REFERENCES "CashRegister"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "Terminal" ADD CONSTRAINT "Terminal_cashRegisterId_fkey" FOREIGN KEY ("cashRegisterId") REFERENCES "CashRegister"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 4) «Ninguna» y una caja a la vez es imposible (D-M2).
ALTER TABLE "Terminal" ADD CONSTRAINT "Terminal_sinCaja_sin_caja_check" CHECK (NOT ("sinCaja" AND "cashRegisterId" IS NOT NULL));

-- 5) Una abierta por caja (D-M3). Los de la principal conservan NOMBRE y COLUMNAS: `esChoqueDelUnico` (UNICO_CAJA_ABIERTA,
--    UNICO_TURNO_ABIERTO) y `cashDrawerIndexesReady` los reconocen igual. Los de las cajas extra son nuevos
--    (UNICO_CAJA_ABIERTA_EXTRA, UNICO_TURNO_ABIERTO_EXTRA en `src/services/shared/turnoDeCaja.ts`).
DROP INDEX "CashDrawerSession_venueId_open_key";
CREATE UNIQUE INDEX "CashDrawerSession_venueId_open_key" ON "CashDrawerSession"("venueId") WHERE "status" = 'OPEN' AND "cashRegisterId" IS NULL;
CREATE UNIQUE INDEX "CashDrawerSession_cashRegisterId_open_key" ON "CashDrawerSession"("cashRegisterId") WHERE "status" = 'OPEN' AND "cashRegisterId" IS NOT NULL;

DROP INDEX "Shift_venueId_open_key";
CREATE UNIQUE INDEX "Shift_venueId_open_key" ON "Shift"("venueId") WHERE "status" = 'OPEN' AND "cashRegisterId" IS NULL;
CREATE UNIQUE INDEX "Shift_cashRegisterId_open_key" ON "Shift"("cashRegisterId") WHERE "status" = 'OPEN' AND "cashRegisterId" IS NOT NULL;

-- 6) `Payment`, al final (D-M4). La llave nace NOT VALID: así no se recorre la tabla entera con su candado puesto (toda la
--    columna nace NULL). Se valida en la migración siguiente, que no frena escrituras. Desde ya se exige en toda fila nueva.
ALTER TABLE "Payment" ADD COLUMN "cashRegisterId" TEXT,
ADD COLUMN "sinCaja" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "horaDelCobro" TIMESTAMP(3);
ALTER TABLE "Payment" ADD CONSTRAINT "Payment_cashRegisterId_fkey" FOREIGN KEY ("cashRegisterId") REFERENCES "CashRegister"("id") ON DELETE RESTRICT ON UPDATE CASCADE NOT VALID;

COMMIT;
