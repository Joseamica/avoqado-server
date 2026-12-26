import { prismaMock } from '../../../__helpers__/setup'
import { getOrder } from '@/services/mobile/order.mobile.service'

// hz:89bb2e77:D1: el ticket final del POS nombra cada pago; sin el nombre, «Vales» o «Tarjeta (otra terminal)» salía «Otra forma de pago».
const pago = (extra: Record<string, unknown>) => ({
  id: 'p1',
  amount: 100,
  tipAmount: 0,
  type: 'REGULAR',
  status: 'COMPLETED',
  method: 'OTHER',
  tenderType: null,
  tenderLabel: null,
  externalSource: null,
  thirdPartyCashAmount: null,
  createdAt: new Date('2026-12-14T18:00:00Z'),
  processedBy: null,
  ...extra,
})
const orden = (p: Record<string, unknown>) => ({
  id: 'o1',
  orderNumber: '7',
  status: 'COMPLETED',
  paymentStatus: 'PAID',
  type: 'TAKEOUT',
  source: 'AVOQADO_ANDROID',
  subtotal: 100,
  discountAmount: 0,
  taxAmount: 0,
  serviceChargeAmount: 0,
  tipAmount: 0,
  total: 100,
  contratoDePrecio: 'IVA_INCLUIDO',
  createdAt: new Date('2026-12-14T17:00:00Z'),
  items: [],
  serviceCharges: [],
  orderDiscounts: [],
  promotions: [],
  payments: [pago(p)],
})

describe('getOrder · nombre de la forma de pago de cada cobro', () => {
  it.each([
    ['el tipo de pago del negocio', { tenderLabel: 'Vales de despensa' }, 'Vales de despensa'],
    ['el nombre del catálogo gana', { tenderLabel: 'Vales', externalSource: 'Tarjeta (terminal externa)' }, 'Vales'],
    ['el nombre del catálogo sale tal cual', { tenderLabel: 'Tarjeta (terminal externa)' }, 'Tarjeta (terminal externa)'],
    ['sin catálogo, el botón que tocó la cajera', { externalSource: 'Tarjeta (terminal externa)' }, 'Tarjeta (otra terminal)'],
    ['efectivo sin nombre propio', { method: 'CASH' }, null],
    ['una nota interna no sale en el papel del cliente', { externalSource: 'Conciliación turno noche' }, null],
    // hz:9509ef76:D4: lo pagado dentro de una app sale con su nombre; el código crudo sigue sin llegar al papel.
    ['el código de una app sale con su nombre', { externalSource: 'UBER_EATS' }, 'Uber Eats'],
    ['ni la marca de una venta manual', { externalSource: 'DASHBOARD_MANUAL' }, null],
  ])('%s', async (_caso, extra, esperado) => {
    prismaMock.order.findUnique.mockResolvedValue(orden(extra))
    expect((await getOrder('v1', 'o1')).payments[0].tenderLabel).toBe(esperado)
  })

  it('🔴 hz:801a9cf9:D6: el reembolso de un pedido de app se llama como su cobro', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orden({ type: 'REFUND', amount: -100 }))
    // `getOrder` hace otras lecturas con `$queryRaw`: ésta sólo contesta la del nombre.
    prismaMock.$queryRaw.mockImplementation((sql: unknown) =>
      Promise.resolve(
        String(sql).includes('formaDePago') ? [{ id: 'p1', tenderLabel: null, externalSource: 'RAPPI', formaDePago: 'Rappi' }] : [],
      ),
    )
    expect((await getOrder('v1', 'o1')).payments[0]).toMatchObject({ amount: -100, tenderLabel: 'Rappi' })
  })

  it('los pide a la base en la misma consulta', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orden({}))
    await getOrder('v1', 'o1')
    const select = (prismaMock.order.findUnique as jest.Mock).mock.calls.at(-1)![0].include.payments.select
    expect(select).toMatchObject({ tenderLabel: true, externalSource: true })
  })
})
