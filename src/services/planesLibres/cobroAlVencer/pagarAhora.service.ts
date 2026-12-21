/**
 * Planes libres E8 (R35, R42): «Pagar ahora» en los 3 días después de que el cobro con tarjeta no pasó. La dueña está presente: paga
 * en la página de Stripe, ve el importe y autentica si su banco lo pide (sin tarjeta guardada, sin tope, sin `off_session`).
 *
 * - Renovación de una tarjeta viva que falló (un contrato v2 cuya compra el conciliador deja en `RENEWAL_PENDING`): la liga de esa
 *   factura. Gana sobre un apunte en FALLO.
 * - Apunte en FALLO o REVISAR **de este ciclo** con la factura de su compra todavía abierta: su liga. La del cobro automático, sólo si
 *   cobra lo mismo o menos que lo que la dueña vio al guardar la tarjeta (`importeCents`, R38/R40); la de un «Pagar ahora» anterior ya
 *   la vio ella. Un FALLO o REVISAR de un ciclo anterior no se cobra aquí (409 `SIN_COBRO_PENDIENTE`).
 * - Si no: se cierra la compra anterior del apunte (`cerrarCompraDeApunte`; si Stripe dice pagada, se entrega y no se cobra otra) y se
 *   cotiza y acepta una nueva con la publicación del apunte (R19, R26), su `cobroAlVencerId` y la llave de la pantalla. La pantalla la
 *   paga como E2 (`POST /plan/compra/:id/aceptar`, que ya aceptada la aprovisiona y da la liga); el periodo lo pone Stripe al abrir el
 *   cobro (R42). Al entregarse, el apunte queda HECHO (`entregaDePlan`).
 * - Fuera de sus 3 días, 409 `FUERA_DE_PLAZO` (desde Gratis se compra con «Pagar con tarjeta», E2).
 *
 * Al aceptar, bajo el candado de obligaciones (el mismo que toma el corte del barrido, E7), se vuelven a leer el apunte y el plazo, y la
 * barrera de compras en curso niega la aceptación si queda otra compra viva (409 `HYBRID_PURCHASE_IN_PROGRESS`). Una compra aceptada
 * antes del corte la cierra el barrido (anula su factura) si no se pagó: el día 3 y el corte no ganan los dos.
 * Stripe nunca dentro de una transacción.
 */
import type { HybridPurchase } from '@prisma/client'
import type Stripe from 'stripe'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { ConflictError } from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { lockSeatCap } from '@/services/access/seatCap.service'
import { stripe } from '@/services/stripe.service'
import { acceptHybridQuote, createHybridQuote } from '@/services/launchCampaigns/hybridPurchase.service'
import { cerrarCompraDeApunte } from '@/services/launchCampaigns/hybridProvision.service'
import { reconcileHybridPurchase } from '@/services/launchCampaigns/hybridLifecycle.service'
import { apunteCambio } from '../compraDePlan.service'
import { COBRO_EN_CURSO, esDeEsteCiclo, estadoDelPlan, masGracia, MENSAJE_COBRO_EN_CURSO } from '../planQueManda'

export type PagoAhora = { tipo: 'FACTURA'; url: string } | { tipo: 'COMPRA'; quoteId: string; quoteHash: string }

const ACCION = 'PLAN_PAGAR_AHORA'
const PAGAR_CON_TARJETA = 'Para pagarlo, usa «Pagar con tarjeta» en Tu plan.'
const fueraDePlazo = () => new ConflictError(`Ya pasaron los 3 días para pagar tu plan. ${PAGAR_CON_TARJETA}`, 'FUERA_DE_PLAZO')
const sinCobro = () => new ConflictError(`No hay un cobro pendiente de tu plan. ${PAGAR_CON_TARJETA}`, 'SIN_COBRO_PENDIENTE')
const cubierto = () => new ConflictError('Tu plan sigue cubierto: no hay nada que pagar ahora.', 'SIN_COBRO_PENDIENTE')

/**
 * El plazo de «Pagar ahora», el de la OBLIGACIÓN (ola E r4): con una suscripción v2, su periodo ya terminó y no han pasado sus 3 días,
 * aunque una cortesía siga dando acceso (Astra camino 2); si no, la cobertura terminó y no han pasado sus 3 días. Devuelve ese fin.
 */
async function plazo(
  venueId: string,
  reloj: Date,
  db?: Parameters<typeof estadoDelPlan>[2],
): Promise<{ fin: Date; renovacion: string | null }> {
  const { manda, obligacion } = await estadoDelPlan(venueId, reloj, db)
  const sub = obligacion?.tipo === 'SUSCRIPCION' && obligacion.seCobraEl ? obligacion : null
  const fin = sub?.seCobraEl ?? manda.finDeCobertura
  if (!fin || reloj >= masGracia(fin)) throw fueraDePlazo()
  if (fin > reloj) throw cubierto()
  // Ola r5 (revisión r4, Minor 5): su periodo terminó pero Stripe no ha dicho que el cobro falló: todavía la está cobrando.
  if (sub?.estado === 'COBRANDO') throw new ConflictError(MENSAJE_COBRO_EN_CURSO, COBRO_EN_CURSO)
  // Ola r5 (B): la única renovación que se paga aquí es la de la obligación, dentro de SUS 3 días (los de arriba).
  return { fin, renovacion: sub?.id ?? null }
}

/** La misma llave de la pantalla: la misma compra (sólo una de «Pagar ahora»: de un apunte y con la dueña presente). */
function mismaCompra(p: HybridPurchase): PagoAhora {
  if (!p.cobroAlVencerId || p.cobroSinLaDuena)
    throw new ConflictError('Esta llave ya corresponde a otro intento. Vuelve a tocar «Pagar ahora».', 'HYBRID_KEY_REUSED')
  if (p.status === 'CANCELLED' || p.status === 'EXPIRED')
    throw new ConflictError('Este intento terminó. Vuelve a tocar «Pagar ahora».', 'INTENTO_TERMINADO')
  return { tipo: 'COMPRA', quoteId: p.id, quoteHash: p.quoteHash }
}

function aLaFactura(venueId: string, staffId: string, purchaseId: string, factura: Stripe.Invoice, origen: string): PagoAhora {
  void logAction({
    staffId,
    venueId,
    action: ACCION,
    entity: 'HybridPurchase',
    entityId: purchaseId,
    data: { camino: 'FACTURA', origen, invoiceId: factura.id },
  })
  return { tipo: 'FACTURA', url: factura.hosted_invoice_url! }
}

const abierta = (f: Stripe.Invoice | string | null | undefined): f is Stripe.Invoice =>
  !!f && typeof f === 'object' && f.status === 'open' && !!f.hosted_invoice_url

/**
 * La factura abierta de la renovación fallida del contrato v2 vivo que es la obligación (lo dice el conciliador), o null. Ola r5 (B): sólo
 * ese contrato: la renovación de otro, pasada de sus propios 3 días, nunca se ofrece aunque una cortesía siga en su gracia.
 */
async function facturaDeLaRenovacion(venueId: string, contratoId: string) {
  const c = await prisma.hybridContract.findFirst({
    where: { id: contratoId, venueId, endedAt: null, planId: { not: null }, purchase: { status: 'COMPLETED' } },
    select: { purchaseId: true, stripeSubscriptionId: true },
  })
  if (!c) return null
  // El error del conciliador no deja a la dueña sin pagar: sigue con su apunte (el conciliador de cada 5 min lo reintenta).
  try {
    if ((await reconcileHybridPurchase(venueId, c.purchaseId)).status !== 'RENEWAL_PENDING') return null
    const sub = await stripe.subscriptions.retrieve(c.stripeSubscriptionId, { expand: ['latest_invoice'] })
    if (abierta(sub.latest_invoice)) return { purchaseId: c.purchaseId, factura: sub.latest_invoice }
  } catch (error) {
    logger.warn('Pagar ahora: no se pudo revisar la renovación de un contrato; sigo con lo demás', {
      venueId,
      purchaseId: c.purchaseId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
  return null
}

/**
 * Ola r10 (B, Codex b1e r8 #2): lo que «Pagar ahora» cobraría, dentro de su plazo: la factura abierta de la renovación que es la
 * obligación o, si no, el apunte de este ciclo en FALLO o REVISAR. Si no hay qué cobrar, el mismo 409 que da el botón. La comparten
 * `pagarAhora` y {@link pagarAhoraLoAceptaria} (el correo del cobro fallido): el correo ofrece el botón sólo si el botón lo acepta.
 */
async function loQueCobraria(venueId: string, { fin, renovacion: contratoQueRenueva }: Awaited<ReturnType<typeof plazo>>) {
  const renovacion = contratoQueRenueva && (await facturaDeLaRenovacion(venueId, contratoQueRenueva))
  if (renovacion) return { tipo: 'RENOVACION' as const, ...renovacion }
  const apunte = await prisma.cobroAlVencer.findFirst({
    where: { venueId, estado: { in: ['PENDIENTE', 'COBRANDO', 'FALLO', 'REVISAR'] } },
    select: { id: true, estado: true, revision: true, publicationId: true, importeCents: true, purchaseId: true, updatedAt: true },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
  })
  if (!apunte) throw sinCobro()
  if (apunte.estado === 'PENDIENTE' || apunte.estado === 'COBRANDO')
    throw new ConflictError('Tu tarjeta guardada se está cobrando. Revisa el resultado en Tu plan en unos minutos.', COBRO_EN_CURSO)
  if (!(await esDeEsteCiclo(venueId, apunte, fin))) throw sinCobro()
  return { tipo: 'APUNTE' as const, apunte }
}

/** ¿«Pagar ahora» lo aceptaría hoy? Su plazo y {@link loQueCobraria}, sin cobrar: `false` con cualquiera de sus 409. */
export async function pagarAhoraLoAceptaria(venueId: string, ahora: Date): Promise<boolean> {
  try {
    await loQueCobraria(venueId, await plazo(venueId, ahora))
    return true
  } catch (error) {
    if (error instanceof ConflictError) return false
    throw error
  }
}

export async function pagarAhora(venueId: string, staffId: string, clientKey: string): Promise<PagoAhora> {
  // B2-S2 (Codex d3 plan r3 H1): la llave primero. Al recargar, «Tu plan» repite el toque con la misma llave; si esa compra ya se cobró, el
  // plazo contestaría «tu plan ya está cubierto» y la pantalla perdería el resultado. El plazo sólo decide para una llave nueva.
  const porLlave = await prisma.hybridPurchase.findUnique({ where: { venueId_clientKey: { venueId, clientKey } } })
  if (porLlave) return mismaCompra(porLlave)
  try {
    return await conLlaveNueva(venueId, staffId, clientKey)
  } catch (e) {
    // Doble toque a la vez: el otro aceptó con esta llave mientras éste cotizaba, o (Codex b2-s2 r1 #6) cobró mientras éste revisaba el
    // plazo y el plan ya quedó cubierto. Es la misma compra.
    const misma = await prisma.hybridPurchase.findUnique({ where: { venueId_clientKey: { venueId, clientKey } } })
    if (misma) return mismaCompra(misma)
    throw e
  }
}

async function conLlaveNueva(venueId: string, staffId: string, clientKey: string): Promise<PagoAhora> {
  const ahora = new Date()
  const elPlazo = await plazo(venueId, ahora)

  const cobro = await loQueCobraria(venueId, elPlazo)
  if (cobro.tipo === 'RENOVACION') return aLaFactura(venueId, staffId, cobro.purchaseId, cobro.factura, 'RENOVACION')
  const { apunte } = cobro

  const previa = await prisma.hybridPurchase.findFirst({
    where: { venueId, cobroAlVencerId: apunte.id, status: { notIn: ['QUOTED', 'CANCELLED', 'EXPIRED'] } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  })
  if (previa) {
    // Otro toque con la misma llave aceptó entre la búsqueda por llave y ésta: es la misma.
    if (previa.clientKey === clientKey) return mismaCompra(previa)
    if (previa.status === 'PAYMENT_PENDING' && previa.initialInvoiceId) {
      const factura = await stripe.invoices.retrieve(previa.initialInvoiceId)
      if (abierta(factura) && (!previa.cobroSinLaDuena || factura.amount_due <= apunte.importeCents))
        return aLaFactura(venueId, staffId, previa.id, factura, 'APUNTE')
    }
    const cierre = await cerrarCompraDeApunte(venueId, previa.id, staffId)
    if (cierre === 'ENTREGADA')
      throw new ConflictError('Tu compra anterior ya se pagó; la estamos activando. Revisa en unos momentos.', 'PURCHASE_ALREADY_COMPLETED')
    if (cierre === 'EN_PROCESO') throw new ConflictError(MENSAJE_COBRO_EN_CURSO, COBRO_EN_CURSO)
  }

  const cotizada = await createHybridQuote(
    venueId,
    staffId,
    { lines: [{ publicationId: apunte.publicationId }] },
    // Codex b1e r1 #6: como el cobro al vencer, una suelta viva que el plan ya trae se reemplaza con él, con crédito.
    { cobroAlVencerId: apunte.id, reemplazarSueltasQueTrae: true },
  )
  const aceptada = await acceptHybridQuote(
    venueId,
    staffId,
    cotizada.id,
    { quoteHash: cotizada.quoteHash, clientKey },
    {
      cobroAlVencerId: apunte.id,
      alAceptar: async (tx, compra) => {
        await lockSeatCap(tx, [venueId])
        const reloj = new Date(Math.max(ahora.getTime(), Date.now()))
        const vigente = await tx.cobroAlVencer.findFirst({
          where: { id: apunte.id, venueId, estado: { in: ['FALLO', 'REVISAR'] }, revision: apunte.revision },
          select: { id: true },
        })
        if (!vigente) throw apunteCambio()
        await plazo(venueId, reloj, tx)
        await writeLegacyActivityAuditTx(tx, {
          staffId,
          venueId,
          action: ACCION,
          entity: 'HybridPurchase',
          entityId: compra.id,
          data: { camino: 'COMPRA', apunteId: apunte.id, importeCents: apunte.importeCents },
        })
      },
    },
  )
  return { tipo: 'COMPRA', quoteId: aceptada.id, quoteHash: aceptada.quoteHash }
}
