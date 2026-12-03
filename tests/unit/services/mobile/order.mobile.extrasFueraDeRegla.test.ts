/**
 * hz:5fad4f26:D13: la venta de mostrador de `/mobile/.../orders` (POS de ANDROID, la cola sin red de la TPV y la máquina de efectivo)
 * NUNCA se rechaza por los límites de los grupos de extras: ANDROID recibe el efectivo antes de crear la orden y sus casillas no
 * respetan el máximo (Codex r1 #1 y #2). Se registra como llegó y queda `VENTA_EXTRAS_FUERA_DE_REGLA` en la bitácora, en la MISMA
 * transacción. Misma base de pruebas que `order.mobile.centavos`.
 */
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null) },
}))

import { Decimal } from '@prisma/client/runtime/library'
import { buildOrderItemsData, createOrderWithItems, type CreateOrderInput } from '@/services/mobile/order.mobile.service'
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

  prismaMock.discount.findMany.mockResolvedValue([])
  prismaMock.order.findUnique.mockResolvedValue(null)
  prismaMock.order.create.mockImplementation(async (args: any) => ordenDesdeLosDatos(args))
  prismaMock.activityLog.create.mockResolvedValue({ id: 'log-1' })
  prismaMock.$queryRaw.mockImplementation(((q: any) => {
    const texto = Array.isArray(q) ? q.join('?') : (q?.strings?.join('?') ?? '')
    return Promise.resolve(texto.includes('"ProductModifierGroup"') ? [{ productId: 'prod-1', ...salsas }] : [])
  }) as any)
})

const marcas = () =>
  (prismaMock.activityLog.create as jest.Mock).mock.calls
    .map((c: any[]) => c[0].data)
    .filter((d: any) => d.action === 'VENTA_EXTRAS_FUERA_DE_REGLA')

it('en línea (ANDROID ya recibió el efectivo): dos salsas con máximo 1 ⇒ la venta se crea y queda marcada en la bitácora', async () => {
  await crear({ externalId: 'venta-1' } as any)
  expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  const extrasGuardados = (prismaMock.order.create as jest.Mock).mock.calls[0][0].data.items.create[0].modifiers.create
  expect(extrasGuardados).toHaveLength(2)
  expect(marcas()).toEqual([
    expect.objectContaining({
      venueId: 'venue-1',
      entity: 'Order',
      entityId: 'order-1',
      staffId: null,
      data: expect.objectContaining({
        faltas: ['«Flautas»: «Salsas» permite elegir máximo 1 y la venta trae 2'],
        externalId: 'venta-1',
        isOfflineReplay: false,
      }),
    }),
  ])
})

it('de la cola sin red (ya cobrada): también se crea y se marca, con isOfflineReplay', async () => {
  await crear({ isOfflineReplay: true, externalId: 'venta-2' } as any)
  expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  expect(marcas()).toEqual([expect.objectContaining({ data: expect.objectContaining({ isOfflineReplay: true }) })])
})

it('regresión: dentro de los límites se crea sin marca', async () => {
  await crear({ items: [{ ...dosSalsas, modifierIds: ['verde'] }] })
  expect(prismaMock.order.create).toHaveBeenCalledTimes(1)
  expect(marcas()).toEqual([])
})

it('regresión: sin la opción (vales) `buildOrderItemsData` no revisa los extras', async () => {
  const r = await buildOrderItemsData('venue-1', [dosSalsas] as any)
  expect(r.faltasDeExtras).toEqual([])
  expect((prismaMock.$queryRaw as jest.Mock).mock.calls.some((c: any[]) => String(c[0]).includes('ProductModifierGroup'))).toBe(false)
})
