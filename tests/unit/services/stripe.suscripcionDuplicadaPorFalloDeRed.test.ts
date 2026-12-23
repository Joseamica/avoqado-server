/**
 * 🔴 AUDITORÍA 11ª (Codex gpt-6-astra xhigh, 19-sep) — P1 PREEXISTENTE: un fallo de RED podía
 * crear una SEGUNDA suscripción capaz de cobrar.
 *
 * `createTrialSubscriptions` consulta la suscripción que ya tiene guardada y, si la consulta
 * falla, el `catch` —que no capturaba el error ni lo miraba— asumía «no existe en Stripe» y
 * creaba otra. Después el `upsert` sustituía el `stripeSubscriptionId` local por el nuevo: la
 * anterior quedaba viva en Stripe, cobrando, y sin que nada local la apuntara.
 *
 * Un `StripeConnectionError` o un 500 son exactamente eso: «no pude consultarla», NO «no existe».
 * Sólo `resource_missing` (404) afirma que la suscripción no está.
 */
const mockSubRetrieve = jest.fn()
const mockSubCreate = jest.fn()
// Estas pruebas cubren la compra con la venta suelta ABIERTA.
jest.mock('../../../src/services/access/ventaSuelta', () => ({ ventaSueltaAbierta: () => true }))
jest.mock('stripe', () => {
  return jest.fn().mockImplementation(() => ({
    subscriptions: { retrieve: mockSubRetrieve, create: mockSubCreate },
    invoices: { pay: jest.fn() },
  }))
})
jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn() },
    feature: { findMany: jest.fn() },
    venueFeature: {
      findUnique: jest.fn(),
      // El vínculo ya no se escribe con `upsert` incondicional sino con CAS (Codex, 21-sep, #2).
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
    },
    // La compra va dentro de una transacción con candado (Codex, 21-sep, ronda 4).
    $queryRaw: () => Promise.resolve([{ tomado: true }]),
    $executeRaw: () => Promise.resolve(0),
    $transaction: (fn: (tx: unknown) => unknown) => fn(jest.requireMock('../../../src/utils/prismaClient').default),
  },
}))
// Planes editables F2 (Task 9): la compra sin comprobante lee la vigente directo al crear (aquí, la v1).
jest.mock('../../../src/services/access/repartosDeLaOferta', () => ({
  ...jest.requireActual('../../../src/services/access/repartosDeLaOferta'),
  repartosPublicados: jest.fn(async () => ({ vigente: 1, versiones: [] })),
}))
jest.mock('../../../src/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import { createTrialSubscriptions } from '../../../src/services/stripe.service'
import prisma from '../../../src/utils/prismaClient'

const errorDeRed = () => Object.assign(new Error('Connection to Stripe failed'), { type: 'StripeConnectionError' })
const noExiste = () =>
  Object.assign(new Error('No such subscription: sub_vieja'), {
    type: 'StripeInvalidRequestError',
    code: 'resource_missing',
    statusCode: 404,
  })

beforeEach(() => {
  jest.clearAllMocks()
  process.env.STRIPE_SECRET_KEY = 'sk_test_x'
  ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ name: 'Cafe', slug: 'cafe' })
  ;(prisma.feature.findMany as jest.Mock).mockResolvedValue([
    { id: 'feat-pro', code: 'PLAN_PRO', name: 'Pro', stripePriceId: 'price_pro', monthlyPrice: 999 },
  ])
  // El venue YA tiene una suscripción guardada: es el escenario del defecto.
  ;(prisma.venueFeature.findUnique as jest.Mock).mockResolvedValue({ id: 'vf1', stripeSubscriptionId: 'sub_vieja' })
  mockSubCreate.mockResolvedValue({ id: 'sub_nueva', status: 'trialing', items: { data: [{ price: { id: 'price_pro' } }] } })
})

describe('🔴 11ª auditoría: «no pude consultarla» NO es «no existe»', () => {
  it('con un fallo de RED al consultar la suscripción existente, NO crea otra', async () => {
    mockSubRetrieve.mockRejectedValue(errorDeRed())

    // El fallo se REPORTA a quien llamó (el feature queda sin suscripción y alguien reintenta),
    // en vez de resolverse en silencio creando otra.
    await expect(createTrialSubscriptions('cus_1', 'v1', ['PLAN_PRO'])).rejects.toThrow(/Failed to create 1 subscription/)

    // Crear otra dejaría DOS suscripciones vivas en Stripe cobrándole al mismo negocio,
    // y el registro local apuntando sólo a la nueva.
    expect(mockSubCreate).not.toHaveBeenCalled()
  })

  it('con un 500 de Stripe tampoco crea otra', async () => {
    mockSubRetrieve.mockRejectedValue(Object.assign(new Error('boom'), { type: 'StripeAPIError', statusCode: 500 }))

    await expect(createTrialSubscriptions('cus_1', 'v1', ['PLAN_PRO'])).rejects.toThrow(/Failed to create 1 subscription/)

    expect(mockSubCreate).not.toHaveBeenCalled()
  })

  it('con `resource_missing` SÍ crea una nueva: ahí la suscripción de verdad no está', async () => {
    mockSubRetrieve.mockRejectedValue(noExiste())

    await createTrialSubscriptions('cus_1', 'v1', ['PLAN_PRO'])

    expect(mockSubCreate).toHaveBeenCalledTimes(1)
    // Planes editables F2 (Task 9): un PLAN que entra por aquí también recuerda con qué versión entró (la vigente).
    expect(mockSubCreate.mock.calls[0][0].metadata).toMatchObject({ planFeaturesVersion: '1', planFeaturesTier: 'PRO' })
  })
})
