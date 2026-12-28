import { Prisma, VenueStatus } from '@prisma/client'
import type Stripe from 'stripe'
import logger from '@/config/logger'
import { NON_OPERATIONAL_VENUE_STATUSES, OPERATIONAL_VENUE_STATUSES } from '@/lib/venueStatus.constants'
import { inventarioDeObligaciones } from '@/services/access/inventarioDeObligaciones'
import { logAction } from '@/services/dashboard/activity-log.service'
import { abrirCasos, type CasoNuevo } from '@/services/moneyCases/abrirCasos'
import { stripe, STRIPE_DENTRO_DEL_CANDADO } from '@/services/stripe.service'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { subscriptionPeriod } from '@/utils/stripeSubscriptionPeriod'

/**
 * hz:627e2d60:D8 — suspender una sucursal detiene la renovación de lo que paga (founder, 22-dic-2026: workspace,
 * docs/decisiones-de-producto/precedentes.md, «Suspender una sucursal»). Conserva lo pagado; si se reactiva antes de esa fecha, la
 * renovación vuelve; si la fecha pasó suspendida, ese periodo nadie lo pagó y se contrata otra vez.
 *
 * Se PAUSA el cobro en Stripe (`pause_collection: void`: la factura nace y se anula sola), no se cancela: la cancelación es la decisión
 * del dueño y vive en otro campo, y un contrato de campaña no tiene «deshacer cancelación». Medido en Stripe de prueba con suscripción
 * simple y con calendario.
 */
const MARCA = 'pausaPorSuspension'

/** Caso de dinero: Stripe cobró una renovación con la sucursal suspendida. Llave: la factura. */
export const CATEGORIA_COBRADA_SUSPENDIDA = 'SUBSCRIPTION_RENEWED_WHILE_SUSPENDED'
/** Caso de dinero: suspendida y con `ESPERA_ANTES_DEL_CASO_MS` SEGUIDAS sin poder revisar o pausar su cobro. Llave: sucursal + suspensión. */
export const CATEGORIA_SIN_PODER_PAUSAR = 'SUBSCRIPTION_NOT_PAUSED_WHILE_SUSPENDED'
const ESPERA_ANTES_DEL_CASO_MS = 110 * 60 * 1000 // la tercera falla seguida del barrido de cada hora
/** Desde cuándo falla cada sucursal sin un acierto en medio: una falla suelta de Stripe no es un caso (el cobro ya puede estar en pausa). */
// ponytail: en memoria (una sola instancia); un reinicio vuelve a contar y el caso nace a lo más 2 h después.
const fallandoDesde = new Map<string, number>()

type Marca = { venueId: string; desde: Date; anterior: { behavior: string; resumes_at: number } | null }

/** `sucursal|desde cuándo|pausa que había (con fecha de regreso)`: todo en UNA llave, para escribirla y borrarla junto con la pausa. */
const escribirMarca = (venueId: string, previa: Stripe.Subscription.PauseCollection | null) =>
  [venueId, new Date().toISOString(), previa?.resumes_at ? `${previa.behavior}:${previa.resumes_at}` : ''].join('|')

function leerMarca(sub: Stripe.Subscription): Marca | null {
  const [venueId, desde, previa] = (sub.metadata?.[MARCA] ?? '').split('|')
  if (!venueId || !desde || Number.isNaN(Date.parse(desde))) return null
  const [behavior, resumes] = (previa ?? '').split(':')
  return { venueId, desde: new Date(desde), anterior: resumes ? { behavior, resumes_at: Number(resumes) } : null }
}

/**
 * Deja el cobro de la sucursal como manda su estado de HOY. Repetible: la llaman cada cambio de estado y el barrido de cada hora. El
 * candado y la lectura del estado DENTRO de él hacen que, con suspender y reactivar casi juntos, la última corrida vea el estado final.
 */
export async function conciliarCobroDeLaSucursal(venueId: string): Promise<void> {
  // ponytail: una conexión ocupada mientras contesta Stripe, como la entrega híbrida; un candado con vencimiento si esto crece.
  await prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`cobro-suspendida:${venueId}`}, 0))::text`
      const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { status: true, statusChangedAt: true } })
      if (!venue) return
      const { vivas } = await inventarioDeObligaciones(venueId, { limite: Date.now() + 45_000 })
      const errores: unknown[] = []
      for (const { subscriptionId } of vivas) {
        try {
          await conciliarSuscripcion(venueId, venue, subscriptionId)
        } catch (error) {
          errores.push(error)
        }
      }
      if (errores.length) throw errores[0]
    },
    { maxWait: 15_000, timeout: 120_000 },
  )
}

async function conciliarSuscripcion(
  venueId: string,
  venue: { status: VenueStatus; statusChangedAt: Date | null },
  subscriptionId: string,
): Promise<void> {
  const sub = await stripe.subscriptions.retrieve(subscriptionId, { expand: ['latest_invoice'] }, STRIPE_DENTRO_DEL_CANDADO)
  // Sin su primer pago no hay renovación que detener; y el perfil de Stripe de un vínculo viejo podría traer algo de otra sucursal.
  if (['canceled', 'incomplete', 'incomplete_expired'].includes(sub.status)) return
  if (sub.metadata?.venueId && sub.metadata.venueId !== venueId) return

  const opera = OPERATIONAL_VENUE_STATUSES.includes(venue.status)
  const marca = leerMarca(sub)
  if (opera && !marca) return

  const { start: inicio } = subscriptionPeriod(sub)
  const factura = sub.latest_invoice as Stripe.Invoice | null
  const pagado = factura?.status === 'paid'

  if (
    !opera &&
    pagado &&
    factura.amount_paid > 0 &&
    factura.billing_reason === 'subscription_cycle' &&
    inicio &&
    venue.statusChangedAt &&
    inicio > venue.statusChangedAt
  )
    await abrirCasos(prisma, [casoCobradaSuspendida(venueId, venue.statusChangedAt, sub.id, factura)])

  if (!marca) {
    // Suspendió minutos después de su renovación: la factura de ese periodo sigue en borrador (~1 h) y pausar ahora la ANULA, o sea, le
    // regala el periodo (medido en Stripe de prueba, 22-dic). Se espera a que se cobre; la pausa el siguiente barrido.
    if (factura?.status === 'draft' && inicio && venue.statusChangedAt && inicio <= venue.statusChangedAt) return
    await stripe.subscriptions.update(
      sub.id,
      { pause_collection: { behavior: 'void' }, metadata: { [MARCA]: escribirMarca(venueId, sub.pause_collection) } },
      STRIPE_DENTRO_DEL_CANDADO,
    )
    return anotarCambioDelCobro(venueId, 'PLAN_RENEWAL_PAUSED', sub.id)
  }

  // El periodo empezó con la sucursal suspendida y nadie lo pagó. Si ya opera, sólo cuando se reactivó DESPUÉS de esa fecha: a quien la
  // reactivó a tiempo y le falló Stripe no se le termina el plan (a lo más, ese periodo no se cobra). Codex diseño r2 #2.
  const reactivadaATiempo = opera && !!inicio && !!venue.statusChangedAt && venue.statusChangedAt <= inicio
  if (inicio && inicio > marca.desde && !pagado && !reactivadaATiempo) {
    // Stripe anula sola la factura de ese periodo (~1 h), pero sólo con la suscripción viva: cancelar antes la deja en borrador para siempre
    // y ya no se le puede dar una cortesía. Reactivada en esa hora no se espera, y se queda: vería un plan vivo que se apaga una hora después.
    if (!opera && factura?.status === 'draft') return
    await stripe.subscriptions.cancel(sub.id, { invoice_now: false, prorate: false }, STRIPE_DENTRO_DEL_CANDADO)
    return anotarCambioDelCobro(venueId, 'PLAN_ENDED_WHILE_SUSPENDED', sub.id)
  }

  if (!opera) return
  const { anterior } = marca
  await stripe.subscriptions.update(
    sub.id,
    {
      pause_collection:
        anterior && anterior.resumes_at * 1000 > Date.now()
          ? (anterior as Stripe.SubscriptionUpdateParams.PauseCollection)
          : ('' as Stripe.Emptyable<Stripe.SubscriptionUpdateParams.PauseCollection>),
      metadata: { [MARCA]: '' },
    },
    STRIPE_DENTRO_DEL_CANDADO,
  )
  anotarCambioDelCobro(venueId, 'PLAN_RENEWAL_RESUMED', sub.id)
}

const anotarCambioDelCobro = (venueId: string, action: string, subscriptionId: string) =>
  void logAction({ venueId, staffId: null, action, entity: 'Venue', entityId: venueId, data: { subscriptionId } })

const casoCobradaSuspendida = (venueId: string, suspendidaDesde: Date, subscriptionId: string, factura: Stripe.Invoice): CasoNuevo => ({
  category: CATEGORIA_COBRADA_SUSPENDIDA,
  key: factura.id!,
  venueId,
  amount: new Prisma.Decimal(factura.amount_paid).div(100), // centavos de Stripe → pesos
  expectedState: { subscriptionId, suspendidaDesde: suspendidaDesde.toISOString(), esperado: 'sin renovación mientras está suspendida' },
  observedState: { facturaId: factura.id!, moneda: factura.currency, nota: 'es la última factura; revisa en Stripe si hubo otras antes' },
})

/** La de los cambios de estado y del barrido: nunca lanza ni frena a quien suspende. Lo que falle lo repite el barrido. */
export async function conciliarSinFrenar(venueId: string): Promise<void> {
  try {
    await conciliarCobroDeLaSucursal(venueId)
    fallandoDesde.delete(venueId)
  } catch (error) {
    const primeraFalla = fallandoDesde.get(venueId) ?? Date.now()
    fallandoDesde.set(venueId, primeraFalla)
    logger.error('🚨 No se pudo dejar el cobro del plan como manda el estado de la sucursal; se repite cada hora', { venueId, error })
    try {
      const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { status: true, statusChangedAt: true } })
      const desde = venue?.statusChangedAt
      if (!venue || !desde || !NON_OPERATIONAL_VENUE_STATUSES.includes(venue.status)) return void fallandoDesde.delete(venueId)
      if (Date.now() - primeraFalla < ESPERA_ANTES_DEL_CASO_MS) return
      await abrirCasos(prisma, [
        {
          category: CATEGORIA_SIN_PODER_PAUSAR,
          key: `${venueId}:${desde.toISOString()}`,
          venueId,
          amount: null,
          expectedState: { suspendidaDesde: desde.toISOString(), esperado: 'cobro del plan en pausa' },
          observedState: { error: error instanceof Error ? error.message : String(error) },
        },
      ])
    } catch (otro) {
      logger.error('🚨 Tampoco se pudo abrir su caso de dinero', { venueId, error: otro })
    }
  }
}

const PAGINA = 200

/** Las sucursales con algo que Stripe les pueda cobrar: a las demás, suspenderlas no les cambia ningún cobro. */
export const CON_ALGO_EN_STRIPE: Prisma.VenueWhereInput = {
  OR: [
    { stripeCustomerId: { not: null } },
    { features: { some: { stripeSubscriptionId: { not: null } } } },
    { hybridPurchases: { some: { stripeSubscriptionId: { not: null } } } },
  ],
}

/**
 * Cada hora: las no operativas con algo en Stripe y toda la que traiga la marca (aunque ya opere: una reanudación que falló).
 * ponytail: una por una; en paralelo si las suspendidas pasan de unos cientos.
 */
export async function barrerCobrosDeSuspendidas(): Promise<{ revisadas: number }> {
  const revisadas = new Set<string>()
  const revisar = async (venueId: string) => {
    if (revisadas.has(venueId)) return
    revisadas.add(venueId)
    await conciliarSinFrenar(venueId)
  }

  let cursor: string | undefined
  do {
    const pagina = await retry(
      () =>
        prisma.venue.findMany({
          where: {
            status: { in: NON_OPERATIONAL_VENUE_STATUSES },
            ...CON_ALGO_EN_STRIPE,
            ...(cursor ? { id: { gt: cursor } } : {}),
          },
          select: { id: true },
          orderBy: { id: 'asc' },
          take: PAGINA,
        }),
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'cobro-de-suspendidas.findMany' },
    )
    for (const { id } of pagina) await revisar(id)
    cursor = pagina.length === PAGINA ? pagina[pagina.length - 1].id : undefined
  } while (cursor)

  try {
    for await (const sub of stripe.subscriptions.search({ query: `-metadata['${MARCA}']:null AND -status:'canceled'`, limit: 100 })) {
      const marca = leerMarca(sub)
      if (marca) await revisar(marca.venueId)
    }
  } catch (error) {
    logger.error('🚨 No se pudieron buscar en Stripe las suscripciones en pausa por suspensión; se repite en una hora', { error })
  }
  return { revisadas: revisadas.size }
}
