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
import { COBRO_EN_CURSO, finDeCobertura, masGracia, MENSAJE_COBRO_EN_CURSO } from '../planQueManda'

export type PagoAhora = { tipo: 'FACTURA'; url: string } | { tipo: 'COMPRA'; quoteId: string; quoteHash: string }

const ACCION = 'PLAN_PAGAR_AHORA'
const PAGAR_CON_TARJETA = 'Para pagarlo, usa «Pagar con tarjeta» en Tu plan.'
const fueraDePlazo = () => new ConflictError(`Ya pasaron los 3 días para pagar tu plan. ${PAGAR_CON_TARJETA}`, 'FUERA_DE_PLAZO')
const sinCobro = () => new ConflictError(`No hay un cobro pendiente de tu plan. ${PAGAR_CON_TARJETA}`, 'SIN_COBRO_PENDIENTE')
const cubierto = () => new ConflictError('Tu plan sigue cubierto: no hay nada que pagar ahora.', 'SIN_COBRO_PENDIENTE')

/** El plazo de «Pagar ahora»: la cobertura terminó y no han pasado sus 3 días. Devuelve ese fin. */
async function plazo(venueId: string, reloj: Date, db?: Parameters<typeof finDeCobertura>[2]): Promise<Date> {
  const fin = await finDeCobertura(venueId, reloj, db)
  if (!fin || reloj >= masGracia(fin)) throw fueraDePlazo()
  if (fin > reloj) throw cubierto()
  return fin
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

/** La factura abierta de una renovación fallida de un contrato v2 vivo (lo dice el conciliador), o null. */
async function facturaDeLaRenovacion(venueId: string) {
  const contratos = await prisma.hybridContract.findMany({
    where: { venueId, endedAt: null, planId: { not: null }, purchase: { status: 'COMPLETED' } },
    select: { purchaseId: true, stripeSubscriptionId: true },
    orderBy: { id: 'asc' },
    take: 10,
  })
  const vistas = new Set<string>()
  for (const c of contratos) {
    if (vistas.has(c.purchaseId)) continue
    vistas.add(c.purchaseId)
    // El error del conciliador de un contrato no deja a la dueña sin pagar: sigue con el siguiente y con su apunte (el conciliador de
    // cada 5 min lo reintenta).
    try {
      if ((await reconcileHybridPurchase(venueId, c.purchaseId)).status !== 'RENEWAL_PENDING') continue
      const sub = await stripe.subscriptions.retrieve(c.stripeSubscriptionId, { expand: ['latest_invoice'] })
      if (abierta(sub.latest_invoice)) return { purchaseId: c.purchaseId, factura: sub.latest_invoice }
    } catch (error) {
      logger.warn('Pagar ahora: no se pudo revisar la renovación de un contrato; sigo con lo demás', {
        venueId,
        purchaseId: c.purchaseId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return null
}

/**
 * El FALLO o REVISAR es de ESTE ciclo si falló después del fin de la cobertura de hoy: uno de un ciclo anterior (la dueña pagó después
 * por transferencia y ese periodo también terminó) no se cobra aquí. El momento del fallo:
 * - con compra automática (E5), su `acceptedAt`: se escribe una sola vez y E5 sólo acepta con la cobertura ya terminada, así que es
 *   ≥ el fin de su ciclo;
 * - sin compra (la tarjeta ya no estaba ligada), `updatedAt`: E5 lo pasa a FALLO con la cobertura terminada, y ningún escritor deja
 *   un FALLO en FALLO (todos lo sacan a HECHO, VENCIDO, QUITADO o REEMPLAZADO).
 */
export async function esDeEsteCiclo(
  venueId: string,
  apunte: { purchaseId: string | null; updatedAt: Date },
  fin: Date,
  db: Pick<typeof prisma, 'hybridPurchase'> = prisma,
): Promise<boolean> {
  // Codex b1e r2: la compra se lee con su negocio.
  const compra = apunte.purchaseId
    ? await db.hybridPurchase.findFirst({ where: { id: apunte.purchaseId, venueId }, select: { acceptedAt: true } })
    : null
  const fallo = compra?.acceptedAt ?? apunte.updatedAt
  return fallo >= fin
}

export async function pagarAhora(venueId: string, staffId: string, clientKey: string): Promise<PagoAhora> {
  const ahora = new Date()
  const fin = await plazo(venueId, ahora)
  const porLlave = await prisma.hybridPurchase.findUnique({ where: { venueId_clientKey: { venueId, clientKey } } })
  if (porLlave) return mismaCompra(porLlave)

  const renovacion = await facturaDeLaRenovacion(venueId)
  if (renovacion) return aLaFactura(venueId, staffId, renovacion.purchaseId, renovacion.factura, 'RENOVACION')

  const apunte = await prisma.cobroAlVencer.findFirst({
    where: { venueId, estado: { in: ['PENDIENTE', 'COBRANDO', 'FALLO', 'REVISAR'] } },
    select: { id: true, estado: true, revision: true, publicationId: true, importeCents: true, purchaseId: true, updatedAt: true },
    orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
  })
  if (!apunte) throw sinCobro()
  if (apunte.estado === 'PENDIENTE' || apunte.estado === 'COBRANDO')
    throw new ConflictError('Tu tarjeta guardada se está cobrando. Revisa el resultado en Tu plan en unos minutos.', COBRO_EN_CURSO)
  if (!(await esDeEsteCiclo(venueId, apunte, fin))) throw sinCobro()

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
  try {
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
  } catch (e) {
    // Doble toque a la vez: el otro ya aceptó con esta llave.
    const misma = await prisma.hybridPurchase.findUnique({ where: { venueId_clientKey: { venueId, clientKey } } })
    if (misma) return mismaCompra(misma)
    throw e
  }
}
