/**
 * Planes libres E3: lo que la PRIMERA entrega de un plan v2 comprado por la compra híbrida hace además de lo de hoy
 * (`reconcileHybridInvoice`, `hybridDelivery.service.ts`), en su misma transacción:
 *
 * - termina los contratos v2 del negocio cuya suscripción Stripe ya canceló (en sus 3 días seguirían mandando por rango): el plan
 *   recién pagado manda desde ya (R31);
 * - termina la PRUEBA (R31). Una CORTESIA no: sigue ganando por rango hasta que termine;
 * - el apunte de cobro vivo de otra compra pasa a REEMPLAZADO y el de esta compra queda HECHO (R36); sube `revisionDeTarjeta` (R37);
 * - `Venue.planTier` del plan que manda ahora (`sincronizarTierDelNegocio`, que también marca `conContratosNuevos`);
 * - «quién se queda»: si el tope de usuarios baja, recorta (`ajustarEquipoEn`) con la elección del contrato que manda, la misma que lee
 *   el recorte de después (`seleccionPorAplicar`); la de esta compra, sólo si manda su contrato. Si sube, nadie vuelve solo (rumbo B
 *   de hz:4f44541a:D13).
 *
 * Los candados (`antesDeEntregarUnPlan`) van ANTES de la fila de la compra: el orden de todos (obligaciones → invitaciones → tope).
 */
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { ConflictError } from '@/errors/AppError'
import { clasificarEstado } from '@/services/access/obligacionesDeCobro'
import { PAID_PLAN_TIER_CODES } from '@/services/access/repartoDePlanes'
import { topeDeUsuarios } from '@/services/access/seatCap.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { BASIC_PLAN_DEFINITION_WHERE } from '@/services/launchCampaigns/basicPlanAccess'
import { stripe, STRIPE_DENTRO_DEL_CANDADO, stripeAfirmaQueNoExiste } from '@/services/stripe.service'
import {
  ajustarEquipoEn,
  marcarSeleccionUsada,
  seleccionPorAplicar,
  sincronizarTierDelNegocio,
  terminarContratoLocal,
} from './contratoLocal.service'
import { registrarAviso } from './avisosDelPlan.service'
import { LecturaIncompletaError, planQueManda, tomarCandadosDelPlan } from './planQueManda'

type Tope = number | null
const baja = (antes: Tope, despues: Tope) => despues !== null && (antes === null || despues < antes)

/**
 * hz:e5b93316:D6: la compra cambió su plan por funciones. En la transacción de su primera entrega, ya con lo reemplazado terminado: su renglón
 * de la Bitácora y su correo, uno por compra. Sólo si de verdad quedó en Gratis (con una cortesía encima, no). Si su plan no se puede leer
 * completo no se afirma nada, y la entrega de lo que pagó sigue.
 */
export async function anotarPasoAGratis(
  tx: Prisma.TransactionClient,
  c: { venueId: string; purchaseId: string; staffId: string | null; aceptadaEn: Date | null; reemplaza: string[] },
): Promise<void> {
  const { venueId, purchaseId } = c
  if (!PLANES_LIBRES_LISTOS || !c.reemplaza.length) return
  const suya = { venueId, stripeSubscriptionId: { in: c.reemplaza } }
  const nombre = { publication: { select: { name: true } } }
  const [clasico, contrato, funciones] = [
    await tx.venueFeature.findFirst({
      where: { ...suya, feature: { code: { in: [...PAID_PLAN_TIER_CODES] } } },
      select: { feature: { select: { name: true } } },
    }),
    await tx.hybridContract.findFirst({
      where: {
        ...suya,
        OR: [{ planId: { not: null } }, { planTier: { not: null } }, { publication: { definition: BASIC_PLAN_DEFINITION_WHERE } }],
      },
      select: nombre,
      orderBy: { id: 'desc' },
    }),
    await tx.hybridContract.findMany({ where: { venueId, purchaseId }, select: nombre, orderBy: { id: 'asc' }, take: 8 }),
  ]
  const plan = clasico?.feature.name ?? contrato?.publication.name
  if (!plan) return
  const manda = await planQueManda(venueId, new Date(), tx).catch(error => {
    if (error instanceof LecturaIncompletaError) return null
    throw error
  })
  if (manda?.fuente !== 'NINGUNO') return
  await writeLegacyActivityAuditTx(tx, {
    staffId: c.staffId,
    venueId,
    action: 'PLAN_PASO_A_GRATIS_CON_FUNCIONES',
    entity: 'HybridPurchase',
    entityId: purchaseId,
    data: { plan, funciones: funciones.map(f => f.publication.name) },
  })
  if (c.aceptadaEn) await registrarAviso(venueId, 'GRATIS_CON_FUNCIONES', c.aceptadaEn, tx)
}

/** Los candados del plan (esperando, con su tope de 15 s: vencer es 409 `COBRO_EN_CURSO`) y el tope de usuarios de antes. */
export async function antesDeEntregarUnPlan(tx: Prisma.TransactionClient, venueId: string): Promise<{ topeAntes: Tope }> {
  await tomarCandadosDelPlan(tx, venueId, { esperar: true })
  return { topeAntes: await topeDeUsuarios(venueId, new Date(), tx) }
}

/**
 * Antes de la transacción (habla con Stripe): los contratos v2 vivos de OTRAS compras del negocio cuya suscripción está terminal o ya
 * no existe. Las que esta compra reemplaza (`reemplaza`) no se consultan: su paso REPLACE ya las cierra. Otro error de Stripe sube y la
 * entrega se reintenta.
 */
export async function contratosV2DeOrigenTerminados(venueId: string, purchaseId: string, reemplaza: string[]): Promise<string[]> {
  const vivos = await prisma.hybridContract.findMany({
    where: { venueId, planId: { not: null }, endedAt: null, purchaseId: { not: purchaseId } },
    select: { id: true, stripeSubscriptionId: true },
    orderBy: { id: 'asc' },
    take: 9,
  })
  if (vivos.length > 8) throw new ConflictError('No pudimos revisar los planes de este negocio.', 'HYBRID_DELIVERY_UNVERIFIED')
  const terminadas = new Set<string>()
  for (const sub of new Set(vivos.map(c => c.stripeSubscriptionId))) {
    if (reemplaza.includes(sub)) continue
    try {
      if (clasificarEstado((await stripe.subscriptions.retrieve(sub, {}, STRIPE_DENTRO_DEL_CANDADO)).status) === 'TERMINAL')
        terminadas.add(sub)
    } catch (error) {
      if (!stripeAfirmaQueNoExiste(error)) throw error
      terminadas.add(sub)
    }
  }
  return vivos.filter(c => terminadas.has(c.stripeSubscriptionId)).map(c => c.id)
}

export interface CambioDePlan {
  venueId: string
  purchaseId: string
  planId: string
  staffId: string
  cobroAlVencerId: string | null
  /** De {@link contratosV2DeOrigenTerminados}. */
  origenes: string[]
  /** De {@link antesDeEntregarUnPlan}. */
  topeAntes: Tope
}

/** Dentro de la transacción de la entrega, después de sus concesiones y antes de marcar la compra COMPLETED. */
export async function entregarElCambioDePlan(tx: Prisma.TransactionClient, e: CambioDePlan): Promise<void> {
  const { venueId } = e
  const ahora = new Date()
  const origenes = e.origenes.length
    ? await tx.hybridContract.updateMany({ where: { id: { in: e.origenes }, venueId, endedAt: null }, data: { endedAt: ahora } })
    : { count: 0 }
  if (e.origenes.length)
    await tx.capabilityGrant.updateMany({
      where: { venueId, contractId: { in: e.origenes }, revokedAt: null },
      data: { revokedAt: ahora },
    })
  const pruebas = await tx.contratoLocal.findMany({
    where: { venueId, tipo: 'PRUEBA', endedAt: null },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: 10,
  })
  for (const prueba of pruebas) await terminarContratoLocal(tx, prueba.id, ahora, e.staffId)
  // COBRANDO de otra compra no se toca (R36): la guardia de compra pendiente no deja que esa compra siga abierta, y el cierre de una devuelta
  // (también por un aviso de Stripe) termina su apunte en la misma transacción.
  const reemplazados = await tx.cobroAlVencer.updateMany({
    where: { venueId, estado: { in: ['PENDIENTE', 'REVISAR'] }, ...(e.cobroAlVencerId ? { id: { not: e.cobroAlVencerId } } : {}) },
    data: { estado: 'REEMPLAZADO', revision: { increment: 1 } },
  })
  // E6 ⚠️1 (R35): también FALLO: «Pagar ahora» paga la misma factura abierta que rechazó el banco.
  const hecho = e.cobroAlVencerId
    ? await tx.cobroAlVencer.updateMany({
        where: { id: e.cobroAlVencerId, venueId, estado: { in: ['PENDIENTE', 'COBRANDO', 'REVISAR', 'FALLO'] } },
        data: { estado: 'HECHO', revision: { increment: 1 } },
      })
    : { count: 0 }
  const { revisionDeTarjeta } = await tx.venue.update({
    where: { id: venueId },
    data: { revisionDeTarjeta: { increment: 1 } },
    select: { revisionDeTarjeta: true },
  })
  const ganador = await sincronizarTierDelNegocio(tx, venueId, ahora, { conContratoNuevo: true })
  const topeDespues = await topeDeUsuarios(venueId, ahora, tx)
  const recorta = baja(e.topeAntes, topeDespues)
  // Ola r9 (C, Codex coherencia r7 #1): la elección es del contrato que manda (la lectura del recorte de después). Si el tope que baja es
  // de otro (una cortesía), la de esta compra se queda pendiente y la aplica el recorte cuando mande su contrato. Una vez: se marca.
  const sel = recorta ? await seleccionPorAplicar(tx, venueId, ganador) : null
  const recortados = recorta ? await ajustarEquipoEn(tx, venueId, { cap: topeDespues, keepStaffVenueIds: sel?.keep }) : 0
  if (sel) await marcarSeleccionUsada(tx, sel, ahora)
  await writeLegacyActivityAuditTx(tx, {
    staffId: e.staffId,
    venueId,
    action: 'PLAN_V2_ENTREGADO',
    entity: 'HybridPurchase',
    entityId: e.purchaseId,
    data: {
      planId: e.planId,
      origenesTerminados: origenes.count,
      pruebasTerminadas: pruebas.length,
      apuntesReemplazados: reemplazados.count,
      apunteHecho: hecho.count > 0,
      revisionDeTarjeta,
      topeAntes: e.topeAntes,
      topeDespues,
      recortados,
    },
  })
}
