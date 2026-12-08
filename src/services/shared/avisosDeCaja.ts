/**
 * hz:de3ca3e4:D1 (plan v12 §8 + v12.1 B4): los avisos de caja, con constancia durable POR PERSONA.
 *
 * - «Llegó después»: cada movimiento que entró a una caja ya cerrada (`posteriorAlCierre`) avisa a OWNER y ADMIN activos y a quien
 *   la cerró (si sigue activo, sea cual sea su rol). Quién ya lo recibió queda en `CashDrawerEvent.avisadosA`; con todos, `avisadoAt`.
 * - «Efectivo sin corte»: un aviso por pago a OWNER y ADMIN, sólo si la sucursal alguna vez tuvo caja (B6). La constancia es un
 *   `PaymentEffect` `CAJA_SIN_CORTE:<paymentId>:<staffId>` (ya hecho, nunca lo toma el trabajador de efectos).
 *
 * B4: la fila del buzón y su constancia se escriben en la MISMA transacción, bajo `pg_advisory_xact_lock` por pago (o por evento si
 * no es de un pago), así los dos barridos nunca avisan dos veces a la misma persona del mismo cobro. Si después nace el movimiento
 * posterior de un cobro que ya avisó como «sin corte», su `avisadosA` arranca con quienes ya lo recibieron; el firmante, que no lo
 * recibió, sí lo recibe.
 *
 * La fila del buzón se escribe dentro de la transacción; la entrega (socket de la campana y los canales que la persona eligió para
 * este tipo de aviso) sale DESPUÉS del commit, con la misma pieza que `sendNotification` (`entregarNotificacion`). Si la entrega
 * falla, la fila ya está: la campana la ve en su siguiente lectura.
 *
 * A2: el cobro de un aparato en «Ninguna» (`Payment.sinCaja`, sin caja a propósito) sale en la lista de «sin corte» pero no avisa.
 */
import { NotificationChannel, NotificationPriority, NotificationType, Prisma, StaffRole } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { utcTs } from '../../utils/sqlDates'
import { sqlSinCorte } from './efectivoSinCorte'
import { conRedondeo, porMonto } from '../mobile/avisoDeVentaSinRed'

export const KIND_SIN_CORTE = 'CAJA_SIN_CORTE'
const ENTIDAD_POSTERIOR = 'CajaLlegoDespues'
const ENTIDAD_SIN_CORTE = 'EfectivoSinCorte'
/** ponytail: tope de destinatarios por negocio (OWNER + ADMIN activos); un negocio con más sería un dato roto, no una sucursal real. */
const MAX_DESTINATARIOS = 200
const SIN_DESTINATARIOS = 'ninguno'
const PREFIJOS_DE_PAGO = ['srv-cash-sale:', 'srv-refund:', 'srv-third-party:']
const MXN = new Intl.NumberFormat('es-MX', { style: 'currency', currency: 'MXN' })

type Tx = Prisma.TransactionClient

const constanciaSinCorte = (paymentId: string, staffId: string) => `${KIND_SIN_CORTE}:${paymentId}:${staffId}`

/** El pago de un movimiento escrito por el servidor (venta, devolución o de un tercero); `null` si es un movimiento a mano. */
export function pagoDelMovimiento(localId: string | null | undefined): string | null {
  const prefijo = localId ? PREFIJOS_DE_PAGO.find(p => localId.startsWith(p)) : undefined
  return prefijo ? localId!.slice(prefijo.length) || null : null
}

async function candado(tx: Tx, llave: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${llave}))`
}

/** OWNER y ADMIN activos del negocio, más `extra` (quien cerró) si sigue activo en él. */
async function destinatarios(tx: Tx, venueId: string, extra: string | null): Promise<string[]> {
  const filas = await tx.staffVenue.findMany({
    where: {
      venueId,
      active: true,
      OR: [{ role: { in: [StaffRole.OWNER, StaffRole.ADMIN] } }, ...(extra ? [{ staffId: extra }] : [])],
    },
    select: { staffId: true },
    orderBy: { id: 'asc' },
    take: MAX_DESTINATARIOS,
  })
  return [...new Set(filas.map(f => f.staffId))]
}

/** Quiénes ya recibieron el aviso de «sin corte» de este pago (sus constancias). */
async function yaAvisadosSinCorte(tx: Tx, venueId: string, paymentId: string): Promise<string[]> {
  const filas = await tx.paymentEffect.findMany({
    where: { venueId, paymentId, kind: KIND_SIN_CORTE },
    select: { dedupeKey: true },
    take: MAX_DESTINATARIOS + 1,
  })
  return filas.map(f => f.dedupeKey.split(':')[2]).filter(s => s && s !== SIN_DESTINATARIOS)
}

const aCentavos = (v: Prisma.Decimal | number) => Math.round(Math.abs(Number(v)) * 100)

/**
 * « por $40.00», o con redondeo de efectivo la frase del aviso viejo (A5): « por $39.92 ($40.00 en efectivo, incluye redondeo
 * +$0.08)». `efectivo` = lo que entró (con propina y ajuste); `pago` = su cobro, si se conoce.
 */
function porElMonto(efectivo: Prisma.Decimal | number, pago: { amount: Prisma.Decimal; cashRoundingAmount: Prisma.Decimal | null } | null) {
  const redondeo = pago?.cashRoundingAmount ? Math.round(Number(pago.cashRoundingAmount) * 100) : 0
  if (!pago || redondeo === 0) return ` por ${MXN.format(aCentavos(efectivo) / 100)}`
  return (
    porMonto({ montoCents: aCentavos(pago.amount) }) + conRedondeo({ cashRoundingCents: redondeo, cashRetainedCents: aCentavos(efectivo) })
  )
}

/**
 * A4: después del commit, lo que `sendNotification` hace además de la fila: socket de la campana y los canales que la persona eligió
 * para avisos (ALERT). Si la persona los apagó o está en su horario de silencio, sólo la campana (la fila ya existe). Nunca lanza.
 */
async function entregar(ids: string[]): Promise<void> {
  if (!ids.length) return
  try {
    const { entregarNotificacion, getNotificationPreferences, isWithinQuietHours } = await import('../dashboard/notification.service')
    const filas = await prisma.notification.findMany({
      where: { id: { in: ids } },
      include: { recipient: { select: { id: true, email: true, phone: true, firstName: true, lastName: true } } },
      take: ids.length,
    })
    for (const fila of filas) {
      const pref = await getNotificationPreferences(fila.recipientId, fila.venueId ?? '', NotificationType.ALERT)
      const silencio = !pref.enabled || isWithinQuietHours(pref.quietStart, pref.quietEnd)
      const canales = !silencio && pref.channels?.length ? pref.channels : [NotificationChannel.IN_APP]
      await entregarNotificacion(fila, canales).catch(error =>
        logger.error('[CAJA] no se pudo entregar un aviso de caja (la fila ya está en el buzón)', {
          notificationId: fila.id,
          error: error instanceof Error ? error.message : String(error),
        }),
      )
    }
  } catch (error) {
    logger.error('[CAJA] no se pudieron entregar avisos de caja (las filas ya están en el buzón)', {
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

const aLas = (d: Date, zona: string) =>
  d.toLocaleString('es-MX', { timeZone: zona, day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

const QUE_LLEGO: Record<string, string> = {
  CASH_SALE: 'una venta en efectivo',
  CASH_REFUND: 'una devolución en efectivo',
  PAY_IN: 'un ingreso de efectivo',
  PAY_OUT: 'un retiro de efectivo',
}

/** Un barrido de los movimientos posteriores sin aviso. Devuelve cuántos quedaron avisados. Nunca lanza por uno: sigue con el resto. */
export async function avisarLoQueLlegoDespues(limite = 50): Promise<number> {
  // ve-posteriores: aviso de «llegó después»: sólo los posteriores pendientes (índice parcial)
  const pendientes = await prisma.cashDrawerEvent.findMany({
    where: { posteriorAlCierre: true, avisadoAt: null },
    select: { id: true, localId: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: limite,
  })
  let avisados = 0
  for (const p of pendientes) {
    const pago = pagoDelMovimiento(p.localId)
    try {
      const hecho = await prisma.$transaction(async tx => {
        await candado(tx, pago ? `aviso-caja:pago:${pago}` : `aviso-caja:evento:${p.id}`)
        // ve-posteriores: relectura bajo el candado del mismo movimiento posterior
        const e = await tx.cashDrawerEvent.findFirst({
          where: { id: p.id, posteriorAlCierre: true, avisadoAt: null },
          select: {
            id: true,
            venueId: true,
            type: true,
            amount: true,
            orderId: true,
            avisadosA: true,
            session: { select: { closedByStaffId: true, closedAt: true, actualAmount: true, cashRegister: { select: { name: true } } } },
          },
        })
        if (!e) return null
        const venue = await tx.venue.findUnique({ where: { id: e.venueId }, select: { slug: true, timezone: true } })
        const ya = new Set([...e.avisadosA, ...(pago ? await yaAvisadosSinCorte(tx, e.venueId, pago) : [])])
        const faltan = (await destinatarios(tx, e.venueId, e.session.closedByStaffId)).filter(s => !ya.has(s))
        let creadas: { id: string }[] = []
        if (faltan.length && venue) {
          const caja = e.session.cashRegister?.name ?? 'Caja principal'
          const cerrada = e.session.closedAt ? `, cerrada el ${aLas(e.session.closedAt, venue.timezone || 'America/Mexico_City')}` : ''
          const firmada = e.session.actualAmount != null
          const cobro = pago
            ? await tx.payment.findFirst({ where: { id: pago, venueId: e.venueId }, select: { amount: true, cashRoundingAmount: true } })
            : null
          creadas = await tx.notification.createManyAndReturn({
            select: { id: true },
            data: faltan.map(recipientId => ({
              recipientId,
              venueId: e.venueId,
              type: NotificationType.ALERT,
              title: firmada ? 'Llegó un movimiento después de firmar el corte' : 'Llegó un movimiento después de cerrar la caja',
              message: `A «${caja}»${cerrada} llegó ${QUE_LLEGO[e.type] ?? 'un movimiento'}${porElMonto(e.amount, cobro)}. El corte firmado no cambió: se ve debajo, en «Llegó después».`,
              ...(e.orderId ? { actionUrl: `/venues/${venue.slug}/orders/${e.orderId}`, actionLabel: 'Ver la orden' } : {}),
              entityType: ENTIDAD_POSTERIOR,
              entityId: e.id,
              priority: NotificationPriority.HIGH,
              channels: [NotificationChannel.IN_APP],
              sentAt: new Date(),
            })),
          })
        }
        await tx.cashDrawerEvent.update({ where: { id: e.id }, data: { avisadosA: [...ya, ...faltan], avisadoAt: new Date() } })
        return creadas.map(c => c.id)
      })
      if (hecho) {
        avisados++
        await entregar(hecho)
      }
    } catch (error) {
      logger.error('[CAJA] no se pudo avisar un movimiento que llegó después; se reintenta en el siguiente barrido', {
        eventId: p.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return avisados
}

/** Un barrido de los cobros en efectivo «sin corte» de la ventana que todavía no avisan. Sólo sucursales que alguna vez tuvieron caja. */
export async function avisarEfectivoSinCorte(desde: Date, hasta: Date, limite = 50): Promise<number> {
  const candidatos = await prisma.$queryRaw<Array<{ id: string; venueId: string; orderId: string | null }>>`
    SELECT p.id, p."venueId", p."orderId"
    FROM "Payment" p
    WHERE ${sqlSinCorte(null, Prisma.sql`p."createdAt" >= ${utcTs(desde)} AND p."createdAt" <= ${utcTs(hasta)}`)}
      AND EXISTS (SELECT 1 FROM "CashDrawerSession" s WHERE s."venueId" = p."venueId")
      -- A2: un aparato en «Ninguna» no maneja caja a propósito: sale en la lista, pero un aviso por cobro sería ruido todo el día.
      AND p."sinCaja" IS NOT TRUE
      AND NOT EXISTS (SELECT 1 FROM "PaymentEffect" f WHERE f."paymentId" = p.id AND f.kind = ${KIND_SIN_CORTE})
    ORDER BY p."createdAt", p.id
    LIMIT ${limite}
  `
  let avisados = 0
  for (const c of candidatos) {
    try {
      const hecho = await prisma.$transaction(async tx => {
        await candado(tx, `aviso-caja:pago:${c.id}`)
        // Bajo el candado: si ya entró a una caja (normal o «llegó después»), no es «sin corte».
        const [p] = await tx.$queryRaw<
          Array<{
            monto: Prisma.Decimal
            amount: Prisma.Decimal
            cashRoundingAmount: Prisma.Decimal | null
            type: string | null
            createdAt: Date
          }>
        >`
          SELECT (p.amount + COALESCE(p."tipAmount", 0) + COALESCE(p."cashRoundingAmount", 0)) AS monto, p.amount, p."cashRoundingAmount",
                 p.type::text AS type, p."createdAt"
          FROM "Payment" p
          WHERE p.id = ${c.id} AND ${sqlSinCorte(c.venueId, Prisma.sql`TRUE`)}
        `
        if (!p) return null
        const venue = await tx.venue.findUnique({ where: { id: c.venueId }, select: { slug: true, timezone: true } })
        const ya = new Set(await yaAvisadosSinCorte(tx, c.venueId, c.id))
        const faltan = (await destinatarios(tx, c.venueId, null)).filter(s => !ya.has(s))
        let creadas: { id: string }[] = []
        if (faltan.length && venue) {
          const devolucion = p.type === 'REFUND'
          creadas = await tx.notification.createManyAndReturn({
            select: { id: true },
            data: faltan.map(recipientId => ({
              recipientId,
              venueId: c.venueId,
              type: NotificationType.ALERT,
              title: devolucion ? 'Una devolución en efectivo no quedó en ningún corte' : 'Un cobro en efectivo no quedó en ningún corte',
              message: `${devolucion ? 'Una devolución' : 'Un cobro'} en efectivo${porElMonto(p.monto, p)} del ${aLas(p.createdAt, venue.timezone || 'America/Mexico_City')} no entró a ninguna caja. Revísalo en «Efectivo sin corte» del Cierre del día.`,
              ...(c.orderId ? { actionUrl: `/venues/${venue.slug}/orders/${c.orderId}`, actionLabel: 'Ver la orden' } : {}),
              entityType: ENTIDAD_SIN_CORTE,
              entityId: c.id,
              priority: NotificationPriority.HIGH,
              channels: [NotificationChannel.IN_APP],
              sentAt: new Date(),
            })),
          })
        }
        // La constancia por persona; sin nadie a quien avisar, una sola marca para no volver a tomarlo en cada barrido.
        const quienes = faltan.length ? faltan : ya.size ? [] : [SIN_DESTINATARIOS]
        if (quienes.length) {
          const ahora = new Date()
          await tx.paymentEffect.createMany({
            data: quienes.map(staffId => ({
              venueId: c.venueId,
              paymentId: c.id,
              orderId: c.orderId,
              kind: KIND_SIN_CORTE,
              dedupeKey: constanciaSinCorte(c.id, staffId),
              payload: { staffId },
              status: 'DONE',
              completedAt: ahora,
            })),
            skipDuplicates: true,
          })
        }
        return creadas.map(n => n.id)
      })
      if (hecho?.length) {
        avisados++
        await entregar(hecho)
      }
    } catch (error) {
      logger.error('[CAJA] no se pudo avisar un cobro sin corte; se reintenta en el siguiente barrido', {
        paymentId: c.id,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return avisados
}

/**
 * B4: ¿el pago ya tiene el aviso nuevo («sin corte» o «llegó después»)? Con él, un `AVISO_TURNO_CERRADO` viejo pendiente se resuelve
 * sin enviar; sin él, se envía como siempre.
 */
export async function tieneElAvisoNuevo(db: Pick<Tx, 'paymentEffect' | 'cashDrawerEvent'>, venueId: string, paymentId: string) {
  const [sinCorte, posterior] = await Promise.all([
    db.paymentEffect.count({ where: { venueId, paymentId, kind: KIND_SIN_CORTE } }),
    // ve-posteriores: ¿el movimiento posterior de este pago ya avisó?
    db.cashDrawerEvent.count({
      where: { venueId, localId: { in: PREFIJOS_DE_PAGO.map(p => p + paymentId) }, posteriorAlCierre: true, avisadoAt: { not: null } },
    }),
  ])
  return sinCorte + posterior > 0
}

/** Los dos barridos, en orden: primero lo que llegó después (así un cobro que ya tiene su movimiento nunca avisa como «sin corte»). */
export async function barrerAvisosDeCaja(desde: Date, hasta: Date): Promise<{ llegoDespues: number; sinCorte: number }> {
  const llegoDespues = await avisarLoQueLlegoDespues()
  const sinCorte = await avisarEfectivoSinCorte(desde, hasta)
  return { llegoDespues, sinCorte }
}
