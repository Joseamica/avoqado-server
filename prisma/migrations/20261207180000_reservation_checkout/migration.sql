-- hz:ea4f509b:D7 — «cita por pagar»: la cita de la página con anticipo en línea nace al pagar. Aditiva.

-- CreateEnum
CREATE TYPE "ReservationCheckoutStatus" AS ENUM ('ESPERANDO_PAGO', 'CREADA', 'VENCIDA', 'CANCELADA');

-- CreateTable
CREATE TABLE "ReservationCheckout" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "status" "ReservationCheckoutStatus" NOT NULL DEFAULT 'ESPERANDO_PAGO',
    "reservationId" TEXT NOT NULL,
    "confirmationCode" TEXT NOT NULL,
    "cancelSecret" TEXT NOT NULL,
    "solicitud" JSONB NOT NULL,
    "bloqueAceptado" JSONB NOT NULL,
    "holdId" TEXT,
    "depositAmount" DECIMAL(10,2) NOT NULL,
    "ecommerceMerchantId" TEXT NOT NULL,
    "successUrl" TEXT NOT NULL,
    "cancelUrl" TEXT NOT NULL,
    "checkoutSessionId" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "paymentIntentId" TEXT,
    "paidAt" TIMESTAMP(3),
    "failureReason" TEXT,
    "lastStripeCheckAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ReservationCheckout_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ReservationCheckout_reservationId_key" ON "ReservationCheckout"("reservationId");

-- CreateIndex
CREATE UNIQUE INDEX "ReservationCheckout_cancelSecret_key" ON "ReservationCheckout"("cancelSecret");

-- CreateIndex
CREATE UNIQUE INDEX "ReservationCheckout_holdId_key" ON "ReservationCheckout"("holdId");

-- CreateIndex
CREATE UNIQUE INDEX "ReservationCheckout_checkoutSessionId_key" ON "ReservationCheckout"("checkoutSessionId");

-- CreateIndex
CREATE INDEX "ReservationCheckout_status_expiresAt_idx" ON "ReservationCheckout"("status", "expiresAt");

-- CreateIndex
CREATE INDEX "ReservationCheckout_venueId_createdAt_idx" ON "ReservationCheckout"("venueId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ReservationCheckout_venueId_confirmationCode_key" ON "ReservationCheckout"("venueId", "confirmationCode");

-- AddForeignKey
ALTER TABLE "ReservationCheckout" ADD CONSTRAINT "ReservationCheckout_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ReservationCheckout" ADD CONSTRAINT "ReservationCheckout_holdId_fkey" FOREIGN KEY ("holdId") REFERENCES "SlotHold"("id") ON DELETE SET NULL ON UPDATE CASCADE;

