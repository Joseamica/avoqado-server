/**
 * Vigencia del paquete desde la primera clase (hz:79185340:D6). Con el interruptor, la compra guarda `daysFromFirstClass` y su `expiresAt`
 * lo escribe SÓLO este módulo: fin del día (zona del negocio) que cae N días después del uso vivo más temprano, o `null` sin usos.
 * Diseño: `docs/superpowers/specs/2026-12-17-vigencia-primera-clase-design.md` del workspace («Regla», «Un solo escritor»).
 */
import { Prisma } from '@prisma/client'
import { addCivilDays, firstInstantOfDay, venueDayKey } from '@/utils/venueDateKeys'

/** El último milisegundo del día del negocio que cae `dias` días después del día de `primera`: ese día se sirve completo. */
export function vencimientoDesde(primera: Date, dias: number, timezone: string): Date {
  return new Date(firstInstantOfDay(addCivilDays(venueDayKey(primera, timezone), dias + 1), timezone) - 1)
}

export type UsoVivo = { reservationId: string | null; hora: Date }

/** Lo más temprano que se puede reservar sin dejar fuera un uso que HOY cabe (inicio de ese día, zona del negocio); `null` = cualquier fecha. */
export function noAntesDe(usos: UsoVivo[], vence: Date | null, dias: number, timezone: string): Date | null {
  if (!vence) return null
  // Cabe hoy = antes del vencimiento guardado. Una que el estudio movió fuera ya no cuenta.
  const caben = usos.filter(u => u.hora < vence).map(u => u.hora.getTime())
  if (caben.length === 0) return null
  return new Date(firstInstantOfDay(addCivilDays(venueDayKey(new Date(Math.max(...caben)), timezone), -dias), timezone))
}

/**
 * Los usos vivos de cada compra, del más temprano al último. Vivo = la suma de `REDEEM` y `REFUND` de esa reserva o ese pedido en esa
 * compra es menor que 0, o un cambio de clase hecho cuando la clase ya había empezado (la liga real, no el motivo escrito). Hora: la de
 * la clase; en una cita, la de la reserva; un pedido en línea, la hora en que se pidió; un canje a mano, su `createdAt`. `ADJUST` y
 * `PURCHASE` no cuentan.
 * El pedido guardado va antes que la cuenta: aunque ya haya nacido la suya, su regreso copia el origen del gasto, `guardadoId` (hz:a5bfc2b4:D1).
 * Una reserva cambiada de clase usa SU hora (la de la clase al cambiarse), para «tardío» y como hora del uso: mover la clase sólo mueve
 * las reservas vivas, así que el estudio que corre después la clase vieja no vuelve uso un cambio hecho a tiempo (Codex código r1 H1).
 * Es para compras NO devueltas: la devolución de la compra entera escribe un `REFUND` negativo sin reserva, que aquí se leería como un
 * uso (`recalcularVigencia` salta las `REFUNDED`).
 */
export async function usosVivos(db: Prisma.TransactionClient, purchaseIds: string[]): Promise<Map<string, UsoVivo[]>> {
  const usos = new Map<string, UsoVivo[]>()
  if (purchaseIds.length === 0) return usos
  const filas = await db.$queryRaw<{ compra: string; reservationId: string | null; hora: Date }[]>`
    SELECT t."creditPackPurchaseId" AS compra, r.id AS "reservationId",
      CASE WHEN r."changedToReservationId" IS NOT NULL THEN r."startsAt"
           ELSE COALESCE(cs."startsAt", r."startsAt", MIN(t."createdAt")) END AS hora
    FROM "CreditTransaction" t
    LEFT JOIN "Reservation" r ON r.id = t."reservationId"
    LEFT JOIN "ClassSession" cs ON cs.id = r."classSessionId"
    WHERE t."creditPackPurchaseId" IN (${Prisma.join(purchaseIds)}) AND t.type IN ('REDEEM','REFUND')
    GROUP BY t."creditPackPurchaseId", COALESCE(r.id, t."guardadoId", t."orderId", t.id), r.id, cs.id
    HAVING SUM(t.quantity) < 0
        OR (r."changedToReservationId" IS NOT NULL AND r."cancelledAt" >= r."startsAt")
    ORDER BY hora, compra, "reservationId"`
  for (const { compra, reservationId, hora } of filas) {
    const lista = usos.get(compra) ?? []
    lista.push({ reservationId, hora })
    usos.set(compra, lista)
  }
  return usos
}

/** El `expiresAt` que quedó en cada compra CON el interruptor; las normales no salen en el mapa. */
export async function recalcularVigencia(tx: Prisma.TransactionClient, purchaseIds: string[]): Promise<Map<string, Date | null>> {
  const vigencias = new Map<string, Date | null>()
  if (purchaseIds.length === 0) return vigencias
  // FOR NO KEY UPDATE y no FOR UPDATE: no choca con el FOR KEY SHARE que guardar un CreditTransaction ya tomó sobre su compra; con
  // FOR UPDATE, dos canjes de la misma compra se interbloquearían. En orden de id, como los demás candados de compras.
  const compras = await tx.$queryRaw<{ id: string; dias: number; timezone: string }[]>`
    SELECT p.id, p."daysFromFirstClass" AS dias, v.timezone
    FROM "CreditPackPurchase" p
    JOIN "Venue" v ON v.id = p."venueId"
    WHERE p.id IN (${Prisma.join(purchaseIds)}) AND p."daysFromFirstClass" IS NOT NULL AND p.status <> 'REFUNDED'
    ORDER BY p.id
    FOR NO KEY UPDATE OF p`
  if (compras.length === 0) return vigencias
  const usos = await usosVivos(
    tx,
    compras.map(c => c.id),
  )
  // ponytail: una escritura por compra; mover una clase toca a lo más su cupo de compras. Un solo UPDATE si eso crece.
  for (const { id, dias, timezone } of compras) {
    const primera = usos.get(id)?.[0]
    const expiresAt = primera ? vencimientoDesde(primera.hora, dias, timezone) : null
    // Siempre se escribe, aunque la fecha no cambie: quien mueve una clase (SERIALIZABLE) se entera así de que su foto quedó vieja
    // frente a una cancelación (READ COMMITTED), y el reintento que ya existe la repite en vez de guardar una fecha que cuenta una reserva cancelada.
    await tx.creditPackPurchase.update({ where: { id }, data: { expiresAt } })
    vigencias.set(id, expiresAt)
  }
  return vigencias
}

/** Recalcula las compras con el interruptor que pagaron esas reservas (una, o todas las de una clase que cambió de hora). */
export async function recalcularVigenciaDeReservas(tx: Prisma.TransactionClient, reservas: Prisma.ReservationWhereInput): Promise<void> {
  // Un filtro vacío (o con todo `undefined`) casaría TODAS las reservas: no se recorre la base entera por un id que faltó.
  if (!Object.values(reservas).some(v => v !== undefined)) return
  // groupBy = una fila por compra, en la base (el `distinct` de findMany deduplica en memoria).
  const compras = await tx.creditTransaction.groupBy({
    by: ['creditPackPurchaseId'],
    where: { reservation: reservas, creditPackPurchase: { daysFromFirstClass: { not: null } } },
  })
  await recalcularVigencia(
    tx,
    compras.map(c => c.creditPackPurchaseId),
  )
}
