-- hz:52819893:D6: el SERVIDOR recuerda el efectivo EN VIVO que rechazó porque la cuenta ya no lo admitía (ya pagada, cancelada o con
-- el saldo cambiado) y repite esa respuesta a la misma llave. Tabla nueva y vacía: no toca filas existentes.
-- CreateTable
CREATE TABLE "CobroRechazado" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "idempotencyKey" VARCHAR(64) NOT NULL,
    "orderId" TEXT NOT NULL,
    "statusCode" INTEGER NOT NULL,
    "message" TEXT NOT NULL,
    "code" TEXT,
    "details" JSONB,
    "amountCents" INTEGER,
    "tipCents" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CobroRechazado_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "CobroRechazado_venueId_idempotencyKey_key" ON "CobroRechazado"("venueId", "idempotencyKey");
