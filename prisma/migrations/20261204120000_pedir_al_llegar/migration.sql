-- Pedir sin caja prendida (fase 1, pagar en caja), tarea 1: datos y ajuste.
--
-- Aditiva: ninguna fila existente cambia. El ajuste `prepareOnArrival` nace apagado para todos los negocios; las dos tablas
-- nuevas nacen vacías (el pedido guardado y la señal de la caja capaz de abrirlo, por aparato Y persona).

-- CreateEnum
CREATE TYPE "OnlineOrderGuardadoStatus" AS ENUM ('GUARDADO', 'LLEGO', 'CANCELADO', 'CANCELADO_POR_CLIENTA');

-- AlterTable
ALTER TABLE "OnlineOrderingSettings" ADD COLUMN     "prepareOnArrival" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "OnlineOrderGuardado" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "folio" TEXT NOT NULL,
    "trackingToken" TEXT NOT NULL,
    "idempotencyKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "request" JSONB NOT NULL,
    "total" DECIMAL(10,2) NOT NULL,
    "verifiedPhone" TEXT NOT NULL,
    "customerId" TEXT,
    "valeHasta" TIMESTAMP(3) NOT NULL,
    "abrimos" TIMESTAMP(3),
    "status" "OnlineOrderGuardadoStatus" NOT NULL DEFAULT 'GUARDADO',
    "orderId" TEXT,
    "llegoAt" TIMESTAMP(3),
    "cerradoAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OnlineOrderGuardado_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "OnlineOrderingCajaSignal" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "deviceKey" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "ultimaCapazAt" TIMESTAMP(3),
    "ultimaSinPermisoAt" TIMESTAMP(3),
    "ultimaViejaAt" TIMESTAMP(3),
    "lastSeenAt" TIMESTAMP(3) NOT NULL,
    "terminalId" TEXT,
    "appVersion" TEXT,

    CONSTRAINT "OnlineOrderingCajaSignal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OnlineOrderGuardado_trackingToken_key" ON "OnlineOrderGuardado"("trackingToken");

-- CreateIndex
CREATE UNIQUE INDEX "OnlineOrderGuardado_orderId_key" ON "OnlineOrderGuardado"("orderId");

-- CreateIndex
CREATE INDEX "OnlineOrderGuardado_venueId_status_valeHasta_idx" ON "OnlineOrderGuardado"("venueId", "status", "valeHasta");

-- CreateIndex
CREATE INDEX "OnlineOrderGuardado_venueId_verifiedPhone_status_valeHasta_idx" ON "OnlineOrderGuardado"("venueId", "verifiedPhone", "status", "valeHasta");

-- CreateIndex
CREATE INDEX "OnlineOrderGuardado_venueId_folio_idx" ON "OnlineOrderGuardado"("venueId", "folio");

-- CreateIndex
CREATE UNIQUE INDEX "OnlineOrderGuardado_venueId_idempotencyKey_key" ON "OnlineOrderGuardado"("venueId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "OnlineOrderingCajaSignal_venueId_lastSeenAt_idx" ON "OnlineOrderingCajaSignal"("venueId", "lastSeenAt");

-- CreateIndex
CREATE UNIQUE INDEX "OnlineOrderingCajaSignal_venueId_deviceKey_staffId_key" ON "OnlineOrderingCajaSignal"("venueId", "deviceKey", "staffId");

-- AddForeignKey
ALTER TABLE "OnlineOrderGuardado" ADD CONSTRAINT "OnlineOrderGuardado_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "OnlineOrderingCajaSignal" ADD CONSTRAINT "OnlineOrderingCajaSignal_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;
