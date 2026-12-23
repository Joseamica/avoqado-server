/**
 * hz:126035cb:D13 — con qué tarjeta se cobra el plan de una sucursal, para que la dueña lo sepa ANTES de borrarla en «Métodos de pago».
 *
 * Sólo informa: no impide borrarla ni pone otra. Es la tarjeta de la jerarquía de Stripe (`tarjetaQueCobraria`), por su id: los últimos 4
 * dígitos se repiten. Una suscripción que ya no se cobrará sola no tiene ninguna.
 */
import type Stripe from 'stripe'
import logger from '@/config/logger'
import { PAID_PLAN_TIER_CODES } from '@/services/access/basePlan.service'
import { tarjetasQueSiguenLigadas } from '@/services/planesLibres/cobroAlVencer/tarjeta.service'
import { estadoDelPlan, type ObligacionDeCobro } from '@/services/planesLibres/planQueManda'
import { stripeAfirmaQueNoExiste, suscripcionConTopeCorto } from '@/services/stripe.service'
import prisma from '@/utils/prismaClient'
import { subscriptionPeriod } from '@/utils/stripeSubscriptionPeriod'
import { noHabraCobro } from './siguienteCobro'
import { clienteDeStripeVivo, LECTURA_ACOTADA, tarjetaQueCobraria, type TarjetaVisible } from './tarjetaQueCobraria'

export interface CobroDelPlan {
  /** El próximo cobro: el mismo día que dice «Tu plan», o `null` si no hay una fecha segura (cobrándose o atrasado). */
  fecha: string | null
  /** Con cuál se cobraría si la elimina; `null` = con ninguna. */
  siSeElimina: TarjetaVisible | null
  /** Es la que guardó para cuando termine su prueba o su cortesía: se cambia en «Tu plan»; marcar otra «Predeterminado» no la mueve. */
  seCambiaEnTuPlan: boolean
}
type Cobro = [tarjetaId: string, cobro: CobroDelPlan]

/** Los estados en que Stripe cobra solo: al fin del periodo, o los reintentos de un pago atrasado. En `unpaid` ya no lo intenta. */
const COBRA_SOLA: Stripe.Subscription.Status[] = ['active', 'trialing', 'past_due']

/** Con `ob` (un plan nuevo) el día es el de su obligación, el de «Tu plan»; en el plan de hoy, el fin del periodo en Stripe. */
async function deLaSuscripcion(id: string, ob?: ObligacionDeCobro): Promise<Cobro | null> {
  // Su tarjeta viene en la misma lectura, y la del cliente en la suya: dos en total, las mismas que hace la lista.
  const sub = await suscripcionConTopeCorto(id, { expand: ['default_payment_method'] }).catch(error => {
    if (stripeAfirmaQueNoExiste(error)) return null
    throw error
  })
  if (!sub || !COBRA_SOLA.includes(sub.status) || sub.collection_method === 'send_invoice') return null
  const { end } = subscriptionPeriod(sub)
  if (noHabraCobro(sub, end?.getTime() ?? Date.now())) return null
  const customer = await clienteDeStripeVivo(sub.customer as string)
  const tarjeta = customer && (await tarjetaQueCobraria({ sub, customer }))
  if (!tarjeta) return null
  const otra = await tarjetaQueCobraria({ sub, customer, sinEsta: tarjeta.id })
  const alDia = ob ? ob.estado === 'AL_DIA' : sub.status !== 'past_due'
  const dia = ob ? ob.seCobraEl : end
  return [
    tarjeta.id,
    {
      fecha: alDia ? (dia?.toISOString() ?? null) : null,
      siSeElimina: otra && { brand: otra.brand, last4: otra.last4 },
      seCambiaEnTuPlan: false,
    },
  ]
}

/**
 * La guardada para cuando termine su prueba o su cortesía, con la regla con que se cobra ese día (`cobrar.service`): la de su misma huella
 * que siga ligada, nunca la predeterminada. Si no queda ninguna, el cobro queda en FALLO y se le avisa (TARJETA_NO_LIGADA). En FALLO o
 * REVISAR ya nadie la cobra sola: se paga con «Pagar ahora».
 */
async function delApunte(venueId: string, ob: ObligacionDeCobro): Promise<Cobro | null> {
  const apunte = await prisma.cobroAlVencer.findFirst({
    where: { id: ob.id, venueId },
    select: { stripePaymentMethodId: true, venue: { select: { stripeCustomerId: true } } },
  })
  if (!apunte?.venue.stripeCustomerId) return null
  const [tarjeta, otra] = await tarjetasQueSiguenLigadas(
    apunte.venue.stripeCustomerId,
    apunte.stripePaymentMethodId,
    LECTURA_ACOTADA,
  ).catch(error => {
    if (stripeAfirmaQueNoExiste(error)) return []
    throw error
  })
  if (!tarjeta) return null
  return [
    tarjeta.id,
    {
      fecha: ob.seCobraEl!.toISOString(),
      siSeElimina: otra?.card ? { brand: otra.card.brand, last4: otra.card.last4 } : null,
      seCambiaEnTuPlan: true,
    },
  ]
}

async function leer(venueId: string, conContratosNuevos: boolean): Promise<Map<string, CobroDelPlan> | undefined> {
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
  const guardada = ob?.tipo === 'APUNTE' && ob.estado !== 'FALLO' && ob.estado !== 'REVISAR' ? ob : null
  // Se está cobrando, le toca en esta pasada o no tiene día (sucursal suspendida): no se sabe si borrarla todavía cambia algo.
  if (guardada && (guardada.estado === 'COBRANDO' || !guardada.seCobraEl || guardada.seCobraEl <= new Date())) return undefined
  const cobros = await Promise.all([
    ...clasicas.map(c => deLaSuscripcion(c.stripeSubscriptionId!)),
    ob?.tipo === 'SUSCRIPCION' && ob.stripeSubscriptionId ? deLaSuscripcion(ob.stripeSubscriptionId, ob) : null,
    guardada && delApunte(venueId, guardada),
  ])
  // Con dos cobros a la misma tarjeta queda el último: el más próximo, o el que no tiene fecha segura.
  return new Map(cobros.filter(c => c !== null).sort(([, a], [, b]) => (b.fecha ?? '').localeCompare(a.fecha ?? '')))
}

/**
 * Las tarjetas con las que se cobra el plan, por id. `undefined` = no se sabe: falló Stripe o la base, o tardaron más que el tope de UNA
 * lectura (son varias seguidas). Nunca lanza: la lista de tarjetas no espera más ni se cae por esto.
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
