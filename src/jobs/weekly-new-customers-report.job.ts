/**
 * Weekly New Customers Report Job
 *
 * Sends a weekly email listing venues that both (a) completed onboarding and
 * (b) are on a paid plan — the "activated + paid" signal marketing needs to
 * cross-reference against ad platform contacts and compute cost-per-CLIENT
 * (not just cost-per-contact) per channel.
 *
 * Runs Monday mornings, reporting on the week that just ended (Mon 00:00 -
 * Sun 23:59). D6 (3-dic-2026): cada negocio se cuenta con SU semana, en SU zona
 * (Tijuana y Cancún ya no entran o salen por la de CDMX); el cron, el rótulo del
 * correo y el `weekStart`/`weekEnd` del resultado son la semana de CDMX, la de
 * referencia. Can also be triggered on demand via
 * runNow() — pass { previewOnly: true } to compute the report WITHOUT
 * sending the email (used by the superadmin preview endpoint so a human can
 * see real data before the recurring send is switched on).
 *
 * "Activated" = onboardingCompletedAt in range + status ACTIVE (not TRIAL/
 * LIVE_DEMO/SUSPENDED at report time). "Paid" = planTier is PRO/PREMIUM/
 * ENTERPRISE (GRATIS/null excluded).
 *
 * Planes libres B4 (P5): entran además las sucursales con la marca de contratos nuevos, tengan hoy el plan que tengan (un Básico es
 * GRATIS en `planTier`), con su plan y «Cómo va» de la `FotoDelPlan` de CADA sucursal. Sin ninguna, el correo es el de siempre.
 */

import { CronJob } from 'cron'
import { PlanTier, VenueStatus, type FotoDelPlan } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '../utils/prismaClient'
import logger from '../config/logger'
import emailService from '../services/email.service'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { env } from '../config/env'
import { scheduleJob } from '../observability/jobContext'
import { addCivilDays, venueDayKey } from '../utils/venueDateKeys'
import { zonaValida } from '../utils/datetime'
import { estaVigente, type CondicionDelPlan } from '../services/planesLibres/fotoDelPlan'

/** La zona del cron y de la semana de REFERENCIA (rótulo del correo, `weekStart`/`weekEnd` del resultado). Cada negocio usa la suya. */
const TIMEZONE = 'America/Mexico_City'
const DAY_MS = 86_400_000
/**
 * Margen de la lectura a cada lado de la semana de referencia: la semana cerrada de un negocio empieza, como mucho, 7 días antes o
 * después de la de CDMX (si su fecha local va un día adelante o atrás) y su medianoche difiere < 1 día de la de CDMX. Después se
 * filtra por la semana exacta de cada negocio.
 */
const READ_MARGIN_MS = 8 * DAY_MS
const PAID_TIERS: PlanTier[] = [PlanTier.PRO, PlanTier.PREMIUM, PlanTier.ENTERPRISE]
const PLAN_LABEL: Record<string, string> = { PRO: 'Pro', PREMIUM: 'Premium', ENTERPRISE: 'Enterprise' }
const COMO_VA: Record<CondicionDelPlan, string> = {
  PAGADO: 'Pagado',
  POR_RENOVAR: 'En sus 3 días',
  PRUEBA_CON_TARJETA: 'En prueba, con tarjeta',
  PRUEBA_SIN_TARJETA: 'En prueba, sin tarjeta',
  CORTESIA: 'Cortesía',
  PRORROGA: 'Prórroga',
}

interface NewCustomerRow {
  venueId: string
  name: string
  phone: string | null
  email: string | null
  /** Con contratos nuevos es sólo el nivel que ven las apps anteriores: su plan es `plan`. */
  planTier: PlanTier | null
  onboardingCompletedAt: Date
  /** La zona del negocio (la de su semana y la de la hora que se imprime). */
  timezone: string
  /** Sólo en una sucursal con la marca de contratos nuevos: su plan de hoy (null = ninguno, o por confirmar). */
  plan?: string | null
  /** Va con `plan`. Null si manda su plan clásico: de ése el correo sólo sabe el nivel. */
  comoVa?: string | null
}

type FotoDeLaSucursal = Pick<FotoDelPlan, 'legible' | 'leidaEn' | 'nombre' | 'condicion' | 'cobroNombre'>

/**
 * El plan y «Cómo va» de una sucursal con la marca. Sin plan nuevo mandando se mira primero el clásico: quien volvió a su Pro es «Pro».
 * «Sin plan» y no «ya no tiene»: la marca se pone aunque su primera factura nunca se pague, y la foto no distingue los dos casos.
 */
function planYComoVa(
  foto: FotoDeLaSucursal | null,
  planTier: PlanTier | null,
  ahora: Date,
): Required<Pick<NewCustomerRow, 'plan' | 'comoVa'>> {
  if (!foto || !estaVigente(foto, ahora)) return { plan: null, comoVa: 'Plan por confirmar' }
  if (foto.condicion) return { plan: foto.nombre, comoVa: COMO_VA[foto.condicion as CondicionDelPlan] }
  if (planTier && PAID_TIERS.includes(planTier)) return { plan: PLAN_LABEL[planTier], comoVa: null }
  return { plan: null, comoVa: foto.cobroNombre ? `Sin plan · se le sigue cobrando ${foto.cobroNombre}` : 'Sin plan' }
}

export interface WeeklyNewCustomersResult {
  weekStart: Date
  weekEnd: Date
  customers: NewCustomerRow[]
  emailSent: boolean
  skippedReason?: string
}

export class WeeklyNewCustomersReportJob {
  private job: CronJob | null = null

  constructor() {
    // Monday 8:07 AM Mexico City — offset off the hour/half-hour marks per
    // .claude/rules/cron-jobs.md (avoid the every-job-fires-at-:00 stampede).
    this.job = scheduleJob(
      'weekly-new-customers-report',
      '7 8 * * 1', // 08:07 every Monday
      async () => {
        await this.runNow()
      },
      null,
      false, // Don't start automatically — wired up explicitly once approved.
      TIMEZONE,
    )
  }

  start(): void {
    if (this.job) {
      this.job.start()
      logger.info('Weekly New Customers Report Job started - Mondays at 8:07 AM Mexico City')
    }
  }

  stop(): void {
    this.job?.stop()
  }

  getNextRun(): Date | null {
    return this.job?.nextDate()?.toJSDate() ?? null
  }

  /**
   * Compute (and optionally send) the report for the most recently completed
   * Mon-Sun week relative to `at` (defaults to now).
   *
   * @param opts.previewOnly - compute the data but never call the email API.
   * @param opts.at - override "now" for testing a specific week.
   */
  async runNow(opts: { previewOnly?: boolean; at?: Date } = {}): Promise<WeeklyNewCustomersResult> {
    const { previewOnly = false, at = new Date() } = opts
    const { weekStart, weekEnd } = getLastCompleteWeek(at, TIMEZONE)

    logger.info('Running weekly new customers report', {
      weekStart: weekStart.toISOString(),
      weekEnd: weekEnd.toISOString(),
      previewOnly,
    })

    // Entry read — wrap per cron-jobs.md (pure read, safe to retry on P1001).
    const venues = await retry(
      () =>
        prisma.venue.findMany({
          where: {
            onboardingCompletedAt: {
              gte: new Date(weekStart.getTime() - READ_MARGIN_MS),
              lte: new Date(weekEnd.getTime() + READ_MARGIN_MS),
            },
            status: VenueStatus.ACTIVE,
            // Por la marca y no por su fila: una con la marca que todavía no tiene fila también es un alta («Plan por confirmar»).
            OR: [{ planTier: { in: PAID_TIERS } }, { conContratosNuevos: true }],
          },
          select: {
            id: true,
            name: true,
            phone: true,
            email: true,
            planTier: true,
            onboardingCompletedAt: true,
            timezone: true,
            conContratosNuevos: true,
            fotoDelPlan: { select: { legible: true, leidaEn: true, nombre: true, condicion: true, cobroNombre: true } },
          },
          orderBy: { onboardingCompletedAt: 'asc' },
        }),
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'weekly-new-customers-report.findMany' },
    )

    const leidoEn = new Date()

    // La semana cerrada de CADA negocio, en su zona (una zona vacía o inválida cae en CDMX).
    const weekByZone = new Map<string, { weekStart: Date; weekEnd: Date }>()
    const customers: NewCustomerRow[] = []
    for (const v of venues) {
      const timezone = zonaValida(v.timezone)
      let week = weekByZone.get(timezone)
      if (!week) weekByZone.set(timezone, (week = getLastCompleteWeek(at, timezone)))
      const activatedAt = v.onboardingCompletedAt as Date
      if (activatedAt < week.weekStart || activatedAt > week.weekEnd) continue
      customers.push({
        venueId: v.id,
        name: v.name,
        phone: v.phone,
        email: v.email,
        planTier: v.planTier,
        onboardingCompletedAt: activatedAt,
        timezone,
        ...(v.conContratosNuevos && planYComoVa(v.fotoDelPlan, v.planTier, leidoEn)),
      })
    }

    if (previewOnly) {
      return { weekStart, weekEnd, customers, emailSent: false, skippedReason: 'previewOnly' }
    }

    const recipient = env.WEEKLY_NEW_CUSTOMERS_REPORT_EMAIL
    if (!recipient) {
      logger.warn('WEEKLY_NEW_CUSTOMERS_REPORT_EMAIL not configured — skipping send', { customersFound: customers.length })
      return { weekStart, weekEnd, customers, emailSent: false, skippedReason: 'no_recipient_configured' }
    }

    const sent = await emailService.sendEmail({
      to: recipient,
      subject: `Avoqado — ${customers.length} cliente${customers.length === 1 ? '' : 's'} nuevo${customers.length === 1 ? '' : 's'} esta semana (${formatInTimeZone(weekStart, TIMEZONE, 'd MMM')} - ${formatInTimeZone(weekEnd, TIMEZONE, 'd MMM')})`,
      html: buildReportHtml(customers, weekStart, weekEnd),
    })

    logger.info('Weekly new customers report finished', { customersFound: customers.length, emailSent: sent })

    return { weekStart, weekEnd, customers, emailSent: sent }
  }
}

/**
 * Monday 00:00:00 through Sunday 23:59:59.999 (in `timezone`) of the week before `at`'s week, as real instants.
 *
 * D19: the old code did `setHours`/`setDate` on Mexico City wall-clock fields and never converted back, so the process
 * zone (UTC in production) ran the week from Sunday 18:00 to Sunday 17:59 in Mexico City. The math is now on the civil
 * date (UTC calendar, no hours), so no process zone can move it.
 */
function getLastCompleteWeek(at: Date, timezone: string): { weekStart: Date; weekEnd: Date } {
  const today = venueDayKey(at, timezone)
  const daysSinceMonday = (new Date(`${today}T00:00:00.000Z`).getUTCDay() + 6) % 7 // Mon=0..Sun=6, of the civil date
  const mondayMidnight = (weeksBack: number) =>
    fromZonedTime(`${addCivilDays(today, -daysSinceMonday - 7 * weeksBack)}T00:00:00.000`, timezone)

  return {
    weekStart: mondayMidnight(1),
    weekEnd: new Date(mondayMidnight(0).getTime() - 1), // prior Sunday 23:59:59.999
  }
}

function buildReportHtml(customers: NewCustomerRow[], weekStart: Date, weekEnd: Date): string {
  const range = `${formatInTimeZone(weekStart, TIMEZONE, 'd MMM yyyy')} – ${formatInTimeZone(weekEnd, TIMEZONE, 'd MMM yyyy')}`
  const conPlanesNuevos = customers.some(c => c.comoVa !== undefined)
  const th = (titulo: string) => `<th style="padding:8px 12px;">${titulo}</th>`
  const td = (texto: string) => `<td style="padding:8px 12px;border-bottom:1px solid #eee;">${escapeHtml(texto)}</td>`

  const rows = customers
    .map(
      c => `
      <tr>
        ${[
          c.name,
          c.phone || '—',
          c.email || '—',
          c.plan === undefined ? PLAN_LABEL[c.planTier as PlanTier] : c.plan || '—',
          ...(conPlanesNuevos ? [c.comoVa || '—'] : []),
          formatInTimeZone(c.onboardingCompletedAt, c.timezone, 'd MMM, h:mm a'),
        ]
          .map(td)
          .join('\n        ')}
      </tr>`,
    )
    .join('')

  const empty = `<tr><td colspan="5" style="padding:16px;color:#666;text-align:center;">Ningún cliente nuevo activado y pagado esta semana.</td></tr>`

  return `
    <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:640px;margin:0 auto;">
      <h2 style="margin-bottom:4px;">${conPlanesNuevos ? 'Clientes nuevos con plan' : 'Clientes nuevos activados y pagados'}</h2>
      <p style="color:#666;margin-top:0;">${range} · ${customers.length} cliente${customers.length === 1 ? '' : 's'}${conPlanesNuevos ? resumen(customers) : ''}</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        <thead>
          <tr style="background:#f5f5f5;text-align:left;">
            ${['Negocio', 'Teléfono', 'Email', 'Plan', ...(conPlanesNuevos ? ['Cómo va'] : []), 'Activado'].map(th).join('\n            ')}
          </tr>
        </thead>
        <tbody>${customers.length ? rows : empty}</tbody>
      </table>
      <p style="color:#999;font-size:12px;margin-top:24px;">Reporte automático semanal — Avoqado.</p>
    </div>`
}

/**
 * « · 3 pagados · 5 en prueba · 1 con plan de antes» (el clásico, que no dice cómo va: contarlo como «más» se leía como que no paga);
 * lo demás va como «más», para que las partes sumen el total.
 */
function resumen(customers: NewCustomerRow[]): string {
  const cuantos = (...comoVa: string[]) => customers.filter(c => c.comoVa && comoVa.includes(c.comoVa)).length
  const pagados = cuantos(COMO_VA.PAGADO)
  const enPrueba = cuantos(COMO_VA.PRUEBA_CON_TARJETA, COMO_VA.PRUEBA_SIN_TARJETA)
  const deAntes = customers.filter(c => !c.comoVa).length
  const mas = customers.length - pagados - enPrueba - deAntes
  return [
    pagados && `${pagados} pagado${pagados === 1 ? '' : 's'}`,
    enPrueba && `${enPrueba} en prueba`,
    deAntes && `${deAntes} con plan de antes`,
    mas && `${mas} más`,
  ]
    .filter(Boolean)
    .map(parte => ` · ${parte}`)
    .join('')
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

// Export singleton instance — matches the pattern used by every other job in this folder.
export const weeklyNewCustomersReportJob = new WeeklyNewCustomersReportJob()
