/**
 * D8 (parada 3, «A» del founder, 14-dic): un plan local (dar una cortesía, extender o alargar una prueba o una cortesía, empezar una
 * prueba) no nace mientras Stripe todavía pueda cobrarle un PLAN a ese negocio. Es la regla común de compra
 * (`autorizarObligacionNueva`), con lo que le toca a quien da cobertura local en vez de vender:
 *   - lo que puede estar cobrando sin verse aún en Stripe (una compra híbrida pendiente, el alta cobrando) → 409;
 *   - las compras de PLAN abiertas del negocio se expiran (una ya pagada → 409; las de una función suelta se dejan). Va ANTES del
 *     inventario (Codex b1b r13 #1): completar y expirar se excluyen, así que lo que se pague después ya aparece en el inventario. Quien
 *     llama revisa antes lo suyo que puede fallar, para que un rechazo suyo no le cierre a la dueña su liga (r12 #7);
 *   - lo vivo en Stripe (también un plan suspendido por un cobro fallido, que vuelve si la dueña paga, el Pro de una campaña
 *     híbrida y el plan Básico): con un plan → 409 `PLAN_CLASICO_CON_TARJETA`; con algo que no se reconoce o un cambio programado → 409;
 *   - antes de cerrar ligas, una factura de una suscripción que sigue sin pagar (abierta, incobrable o en borrador; también la de un plan
 *     ya cancelado, que la dueña puede pagar desde la liga de Stripe, r13 #2) → 409 `FACTURA_SIN_PAGAR`. También la de una función
 *     suelta, a propósito: no se distingue sin leer cada renglón, y primero se resuelve la deuda;
 *   - no poder ver (Stripe caído, lento o una lectura incompleta) → 503: «no pude ver» nunca es «no hay nada».
 * Así no queda nada que conciliar después: la conciliación diaria contra las facturas se borró (Codex b1b r11, Astra).
 *
 * 🔴 Se llama DENTRO de la transacción que ya tiene `stripe-obligaciones:<negocio>` y ANTES de cualquier candado de fila (las
 * invitaciones, el tope, la organización): nunca se habla con Stripe con una fila tomada. Quien la llama revisa ANTES lo suyo que
 * pueda fallar (plan, fechas, revisión), por la misma razón. Esa transacción dura {@link TIMEOUT_CON_STRIPE_MS}.
 */
import type { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import AppError, { ConflictError } from '@/errors/AppError'
import {
  barreraDeCobrosEnCurso,
  esDePlan,
  expirarConfirmacionesAbiertas,
  PRESUPUESTO_LECTURAS_MS,
} from '@/services/access/autorizarObligacionNueva'
import { inventarioDeObligaciones } from '@/services/access/inventarioDeObligaciones'
import { stripe, STRIPE_DENTRO_DEL_CANDADO } from '@/services/stripe.service'
import { BASIC_PLAN_DEFINITION_WHERE } from '@/services/launchCampaigns/basicPlanAccess'
import { MENSAJE_PLAN_CLASICO_CON_TARJETA, PLAN_CLASICO_CON_TARJETA, TIMEOUT_CON_ESPERA_DEL_CANDADO_MS } from './planQueManda'

/** El candado (15 s) + las lecturas de Stripe (45 s) + los candados de fila y la escritura. */
export const TIMEOUT_CON_STRIPE_MS = TIMEOUT_CON_ESPERA_DEL_CANDADO_MS + PRESUPUESTO_LECTURAS_MS + 15_000

export const COBRO_EN_STRIPE_SIN_REVISAR = 'COBRO_EN_STRIPE_SIN_REVISAR'
export const MENSAJE_COBRO_EN_STRIPE_SIN_REVISAR =
  'Este negocio tiene un cobro en Stripe que hay que revisar antes de darle un plan sin tarjeta. Escríbele a soporte.'

export const FACTURA_SIN_PAGAR = 'FACTURA_SIN_PAGAR'
export const MENSAJE_FACTURA_SIN_PAGAR =
  'Este negocio tiene una factura sin pagar en Stripe. Resuélvela (cóbrala o anúlala) antes de darle un plan sin tarjeta.'

/** La suscripción de una factura, en la forma que la traiga la versión de la API (`subscription` o `parent.subscription_details`). */
const subscriptionDe = (f: { subscription?: unknown; parent?: { subscription_details?: { subscription?: unknown } | null } | null }) =>
  f.subscription ?? f.parent?.subscription_details?.subscription ?? null

const sinVerificar = () =>
  new AppError('No pudimos revisar los cobros de este negocio a tiempo. Inténtalo en unos minutos.', 503, true, 'OBLIGATIONS_UNVERIFIED')

export async function exigirQueStripeNoCobreUnPlan(
  tx: Prisma.TransactionClient,
  venueId: string,
  /**
   * `desdeElAlta`: el cierre del alta revisa él mismo la compra híbrida pendiente y el cobro del alta en curso, con sus avisos de siempre
   * (`assertHybridOnboardingPurchase`, `terminarAltaCobrada`); aquí no se adelanta a ellos.
   */
  o: { desdeElAlta?: boolean } = {},
): Promise<void> {
  const limite = Date.now() + PRESUPUESTO_LECTURAS_MS
  const aTiempo = () => {
    if (Date.now() > limite) throw sinVerificar()
  }
  try {
    const enCurso = o.desdeElAlta ? null : await barreraDeCobrosEnCurso(tx, venueId, false)
    if (enCurso) throw enCurso
    const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { stripeCustomerId: true } })
    // Las facturas sin pagar son una lectura: van ANTES de cerrar ligas (Codex b1b r14 #4: un rechazo no le cierra a la dueña la suya).
    if (venue?.stripeCustomerId)
      for (const status of ['open', 'uncollectible', 'draft'] as const) {
        aTiempo()
        const facturas = await stripe.invoices.list({ customer: venue.stripeCustomerId, status, limit: 100 }, STRIPE_DENTRO_DEL_CANDADO)
        if (facturas.has_more) throw sinVerificar()
        if (facturas.data.some(f => subscriptionDe(f))) throw new ConflictError(MENSAJE_FACTURA_SIN_PAGAR, FACTURA_SIN_PAGAR)
      }
    if (venue?.stripeCustomerId) {
      const yaPagada = await expirarConfirmacionesAbiertas(venue.stripeCustomerId, aTiempo, esDePlan)
      if (yaPagada) throw yaPagada
    }
    const { vivas, conCambiosProgramados } = await inventarioDeObligaciones(venueId, { limite })
    const conTarjeta = () => new ConflictError(MENSAJE_PLAN_CLASICO_CON_TARJETA, PLAN_CLASICO_CON_TARJETA)
    if (vivas.some(v => v.proyecciones.some(p => p.tipo === 'PLAN'))) throw conTarjeta()
    if (conCambiosProgramados.length || vivas.some(v => v.proyecciones.some(p => p.tipo === 'DESCONOCIDO')))
      throw new ConflictError(MENSAJE_COBRO_EN_STRIPE_SIN_REVISAR, COBRO_EN_STRIPE_SIN_REVISAR)
    // Codex b1b r12 #1: el plan Básico se cobra como un paquete de la campaña híbrida (el inventario no lo distingue de unas
    // funciones sueltas): es plan si su contrato vivo es de la publicación del Básico.
    const conPaquete = vivas.filter(v => v.proyecciones.some(p => p.tipo === 'PAQUETE')).map(v => v.subscriptionId)
    if (
      conPaquete.length &&
      (await tx.hybridContract.findFirst({
        where: {
          venueId,
          endedAt: null,
          purchase: { stripeSubscriptionId: { in: conPaquete } },
          publication: { definition: BASIC_PLAN_DEFINITION_WHERE },
        },
        select: { id: true },
      }))
    )
      throw conTarjeta()
  } catch (e) {
    if (e instanceof AppError) throw e
    // Astra: un error de Stripe sin traducir (p. ej. al listar las compras abiertas) es «no pude ver», nunca un 500.
    throw Object.assign(sinVerificar(), { cause: e })
  }
}

/**
 * D8 (Codex b1b r14 #1): la conversión de demo revisa Stripe DENTRO de su limpieza; entre que la limpieza confirma y la conversión toma
 * su candado, otra pestaña pudo ABRIR una compra de plan. Con el candado de obligaciones ya tomado y antes de las filas, se cierran las
 * ligas de plan abiertas: una ya pagada → 409 (no se escribe la prueba). Si Stripe no contesta en este instante, se sigue y se grita:
 * la revisión completa acaba de pasar (dentro de la limpieza) y tendrían que juntarse las dos cosas (extremadamente raro).
 */
export async function cerrarLigasDePlanAbiertas(tx: Prisma.TransactionClient, venueId: string): Promise<void> {
  const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { stripeCustomerId: true } })
  if (!venue?.stripeCustomerId) return
  const limite = Date.now() + PRESUPUESTO_LECTURAS_MS
  let yaPagada: AppError | null
  try {
    yaPagada = await expirarConfirmacionesAbiertas(
      venue.stripeCustomerId,
      () => {
        if (Date.now() > limite) throw sinVerificar()
      },
      esDePlan,
    )
  } catch (error) {
    logger.error('🚨 Conversión con prueba: no se pudieron cerrar las ligas de plan abiertas; se convierte igual', { venueId, error })
    return
  }
  if (yaPagada) throw yaPagada
}
