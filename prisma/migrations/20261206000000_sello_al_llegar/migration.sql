-- Tarjeta de sellos, fase 3 (hz:ca384958:D4): sello al llegar a una clase o cita pagada con paquete.
--
-- 1. La reserva lleva la marca de su sello: `stampEligibleAt` (desde cuándo espera) y `stampProcessedAt` (cuándo el barrido la
--    decidió). Columnas nulas, sin default: Postgres no reescribe la tabla. Sin backfill: lo que ya estaba no tiene marca y el
--    barrido no lo toca.
-- 2. El libro de sellos sabe qué llegada dio cada sello: `StampEvent.reservationId`, SIN llave foránea a propósito (un INSERT con
--    FK toma KEY SHARE sobre la reserva, que el barrido tiene tomada).
-- 3. Índices únicos parciales (venueId, reservationId, part) por EARN y por REVERSAL: LA garantía de «cada parte de una llegada
--    se sella una vez» y «se revierte una vez», igual que los de la venta (20261112210000_loyalty_promotions).
--
-- Sin CONCURRENTLY: todo va en la transacción implícita del archivo. StampEvent es chica y los índices de Reservation nacen
-- sobre columnas recién creadas (todo null): el candado de escritura dura milisegundos.

ALTER TABLE "Reservation" ADD COLUMN "stampEligibleAt" TIMESTAMP(3);
ALTER TABLE "Reservation" ADD COLUMN "stampProcessedAt" TIMESTAMP(3);

ALTER TABLE "StampEvent" ADD COLUMN "reservationId" TEXT;

CREATE INDEX "Reservation_stampProcessedAt_stampEligibleAt_idx" ON "Reservation"("stampProcessedAt", "stampEligibleAt");

CREATE INDEX "StampEvent_reservationId_idx" ON "StampEvent"("reservationId");

CREATE UNIQUE INDEX "StampEvent_venueId_reservationId_part_earn_unique"
ON "StampEvent" ("venueId", "reservationId", "part")
WHERE "type" = 'EARN' AND "reservationId" IS NOT NULL;

CREATE UNIQUE INDEX "StampEvent_venueId_reservationId_part_reversal_unique"
ON "StampEvent" ("venueId", "reservationId", "part")
WHERE "type" = 'REVERSAL' AND "reservationId" IS NOT NULL;
