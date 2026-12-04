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

import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { venueStartOfDay, venueEndOfDay, DEFAULT_TIMEZONE } from '../../utils/datetime'
import { finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '../../utils/diaDeNegocio'
import { dondeHoraRealEntre } from '../shared/horaRealDelAparato'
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
  openDrawers: Array<{ id: string; openedByName: string; openedAt: string; startingAmountCents: number }>
  clockedInStaff: Array<{ id: string; name: string; clockInTime: string; status: string }>
  /** True when nothing blocks the close. */
  readyToClose: boolean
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

  const [payments, openOrders, openDrawers, clockedIn, vales] = await Promise.all([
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
    prisma.cashDrawerSession.findMany({
      where: { venueId, status: 'OPEN' },
      select: { id: true, openedByName: true, openedAt: true, startingAmount: true },
    }),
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
    })),
    clockedInStaff: clockedIn.map(t => ({
      id: t.id,
      name: `${t.staff?.firstName ?? ''} ${t.staff?.lastName ?? ''}`.trim(),
      clockInTime: t.clockInTime.toISOString(),
      status: t.status,
    })),
    readyToClose: openOrders.length === 0 && openDrawers.length === 0 && clockedIn.length === 0,
    ...(incluirRedondeo ? { cashRounding: roundingCents / 100 } : {}),
    ...(vales ? { unpaidAreaTickets: vales } : {}),
  }
}
