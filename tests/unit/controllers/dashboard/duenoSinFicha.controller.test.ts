/**
 * hz:0817eb11:D1 — el dueño de la organización pasa `checkPermission` sin ficha (StaffVenue) en la sucursal. Crear, clonar y
 * asignar un descuento y ajustar puntos ya no truenan con 500: van sin ficha de autor y la bitácora lleva a su persona.
 */
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { staffVenue: { findUnique: jest.fn() } },
}))
jest.mock('@/services/dashboard/discount.dashboard.service', () => ({
  createDiscount: jest.fn(),
  cloneDiscount: jest.fn(),
  assignDiscountToCustomer: jest.fn(),
}))
jest.mock('@/services/dashboard/loyalty.dashboard.service', () => ({ adjustPoints: jest.fn() }))

import prisma from '@/utils/prismaClient'
import * as discountService from '@/services/dashboard/discount.dashboard.service'
import * as loyaltyService from '@/services/dashboard/loyalty.dashboard.service'
import { createDiscount, cloneDiscount, assignDiscountToCustomer } from '@/controllers/dashboard/discount.dashboard.controller'
import { adjustPoints } from '@/controllers/dashboard/loyalty.dashboard.controller'

const p = prisma as any
const m = (f: unknown) => f as jest.Mock
const res = () => {
  const r: any = {}
  r.status = jest.fn().mockReturnValue(r)
  r.json = jest.fn().mockReturnValue(r)
  return r
}
const req = (params: Record<string, string>, body: unknown): any => ({ params, body, authContext: { userId: 'st1' } })

beforeEach(() => jest.clearAllMocks())

describe.each([
  ['sin ficha (dueño de la organización)', null, undefined],
  ['con ficha', { id: 'sv1' }, 'sv1'],
])('%s', (_n, fila, ficha) => {
  beforeEach(() => p.staffVenue.findUnique.mockResolvedValue(fila))

  it('crear descuento: 201, sin error', async () => {
    m(discountService.createDiscount).mockResolvedValue({ id: 'd1' })
    const r = res()
    const next = jest.fn()
    await createDiscount(req({ venueId: 'v1' }, { name: 'Promo', type: 'PERCENTAGE', value: 10 }), r, next)
    expect(next).not.toHaveBeenCalled()
    expect(discountService.createDiscount).toHaveBeenCalledWith('v1', expect.anything(), ficha, 'st1')
    expect(r.status).toHaveBeenCalledWith(201)
  })

  it('clonar descuento: 201, sin error', async () => {
    m(discountService.cloneDiscount).mockResolvedValue({ id: 'd2' })
    const r = res()
    const next = jest.fn()
    await cloneDiscount(req({ venueId: 'v1', discountId: 'd1' }, {}), r, next)
    expect(next).not.toHaveBeenCalled()
    expect(discountService.cloneDiscount).toHaveBeenCalledWith('v1', 'd1', ficha, 'st1')
  })

  it('asignar descuento a un cliente: 201, sin error', async () => {
    m(discountService.assignDiscountToCustomer).mockResolvedValue({ id: 'a1' })
    const r = res()
    const next = jest.fn()
    await assignDiscountToCustomer(req({ venueId: 'v1', discountId: 'd1' }, { customerId: 'ckzqmqmqm0000qmqmqmqmqmqm' }), r, next)
    expect(next).not.toHaveBeenCalled()
    expect(discountService.assignDiscountToCustomer).toHaveBeenCalledWith(
      'v1',
      'd1',
      'ckzqmqmqm0000qmqmqmqmqmqm',
      ficha,
      expect.objectContaining({ actorStaffId: 'st1' }),
    )
  })

  it('ajustar puntos: 200 y la bitácora recibe a la persona', async () => {
    m(loyaltyService.adjustPoints).mockResolvedValue({ newBalance: 30 })
    const r = res()
    await adjustPoints(req({ venueId: 'v1', customerId: 'cu1' }, { points: 30, reason: 'Bono' }), r)
    expect(loyaltyService.adjustPoints).toHaveBeenCalledWith('v1', 'cu1', 30, 'Bono', ficha, 'st1')
    expect(r.status).toHaveBeenCalledWith(200)
  })
})
