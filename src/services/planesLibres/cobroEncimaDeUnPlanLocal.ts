/**
 * D8 (rumbo B del founder, 14-dic: «un solo plan cobrando a la vez»). La regla `tienePlanClasicoConTarjeta` impide dar un plan local
 * encima de un plan clásico con tarjeta; lo que no puede impedir (un Checkout abierto antes de la cortesía y pagado después, un Pro
 * suspendido que vuelve al pagar, el plan que empieza a cobrar mientras se convierte una demo) termina SIEMPRE en una factura pagada.
 * Por eso el control está en el aviso de esa factura (Codex b1b r9 #1/#2): si al pagarse había un plan local cubriendo, se abre UN caso
 * de dinero por factura en la bandeja del SUPERADMIN (responsable y plazo los pone la base). La evidencia es la factura de Stripe, no
 * fechas propias, y la llave es su id: cada cobro es su caso. Decide una persona (devolver, o terminar uno de los dos).
 *
 * De mejor esfuerzo: nunca cambia lo que contesta el aviso. Con el interruptor apagado no hay planes locales: una lectura y nada más.
 */
import type Stripe from 'stripe'
import logger from '@/config/logger'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import prisma from '@/utils/prismaClient'
import { finDeGraciaDe, GRACIA_DIAS } from './planQueManda'

/** Caso de dinero: Stripe cobró un plan clásico con tarjeta mientras había un plan local vigente (dos planes a la vez). */
export const CATEGORIA_DOS_PLANES = 'CARD_PLAN_OVER_LOCAL_PLAN'
const OBLIGACIONES = ['PRUEBA', 'PREPAGO', 'CORTESIA']

/**
 * ¿Había una obligación local cubriendo en `cuando`, aunque después la hayan terminado o acortado? La misma regla que
 * `hayObligacionLocal` (también una futura ya guardada), pero en ese momento y no en el de ahora.
 */
async function habiaObligacionLocal(venueId: string, cuando: Date): Promise<boolean> {
  const filas = await prisma.contratoLocal.findMany({
    where: {
      venueId,
      tipo: { in: OBLIGACIONES },
      endsAt: { gt: new Date(cuando.getTime() - GRACIA_DIAS * 86_400_000) },
      OR: [{ endedAt: null }, { endedAt: { gt: cuando } }],
    },
    select: { tipo: true, endsAt: true },
    take: 20,
  })
  return filas.some(f => cuando < finDeGraciaDe(f.tipo, f.endsAt))
}

export async function casoSiSeCobraEncimaDeUnPlanLocal(
  venueId: string,
  subscriptionId: string,
  invoice: Pick<Stripe.Invoice, 'id' | 'amount_paid' | 'status_transitions'>,
): Promise<number> {
  try {
    if (!invoice.id || !(invoice.amount_paid > 0)) return 0
    // El momento del cobro, no el del aviso (un aviso reintentado puede llegar días después).
    const pagadaEn = invoice.status_transitions?.paid_at ? new Date(invoice.status_transitions.paid_at * 1000) : new Date()
    if (!(await habiaObligacionLocal(venueId, pagadaEn))) return 0
    const nacieron = await abrirCasos(prisma, [
      {
        category: CATEGORIA_DOS_PLANES,
        key: `factura:${invoice.id}`,
        venueId,
        amount: (invoice.amount_paid / 100).toFixed(2),
        expectedState: { regla: 'un solo plan cobrando a la vez', subscriptionId },
        observedState: { subscriptionId, invoiceId: invoice.id, pagadaEn: pagadaEn.toISOString() },
      },
    ])
    if (nacieron > 0)
      logger.warn('🚨 Stripe cobró un plan con tarjeta mientras el negocio tenía un plan local; se abrió el caso de dinero', {
        venueId,
        subscriptionId,
        invoiceId: invoice.id,
      })
    return nacieron
  } catch (error) {
    logger.error('🚨 No se pudo revisar si este cobro cayó encima de un plan local (el aviso sigue)', {
      venueId,
      subscriptionId,
      invoiceId: invoice.id,
      error: error instanceof Error ? error.message : String(error),
    })
    return 0
  }
}
