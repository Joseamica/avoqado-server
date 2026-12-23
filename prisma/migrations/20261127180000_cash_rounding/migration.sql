-- Redondeo de efectivo (spec 2026-11-27): modo del negocio y el ajuste aparte en el pago y en el evento del cajón.
-- Columnas con default constante: en Postgres 11+ no reescriben la tabla. Nada existente cambia (OFF y 0).
-- CreateEnum
CREATE TYPE "CashRoundingMode" AS ENUM ('OFF', 'DOWN', 'NEAREST', 'UP');

-- AlterTable
ALTER TABLE "VenueSettings" ADD COLUMN     "cashRoundingMode" "CashRoundingMode" NOT NULL DEFAULT 'OFF';

-- AlterTable
ALTER TABLE "Payment" ADD COLUMN     "cashRoundingAmount" DECIMAL(10,2) NOT NULL DEFAULT 0;

-- AlterTable
ALTER TABLE "CashDrawerEvent" ADD COLUMN     "cashRoundingAmount" DECIMAL(10,2) NOT NULL DEFAULT 0;

