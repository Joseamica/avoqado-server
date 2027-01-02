import { prismaMock } from '../../../__helpers__/setup'
import { getOrder, listOrders } from '@/services/mobile/order.mobile.service'

const pago = (amount: number, tipAmount = 0, type = 'REGULAR', thirdPartyCashAmount: number | null = null) => ({
  id: `p-${amount}-${type}`, amount, tipAmount, type, status: 'COMPLETED', method: 'CASH',
  tenderType: null, thirdPartyCashAmount, createdAt: new Date('2026-11-10T18:00:00Z'), processedBy: null,
})
const orden = (o: Record<string, unknown> = {}) => ({
  id: 'o1', orderNumber: '7', status: 'PENDING', paymentStatus: 'PENDING', type: 'TAKEOUT', source: 'AVOQADO_ANDROID',
  subtotal: 100, discountAmount: 0, taxAmount: 0, serviceChargeAmount: 0, tipAmount: 0, total: 100,
  contratoDePrecio: 'IVA_INCLUIDO', thirdPartyCashDue: null, cashTipDue: null, areaDeliveryCode: null, areaTicketCode: null,
  tableId: null, servedBy: null, servedById: null, customerName: null, createdAt: new Date('2026-11-10T17:00:00Z'),
  _count: { items: 1, promotions: 0 }, items: [], payments: [], serviceCharges: [], orderDiscounts: [], promotions: [], ...o,
})

beforeEach(() => {
  jest.clearAllMocks()
  ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (ops: any) => (Array.isArray(ops) ? Promise.all(ops) : ops(prismaMock)))
  prismaMock.order.count.mockResolvedValue(1)
})

const casos = [
  ['sin abonos', orden(), 10000],
  ['abono de $40', orden({ payments: [pago(40)], paymentStatus: 'PARTIAL' }), 6000],
  ['abono de $40 + propina $10', orden({ payments: [pago(40, 10)], tipAmount: 10, total: 110, paymentStatus: 'PARTIAL' }), 6000],
  // cambia cuando se arregle D19 (hz:433063d4:D19)
  ['D19 heredado: abono de $40 devuelto', orden({ payments: [pago(40), pago(-40, 0, 'REFUND')], paymentStatus: 'PARTIAL' }), 6000],
  ['Rappi 2b: debe venta + propina + terceros', orden({ source: 'RAPPI', thirdPartyCashDue: 30, cashTipDue: 5 }), 13500],
  ['pagada de más: nunca negativo', orden({ payments: [pago(150)], paymentStatus: 'PARTIAL' }), 0],
] as const

describe('D12 · saldo por cobrar en la lista', () => {
  it.each(casos)('%s: la lista dice el MISMO saldo que el detalle', async (_c, o, centavos) => {
    prismaMock.order.findMany.mockResolvedValue([o])
    prismaMock.order.findUnique.mockResolvedValue(o)
    const fila = (await listOrders('v1', { page: 1, pageSize: 20 })).data[0]
    const detalle = await getOrder('v1', 'o1')
    expect(fila.saldoPendienteCents).toBe(centavos)
    expect(fila.saldoPendienteCents).toBe(detalle.preBillBalance!.remainingBalanceCents)
  })

  it('la lista pide el dinero de terceros de cada pago (Rappi 2b) sin otra consulta', async () => {
    prismaMock.order.findMany.mockResolvedValue([])
    await listOrders('v1', { page: 1, pageSize: 20 })
    const args = (prismaMock.order.findMany as jest.Mock).mock.calls[0][0]
    expect(args.include.payments.select.thirdPartyCashAmount).toBe(true)
    expect(prismaMock.order.findMany).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['sin abonos', orden(), 0],
    ['abono de $40', orden({ payments: [pago(40)], paymentStatus: 'PARTIAL' }), 1],
    ['abono de $40 devuelto (cuenta las dos filas, como la compuerta de ANDROID)', orden({ payments: [pago(40), pago(-40, 0, 'REFUND')] }), 2],
  ])('pagosCompletados: %s', async (_c, o, n) => {
    prismaMock.order.findMany.mockResolvedValue([o])
    expect((await listOrders('v1', { page: 1, pageSize: 20 })).data[0].pagosCompletados).toBe(n)
  })

  it.each([
    ['venta de vales v7', { areaDeliveryCode: 'X1' }, true],
    ['vale legado v3', { areaTicketCode: '9010000017' }, true],
    ['vales de entrega INMEDIATA: sin códigos, renglones con areaTicketLineId', { items: [{ giftCardId: null, areaTicketLineId: 'atl1' }] }, true],
    ['vale cancelado y recobrado (R12-1): sólo releasedAreaTicketLineId', { items: [{ giftCardId: null, areaTicketLineId: null, releasedAreaTicketLineId: 'atl0' }] }, true],
    ['venta normal', {}, false],
  ])('esDeVales: %s', async (_c, extra, esperado) => {
    prismaMock.order.findMany.mockResolvedValue([orden(extra)])
    expect((await listOrders('v1', { page: 1, pageSize: 20 })).data[0].esDeVales).toBe(esperado)
  })

  it('esDeVales no cuesta consultas por fila ni confunde tarjeta con vale', async () => {
    prismaMock.order.findMany.mockResolvedValue([orden({ items: [{ giftCardId: 'g1', areaTicketLineId: null }] })])
    const fila = (await listOrders('v1', { page: 1, pageSize: 20 })).data[0]
    expect(fila.esCuentaDeTarjetas).toBe(true)
    expect(fila.esDeVales).toBe(false)
    expect(prismaMock.order.findMany).toHaveBeenCalledTimes(1)
  })

  it('no quita ni renombra ningún campo de la fila (apps viejas)', async () => {
    prismaMock.order.findMany.mockResolvedValue([orden()])
    const fila = (await listOrders('v1', { page: 1, pageSize: 20 })).data[0]
    for (const k of ['id', 'orderNumber', 'status', 'paymentStatus', 'total', 'refundState', 'refundedAmount', 'esCuentaDeTarjetas', 'cobrosConSaldo', 'esDeMesa'])
      expect(fila).toHaveProperty(k)
  })
})

// hz:fa9494ad:D14 (Codex c3 #5) · el reverso de «Deshacer llegada» no le devolvió dinero a nadie: la lista no dice «Reembolsado».
describe('lista del POS con una llegada deshecha', () => {
  const ANTICIPO = { systemKind: 'RESERVATION_PREPAYMENT' }
  it('🔴 el reverso del anticipo no cuenta como devolución', async () => {
    const o = orden({
      status: 'CANCELLED',
      payments: [
        { ...pago(100), method: 'OTHER', tenderType: ANTICIPO },
        { ...pago(-100, 0, 'REFUND'), method: 'OTHER', tenderType: ANTICIPO },
      ],
    })
    prismaMock.order.findMany.mockResolvedValue([o])
    const fila = (await listOrders('v1', { page: 1, pageSize: 20 })).data[0]
    expect(fila.refundState).toBe('NONE')
    expect(fila.refundedAmount).toBe(0)
  })

  it('una devolución real sigue contando (regresión)', async () => {
    prismaMock.order.findMany.mockResolvedValue([orden({ payments: [pago(100), pago(-100, 0, 'REFUND')] })])
    const fila = (await listOrders('v1', { page: 1, pageSize: 20 })).data[0]
    expect(fila.refundState).toBe('FULL')
    expect(fila.refundedAmount).toBe(100)
  })
})

// hz:fa9494ad:D14 (visto en la tablet, 14-dic): el POS instalado sólo ofrece «Cobrar» en «Cuentas» si el detalle no trae ningún pago
// COMPLETED. El anticipo «Pagado en línea» viaja aparte (`pagadoEnLineaCents`) y el saldo ya lo descuenta: la caja cobra lo que falta.
describe('detalle del POS de una cuenta con anticipo pagado en línea', () => {
  const ANTICIPO = { systemKind: 'RESERVATION_PREPAYMENT' }
  const anticipo = (amount: number, type = 'REGULAR') => ({ ...pago(amount, 0, type), method: 'OTHER', tenderType: ANTICIPO })

  it('🔴 el anticipo no va en `payments` (la caja instalada puede cobrar) y el saldo es sólo lo que falta', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orden({ total: 800, subtotal: 800, payments: [anticipo(200)], paymentStatus: 'PARTIAL' }))
    const d = await getOrder('v1', 'o1')
    expect(d.payments).toEqual([])
    expect(d.pagadoEnLineaCents).toBe(20000)
    expect(d.preBillBalance).toMatchObject({ orderTotalCents: 80000, totalPaidCents: 20000, remainingBalanceCents: 60000 })
  })

  it('el cobro de la caja sí va en `payments`, junto al anticipo aparte', async () => {
    const o = orden({ total: 800, subtotal: 800, payments: [anticipo(200), pago(600)], paymentStatus: 'PAID', status: 'COMPLETED' })
    prismaMock.order.findUnique.mockResolvedValue(o)
    const d = await getOrder('v1', 'o1')
    expect(d.payments.map(p => p.amount)).toEqual([600])
    expect(d.pagadoEnLineaCents).toBe(20000)
    expect(d.preBillBalance!.remainingBalanceCents).toBe(0)
  })

  it('llegada deshecha: ni el anticipo ni su reverso van en `payments`, y ya no hay nada pagado en línea', async () => {
    const o = orden({ total: 800, subtotal: 800, status: 'CANCELLED', payments: [anticipo(200), anticipo(-200, 'REFUND')] })
    prismaMock.order.findUnique.mockResolvedValue(o)
    const d = await getOrder('v1', 'o1')
    expect(d.payments).toEqual([])
    expect(d.pagadoEnLineaCents).toBe(0)
  })

  it('una cuenta sin anticipo no cambia (regresión): sus abonos siguen en `payments` y el campo va en 0', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orden({ payments: [pago(40)], paymentStatus: 'PARTIAL' }))
    const d = await getOrder('v1', 'o1')
    expect(d.payments.map(p => p.amount)).toEqual([40])
    expect(d.pagadoEnLineaCents).toBe(0)
  })
})

it('hz:2d85d6fc:D24: en la lista un combo cuenta como un producto, igual que en el detalle', async () => {
  prismaMock.order.findMany.mockResolvedValue([orden({ _count: { items: 1, promotions: 1 } })])
  expect((await listOrders('v1', { page: 1, pageSize: 20 })).data[0].itemCount).toBe(2)
  expect((prismaMock.order.findMany as jest.Mock).mock.calls[0][0].include._count.select).toEqual({
    items: { where: { orderPromotionId: null } },
    promotions: { where: { items: { some: {} } } },
  })
})
