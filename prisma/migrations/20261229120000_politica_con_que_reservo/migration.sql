-- Quien ya reservó conserva su política de cancelación (hz:2790c379:D2).
--  · ReservationSettings.politicasAnteriores: cómo estaban los ajustes de cancelar antes de cada cambio.
--  · Reservation.politicaDesde: cuándo aceptó, si fue antes de que existiera su fila (cambió de clase, o pagó y la cita se creó después).
-- Sólo agrega dos columnas opcionales (Postgres no reescribe las tablas).
-- Reversión (no se ejecuta): ALTER TABLE "ReservationSettings" DROP COLUMN "politicasAnteriores"; ALTER TABLE "Reservation" DROP COLUMN "politicaDesde";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "ReservationSettings" ADD COLUMN "politicasAnteriores" JSONB;
ALTER TABLE "Reservation" ADD COLUMN "politicaDesde" TIMESTAMP(3);
