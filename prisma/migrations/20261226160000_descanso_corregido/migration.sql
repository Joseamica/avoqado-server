-- Un descanso que corrigió o quitó el gerente desde Asistencia (hz:47a60776:D8). Columna nueva y opcional: Postgres no reescribe la
-- tabla y los descansos de hoy quedan en NULL.
-- Reversión (no se ejecuta): ALTER TABLE "time_entry_breaks" DROP COLUMN "corregidoAt";
SET LOCAL lock_timeout = '5s';

ALTER TABLE "time_entry_breaks" ADD COLUMN "corregidoAt" TIMESTAMP(3);
