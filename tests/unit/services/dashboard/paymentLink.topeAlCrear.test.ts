/**
 * hz:a9c7eb49:D1 — una liga de importe fijo por arriba del tope por cobro se creaba sin aviso y el cliente,
 * al abrirla, veía «El monto excede el máximo permitido por transacción». El tope se exige al crear y al editar.
 */
jest.mock('@/services/venueSalesGuard', () => ({ __esModule: true, assertVenueSalesEnabled: jest.fn() }))
jest.mock('nanoid', () => ({ nanoid: jest.fn(() => 'abc12345') }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn() }))

import { registerPaymentLinkTools } from '../../../../src/mcp/tools/paymentLinks'
import { createPaymentLinkBodySchema, updatePaymentLinkBodySchema } from '../../../../src/schemas/dashboard/paymentLink.schema'
import { createPaymentLink, updatePaymentLink } from '../../../../src/services/dashboard/paymentLink.service'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-123'
const STAFF = 'staff-123'
const stripe = { id: 'merchant-stripe', chargesEnabled: true, providerCredentials: {}, provider: { code: 'STRIPE_CONNECT' } }
const liga = (amount: number) => ({ title: 'Anticipo', amountType: 'FIXED' as const, amount })
const ANTES = process.env.STRIPE_MAX_CHARGE_MXN_CENTS

beforeEach(() => {
  process.env.STRIPE_MAX_CHARGE_MXN_CENTS = '10000000' // $100,000
  prismaMock.ecommerceMerchant.findMany.mockResolvedValue([stripe] as any)
  prismaMock.paymentLink.create.mockResolvedValue({ id: 'pl-1', shortCode: 'abc12345' } as any)
  prismaMock.paymentLink.update.mockResolvedValue({ id: 'pl-1' } as any)
})
afterAll(() => {
  if (ANTES === undefined) delete process.env.STRIPE_MAX_CHARGE_MXN_CENTS
  else process.env.STRIPE_MAX_CHARGE_MXN_CENTS = ANTES
})

describe('tope por liga al crear', () => {
  it('por arriba del tope → 400 con el máximo en pesos, y no se crea', async () => {
    await expect(createPaymentLink(VENUE, liga(100000.01) as any, STAFF)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('$100,000.00'),
    })
    expect(prismaMock.paymentLink.create).not.toHaveBeenCalled()
  })

  it('justo en el tope se crea', async () => {
    await createPaymentLink(VENUE, liga(100000) as any, STAFF)
    expect(prismaMock.paymentLink.create).toHaveBeenCalled()
  })

  it('el caso real: $69,000 se crea con el tope de $100,000', async () => {
    await createPaymentLink(VENUE, liga(69000) as any, STAFF)
    expect(prismaMock.paymentLink.create).toHaveBeenCalled()
  })

  it('sigue el tope configurado: con $50,000, la de $69,000 se rechaza', async () => {
    process.env.STRIPE_MAX_CHARGE_MXN_CENTS = '5000000'
    await expect(createPaymentLink(VENUE, liga(69000) as any, STAFF)).rejects.toMatchObject({ statusCode: 400 })
  })

  it('una liga abierta (sin importe) no se frena', async () => {
    await createPaymentLink(VENUE, { title: 'Abierta', amountType: 'OPEN' } as any, STAFF)
    expect(prismaMock.paymentLink.create).toHaveBeenCalled()
  })
})

describe('tope por liga al editar', () => {
  const existente = {
    id: 'pl-1',
    venueId: VENUE,
    status: 'ACTIVE',
    customerId: null,
    purpose: 'PAYMENT',
    amountType: 'FIXED',
    amount: 1000,
    isReusable: false,
    discount: null,
    productGroupId: null,
  }

  it('subir el importe por arriba del tope → 400 y no se guarda', async () => {
    prismaMock.paymentLink.findUnique.mockResolvedValue(existente as any)
    await expect(updatePaymentLink(VENUE, 'pl-1', { amount: 150000 } as any, STAFF)).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.paymentLink.update).not.toHaveBeenCalled()
  })
})

// hz:37752219:D8: crear y editar, desde el panel, la API o el asistente, pasan por la misma pieza.
describe('la moneda de una liga', () => {
  const soloPesos = { success: false, error: { issues: [{ path: ['currency'], message: expect.stringContaining('pesos mexicanos') }] } }

  it('sólo pesos: en dólares no se crea ni se edita, y sin decir moneda queda en pesos', () => {
    expect(createPaymentLinkBodySchema.safeParse({ ...liga(100), currency: 'USD' })).toMatchObject(soloPesos)
    expect(updatePaymentLinkBodySchema.safeParse({ currency: 'USD' })).toMatchObject(soloPesos)
    expect(createPaymentLinkBodySchema.parse(liga(100)).currency).toBe('MXN')
    expect(updatePaymentLinkBodySchema.parse({ currency: 'MXN' })).toEqual({ currency: 'MXN' })
  })

  it.each(['create_payment_link', 'create_customer_payment_link'])('%s: el asistente lo sabe antes de proponerla', nombre => {
    const campos = new Map<string, any>()
    const tool = (n: string, _d: string, forma: unknown) => campos.set(n, forma)
    registerPaymentLinkTools({ tool } as never, { staffId: STAFF, allowedVenueIds: [VENUE], perVenueAccess: new Map() } as never)
    expect(campos.get(nombre).currency.safeParse('USD').success).toBe(false)
    expect(campos.get(nombre).currency.safeParse('MXN').success).toBe(true)
    expect(campos.get(nombre).currency.safeParse(undefined).success).toBe(true)
  })
})
