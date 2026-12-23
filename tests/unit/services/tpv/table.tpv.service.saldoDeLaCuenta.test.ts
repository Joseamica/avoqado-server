/**
 * hz:d9cc7052:D2 (bloque 3): el plano de mesas dice cuánto FALTA de cada cuenta (`openOrders[].saldo`), con la misma aritmética que
 * «Ver cuenta» (`tarjetaDeLaCuenta`). Antes sólo mandaba `total`: una mesa de $199 con $160 abonados se veía en $199.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))

import { getTablesWithStatus } from '@/services/tpv/table.tpv.service'

const mesa = {
  id: 'm1',
  venueId: 'v1',
  number: '12',
  capacity: 2,
  shape: 'SQUARE',
  rotation: 0,
  status: 'OCCUPIED',
  positionX: 0.2,
  positionY: 0.3,
  isTabSlot: false,
  areaId: null,
  area: null,
  active: true,
  width: null,
  height: null,
  currentOrder: null,
}

const cuenta = (extra: Record<string, unknown> = {}) => ({
  id: 'o1',
  tableId: 'm1',
  orderNumber: 'A-1',
  covers: 2,
  version: 3,
  customerName: null,
  createdAt: new Date('2026-12-15T18:00:00Z'),
  _count: { items: 2 },
  servedById: null,
  servedBy: null,
  originSystem: 'AVOQADO',
  source: 'TPV',
  externalId: null,
  status: 'CONFIRMED',
  paymentStatus: 'PENDING',
  contratoDePrecio: 'IVA_INCLUIDO',
  subtotal: new Decimal('199.00'),
  discountAmount: new Decimal('0'),
  serviceChargeAmount: new Decimal('0'),
  taxAmount: new Decimal('0'),
  total: new Decimal('199.00'),
  thirdPartyCashDue: null,
  payments: [],
  ...extra,
})

it('sólo pide a la base los pagos que cuentan para el saldo (Codex código r1 #4)', async () => {
  prismaMock.order.findMany.mockResolvedValue([] as never)
  prismaMock.table.findMany.mockResolvedValue([] as never)

  await getTablesWithStatus('v1')

  const select = (prismaMock.order.findMany.mock.calls[0][0] as any).select
  expect(select.payments.where).toEqual({ status: { in: ['COMPLETED', 'PENDING', 'PROCESSING'] } })
})

const pago = (amount: string, extra: Record<string, unknown> = {}) => ({
  amount: new Decimal(amount),
  tipAmount: new Decimal('0'),
  type: 'REGULAR',
  status: 'COMPLETED',
  reopenedAmount: null,
  reopenedTipAmount: null,
  ...extra,
})

async function saldoDe(orden: Record<string, unknown>) {
  prismaMock.order.findMany.mockResolvedValue([orden] as any)
  prismaMock.table.findMany.mockResolvedValue([mesa] as any)
  const [m] = await getTablesWithStatus('v1')
  return m.openOrders![0].saldo
}

describe('getTablesWithStatus: lo que falta de cada cuenta', () => {
  it.each([
    ['sin abonos, falta todo', cuenta(), { total: 199, pagado: 0, restante: 199 }],
    ['con un abono, falta el resto', cuenta({ payments: [pago('160.00')] }), { total: 199, pagado: 160, restante: 39 }],
    [
      'la propina de un abono no es cuenta, aunque la columna `total` la traiga',
      cuenta({ total: new Decimal('209.00'), payments: [pago('100.00', { tipAmount: new Decimal('10.00') })] }),
      { total: 209, pagado: 110, restante: 99 },
    ],
    [
      'un abono devuelto que se reabre vuelve a deberse',
      cuenta({ payments: [pago('160.00'), pago('-60.00', { type: 'REFUND', reopenedAmount: new Decimal('60.00') })] }),
      { total: 199, pagado: 100, restante: 99 },
    ],
    [
      'un cobro en curso aparta su importe',
      cuenta({ payments: [pago('40.00', { status: 'PENDING' })] }),
      { total: 199, pagado: 0, restante: 159 },
    ],
    [
      'una cuenta regalada completa no debe nada',
      cuenta({ discountAmount: new Decimal('199.00'), total: new Decimal('0') }),
      { total: 0, pagado: 0, restante: 0 },
    ],
    [
      'una cuenta ya pagada no debe nada',
      cuenta({ paymentStatus: 'PAID', payments: [pago('199.00')] }),
      { total: 199, pagado: 199, restante: 0 },
    ],
  ])('%s', async (_caso, orden, esperado) => {
    expect(await saldoDe(orden)).toEqual(esperado)
  })

  it('de otro sistema o de reparto en efectivo no se sabe: null', async () => {
    expect(await saldoDe(cuenta({ originSystem: 'POS_SOFTRESTAURANT' }))).toBeNull()
    expect(await saldoDe(cuenta({ thirdPartyCashDue: new Decimal('20') }))).toBeNull()
  })

  it('no cambia lo que ya mandaba la cuenta', async () => {
    prismaMock.order.findMany.mockResolvedValue([cuenta({ payments: [pago('160.00')] })] as any)
    prismaMock.table.findMany.mockResolvedValue([mesa] as any)
    const [m] = await getTablesWithStatus('v1')
    expect(m.openOrders![0]).toMatchObject({ id: 'o1', orderNumber: 'A-1', total: 199, itemCount: 2, version: 3 })
    expect(Object.keys(m.openOrders![0]).sort()).toEqual(
      [
        'covers',
        'createdAt',
        'cuentaAparteDe',
        'id',
        'itemCount',
        'name',
        'orderNumber',
        'saldo',
        'total',
        'version',
        'waiterId',
        'waiterName',
      ].sort(),
    )
  })
})
