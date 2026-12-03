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
import { avisarConflictoCreado, registrarConflictoDeObligacion } from '@/services/access/conflictosDeObligacion.service'

/**
 * Los códigos que el negocio paga aparte (una suelta, o un contrato híbrido sin plan cuya lista lo trae) y que su plan PAGADO ya le da
 * por la regla del acceso (`elPlanIncluye`, con la entrada de cada fila). Sólo cuenta el plan que se paga: con una cortesía o una prueba
 * sin Stripe la suelta no se cobra dos veces (y al terminar la cortesía es lo único que queda).
 * Por suscripción: un conflicto `DUPLICATE_FEATURE` (el `subscriptionId` es único), `featureCode` = el primero en orden y la alerta
 * con todos; sólo la primera vez avisa.
 */
export async function detectarPagadaAparte(venueId: string, detectedBy = 'detectarPagadaAparte'): Promise<string[]> {
  const { plan, repartos } = await planDelNegocio(venueId)
  if (!plan.pagadas.length) return [] // antes de Stripe: el trabajo diario visita negocios cuyo plan ya terminó
  const pagado = { legacy: [], campana: [], pagadas: plan.pagadas }

  // Import perezoso: el inventario importa stripe.service, que llama a este detector; estático, el ciclo deja a las pruebas que
  // mockean stripe.service con `...requireActual` sin `stripe` dentro del inventario (lo vieron las de planActivation).
  const { inventarioDeObligaciones } = await import('@/services/access/inventarioDeObligaciones')
  const { vivas, detalle } = await inventarioDeObligaciones(venueId)
  // Lo que choca: las obligaciones de plan vivas en Stripe. Sin ninguna, nadie cobra el plan y no hay cobro doble.
  const planes = vivas.filter(v => v.proyecciones.some(p => p.tipo === 'PLAN')).map(v => v.subscriptionId)
  if (!planes.length) return []

  const hallados = new Set<string>()
  for (const v of vivas) {
    // Una suscripción que no sabemos representar ya es un conflicto UNKNOWN_PRODUCT: no se le encima otro.
    if (v.proyecciones.some(p => p.tipo === 'DESCONOCIDO')) continue
    const aparte = v.proyecciones.flatMap(p => (p.tipo === 'FUNCION' ? [p.featureCode] : p.tipo === 'PAQUETE' ? p.featureCodes : []))
    const codigos = [...new Set(aparte.filter(code => elPlanIncluye(pagado, code, repartos)))].sort()
    if (!codigos.length) continue
    codigos.forEach(code => hallados.add(code))
    const conflicto = {
      venueId,
      subscriptionId: v.subscriptionId,
      kind: 'DUPLICATE_FEATURE' as const,
      conflictsWith: planes,
      detectedBy,
    }
    const r = await registrarConflictoDeObligacion(prisma, {
      ...conflicto,
      customerId: detalle[v.subscriptionId]?.customerId ?? null,
      featureCode: codigos[0],
    })
    if (r === 'CREADO') avisarConflictoCreado({ ...conflicto, featureCodes: codigos })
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
