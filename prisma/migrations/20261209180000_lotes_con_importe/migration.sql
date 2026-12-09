-- «Lotes con importe» (hz:77bc0e80:D41, F1, T2): SÓLO agrega, sin carga. Seis columnas todas NULL (sin DEFAULT: no reescriben
-- filas) y la tabla del interruptor con su fila «lotes». Con el interruptor apagado el servidor responde exactamente lo de hoy; el
-- importe de los lotes lo carga la tarea de encendido, no esta migración.

-- AlterTable
ALTER TABLE "PurchaseOrderItem" ADD COLUMN     "valuedAtLineRate" BOOLEAN;

-- AlterTable
ALTER TABLE "RawMaterialMovement" ADD COLUMN     "cogsCredit" DECIMAL(18,2),
ADD COLUMN     "cogsCreditAfterReversal" BOOLEAN,
ADD COLUMN     "cogsCreditQuantity" DECIMAL(12,3);

-- AlterTable
ALTER TABLE "StockBatch" ADD COLUMN     "remainingValue" DECIMAL(18,2);

-- AlterTable
ALTER TABLE "InterVenueTransferAllocation" ADD COLUMN     "valueDispatched" DECIMAL(18,2);

-- CreateTable
CREATE TABLE "ValuationSwitch" (
    "id" TEXT NOT NULL,
    "loadedAt" TIMESTAMPTZ(3),
    "boletoHasta" TIMESTAMPTZ(3),
    "rescateEn" TIMESTAMPTZ(3),

    CONSTRAINT "ValuationSwitch_pkey" PRIMARY KEY ("id")
);

-- La única fila de esta fase: el interruptor «lotes», con las tres fechas nulas (la fila «deuda» llega en F4).
INSERT INTO "ValuationSwitch" ("id") VALUES ('lotes') ON CONFLICT DO NOTHING;
