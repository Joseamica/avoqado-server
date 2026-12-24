import prisma from '@/utils/prismaClient'
import { splitOrderItems } from '@/services/mobile/order.mobile.service'
// D3 (hz:bfdfe409:D3): separar, dividir y fusionar leen los cobros registrados y pasan el origen por la puerta de lo que baja el
// total; aquí no hay cobros ni terminal (lo prueban las de integración, `quitarConAbono`).
jest.mock('@/services/shared/cuentaConAbono', () => ({
  ...jest.requireActual('@/services/shared/cuentaConAbono'),
  abonoDeLaCuentaEnTx: jest.fn(),
  alBajarElTotalEnTx: jest.fn(),
}))

// hz:cf2c4372:D4 (T-S): separar lee lo que cobraba cada renglón, exige que cuadre y guarda su desenlace con la huella de cada cuenta;
// eso lo prueban las de integración (`separarCuenta.int.test.ts`). Aquí sólo se prueba qué se mueve.
jest.mock('@/services/fiscal/cobradoDeLaOrden', () => ({
  ...jest.requireActual('@/services/fiscal/cobradoDeLaOrden'),
  leerCobradoDeLaOrden: jest.fn(async () => ({ atribuible: false, motivo: null, renglones: [], cobradoCents: new Map() })),
}))
jest.mock('@/services/mobile/separarCuenta/separacionCuadra', () => ({
  ...jest.requireActual('@/services/mobile/separarCuenta/separacionCuadra'),
  exigirQueLaSeparacionCuadre: jest.fn(),
}))
jest.mock('@/services/mobile/separarCuenta/huellaDeLaCuenta', () => ({
  ...jest.requireActual('@/services/mobile/separarCuenta/huellaDeLaCuenta'),
  huellaDeLaCuentaEnTx: jest.fn(async () => 'huella'),
}))

const prismaMock = prisma as any

const fuente = (items: Array<{ id: string; orderPromotionId?: string | null }>) => ({
  id: 'order-1',
  orderNumber: 'ORD-1',
  status: 'CONFIRMED',
  paymentStatus: 'PENDING',
  tableId: 't1',
  covers: 2,
  servedById: 'staff-1',
  type: 'DINE_IN',
  paidAmount: 0,
  items: items.map(i => ({ id: i.id, orderPromotionId: i.orderPromotionId ?? null })),
  orderDiscounts: [],
  serviceCharges: [],
  createdAt: new Date(1),
  cobrosPorServicioQuitados: [],
})

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction = jest.fn((cb: any) => cb(prismaMock))
  // Candado canónico de la orden (Plan3b): la orden existe en este venue.
  prismaMock.order.findMany.mockResolvedValue([
    { id: 'order-1', tableId: 't1', status: 'CONFIRMED', paymentStatus: 'PENDING', createdAt: new Date(0) },
  ])
  prismaMock.table.findMany.mockImplementation(async (args: { where: { currentOrderId?: unknown } }) =>
    args.where.currentOrderId ? [] : [{ id: 't1', number: '1', status: 'OCCUPIED', currentOrderId: 'order-1' }],
  )
  prismaMock.$queryRaw.mockImplementation(async (query: { sql?: string } | string[], ...values: unknown[]) => {
    const sql = Array.isArray(query) ? query.join('?') : (query.sql ?? '')
    if (sql.includes('FROM "Venue"') && sql.includes('FOR KEY SHARE')) return [{ id: 'venue-1' }]
    if (sql.includes('FROM "Order"') && sql.includes('FOR UPDATE') && Array.isArray(values[1])) return values[1].map(id => ({ id }))
    if (sql.includes('FROM "Table"') && sql.includes('FOR NO KEY UPDATE')) return [{ id: 't1' }]
    if (sql.includes('pg_advisory_xact_lock')) return [] // D25: dividir toma el candado de comandas de la cuenta
    throw new Error(`Unexpected raw statement: ${sql}`)
  })
  prismaMock.order.create.mockResolvedValue({ id: 'order-2', orderNumber: 'ORD-2', version: 1 })
  prismaMock.orderItem.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.orderPromotion.updateMany.mockResolvedValue({ count: 1 })
  // recalculateOrderTotals dentro de la tx
  prismaMock.orderItem.findMany.mockResolvedValue([])
  prismaMock.orderDiscount.findMany.mockResolvedValue([])
  prismaMock.orderServiceCharge.findMany.mockResolvedValue([])
  prismaMock.serviceCharge.findMany.mockResolvedValue([])
  prismaMock.order.update.mockResolvedValue({ total: 0, version: 2 })
  prismaMock.separacionDeCuenta.create.mockResolvedValue({ id: 'separacion-1' })
})

describe('splitOrderItems — una promoción se mueve completa o no se mueve', () => {
  it('🔴 mover UN componente de un combo a otro cheque se rechaza', async () => {
    // Audit 2026-08-13 (Codex): partir el combo dejaba OrderPromotion.orderId en
    // el origen y cada cheque veía un subconjunto "completo" reembolsable.
    prismaMock.order.findFirst.mockResolvedValue(
      fuente([{ id: 'i1', orderPromotionId: 'op-1' }, { id: 'i2', orderPromotionId: 'op-1' }, { id: 'n1' }]),
    )

    await expect(splitOrderItems('venue-1', 'order-1', ['i1'])).rejects.toThrow(/promoción se mueve completa/i)
    expect(prismaMock.order.create).not.toHaveBeenCalled()
  })

  it('mover el combo COMPLETO se permite y la instancia lo sigue al cheque nuevo', async () => {
    prismaMock.order.findFirst.mockResolvedValue(
      fuente([{ id: 'i1', orderPromotionId: 'op-1' }, { id: 'i2', orderPromotionId: 'op-1' }, { id: 'n1' }]),
    )

    await splitOrderItems('venue-1', 'order-1', ['i1', 'i2'])

    expect(prismaMock.orderPromotion.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['op-1'] }, orderId: 'order-1' },
      data: { orderId: 'order-2' },
    })
  })

  it('mover sólo líneas normales no toca OrderPromotion (regresión)', async () => {
    prismaMock.order.findFirst.mockResolvedValue(
      fuente([{ id: 'i1', orderPromotionId: 'op-1' }, { id: 'i2', orderPromotionId: 'op-1' }, { id: 'n1' }, { id: 'n2' }]),
    )

    await splitOrderItems('venue-1', 'order-1', ['n1'])

    expect(prismaMock.orderPromotion.updateMany).not.toHaveBeenCalled()
  })
})

it('un producto que no es de la cuenta: no se separa ninguno', async () => {
  prismaMock.order.findFirst.mockResolvedValue(fuente([{ id: 'i1' }, { id: 'i2' }, { id: 'i3' }]))
  await expect(splitOrderItems('venue-1', 'order-1', ['i1', 'ajeno'])).rejects.toMatchObject({
    statusCode: 400,
    code: 'SPLIT_ITEM_NOT_IN_SOURCE',
  })
  expect(prismaMock.order.create).not.toHaveBeenCalled()
  expect(prismaMock.orderItem.updateMany).not.toHaveBeenCalled()
  expect(prismaMock.separacionDeCuenta.create).not.toHaveBeenCalled()
})
