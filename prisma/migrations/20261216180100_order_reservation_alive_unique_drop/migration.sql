-- hz:e1c9f36f:D3 — el índice viejo de «una cuenta viva por reserva» ya lo contiene `Order_reservationId_alive_or_merged_key`
-- (migración anterior): todo par que el viejo rechazaba, el nuevo también. CONCURRENTLY para no frenar los cobros mientras se quita.
DROP INDEX CONCURRENTLY IF EXISTS "Order_reservationId_alive_key";
