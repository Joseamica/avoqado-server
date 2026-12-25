-- hz:0e9fdf20:D1: el anticipo que pide el personal en una cita ya agendada. Tres fechas opcionales: aditiva, sin default ni índice.
ALTER TABLE "Reservation"
  ADD COLUMN "depositRequestedAt" TIMESTAMP(3),
  ADD COLUMN "depositLinkSentAt" TIMESTAMP(3),
  ADD COLUMN "depositSettledAt" TIMESTAMP(3);
