-- Kiosco (30-nov-2026): botón «Coach» de un paso y compra confirmada.
--
-- 1. La moneda del cobro de un paquete en línea. Opcional, sin valor por defecto ni relleno: en PostgreSQL agregar una columna
--    así no reescribe la tabla (sólo toma el candado un instante). null = compras de antes: el recibo usa la del paquete.
ALTER TABLE "CreditPackPurchase" ADD COLUMN "currency" TEXT;

-- 2. Cada toque de «Registrar» del coach con su actionId: el reintento con el mismo actionId devuelve el primer resultado.
CREATE TABLE "KioskCoachAction" (
    "actionId" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "result" JSONB NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KioskCoachAction_pkey" PRIMARY KEY ("actionId")
);

CREATE INDEX "KioskCoachAction_venueId_createdAt_idx" ON "KioskCoachAction"("venueId", "createdAt");

ALTER TABLE "KioskCoachAction" ADD CONSTRAINT "KioskCoachAction_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
