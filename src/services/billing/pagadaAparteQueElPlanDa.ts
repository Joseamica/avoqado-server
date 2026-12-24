/**
 * La red al final (Planes editables F2, Task 23b; founder 1-dic, «B: una red al final»).
 *
 * Una publicación puede meter una función a un plan mientras un negocio tiene una compra a medias (la revisión de Stripe o la página
 * de pago abierta) y el negocio termina pagándola aparte Y dentro del plan (Codex b23 r3 #1). Esa familia ya no se cierra puerta por
 * puerta: este detector la encuentra después —al entregar un plan o un contrato híbrido y cada día— y deja UN conflicto pendiente por
 * suscripción, con su alerta. Nada se cancela ni se devuelve solo (Decisión C): soporte quita el cobro aparte a mano.
 *
 * No mira el interruptor de funciones: con la v1 nadie paga aparte lo que su plan trae (la compra lo impide), así que no encuentra nada.
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { planDelNegocio } from '@/services/access/basePlan.service'
import { elPlanIncluye } from '@/services/access/repartoDePlanes'
import {
  avisarConflictoCreado,
  cerrarConflictoEntregado,
  cerrarConflictoTerminado,
  registrarConflictoDeObligacion,
} from '@/services/access/conflictosDeObligacion.service'
import type { ObligacionViva } from '@/services/access/obligacionesDeCobro'

/** Estados de Stripe en que la suscripción cobra (o debe lo cobrado): `trialing`, `incomplete` y `paused` no. */
const COBRA = new Set(['active', 'past_due', 'unpaid'])
/** Tope de lectura de los ya marcados: más que esto en un negocio ya es un incidente que se atiende a mano. */
const TOPE_ABIERTOS = 100

/**
 * Los códigos que el negocio paga aparte (una suelta, o un contrato híbrido sin plan cuya lista lo trae) y que su plan PAGADO ya le da
 * por la regla del acceso (`elPlanIncluye`, con la entrada de cada fila). Sólo cuenta el plan que se paga: con una cortesía o una prueba
 * sin Stripe la suelta no se cobra dos veces (y al terminar la cortesía es lo único que queda).
 * Planes libres (B4): el plan nuevo que cobra Stripe (contrato con `planId`) cuenta con su lista congelada, no con la de un nivel. Lo
 * pagado por transferencia que se encima con un cobro de Stripe es de `conciliarPrepagos`.
 * Por suscripción: un conflicto `DUPLICATE_FEATURE` (el `subscriptionId` es único), `featureCode` = el primero en orden y la alerta
 * con todos; sólo la primera vez avisa.
 */
export async function detectarPagadaAparte(venueId: string, detectedBy = 'detectarPagadaAparte'): Promise<string[]> {
  const { plan, repartos } = await planDelNegocio(venueId)
  // Las suscripciones de un plan nuevo con concesión vigente (con la factura pendiente no la hay, como en `planDelNegocio`).
  const now = new Date()
  const contratosNuevos = await prisma.hybridContract.groupBy({
    by: ['stripeSubscriptionId'],
    where: {
      venueId,
      endedAt: null,
      planId: { not: null },
      grants: { some: { revokedAt: null, startsAt: { lte: now }, endsAt: { gt: now } } },
    },
  })
  const nuevas = new Set(contratosNuevos.map(c => c.stripeSubscriptionId))
  // Los que ya marcamos y siguen abiertos: hay que revisarlos aunque el plan ya no se pague, para cerrarlos.
  const abiertos = await prisma.billingObligationConflict.findMany({
    where: { venueId, status: 'PENDING', kind: 'DUPLICATE_FEATURE' },
    select: { subscriptionId: true },
    orderBy: { createdAt: 'asc' },
    take: TOPE_ABIERTOS,
  })
  if (!plan.pagadas.length && !nuevas.size && !abiertos.length) return [] // antes de Stripe: el trabajo diario visita negocios cuyo plan ya terminó
  const pagado = { legacy: [], campana: [], pagadas: plan.pagadas }

  // Import perezoso: el inventario importa stripe.service, que llama a este detector; estático, el ciclo deja a las pruebas que
  // mockean stripe.service con `...requireActual` sin `stripe` dentro del inventario (lo vieron las de planActivation).
  const { inventarioDeObligaciones } = await import('@/services/access/inventarioDeObligaciones')
  const { vivas, detalle } = await inventarioDeObligaciones(venueId)
  // Sólo lo que de verdad cobra: una prueba (con o sin tarjeta), un cobro incompleto o en pausa no cobra dos veces; cuando se
  // convierta, el trabajo diario lo encuentra.
  const cobra = (id: string) => COBRA.has(detalle[id]?.status ?? '') && !detalle[id]?.pausaDeCobranza
  const tienePlan = (v: ObligacionViva) => v.proyecciones.some(p => p.tipo === 'PLAN')
  // Lo que choca: las obligaciones de plan que cobran. Sin ninguna, nadie cobra el plan y no hay cobro doble.
  const cobranPlan = vivas.filter(v => tienePlan(v) && cobra(v.subscriptionId) && (plan.pagadas.length || nuevas.has(v.subscriptionId)))
  const planes = cobranPlan.map(v => v.subscriptionId)
  const congelados = new Set(
    cobranPlan
      .filter(v => nuevas.has(v.subscriptionId))
      .flatMap(v => v.proyecciones.flatMap(p => (p.tipo === 'PLAN' && p.tier === null ? p.featureCodes : []))),
  )
  const yaLoDa = (code: string) => congelados.has(code) || (plan.pagadas.length > 0 && elPlanIncluye(pagado, code, repartos))

  const hallados = new Set<string>()
  const encimadas = new Set<string>()
  // Una suscripción que no sabemos representar ya es un conflicto UNKNOWN_PRODUCT: no se le encima otro ni se cierra el suyo (haya o
  // no un plan cobrando ahora).
  const desconocidas = new Set(vivas.filter(v => v.proyecciones.some(p => p.tipo === 'DESCONOCIDO')).map(v => v.subscriptionId))
  for (const v of planes.length ? vivas : []) {
    if (desconocidas.has(v.subscriptionId)) continue
    // La suelta que ya tiene fin programado, o que no cobra, deja de cobrar sola: no hay nada que quitar.
    if (!cobra(v.subscriptionId) || detalle[v.subscriptionId]?.terminaEn) continue
    const aparte = v.proyecciones.flatMap(p => (p.tipo === 'FUNCION' ? [p.featureCode] : p.tipo === 'PAQUETE' ? p.featureCodes : []))
    const codigos = [...new Set(aparte.filter(yaLoDa))].sort()
    if (!codigos.length) continue
    codigos.forEach(code => hallados.add(code))
    encimadas.add(v.subscriptionId)
    const conflicto = {
      venueId,
      subscriptionId: v.subscriptionId,
      kind: 'DUPLICATE_FEATURE' as const,
      // Plan y paquete en la MISMA suscripción (híbrida): no choca consigo misma; la alerta pide quitar sólo ese renglón.
      conflictsWith: planes.filter(id => id !== v.subscriptionId),
      detectedBy,
    }
    const r = await registrarConflictoDeObligacion(prisma, {
      ...conflicto,
      customerId: detalle[v.subscriptionId]?.customerId ?? null,
      featureCode: codigos[0],
    })
    if (r === 'CREADO') avisarConflictoCreado({ ...conflicto, featureCodes: codigos, mismaSuscripcion: tienePlan(v) })
  }

  // Lo que ya no se encima se cierra solo: la suelta que ya no está viva, como TERMINADA (no se reabre); la que sigue viva, como
  // ENTREGADA (se reabre, con su alerta, si vuelve el solape). La que no sabemos representar se queda para una persona.
  const vivasIds = new Set(vivas.map(v => v.subscriptionId))
  for (const { subscriptionId } of abiertos) {
    if (encimadas.has(subscriptionId) || desconocidas.has(subscriptionId)) continue
    if (vivasIds.has(subscriptionId)) await cerrarConflictoEntregado(prisma, subscriptionId)
    else await cerrarConflictoTerminado(prisma, subscriptionId)
  }
  return [...hallados].sort()
}

/**
 * Para quien ENTREGA, después de confirmar su transacción: el detector corre en segundo plano (lee Stripe, puede tardar) y su fallo
 * sólo queda en el log. La entrega nunca lo espera ni falla por él; lo que se pierda aquí lo encuentra el trabajo diario.
 */
export function detectarPagadaAparteDespues(venueId: string, detectedBy: string): void {
  setImmediate(() => {
    detectarPagadaAparte(venueId, detectedBy).catch(error =>
      logger.error('🚨 Red de la función pagada aparte: no se pudo revisar el negocio; lo reintenta el trabajo diario', {
        venueId,
        detectedBy,
        error,
      }),
    )
  })
}
