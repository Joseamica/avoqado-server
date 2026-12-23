/**
 * Planes libres C1 (r7 #2): un plan v2 vivo es un plan. Un contrato híbrido con `planId` y sin `planTier` se proyecta como la línea
 * de un plan por su id (`ProyeccionDeCompra`); el Básico de hoy (sin `planId` ni `planTier`) sigue siendo PAQUETE, y un contrato
 * clásico con tier sigue como hoy. Con `planId`, aunque lleve un tier, es el plan v2 (E2, menor #5 de su revisión).
 */
import { prismaMock } from '../../../__helpers__/setup'

const mockRetrieve = jest.fn()
const mockList = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  stripe: {
    subscriptionSchedules: { retrieve: jest.fn() },
    subscriptions: { retrieve: (...a: unknown[]) => mockRetrieve(...a), list: (...a: unknown[]) => mockList(...a) },
  },
}))
jest.mock('stripe')

import { inventarioDeObligaciones } from '@/services/access/inventarioDeObligaciones'

const paginado = (subs: unknown[]) => ({
  autoPagingEach: async (cb: (s: any) => unknown) => {
    for (const s of subs) if ((await cb(s)) === false) return
  },
})
const compra = (contrato: Record<string, unknown>) => ({
  id: 'purchase',
  stripeSubscriptionId: 'sub_h',
  stripeCustomerId: 'cus_1',
  operations: [],
  contracts: [
    {
      stripeItemId: 'si_h',
      pendingEffectiveAt: null,
      createdAt: new Date('2026-12-01T00:00:00Z'),
      publication: { stripePriceId: 'price_h', stripeRenewalPriceId: null },
      ...contrato,
    },
  ],
})
const suscripcion = {
  id: 'sub_h',
  status: 'active',
  customer: 'cus_1',
  items: { data: [{ id: 'si_h', quantity: 1, price: { id: 'price_h', product: 'prod_h', lookup_key: null } }] },
}

beforeEach(() => {
  mockRetrieve.mockReset().mockResolvedValue(suscripcion)
  mockList.mockReset().mockReturnValue(paginado([suscripcion]))
  prismaMock.venue.findUnique.mockResolvedValue({ stripeCustomerId: 'cus_1' } as never)
  prismaMock.venueFeature.findMany.mockResolvedValue([] as never)
  prismaMock.billingObligationConflict.findMany.mockResolvedValue([] as never)
  prismaMock.feature.findMany.mockResolvedValue([{ code: 'PLAN_PRO', stripeProductId: 'prod_pro' }] as never)
})

describe('inventarioDeObligaciones · plan v2 (C1, r7 #2)', () => {
  it('un contrato híbrido con planId y sin planTier se proyecta PLAN sin tier; el Básico de hoy (planId nulo) sigue PAQUETE', async () => {
    prismaMock.hybridPurchase.findMany.mockResolvedValue([
      compra({ featureCodes: ['CFDI', 'INVENTORY_TRACKING'], planTier: null, planId: 'CRECE' }),
    ] as never)
    const v2 = await inventarioDeObligaciones('cven1')
    expect(v2.vivas).toEqual([
      {
        subscriptionId: 'sub_h',
        proyecciones: [{ tipo: 'PLAN', tier: null, planId: 'CRECE', featureCodes: ['CFDI', 'INVENTORY_TRACKING'] }],
      },
    ])
    // El select trae el planId del contrato (sin él, el plan v2 caería a PAQUETE).
    expect(prismaMock.hybridPurchase.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          contracts: expect.objectContaining({ select: expect.objectContaining({ planId: true }) }),
        }),
      }),
    )

    prismaMock.hybridPurchase.findMany.mockResolvedValue([compra({ featureCodes: ['CFDI'], planTier: null, planId: null })] as never)
    expect((await inventarioDeObligaciones('cven1')).vivas[0].proyecciones).toEqual([{ tipo: 'PAQUETE', featureCodes: ['CFDI'] }])
  })

  it('regresión: un contrato clásico (planTier PRO, sin planId) sigue como hoy', async () => {
    prismaMock.hybridPurchase.findMany.mockResolvedValue([compra({ featureCodes: ['CFDI'], planTier: 'PRO', planId: null })] as never)
    expect((await inventarioDeObligaciones('cven1')).vivas[0].proyecciones).toEqual([{ tipo: 'PLAN', tier: 'PRO', featureCodes: ['CFDI'] }])
  })

  it('E2 menor #5: un contrato con planId es el plan v2 por su id aunque además lleve un tier (como loQueDaElContrato)', async () => {
    prismaMock.hybridPurchase.findMany.mockResolvedValue([compra({ featureCodes: ['CFDI'], planTier: 'PRO', planId: 'PRO' })] as never)
    expect((await inventarioDeObligaciones('cven1')).vivas[0].proyecciones).toEqual([
      { tipo: 'PLAN', tier: null, planId: 'PRO', featureCodes: ['CFDI'] },
    ])
  })
})
