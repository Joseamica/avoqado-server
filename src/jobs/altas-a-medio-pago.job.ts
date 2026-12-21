import type { CronJob } from 'cron'
import logger from '../config/logger'
import { scheduleJob } from '../observability/jobContext'
import { cerrarAltaSinNavegador } from '../services/onboarding/planActivation.service'
import { terminarAltaCobrada, type ResultadoDelCierre } from '../services/onboarding/terminarAltaCobrada'
import { mandarBienvenidaDelAlta } from '../services/onboarding/bienvenidaDelAlta'
import { PLAN_ACTIVATION_STATUS } from '../services/launchCampaigns/launchCampaignEnums'
import prisma from '../utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '../utils/retry'
import { DATABASE_JOB_SCHEDULES } from './jobSchedules'

/**
 * R1 y R2 de la campaña 3DS — el alta que se quedó «esperando al banco» sin nadie en la pantalla.
 *
 * Cuando el banco pide autorizar el primer cobro, el alta queda IN_PROGRESS con el lease suelto mientras el cliente hace el
 * reto. Si nunca vuelve, nadie la resolvía: con el pago autorizado quedaba cobrada sin acceso (R2), y con el reto abandonado
 * su lugar de la campaña quedaba apartado para siempre (R1). Mismo patrón que `plan-access-reconciliation`: el navegador es
 * el camino rápido, este barrido es la garantía. La decisión de cada alta (y su candado) vive en `cerrarAltaSinNavegador`.
 */

/** Tope por corrida: acota las llamadas a Stripe. */
const LOTE = 25
/** Quieta al menos esto: deja terminar al navegador que acaba de hacer el reto antes de que el barrido lo intente. */
const QUIETA_MS = 15 * 60_000
/**
 * 🔴 H0 (28-oct): el plan ya CONFIRMADO con el alta sin terminar (o terminada a medias). El cobro la termina en el mismo
 * momento; esto es el respaldo si ese cierre falló. Basta poco: el cierre es un CAS idempotente y el único que podría estar
 * a mitad es un «Entrar» que dura segundos.
 */
const QUIETA_ACTIVA_MS = 2 * 60_000

type CronHandle = Pick<CronJob, 'start' | 'stop'>

export interface ResultadoAltasAMedioPago {
  revisadas: number
  cerradas: number
  liberadas: number
  /** H0: altas con el plan confirmado que este barrido terminó. */
  terminadas: number
  fallidas: number
}

interface Dependencias {
  cron?: CronHandle
  resolver?: (organizationId: string) => Promise<'CERRADA' | 'LIBERADA' | 'NADA'>
  terminar?: (organizationId: string) => Promise<ResultadoDelCierre>
  terminarConCompra?: (organizationId: string, compraId: string, o: { bienvenida: boolean }) => Promise<ResultadoDelCierre>
}

/**
 * Planes libres D2 (Codex código r1 #1 y r3 #5): el cierre del alta con la compra que pagó su plan, cuando el navegador no la cerró. Sin
 * el navegador no hay bienvenida: la manda este cierre, sólo si él lo terminó (`TERMINADA`, una vez).
 */
export async function terminarConLaCompraDelAlta(
  organizationId: string,
  compraId: string,
  o: { bienvenida: boolean },
): Promise<ResultadoDelCierre> {
  const cierre = await terminarAltaCobrada(organizationId, { via: 'compra-del-alta', compraId, repararParcial: true })
  // Con la sucursal ya activa la reparación es del cierre a medias del navegador, que ya mandó la suya.
  if (cierre.estado === 'TERMINADA' && o.bienvenida) mandarBienvenidaDelAlta(cierre.venue)
  return cierre
}

export class AltasAMedioPagoJob {
  private readonly cron: CronHandle
  private readonly resolver: (organizationId: string) => Promise<'CERRADA' | 'LIBERADA' | 'NADA'>
  private readonly terminar: (organizationId: string) => Promise<ResultadoDelCierre>
  private readonly terminarConCompra: (organizationId: string, compraId: string, o: { bienvenida: boolean }) => Promise<ResultadoDelCierre>
  private corriendo = false
  /** Cursor rotativo: un puñado de altas que siguen esperando al banco (hasta 23 h) no tapa a las demás. */
  private cursor: string | null = null
  private cursorDeActivas: string | null = null
  private cursorDeCompras: string | null = null

  constructor(deps: Dependencias = {}) {
    this.resolver = deps.resolver ?? cerrarAltaSinNavegador
    this.terminar = deps.terminar ?? (organizationId => terminarAltaCobrada(organizationId, { via: 'barrido', repararParcial: true }))
    this.terminarConCompra = deps.terminarConCompra ?? terminarConLaCompraDelAlta
    this.cron =
      deps.cron ??
      scheduleJob(
        'altas-a-medio-pago',
        DATABASE_JOB_SCHEDULES.altasAMedioPago,
        () => {
          void this.runNow().catch(error => logger.error('Altas a medio pago: la corrida falló', { error }))
        },
        null,
        false,
        'America/Mexico_City',
      )
  }

  start(): void {
    this.cron.start()
    logger.info('Altas a medio pago started')
  }

  stop(): void {
    this.cron.stop()
  }

  async runNow(): Promise<ResultadoAltasAMedioPago> {
    const resultado = { revisadas: 0, cerradas: 0, liberadas: 0, terminadas: 0, fallidas: 0 }
    if (this.corriendo) return resultado
    this.corriendo = true
    try {
      const ahora = Date.now()
      const altas = await retry(
        () =>
          prisma.onboardingProgress.findMany({
            where: {
              completedAt: null,
              planActivationStatus: PLAN_ACTIVATION_STATUS.IN_PROGRESS,
              OR: [{ planActivationLeaseUntil: null }, { planActivationLeaseUntil: { lt: new Date(ahora) } }],
              // B2 Task 5 (b2-r1 #1): con su id guardado o, si es un intento de una versión del editor, también sin él (la
              // respuesta del `create` se perdió): `cerrarAltaSinNavegador` lo busca por la llave del intento.
              AND: [
                {
                  OR: [{ planStripeSubscriptionId: { not: null } }, { planStripeSubscriptionId: null, planOfferVersionNumber: { gte: 2 } }],
                },
              ],
              updatedAt: { lt: new Date(ahora - QUIETA_MS) },
            },
            select: { id: true, organizationId: true },
            orderBy: { id: 'asc' },
            take: LOTE,
            ...(this.cursor ? { cursor: { id: this.cursor }, skip: 1 } : {}),
          }),
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'altas-a-medio-pago.findMany' },
      )
      this.cursor = altas.length > 0 ? altas[altas.length - 1].id : null

      for (const { organizationId } of altas) {
        resultado.revisadas += 1
        try {
          const r = await this.resolver(organizationId)
          if (r === 'CERRADA') resultado.cerradas += 1
          if (r === 'LIBERADA') resultado.liberadas += 1
        } catch (error) {
          // Una que falla no detiene a las demás; la siguiente corrida la vuelve a mirar.
          resultado.fallidas += 1
          logger.warn('Altas a medio pago: no se pudo resolver un alta', {
            organizationId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }

      const activas = await retry(
        () =>
          prisma.onboardingProgress.findMany({
            where: {
              planActivationStatus: PLAN_ACTIVATION_STATUS.ACTIVE,
              OR: [{ completedAt: null }, { organization: { onboardingCompletedAt: null } }],
              updatedAt: { lt: new Date(ahora - QUIETA_ACTIVA_MS) },
            },
            select: { id: true, organizationId: true },
            orderBy: { id: 'asc' },
            take: LOTE,
            ...(this.cursorDeActivas ? { cursor: { id: this.cursorDeActivas }, skip: 1 } : {}),
          }),
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'altas-a-medio-pago.activas' },
      )
      this.cursorDeActivas = activas.length > 0 ? activas[activas.length - 1].id : null

      for (const { organizationId } of activas) {
        resultado.revisadas += 1
        try {
          const r = await this.terminar(organizationId)
          if (r.estado === 'TERMINADA') resultado.terminadas += 1
        } catch (error) {
          resultado.fallidas += 1
          logger.warn('Altas a medio pago: no se pudo terminar un alta con el plan confirmado', {
            organizationId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      // Planes libres D2 (Codex código r1 #1): el alta que pagó su plan con una compra de «Tu plan» y cerró la página. Lo normal es que la
      // cierre el navegador («Entrar a Avoqado», con su idioma y su bienvenida); a los 2 min sin cerrar, aquí, con la bienvenida (r3 #5).
      // No al entregar la compra: le ganaría casi siempre al navegador. Desde el negocio en el alta (pocos), con su compra entregada.
      const desde = new Date(ahora - QUIETA_ACTIVA_MS)
      const conCompra = await retry(
        () =>
          prisma.venue.findMany({
            where: {
              // r3 #1: también ACTIVE, pero sólo el cierre a medias del navegador (tomó su candado, activó la sucursal y se cayó antes de
              // la organización); una sucursal activa sin ese candado (un alta vieja) no se toca.
              OR: [
                { status: 'ONBOARDING' },
                { status: 'ACTIVE', organization: { onboardingProgress: { is: { completedAt: { not: null } } } } },
              ],
              // Codex D2 código r2 #2: sólo altas sin terminar (una sucursal nueva de un alta ya terminada no se puede cerrar aquí).
              organization: { onboardingCompletedAt: null, onboardingProgress: { is: { wizardVersion: 2 } } },
              hybridPurchases: { some: { status: 'COMPLETED', updatedAt: { lt: desde } } },
            },
            select: {
              id: true,
              organizationId: true,
              status: true,
              hybridPurchases: {
                where: { status: 'COMPLETED' },
                select: { id: true },
                orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
                take: 1,
              },
            },
            orderBy: { id: 'asc' },
            take: LOTE,
            ...(this.cursorDeCompras ? { cursor: { id: this.cursorDeCompras }, skip: 1 } : {}),
          }),
        { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'altas-a-medio-pago.compras' },
      )
      this.cursorDeCompras = conCompra.length > 0 ? conCompra[conCompra.length - 1].id : null

      for (const { organizationId, status, hybridPurchases } of conCompra) {
        const compra = hybridPurchases?.[0]
        if (!compra) continue
        resultado.revisadas += 1
        try {
          const r = await this.terminarConCompra(organizationId, compra.id, { bienvenida: status === 'ONBOARDING' })
          if (r.estado === 'TERMINADA') resultado.terminadas += 1
        } catch (error) {
          resultado.fallidas += 1
          logger.warn('Altas a medio pago: no se pudo terminar un alta con su compra entregada', {
            organizationId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
      if (resultado.cerradas || resultado.liberadas || resultado.terminadas || resultado.fallidas)
        logger.info('Altas a medio pago: corrida', resultado)
      return resultado
    } finally {
      this.corriendo = false
    }
  }
}

export const altasAMedioPagoJob = new AltasAMedioPagoJob()
