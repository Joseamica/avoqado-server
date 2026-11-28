-- AlterEnum
ALTER TYPE "ReservationCheckInMethod" ADD VALUE 'KIOSK_CODE';

-- AlterTable
ALTER TABLE "Customer" ADD COLUMN "contactEditedByStaffAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Reservation" ADD COLUMN "contactEditedByStaffAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "KioskCheckInCode" (
    "id" TEXT NOT NULL,
    "venueId" TEXT NOT NULL,
    "reservationId" TEXT NOT NULL,
    "classSessionId" TEXT NOT NULL,
    "deliveries" INTEGER NOT NULL DEFAULT 0,
    "wrongAttempts" INTEGER NOT NULL DEFAULT 0,
    "lastDeliveryAt" TIMESTAMP(3),
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KioskCheckInCode_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "KioskCheckInCodeAttempt" (
    "attemptId" VARCHAR(64) NOT NULL,
    "venueId" TEXT NOT NULL,
    "codeId" TEXT NOT NULL,
    "outcome" VARCHAR(24) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "KioskCheckInCodeAttempt_pkey" PRIMARY KEY ("attemptId")
);

-- CreateIndex
CREATE UNIQUE INDEX "KioskCheckInCode_reservationId_classSessionId_key" ON "KioskCheckInCode"("reservationId", "classSessionId");

-- CreateIndex
CREATE INDEX "KioskCheckInCodeAttempt_codeId_idx" ON "KioskCheckInCodeAttempt"("codeId");

-- AddForeignKey
ALTER TABLE "KioskCheckInCode" ADD CONSTRAINT "KioskCheckInCode_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KioskCheckInCode" ADD CONSTRAINT "KioskCheckInCode_reservationId_fkey" FOREIGN KEY ("reservationId") REFERENCES "Reservation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KioskCheckInCodeAttempt" ADD CONSTRAINT "KioskCheckInCodeAttempt_venueId_fkey" FOREIGN KEY ("venueId") REFERENCES "Venue"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "KioskCheckInCodeAttempt" ADD CONSTRAINT "KioskCheckInCodeAttempt_codeId_fkey" FOREIGN KEY ("codeId") REFERENCES "KioskCheckInCode"("id") ON DELETE CASCADE ON UPDATE CASCADE;
