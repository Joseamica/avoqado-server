/**
 * Planes editables F2 (Task 9): el ligado de la fila de plan (`entregarSuscripcionDePlan`) decide con qué versión ENTRÓ la
 * suscripción, en cada aviso (también en «mismo vínculo»):
 *  - la metadata `planFeaturesTier` es el tier de la fila → entrada = `planFeaturesVersion` (si cambió, hubo una reentrada);
 *  - no coincide, o falta en un traslado → la vigente al DETECTARLO (nunca la de la fecha del aviso: un aviso viejo que llega primero
 *    daría funciones que nunca se compraron, Codex b23 #5) y un rastro en ActivityLog: el cambio de plan se hizo fuera de Avoqado;
 *  - suscripción nueva sin ninguna de las dos claves → null (= 1). Renovar, recuperar un impago o reactivar no la toca.
 */
const suscripciones = new Map<string, any>()
const mockSubRetrieve = jest.fn()
jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    subscriptions: { create: jest.fn(), retrieve: mockSubRetrieve },
    prices: { list: jest.fn() },
    checkout: { sessions: { retrieve: jest.fn() } },
  })),
)
const vf = { findMany: jest.fn(), updateMany: jest.fn(), create: jest.fn() }
jest.mock('../../../src/utils/prismaClient', () => {
  const db: any = { venueFeature: vf, feature: { findMany: jest.fn() }, venue: { findUnique: jest.fn() } }
  db.$transaction = (cb: (tx: unknown) => unknown) => cb(db)
  db.$queryRaw = jest.fn().mockResolvedValue([{}])
  db.$executeRaw = jest.fn().mockResolvedValue(0)
  return { __esModule: true, default: db }
})
jest.mock('../../../src/services/access/conflictosDeObligacion.service', () => ({
  registrarConflictoDeObligacion: jest.fn().mockResolvedValue('CREADO'),
  avisarConflictoCreado: jest.fn(),
  cerrarConflictoEntregado: jest.fn(),
  cerrarConflictoTerminado: jest.fn(),
}))
const mockRevisarPagadaAparte = jest.fn()
jest.mock('../../../src/services/billing/pagadaAparteQueElPlanDa', () => ({
  detectarPagadaAparteDespues: (...a: unknown[]) => mockRevisarPagadaAparte(...a),
}))
const mockRepartos = jest.fn()
jest.mock('../../../src/services/access/repartosDeLaOferta', () => ({
  ...jest.requireActual('../../../src/services/access/repartosDeLaOferta'),
  repartosPublicados: (...a: unknown[]) => mockRepartos(...a),
}))

import { entregarSuscripcionDePlan } from '../../../src/services/stripe.service'
import prisma from '../../../src/utils/prismaClient'
import { logAction } from '../../../src/services/dashboard/activity-log.service'
import { funcionesClasicas, REPARTO_V1, type Repartos } from '../../../src/services/access/repartoDePlanes'

const LEIDA = new Date('2026-11-20T10:00:00.000Z')
const PRO = { id: 'feat-pro', code: 'PLAN_PRO', monthlyPrice: 999, stripeProductId: null }
const PREMIUM = { id: 'feat-premium', code: 'PLAN_PREMIUM', monthlyPrice: 1999, stripeProductId: null }

/** v2 publicada el 1-oct, v3 el 1-nov y v4 el 1-dic: la vigente es la v4. */
const REPARTOS: Repartos = {
  vigente: 4,
  versiones: [
    { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
    { numero: 2, publicadaEn: new Date('2026-10-01T00:00:00Z'), ...funcionesClasicas(REPARTO_V1) },
    { numero: 3, publicadaEn: new Date('2026-11-01T00:00:00Z'), ...funcionesClasicas(REPARTO_V1) },
    { numero: 4, publicadaEn: new Date('2026-12-01T00:00:00Z'), ...funcionesClasicas(REPARTO_V1) },
  ],
}
const EN_LA_V3 = new Date('2026-11-15T12:00:00Z')

const sub = (tier: 'pro' | 'premium', metadata: Record<string, string>, status = 'active') => ({
  id: 'sub_s',
  status,
  customer: 'cus_1',
  trial_end: null,
  metadata: { venueId: 'v1', ...metadata },
  items: { data: [{ price: { id: `price_${tier}`, lookup_key: `plan_${tier}_monthly`, product: 'prod_x' } }] },
})
const de = (tier: 'PRO' | 'PREMIUM', version: number) => ({ planFeaturesTier: tier, planFeaturesVersion: String(version) })

type Fila = { vinculo: string | null; active: boolean; entrada: number | null }
const conFilas = (filas: Partial<Record<'PRO' | 'PREMIUM', Fila>>) =>
  vf.findMany.mockResolvedValue(
    Object.entries(filas).map(([t, f]) => ({
      id: t === 'PRO' ? 'vf-pro' : 'vf-premium',
      featureId: t === 'PRO' ? 'feat-pro' : 'feat-premium',
      active: f!.active,
      stripeSubscriptionId: f!.vinculo,
      planOfferVersionNumber: f!.entrada,
      suspendedAt: null,
      gracePeriodEndsAt: null,
      paymentFailureCount: 0,
      endDate: null,
      updatedAt: LEIDA,
    })),
  )
const escritura = (id: string) => vf.updateMany.mock.calls.find(c => c[0].where.id === id)?.[0]?.data
const creada = () => vf.create.mock.calls[0]?.[0]?.data
const entregar = (fechaDelAviso?: Date) =>
  entregarSuscripcionDePlan({ venueId: 'v1', subscriptionId: 'sub_s', detectedBy: 'prueba', ...(fechaDelAviso ? { fechaDelAviso } : {}) })

beforeEach(() => {
  jest.clearAllMocks()
  suscripciones.clear()
  process.env.STRIPE_SECRET_KEY = 'sk_test_x'
  ;(prisma.feature.findMany as jest.Mock).mockResolvedValue([PRO, PREMIUM])
  ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ stripeCustomerId: 'cus_1' })
  vf.findMany.mockResolvedValue([])
  vf.updateMany.mockResolvedValue({ count: 1 })
  vf.create.mockResolvedValue({})
  mockRepartos.mockResolvedValue(REPARTOS)
  mockSubRetrieve.mockImplementation(async (id: string) => suscripciones.get(id))
})
const conSuscripcion = (s: ReturnType<typeof sub>) => suscripciones.set(s.id, s)

describe('suscripción nueva', () => {
  it('🔴 conversión de demo: aceptada en v3, se publica v4 antes del checkout → la fila queda en 3 (nunca se relee la vigente)', async () => {
    conSuscripcion(sub('pro', { ...de('PRO', 3), planOfferVersion: '3', planAcceptanceId: 'acc_1' }))

    await entregar(new Date('2026-12-02T00:00:00Z'))

    expect(creada()).toMatchObject({ featureId: 'feat-pro', stripeSubscriptionId: 'sub_s', planOfferVersionNumber: 3 })
    expect(mockRepartos).not.toHaveBeenCalled()
  })

  it('🔴 aviso de una suscripción vieja sin las claves → null, nunca NaN; con una versión rota, también null', async () => {
    conSuscripcion(sub('pro', {}))
    await entregar()
    expect(creada().planOfferVersionNumber).toBeNull()

    jest.clearAllMocks()
    mockSubRetrieve.mockImplementation(async (id: string) => suscripciones.get(id))
    conSuscripcion(sub('pro', { planFeaturesTier: 'PRO', planFeaturesVersion: 'NaN' }))
    await entregar()
    expect(creada().planOfferVersionNumber).toBeNull()
  })

  it('reemplaza la entrada que se quedó en la fila de una suscripción anterior (otro vínculo terminado)', async () => {
    conFilas({ PRO: { vinculo: null, active: false, entrada: 2 } })
    conSuscripcion(sub('pro', de('PRO', 4)))

    await entregar()

    expect(escritura('vf-pro')).toMatchObject({ stripeSubscriptionId: 'sub_s', planOfferVersionNumber: 4 })
  })
})

describe('cambio de plan (traslado de la misma suscripción a la fila del otro tier)', () => {
  it('🔴 Pro→Premium pedido en v3, publicada la v4 y el aviso llega tarde → la fila Premium queda en 3', async () => {
    conFilas({ PRO: { vinculo: 'sub_s', active: true, entrada: 1 } })
    conSuscripcion(sub('premium', de('PREMIUM', 3)))

    await entregar(new Date('2026-12-05T00:00:00Z'))

    expect(creada()).toMatchObject({ featureId: 'feat-premium', stripeSubscriptionId: 'sub_s', planOfferVersionNumber: 3 })
    expect(escritura('vf-pro')).toMatchObject({ stripeSubscriptionId: null })
    expect(logAction).not.toHaveBeenCalled()
  })

  it('🔴 Pro→Premium hecho a MANO en Stripe (metadata de Pro v1) con la v3 vigente al detectarlo → la fila Premium queda en 3, con su rastro', async () => {
    mockRepartos.mockResolvedValue({ ...REPARTOS, vigente: 3, versiones: REPARTOS.versiones.slice(0, 3) })
    conFilas({ PRO: { vinculo: 'sub_s', active: true, entrada: 1 } })
    conSuscripcion(sub('premium', de('PRO', 1)))

    await entregar(EN_LA_V3)

    expect(creada()).toMatchObject({ featureId: 'feat-premium', planOfferVersionNumber: 3 })
    expect(mockRepartos).toHaveBeenCalledWith({ sinCache: true })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'PLAN_CHANGED_OUTSIDE_AVOQADO',
        venueId: 'v1',
        data: expect.objectContaining({ subscriptionId: 'sub_s', tier: 'PREMIUM', entrada: 3 }),
      }),
    )
  })

  it('🔴 Codex b23 #5: un aviso VIEJO (fecha de la v2) que llega primero y ve el Premium hecho a mano entra con la vigente al detectarlo (4), nunca con la de su fecha', async () => {
    conFilas({ PRO: { vinculo: 'sub_s', active: true, entrada: 1 } })
    conSuscripcion(sub('premium', de('PRO', 1)))

    await entregar(new Date('2026-10-15T00:00:00Z'))

    expect(creada()).toMatchObject({ featureId: 'feat-premium', planOfferVersionNumber: 4 })
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ tier: 'PREMIUM', entrada: 4 }) }))
  })

  it('sin aviso de Stripe (conciliación), el traslado sin las claves entra con la vigente al detectarlo', async () => {
    conFilas({ PRO: { vinculo: 'sub_s', active: true, entrada: 1 } })
    conSuscripcion(sub('premium', {}))

    await entregar()

    expect(creada()).toMatchObject({ featureId: 'feat-premium', planOfferVersionNumber: 4 })
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'PLAN_CHANGED_OUTSIDE_AVOQADO' }))
  })

  it('🔴 Pro v1 → Premium v3 → Pro v4 con los avisos fuera de orden: el aviso viejo de Premium llega al final y la fila Pro queda en 4', async () => {
    // Ya se procesó el traslado a Premium; la suscripción hoy vende Pro con la metadata del último cambio (Pro, v4).
    conFilas({ PRO: { vinculo: null, active: false, entrada: 1 }, PREMIUM: { vinculo: 'sub_s', active: true, entrada: 3 } })
    conSuscripcion(sub('pro', de('PRO', 4)))

    await entregar(new Date('2026-11-10T00:00:00Z'))

    expect(escritura('vf-pro')).toMatchObject({ stripeSubscriptionId: 'sub_s', planOfferVersionNumber: 4 })
    expect(escritura('vf-premium')).toMatchObject({ stripeSubscriptionId: null })
    expect(logAction).not.toHaveBeenCalled()
  })
})

describe('misma suscripción, mismo plan (APLICAR_ESTADO)', () => {
  it('🔴 el aviso repetido del cambio hecho a mano no la cambia ni deja otro rastro', async () => {
    conFilas({ PREMIUM: { vinculo: 'sub_s', active: true, entrada: 3 } })
    conSuscripcion(sub('premium', de('PRO', 1)))

    await entregar(new Date('2026-12-10T00:00:00Z'))

    expect(escritura('vf-premium')).not.toHaveProperty('planOfferVersionNumber')
    expect(logAction).not.toHaveBeenCalled()
  })

  it.each([
    ['renovación', 'active'],
    ['impago recuperado', 'active'],
    ['reactivación', 'trialing'],
  ])('🔴 %s del mismo plan no la toca', async (_caso, status) => {
    conFilas({ PRO: { vinculo: 'sub_s', active: false, entrada: 2 } })
    conSuscripcion(sub('pro', de('PRO', 2), status))

    await entregar()

    expect(escritura('vf-pro')).toMatchObject({ active: true })
    expect(escritura('vf-pro')).not.toHaveProperty('planOfferVersionNumber')
  })

  it('una suscripción vieja sin las claves en el mismo plan no la toca', async () => {
    conFilas({ PRO: { vinculo: 'sub_s', active: false, entrada: null } })
    conSuscripcion(sub('pro', {}))

    await entregar()

    expect(escritura('vf-pro')).not.toHaveProperty('planOfferVersionNumber')
  })

  it('la metadata de su tier trae otra versión (hubo una reentrada) → la reemplaza aunque el estado no conceda nada', async () => {
    conFilas({ PRO: { vinculo: 'sub_s', active: true, entrada: 1 } })
    conSuscripcion(sub('pro', de('PRO', 4), 'past_due'))

    await entregar()

    expect(escritura('vf-pro')).toEqual({ planOfferVersionNumber: 4 })
  })
})

describe('la red al final (Task 23b)', () => {
  it('🔴 tras confirmar la concesión revisa, en segundo plano, si el negocio paga aparte algo que su plan ya da', async () => {
    conSuscripcion(sub('pro', de('PRO', 2)))

    await expect(entregar()).resolves.toMatchObject({ featureCode: 'PLAN_PRO' })

    expect(mockRevisarPagadaAparte).toHaveBeenCalledWith('v1', 'prueba')
  })

  it('si no concedió nada (la suscripción es de otro negocio), no revisa', async () => {
    conSuscripcion({ ...sub('pro', {}), metadata: { venueId: 'otro' } })

    await expect(entregar()).resolves.toBeNull()

    expect(mockRevisarPagadaAparte).not.toHaveBeenCalled()
  })
})
