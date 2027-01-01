/**
 * Nightly Sales Summary Email Job
 *
 * One sales summary email per PERSON and day, with all their venues in it (hz:fefe1a4f:D11). Who gets it and for which venues:
 * `resumenDiario.ts`. Runs at 07:02 Mexico City time and reports YESTERDAY's full BUSINESS day of each venue, in the venue's zone
 * (D17, founder 16-nov-2026: in the morning with yesterday complete, like Square and Toast). The business day runs from 4:00 a. m.
 * to 1 ms before 4:00 a. m. of the next day (hz:117e7d39:D6, `diaDeNegocio.ts`): a 1:30 a. m. sale belongs to the day before.
 *
 * - One venue: its full summary (`datosDelResumen`). Two or more: one table with the figures of «Todos mis negocios».
 * - On top, what stands out from yesterday («Para revisar», `porRevisar/correo.ts`), read once for everyone.
 * - Nothing sold or refunded that day, and nothing to review: no email.
 * - Whoever failed gets one more try at the end; if their sales (or some venue's) still can't be read, the email says so, never $0.
 *
 * Can also be triggered manually via runNow() for testing: with a venueId, only that venue and its people.
 */

import { CronJob } from 'cron'
import logger from '../config/logger'
import prisma from '../utils/prismaClient'
import { armarPanel, type PanelDeNegocios } from '../services/negocios/panelDeNegocios.service'
import { avisoSinLectura, correoDeVariasSucursales } from '../services/negocios/correoDeVariasSucursales'
import { bloqueParaRevisar, leerParaElCorreo, NADA_QUE_REVISAR } from '../services/negocios/porRevisar/correo'
import type { SucursalDelPanel } from '../services/negocios/sucursalesDelDueno'
import { destinatariosDelResumen, type Destinatario } from '../services/notifications/resumenDiario'
import { getSalesSummary, type SalesSummaryMetrics } from '../services/dashboard/sales-summary.dashboard.service'
import { sqlAdelantado, sqlCargosDeLaCuenta, sqlCuentaQueEsVenta, sqlNoEsAjusteDeLaApp } from '../services/dashboard/salesSummaryPoblacion'
import emailService, { encabezadosDeBaja } from '../services/email.service'
import { sqlDevueltoDeLoCobradoDeMas } from '../services/dashboard/devueltoDeLoCobradoDeMas'
import { sqlYaEsVenta } from '../services/shared/cuentaDeEncargo'
import { sqlRangoHoraRealSql } from '../services/shared/horaRealDelAparato'
import { Prisma } from '@prisma/client'
import { sqlImpuestoQueSeCobraAparte } from '../services/shared/orderBalance'
import { NOMBRE_DEL_CANAL } from '../services/dashboard/salesSummaryCanales'
import { repartirPorCategoria } from '../services/shared/ventasPorCategoria'
import { sqlOrdenSinTarjetas } from '../services/giftCards/giftCardMarks'
import { sqlPaymentIsNotReservationPrepayment } from '../services/reservation/reservationPrepaymentMarks'
import { BASE_URL, FRONTEND_URL } from '../config/env'
import { zonaValida } from '../utils/datetime'
import { HORA_DE_CORTE, diaDeNegocioDe, finDelDiaDeNegocio, hoyDeNegocio, inicioDelDiaDeNegocio } from '../utils/diaDeNegocio'
import { signUnsubscribeToken } from '../utils/unsubscribeToken'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { isUndeliverableEmail } from '../utils/undeliverableEmail'
import { addCivilDays } from '../utils/venueDateKeys'
import { scheduleJob } from '../observability/jobContext'

// ============================================================
// Types
// ============================================================

/** Qué día de negocio reporta el correo: el de `now` o el anterior. */
export type NightlyReportDay = 'today' | 'yesterday'

/**
 * D17 (founder, 16-nov-2026): el correo sale en la mañana con el día COMPLETO de ayer, como Square y Toast. 'today' sólo
 * sirve con un envío al cierre del día; el de las 22:02 dejaba fuera lo que se vendía después.
 */
const NIGHTLY_REPORT_DAY: NightlyReportDay = 'yesterday'

/** Antes de volver a leer: cuando muchos trabajos arrancan juntos la base rechaza conexiones, y se recupera en menos de 10 s (`cron-jobs.md`). */
const ESPERA_ANTES_DE_RELEER_MS = 10_000

export interface ReportWindow {
  start: Date
  end: Date
}

// Email-shaped metrics: the nightly job never passes a paymentMethod filter, so
// order-derived fields are always present at runtime. We coerce nulls to 0 at
// the boundary and type the email payload with a non-nullable variant.
type SalesSummaryMetricsForEmail = {
  [K in keyof SalesSummaryMetrics]: NonNullable<SalesSummaryMetrics[K]>
}

interface VenueSalesSummaryData {
  venueId: string
  venueName: string
  venueTimezone: string
  venueCurrency: string
  reportDate: Date
  businessHoursStart: string
  businessHoursEnd: string
  dashboardUrl: string
  metrics: SalesSummaryMetricsForEmail
  // Comparison with previous period
  previousPeriod?: {
    netSales: number
    avgOrder: number
    transactionCount: number
  }
  // Category breakdown (D21: Σ rows = metrics.netSales; rows that are not a category carry itemsSold null)
  categoryBreakdown: CategoryRow[]
  // Order source breakdown
  orderSources: Array<{
    source: string
    orders: number
    netSales: number
    avgOrder: number
  }>
  // Last week's metrics for weekly comparison
  lastWeekMetrics?: {
    grossSales: number
    items: number
    serviceCosts: number
    discounts: number
    refunds: number
    netSales: number
    taxes: number
    tips: number
    totalCollected: number
    platformFees: number
    transactionCount: number
    orderCount?: number | null
  }
  // Customer metrics (if available)
  customers?: {
    total: number
    new: number
    returning: number
  }
  /**
   * D15: el puente QR legacy (MindForm) no contestó en alguno de los tres resúmenes del correo (el día reportado, el
   * anterior o el mismo día de la semana pasada): el total o sus comparaciones pueden estar incompletos y el correo lo dice.
   */
  legacyUnavailable?: true
}

interface JobResult {
  /** Sucursales cuyas ventas salieron en algún correo. */
  venuesProcessed: number
  emailsSent: number
  /** Personas que se quedaron sin sus ventas, aunque les haya llegado el aviso. */
  errors: number
}

/** Un correo ya armado: mandarlo otra vez manda el mismo. */
interface CorreoArmado {
  enviar: () => Promise<boolean>
  /** Le faltan las ventas de alguna sucursal, o algo de lo que hay que revisar. */
  aMedias: boolean
}

const esperar = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

// ============================================================
// Job Class
// ============================================================

export class NightlySalesSummaryJob {
  private job: CronJob | null = null
  private isRunning: boolean = false

  constructor() {
    // Run daily at 07:02 AM Mexico City time (offset from */5 cron jobs to avoid Resend rate limits).
    // By then the calendar day being reported (yesterday, NIGHTLY_REPORT_DAY) has closed in every Mexican zone
    // (Tijuana is 05:02-06:02, Cancún 08:02), so the reported day is complete.
    this.job = scheduleJob(
      'nightly-sales-summary',
      '2 7 * * *', // At 07:02 every day
      async () => {
        await this.sendSalesSummaries({ conLlave: true })
      },
      null,
      false, // Don't start automatically
      'America/Mexico_City',
    )
  }

  /**
   * Start the cron job
   */
  start(): void {
    if (this.job) {
      this.job.start()
      logger.info('Nightly Sales Summary Job started - daily at 07:02 AM Mexico City (reports yesterday)')
    }
  }

  /**
   * Stop the cron job
   */
  stop(): void {
    if (this.job) {
      this.job.stop()
      logger.info('Nightly Sales Summary Job stopped')
    }
  }

  /**
   * Run manually (for testing or ad-hoc execution)
   * @param venueId Optional - if provided, only sends this venue's summary
   */
  async runNow(venueId?: string): Promise<JobResult> {
    return this.sendSalesSummaries({ venueId })
  }

  /** `conLlave`: Resend deja salir un solo correo por persona y día reportado, aunque el trabajo corra dos veces. */
  private async sendSalesSummaries({ venueId, conLlave = false }: { venueId?: string; conLlave?: boolean }): Promise<JobResult> {
    // Prevent concurrent runs
    if (this.isRunning) {
      logger.warn('Nightly sales summary already in progress, skipping')
      return { venuesProcessed: 0, emailsSent: 0, errors: 0 }
    }

    this.isRunning = true
    const startTime = Date.now()
    const enviadas = new Set<string>()
    let emailsSent = 0
    let errors = 0

    try {
      logger.info('Starting nightly sales summary job...')

      // One anchor for the whole run: every venue reports the same calendar day even if the run takes minutes.
      const now = new Date()
      const personas = await destinatariosDelResumen(venueId)
      logger.info(`Found ${personas.length} people to email`)

      // Lo de una sucursal se calcula una vez, aunque sea de dos personas. Lo que tronó no se guarda: se vuelve a leer.
      const leidos = new Map<string, DatosDelResumen>()
      /** Igual con las de varias, por persona, si se leyeron todas: una relectura a medias no reemplaza a la completa. */
      const paneles = new Map<string, PanelDeNegocios>()
      const datosDe = async (sucursal: SucursalDelPanel) => {
        const datos = leidos.get(sucursal.id) ?? (await datosDelResumen(sucursal, now))
        leidos.set(sucursal.id, datos)
        return datos
      }

      const todas = [...new Map(personas.flatMap(p => p.sucursales.map(s => [s.id, s] as const))).values()]
      let porRevisar = await leerParaElCorreo(todas, now)
      /** Nunca truena: por esto nadie se queda sin sus ventas. */
      const paraRevisarDe = (persona: Destinatario) => {
        try {
          return bloqueParaRevisar(porRevisar, persona)
        } catch (error) {
          logger.error('📧 [RESUMEN] No se pudo armar lo que hay que revisar de una persona', { staffId: persona.staffId, error })
          return NADA_QUE_REVISAR
        }
      }

      const llaveDe = (persona: Destinatario) =>
        conLlave ? `resumen-ventas-${persona.staffId}-${diaReportado(persona.sucursales[0], now)}` : undefined

      /** `null`: ayer no vendió ni reembolsó, y no hay nada que revisar. Truena si no se pudieron leer sus ventas. */
      const armar = async (persona: Destinatario): Promise<CorreoArmado | null> => {
        const { staffId, email, sucursales } = persona
        const ligas = ligasDe(persona)
        const idempotencyKey = llaveDe(persona)
        const paraRevisar = paraRevisarDe(persona)
        if (sucursales.length === 1) {
          const { data, weeklyChange } = await datosDe(sucursales[0])
          const sinVentas = data.metrics.grossSales === 0 && data.metrics.refunds === 0 && !data.legacyUnavailable
          if (sinVentas && !paraRevisar.hayAvisos) return null
          const opciones = { unsubscribeUrl: ligas.baja, idempotencyKey, paraRevisar }
          return {
            enviar: () => emailService.sendSalesSummaryEmail(email, data, weeklyChange, opciones),
            aMedias: paraRevisar.aMedias,
          }
        }
        const panel = paneles.get(staffId) ?? (await armarPanel(sucursales, { period: NIGHTLY_REPORT_DAY }, now, { sinCuentas: true })) // el correo no dice a qué cuenta entró
        if (panel.incomplete.length === 0) paneles.set(staffId, panel)
        const correo = correoDeVariasSucursales(panel, ligas, paraRevisar)
        return (
          correo && {
            enviar: () => mandarCorreo(email, correo, ligas.baja, idempotencyKey),
            aMedias: panel.incomplete.length > 0 || paraRevisar.aMedias,
          }
        )
      }
      const mandarAviso = async (persona: Destinatario): Promise<boolean> => {
        const ligas = ligasDe(persona)
        const correo = avisoSinLectura(persona.sucursales, diaReportado(persona.sucursales[0], now), ligas, paraRevisarDe(persona))
        return mandarCorreo(persona.email, correo, ligas.baja, llaveDe(persona))
      }

      // Ninguna de las dos truena: lo de una persona no detiene a las demás.
      const leer = async (persona: Destinatario): Promise<CorreoArmado | null | undefined> => {
        try {
          // Sólo lee: un corte de conexión se reintenta aquí mismo.
          return await retry(() => armar(persona), {
            retries: 2,
            initialDelay: 1500,
            shouldRetry: shouldRetryDbConnectionError,
            context: 'nightly-sales-summary.armar',
          })
        } catch (error) {
          logger.error('📧 [RESUMEN] No se pudieron leer las ventas de una persona', { staffId: persona.staffId, error })
          return undefined
        }
      }
      /** `null`: a esa dirección nunca se le puede entregar. No es una falla, y el transporte ya dejó su aviso. */
      const mandar = async ({ staffId, email }: Destinatario, enviar: CorreoArmado['enviar']): Promise<boolean | null> => {
        let salio: boolean | null = false
        let error: unknown
        try {
          salio = (await enviar()) || (isUndeliverableEmail(email) ? null : false)
        } catch (e) {
          error = e
        }
        if (salio) emailsSent++
        else if (salio === false) logger.error('📧 [RESUMEN] No salió el correo de una persona', { staffId, error })
        // Rate limit: 500ms between emails (Resend's 2/sec)
        await esperar(500)
        return salio
      }
      const anotar = ({ sucursales }: Destinatario) => sucursales.forEach(s => enviadas.add(s.id))

      const fallas: { persona: Destinatario; correo?: CorreoArmado | null }[] = []
      for (const persona of personas) {
        const correo = await leer(persona)
        // Sin ventas, pero algo no se pudo revisar: se vuelve a ver antes de darlo por un día sin nada.
        if (correo === null && !paraRevisarDe(persona).aMedias) continue
        if (correo && !correo.aMedias) {
          const salio = await mandar(persona, correo.enviar)
          if (salio) anotar(persona)
          if (salio !== false) continue
        }
        fallas.push({ persona, correo })
      }

      const hayQueReleer = ({ correo }: (typeof fallas)[number]) => !correo || correo.aMedias
      if (fallas.some(hayQueReleer)) {
        await esperar(ESPERA_ANTES_DE_RELEER_MS)
        porRevisar = await leerParaElCorreo(todas, now, porRevisar)
      }

      // Una vuelta más. Si lo que falló fue el envío, sale el mismo correo: con otro, su llave lo rechazaría.
      for (const falla of fallas) {
        const { persona } = falla
        const releido = hayQueReleer(falla) ? await leer(persona) : falla.correo
        // Si ahora no se pudieron leer sus ventas, sale lo que se leyó a medias. Va con ellas y dice qué falta: no es un error.
        const correo = releido === undefined ? falla.correo : releido
        if (correo === null) continue
        let salio = await mandar(persona, correo?.enviar ?? (() => mandarAviso(persona)))
        // Quien llegó aquí por una lectura no ha tenido su segundo intento de envío.
        if (salio === false && correo && hayQueReleer(falla)) salio = await mandar(persona, correo.enviar)
        if (correo && salio) anotar(persona)
        else if (salio !== null) errors++
      }

      const duration = ((Date.now() - startTime) / 1000).toFixed(2)

      const venuesProcessed = enviadas.size
      logger.info('Nightly sales summary job completed', {
        venuesProcessed,
        emailsSent,
        errors,
        durationSeconds: duration,
      })

      return { venuesProcessed, emailsSent, errors }
    } catch (error) {
      logger.error('Nightly sales summary job failed', {
        error,
        durationSeconds: ((Date.now() - startTime) / 1000).toFixed(2),
      })

      throw error
    } finally {
      this.isRunning = false
    }
  }

  /**
   * Check if job is currently running
   */
  isJobRunning(): boolean {
    return this.isRunning
  }

  /**
   * Get next scheduled run time
   */
  getNextRun(): Date | null {
    if (this.job) {
      return this.job.nextDate()?.toJSDate() ?? null
    }
    return null
  }
}

// ============================================================
// Helper Functions
// ============================================================

type DatosDelResumen = { data: VenueSalesSummaryData; weeklyChange: number }

/** Las cifras del correo de UNA sucursal. */
export async function datosDelResumen(venue: SucursalDelPanel, now: Date): Promise<DatosDelResumen> {
  // D17: the reported day, the day before and the same day last week, as calendar days in the VENUE's zone
  // (never the process's: production runs in UTC). An unknown or broken zone falls back to Mexico City.
  const timezone = zonaValida(venue.timezone)
  const { reportDay, previousDay, sameDayLastWeek, reportDate } = nightlyReportWindows(now, timezone, NIGHTLY_REPORT_DAY)

  // Get sales summary for the reported day
  const todaySummary = await getSalesSummary(venue.id, {
    startDate: reportDay.start.toISOString(),
    endDate: reportDay.end.toISOString(),
    groupBy: 'paymentMethod',
    timezone,
  })

  // Get the day before for comparison
  const yesterdaySummary = await getSalesSummary(venue.id, {
    startDate: previousDay.start.toISOString(),
    endDate: previousDay.end.toISOString(),
    timezone,
  })

  // Get last week's same day for comparison
  const lastWeekSummary = await getSalesSummary(venue.id, {
    startDate: sameDayLastWeek.start.toISOString(),
    endDate: sameDayLastWeek.end.toISOString(),
    timezone,
  })

  // Get category breakdown (D21: adds up to the headline net sales)
  const categoryBreakdown = reconcileCategoryBreakdown(
    await getCategoryBreakdown(venue.id, reportDay.start, reportDay.end),
    todaySummary.summary.netSales ?? 0,
    todaySummary.summary.refunds,
    venue.id,
    todaySummary.summary.serviceCosts ?? 0,
  )

  // Get order sources breakdown
  const orderSources = await getOrderSourcesBreakdown(venue.id, reportDay.start, reportDay.end, timezone)

  // Prepare email data
  const lwSummary = lastWeekSummary.summary
  const summaryData: VenueSalesSummaryData = {
    venueId: venue.id,
    venueName: venue.name,
    venueTimezone: timezone,
    venueCurrency: venue.currency || 'MXN',
    reportDate,
    // El horario del día de negocio que cubre (hallazgo #15): «4:00 a. m. - 3:59 a. m. del día siguiente» junto a la fecha, como la
    // leyenda del panel (hz:117e7d39:D6).
    businessHoursStart: horaDelReloj(HORA_DE_CORTE, '00'),
    businessHoursEnd: `${horaDelReloj((HORA_DE_CORTE + 23) % 24, '59')} del día siguiente`,
    dashboardUrl: `${FRONTEND_URL}/venues/${venue.slug}`,
    // Nightly job never passes paymentMethod, so order-derived metrics
    // (grossSales/items/etc.) are guaranteed non-null at runtime —
    // coerce with `?? 0` to satisfy the email service's strict `number` shape.
    metrics: {
      ...todaySummary.summary,
      grossSales: todaySummary.summary.grossSales ?? 0,
      orderCount: todaySummary.summary.orderCount ?? undefined,
      items: todaySummary.summary.items ?? 0,
      serviceCosts: todaySummary.summary.serviceCosts ?? 0,
      discounts: todaySummary.summary.discounts ?? 0,
      netSales: todaySummary.summary.netSales ?? 0,
      deferredSales: todaySummary.summary.deferredSales ?? 0,
      taxes: todaySummary.summary.taxes ?? 0,
      // D6 · «Sin cobrar» (aditivos): el correo los pinta sólo si hay cuentas abiertas.
      unpaidSales: todaySummary.summary.unpaidSales ?? 0,
      unpaidOrders: todaySummary.summary.unpaidOrders ?? 0,
    },
    previousPeriod: {
      netSales: yesterdaySummary.summary.netSales ?? 0,
      avgOrder: yesterdaySummary.summary.orderCount ? (yesterdaySummary.summary.netSales ?? 0) / yesterdaySummary.summary.orderCount : 0,
      transactionCount: yesterdaySummary.summary.transactionCount,
    },
    lastWeekMetrics: {
      grossSales: lwSummary.grossSales ?? 0,
      items: lwSummary.items ?? 0,
      serviceCosts: lwSummary.serviceCosts ?? 0,
      discounts: lwSummary.discounts ?? 0,
      refunds: lwSummary.refunds,
      netSales: lwSummary.netSales ?? 0,
      taxes: lwSummary.taxes ?? 0,
      tips: lwSummary.tips,
      totalCollected: lwSummary.totalCollected,
      platformFees: lwSummary.platformFees,
      transactionCount: lwSummary.transactionCount,
      orderCount: lwSummary.orderCount,
    },
    categoryBreakdown,
    orderSources,
    ...(todaySummary.legacyUnavailable || yesterdaySummary.legacyUnavailable || lastWeekSummary.legacyUnavailable
      ? { legacyUnavailable: true as const }
      : {}),
  }

  // Calculate weekly comparison — coerce nullable netSales to 0 because
  // the nightly job never filters (so these are always present at runtime).
  const todayNetSales = todaySummary.summary.netSales ?? 0
  const lastWeekNetSales = lastWeekSummary.summary.netSales ?? 0
  const weeklyNetSalesChange = lastWeekNetSales > 0 ? ((todayNetSales - lastWeekNetSales) / lastWeekNetSales) * 100 : 0

  return { data: summaryData, weeklyChange: weeklyNetSalesChange }
}

/** El día que se reporta, 'AAAA-MM-DD'. */
function diaReportado({ timezone }: SucursalDelPanel, now: Date): string {
  const zona = zonaValida(timezone)
  return diaDeNegocioDe(nightlyReportWindows(now, zona, NIGHTLY_REPORT_DAY).reportDate, zona)
}

/** La baja y las preferencias van con su primera sucursal; la baja vale para todas. */
function ligasDe({ staffId, sucursales, esDuenoDeTodas }: Destinatario) {
  const [{ id: venueId, slug, organizationId }] = sucursales
  const deUnNegocio = sucursales.every(s => s.organizationId === organizationId)
  // Los paneles de varios negocios sólo abren a su dueño; a los demás, «/» los lleva a su sucursal.
  const deVarias = !esDuenoDeTodas ? '/' : deUnNegocio ? `/organizations/${organizationId}` : '/my-businesses'
  const panel = sucursales.length === 1 ? `/venues/${slug}` : deVarias
  const token = signUnsubscribeToken({ staffId, venueId, category: 'SALES' })
  return {
    panel: `${FRONTEND_URL}${panel}`,
    baja: `${BASE_URL || 'http://localhost:3000'}/api/v1/public/unsubscribe?token=${token}`,
    preferencias: `${FRONTEND_URL}/venues/${slug}/notifications/preferences`,
  }
}

const mandarCorreo = (to: string, correo: { subject: string; html: string; text: string }, baja: string, idempotencyKey?: string) =>
  emailService.sendEmail({ to, ...correo, headers: encabezadosDeBaja({ url: baja }), idempotencyKey, logSeguro: true })

/** «4:00 a. m.» de una hora 0-23 del reloj del negocio, como la escribe el correo. */
const horaDelReloj = (hora: number, minutos: string) => `${hora % 12 || 12}:${minutos} ${hora < 12 ? 'a. m.' : 'p. m.'}`

/**
 * D17 + D6: the windows of the nightly email, as BUSINESS days in the venue's zone (hz:117e7d39:D6), whatever the zone of the
 * process: from `HORA_DE_CORTE` (4:00 a. m.) to 1 ms before 4:00 a. m. of the next day, the same cut as the dashboard and the AI.
 *
 * The old code formatted the venue's date and parsed «MM/DD/YYYY 00:00:00» back with `new Date`, which reads it in the
 * PROCESS zone: in production (UTC) a Mexico City «today» ran from 18:00 of the day before to 17:59. The day arithmetic
 * here is on the business date (UTC calendar math, no hours), so a DST night lasts its real 23 or 25 hours and «last week»
 * lands on that day's own 4:00 a. m.
 *
 * Consecutive days are contiguous and never overlap in any IANA zone (Codex r1): `inicioDelDiaDeNegocio` takes the first
 * instant of the cut, and a day ends 1 ms before the next one starts.
 */
export function nightlyReportWindows(
  now: Date,
  timezone: string | null | undefined,
  day: NightlyReportDay,
): { reportDay: ReportWindow; previousDay: ReportWindow; sameDayLastWeek: ReportWindow; reportDate: Date } {
  const tz = zonaValida(timezone)
  const hoy = hoyDeNegocio(tz, now)
  const dia = (offset: number): ReportWindow => {
    const fecha = addCivilDays(hoy, offset)
    return { start: inicioDelDiaDeNegocio(fecha, tz), end: finDelDiaDeNegocio(fecha, tz) }
  }
  const base = day === 'today' ? 0 : -1
  const reportDay = dia(base)
  return {
    reportDay,
    previousDay: dia(base - 1),
    sameDayLastWeek: dia(base - 7),
    // The email prints it with toLocaleDateString(…, { timeZone: venue }): the middle of the window is always inside its day.
    reportDate: new Date(Math.floor((reportDay.start.getTime() + reportDay.end.getTime()) / 2)),
  }
}

export type CategoryRow = { name: string; itemsSold: number | null; netSales: number }

const CATEGORY_ROWS = 10

/**
 * D21 (16-nov-2026): the email's «Desglose de ventas» adds up to the same email's net sales, to the cent.
 *
 * The categories are built from the order LINES, so a sale with no lines never reached them: the TPV quick charge
 * (FAST-…, free amount) and a manual entry from the dashboard. Measured on av-db-25: 160 orders, $28,757.69 (Avoqado Full
 * 27-oct: categories $446.00 against net sales $472.99, the 3 FAST orders). Square does the same with a custom amount:
 * it lands in its «Uncategorized» bucket. Here it gets its own row, because «Sin categorizar» already means «product with
 * no category».
 *
 * The rows: the top 10 categories, the rest folded into «Otras categorías» (the old LIMIT 10 dropped them), the day's
 * refunds as a negative row (the headline subtracts them; they have no category), and what is left of the headline after
 * all that as «Ventas sin producto». The categories already carry each order's whole net (see `getCategoryBreakdown`), so
 * the remainder is, measured, the orders with no lines (and Mindform's legacy QR payments, which the headline adds and carry
 * no lines here either). A remainder below zero can only come from a sale that changed between the email's queries
 * (Codex r1 #3, the same race the headline's own queries have): no negative row is invented, it is logged.
 */
export function reconcileCategoryBreakdown(
  categories: CategoryRow[],
  netSales: number,
  refunds: number,
  venueId?: string,
  serviceCosts = 0,
): CategoryRow[] {
  const cents = (n: number) => Math.round(n * 100)
  const rows: CategoryRow[] = categories.slice(0, CATEGORY_ROWS).map(c => ({ ...c, netSales: cents(c.netSales) / 100 }))
  const rest = categories.slice(CATEGORY_ROWS)
  if (rest.length > 0) {
    rows.push({
      name: 'Otras categorías',
      itemsSold: rest.reduce((s, c) => s + (c.itemsSold ?? 0), 0),
      netSales: rest.reduce((s, c) => s + cents(c.netSales), 0) / 100,
    })
  }
  if (cents(refunds) > 0) rows.push({ name: 'Devoluciones', itemsSold: null, netSales: -cents(refunds) / 100 })
  // D2 (21-nov-2026): the service charges are a sale in the headline but have no category (the categories carry the merchandise).
  if (cents(serviceCosts) > 0) rows.push({ name: 'Cargos por servicio', itemsSold: null, netSales: cents(serviceCosts) / 100 })
  const remainder = cents(netSales) - rows.reduce((s, r) => s + cents(r.netSales), 0)
  if (remainder > 0) rows.push({ name: 'Ventas sin producto (importe libre)', itemsSold: null, netSales: remainder / 100 })
  else if (remainder < 0) {
    logger.warn('⚠️ Desglose por categoría mayor que las ventas netas: una venta cambió mientras se armaba el correo', {
      venueId,
      netSales,
      excessCents: -remainder,
    })
  }
  return rows
}

/**
 * Get sales breakdown by category — every category, net desc (`reconcileCategoryBreakdown` folds the tail). Bounded by
 * the venue's own categories (one row each).
 *
 * D21 (Codex r1 #1, #2): each ORDER's net — the same one the headline sums, subtotal − LEAST(discount, subtotal) + the IVA
 * charged on top — is shared out to its categories; how it is shared lives in `repartirPorCategoria` (the POS cash-drawer
 * closeout shares the same way). An order that cannot be shared (no lines, or every line a cortesía) is left out.
 */
export async function getCategoryBreakdown(
  venueId: string,
  startDate: Date,
  endDate: Date,
): Promise<Array<{ name: string; itemsSold: number; netSales: number }>> {
  const categories = await repartirPorCategoria(prisma, {
    // A work order's lines have no product: they read as what they are, not as an uncategorized product.
    nombre: Prisma.sql`COALESCE(c.name, CASE WHEN cu.de_encargo THEN ${NOMBRE_DEL_CANAL.WORK_ORDERS} ELSE 'Sin categorizar' END)`,
    // hz:0a8a6dbd:D2: a line the delivery app removed stops sharing once its removal is settled, which is when the order went down.
    // `removedAt` alone comes earlier, and stays if the adjustment waits for a person: the order still charges the line and its money
    // would land on the other categories. NO_DELTA is also a removal that never happened (the app closed the order with the product
    // inside): the reconciliation leaves those ids in its ActivityLog row.
    renglones: Prisma.sql`(oi."removedAt" IS NULL OR NOT EXISTS (
      SELECT 1 FROM "DeliveryLineAction" a
      WHERE a."orderId" = oi."orderId" AND a."orderItemId" = oi.id AND (a.settlement = 'REFUNDED' OR (
        a.settlement = 'NO_DELTA' AND NOT EXISTS (
          SELECT 1 FROM "ActivityLog" l
          WHERE l.entity = 'Order' AND l."entityId" = a."orderId" AND l.action = 'DELIVERY_LINE_ACTIONS_CLOSED_BY_PROVIDER'
            AND l.data->'sinDelta' @> to_jsonb(a.id)
        )
      ))
    ))`,
    // The app can swap the product for one we have no line for. The order then says more than the lines that stayed: that part is nobody's
    // category here, and the breakdown shows it as «Ventas sin producto».
    vendido: Prisma.sql`cu.vendido`,
    cuentas: Prisma.sql`
      SELECT
        o.id AS order_id,
        o."workOrderId" IS NOT NULL AS de_encargo,
        CASE WHEN EXISTS (SELECT 1 FROM "OrderItem" r WHERE r."orderId" = o.id AND r."removedAt" IS NOT NULL) THEN o.subtotal ELSE 0 END AS vendido,
        o.subtotal - LEAST(o."discountAmount", o.subtotal) + ${Prisma.raw(sqlImpuestoQueSeCobraAparte('o'))} AS importe
      FROM "Order" o
      WHERE o."venueId" = ${venueId}
        AND ${sqlRangoHoraRealSql('o', startDate, endDate)} -- D93: la hora real, la misma del resumen de arriba
        -- D21: the SAME orders as the headline net sales (getSalesSummary «1. Gross Sales»): it counted PENDING and DELETED
        -- orders and gift-card sales, which the headline does not (27 orders, $5,455.50 too many in av-db-25).
        -- D6 (21-nov-2026): and only the collected ones (base de caja): an open account is «Sin cobrar», not a sale.
        AND ${Prisma.raw(sqlCuentaQueEsVenta('o'))}
    `,
  })
  return categories.map(c => ({ name: c.nombre, itemsSold: c.unidades, netSales: c.total }))
}

/**
 * Orders whose discount exceeds their own subtotal — the ones `LEAST(discount, subtotal)`
 * clamps in `getOrderSourcesBreakdown`.
 *
 * A clamp that corrects in silence is how a damaged row stays damaged forever:
 * the email looks right, so nobody ever learns the order needs fixing. This is
 * the cheap second pass that names them.
 *
 * Diagnostics only — it must NEVER break the owner's nightly email, so a failure
 * here is swallowed after being logged. The email is the product; this is not.
 */
async function warnOnClampedOrders(venueId: string, startDate: Date, endDate: Date): Promise<void> {
  const SAMPLE_LIMIT = 20

  try {
    const damaged = await prisma.$queryRaw<
      Array<{ id: string; orderNumber: string; subtotal: unknown; discounts: unknown; net_sales: unknown }>
    >`
      SELECT
        o.id,
        o."orderNumber",
        o.subtotal,
        o."discountAmount" as discounts,
        o.subtotal - o."discountAmount" as net_sales
      FROM "Order" o
      WHERE o."venueId" = ${venueId}
        AND ${sqlRangoHoraRealSql('o', startDate, endDate)}
        AND o.status NOT IN ('CANCELLED')
        AND o."paymentStatus" NOT IN ('REFUNDED')
        AND ${Prisma.raw(sqlYaEsVenta('o'))}
        -- D43: the same per-order net as getOrderSourcesBreakdown (a table cortesía is already out of the subtotal).
        AND o.subtotal - o."discountAmount" < 0
        -- B2c F2: desde B2/B2c la cabecera es Σ filas SIN tope; una cortesía sobre un fijo (160 sobre 150, total 0) es legítima.
        -- Sólo es daño la cabecera que sus FILAS no explican: sin filas (ORD-1779465117373) o Σ filas ≠ cabecera.
        AND (SELECT SUM(od.amount) FROM "OrderDiscount" od WHERE od."orderId" = o.id) IS DISTINCT FROM o."discountAmount"
      ORDER BY net_sales ASC
      LIMIT ${SAMPLE_LIMIT + 1}
    `

    if (damaged.length === 0) return

    // Data damage, not money at risk — the sale was already clamped to 0, so
    // nothing is being over- or under-paid. Someone just has to go fix the row.
    const base = { venueId, clampedOrders: damaged.length > SAMPLE_LIMIT ? `${SAMPLE_LIMIT}+` : damaged.length }

    if (damaged.length > SAMPLE_LIMIT) {
      logger.warn('⚠️ Órdenes con descuento mayor que su subtotal: net sales negativo, se reportó 0 (data dañada)', {
        ...base,
        note: `Más de ${SAMPLE_LIMIT} órdenes afectadas; se omite el detalle`,
      })
      return
    }

    for (const order of damaged) {
      logger.warn('⚠️ Orden con descuento mayor que su subtotal: net sales negativo, se reportó 0 (data dañada)', {
        ...base,
        orderId: order.id,
        orderNumber: order.orderNumber,
        subtotal: Number(order.subtotal),
        discounts: Number(order.discounts),
        netSalesBeforeClamp: Number(order.net_sales),
      })
    }
  } catch (error) {
    // Never let an observability query take down the nightly email.
    logger.warn('⚠️ No se pudo revisar órdenes con net sales negativo', { venueId, error })
  }
}

/**
 * Where an order came from, for its sales AND its refunds: with two rules, money returned on a work order would lower another source. A
 * work order wins over the source its account was written with, like in «Ventas por canal».
 */
const SQL_ORIGEN = Prisma.sql`CASE WHEN o."workOrderId" IS NOT NULL THEN 'WORK_ORDERS' ELSE COALESCE(o.source::text, 'TPV') END`

/**
 * Get order sources breakdown (POS, QR, etc.). `timezone` is the venue's: it decides which day a down payment and its sale fall on.
 */
export async function getOrderSourcesBreakdown(
  venueId: string,
  startDate: Date,
  endDate: Date,
  timezone: string,
): Promise<Array<{ source: string; orders: number; netSales: number; avgOrder: number }>> {
  const result = await prisma.$queryRaw<Array<{ source: string; orders: number; net_sales: number }>>`
    SELECT
      ${SQL_ORIGEN} as source,
      COUNT(*)::int as orders,
      -- Same defect as getCategoryBreakdown above, same email, same "netSales"
      -- label: this summed Order.subtotal, which is GROSS of every giveaway.
      -- A 100%-cortesía order that charged 0 was reported as a full sale.
      --
      -- 🔴 D43 (12-nov-2026): the per-order net is the SAME one the Sales Summary
      -- uses (its netSales is the email's headline): subtotal − LEAST(discount,
      -- subtotal), plus the IVA charged on top. It used to also subtract the
      -- line discounts of «net» lines (isItemLevelDiscountSql), but a table
      -- cortesía from the POS (compOrderItem → subtotal = Σ OrderItem.total)
      -- is ALREADY out of the subtotal: the Agua was taken off twice and a
      -- $49.50 check read $29.50. A «Cobrar»/terminal cortesía keeps its line
      -- gross and books the giveaway in Order.discountAmount (COMP row), so the
      -- same formula covers both. Header-only on purpose: imported orders have
      -- no OrderItem rows, and no JOIN means no fan-out by line count.
      -- LEAST caps a single order at zero: 3 orders in live data carry a
      -- discount larger than their own subtotal (one has subtotal 0 with a 300
      -- discount) — an order that sold NOTHING must read as 0 in the owner's
      -- email, never as a negative that cancels a real sale in the same bucket.
      COALESCE(SUM(
        o.subtotal - LEAST(o."discountAmount", o.subtotal)
      -- D16: the IVA an order charged ON TOP is part of what the customer paid (same rule as the summary's netSales),
      -- added outside the clamp like computeStoredOrderTotal does.
      + ${Prisma.raw(sqlImpuestoQueSeCobraAparte('o'))}
      -- D2 (21-nov-2026): the service charge is a sale in the headline too (taxable, it adds to the account total).
      -- hz:0a8a6dbd:D1: and so are the store's own charges on a delivery-app order (bag, delivery).
      + ${Prisma.raw(sqlCargosDeLaCuenta('o'))}), 0) as net_sales
    FROM "Order" o
    WHERE o."venueId" = ${venueId}
      AND ${sqlRangoHoraRealSql('o', startDate, endDate)} -- D93: la hora real, la misma del resumen de arriba
      -- D6 (21-nov-2026, Codex r1 #10): the SAME accounts as the headline — collected, not a draft/cancelled/deleted, not a
      -- gift-card sale. It used to count drafts, deleted accounts, open tables and gift-card sales the headline leaves out.
      AND ${Prisma.raw(sqlCuentaQueEsVenta('o'))}
    GROUP BY 1
    ORDER BY net_sales DESC
  `

  // 🔴 D46 (14-nov-2026): the headline netSales is gross − discounts − REFUNDS, but this breakdown never
  // subtracted refunds: $10 returned from a $100 sale read $90 above and $100 in its channel. Each channel
  // now subtracts the refunds made in the window on ITS orders, with the SAME population as the Sales
  // Summary's refund aggregate (getSalesSummary, «3. Refunds»): REFUND payments by their own createdAt
  // (a refund today of yesterday's sale counts today, like the headline), the sale portion only (the refunded
  // tip never was a sale: hz:nube0000:naa0573a), on an order
  // that is neither cancelled/deleted nor a gift-card sale. Σ channels = headline netSales, to the cent.
  // A refund whose order was sold before the window still lands in its channel, even with 0 orders today.
  const refundsBySource = await prisma.$queryRaw<Array<{ source: string; refunds: unknown }>>`
    SELECT
      ${SQL_ORIGEN} as source,
      -- Refund rows are negative; −SUM keeps Σ groups = |Σ all| like the summary.
      -- D6 (Codex r1 #2): minus what only returned a down payment, owed again (reopenedAmount), like the headline.
      -- hz:89d0c1e8:D2: and minus what only returned money charged twice, like the headline.
      COALESCE(-SUM(p.amount + COALESCE(p."reopenedAmount", 0) + ${Prisma.raw(sqlDevueltoDeLoCobradoDeMas('p'))}), 0) as refunds
    FROM "Payment" p
    JOIN "Order" o ON o.id = p."orderId"
    WHERE p."venueId" = ${venueId}
      AND p.type = 'REFUND'
      -- hz:2949dded:D2: only refunds that really went out (a voided one stays FAILED with its amount), like the headline.
      AND p.status = 'COMPLETED'
      -- hz:fa9494ad:D14 (Codex c2 #5): the reverse of «Deshacer llegada» returns no money, like the headline.
      AND ${sqlPaymentIsNotReservationPrepayment('p')}
      -- hz:2949dded:D1: the delivery app's own adjustment already lowered the order, like the headline.
      AND ${sqlNoEsAjusteDeLaApp('p')}
      AND ${sqlRangoHoraRealSql('p', startDate, endDate)}
      AND o.status NOT IN ('CANCELLED', 'DELETED')
      -- Encargos: a down payment returned before its account is a sale is not a sales refund, like the headline.
      AND NOT ${Prisma.raw(sqlAdelantado('p', 'o', timezone))}
      AND ${sqlOrdenSinTarjetas('o.id')}
    GROUP BY 1
  `

  // The clamp above may have silently zeroed a damaged order. Name them.
  await warnOnClampedOrders(venueId, startDate, endDate)

  const bySource = new Map<string, { orders: number; netSales: number }>()
  for (const r of result) {
    const key = r.source ?? 'TPV'
    const prev = bySource.get(key) ?? { orders: 0, netSales: 0 }
    bySource.set(key, { orders: prev.orders + Number(r.orders), netSales: prev.netSales + Number(r.net_sales) })
  }
  for (const r of refundsBySource) {
    const prev = bySource.get(r.source) ?? { orders: 0, netSales: 0 }
    bySource.set(r.source, { orders: prev.orders, netSales: prev.netSales - Number(r.refunds) })
  }

  return [...bySource.entries()]
    .map(([source, v]) => {
      const netSales = Math.round(v.netSales * 100) / 100
      return {
        source: formatOrderSource(source),
        orders: v.orders,
        netSales,
        avgOrder: v.orders > 0 ? netSales / v.orders : 0,
      }
    })
    .sort((a, b) => b.netSales - a.netSales)
}

/**
 * Format order source for display. Every `OrderSource` needs its name here (a test checks it): one without it reads as its system
 * key («UBER_EATS»). Same names as «Ventas por canal»; the ones that report does not have, as «Origen» in the dashboard's order.
 */
function formatOrderSource(source: string | null): string {
  const sources: Record<string, string> = {
    TPV: 'Punto de venta',
    POS: 'Punto de venta',
    QR: 'Avoqado QR',
    WEB: 'Web',
    KIOSK: 'Kiosco',
    APP: 'App',
    AVOQADO_IOS: 'Avoqado iOS',
    AVOQADO_ANDROID: 'Avoqado Android',
    PHONE: NOMBRE_DEL_CANAL.PHONE,
    PAYMENT_LINK: NOMBRE_DEL_CANAL.PAYMENT_LINK,
    DASHBOARD_MANUAL: NOMBRE_DEL_CANAL.DASHBOARD,
    WORK_ORDERS: NOMBRE_DEL_CANAL.WORK_ORDERS,
    UBER_EATS: NOMBRE_DEL_CANAL.UBER_EATS,
    RAPPI: NOMBRE_DEL_CANAL.RAPPI,
    DIDI_FOOD: NOMBRE_DEL_CANAL.DIDI_FOOD,
    DELIVERY_PLATFORM: NOMBRE_DEL_CANAL.OTHER_DELIVERY,
  }
  return sources[source?.toUpperCase() || 'TPV'] || source || 'Punto de venta'
}

// Export singleton instance
export const nightlySalesSummaryJob = new NightlySalesSummaryJob()
