/**
 * La regla única del plan (bloque 1) contra la copia congelada de la de antes (`reglaDeAccesoAnterior.ts`), en las ocho
 * salidas: acceso de una sucursal, lote, organización, `grantedFeatureCodes`, los dos `tierGrants` (payload de funciones y
 * estado del panel), «ya lo incluye tu plan» y el `access` de la cuadrícula. Sólo LEE.
 *
 * Cada diferencia sale por negocio y código: «gana» = la regla nueva concede y la vieja no; «pierde» = al revés;
 * «distinto» = las dos conceden (o niegan) pero el resultado no es idéntico. Lo usan la prueba de integración
 * (`reglaUnica.mismaRespuesta`) y `scripts/planes/comparar-regla.ts`.
 */
import { isDeepStrictEqual } from 'node:util'
import prisma from '@/utils/prismaClient'
import { ConflictError } from '@/errors/AppError'
import { FEATURE_CATALOG } from '@/config/featureCatalog'
import {
  LEGACY_PLAN_CODES,
  getVenuePlanInfo,
  organizationHasFeatureAccess,
  venueHasFeatureAccess,
  venuesWithFeatureAccess,
} from '@/services/access/basePlan.service'
import { getFeatureMetadataForVenue } from '@/services/access/feature-metadata.service'
import { assertNoIncluidaEnElPlan, getVenueFeatureStatus } from '@/services/dashboard/venueFeature.dashboard.service'
import { getHybridFeatureGrid } from '@/services/launchCampaigns/hybridFeatureGrid.service'
import * as anterior from './reglaDeAccesoAnterior'

export type TipoDeDiferencia = 'gana' | 'pierde' | 'distinto'
export interface Diferencia {
  salida: string
  negocio: string
  codigo: string
  tipo: TipoDeDiferencia
}

/** Todos los códigos que alguna regla conoce, más uno que no existe. */
export const CODIGOS_A_COMPARAR: readonly string[] = [
  ...new Set([
    ...anterior.LEGACY_PLAN_CODES,
    ...LEGACY_PLAN_CODES,
    ...FEATURE_CATALOG.flatMap(e => (e.featureCode ? [e.featureCode] : [])),
    ...anterior.PAID_PLAN_TIER_CODES,
    ...anterior.CODIGOS_DE_PILOTO,
    ...anterior.FREE_TIER_CODES,
    'CODIGO_QUE_NO_EXISTE',
  ]),
].sort()

const porConcesion = (salida: string, negocio: string, codigo: string, antes: boolean, ahora: boolean): Diferencia[] =>
  antes === ahora ? [] : [{ salida, negocio, codigo, tipo: ahora ? 'gana' : 'pierde' }]

/** Compara dos mapas código → resultado: primero si concede, después si es idéntico. */
function porCodigo<T>(
  salida: string,
  negocio: string,
  antes: Map<string, T>,
  ahora: Map<string, T>,
  concede: (r: T | undefined) => boolean,
): Diferencia[] {
  const diferencias: Diferencia[] = []
  for (const codigo of [...new Set([...antes.keys(), ...ahora.keys()])].sort()) {
    const a = antes.get(codigo)
    const b = ahora.get(codigo)
    if (concede(a) !== concede(b)) diferencias.push(...porConcesion(salida, negocio, codigo, concede(a), concede(b)))
    else if (!isDeepStrictEqual(a, b)) diferencias.push({ salida, negocio, codigo, tipo: 'distinto' })
  }
  return diferencias
}

const enConjunto = (codigos: readonly string[]) => new Map(codigos.map(c => [c, true] as const))

async function incluidasEnElPlan(fn: typeof assertNoIncluidaEnElPlan, venueId: string, codigos: readonly string[]) {
  try {
    await fn(venueId, [...codigos])
    return { codigos: [] as string[], tier: null as unknown }
  } catch (e) {
    if (!(e instanceof ConflictError) || e.code !== 'FEATURE_INCLUDED_IN_PLAN') throw e
    const details = e.details as { featureCodes: string[]; tier: unknown }
    return { codigos: details.featureCodes, tier: details.tier }
  }
}

interface Panel {
  venueId: string
  venueName: string
  hasStripeCustomer: boolean
  hasPaymentMethod: boolean
  paymentMethod: unknown
  activeFeatures: { feature: { code: string } }[]
  availableFeatures: { code: string }[]
}
const cabeceraDelPanel = (p: Panel) => [p.venueId, p.venueName, p.hasStripeCustomer, p.hasPaymentMethod, p.paymentMethod]
/** El panel por código: la fila de `activeFeatures` (concedida) o la de `availableFeatures` (bloqueada). */
function panelPorCodigo(p: Panel): Map<string, { concedida: boolean; fila: unknown }> {
  const m = new Map<string, { concedida: boolean; fila: unknown }>()
  for (const f of p.availableFeatures) m.set(f.code, { concedida: false, fila: f })
  for (const f of p.activeFeatures) m.set(f.feature.code, { concedida: true, fila: f })
  return m
}

/**
 * Las salidas de UN negocio (acceso, `grantedFeatureCodes`, payload de funciones, panel, «ya lo incluye tu plan» y
 * cuadrícula). El panel de un negocio con tarjeta guardada consulta Stripe: no se compara y sale `panelOmitido`.
 */
export async function diferenciasDelNegocio(
  venueId: string,
  codigos: readonly string[] = CODIGOS_A_COMPARAR,
): Promise<{ diferencias: Diferencia[]; panelOmitido: boolean }> {
  const diferencias: Diferencia[] = []

  const acceso = await Promise.all(
    codigos.map(async c => [c, await anterior.venueHasFeatureAccess(venueId, c), await venueHasFeatureAccess(venueId, c)] as const),
  )
  for (const [c, antes, ahora] of acceso) diferencias.push(...porConcesion('acceso', venueId, c, antes, ahora))

  const [codigosAntes, info] = await Promise.all([anterior.grantedFeatureCodes(venueId), getVenuePlanInfo(venueId)])
  diferencias.push(
    ...porCodigo('grantedFeatureCodes', venueId, enConjunto(codigosAntes), enConjunto(info.grantedFeatureCodes ?? []), r => r === true),
  )

  const [metaAntes, metaAhora] = await Promise.all([anterior.getFeatureMetadataForVenue(venueId), getFeatureMetadataForVenue(venueId)])
  const daAccesoEnMeta = (m: unknown) => m != null && ['ACTIVE', 'TRIALING', 'GRACE_PERIOD'].includes((m as { state: string }).state)
  diferencias.push(
    ...porCodigo('metadata', venueId, new Map(Object.entries(metaAntes)), new Map(Object.entries(metaAhora)), daAccesoEnMeta),
  )

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { stripePaymentMethodId: true } })
  const panelOmitido = !!venue?.stripePaymentMethodId
  if (!panelOmitido) {
    const [panelAntes, panelAhora] = await Promise.all([anterior.getVenueFeatureStatus(venueId), getVenueFeatureStatus(venueId)])
    if (!isDeepStrictEqual(cabeceraDelPanel(panelAntes), cabeceraDelPanel(panelAhora))) {
      diferencias.push({ salida: 'panel', negocio: venueId, codigo: '—', tipo: 'distinto' })
    }
    diferencias.push(...porCodigo('panel', venueId, panelPorCodigo(panelAntes), panelPorCodigo(panelAhora), r => r?.concedida === true))
  }

  const [incluidasAntes, incluidasAhora] = await Promise.all([
    incluidasEnElPlan(anterior.assertNoIncluidaEnElPlan, venueId, codigos),
    incluidasEnElPlan(assertNoIncluidaEnElPlan, venueId, codigos),
  ])
  diferencias.push(
    ...porCodigo('yaIncluida', venueId, enConjunto(incluidasAntes.codigos), enConjunto(incluidasAhora.codigos), r => r === true),
  )
  if (incluidasAntes.codigos.length > 0 && incluidasAhora.codigos.length > 0 && incluidasAntes.tier !== incluidasAhora.tier) {
    diferencias.push({ salida: 'yaIncluida.tier', negocio: venueId, codigo: '—', tipo: 'distinto' })
  }

  const [cuadriculaAntes, cuadriculaAhora] = await Promise.all([anterior.accesoDeLaCuadricula(venueId), getHybridFeatureGrid(venueId)])
  // Por entrada del catálogo (dos entradas podrían compartir código); el código va primero para leerlo.
  const porEntrada = (entradas: { id: string; featureCode: string | null; access: { source: string } }[]) =>
    new Map(entradas.map(e => [`${e.featureCode ?? '—'} [${e.id}]`, e.access] as const))
  diferencias.push(
    ...porCodigo(
      'cuadricula',
      venueId,
      porEntrada(cuadriculaAntes),
      porEntrada(cuadriculaAhora.entries),
      r => r != null && r.source !== 'NONE',
    ),
  )

  return { diferencias, panelOmitido }
}

/** El lote: los mismos negocios de una vez, código por código. */
export async function diferenciasDelLote(venueIds: string[], codigos: readonly string[] = CODIGOS_A_COMPARAR): Promise<Diferencia[]> {
  const diferencias: Diferencia[] = []
  for (const c of codigos) {
    const [antes, ahora] = await Promise.all([anterior.venuesWithFeatureAccess(venueIds, c), venuesWithFeatureAccess(venueIds, c)])
    for (const v of venueIds) diferencias.push(...porConcesion('lote', v, c, antes.has(v), ahora.has(v)))
  }
  return diferencias
}

/** La organización, código por código. */
export async function diferenciasDeLaOrganizacion(
  organizationId: string,
  codigos: readonly string[] = CODIGOS_A_COMPARAR,
): Promise<Diferencia[]> {
  const pares = await Promise.all(
    codigos.map(
      async c =>
        [c, await anterior.organizationHasFeatureAccess(organizationId, c), await organizationHasFeatureAccess(organizationId, c)] as const,
    ),
  )
  return pares.flatMap(([c, antes, ahora]) => porConcesion('organizacion', `org:${organizationId}`, c, antes, ahora))
}
