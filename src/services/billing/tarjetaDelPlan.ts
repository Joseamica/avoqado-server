/**
 * hz:126035cb:D13 — con qué tarjeta se cobra el plan de una sucursal, para que la dueña lo sepa ANTES de borrarla en «Métodos de pago».
 *
 * Sólo informa: no impide borrarla ni pone otra. Es la tarjeta de la jerarquía de Stripe (`tarjetaQueCobraria`), por su id: los últimos 4
 * dígitos se repiten. Una suscripción que ya no se cobrará sola no tiene ninguna.
 */
import type Stripe from 'stripe'
import logger from '@/config/logger'
import { PAID_PLAN_TIER_CODES } from '@/services/access/basePlan.service'
import { estadoDelPlan, type ObligacionDeCobro } from '@/services/planesLibres/planQueManda'
import { stripeAfirmaQueNoExiste, suscripcionConTopeCorto } from '@/services/stripe.service'
import prisma from '@/utils/prismaClient'
import { subscriptionPeriod } from '@/utils/stripeSubscriptionPeriod'
import { tarjetaDe } from './faltaTarjeta'
import { noHabraCobro } from './siguienteCobro'
import { clienteDeStripeVivo, LECTURA_ACOTADA } from './tarjetaQueCobraria'

/** El próximo cobro del plan con esa tarjeta: el mismo día que dice «Tu plan», o `null` si no hay una fecha segura (cobrándose o atrasado). */
export interface CobroDelPlan {
  fecha: string | null
}
type Cobro = [tarjetaId: string, cobro: CobroDelPlan]

/** Los estados en que Stripe cobra solo: al fin del periodo, o los reintentos de un pago atrasado. En `unpaid` ya no lo intenta. */
const COBRA_SOLA: Stripe.Subscription.Status[] = ['active', 'trialing', 'past_due']

const cobro = (tarjetaId: string, dia: Date | null, alDia: boolean): Cobro => [
  tarjetaId,
  { fecha: alDia ? (dia?.toISOString() ?? null) : null },
]

/** Con `ob` (un plan nuevo) el día es el de su obligación, el de «Tu plan»; en el plan de hoy, el fin del periodo en Stripe. */
async function deLaSuscripcion(id: string, ob?: ObligacionDeCobro): Promise<Cobro | null> {
  const sub = await suscripcionConTopeCorto(id).catch(error => {
    if (stripeAfirmaQueNoExiste(error)) return null
    throw error
  })
  if (!sub || !COBRA_SOLA.includes(sub.status) || sub.collection_method === 'send_invoice') return null
  const { end } = subscriptionPeriod(sub)
  if (noHabraCobro(sub, end?.getTime() ?? Date.now())) return null
  const tarjeta = await tarjetaDe(sub, clienteDeStripeVivo)
  if (!tarjeta) return null
  return ob ? cobro(tarjeta.id, ob.seCobraEl, ob.estado === 'AL_DIA') : cobro(tarjeta.id, end, sub.status !== 'past_due')
}

/** La tarjeta guardada para cuando termine su prueba o su cortesía. En FALLO o REVISAR ya nadie la cobra sola: se paga con «Pagar ahora». */
async function delApunte(venueId: string, ob: ObligacionDeCobro): Promise<Cobro | null> {
  if (ob.estado !== 'AL_DIA' && ob.estado !== 'COBRANDO') return null
  const apunte = await prisma.cobroAlVencer.findFirst({ where: { id: ob.id, venueId }, select: { stripePaymentMethodId: true } })
  return apunte && cobro(apunte.stripePaymentMethodId, ob.seCobraEl, ob.estado === 'AL_DIA')
}

async function leer(venueId: string, conContratosNuevos: boolean): Promise<Map<string, CobroDelPlan>> {
  const [clasicas, estado] = await Promise.all([
    prisma.venueFeature.findMany({
      where: { venueId, stripeSubscriptionId: { not: null }, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
      select: { stripeSubscriptionId: true },
      take: PAID_PLAN_TIER_CODES.length,
    }),
    // Estricto: una lectura incompleta lanza y es «no se sabe», nunca «no tiene».
    conContratosNuevos ? estadoDelPlan(venueId, new Date()) : null,
  ])
  const ob = estado?.obligacion
  const cobros = await Promise.all([
    ...clasicas.map(c => deLaSuscripcion(c.stripeSubscriptionId!)),
    ob?.tipo === 'SUSCRIPCION' && ob.stripeSubscriptionId ? deLaSuscripcion(ob.stripeSubscriptionId, ob) : null,
    ob?.tipo === 'APUNTE' ? delApunte(venueId, ob) : null,
  ])
  // Con dos cobros a la misma tarjeta queda el último: el más próximo, o el que no tiene fecha segura.
  return new Map(cobros.filter(c => c !== null).sort(([, a], [, b]) => (b.fecha ?? '').localeCompare(a.fecha ?? '')))
}

/**
 * Las tarjetas con las que se cobra el plan, por id. `undefined` = no se sabe: falló Stripe o la base, o tardaron más que el tope de UNA
 * lectura (son hasta tres seguidas). Nunca lanza: la lista de tarjetas no espera más ni se cae por esto.
 */
export async function tarjetasDelPlan(venueId: string, conContratosNuevos: boolean): Promise<Map<string, CobroDelPlan> | undefined> {
  let reloj: NodeJS.Timeout | undefined
  const tope = new Promise<undefined>(resolver => {
    reloj = setTimeout(() => resolver(undefined), LECTURA_ACOTADA.timeout)
  })
  try {
    return await Promise.race([leer(venueId, conContratosNuevos), tope])
  } catch (error) {
    logger.warn('Métodos de pago: no se pudo leer con qué tarjeta se cobra el plan; la lista sale sin decirlo', {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return undefined
  } finally {
    clearTimeout(reloj)
  }
}
