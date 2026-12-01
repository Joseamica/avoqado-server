/**
 * Planes editables F2 (Task 9): con qué versión de la oferta ENTRÓ la suscripción de Stripe de un plan (Pro o Premium).
 *
 * Avoqado la escribe en la metadata de la suscripción al crearla y al cambiarle el plan (`metadataDeFunciones`), y el ligado de la
 * fila la copia a `VenueFeature.planOfferVersionNumber` en cada aviso (`entradaDeLaFila`). `null` en la columna = 1.
 *
 * Las claves son NUEVAS a propósito (Codex r3 #3): `planOfferVersion` marca la compra estándar del editor y la recuperación del alta
 * la usa para distinguirla de una campaña; una campaña lleva `planFeaturesVersion` y nunca `planOfferVersion`.
 */
import type { BaseTier } from './repartoDePlanes'

type Metadata = Readonly<Record<string, string>> | null | undefined

/** Lo que va en la metadata de toda suscripción de plan que Avoqado crea o cambia de plan. */
export function metadataDeFunciones(version: number, tier: BaseTier): { planFeaturesVersion: string; planFeaturesTier: BaseTier } {
  if (!Number.isSafeInteger(version) || version < 1) throw new Error(`metadataDeFunciones: versión inválida (${version})`)
  return { planFeaturesVersion: String(version), planFeaturesTier: tier }
}

/** La versión de la metadata: un entero ≥ 1, o `null` sin la clave o con basura (nunca `NaN`). */
export function versionDeLaMetadata(metadata: Metadata): number | null {
  const v = metadata?.planFeaturesVersion
  if (typeof v !== 'string' || !/^[1-9]\d*$/.test(v)) return null
  const n = Number(v)
  return Number.isSafeInteger(n) ? n : null
}

/** Cómo llega la suscripción a la fila: nueva en ella, trasladada desde la fila del otro plan, o la misma de siempre. */
export type Llegada = 'NUEVA' | 'TRASLADO' | 'MISMA'

export type Entrada =
  | { tipo: 'ESCRIBIR'; version: number | null }
  /** Renovar, recuperar un impago, reactivar o un aviso repetido: no se toca. */
  | { tipo: 'CONSERVAR' }
  /** Cambio de plan hecho fuera de Avoqado: entra con la vigente al detectarlo, nunca con la de la fecha del aviso (Codex b23 #5). */
  | { tipo: 'FUERA_DE_AVOQADO' }

/**
 * La entrada de la fila de `tier` (Codex r4 A, r5 A):
 *  - la metadata es de este tier → su versión (si no es un entero ≥ 1, `null`);
 *  - la misma suscripción en el mismo plan con la metadata de otro tier o sin ella → no se toca;
 *  - una suscripción nueva sin ninguna de las dos claves → `null` (las de antes de prender la edición traen el reparto de la v1);
 *  - si no (traslado sin claves, o la metadata de otro tier) → la cambiaron a mano en Stripe.
 */
export function entradaDeLaFila(tier: BaseTier, llegada: Llegada, metadata: Metadata): Entrada {
  if (metadata?.planFeaturesTier === tier) return { tipo: 'ESCRIBIR', version: versionDeLaMetadata(metadata) }
  if (llegada === 'MISMA') return { tipo: 'CONSERVAR' }
  if (llegada === 'NUEVA' && metadata?.planFeaturesTier === undefined && metadata?.planFeaturesVersion === undefined)
    return { tipo: 'ESCRIBIR', version: null }
  return { tipo: 'FUERA_DE_AVOQADO' }
}

/** En la misma suscripción y el mismo plan: lo que hay que escribir (nada si no cambia). */
export function cambioDeEntradaSinTraslado(
  tier: BaseTier,
  guardada: number | null,
  metadata: Metadata,
): { planOfferVersionNumber?: number | null } {
  const e = entradaDeLaFila(tier, 'MISMA', metadata)
  return e.tipo === 'ESCRIBIR' && e.version !== guardada ? { planOfferVersionNumber: e.version } : {}
}
