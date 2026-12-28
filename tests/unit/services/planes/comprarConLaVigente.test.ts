/**
 * Planes editables F2, Task 12a: los caminos de COMPRA suelta y de subir de plan leen la vigente estricta y sin caché.
 *
 * - Subir a Pro con una suelta que la vigente de Pro trae (v3: inventario) la ve como absorbida: no se cobran las dos.
 * - Comprar una suelta que el plan del negocio ya da (con su entrada) se niega.
 * - Con la vigente dañada, el 503 `PLAN_NOT_CONFIGURED` del lector comercial, antes de tocar Stripe.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { definicionV2DePrueba, punteroA } from '@tests/__helpers__/planOfferFixtures'
const mockRepartos = jest.fn()
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  repartosPublicados: (...a: unknown[]) => mockRepartos(...a),
  olvidarRepartos: () => undefined,
}))
const mockEstado = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  createTrialSubscriptions: jest.fn(),
  cancelSubscription: jest.fn(),
  estadoDeLaSuscripcion: (...a: unknown[]) => mockEstado(...a),
  stripeAfirmaQueNoExiste: () => false,
}))
import { funcionesClasicas, REPARTO_V1, type Repartos } from '@/services/access/repartoDePlanes'
import { ofertaRota } from '@/services/billing/planOffer'
import {
  assertNoIncluidaEnElPlan,
  assertSinCobroDobleAlSubir,
  sueltasQueAbsorbeElPlan,
} from '@/services/dashboard/venueFeature.dashboard.service'

const V3: Repartos = {
  vigente: 3,
  versiones: [
    { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
    {
      numero: 3,
      publicadaEn: new Date('2026-11-01T00:00:00Z'),
      ...funcionesClasicas({
        FREE: [],
        PRO: [...REPARTO_V1.PRO.filter(c => c !== 'PROMOTIONS'), 'INVENTORY_TRACKING'],
        PREMIUM: REPARTO_V1.PREMIUM,
      }),
    },
  ],
}
const fila = (code: string, sub: string | null) => ({
  id: `vf_${code}`,
  monthlyPrice: 399,
  stripeSubscriptionId: sub,
  feature: { code, name: code },
})

beforeEach(() => {
  mockRepartos.mockReset().mockResolvedValue(V3)
  mockEstado.mockReset().mockResolvedValue('active')
  prismaMock.capabilityGrant.groupBy.mockResolvedValue([] as never)
  prismaMock.capabilityGrant.findMany.mockResolvedValue([] as never)
  prismaMock.hybridContract.groupBy.mockResolvedValue([] as never)
})

describe('subir de plan con la vigente', () => {
  it('🔴 un Gratis que paga Inventario aparte y sube a Pro (v3): el inventario queda absorbido y se frena el doble cobro', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([fila('INVENTORY_TRACKING', 'sub_inv'), fila('PROMOTIONS', 'sub_promo')] as never)
    expect((await sueltasQueAbsorbeElPlan('venue', 'PRO')).map(s => s.code)).toEqual(['INVENTORY_TRACKING'])
    expect(mockRepartos).toHaveBeenCalledWith({ sinCache: true, estricto: true })
    await expect(assertSinCobroDobleAlSubir('venue', 'PRO')).rejects.toMatchObject({ code: 'PLAN_ABSORBS_ALA_CARTE' })
  })

  it('🔴 con la vigente dañada, 503 antes de consultar Stripe', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([fila('INVENTORY_TRACKING', 'sub_inv')] as never)
    mockRepartos.mockRejectedValue(ofertaRota('ver_rota', 'prueba'))
    await expect(assertSinCobroDobleAlSubir('venue', 'PRO')).rejects.toMatchObject({ statusCode: 503, code: 'PLAN_NOT_CONFIGURED' })
    expect(mockEstado).not.toHaveBeenCalled()
  })
})

describe('comprar una suelta con la vigente', () => {
  it('🔴 lo lee estricto y sin caché: con la vigente dañada, 503', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValue([] as never)
    mockRepartos.mockRejectedValue(ofertaRota('ver_rota', 'prueba'))
    await expect(assertNoIncluidaEnElPlan('venue', ['RESERVATIONS'])).rejects.toMatchObject({
      statusCode: 503,
      code: 'PLAN_NOT_CONFIGURED',
    })
  })

  it('un Pro con Stripe que entró en la v1 conserva PROMOTIONS: no se le vende suelta; uno de la v3, sí', async () => {
    const pro = (entrada: number | null) => [
      {
        active: true,
        suspendedAt: null,
        endDate: null,
        gracePeriodEndsAt: null,
        stripeSubscriptionId: 'sub_pro',
        planOfferVersionNumber: entrada,
        feature: { code: 'PLAN_PRO' },
      },
    ]
    prismaMock.venueFeature.findMany.mockResolvedValue(pro(null) as never)
    await expect(assertNoIncluidaEnElPlan('venue', ['PROMOTIONS'])).rejects.toMatchObject({ code: 'FEATURE_INCLUDED_IN_PLAN' })
    expect(mockRepartos).toHaveBeenCalledWith({ sinCache: true, estricto: true })
    prismaMock.venueFeature.findMany.mockResolvedValue(pro(3) as never)
    await expect(assertNoIncluidaEnElPlan('venue', ['PROMOTIONS'])).resolves.toBeUndefined()
  })
})

// Planes libres B4 (P5): lo que da un plan nuevo son concesiones, no una fila PLAN_*: el plan clásico no lo ve y el 409 decía «FREE».
describe('el nivel que dice el 409 (`details.tier`)', () => {
  const conMarca = (conContratosNuevos: boolean) => prismaMock.venue.findUnique.mockResolvedValue({ conContratosNuevos } as never)
  beforeEach(() => {
    prismaMock.venueFeature.findMany.mockResolvedValue([] as never)
    prismaMock.capabilityGrant.groupBy.mockResolvedValue([{ featureCode: 'LOYALTY_PROGRAM' }] as never)
    const hoy = Date.now()
    prismaMock.contratoLocal.findMany.mockResolvedValue([
      {
        id: 'clocal0000000000000prepago',
        venueId: 'venue',
        tipo: 'PREPAGO',
        prorrogaDe: null,
        planId: 'PRO',
        ofertaNumero: 2,
        featureCodes: ['LOYALTY_PROGRAM'],
        seatCap: null,
        startsAt: new Date(hoy - 864e5),
        endsAt: new Date(hoy + 864e5),
        endedAt: null,
      },
    ] as never)
    prismaMock.hybridContract.findMany.mockResolvedValue([] as never)
    prismaMock.planOfferPointer.findUnique.mockResolvedValue(punteroA('cv2', 2, definicionV2DePrueba()) as never)
    prismaMock.planOfferVersion.findMany.mockResolvedValue([
      { id: 'cv2', number: 2, status: 'PUBLISHED', definition: definicionV2DePrueba() },
    ] as never)
  })

  it('🔴 con un plan nuevo es el de ese plan', async () => {
    conMarca(true)
    await expect(assertNoIncluidaEnElPlan('venue', ['LOYALTY_PROGRAM'])).rejects.toMatchObject({
      code: 'FEATURE_INCLUDED_IN_PLAN',
      details: { featureCodes: ['LOYALTY_PROGRAM'], tier: 'PRO' },
    })
  })

  it('sin la marca de contratos nuevos, el de hoy, y no los lee', async () => {
    conMarca(false)
    await expect(assertNoIncluidaEnElPlan('venue', ['LOYALTY_PROGRAM'])).rejects.toMatchObject({
      code: 'FEATURE_INCLUDED_IN_PLAN',
      details: { featureCodes: ['LOYALTY_PROGRAM'], tier: 'FREE' },
    })
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
    expect(prismaMock.hybridContract.findMany).not.toHaveBeenCalled()
  })

  it('si no hay nada que negar, ni siquiera pregunta por la marca', async () => {
    conMarca(true)
    await expect(assertNoIncluidaEnElPlan('venue', ['INVENTORY_TRACKING'])).resolves.toBeUndefined()
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
  })
})
