/**
 * Versiones de la oferta de planes para las pruebas (planes editables, B1).
 *
 * Se escriben a mano, sin pasar por `planOffer.ts`: así una prueba del respaldo o del cálculo del bruto no puede
 * pasar sólo porque el fixture y el código comparten el mismo error.
 */

import { firmarCotizacion, type CotizacionFirmable } from '@/services/billing/comprobanteDeCotizacion'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import type { PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import type { EntradaDelPlanV2, PlanOfferInputV2 } from '@/services/billing/problemasDeLaOfertaV2'

type Ranura = 'PRO:monthly' | 'PRO:annual' | 'PREMIUM:monthly' | 'PREMIUM:annual'

/** Las bases de hoy, sin IVA, en centavos (las de `planPricing.constants.ts`). */
const NETO_DE_HOY: Record<Ranura, number> = {
  'PRO:monthly': 99900,
  'PRO:annual': 999000,
  'PREMIUM:monthly': 169900,
  'PREMIUM:annual': 1699000,
}

const bruto = (netCents: number) => Math.round((netCents * 116) / 100)

export interface OpcionesDeLaDefinicion {
  /** `stripePriceId` por ranura; lo que falte queda `null`. */
  ids?: Partial<Record<Ranura, string | null>>
  /** Otro neto por ranura; el bruto se recalcula. */
  netos?: Partial<Record<Ranura, number>>
  nombres?: Partial<Record<'FREE' | 'PRO' | 'PREMIUM', string>>
  productos?: Partial<Record<'PRO' | 'PREMIUM', string | null>>
  /** Cambios por plan (en venta, tarjeta, días de prueba); lo demás queda como hoy. */
  planes?: Partial<Record<'PRO' | 'PREMIUM', Partial<{ onSale: boolean; requiresCard: boolean; trialDays: number }>>>
}

/** Una definición guardada válida: lo de hoy (Gratis / Pro / Premium, con tarjeta, 30 días) con los cambios pedidos. */
export function definicionDePrueba(opciones: OpcionesDeLaDefinicion = {}) {
  const { ids = {}, netos = {}, nombres = {}, productos = {}, planes = {} } = opciones
  const precio = (ranura: Ranura) => {
    const netCents = netos[ranura] ?? NETO_DE_HOY[ranura]
    return { netCents, grossCents: bruto(netCents), stripePriceId: ids[ranura] ?? null }
  }
  const plan = (tier: 'PRO' | 'PREMIUM', nombre: string) => ({
    displayName: nombres[tier] ?? nombre,
    onSale: true,
    requiresCard: true,
    trialDays: 30,
    ...planes[tier],
    monthly: precio(`${tier}:monthly`),
    annual: precio(`${tier}:annual`),
    stripeProductName: productos[tier] ?? null,
  })
  return {
    schemaVersion: 1 as const,
    FREE: { displayName: nombres.FREE ?? 'Gratis' },
    PRO: plan('PRO', 'Pro'),
    PREMIUM: plan('PREMIUM', 'Premium'),
  }
}

/**
 * Un comprobante firmado de verdad (con el `firmarCotizacion` real). Por default: Pro mensual de la v2, $79,900 + IVA
 * (92684 con IVA), la prueba de 14 días desde `emitido` (primer cobro $0 hoy). `emitido` = la hora de emisión (default, ahora).
 */
export function comprobanteDePrueba(c: Partial<CotizacionFirmable> & { alcance: string }, emitido?: Date): string {
  const emision = emitido ?? new Date()
  return firmarCotizacion(
    {
      versionNumber: 2,
      tier: 'PRO',
      interval: 'monthly',
      firstChargeCents: 0,
      precioCents: 92684,
      trialEndsAt: new Date(emision.getTime() + 14 * 86_400_000),
      ...c,
    },
    emision,
  )
}

/** Los cuatro `priceId` de una versión: `price_<prefijo>_pro_m`, `…_pro_a`, `…_premium_m`, `…_premium_a`. */
export function idsDeLaVersion(prefijo: string): Record<Ranura, string> {
  return {
    'PRO:monthly': `price_${prefijo}_pro_m`,
    'PRO:annual': `price_${prefijo}_pro_a`,
    'PREMIUM:monthly': `price_${prefijo}_premium_m`,
    'PREMIUM:annual': `price_${prefijo}_premium_a`,
  }
}

/** Lo que devuelve `planOfferPointer.findUnique` con una versión vigente (publicada). */
export function punteroA(versionId: string, number: number, definition: unknown) {
  return {
    id: 'vigente',
    currentVersionId: versionId,
    pendingVersionId: null,
    revision: number,
    currentVersion: { id: versionId, number, status: 'PUBLISHED', definition },
  }
}

/** La v1 sembrada: lo de hoy con los cuatro precios de las llaves (`price_v1_*`). */
export function versionUno() {
  return definicionDePrueba({ ids: idsDeLaVersion('v1') })
}

/**
 * Una definición v2 guardada válida (Planes libres): Gratis, un plan nuevo `BASICO_2` entre Gratis y Pro (3 usuarios, sin tarjeta,
 * $499 + IVA al mes), Pro y Premium con lo de hoy y los precios `price_v2_*`. Escrita a mano, como `definicionDePrueba`.
 */
export function definicionV2DePrueba(): PlanOfferDefinitionV2 {
  const precio = (netCents: number, stripePriceId: string) => ({ netCents, grossCents: bruto(netCents), stripePriceId })
  const ids = idsDeLaVersion('v2')
  const pagado = (tier: 'PRO' | 'PREMIUM', displayName: string, rango: number) => ({
    id: tier,
    displayName,
    rango,
    estado: 'EN_VENTA' as const,
    features: [...REPARTO_V1[tier]],
    usuarios: null,
    monthly: precio(NETO_DE_HOY[`${tier}:monthly`], ids[`${tier}:monthly`]),
    annual: precio(NETO_DE_HOY[`${tier}:annual`], ids[`${tier}:annual`]),
    requiresCard: true,
    trialDays: 30,
    stripeProductName: null,
  })
  return {
    schemaVersion: 2 as const,
    planes: [
      { id: 'FREE', displayName: 'Gratis', rango: 0, estado: 'EN_VENTA' as const, features: [] as string[], usuarios: 2 },
      {
        id: 'BASICO_2',
        displayName: 'Básico',
        rango: 1,
        estado: 'EN_VENTA' as const,
        features: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
        usuarios: 3,
        monthly: precio(49900, 'price_v2_basico_2_m'),
        annual: precio(499000, 'price_v2_basico_2_a'),
        requiresCard: false,
        trialDays: 30,
        stripeProductName: 'Plan Avoqado Básico',
      },
      pagado('PRO', 'Pro', 2),
      pagado('PREMIUM', 'Premium', 3),
    ],
  }
}

/**
 * La entrada del editor v2 que corresponde a `definicionV2DePrueba` (netos sin IVA, sin `priceId`). Escrita a mano: con ella,
 * `problemasDeLaOfertaV2` no encuentra nada y `definicionDesdeEntradaV2` arma la misma definición.
 */
export function entradaV2Valida(): PlanOfferInputV2 {
  const pagado = (tier: 'PRO' | 'PREMIUM', displayName: string, rango: number): EntradaDelPlanV2 => ({
    id: tier,
    displayName,
    rango,
    estado: 'EN_VENTA',
    features: [...REPARTO_V1[tier]],
    usuarios: null,
    monthlyNetCents: NETO_DE_HOY[`${tier}:monthly`],
    annualNetCents: NETO_DE_HOY[`${tier}:annual`],
    requiresCard: true,
    trialDays: 30,
  })
  return {
    schemaVersion: 2,
    planes: [
      { id: 'FREE', displayName: 'Gratis', rango: 0, estado: 'EN_VENTA', features: [], usuarios: 2 },
      {
        id: 'BASICO_2',
        displayName: 'Básico',
        rango: 1,
        estado: 'EN_VENTA',
        features: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
        usuarios: 3,
        monthlyNetCents: 49900,
        annualNetCents: 499000,
        requiresCard: false,
        trialDays: 30,
      },
      pagado('PRO', 'Pro', 2),
      pagado('PREMIUM', 'Premium', 3),
    ],
  }
}

const conPlanCambiado = (id: string, cambio: (p: EntradaDelPlanV2) => EntradaDelPlanV2): PlanOfferInputV2 => {
  const e = entradaV2Valida()
  return { ...e, planes: e.planes.map(p => (p.id === id ? cambio(p) : p)) }
}
/** `entradaV2Valida` sin ese plan. */
export const sinPlan = (id: string): PlanOfferInputV2 => {
  const e = entradaV2Valida()
  return { ...e, planes: e.planes.filter(p => p.id !== id) }
}
/** `entradaV2Valida` con un campo de un plan cambiado. */
export const conCampo = <K extends keyof EntradaDelPlanV2>(id: string, campo: K, valor: EntradaDelPlanV2[K]) =>
  conPlanCambiado(id, p => ({ ...p, [campo]: valor }))
export const conId = (id: string, nuevo: string) => conCampo(id, 'id', nuevo)
/** `entradaV2Valida` con estas funciones AGREGADAS al plan. */
export const conFunciones = (id: string, codes: string[]) => conPlanCambiado(id, p => ({ ...p, features: [...p.features, ...codes] }))
export const sinFuncion = (id: string, code: string) => conPlanCambiado(id, p => ({ ...p, features: p.features.filter(c => c !== code) }))

// ---------------------------------------------------------------------------------------------------------------------
// El sembrado de la v1 (Task 3)
// ---------------------------------------------------------------------------------------------------------------------

/** Un precio de Stripe de llave de plan, como lo devuelve `prices.list`. */
export function precioDeStripe(id: string, product: string, unitAmount: number, interval: 'month' | 'year', extra: object = {}) {
  return {
    id,
    object: 'price',
    product,
    unit_amount: unitAmount,
    currency: 'mxn',
    tax_behavior: 'inclusive',
    active: true,
    lookup_key: null as string | null,
    recurring: { interval, interval_count: 1 },
    ...extra,
  }
}

/** La definición de la lista híbrida de un plan a `price` pesos con IVA al mes (la de `seedPlanList`). */
export function definicionDeLaListaDelPlan(tier: 'PRO' | 'PREMIUM', price: number) {
  return {
    schemaVersion: 1,
    kind: 'PLAN',
    planTier: tier,
    terms: { currency: 'MXN', interval: 'MONTHLY', price, taxIncluded: true, promotionCycles: null, renewal: { kind: 'SAME_PRICE' } },
  }
}

/**
 * Lo que Stripe y la base tienen hoy cuando la v1 se puede sembrar (el caso CREATE): las cuatro llaves en el producto de su
 * plan, con el monto de hoy, y las dos listas `PLAN:*` en venta a su precio. Escrito a mano (no desde las constantes).
 */
export function escenarioDelSembrado() {
  return {
    features: [
      { code: 'PLAN_PRO', active: true, stripeProductId: 'prod_pro' },
      { code: 'PLAN_PREMIUM', active: true, stripeProductId: 'prod_premium' },
    ],
    precios: {
      plan_pro_monthly: precioDeStripe('price_key_pro_m', 'prod_pro', 115884, 'month', { lookup_key: 'plan_pro_monthly' }),
      plan_pro_annual: precioDeStripe('price_key_pro_a', 'prod_pro', 1158840, 'year', { lookup_key: 'plan_pro_annual' }),
      plan_premium_monthly: precioDeStripe('price_key_premium_m', 'prod_premium', 197084, 'month', { lookup_key: 'plan_premium_monthly' }),
      plan_premium_annual: precioDeStripe('price_key_premium_a', 'prod_premium', 1970840, 'year', { lookup_key: 'plan_premium_annual' }),
    } as Record<string, ReturnType<typeof precioDeStripe> | undefined>,
    listas: [
      { id: 'list_pro', listProductKey: 'PLAN:PRO', status: 'ACTIVE', currentPublicationId: 'pub_pro', pendingPublicationId: null },
      {
        id: 'list_premium',
        listProductKey: 'PLAN:PREMIUM',
        status: 'ACTIVE',
        currentPublicationId: 'pub_premium',
        pendingPublicationId: null,
      },
    ] as Array<{
      id: string
      listProductKey: string
      status: string
      currentPublicationId: string | null
      pendingPublicationId: string | null
    }>,
    publicaciones: [
      { id: 'pub_pro', definition: definicionDeLaListaDelPlan('PRO', 1158.84) },
      { id: 'pub_premium', definition: definicionDeLaListaDelPlan('PREMIUM', 1970.84) },
    ] as Array<{ id: string; definition: unknown }>,
    nombres: { prod_pro: 'Plan Avoqado Pro', prod_premium: 'Plan Avoqado Premium' } as Record<string, string>,
  }
}

export type EscenarioDelSembrado = ReturnType<typeof escenarioDelSembrado>

/**
 * Monta el escenario sobre el `prismaMock` y los `jest.fn` de Stripe de la prueba. `prices.list` contesta por la llave pedida;
 * `subscriptions.list`, sin suscripciones.
 */
export function montarEscenarioDelSembrado(
  e: EscenarioDelSembrado,
  mocks: { prisma: any; pricesList: jest.Mock; productsRetrieve: jest.Mock; subscriptionsList: jest.Mock },
) {
  mocks.prisma.planOfferPointer.findUnique.mockReset().mockResolvedValue(null)
  mocks.prisma.feature.findMany.mockReset().mockResolvedValue(e.features)
  mocks.prisma.hybridCampaign.findMany.mockReset().mockResolvedValue(e.listas)
  mocks.prisma.hybridOfferPublication.findMany
    .mockReset()
    .mockImplementation(async (args: { where: { id: { in: string[] } } }) => e.publicaciones.filter(p => args.where.id.in.includes(p.id)))
  mocks.prisma.planOfferVersion.create.mockReset().mockResolvedValue({ id: 'cv1' })
  mocks.prisma.planOfferPointer.upsert.mockReset().mockResolvedValue({ id: 'vigente' })
  mocks.prisma.activityLog.create.mockReset().mockResolvedValue({ id: 'log1' })
  mocks.pricesList.mockReset().mockImplementation(async (params: { lookup_keys: string[] }) => {
    const precio = e.precios[params.lookup_keys[0]]
    return { object: 'list', data: precio ? [precio] : [], has_more: false }
  })
  mocks.productsRetrieve.mockReset().mockImplementation(async (id: string) => ({ id, name: e.nombres[id] ?? null }))
  mocks.subscriptionsList.mockReset().mockResolvedValue({ object: 'list', data: [], has_more: false })
}
