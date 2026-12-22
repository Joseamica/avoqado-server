import { Prisma } from '@prisma/client'

/**
 * ¿La venta `o` ("Order") se devolvió completa? Conserva su `PAID` (`summarizeRefunds`): se ve en el neto de la VENTA, sin la propina (la
 * barra se la puede quedar, y devolver sólo la propina no devuelve el pedido). Un abono devuelto deja la cuenta por pagar, así que no
 * cuenta.
 */
export const ventaDevuelta = Prisma.sql`o."paymentStatus" IN ('PAID', 'REFUNDED') AND EXISTS (
    SELECT 1 FROM "Payment" p WHERE p."orderId" = o.id AND p."venueId" = o."venueId" AND p.status = 'COMPLETED'
    HAVING bool_or(p.type = 'REFUND' AND p.amount < 0) AND SUM(p.amount) <= 0
  )`

/** ¿La venta `o` ("Order") tiene alguna devolución, aunque sea en parte? La de sólo propina no cuenta. */
export const algunaDevolucion = Prisma.sql`EXISTS (
    SELECT 1 FROM "Payment" p WHERE p."orderId" = o.id AND p."venueId" = o."venueId" AND p.status = 'COMPLETED'
      AND p.type = 'REFUND' AND p.amount < 0
  )`
