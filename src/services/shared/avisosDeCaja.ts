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
import { DESDE_LOS_COMPONENTES, sqlSinCorte } from './efectivoSinCorte'
import { llaveDelCandadoDelPago } from './eventosDelCorte'
import { conNegocio } from '../demo/candadoDemo'
import { diaDeNegocioDe } from '../../utils/diaDeNegocio'
import { conRedondeo, porMonto } from '../mobile/avisoDeVentaSinRed'
import { SELECT_FILA_DE_ROL, filaConcede } from '../../lib/permisosDelRol'
import { evaluatePermissionList } from '../../lib/permissions'

export const KIND_SIN_CORTE = 'CAJA_SIN_CORTE'
const ENTIDAD_POSTERIOR = 'CajaLlegoDespues'
const ENTIDAD_SIN_CORTE = 'EfectivoSinCorte'
/** Destinatarios por página (Codex v12 r1 #10: se recorren todas; nunca un tope callado). */
const TANDA_DE_DESTINATARIOS = 200
/** Codex v12 r1 #13b: cuánto puede durar un barrido de «sin corte» antes de dejar el resto para el siguiente (y decirlo en el log). */
export const PRESUPUESTO_DEL_BARRIDO_MS = 60_000
const PREFIJOS_DE_PAGO = ['srv-cash-sale:', 'srv-refund:', 'srv-third-party:']
/** v12.3 B7: un aviso sólo le llega a quien puede abrir su liga (la sesión en Turnos; «sin corte», además, sus cobros). */
const PERMISOS_LLEGO_DESPUES = ['shifts:read']
const PERMISOS_SIN_CORTE = ['shifts:read', 'payments:read']
/** v12.3 B5/B6: el pago con el aviso viejo (`AVISO_TURNO_CERRADO`, en cualquier estado) ya tiene su único emisor. */
const KIND_AVISO_VIEJO = 'AVISO_TURNO_CERRADO'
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

/**
 * OWNER y ADMIN activos del negocio, más `extra` (quien cerró) si sigue activo en él. Todos, por páginas (Codex v12 r1 #10). v12.3 B7:
 * sólo quienes tienen `permisos` en ESTE negocio (su lista propia o la fila de su puesto, por el lector único), evaluado por tanda; el
 * resto va en `sinPermiso`.
 */
async function destinatarios(
  tx: Pick<Tx, 'staffVenue' | 'venueRolePermission'>,
  venueId: string,
  extra: string | null,
  permisos: string[],
): Promise<{ con: string[]; sinPermiso: string[] }> {
  const con = new Set<string>()
  const sinPermiso = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const tanda = await tx.staffVenue.findMany({
      where: {
        venueId,
        active: true,
        OR: [{ role: { in: [StaffRole.OWNER, StaffRole.ADMIN] } }, ...(extra ? [{ staffId: extra }] : [])],
        ...(cursor ? { id: { gt: cursor } } : {}),
      },
      select: { id: true, staffId: true, role: true, permissionSet: { select: { permissions: true } } },
      orderBy: { id: 'asc' },
      take: TANDA_DE_DESTINATARIOS,
    })
    const roles = [...new Set(tanda.filter(f => !f.permissionSet).map(f => f.role))]
    const filas = roles.length
      ? await tx.venueRolePermission.findMany({
          where: { venueId, role: { in: roles } },
          select: { role: true, ...SELECT_FILA_DE_ROL },
          take: roles.length,
        })
      : []
    const filaDe = new Map(filas.map(f => [f.role, f]))
    for (const f of tanda) {
      const puede = permisos.every(permiso =>
        f.permissionSet ? evaluatePermissionList(f.permissionSet.permissions, permiso) : filaConcede(f.role, filaDe.get(f.role), permiso),
      )
      ;(puede ? con : sinPermiso).add(f.staffId)
    }
    if (tanda.length < TANDA_DE_DESTINATARIOS) return { con: [...con], sinPermiso: [...sinPermiso].filter(x => !con.has(x)) }
    cursor = tanda[tanda.length - 1].id
  }
}

/** ¿Este pago ya tiene el aviso viejo (en cualquier estado)? Entonces el aviso nuevo no sale (un solo emisor por pago). */
async function tieneElAvisoViejo(tx: Pick<Tx, 'paymentEffect'>, venueId: string, paymentId: string): Promise<boolean> {
  return !!(await tx.paymentEffect.findFirst({ where: { venueId, paymentId, kind: KIND_AVISO_VIEJO }, select: { id: true } }))
}

/**
 * De `quienes`, los que ya tienen la constancia de «sin corte» de este pago (su constancia con SU id; una de «ninguno» o ajena no
 * cuenta). Con `soloRecibidos`, sólo los que de verdad recibieron el aviso (no los que quedaron fuera por no tener permiso, B7).
 */
async function yaAvisadosSinCorte(
  tx: Pick<Tx, 'paymentEffect'>,
  venueId: string,
  paymentId: string,
  quienes: string[],
  soloRecibidos = false,
): Promise<string[]> {
  const ya: string[] = []
  for (let i = 0; i < quienes.length; i += TANDA_DE_DESTINATARIOS) {
    const tanda = quienes.slice(i, i + TANDA_DE_DESTINATARIOS)
    const filas = await tx.paymentEffect.findMany({
      where: { venueId, paymentId, kind: KIND_SIN_CORTE, dedupeKey: { in: tanda.map(s => constanciaSinCorte(paymentId, s)) } },
      select: { dedupeKey: true, payload: true },
      take: tanda.length,
    })
    for (const f of filas) {
      if (soloRecibidos && (f.payload as { sinPermiso?: boolean } | null)?.sinPermiso) continue
      ya.push(f.dedupeKey.split(':')[2])
    }
  }
  return ya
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
      // Candado demo (capa 2): cada aviso sale con el negocio de SU fila en el contexto, como los demás jobs que mandan mensajes.
      await conNegocio(fila.venueId, () => entregarNotificacion(fila, canales)).catch(error =>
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
        await candado(tx, pago ? llaveDelCandadoDelPago(pago) : `aviso-caja:evento:${p.id}`)
        // ve-posteriores: relectura bajo el candado del mismo movimiento posterior
        const e = await tx.cashDrawerEvent.findFirst({
          where: { id: p.id, posteriorAlCierre: true, avisadoAt: null },
          select: {
            id: true,
            venueId: true,
            type: true,
            amount: true,
            orderId: true,
            sessionId: true,
            avisadosA: true,
            session: { select: { closedByStaffId: true, closedAt: true, actualAmount: true, cashRegister: { select: { name: true } } } },
          },
        })
        if (!e) return null
        // B6: el pago con el aviso viejo ya avisó por ese camino: el movimiento queda atendido sin otro aviso.
        if (pago && (await tieneElAvisoViejo(tx, e.venueId, pago))) {
          await tx.cashDrawerEvent.update({ where: { id: e.id }, data: { avisadoAt: new Date() } })
          return []
        }
        const venue = await tx.venue.findUnique({ where: { id: e.venueId }, select: { slug: true, timezone: true } })
        const { con: todos } = await destinatarios(tx, e.venueId, e.session.closedByStaffId, PERMISOS_LLEGO_DESPUES)
        const ya = new Set([...e.avisadosA, ...(pago ? await yaAvisadosSinCorte(tx, e.venueId, pago, todos, true) : [])])
        const faltan = todos.filter(s => !ya.has(s))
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
              // El aviso es de la caja: la campana abre la sesión en Turnos. La orden, si hay, va en los datos.
              actionUrl: `/venues/${venue.slug}/shifts?sesion=${e.sessionId}`,
              actionLabel: 'Ver el corte',
              ...(e.orderId ? { metadata: { orderId: e.orderId } } : {}),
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

/**
 * Los barridos de los cobros en efectivo «sin corte» de la ventana que todavía no avisan a TODOS sus destinatarios de hoy (#10). Sólo
 * sucursales que alguna vez tuvieron caja. Por componente (#2): basta uno sin su movimiento (la venta o la parte de Rappi); el aviso dice
 * lo que falta. Codex v12 r1 #13b: lotes del más viejo al más nuevo, hasta acabar o hasta gastar `presupuestoMs`; si queda algo, lo dice
 * el log (el siguiente barrido sigue). Devuelve cuántos pagos avisó. Nunca lanza por uno: sigue con el resto.
 */
export async function avisarEfectivoSinCorte(
  desde: Date,
  hasta: Date,
  limite = 50,
  presupuestoMs = PRESUPUESTO_DEL_BARRIDO_MS,
): Promise<number> {
  const fin = Date.now() + presupuestoMs
  let despues: { createdAt: Date; id: string } | null = null
  let avisados = 0
  for (;;) {
    const candidatos: Array<{ id: string; venueId: string; orderId: string | null; createdAt: Date }> = await prisma.$queryRaw`
      SELECT DISTINCT p.id, p."venueId", p."orderId", p."createdAt"
      FROM ${DESDE_LOS_COMPONENTES}
      WHERE ${sqlSinCorte(null, Prisma.sql`p."createdAt" >= ${utcTs(desde)} AND p."createdAt" <= ${utcTs(hasta)}`)}
        AND EXISTS (SELECT 1 FROM "CashDrawerSession" s WHERE s."venueId" = p."venueId")
        -- A2: un aparato en «Ninguna» no maneja caja a propósito: sale en la lista, pero un aviso por cobro sería ruido todo el día.
        AND p."sinCaja" IS NOT TRUE
        -- v12.3 B6: un solo emisor por pago: el que ya tiene el aviso viejo (en cualquier estado) no avisa aquí.
        AND NOT EXISTS (SELECT 1 FROM "PaymentEffect" v WHERE v."paymentId" = p.id AND v.kind = ${KIND_AVISO_VIEJO})
        -- #10: sale del barrido sólo cuando TODOS los destinatarios de hoy tienen SU constancia.
        AND EXISTS (
          SELECT 1 FROM "StaffVenue" sv
          WHERE sv."venueId" = p."venueId" AND sv.active = true AND sv.role::text IN ('OWNER', 'ADMIN')
            AND NOT EXISTS (
              SELECT 1 FROM "PaymentEffect" f
              WHERE f."paymentId" = p.id AND f.kind = ${KIND_SIN_CORTE}
                AND f."dedupeKey" = ${KIND_SIN_CORTE} || ':' || p.id || ':' || sv."staffId"
            )
        )
        ${despues ? Prisma.sql`AND (p."createdAt", p.id) > (${utcTs(despues.createdAt)}, ${despues.id})` : Prisma.empty}
      ORDER BY p."createdAt", p.id
      LIMIT ${limite}
    `
    // v12.3 B8: el tiempo se revisa antes de CADA aviso (un lote lento ya no se pasa del presupuesto).
    for (const c of candidatos) {
      if (Date.now() >= fin) {
        logger.warn('[CAJA] el barrido de «sin corte» gastó su tiempo y dejó pagos pendientes; sigue en el siguiente barrido', {
          avisados,
          desdeElPago: c.id,
          desdeLaHora: new Date(c.createdAt).toISOString(),
        })
        return avisados
      }
      if (await avisarUnoSinCorte(c)) avisados++
    }
    if (candidatos.length < limite) return avisados
    const ultimo: { id: string; createdAt: Date } = candidatos[candidatos.length - 1]
    despues = { createdAt: new Date(ultimo.createdAt), id: ultimo.id }
  }
}

/** El aviso de UN pago, bajo su candado: relee qué componentes siguen sin corte y avisa a quien falte. ¿Avisó a alguien? */
async function avisarUnoSinCorte(c: { id: string; venueId: string; orderId: string | null }): Promise<boolean> {
  try {
    const hecho = await prisma.$transaction(async tx => {
      await candado(tx, llaveDelCandadoDelPago(c.id))
      // Bajo el candado (el mismo que toma quien anota su movimiento, #9): si ya entró a una caja (normal o «llegó después»), no es
      // «sin corte». Lo que falta: la suma de sus componentes sin movimiento.
      const [p] = await tx.$queryRaw<
        Array<{
          monto: Prisma.Decimal
          amount: Prisma.Decimal
          cashRoundingAmount: Prisma.Decimal | null
          type: string | null
          createdAt: Date
          hora: Date
          componentes: bigint | number
          faltaTercero: boolean
        }>
      >`
        SELECT SUM(c.monto) AS monto, p.amount, p."cashRoundingAmount", p.type::text AS type, p."createdAt",
               COALESCE(p."clientCreatedAt", p."createdAt") AS hora, COUNT(*) AS componentes,
               bool_or(c.tercero) AS "faltaTercero"
        FROM ${DESDE_LOS_COMPONENTES}
        WHERE p.id = ${c.id} AND ${sqlSinCorte(c.venueId, Prisma.sql`TRUE`)}
        GROUP BY p.id, p.amount, p."cashRoundingAmount", p.type, p."createdAt", p."clientCreatedAt"
      `
      if (!p) return null
      if (await tieneElAvisoViejo(tx, c.venueId, c.id)) return []
      const venue = await tx.venue.findUnique({ where: { id: c.venueId }, select: { slug: true, timezone: true } })
      const { con: todos, sinPermiso } = await destinatarios(tx, c.venueId, null, PERMISOS_SIN_CORTE)
      const ya = new Set(await yaAvisadosSinCorte(tx, c.venueId, c.id, [...todos, ...sinPermiso]))
      const faltan = todos.filter(s => !ya.has(s))
      // B7: quien no puede abrir la liga no recibe el aviso; su constancia (sin aviso) saca el pago del barrido.
      const fuera = sinPermiso.filter(s => !ya.has(s))
      if (fuera.length)
        await tx.paymentEffect.createMany({
          data: fuera.map(staffId => ({
            venueId: c.venueId,
            paymentId: c.id,
            orderId: c.orderId,
            kind: KIND_SIN_CORTE,
            dedupeKey: constanciaSinCorte(c.id, staffId),
            payload: { staffId, sinPermiso: true },
            status: 'DONE',
            completedAt: new Date(),
          })),
          skipDuplicates: true,
        })
      if (!faltan.length || !venue) return []
      const devolucion = p.type === 'REFUND'
      // El redondeo se dice sólo cuando lo que falta es la venta sola (la frase del aviso viejo).
      const conSuRedondeo = Number(p.componentes) === 1 && !p.faltaTercero ? p : null
      const creadas = await tx.notification.createManyAndReturn({
        select: { id: true },
        data: faltan.map(recipientId => ({
          recipientId,
          venueId: c.venueId,
          type: NotificationType.ALERT,
          title: devolucion ? 'Una devolución en efectivo no quedó en ningún corte' : 'Un cobro en efectivo no quedó en ningún corte',
          message: `${devolucion ? 'Una devolución' : 'Un cobro'} en efectivo${porElMonto(p.monto, conSuRedondeo)} del ${aLas(p.createdAt, venue.timezone || 'America/Mexico_City')} no entró a ninguna caja. Revísalo en «Efectivo sin corte» del Cierre del día.`,
          // El aviso es de la caja: la campana abre «Efectivo sin corte» del día de negocio del cobro (el mismo día en que lo lista).
          actionUrl: `/venues/${venue.slug}/shifts?fecha=${diaDeNegocioDe(new Date(p.hora), venue.timezone || 'America/Mexico_City')}`,
          actionLabel: 'Ver el efectivo sin corte',
          ...(c.orderId ? { metadata: { orderId: c.orderId } } : {}),
          entityType: ENTIDAD_SIN_CORTE,
          entityId: c.id,
          priority: NotificationPriority.HIGH,
          channels: [NotificationChannel.IN_APP],
          sentAt: new Date(),
        })),
      })
      // La constancia por persona, en la misma transacción que su fila del buzón.
      const ahora = new Date()
      await tx.paymentEffect.createMany({
        data: faltan.map(staffId => ({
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
      return creadas.map(n => n.id)
    })
    if (!hecho?.length) return false
    await entregar(hecho)
    return true
  } catch (error) {
    logger.error('[CAJA] no se pudo avisar un cobro sin corte; se reintenta en el siguiente barrido', {
      paymentId: c.id,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

/** Los dos barridos, en orden: primero lo que llegó después (así un cobro que ya tiene su movimiento nunca avisa como «sin corte»). */
export async function barrerAvisosDeCaja(desde: Date, hasta: Date): Promise<{ llegoDespues: number; sinCorte: number }> {
  const llegoDespues = await avisarLoQueLlegoDespues()
  const sinCorte = await avisarEfectivoSinCorte(desde, hasta)
  return { llegoDespues, sinCorte }
}
