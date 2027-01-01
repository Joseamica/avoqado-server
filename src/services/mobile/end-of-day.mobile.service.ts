/**
 * Mobile End-of-Day Service ("Cierre del día")
 *
 * Square's end-of-day screen aggregates, in ONE payload, everything a manager
 * must review before closing the business day:
 *   - the day's sales summary (by tender) + tips
 *   - blockers: open checks, open cash drawers, staff still clocked in
 *
 * All of these already exist as separate subsystems (Order, Payment,
 * CashDrawerSession, TimeEntry) — this service only composes them, so it is
 * READ-ONLY and additive. The "day":
 *  - con `diaDeNegocio` (la app nueva manda `diaDeNegocio=1`, hz:117e7d39:D12, fase 1b de D6): el día de negocio, de 4:00 a. m. a
 *    3:59:59.999 del día siguiente en la zona del negocio, el mismo de la caja que cierra sola a las 4:00 y de «Reportes» con la
 *    misma marca. Cada cobro cuenta por su hora real (la del aparato si se hizo sin red), como el Resumen y `daily_sales`.
 *  - sin ella (apps viejas): el de siempre, de medianoche a medianoche y por la hora de llegada. Así una app vieja nunca ve dos
 *    «Hoy» distintos entre su «Cierre del día» y sus «Reportes», que tampoco mandan la marca (Codex r1 #2).
 */

import { Prisma } from '@prisma/client'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { utcTs } from '../../utils/sqlDates'
import { venueStartOfDay, venueEndOfDay, DEFAULT_TIMEZONE } from '../../utils/datetime'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '../../utils/diaDeNegocio'
import { zonaDelCalculo } from '../../utils/sanitizeTimezone'
import { ajusteDeEncargos, encargosDelPeriodo } from '../dashboard/salesSummaryCobradoPorAdelantado'
import { NO_ESPERA_LLEGADA } from '../online-ordering/alLlegar/visibilidad'
import { NO_ESTA_EN_CURSO } from '../shared/cuentaDeEncargo'
import { dondeHoraRealEntre, sqlRangoHoraRealSql } from '../shared/horaRealDelAparato'
import { DESDE_LOS_COMPONENTES, sqlSinCorte } from '../shared/efectivoSinCorte'
import { NO_ES_CITA_YA_PAGADA } from '../reservation/loYaPagadoDeLaReserva'
import { NO_ES_PAGAR_DESPUES } from '../shared/porCobrar'
import { valesSinCobrar, type ValesSinCobrar } from '../shared/valesSinCobrar'

export interface EndOfDaySummary {
  /** Bordes del día (de negocio con la marca; de medianoche sin ella), como instantes ISO. */
  from: string
  to: string
  sales: {
    /** Sum of amount + tip across COMPLETED payments in the day. */
    totalCents: number
    tipsCents: number
    transactionCount: number
    /**
     * `totalCents` entre las ventas: una pagada en varios cobros es una y una devolución no es otra (hz:57ef22f9:D5). Un encargo entra
     * completo el día en que queda pagado, y antes sus abonos no; de la propina, sólo la de ese día: la de sus abonos de antes no entra.
     */
    averageTicketCents: number
    /** Per-tender totals (amount + tip), major-unit-free: cents. */
    tenders: Array<{ method: string; totalCents: number }>
  }
  /** Blockers a manager should resolve before closing. */
  openChecks: { count: number; totalCents: number }
  openDrawers: Array<{
    id: string
    openedByName: string
    openedAt: string
    startingAmountCents: number
    /** Varias cajas (aditivo): «Caja principal» o el nombre de la caja extra. */
    cajaNombre?: string
  }>
  clockedInStaff: Array<{ id: string; name: string; clockInTime: string; status: string }>
  /** True when nothing blocks the close. Cuenta las cajas abiertas: así lo leen las apps viejas y NO cambia. */
  readyToClose: boolean
  /** Varias cajas (aditivo): como `readyToClose` pero sin contar las cajas abiertas (una caja abierta no frena el cierre del día). */
  listoParaCerrar?: boolean
  /**
   * Varias cajas (decisión 15, aditivo): una fila por caja con las sesiones que se abrieron, se cerraron o siguen abiertas en el día.
   * «Debe haber» = el esperado firmado de cada sesión cerrada + el de ahora de cada abierta; «contado» y «diferencia», sólo de las
   * cerradas con conteo (null si no hay ninguna). Sin `cash-drawer:view-expected` (conteo ciego) «debe haber» y «diferencia» van null.
   */
  porCaja?: Array<{
    cajaId: string | null
    nombre: string
    abierta: boolean
    debeHaberCents: number | null
    contadoCents: number | null
    diferenciaCents: number | null
    /**
     * El «debe haber» de la sesión ABIERTA ahora en esa caja (null si no hay): ya va dentro de `debeHaberCents`; sirve para decir
     * «incluye el turno abierto». Null también sin `cash-drawer:view-expected` (conteo ciego).
     */
    enCursoCents?: number | null
    /**
     * hz:de3ca3e4:D1 (plan v12 §7): lo que llegó después del corte a las sesiones de esta caja de ESTE día (con signo). No está en
     * `debeHaberCents` (el corte firmado no cambia) pero sí en `porCajaTotal.debeHaberCents`. Sólo viaja si hay; null en conteo ciego.
     */
    llegoDespuesCents?: number | null
  }>
  /** Las filas + lo que llegó después + «Sin caja» en «debe haber»; «contado» y «diferencia» sólo de las filas. */
  porCajaTotal?: { debeHaberCents: number | null; contadoCents: number; diferenciaCents: number | null }
  /** El efectivo del día que no entró a ninguna caja (aparatos en «Ninguna», cobrado sin caja abierta…), con signo. */
  sinCajaCents?: number
  /**
   * hz:de3ca3e4:D1 (plan v12 §7): renglón INFORMATIVO, no suma. Cobros de este día que quedaron como «llegó después» en el corte de
   * una sesión de OTRO día («$80 de un cobro de hoy quedaron en el corte del domingo 23:50»): ya cuentan en ese día. Una fila por
   * sesión (las 20 más recientes). Sólo con `cash-drawer:view-expected`; ausente si no hay o si la lectura falló.
   */
  deHoyEnOtroCorte?: Array<{ sesionId: string; cajaNombre: string; cerradaEn: string | null; montoCents: number }>
  /**
   * Redondeo de efectivo del día (pesos con signo, aditivo): lo que las cajas cobraron de más o de menos para no dar centavos. Ya NO
   * está en `sales` (que siguen con la venta exacta). Sólo con `cash-drawer:view-expected`: con él y las ventas en efectivo se
   * reconstruye el esperado del cajón (conteo ciego).
   */
  cashRounding?: number
  /**
   * Vales por área emitidos en el día (`from`..`to`, día del negocio) que nadie cobró (aditivo, hz:ddfcd1d0:D2). Sólo
   * viaja si el negocio tiene los vales por área prendidos; con vales y ninguno pendiente viaja con `count: 0`.
   * También falta si su lectura falló (queda en el log): ausente quiere decir «sin dato», nunca «cero pendientes».
   * NO entra en `readyToClose`: avisa, no bloquea, y las apps viejas (que no lo leen) siguen igual.
   */
  unpaidAreaTickets?: ValesSinCobrar
}

function toCents(value: any): number {
  return Math.round(Number(value) * 100)
}

const NOMBRE_DE_LA_PRINCIPAL = 'Caja principal'
/** ponytail: tope de sesiones de caja de un día (una sucursal abre unas pocas); si algún día se acerca, paginar el cierre. */
const MAX_SESIONES_DEL_DIA = 200
/**
 * Codex vc-codigo-r2 #4: el tope de la consulta de «Sin caja» dentro de la foto, menor que el de la transacción (5 s de Prisma): si tarda,
 * Postgres la corta, se regresa al punto de guardado y el cierre viaja sin el dato, en vez de vencer la transacción entera.
 */
const TOPE_SIN_CAJA_MS = 2_000

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw' | 'cashDrawerSession' | 'cashDrawerEvent'>

/**
 * Las cajas del día y «Sin caja», leídas en UNA foto de la base (Codex vc-codigo-r1 #5): una venta que se anota en su caja mientras se
 * consulta cae en una de las dos, nunca en las dos ni en ninguna. «Sin caja» sigue siendo opcional: si falla, viaja sin él (un punto
 * de guardado deja seguir a la transacción). `entreLecturas` sólo lo usan las pruebas.
 */
export async function cajasDelDia(
  venueId: string,
  from: Date,
  to: Date,
  diaDeNegocio: boolean,
  verEsperado: boolean,
  entreLecturas?: () => Promise<void>,
): Promise<{
  sesiones: Awaited<ReturnType<typeof sesionesDelDia>>
  porCaja: NonNullable<EndOfDaySummary['porCaja']>
  sinCajaCents?: number
}> {
  return prisma
    .$transaction(
      async db => {
        const sesiones = await sesionesDelDia(db, venueId, from, to)
        await db.$executeRaw`SAVEPOINT sin_caja`
        // Codex vc-codigo-r2 #4: su propio tope (SET LOCAL vive hasta el ROLLBACK TO del punto de guardado, que corre SIEMPRE: la
        // consulta sólo lee, así que regresar al punto no deshace nada y quita el tope para el resto de la foto).
        await db.$executeRaw`SELECT set_config('statement_timeout', ${String(TOPE_SIN_CAJA_MS)}, true)`
        const sinCajaCents = await efectivoSinCaja(db, venueId, from, to, diaDeNegocio).catch((error: unknown) => {
          logger.error('❌ [CIERRE DEL DÍA] no se pudo leer el efectivo sin caja; viaja sin él', { venueId, error })
          return undefined
        })
        await db.$executeRaw`ROLLBACK TO SAVEPOINT sin_caja`
        await entreLecturas?.()
        const porCaja = await porCajaDelDia(db, abiertasEnElDia(sesiones, from, to), verEsperado)
        return { sesiones, porCaja, ...(sinCajaCents !== undefined ? { sinCajaCents } : {}) }
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
    )
    .catch(async (error: unknown) => {
      // Codex vc-codigo-r2 #4: la foto falló o venció (pool lleno, tope de la transacción). El cierre del día NO se cae por «Sin caja»:
      // las cajas se leen aparte, como antes de esta foto, y «Sin caja» viaja ausente (= sin dato, nunca cero). Sin la foto no hay
      // doble cuenta posible: «Sin caja» no se suma.
      logger.error('❌ [CIERRE DEL DÍA] falló la foto de cajas y «Sin caja»; viajan las cajas sin «Sin caja»', { venueId, error })
      const sesiones = await sesionesDelDia(prisma, venueId, from, to)
      return { sesiones, porCaja: await porCajaDelDia(prisma, abiertasEnElDia(sesiones, from, to), verEsperado) }
    })
}

/**
 * «Sin caja»: el efectivo del día (misma ventana que las ventas) sin su movimiento del servidor en ningún cajón, con signo (los
 * reembolsos restan). Misma definición de «efectivo del cajón» que el conciliador. Por componente: lo cobrado por cuenta de Rappi sin su
 * movimiento también es efectivo sin corte (Codex v12 r1 #2).
 */
async function efectivoSinCaja(db: Db, venueId: string, from: Date, to: Date, diaDeNegocio: boolean): Promise<number> {
  const ventana = diaDeNegocio
    ? sqlRangoHoraRealSql('p', from, to)
    : Prisma.sql`p."createdAt" >= ${utcTs(from)} AND p."createdAt" <= ${utcTs(to)}`
  // plan v12 §4: el mismo filtro que la lista de «Efectivo sin corte» (`efectivoSinCorte.ts`): el total y la lista dicen lo mismo.
  const filas = await db.$queryRaw<Array<{ total: Prisma.Decimal | null }>>`
    SELECT SUM(c.monto) AS total
    FROM ${DESDE_LOS_COMPONENTES}
    WHERE ${sqlSinCorte(venueId, ventana)}
  `
  return toCents(filas?.[0]?.total ?? 0)
}

const MAX_OTROS_CORTES = 20

/** v12 §7: lo de este día que llegó después a un corte de otro día (ver `deHoyEnOtroCorte`). */
async function deHoyEnOtroCorte(venueId: string, from: Date, to: Date, diaDeNegocio: boolean) {
  const ventana = diaDeNegocio
    ? sqlRangoHoraRealSql('p', from, to)
    : Prisma.sql`p."createdAt" >= ${utcTs(from)} AND p."createdAt" <= ${utcTs(to)}`
  const filas = await prisma.$queryRaw<
    Array<{ sesionId: string; nombre: string | null; closedAt: Date | null; monto: Prisma.Decimal | null }>
  >`
    SELECT e."sessionId" AS "sesionId", cr.name AS nombre, cs."closedAt",
           SUM(CASE WHEN e.type = 'PAY_OUT' THEN -e.amount ELSE e.amount END) AS monto
    FROM "Payment" p
    -- ve-posteriores: Cierre del día: lo de hoy que quedó debajo del corte de otro día (informativo)
    JOIN "CashDrawerEvent" e ON e."venueId" = p."venueId"
      AND e."localId" IN ('srv-cash-sale:' || p.id, 'srv-refund:' || p.id, 'srv-third-party:' || p.id)
    JOIN "CashDrawerSession" cs ON cs.id = e."sessionId"
    LEFT JOIN "CashRegister" cr ON cr.id = cs."cashRegisterId"
    WHERE p."venueId" = ${venueId}
      AND p.status = 'COMPLETED'
      AND ${ventana}
      AND e."posteriorAlCierre" = true
      AND NOT (cs."openedAt" >= ${utcTs(from)} AND cs."openedAt" <= ${utcTs(to)})
    GROUP BY e."sessionId", cr.name, cs."closedAt"
    ORDER BY cs."closedAt" DESC NULLS LAST, e."sessionId" DESC
    LIMIT ${MAX_OTROS_CORTES}
  `
  return filas
    .filter(f => typeof f.sesionId === 'string')
    .map(f => ({
      sesionId: f.sesionId,
      cajaNombre: f.nombre ?? NOMBRE_DE_LA_PRINCIPAL,
      cerradaEn: f.closedAt ? new Date(f.closedAt).toISOString() : null,
      montoCents: toCents(f.monto ?? 0),
    }))
}

/** B1: a la cuenta de cajas del día sólo entran las sesiones que se abrieron en él (una abierta de ayer cuenta ayer). */
function abiertasEnElDia<T extends { openedAt: Date }>(sesiones: T[], from: Date, to: Date): T[] {
  return sesiones.filter(s => s.openedAt >= from && s.openedAt <= to)
}

/**
 * Las sesiones del día: las que se ABRIERON en él, y TODAS las abiertas (las de `openDrawers`, como hoy). hz:de3ca3e4:D1 (v12.1 B1):
 * una sesión cuenta en UN solo día, el de su apertura; la que cruza el corte ya no se suma también en el día en que cerró.
 */
async function sesionesDelDia(db: Db, venueId: string, from: Date, to: Date) {
  const sesiones = await db.cashDrawerSession.findMany({
    where: { venueId, OR: [{ status: 'OPEN' }, { openedAt: { gte: from, lte: to } }] },
    select: {
      id: true,
      cashRegisterId: true,
      cashRegister: { select: { name: true } },
      status: true,
      openedByName: true,
      openedAt: true,
      startingAmount: true,
      actualAmount: true,
      overShort: true,
    },
    orderBy: [{ openedAt: 'asc' }, { id: 'asc' }],
    take: MAX_SESIONES_DEL_DIA,
  })
  // ponytail (Codex v12 r1 #12): tope de 200 sesiones por día; con una caja por sucursal no se toca. Si se toca, que se vea en el log.
  if (sesiones.length >= MAX_SESIONES_DEL_DIA)
    logger.warn('[CIERRE DEL DÍA] el día llegó al tope de sesiones de caja: las de más no entran a «Por caja»', {
      venueId,
      tope: MAX_SESIONES_DEL_DIA,
      desde: from.toISOString(),
    })
  return sesiones
}

export async function getEndOfDaySummary(
  venueId: string,
  referenceDate?: Date,
  incluirRedondeo = false,
  diaDeNegocio = false,
): Promise<EndOfDaySummary> {
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
    select: { timezone: true },
  })
  const timezone = venue?.timezone || DEFAULT_TIMEZONE
  const dia = diaDeNegocio ? hoyDeNegocio(timezone, referenceDate ?? new Date()) : null
  const from = dia ? inicioDelDiaDeNegocio(dia, timezone) : venueStartOfDay(timezone, referenceDate)
  const to = dia ? finDelDiaDeNegocio(dia, timezone) : venueEndOfDay(timezone, referenceDate)

  const [payments, encargos, openOrders, cajas, otrosCortes, clockedIn, vales] = await Promise.all([
    prisma.payment.findMany({
      where: dia
        ? dondeHoraRealEntre({ venueId, status: 'COMPLETED' as const }, from, to)
        : { venueId, status: 'COMPLETED' as const, createdAt: { gte: from, lte: to } },
      select: {
        orderId: true,
        type: true,
        method: true,
        amount: true,
        tipAmount: true,
        cashRoundingAmount: true,
        order: { select: { workOrderId: true } },
      },
    }),
    encargosDelPeriodo([venueId], zonaDelCalculo(timezone), from, to),
    // Open checks = orders neither completed nor cancelled/deleted. Sin los de «Pagar después»: se deben a propósito (hz:57ef22f9:D7).
    prisma.order.findMany({
      where: {
        venueId,
        status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
        // La que espera a que ella llegue (hz:be9ff982:D1) no es cuenta abierta, tampoco mientras el banco confirma: nadie la puede cerrar.
        ...NO_ESPERA_LLEGADA,
        ...NO_ES_PAGAR_DESPUES,
        // hz:15ec4b14:D22: la cita que su paquete ya pagó no debe nada ni espera a nadie.
        AND: [NO_ES_CITA_YA_PAGADA, NO_ESTA_EN_CURSO],
      },
      select: { total: true },
    }),
    cajasDelDia(venueId, from, to, !!dia, incluirRedondeo),
    // v12 §7: informativo y opcional (conteo ciego: sólo con el esperado). Si falla, el cierre viaja sin él.
    incluirRedondeo
      ? deHoyEnOtroCorte(venueId, from, to, !!dia).catch((error: unknown) => {
          logger.error('❌ [CIERRE DEL DÍA] no se pudo leer lo de hoy en cortes de otro día; viaja sin él', { venueId, error })
          return undefined
        })
      : undefined,
    prisma.timeEntry.findMany({
      where: { venueId, status: { in: ['CLOCKED_IN', 'ON_BREAK'] } },
      select: {
        id: true,
        status: true,
        clockInTime: true,
        staff: { select: { firstName: true, lastName: true } },
      },
    }),
    // El MISMO día del negocio que las ventas de arriba. null = el negocio no usa vales por área.
    // 🔴 Es una lectura opcional: si falla, NO puede tumbar el cierre del día, que ya funcionaba sin ella. Se registra y el
    // resumen viaja sin el campo (`undefined`, no `null`): un fallo no afirma «no usa vales» ni «cero pendientes».
    valesSinCobrar(venueId, from, to).catch((error: unknown) => {
      logger.error('❌ [CIERRE DEL DÍA] no se pudieron leer los vales sin cobrar; el resumen viaja sin ellos', { venueId, error })
      return undefined
    }),
  ])
  // «Sin caja» es opcional, como los vales: si falla, el cierre viaja sin él (ausente = «sin dato», nunca cero).
  const { sesiones, porCaja, sinCajaCents } = cajas
  const openDrawers = sesiones.filter(s => s.status === 'OPEN')
  const suma = (xs: Array<number | null>) => (xs.some(x => x !== null) ? xs.reduce<number>((t, x) => t + (x ?? 0), 0) : null)
  const debeHaberFilas = suma(porCaja.map(f => (f.debeHaberCents === null ? null : f.debeHaberCents + (f.llegoDespuesCents ?? 0))))

  // Sales by tender (amount + tip; refunds ride as negative COMPLETED rows).
  const byMethod = new Map<string, number>()
  let totalCents = 0
  let tipsCents = 0
  let roundingCents = 0
  for (const p of payments) {
    roundingCents += toCents(p.cashRoundingAmount ?? 0)
    const method = p.method || 'OTHER'
    const cents = toCents(p.amount) + toCents(p.tipAmount ?? 0)
    byMethod.set(method, (byMethod.get(method) || 0) + cents)
    totalCents += cents
    tipsCents += toCents(p.tipAmount ?? 0)
  }
  const tenders = Array.from(byMethod.entries())
    .map(([method, cents]) => ({ method, totalCents: cents }))
    .filter(t => t.totalCents !== 0)
    .sort((a, b) => b.totalCents - a.totalCents)

  const transactionCount = payments.length
  const deEncargos = encargos.get(venueId)!
  const salesCount =
    new Set(payments.filter(p => p.type !== 'REFUND' && !p.order?.workOrderId).map(p => p.orderId)).size + deEncargos.numero
  const { importe, propinas } = ajusteDeEncargos(deEncargos)
  const openChecksTotal = openOrders.reduce((sum, o) => sum + toCents(o.total), 0)

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    sales: {
      totalCents,
      tipsCents,
      transactionCount,
      averageTicketCents: salesCount > 0 ? Math.round((totalCents + toCents(importe) + toCents(propinas)) / salesCount) : 0,
      tenders,
    },
    openChecks: { count: openOrders.length, totalCents: openChecksTotal },
    openDrawers: openDrawers.map(d => ({
      id: d.id,
      openedByName: d.openedByName || '',
      openedAt: d.openedAt.toISOString(),
      startingAmountCents: toCents(d.startingAmount),
      cajaNombre: d.cashRegister?.name ?? NOMBRE_DE_LA_PRINCIPAL,
    })),
    clockedInStaff: clockedIn.map(t => ({
      id: t.id,
      name: `${t.staff?.firstName ?? ''} ${t.staff?.lastName ?? ''}`.trim(),
      clockInTime: t.clockInTime.toISOString(),
      status: t.status,
    })),
    readyToClose: openOrders.length === 0 && openDrawers.length === 0 && clockedIn.length === 0,
    listoParaCerrar: openOrders.length === 0 && clockedIn.length === 0,
    porCaja,
    porCajaTotal: {
      debeHaberCents: incluirRedondeo && sinCajaCents !== undefined ? (debeHaberFilas ?? 0) + sinCajaCents : null,
      contadoCents: porCaja.reduce((t, f) => t + (f.contadoCents ?? 0), 0),
      diferenciaCents: incluirRedondeo ? suma(porCaja.map(f => f.diferenciaCents)) : null,
    },
    ...(sinCajaCents !== undefined ? { sinCajaCents } : {}),
    ...(otrosCortes && otrosCortes.length > 0 ? { deHoyEnOtroCorte: otrosCortes } : {}),
    ...(incluirRedondeo ? { cashRounding: roundingCents / 100 } : {}),
    ...(vales ? { unpaidAreaTickets: vales } : {}),
  }
}

type SesionDelDia = {
  id: string
  cashRegisterId: string | null
  cashRegister: { name: string } | null
  status: string
  startingAmount: Prisma.Decimal
  actualAmount: Prisma.Decimal | null
  overShort: Prisma.Decimal | null
}

/**
 * Decisión 15: una fila por caja. El esperado de una sesión cerrada con conteo es el FIRMADO (contado − diferencia), aunque después le
 * hayan llegado movimientos tardíos; el de una abierta o una cerrada por el sistema, el de sus movimientos (`calculateExpectedAmount`:
 * fondo + entradas + ventas − salidas). Los movimientos se agregan en la base (un `groupBy` para todas las sesiones), nunca se traen.
 */
/**
 * Varias cajas (Task 11, MCP `cash_closeout`): sólo el corte por caja del día de negocio de hoy, sin el resto del cierre del día (ventas,
 * cuentas abiertas, checador). Mismas piezas y mismo conteo ciego que `getEndOfDaySummary` con la marca `diaDeNegocio`.
 */
export async function porCajaDeHoy(
  venueId: string,
  verEsperado: boolean,
): Promise<{ porCaja: NonNullable<EndOfDaySummary['porCaja']>; sinCajaCents?: number }> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const timezone = venue?.timezone || DEFAULT_TIMEZONE
  const dia = hoyDeNegocio(timezone)
  const from = inicioDelDiaDeNegocio(dia, timezone)
  const to = finDelDiaDeNegocio(dia, timezone)
  const { porCaja, sinCajaCents } = await cajasDelDia(venueId, from, to, true, verEsperado)
  return { porCaja, ...(sinCajaCents !== undefined ? { sinCajaCents } : {}) }
}

async function porCajaDelDia(db: Db, sesiones: SesionDelDia[], verEsperado: boolean): Promise<NonNullable<EndOfDaySummary['porCaja']>> {
  if (sesiones.length === 0) return []
  // ve-posteriores: Cierre del día: el corte de cada sesión y, aparte, lo que llegó después (v12 §7: suma al total del día)
  const grupos = await db.cashDrawerEvent.groupBy({
    by: ['sessionId', 'type', 'posteriorAlCierre'],
    where: { sessionId: { in: sesiones.map(s => s.id) } },
    _sum: { amount: true },
  })
  // hz:de3ca3e4:D1 (plan v11 C): el «Debe haber» de una caja es el de su corte; lo que llegó después va en su propio renglón
  // (`llegoDespuesCents`) y sí suma al total del día (v12 §7), para que un cobro que pasa de «sin corte» a «llegó después» no lo baje.
  const movimientos = new Map<string, number>()
  const posteriores = new Map<string, number>()
  for (const g of grupos) {
    const signo = g.type === 'PAY_OUT' ? -1 : g.type === 'PAY_IN' || g.type === 'CASH_SALE' ? 1 : 0
    const destino = (g as { posteriorAlCierre?: boolean }).posteriorAlCierre ? posteriores : movimientos
    destino.set(g.sessionId, (destino.get(g.sessionId) ?? 0) + signo * toCents(g._sum.amount ?? 0))
  }
  const filas = new Map<string, NonNullable<EndOfDaySummary['porCaja']>[number]>()
  for (const s of sesiones) {
    const llave = s.cashRegisterId ?? ''
    const fila = filas.get(llave) ?? {
      cajaId: s.cashRegisterId,
      nombre: s.cashRegister?.name ?? NOMBRE_DE_LA_PRINCIPAL,
      abierta: false,
      debeHaberCents: 0,
      contadoCents: null,
      diferenciaCents: null,
      enCursoCents: null,
    }
    const contada = s.status !== 'OPEN' && s.actualAmount != null && s.overShort != null
    const esperado = contada ? toCents(s.actualAmount) - toCents(s.overShort) : toCents(s.startingAmount) + (movimientos.get(s.id) ?? 0)
    fila.debeHaberCents = (fila.debeHaberCents ?? 0) + esperado
    if (s.status === 'OPEN') {
      fila.abierta = true
      fila.enCursoCents = (fila.enCursoCents ?? 0) + esperado
    }
    if (s.status !== 'OPEN' && s.actualAmount != null) fila.contadoCents = (fila.contadoCents ?? 0) + toCents(s.actualAmount)
    if (contada) fila.diferenciaCents = (fila.diferenciaCents ?? 0) + toCents(s.overShort)
    if (posteriores.has(s.id)) fila.llegoDespuesCents = (fila.llegoDespuesCents ?? 0) + (posteriores.get(s.id) ?? 0)
    filas.set(llave, fila)
  }
  return [...filas.values()].map(f =>
    verEsperado
      ? f
      : {
          ...f,
          debeHaberCents: null,
          diferenciaCents: null,
          enCursoCents: null,
          ...(f.llegoDespuesCents !== undefined ? { llegoDespuesCents: null } : {}),
        },
  )
}
