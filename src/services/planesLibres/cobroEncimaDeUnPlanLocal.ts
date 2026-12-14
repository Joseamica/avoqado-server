/**
 * D8 (rumbo B del founder, 14-dic: «un solo plan cobrando a la vez»). La regla `tienePlanClasicoConTarjeta` impide dar un plan local
 * encima de un plan clásico con tarjeta; lo que no puede impedir (un Checkout abierto antes de la cortesía y pagado después, un Pro
 * suspendido que vuelve al pagar) termina SIEMPRE en una factura pagada de Stripe. Esta conciliación diaria (Codex b1b r10) le pregunta a
 * Stripe, la autoridad del dinero, por las facturas pagadas de los planes clásicos de los negocios con plan local, y abre UN caso de dinero
 * por cada factura cobrada mientras un plan local la cubría: ya existía cuando se pagó y su cobertura no había terminado. La llave es la
 * factura (cada cobro es su caso; la llave no lo repite) y el responsable y el plazo los pone la base. Decide una persona (devolver, o
 * terminar uno de los dos).
 *
 * No depende de avisos ni de fechas propias: un aviso que llegó antes que la fila, que se perdió o que falló al guardar no cambia nada; la
 * siguiente pasada lo encuentra. Con el interruptor apagado no hay planes locales: una lectura y ninguna llamada a Stripe.
 * ponytail: hasta 20 facturas pagadas por suscripción desde el plan local más viejo de la ventana (una por mes: sobra); con más, paginar.
 */
import logger from '@/config/logger'
import { PAID_PLAN_TIER_CODES } from '@/services/access/repartoDePlanes'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { stripe } from '@/services/stripe.service'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { finDeGraciaDe, GRACIA_DIAS } from './planQueManda'

/** Caso de dinero: Stripe cobró un plan clásico con tarjeta mientras había un plan local vigente (dos planes a la vez). */
export const CATEGORIA_DOS_PLANES = 'CARD_PLAN_OVER_LOCAL_PLAN'
const OBLIGACIONES = ['PRUEBA', 'PREPAGO', 'CORTESIA']
const DIA_MS = 86_400_000
/** Planes locales vivos o que dejaron de cubrir hace hasta 8 días (unas pasadas perdidas no dejan fuera un cobro). */
const VENTANA_DIAS = 8
const LOTE = 100
const LOTES_MAX = 20

const enLaVentana = (ahora: Date) => {
  const desde = new Date(ahora.getTime() - (GRACIA_DIAS + VENTANA_DIAS) * DIA_MS)
  return { tipo: { in: OBLIGACIONES }, OR: [{ endedAt: null, endsAt: { gt: desde } }, { endedAt: { gt: desde } }] }
}

/** Cuándo dejó de cubrir un contrato: al terminarse antes (`endedAt`) o al acabar su gracia, lo primero. */
const coberturaHasta = (c: { tipo: string; endsAt: Date; endedAt: Date | null }): Date => {
  const fin = finDeGraciaDe(c.tipo, c.endsAt)
  return c.endedAt && c.endedAt < fin ? c.endedAt : fin
}

/** Una pasada por TODOS los negocios con plan local en la ventana, de 100 en 100. Nunca lanza por un negocio. */
export async function conciliarCobrosEncimaDeLoLocal(
  ahora: Date = new Date(),
): Promise<{ revisados: number; casos: number; fallidos: number }> {
  const r = { revisados: 0, casos: 0, fallidos: 0 }
  let cursor: string | undefined
  for (let lote = 0; lote < LOTES_MAX; lote++) {
    // Entrada con reintento (`.claude/rules/cron-jobs.md`): lectura pura.
    const grupos = await retry(
      () =>
        prisma.contratoLocal.groupBy({
          by: ['venueId'],
          where: { ...enLaVentana(ahora), ...(cursor ? { venueId: { gt: cursor } } : {}) },
          orderBy: { venueId: 'asc' },
          take: LOTE,
        }),
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'cobros-encima-de-lo-local.groupBy' },
    )
    for (const { venueId } of grupos) {
      r.revisados += 1
      try {
        r.casos += await conciliarNegocio(venueId, ahora)
      } catch (error) {
        // Un negocio que falla (Stripe o la base) no detiene a los demás: mañana se vuelve a revisar.
        r.fallidos += 1
        logger.error('Cobros encima de un plan local: negocio fallido', { venueId, error })
      }
    }
    if (grupos.length < LOTE) break
    cursor = grupos[grupos.length - 1].venueId
    if (lote === LOTES_MAX - 1) logger.warn('Cobros encima de un plan local: se llegó al tope de la pasada; sigue mañana', { cursor })
  }
  if (r.casos || r.fallidos) logger.info('Cobros encima de un plan local', r)
  return r
}

/** Las facturas pagadas de los planes clásicos de UN negocio contra sus planes locales; devuelve cuántos casos nacieron. */
export async function conciliarNegocio(venueId: string, ahora: Date = new Date()): Promise<number> {
  const filas = await prisma.venueFeature.findMany({
    where: { venueId, stripeSubscriptionId: { not: null }, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
    select: { stripeSubscriptionId: true },
    take: 5,
  })
  if (filas.length === 0) return 0
  const contratos = await prisma.contratoLocal.findMany({
    where: { venueId, ...enLaVentana(ahora) },
    select: { tipo: true, createdAt: true, endsAt: true, endedAt: true },
    take: 50,
  })
  if (contratos.length === 0) return 0
  const desde = Math.floor(Math.min(...contratos.map(c => c.createdAt.getTime())) / 1000)
  let nacieron = 0
  for (const { stripeSubscriptionId } of filas) {
    const subscriptionId = stripeSubscriptionId as string
    // Stripe, sin candados de la base: la evidencia es la factura pagada.
    const facturas = await stripe.invoices.list({ subscription: subscriptionId, status: 'paid', created: { gte: desde }, limit: 20 })
    const casos = facturas.data.flatMap(f => {
      const pagadaSeg = f.status_transitions?.paid_at
      if (!f.id || !(f.amount_paid > 0) || !pagadaSeg) return []
      const pagadaEn = new Date(pagadaSeg * 1000)
      // Cubierta: el plan local ya existía cuando se pagó y su cobertura no había terminado (r10 #3: uno posterior no cuenta).
      if (!contratos.some(c => c.createdAt <= pagadaEn && pagadaEn < coberturaHasta(c))) return []
      return [
        {
          category: CATEGORIA_DOS_PLANES,
          key: `factura:${f.id}`,
          venueId,
          amount: (f.amount_paid / 100).toFixed(2),
          expectedState: { regla: 'un solo plan cobrando a la vez', subscriptionId },
          observedState: { subscriptionId, invoiceId: f.id, pagadaEn: pagadaEn.toISOString() },
        },
      ]
    })
    const n = await abrirCasos(prisma, casos)
    if (n > 0)
      logger.warn('🚨 Stripe cobró un plan con tarjeta mientras el negocio tenía un plan local; se abrió el caso de dinero', {
        venueId,
        subscriptionId,
        casos: n,
      })
    nacieron += n
  }
  return nacieron
}
