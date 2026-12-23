-- hz:e1c9f36f:D3 — UNA cuenta por reserva, también cuando su cuenta se juntó con otra («Fusionar cuentas»).
--
-- `Order_reservationId_alive_key` dejaba de ver la cuenta de la cita en cuanto la fusión la cancelaba (CANCELLED con
-- `mergedIntoOrderId`), aunque su servicio siguiera por cobrar en la cuenta destino: otra llegada o una venta del POS ligada a la cita
-- podía abrir una segunda cuenta y cobrar el servicio dos veces, también cruzándose con la fusión en el mismo segundo (Codex r2 #1).
-- Con este predicado la cuenta unida sigue ocupando su reserva antes y después de la fusión (la fusión escribe `status` y
-- `mergedIntoOrderId` en el mismo UPDATE), y la base es la única autoridad para todo escritor.
--
-- Es más estricto que el índice viejo (lo contiene), así que el viejo se quita en la migración siguiente, en su propio archivo.
--
-- CONCURRENTLY, un statement por archivo, sin BEGIN/COMMIT (precedente: 20260822150000_order_reservation_alive_unique).
-- ANTES de aplicar en prod: `npx tsx scripts/audit-duplicate-reservation-orders.ts` debe salir «Sin duplicados» (agrupa con este
-- predicado). Medido el 16-dic-2026: 0 cuentas de cita unidas en producción.
--
-- RUNBOOK si falla a medias: un CREATE INDEX CONCURRENTLY interrumpido deja un índice INVÁLIDO que bloquea el reintento:
--   SELECT indexrelid::regclass, indisvalid FROM pg_index
--    WHERE indexrelid = '"Order_reservationId_alive_or_merged_key"'::regclass;
--   DROP INDEX CONCURRENTLY IF EXISTS "Order_reservationId_alive_or_merged_key";  -- sólo si indisvalid = false
--   y volver a correr `prisma migrate deploy` (o `migrate resolve --rolled-back` + deploy).
--
-- El nombre debe llevar «reservationId»: la llegada reconoce así su choque (checkIn.service, rama P2002).
CREATE UNIQUE INDEX CONCURRENTLY "Order_reservationId_alive_or_merged_key"
  ON "Order" ("reservationId")
  WHERE "reservationId" IS NOT NULL AND ("status" NOT IN ('CANCELLED', 'DELETED') OR "mergedIntoOrderId" IS NOT NULL);
