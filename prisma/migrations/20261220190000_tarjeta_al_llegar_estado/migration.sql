-- hz:be9ff982:D1: pedido pagado con tarjeta al pedir que espera a la clienta. Sola en su archivo: PostgreSQL no deja usar un valor de
-- enum recién agregado dentro de la misma transacción, y ninguna sentencia de esta migración lo usa.
ALTER TYPE "public"."OnlineOrderStatus" ADD VALUE IF NOT EXISTS 'AWAITING_ARRIVAL';
