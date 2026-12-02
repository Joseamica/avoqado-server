/**
 * hz:5fad4f26:D13: la venta de mostrador de `/mobile/.../orders` (POS de ANDROID y la cola sin red de la TPV) revisa los límites de
 * cada grupo de extras. En línea (todavía no se cobró) ⇒ 400 sin escribir. De la cola (`isOfflineReplay`: el efectivo ya se cobró) ⇒
 * se registra tal como se cobró y se avisa al dueño (`EXTRAS_FUERA_DE_REGLA`). Misma base de pruebas que `order.mobile.centavos`.
 */
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/mobile/avisoDeVentaSinRed', () => ({
  ...jest.requireActual('@/services/mobile/avisoDeVentaSinRed'),
  avisarVentaSinRed: jest.fn().mockResolvedValue(undefined),
}))

import { Decimal } from '@prisma/client/runtime/library'
import { buildOrderItemsData, createOrderWithItems, type CreateOrderInput } from '@/services/mobile/order.mobile.service'
import { avisarVentaSinRed } from '@/services/mobile/avisoDeVentaSinRed'
import { prismaMock } from '../../../__helpers__/setup'

const salsas = {
  id: 'g-salsas',
  name: 'Salsas',
  active: true,
  required: false,
  allowMultiple: true,
  allowRepeat: false,
  minSelections: 0,
  maxSelections: 1,
}

function ordenDesdeLosDatos(args: any) {
  const { data } = args
  return {
    id: 'order-1',
    orderNumber: data.orderNumber,
    status: 'CONFIRMED',
    paymentStatus: 'PENDING',
    subtotal: data.subtotal,
    discountAmount: data.discountAmount,
    taxAmount: data.taxAmount,
    total: data.total,
    createdAt: new Date(),
    items: data.items.create.map((it: any, k: number) => ({
      id: `oi-${k}`,
      ...it,
      modifiers: (it.modifiers?.create ?? []).map((m: any, j: number) => ({
        id: `oim-${k}-${j}`,
        ...m,
        modifier: { id: m.modifierId, name: m.name, price: new Decimal(5) },
      })),
    })),
    promotions: [],
  }
}

const dosSalsas = { productId: 'prod-1', quantity: 1, modifierIds: ['verde', 'roja'], externalId: 'e1' }

function crear(extra: Partial<CreateOrderInput>) {
  return createOrderWithItems('venue-1', {
    staffId: 'staff-1',
    source: 'AVOQADO_ANDROID',
    items: [dosSalsas],
    ...extra,
  } as CreateOrderInput)
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.orderAction = { create: jest.fn() }
  prismaMock.$transaction.mockImplementation(async (callback: any) => callback(prismaMock))
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'staff-1', venueId: 'venue-1' })
  prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', venueId: 'venue-1', active: true })
  prismaMock.product.findMany.mockResolvedValue([
    { id: 'prod-1', name: 'Flautas', price: new Decimal(100), sku: 'FL-1', categoryId: 'cat-1', category: { name: 'Comida' } },
  ])
  prismaMock.modifier.findMany.mockResolvedValue(
    ['verde', 'roja'].map(id => ({ id, name: id, groupId: 'g-salsas', price: new Decimal(5), maxQuantity: null, group: salsas })),
  )
  prismaMock.productModifierGroup.findMany.mockResolvedValue([{ productId: 'prod-1', group: salsas }])
  prismaMock.discount.findMany.mockResolvedValue([])
  prismaMock.order.findUnique.mockResolvedValue(null)
  prismaMock.order.create.mockImplementation(async (args: any) => ordenDesdeLosDatos(args))
  prismaMock.activityLog.create.mockResolvedValue({ id: 'log-1' })
  prismaMock.$queryRaw.mockResolvedValue([])
})

it('en línea: dos salsas con máximo 1 ⇒ 400 EXTRAS_FUERA_DE_REGLA y no crea la orden', async () => {
  const error = await crear({}).catch(e => e)
  expect(error).toMatchObject({ statusCode: 400, code: 'EXTRAS_FUERA_DE_REGLA' })
  expect(error.message).toContain('«Flautas»: «Salsas» permite elegir máximo 1 y la venta trae 2')
  expect(prismaMock.order.create).not.toHaveBeenCalled()
  expect(avisarVentaSinRed).not.toHaveBeenCalled()
})

it('de la cola sin red (ya cobrada): se registra como se cobró y se avisa al dueño con las faltas', async () => {
  await crear({ isOfflineReplay: true, externalId: 'venta-1', terminalSerialNumber: 'AVQD-1' } as any)
  expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  const extrasGuardados = (prismaMock.order.create as jest.Mock).mock.calls[0][0].data.items.create[0].modifiers.create
  expect(extrasGuardados).toHaveLength(2)
  expect(avisarVentaSinRed).toHaveBeenCalledWith(
    'venue-1',
    'EXTRAS_FUERA_DE_REGLA',
    expect.objectContaining({
      externalId: 'venta-1',
      orderId: 'order-1',
      terminalSerial: 'AVQD-1',
      faltas: ['«Flautas»: «Salsas» permite elegir máximo 1 y la venta trae 2'],
    }),
  )
})

it('regresión: dentro de los límites se crea en línea sin aviso', async () => {
  await crear({ items: [{ ...dosSalsas, modifierIds: ['verde'] }] })
  expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  expect(avisarVentaSinRed).not.toHaveBeenCalledWith('venue-1', 'EXTRAS_FUERA_DE_REGLA', expect.anything())
})

it('regresión: sin la opción (vales) `buildOrderItemsData` no revisa los extras', async () => {
  const r = await buildOrderItemsData('venue-1', [dosSalsas] as any)
  expect(r.faltasDeExtras).toEqual([])
  expect(prismaMock.productModifierGroup.findMany).not.toHaveBeenCalled()
})
