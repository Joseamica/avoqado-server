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
import { dondeHoraRealEntre, sqlRangoHoraRealSql } from '../shared/horaRealDelAparato'
import { SQL_ES_EFECTIVO } from '../shared/cashDrawerPosting'
import { DEL_CORTE } from '../shared/eventosDelCorte'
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
  }>
  /** Las filas + «Sin caja» en «debe haber»; «contado» y «diferencia» sólo de las filas. */
  porCajaTotal?: { debeHaberCents: number | null; contadoCents: number; diferenciaCents: number | null }
  /** El efectivo del día que no entró a ninguna caja (aparatos en «Ninguna», cobrado sin caja abierta…), con signo. */
  sinCajaCents?: number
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
        const porCaja = await porCajaDelDia(db, sesiones, verEsperado)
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
      return { sesiones, porCaja: await porCajaDelDia(prisma, sesiones, verEsperado) }
    })
}

/**
 * «Sin caja»: el efectivo del día (misma ventana que las ventas) sin su movimiento del servidor en ningún cajón, con signo (los
 * reembolsos restan). Misma definición de «efectivo del cajón» que el conciliador. Fuera, como allí, la venta tardía de un turno o una
 * caja ya cerrados (D4/S3): ya la contó SU cajón. Lo cobrado por cuenta de Rappi no cuenta (no es venta del negocio).
 */
async function efectivoSinCaja(db: Db, venueId: string, from: Date, to: Date, diaDeNegocio: boolean): Promise<number> {
  const ventana = diaDeNegocio
    ? sqlRangoHoraRealSql('p', from, to)
    : Prisma.sql`p."createdAt" >= ${utcTs(from)} AND p."createdAt" <= ${utcTs(to)}`
  const filas = await db.$queryRaw<Array<{ total: Prisma.Decimal | null }>>`
    SELECT SUM(p.amount + COALESCE(p."tipAmount", 0) + COALESCE(p."cashRoundingAmount", 0)) AS total
    FROM "Payment" p
    WHERE p."venueId" = ${venueId}
      AND p.status = 'COMPLETED'
      AND p.type <> 'TEST'
      AND ${ventana}
      -- Sólo lo cobrado en Avoqado (SoftRestaurant lleva su propia caja), como el conciliador.
      AND p."originSystem" = 'AVOQADO'
      AND ${SQL_ES_EFECTIVO('p')}
      AND p."posRawData" ->> 'ventaDeTurnoCerrado' IS NULL
      AND p."posRawData" ->> 'cajaDeLaVentaCerrada' IS NULL
      AND NOT EXISTS (
        -- ve-posteriores: «Sin caja»: un cobro con su movimiento, aunque haya llegado después, no es «sin caja»
        SELECT 1 FROM "CashDrawerEvent" e
        WHERE e."venueId" = p."venueId" AND e."localId" IN ('srv-cash-sale:' || p.id, 'srv-refund:' || p.id)
      )
  `
  return toCents(filas?.[0]?.total ?? 0)
}

/** Las sesiones del día: las que se abrieron o se cerraron en él, y TODAS las abiertas (las de `openDrawers`, como hoy). */
function sesionesDelDia(db: Db, venueId: string, from: Date, to: Date) {
  return db.cashDrawerSession.findMany({
    where: { venueId, OR: [{ status: 'OPEN' }, { openedAt: { gte: from, lte: to } }, { closedAt: { gte: from, lte: to } }] },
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

  const [payments, openOrders, cajas, clockedIn, vales] = await Promise.all([
    prisma.payment.findMany({
      where: dia
        ? dondeHoraRealEntre({ venueId, status: 'COMPLETED' as const }, from, to)
        : { venueId, status: 'COMPLETED' as const, createdAt: { gte: from, lte: to } },
      select: { method: true, amount: true, tipAmount: true, cashRoundingAmount: true },
    }),
    // Open checks = orders neither completed nor cancelled/deleted.
    prisma.order.findMany({
      where: {
        venueId,
        status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
      },
      select: { total: true },
    }),
    cajasDelDia(venueId, from, to, !!dia, incluirRedondeo),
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
  const debeHaberFilas = suma(porCaja.map(f => f.debeHaberCents))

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
  const openChecksTotal = openOrders.reduce((sum, o) => sum + toCents(o.total), 0)

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    sales: {
      totalCents,
      tipsCents,
      transactionCount,
      averageTicketCents: transactionCount > 0 ? Math.round(totalCents / transactionCount) : 0,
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
  const grupos = await db.cashDrawerEvent.groupBy({
    by: ['sessionId', 'type'],
    // hz:de3ca3e4:D1 (plan v11 C): el «Debe haber» de una caja es el de su corte; lo que llegó después no entra.
    where: { sessionId: { in: sesiones.map(s => s.id) }, ...DEL_CORTE },
    _sum: { amount: true },
  })
  const movimientos = new Map<string, number>()
  for (const g of grupos) {
    const signo = g.type === 'PAY_OUT' ? -1 : g.type === 'PAY_IN' || g.type === 'CASH_SALE' ? 1 : 0
    movimientos.set(g.sessionId, (movimientos.get(g.sessionId) ?? 0) + signo * toCents(g._sum.amount ?? 0))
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
    filas.set(llave, fila)
  }
  return [...filas.values()].map(f => (verEsperado ? f : { ...f, debeHaberCents: null, diferenciaCents: null, enCursoCents: null }))
}
