/**
 * «Ventas» del POS (founder, 5-dic-2026): el detalle móvil de una venta de mesa dice en qué tiempo iba cada producto
 * (`courseLabel`) y su lugar (`courseOrder`), para que el POS los agrupe en orden. Aditivo: sin tiempos, el detalle queda igual.
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import * as refundService from '@/services/dashboard/refund.dashboard.service'
import { getTransactionDetail } from '@/services/mobile/transaction.mobile.service'

jest.mock('@/services/dashboard/refund.dashboard.service', () => ({ listRefundsForPayment: jest.fn() }))
jest.mock('@/services/exchanges/exchangeDetail', () => ({
  exchangeDetailFields: jest.fn(async () => ({ fields: {}, itemExtras: new Map() })),
}))

const prismaMock = prisma as any

const renglon = (id: string, nombre: string, total: number, extra: Record<string, unknown> = {}) => ({
  id,
  productName: nombre,
  quantity: 1,
  unitPrice: total,
  total: new Prisma.Decimal(total),
  isCortesia: false,
  discountAmount: new Prisma.Decimal(0),
  product: null,
  modifiers: [],
  course: null,
  serviceCourse: null,
  ...extra,
})

const cobro = (items: unknown[]) => ({
  id: 'pay_1',
  amount: new Prisma.Decimal(195),
  tipAmount: new Prisma.Decimal(0),
  method: 'CASH',
  status: 'COMPLETED',
  type: 'REGULAR',
  cardBrand: null,
  maskedPan: null,
  referenceNumber: null,
  authorizationNumber: null,
  createdAt: new Date('2026-12-05T20:00:00.000Z'),
  processedBy: null,
  orderId: null,
  order: {
    orderNumber: '42',
    type: 'DINE_IN',
    status: 'COMPLETED',
    paymentStatus: 'PAID',
    customerId: null,
    orderCustomers: [],
    table: { number: '5', isTabSlot: false },
    items,
  },
})

beforeEach(() => {
  jest.clearAllMocks()
  ;(refundService.listRefundsForPayment as jest.Mock).mockResolvedValue([])
  prismaMock.digitalReceipt.findFirst.mockResolvedValue(null)
  prismaMock.payment.findUnique.mockResolvedValue(null)
  prismaMock.orderItem.findMany.mockResolvedValue([])
  prismaMock.order.findUnique.mockResolvedValue(null)
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.venue.findUnique.mockResolvedValue({ organization: { serviceCourses: null, serviceCoursesRevision: 0 }, settings: null })
})

describe('getTransactionDetail · tiempos de cada producto', () => {
  it('pide el tiempo de cada renglón y lo devuelve con su lugar en el catálogo del negocio', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(
      cobro([
        renglon('i1', 'Flan', 30, { course: 'Postres', serviceCourse: { id: 'desserts', label: 'Postres', kind: 'STANDARD' } }),
        renglon('i2', 'Refresco', 70),
        renglon('i3', 'Guacamole', 95, {
          course: 'Aperitivos',
          serviceCourse: { id: 'appetizers', label: 'Aperitivos', kind: 'STANDARD' },
        }),
      ]),
    )
    const detalle: any = await getTransactionDetail('venue_1', 'pay_1')
    const select = prismaMock.payment.findFirst.mock.calls[0][0].select
    expect(select.order.select.items.select).toMatchObject({ course: true, serviceCourse: true })
    expect(detalle.items.map((i: any) => [i.productName, i.courseLabel, i.courseOrder])).toEqual([
      ['Flan', 'Postres', 2],
      ['Refresco', 'Inmediato', 0],
      ['Guacamole', 'Aperitivos', 1],
    ])
    expect(prismaMock.venue.findUnique.mock.calls[0][0].where).toEqual({ id: 'venue_1' })
  })

  it('si el catálogo no se puede leer, el detalle sale igual, agrupado como aparecen', async () => {
    prismaMock.venue.findUnique.mockRejectedValue(new Error('se cayó la base'))
    prismaMock.payment.findFirst.mockResolvedValue(
      cobro([renglon('i1', 'Enchiladas', 85, { course: 'Principales' }), renglon('i2', 'Agua', 20)]),
    )
    const detalle: any = await getTransactionDetail('venue_1', 'pay_1')
    expect(detalle.items.map((i: any) => [i.courseLabel, i.courseOrder])).toEqual([
      ['Principales', 1],
      ['Inmediato', 0],
    ])
  })

  it('regresión: una venta sin tiempos no trae los campos nuevos ni lee el catálogo', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(cobro([renglon('i1', 'Café', 30), renglon('i2', 'Pan', 25)]))
    const detalle: any = await getTransactionDetail('venue_1', 'pay_1')
    expect(detalle.items).toHaveLength(2)
    expect(detalle.items.every((i: any) => !('courseLabel' in i) && !('courseOrder' in i))).toBe(true)
    expect(detalle.items.map((i: any) => i.total)).toEqual([30, 25])
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
  })
})

describe('getTransactionDetail · mesa quitada del plano (Codex r2 #3)', () => {
  const conMesa = (table: Record<string, unknown>) => ({
    ...cobro([renglon('i1', 'Café', 30)]),
    order: { ...cobro([]).order, table, items: [renglon('i1', 'Café', 30)] },
  })

  it('una mesa archivada se enseña con el número con que se usó', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(conMesa({ number: '5 (archivada 2)', isTabSlot: false, active: false }))
    expect(await getTransactionDetail('venue_1', 'pay_1')).toMatchObject({ tableNumber: '5' })
    expect(prismaMock.payment.findFirst.mock.calls[0][0].select.order.select.table.select).toMatchObject({ active: true })
  })

  it('regresión: una mesa ACTIVA que se llama así conserva su nombre, y una normal queda igual', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(conMesa({ number: 'Terraza (archivada)', isTabSlot: false, active: true }))
    expect(await getTransactionDetail('venue_1', 'pay_1')).toMatchObject({ tableNumber: 'Terraza (archivada)' })
    prismaMock.payment.findFirst.mockResolvedValue(conMesa({ number: '7', isTabSlot: false }))
    expect(await getTransactionDetail('venue_1', 'pay_1')).toMatchObject({ tableNumber: '7' })
  })
})
