// tests/unit/services/online-ordering/card/guards.test.ts
import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  assertCardOrderMoneyFrozenInTx,
  assertCardRefundGoesThroughOnlineOrders,
  assertNotCardOnlineOrderInTx,
  avisarCobroDobleSobrePedidoConTarjeta,
} from '@/services/online-ordering/card/guards'

const I = { venueId: 'v1', orderId: 'o1' }
const card = (status: string | null) =>
  ({
    paymentMode: 'CARD_ONLINE',
    charge: status ? { id: 'ch1', status, paymentIntentId: 'pi_1' } : null,
    order: { paymentStatus: status === 'CAPTURED' ? 'PAID' : 'PENDING' },
  }) as any

beforeEach(() => {
  prismaMock.onlineOrder.findFirst.mockReset()
  prismaMock.order.findUnique.mockReset()
  prismaMock.payment.findFirst.mockReset()
  ;(logAction as jest.Mock).mockClear()
})

describe('assertNotCardOnlineOrderInTx', () => {
  it('pedido de tarjeta → 409 ONLINE_ORDER_PAID_BY_CARD', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(card('AUTHORIZED'))
    await expect(assertNotCardOnlineOrderInTx(prismaMock, I)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ONLINE_ORDER_PAID_BY_CARD',
      message: 'Este pedido ya se pagó con tarjeta en línea. No lo cobres en caja.',
    })
    expect(prismaMock.onlineOrder.findFirst.mock.calls[0][0]!.where).toEqual({ orderId: 'o1', venueId: 'v1' })
  })

  it('pagar al recoger o cuenta normal → pasa (regresión)', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue({ paymentMode: 'PAY_AT_PICKUP', charge: null } as any)
    await expect(assertNotCardOnlineOrderInTx(prismaMock, I)).resolves.toBeUndefined()
    prismaMock.onlineOrder.findFirst.mockResolvedValue(null)
    await expect(assertNotCardOnlineOrderInTx(prismaMock, I)).resolves.toBeUndefined()
  })
})

describe('assertCardOrderMoneyFrozenInTx', () => {
  /** La cuenta con su pedido adentro, como la lee la guarda. */
  const laCuentaDe = ({ order, ...onlineOrder }: any) =>
    prismaMock.order.findUnique.mockResolvedValue({ workOrderId: null, paymentStatus: order.paymentStatus, onlineOrder } as any)

  it.each(['AUTHORIZED', 'CAPTURING', 'RELEASING'])('cargo %s → 409 con el texto del total fijo', async status => {
    laCuentaDe(card(status))
    await expect(assertCardOrderMoneyFrozenInTx(prismaMock, I)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ONLINE_ORDER_PAID_BY_CARD',
      message: 'Este pedido se pagó con tarjeta en línea por un total fijo; no se puede modificar.',
    })
  })

  it('🔴 «sólo rebaja» no la salta: el total de la tarjeta apartada es fijo', async () => {
    laCuentaDe(card('AUTHORIZED'))
    await expect(assertCardOrderMoneyFrozenInTx(prismaMock, I, { soloRebaja: true })).rejects.toMatchObject({
      code: 'ONLINE_ORDER_PAID_BY_CARD',
    })
  })

  // hz:a5bfc2b4:D1: cuánto se gastó del paquete en este pedido, ya con lo que regresó.
  const gastado = (quantity: number | null) => prismaMock.creditTransaction.aggregate.mockResolvedValue({ _sum: { quantity } } as any)
  const alRecoger = (paymentStatus = 'PENDING') => laCuentaDe({ paymentMode: 'PAY_AT_PICKUP', charge: null, order: { paymentStatus } })

  it('cargo CAPTURED → pasa (mandan las reglas de cuenta cobrada); pagar al recoger sin nada del paquete → pasa', async () => {
    gastado(null)
    laCuentaDe(card('CAPTURED'))
    await expect(assertCardOrderMoneyFrozenInTx(prismaMock, I)).resolves.toBe(true)
    alRecoger()
    await expect(assertCardOrderMoneyFrozenInTx(prismaMock, I)).resolves.toBe(true)
  })

  // 400 y no 409: la terminal cambia el texto de cualquier 409 por «La cuenta fue modificada por otra terminal.».
  it('🔴 con algo pagado con el paquete → 400 con su texto; si sólo rebaja o la venta ya se cerró, pasa sin preguntarlo', async () => {
    gastado(-1)
    alRecoger()
    await expect(assertCardOrderMoneyFrozenInTx(prismaMock, I)).rejects.toMatchObject({
      statusCode: 400,
      code: 'ONLINE_ORDER_PAID_WITH_PACK',
      message: 'Este pedido trae algo pagado con paquete: cóbralo o cancélalo completo.',
    })
    prismaMock.creditTransaction.aggregate.mockClear()
    await expect(assertCardOrderMoneyFrozenInTx(prismaMock, I, { soloRebaja: true })).resolves.toBe(true)
    // Reembolsada tampoco se puede ya cobrar ni cancelar: mandan las reglas de una venta cerrada.
    for (const cerrada of ['PAID', 'REFUNDED']) {
      alRecoger(cerrada)
      await expect(assertCardOrderMoneyFrozenInTx(prismaMock, I)).resolves.toBe(true)
    }
    expect(prismaMock.creditTransaction.aggregate).not.toHaveBeenCalled()
  })

  it('🔴 busca el gasto por los ids (el de la cuenta y el de su pedido guardado), nunca a través de la relación: ésa no usa índices', async () => {
    gastado(null)
    alRecoger()
    for (const [guardado, origen] of [
      [null, { orderId: 'o1' }],
      [{ id: 'g1' }, { OR: [{ orderId: 'o1' }, { guardadoId: 'g1' }] }],
    ] as const) {
      prismaMock.onlineOrderGuardado.findUnique.mockResolvedValue(guardado as any)
      await assertCardOrderMoneyFrozenInTx(prismaMock, I)
      expect(prismaMock.onlineOrderGuardado.findUnique).toHaveBeenLastCalledWith({ where: { orderId: 'o1' }, select: { id: true } })
      expect(prismaMock.creditTransaction.aggregate.mock.lastCall![0]!.where!.AND).toContainEqual(origen)
    }
  })

  it('🔴 una cuenta de la caja → se lee una vez, con su encargo y su pedido en línea, y nada del paquete', async () => {
    prismaMock.creditTransaction.aggregate.mockClear()
    prismaMock.onlineOrderGuardado.findUnique.mockClear()
    prismaMock.order.findUnique.mockResolvedValue({ workOrderId: null, paymentStatus: 'PENDING', onlineOrder: null } as any)
    await expect(assertCardOrderMoneyFrozenInTx(prismaMock, I)).resolves.toBe(false)
    expect(prismaMock.order.findUnique).toHaveBeenCalledTimes(1)
    expect(prismaMock.creditTransaction.aggregate).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrderGuardado.findUnique).not.toHaveBeenCalled()
  })
  it.each([{}, { soloRebaja: true as const }])('🔴 la cuenta de un encargo → 400 con su texto, con %j', async opciones => {
    prismaMock.order.findUnique.mockResolvedValue({ workOrderId: 'enc-1', paymentStatus: 'PARTIAL', onlineOrder: null } as any)
    await expect(assertCardOrderMoneyFrozenInTx(prismaMock, I, opciones)).rejects.toMatchObject({
      statusCode: 400,
      code: 'WORK_ORDER_ACCOUNT',
      message: 'Esta cuenta es de un encargo: se cambia en Encargos.',
    })
  })
})

describe('assertCardRefundGoesThroughOnlineOrders', () => {
  const R = { venueId: 'v1', paymentId: 'p1' }

  it('el cobro de Stripe del cargo sin viaOnlineOrders → 409 ONLINE_ORDER_REFUND_VIA_ONLINE_ORDERS', async () => {
    prismaMock.payment.findFirst.mockResolvedValue({ orderId: 'o1', processorId: 'pi_1' } as any)
    prismaMock.onlineOrder.findFirst.mockResolvedValue(card('CAPTURED'))
    await expect(assertCardRefundGoesThroughOnlineOrders(prismaMock, R)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ONLINE_ORDER_REFUND_VIA_ONLINE_ORDERS',
      message: 'Devuelve este pago desde Pedidos en línea para que regrese a la tarjeta del cliente.',
    })
  })

  it('con viaOnlineOrders pasa sin leer nada', async () => {
    await expect(assertCardRefundGoesThroughOnlineOrders(prismaMock, { ...R, viaOnlineOrders: true })).resolves.toBeUndefined()
    expect(prismaMock.payment.findFirst).not.toHaveBeenCalled()
  })

  it('otro pago de la misma cuenta (cobro tardío de la TPV) sigue su camino: sólo el de Stripe está protegido', async () => {
    prismaMock.payment.findFirst.mockResolvedValue({ orderId: 'o1', processorId: 'blumon-123' } as any)
    prismaMock.onlineOrder.findFirst.mockResolvedValue(card('CAPTURED'))
    await expect(assertCardRefundGoesThroughOnlineOrders(prismaMock, R)).resolves.toBeUndefined()
  })
})

describe('avisarCobroDobleSobrePedidoConTarjeta', () => {
  const D = { ...I, paymentId: 'p9', staffId: 's1', source: 'TPV' }

  it('cargo CAPTURED → bitácora ONLINE_ORDER_CARD_DOUBLE_PAYMENT', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(card('CAPTURED'))
    await avisarCobroDobleSobrePedidoConTarjeta(prismaMock, D)
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        action: 'ONLINE_ORDER_CARD_DOUBLE_PAYMENT',
        venueId: 'v1',
        entityId: 'o1',
        data: { paymentId: 'p9', chargeId: 'ch1', source: 'TPV' },
      }),
    )
  })

  it('cargo sin cobrar o cuenta normal → nada; un error de lectura no lanza', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(card('AUTHORIZED'))
    await avisarCobroDobleSobrePedidoConTarjeta(prismaMock, D)
    prismaMock.onlineOrder.findFirst.mockRejectedValue(new Error('db'))
    await expect(avisarCobroDobleSobrePedidoConTarjeta(prismaMock, D)).resolves.toBeUndefined()
    expect(logAction).not.toHaveBeenCalled()
  })
})
