/**
 * D8 (parada 3, «A» del founder, 14-dic): antes de dar cobertura local (cortesía, prueba, alargarla), lo que Stripe todavía puede
 * cobrarle a ese negocio. La orquestación (candado primero, antes de las filas) está en cortesia/pruebaLocal.service.test.ts; contra
 * Postgres, en cortesia.integration y pruebaLocal.integration.
 */
import { prismaMock } from '@tests/__helpers__/setup'

const mockList = jest.fn()
const mockExpire = jest.fn()
const mockRetrieve = jest.fn()
const mockFacturas = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  stripe: {
    invoices: { list: (...a: unknown[]) => mockFacturas(...a) },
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
const sinNada = { vivas: [], detalle: {}, conCambiosProgramados: [], clientes: ['cus_1'] }
const sesion = (id: string, metadata: Record<string, string>) => ({ id, metadata })

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.hybridPurchase.findFirst.mockResolvedValue(null)
  prismaMock.venue.findUnique.mockResolvedValue({ stripeCustomerId: 'cus_1', organization: null } as never)
  mockList.mockResolvedValue({ data: [], has_more: false })
  mockExpire.mockResolvedValue({ status: 'expired' })
  mockInventario.mockResolvedValue(sinNada)
  mockFacturas.mockResolvedValue({ data: [], has_more: false })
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
    mockInventario.mockResolvedValue({ ...sinNada, clientes: [] })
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

  it('🔴 una compra de plan abierta que ya se pagó → 409 PURCHASE_ALREADY_COMPLETED', async () => {
    mockList.mockResolvedValue({ data: [sesion('cs_plan', { kind: 'PLAN_CHECKOUT' })], has_more: false })
    mockExpire.mockRejectedValue(new Error('ya no está abierta'))
    mockRetrieve.mockResolvedValue({ status: 'complete' })
    await rechaza('PURCHASE_ALREADY_COMPLETED')
  })

  // Codex b1b r13 #1: las ligas abiertas se cierran ANTES del inventario (completar y expirar se excluyen): una que se paga en ese
  // instante ya aparece en el inventario, o su cierre dice que ya se pagó.
  it('🔴 con las ligas de plan ya cerradas, vuelve a leer el inventario', async () => {
    mockList.mockResolvedValue({ data: [sesion('cs_plan', { kind: 'PLAN_CHECKOUT' })], has_more: false })
    await exigirQueStripeNoCobreUnPlan(tx, V)
    expect(mockExpire.mock.invocationCallOrder[0]).toBeLessThan(mockInventario.mock.invocationCallOrder.at(-1)!)
  })

  // Codex b1b r13 #2: una factura de una suscripción sin pagar (también la de un Pro ya cancelado, que la dueña puede pagar desde la
  // liga de Stripe) es algo que Stripe todavía puede cobrar.
  it.each(['open', 'uncollectible', 'draft'])('🔴 una factura de suscripción %s → 409 FACTURA_SIN_PAGAR', async status => {
    mockFacturas.mockImplementation(async (q: { status: string }) => ({
      data: q.status === status ? [{ id: 'in_1', parent: { subscription_details: { subscription: 'sub_cancelado' } } }] : [],
      has_more: false,
    }))
    await rechaza('FACTURA_SIN_PAGAR')
  })

  // Codex b1b r14 #4: las facturas son una lectura y van ANTES de cerrar ligas: un rechazo no le cierra a la dueña la suya.
  it('🔴 una factura sin pagar se rechaza SIN cerrar la liga de plan abierta de la dueña', async () => {
    mockList.mockResolvedValue({ data: [sesion('cs_plan', { kind: 'PLAN_CHECKOUT' })], has_more: false })
    mockFacturas.mockResolvedValueOnce({ data: [{ id: 'in_1', subscription: 'sub_suelta' }], has_more: false })
    await rechaza('FACTURA_SIN_PAGAR')
    expect(mockExpire).not.toHaveBeenCalled()
  })

  // Codex b1b r33 #2: el negocio tuvo otro perfil de Stripe; su Pro de entonces está cancelado, pero la liga de esa factura se puede pagar.
  it('🔴 una factura sin pagar en el perfil ANTERIOR de Stripe → 409 FACTURA_SIN_PAGAR, sin cerrar ligas de ese perfil', async () => {
    mockInventario.mockResolvedValue({ ...sinNada, clientes: ['cus_1', 'cus_viejo'] })
    mockList.mockImplementation(async (q: { customer: string }) => ({
      data: q.customer === 'cus_viejo' ? [sesion('cs_vieja', { tierCode: 'PRO' })] : [],
      has_more: false,
    }))
    mockFacturas.mockImplementation(async (q: { customer: string; status: string }) => ({
      data: q.customer === 'cus_viejo' && q.status === 'open' ? [{ id: 'in_vieja', subscription: 'sub_cancelado' }] : [],
      has_more: false,
    }))
    await rechaza('FACTURA_SIN_PAGAR')
    expect(mockExpire).not.toHaveBeenCalled()
  })

  // Codex b1b r34: la deuda está en el perfil anterior y la liga abierta en el de HOY. Un rechazo no le cierra a la dueña ninguna liga.
  it('🔴 la deuda del perfil anterior se ve ANTES de cerrar la liga del perfil de hoy', async () => {
    mockInventario.mockResolvedValue({ ...sinNada, clientes: ['cus_1', 'cus_viejo'] })
    mockList.mockResolvedValue({ data: [sesion('cs_hoy', { kind: 'PLAN_CHECKOUT' })], has_more: false })
    mockFacturas.mockImplementation(async (q: { customer: string; status: string }) => ({
      data: q.customer === 'cus_viejo' && q.status === 'open' ? [{ id: 'in_vieja', subscription: 'sub_cancelado' }] : [],
      has_more: false,
    }))
    await rechaza('FACTURA_SIN_PAGAR')
    expect(mockExpire).not.toHaveBeenCalled()
  })

  it('🔴 un plan que Stripe todavía cobra se rechaza sin cerrar ligas; uno que se paga mientras se cierran, también se ve', async () => {
    const conPro = { ...sinNada, vivas: [{ subscriptionId: 'sub_1', proyecciones: [{ tipo: 'PLAN', tier: 'PRO' }] }] }
    mockList.mockResolvedValue({ data: [sesion('cs_hoy', { kind: 'PLAN_CHECKOUT' })], has_more: false })
    mockInventario.mockResolvedValue(conPro)
    await rechaza('PLAN_CLASICO_CON_TARJETA')
    expect(mockExpire).not.toHaveBeenCalled()

    mockInventario.mockReset().mockResolvedValueOnce(sinNada).mockResolvedValueOnce(conPro)
    await rechaza('PLAN_CLASICO_CON_TARJETA')
    expect(mockExpire).toHaveBeenCalledTimes(1)
  })

  // Codex b1b r34: el borrador de $0 que deja una prueba cancelada no es una deuda.
  it('una factura de suscripción en $0 no lo impide; con saldo, o sin saber su saldo, sí', async () => {
    const borrador = (extra: object) =>
      mockFacturas.mockImplementation(async (q: { status: string }) => ({
        data: q.status === 'draft' ? [{ id: 'in_0', subscription: 'sub_x', ...extra }] : [],
        has_more: false,
      }))
    borrador({ amount_remaining: 0 })
    await expect(exigirQueStripeNoCobreUnPlan(tx, V)).resolves.toBeUndefined()
    borrador({ amount_remaining: 115884 })
    await rechaza('FACTURA_SIN_PAGAR')
    borrador({})
    await rechaza('FACTURA_SIN_PAGAR')
  })

  it('🔴 una liga de plan abierta en el perfil anterior también se cierra, y el inventario se vuelve a leer después', async () => {
    mockInventario.mockResolvedValue({ ...sinNada, clientes: ['cus_1', 'cus_viejo'] })
    mockList.mockImplementation(async (q: { customer: string }) => ({
      data: q.customer === 'cus_viejo' ? [sesion('cs_vieja', { tierCode: 'PRO' })] : [],
      has_more: false,
    }))
    await expect(exigirQueStripeNoCobreUnPlan(tx, V)).resolves.toBeUndefined()
    expect(mockExpire.mock.calls.map(c => c[0])).toEqual(['cs_vieja'])
    expect(mockInventario).toHaveBeenCalledTimes(2)
    expect(mockInventario.mock.invocationCallOrder[1]).toBeGreaterThan(mockExpire.mock.invocationCallOrder[0])
  })

  it('sin ningún perfil de Stripe (lo normal en una demo) el inventario se lee una sola vez', async () => {
    mockInventario.mockResolvedValue({ ...sinNada, clientes: [] })
    await exigirQueStripeNoCobreUnPlan(tx, V)
    expect(mockInventario).toHaveBeenCalledTimes(1)
    expect(mockFacturas).not.toHaveBeenCalled()
  })

  it('una factura sin suscripción (un cobro suelto) no lo impide; demasiadas para revisar → 503', async () => {
    mockFacturas.mockResolvedValue({ data: [{ id: 'in_suelta', parent: null }], has_more: false })
    await expect(exigirQueStripeNoCobreUnPlan(tx, V)).resolves.toBeUndefined()
    mockFacturas.mockResolvedValue({ data: [], has_more: true })
    await rechaza('OBLIGATIONS_UNVERIFIED', 503)
  })

  // Codex b1b r12 #1: el Básico se cobra como un paquete de la campaña híbrida; es plan si su contrato vivo es del Básico.
  it('🔴 un paquete vivo que es el plan Básico → 409 PLAN_CLASICO_CON_TARJETA; un paquete de funciones, no', async () => {
    mockInventario.mockResolvedValue({
      ...sinNada,
      vivas: [{ subscriptionId: 'sub_b', proyecciones: [{ tipo: 'PAQUETE', featureCodes: ['CFDI'] }] }],
    })
    prismaMock.hybridContract.findFirst.mockResolvedValueOnce({ id: 'chc' } as never)
    await rechaza('PLAN_CLASICO_CON_TARJETA')
    expect(prismaMock.hybridContract.findFirst).toHaveBeenCalledWith({
      where: {
        venueId: V,
        endedAt: null,
        purchase: { stripeSubscriptionId: { in: ['sub_b'] } },
        publication: { definition: { path: ['basicPlan'], equals: true } },
      },
      select: { id: true },
    })
    prismaMock.hybridContract.findFirst.mockResolvedValueOnce(null)
    await expect(exigirQueStripeNoCobreUnPlan(tx, V)).resolves.toBeUndefined()
  })

  it('🔴 una compra híbrida pendiente → 409 HYBRID_PURCHASE_IN_PROGRESS, sin hablar con Stripe', async () => {
    prismaMock.hybridPurchase.findFirst.mockResolvedValue({ id: 'chp' } as never)
    await rechaza('HYBRID_PURCHASE_IN_PROGRESS')
    expect(mockList).not.toHaveBeenCalled()
  })

  // Codex b1b r16 #1: desde el alta también frena antes de Stripe, con el aviso de siempre del alta.
  it('🔴 desde el alta, una compra híbrida pendiente → 409 HYBRID_ACTIVATION_PENDING, sin hablar con Stripe', async () => {
    prismaMock.hybridPurchase.findFirst.mockResolvedValue({ id: 'chp' } as never)
    await expect(exigirQueStripeNoCobreUnPlan(tx, V, { desdeElAlta: true })).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_ACTIVATION_PENDING',
    })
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
