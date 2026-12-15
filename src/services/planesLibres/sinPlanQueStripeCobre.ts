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
   * `desdeElAlta`: la compra híbrida pendiente se dice con el aviso de siempre del alta (`HYBRID_ACTIVATION_PENDING`, el de
   * `assertHybridOnboardingPurchase`); igual se revisa aquí, antes de Stripe (Codex b1b r16 #1: una compra que se entrega después de la
   * lectura de Stripe ya no se colaría).
   */
  o: { desdeElAlta?: boolean } = {},
): Promise<void> {
  const limite = Date.now() + PRESUPUESTO_LECTURAS_MS
  const aTiempo = () => {
    if (Date.now() > limite) throw sinVerificar()
  }
  try {
    const { rechazo: enCurso } = await barreraDeCobrosEnCurso(tx, venueId, false)
    if (enCurso)
      throw o.desdeElAlta && enCurso.code === 'HYBRID_PURCHASE_IN_PROGRESS'
        ? new ConflictError('Tienes una compra sin confirmar. Retoma el mismo intento antes de terminar.', 'HYBRID_ACTIVATION_PENDING')
        : enCurso
    const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { stripeCustomerId: true } })
    const cerrarLoDelCliente = async (customer: string) => {
      // Las facturas sin pagar son una lectura: van ANTES de cerrar ligas (Codex b1b r14 #4: un rechazo no le cierra a la dueña la suya).
      for (const status of ['open', 'uncollectible', 'draft'] as const) {
        aTiempo()
        const facturas = await stripe.invoices.list({ customer, status, limit: 100 }, STRIPE_DENTRO_DEL_CANDADO)
        if (facturas.has_more) throw sinVerificar()
        if (facturas.data.some(f => subscriptionDe(f))) throw new ConflictError(MENSAJE_FACTURA_SIN_PAGAR, FACTURA_SIN_PAGAR)
      }
      const yaPagada = await expirarConfirmacionesAbiertas(customer, aTiempo, esDePlan)
      if (yaPagada) throw yaPagada
    }
    if (venue?.stripeCustomerId) await cerrarLoDelCliente(venue.stripeCustomerId)
    let inventario = await inventarioDeObligaciones(venueId, { limite })
    // Codex b1b r33 #2: un perfil anterior de Stripe de este negocio (lo dice el inventario por sus suscripciones ligadas, también la
    // cancelada) se revisa igual: la liga de su factura se puede pagar. El inventario se lee otra vez, ya con sus ligas cerradas.
    const anteriores = inventario.clientes.filter(c => c !== venue?.stripeCustomerId)
    for (const customer of anteriores) await cerrarLoDelCliente(customer)
    if (anteriores.length) inventario = await inventarioDeObligaciones(venueId, { limite })
    const { vivas, conCambiosProgramados } = inventario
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
