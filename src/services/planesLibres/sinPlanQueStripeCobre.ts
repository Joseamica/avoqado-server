/**
 * D8 (parada 3, «A» del founder, 14-dic): un plan local (dar una cortesía, extender o alargar una prueba o una cortesía, empezar una
 * prueba) no nace mientras Stripe todavía pueda cobrarle un PLAN a ese negocio. Es la regla común de compra
 * (`autorizarObligacionNueva`), con lo que le toca a quien da cobertura local en vez de vender:
 *   - lo que puede estar cobrando sin verse aún en Stripe (una compra híbrida pendiente, el alta cobrando) → 409;
 *   - lo vivo en Stripe (también un plan suspendido por un cobro fallido, que vuelve si la dueña paga, el Pro de una campaña
 *     híbrida y el plan Básico): con un plan → 409 `PLAN_CLASICO_CON_TARJETA`; con algo que no se reconoce o un cambio programado → 409;
 *   - una factura con saldo de una suscripción (abierta, incobrable o en borrador; también la de un plan ya cancelado, que la dueña puede
 *     pagar desde la liga de Stripe, r13 #2) → 409 `FACTURA_SIN_PAGAR`. También la de una función suelta, a propósito: no se distingue
 *     sin leer cada renglón, y primero se resuelve la deuda. Se busca en TODOS los perfiles de Stripe del negocio (r33 #2);
 *   - sólo si nada de eso rechazó, las compras de PLAN abiertas se expiran (una ya pagada → 409; las de una función suelta se dejan) y lo
 *     vivo se lee OTRA vez: completar y expirar se excluyen, así que lo que se pagó mientras tanto ya aparece (r13 #1). Quien llama
 *     revisa antes lo suyo que puede fallar, para que ningún rechazo le cierre a la dueña su liga (r12 #7, r14 #4, r34);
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
  COMPRA_CON_TARJETA_ABIERTA,
  esDePlan,
  expirarConfirmacionesAbiertas,
  hayConfirmacionesAbiertas,
  MENSAJE_COMPRA_CON_TARJETA_ABIERTA,
  PRESUPUESTO_LECTURAS_MS,
} from '@/services/access/autorizarObligacionNueva'
import { inventarioDeObligaciones } from '@/services/access/inventarioDeObligaciones'
import { sueltasQueElPlanAbsorbe } from '@/services/access/obligacionesDeCobro'
import { stripe, STRIPE_DENTRO_DEL_CANDADO } from '@/services/stripe.service'
import prisma from '@/utils/prismaClient'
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

const conTarjeta = () => new ConflictError(MENSAJE_PLAN_CLASICO_CON_TARJETA, PLAN_CLASICO_CON_TARJETA)

/**
 * Lo vivo en Stripe: rechaza si algo cobra un plan (también un plan v2 por su id y el Básico, que se cobra como paquete), o algo que no se
 * reconoce o un cambio programado. C1 (r13 #1): con `funcionesDelPlan` (las del plan que se paga por transferencia), también una suelta
 * viva que ese plan trae (`PLAN_ABSORBE_SUELTA`, la regla de B); sin ellas, como hoy. Si no rechaza, los perfiles de Stripe del negocio.
 */
async function revisarLoVivo(
  db: Prisma.TransactionClient,
  venueId: string,
  limite: number,
  funcionesDelPlan?: string[],
): Promise<string[]> {
  const { vivas, conCambiosProgramados, clientes } = await inventarioDeObligaciones(venueId, { limite })
  if (vivas.some(v => v.proyecciones.some(p => p.tipo === 'PLAN'))) throw conTarjeta()
  if (conCambiosProgramados.length || vivas.some(v => v.proyecciones.some(p => p.tipo === 'DESCONOCIDO')))
    throw new ConflictError(MENSAJE_COBRO_EN_STRIPE_SIN_REVISAR, COBRO_EN_STRIPE_SIN_REVISAR)
  // Codex b1b r12 #1: el plan Básico se cobra como un paquete de la campaña híbrida (el inventario no lo distingue de unas
  // funciones sueltas): es plan si su contrato vivo es de la publicación del Básico.
  const conPaquete = vivas.filter(v => v.proyecciones.some(p => p.tipo === 'PAQUETE')).map(v => v.subscriptionId)
  if (
    conPaquete.length &&
    (await db.hybridContract.findFirst({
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
  if (funcionesDelPlan) {
    // Quitarla en «Tu plan» la deja viva hasta el fin de lo pagado: hasta entonces sigue frenando, como un plan programado para terminar.
    const codigos = [...new Set(sueltasQueElPlanAbsorbe(vivas, code => funcionesDelPlan.includes(code)).map(x => x.code))]
    if (codigos.length) {
      const nombres = await db.feature.findMany({
        where: { code: { in: codigos } },
        select: { code: true, name: true },
        take: codigos.length,
      })
      const deCadaUna = codigos.map(code => nombres.find(f => f.code === code)?.name ?? code)
      const lista = deCadaUna.join(', ')
      // C6 dice lo mismo al founder con su propio texto (MENSAJE_CONFIRMAR_CON_SUELTA): los nombres viajan en `details`.
      throw new ConflictError(
        `Ya pagas ${lista} aparte con tarjeta: quítala en «Tu plan» y, cuando termine lo que ya pagaste de ella, paga este plan por transferencia`,
        'PLAN_ABSORBE_SUELTA',
        { nombres: deCadaUna },
      )
    }
  }
  return clientes
}

/**
 * C1 (r8 #10, fallo del plan #2): ¿Stripe cobra un plan a este negocio? La misma lectura de lo vivo que la revisión de abajo, sin
 * candados ni transacción y sin tocar las ligas. `true` sólo con `PLAN_CLASICO_CON_TARJETA`; los demás 409 (`PLAN_ABSORBE_SUELTA`,
 * `COBRO_EN_STRIPE_SIN_REVISAR`) se propagan, y no poder leer es 503. Un contrato híbrido abierto en la base no basta: decide Stripe.
 */
export async function stripeCobraUnPlan(
  venueId: string,
  db: Prisma.TransactionClient = prisma,
  funcionesDelPlan?: string[],
): Promise<boolean> {
  try {
    await revisarLoVivo(db, venueId, Date.now() + PRESUPUESTO_LECTURAS_MS, funcionesDelPlan)
    return false
  } catch (e) {
    if (e instanceof AppError && e.code === PLAN_CLASICO_CON_TARJETA) return true
    if (e instanceof AppError) throw e
    throw Object.assign(sinVerificar(), { cause: e })
  }
}

export async function exigirQueStripeNoCobreUnPlan(
  tx: Prisma.TransactionClient,
  venueId: string,
  /**
   * `desdeElAlta`: la compra híbrida pendiente se dice con el aviso de siempre del alta (`HYBRID_ACTIVATION_PENDING`, el de
   * `assertHybridOnboardingPurchase`); igual se revisa aquí, antes de Stripe (Codex b1b r16 #1: una compra que se entrega después de la
   * lectura de Stripe ya no se colaría).
   */
  o: {
    desdeElAlta?: boolean
    /**
     * C1 (r7 #1): en vez de vencer las ligas de plan abiertas, pregunta si hay alguna: con una, 409 `COMPRA_CON_TARJETA_ABIERTA` y no se
     * escribe nada. Sin ella, como B: las cortesías siguen venciendo ligas.
     */
    sinVencerCompras?: boolean
    /** C1 (r13 #1): las funciones del plan que entra; una suelta viva que las trae frena con `PLAN_ABSORBE_SUELTA`, en las dos lecturas. */
    funcionesDelPlan?: string[]
  } = {},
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
    // Primero TODO lo que sólo se lee, en cada perfil (Codex b1b r33 #2: la liga de una factura de un perfil anterior también se puede
    // pagar): un rechazo no le cierra a la dueña su liga (r14 #4, r34).
    const clientes = await revisarLoVivo(tx, venueId, limite, o.funcionesDelPlan)
    for (const customer of clientes)
      for (const status of ['open', 'uncollectible', 'draft'] as const) {
        aTiempo()
        const facturas = await stripe.invoices.list({ customer, status, limit: 100 }, STRIPE_DENTRO_DEL_CANDADO)
        if (facturas.has_more) throw sinVerificar()
        // Un borrador en $0 (el de una prueba cancelada) no es deuda; sin saber su saldo, sí cuenta.
        if (facturas.data.some(f => subscriptionDe(f) && (f.amount_remaining ?? 1) > 0))
          throw new ConflictError(MENSAJE_FACTURA_SIN_PAGAR, FACTURA_SIN_PAGAR)
      }
    for (const customer of clientes) {
      if (o.sinVencerCompras) {
        // Mientras tanto no puede nacer otra liga: toda compra de plan toma `stripe-obligaciones`, que quien llama ya tiene.
        if (await hayConfirmacionesAbiertas(customer, aTiempo, esDePlan))
          throw new ConflictError(MENSAJE_COMPRA_CON_TARJETA_ABIERTA, COMPRA_CON_TARJETA_ABIERTA)
        continue
      }
      const yaPagada = await expirarConfirmacionesAbiertas(customer, aTiempo, esDePlan)
      if (yaPagada) throw yaPagada
    }
    // Codex b1b r13 #1: con las ligas ya cerradas (o sin ninguna abierta) se lee otra vez: una que se pagó mientras tanto ya aparece.
    if (clientes.length) await revisarLoVivo(tx, venueId, limite, o.funcionesDelPlan)
  } catch (e) {
    if (e instanceof AppError) throw e
    // Astra: un error de Stripe sin traducir (p. ej. al listar las compras abiertas) es «no pude ver», nunca un 500.
    throw Object.assign(sinVerificar(), { cause: e })
  }
}
