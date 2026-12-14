/**
 * D8 (parada 3, «A» del founder, 14-dic): antes de dar cobertura local (cortesía, prueba, alargarla), lo que Stripe todavía puede
 * cobrarle a ese negocio. La orquestación (candado primero, antes de las filas) está en cortesia/pruebaLocal.service.test.ts; contra
 * Postgres, en cortesia.integration y pruebaLocal.integration.
 */
import { prismaMock } from '@tests/__helpers__/setup'

const mockList = jest.fn()
const mockExpire = jest.fn()
const mockRetrieve = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  stripe: {
    checkout: {
      sessions: {
        list: (...a: unknown[]) => mockList(...a),
        expire: (...a: unknown[]) => mockExpire(...a),
        retrieve: (...a: unknown[]) => mockRetrieve(...a),
      },
    },
  },
}))
jest.mock('stripe')
const mockInventario = jest.fn()
jest.mock('@/services/access/inventarioDeObligaciones', () => ({ inventarioDeObligaciones: (...a: unknown[]) => mockInventario(...a) }))

import AppError from '@/errors/AppError'
import { exigirQueStripeNoCobreUnPlan } from '@/services/planesLibres/sinPlanQueStripeCobre'

const V = 'cvenue000000000000000000a'
const tx = prismaMock as never
const sinNada = { vivas: [], detalle: {}, conCambiosProgramados: [] }
const sesion = (id: string, metadata: Record<string, string>) => ({ id, metadata })

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.hybridPurchase.findFirst.mockResolvedValue(null)
  prismaMock.venue.findUnique.mockResolvedValue({ stripeCustomerId: 'cus_1', organization: null } as never)
  mockList.mockResolvedValue({ data: [], has_more: false })
  mockExpire.mockResolvedValue({ status: 'expired' })
  mockInventario.mockResolvedValue(sinNada)
})

const rechaza = (code: string, statusCode = 409) => expect(exigirQueStripeNoCobreUnPlan(tx, V)).rejects.toMatchObject({ statusCode, code })

describe('exigirQueStripeNoCobreUnPlan', () => {
  it('nada que Stripe pueda cobrar → pasa (con un tiempo límite para las lecturas)', async () => {
    await expect(exigirQueStripeNoCobreUnPlan(tx, V)).resolves.toBeUndefined()
    expect(mockList).toHaveBeenCalledWith({ customer: 'cus_1', status: 'open', limit: 100 }, expect.anything())
    expect(mockInventario).toHaveBeenCalledWith(V, { limite: expect.any(Number) })
  })

  it('sin cliente de Stripe no lista compras (no crea uno) y aun así revisa lo ligado al negocio', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ stripeCustomerId: null, organization: null } as never)
    await expect(exigirQueStripeNoCobreUnPlan(tx, V)).resolves.toBeUndefined()
    expect(mockList).not.toHaveBeenCalled()
    expect(mockInventario).toHaveBeenCalled()
  })

  it('🔴 una compra de PLAN abierta se expira; la de una función suelta se deja', async () => {
    mockList.mockResolvedValue({
      data: [
        sesion('cs_plan', { kind: 'PLAN_CHECKOUT' }),
        sesion('cs_vieja', { tierCode: 'PRO' }),
        sesion('cs_suelta', { kind: 'FEATURE_PURCHASE' }),
      ],
      has_more: false,
    })
    await expect(exigirQueStripeNoCobreUnPlan(tx, V)).resolves.toBeUndefined()
    expect(mockExpire.mock.calls.map(c => c[0])).toEqual(['cs_plan', 'cs_vieja'])
  })

  it('🔴 una compra de plan abierta que ya se pagó → 409 PURCHASE_ALREADY_COMPLETED, sin leer el inventario', async () => {
    mockList.mockResolvedValue({ data: [sesion('cs_plan', { kind: 'PLAN_CHECKOUT' })], has_more: false })
    mockExpire.mockRejectedValue(new Error('ya no está abierta'))
    mockRetrieve.mockResolvedValue({ status: 'complete' })
    await rechaza('PURCHASE_ALREADY_COMPLETED')
    expect(mockInventario).not.toHaveBeenCalled()
  })

  it('🔴 una compra híbrida pendiente → 409 HYBRID_PURCHASE_IN_PROGRESS, sin hablar con Stripe', async () => {
    prismaMock.hybridPurchase.findFirst.mockResolvedValue({ id: 'chp' } as never)
    await rechaza('HYBRID_PURCHASE_IN_PROGRESS')
    expect(mockList).not.toHaveBeenCalled()
  })

  it('🔴 un plan vivo en Stripe (también suspendido o de una campaña híbrida) → 409 PLAN_CLASICO_CON_TARJETA', async () => {
    mockInventario.mockResolvedValue({ ...sinNada, vivas: [{ subscriptionId: 'sub_pro', proyecciones: [{ tipo: 'PLAN', tier: 'PRO' }] }] })
    await expect(exigirQueStripeNoCobreUnPlan(tx, V)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_CLASICO_CON_TARJETA',
      message: 'Este negocio paga su plan con tarjeta. Para regalarle meses, ponle un descuento a su plan o espera a que termine.',
    })
  })

  it('una función suelta viva no lo impide', async () => {
    mockInventario.mockResolvedValue({
      ...sinNada,
      vivas: [{ subscriptionId: 'sub_f', proyecciones: [{ tipo: 'FUNCION', featureCode: 'CFDI' }] }],
    })
    await expect(exigirQueStripeNoCobreUnPlan(tx, V)).resolves.toBeUndefined()
  })

  it.each([
    [
      'algo que no se reconoce',
      { vivas: [{ subscriptionId: 'sub_x', proyecciones: [{ tipo: 'DESCONOCIDO', productId: 'prod_x' }] }], conCambiosProgramados: [] },
    ],
    ['un cambio programado', { vivas: [], conCambiosProgramados: ['sub_y'] }],
  ])('🔴 %s → 409 COBRO_EN_STRIPE_SIN_REVISAR', async (_n, inv) => {
    mockInventario.mockResolvedValue({ ...sinNada, ...inv })
    await rechaza('COBRO_EN_STRIPE_SIN_REVISAR')
  })

  it('🔴 Stripe falla al listar con un error sin traducir → 503 OBLIGATIONS_UNVERIFIED (no un 500)', async () => {
    mockList.mockRejectedValue(new Error('ECONNRESET'))
    await rechaza('OBLIGATIONS_UNVERIFIED', 503)
  })

  it('un «no pude ver» del inventario (503) pasa tal cual', async () => {
    mockInventario.mockRejectedValue(new AppError('No pudimos revisar', 503, true, 'OBLIGATIONS_UNVERIFIED'))
    await rechaza('OBLIGATIONS_UNVERIFIED', 503)
  })
})
