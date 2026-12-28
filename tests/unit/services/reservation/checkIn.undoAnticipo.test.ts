import type { Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/shared/writeRefundInTx', () => ({ bloquearCobroParaReembolso: jest.fn(), writeRefundInTx: jest.fn() }))
jest.mock('@/services/tpv/paymentEffects.service', () => ({ enqueueRefundPaymentEffectsInTx: jest.fn() }))
jest.mock('@/services/inventory/reverseSalePosting.service', () => ({ reverseSalePostingEnTx: jest.fn() }))
jest.mock('@/services/inventory/importeDelLote', () => ({ interruptorDeLotes: jest.fn(() => ({ prendido: false, loadedAt: null })) }))
jest.mock('@/services/shared/orderCancelGuard', () => ({
  assertNoLiveTerminalCharge: jest.fn(),
  devolverCanjesDeVentaAnuladaEnTx: jest.fn(),
}))
jest.mock('@/services/shared/tableOrderLock', () => ({ lockTableOrderScope: jest.fn(), lockOrdersForUpdate: jest.fn() }))
jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  cuentasDeSusComandas: jest.fn(),
  retirarComandasDeVentaAnulada: jest.fn(),
  tomarCandadoDeComandas: jest.fn(),
}))
jest.mock('@/services/tpv/table.tpv.service', () => ({ reconcileTableAfterOrderRemovedInTransaction: jest.fn() }))

import { bloquearCobroParaReembolso, writeRefundInTx } from '@/services/shared/writeRefundInTx'
import { enqueueRefundPaymentEffectsInTx } from '@/services/tpv/paymentEffects.service'
import { reverseSalePostingEnTx } from '@/services/inventory/reverseSalePosting.service'
import { assertNoLiveTerminalCharge, devolverCanjesDeVentaAnuladaEnTx } from '@/services/shared/orderCancelGuard'
import { lockOrdersForUpdate, lockTableOrderScope } from '@/services/shared/tableOrderLock'
import { cuentasDeSusComandas, retirarComandasDeVentaAnulada, tomarCandadoDeComandas } from '@/services/kds/kitchenTicketAuthoring.service'
import { reconcileTableAfterOrderRemovedInTransaction } from '@/services/tpv/table.tpv.service'

/**
 * hz:fa9494ad:D14 · pieza 4 — «Deshacer llegada» con el anticipo «Pagado en línea» aplicado a la cuenta de la llegada.
 *
 * El anticipo nace como un cobro COMPLETED de la cuenta. Con la regla de siempre («ya tiene un cobro») ninguna llegada con anticipo
 * se podría deshacer. Lo que sí debe seguir frenando es el dinero REAL: un cobro vivo, uno en curso o una factura.
 */
describe('D14 · deshacer la llegada con el anticipo pagado en línea', () => {
  const actor = { type: 'HUMAN' as const, staffId: 'staff-1' }
  const reserva = {
    id: 'res-1',
    venueId: 'venue-1',
    status: 'CHECKED_IN',
    confirmationCode: 'ABC123',
    customerId: null,
    statusLog: [
      { status: 'CONFIRMED', at: '2026-12-14T10:00:00Z', by: 'staff-9' },
      { status: 'CHECKED_IN', at: '2026-12-14T18:00:00Z', by: 'staff-1', source: 'DASHBOARD' },
    ],
  }
  const anticipo = {
    id: 'pay-ant',
    type: 'REGULAR',
    status: 'COMPLETED',
    amount: '200.00',
    tipAmount: '0.00',
    processorData: { reservationId: 'res-1' },
    tenderType: { systemKind: 'RESERVATION_PREPAYMENT' },
  }
  const tarjeta = {
    id: 'pay-card',
    type: 'REGULAR',
    status: 'COMPLETED',
    amount: '150.00',
    tipAmount: '10.00',
    processorData: null,
    tenderType: null,
  }
  const devolucionDeTarjeta = {
    id: 'ref-card',
    type: 'REFUND',
    status: 'COMPLETED',
    amount: '-150.00',
    tipAmount: '-10.00',
    processorData: { originalPaymentId: 'pay-card' },
    tenderType: null,
  }
  const cuenta = (payments: unknown[], status = 'COMPLETED') => [
    { id: 'ord-1', orderNumber: 'RES-1', status, paymentStatus: 'PAID', items: [{ externalId: 'reserva:res-1:0' }], payments },
  ]

  const loReservado = { id: 'res-1', productId: 'corte', productIds: [], partySize: 1, changedToReservationId: null }
  const cuentaConLoReservado = { reservation: loReservado, items: [{ productId: 'corte', quantity: 1, externalId: 'reserva:res-1:0' }] }
  /** Nadie separó nada: la consulta de otras cuentas con algo de la llegada no encuentra ninguna. */
  const soloSuyas =
    (filas: unknown[]) =>
    async ({ where }: any) =>
      where.items ? [] : filas
  /** `viva`: la cuenta que abrió la llegada. Las otras lecturas (¿la unieron?) no encuentran ninguna. */
  const lecturas = (viva: object | null, contenido: object = cuentaConLoReservado) =>
    jest.fn().mockImplementation(async ({ select }: any) => (select?.items ? contenido : select?.total ? viva : null))
  const viva = { id: 'ord-1', orderNumber: 'RES-1', paymentStatus: 'PAID', total: '200.00' }

  let tx: any
  beforeEach(() => {
    jest.clearAllMocks()
    tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'res-1' }]),
      reservation: {
        findFirst: jest.fn().mockResolvedValue({ ...reserva }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn(),
        findUniqueOrThrow: jest.fn().mockResolvedValue({ ...reserva, status: 'CONFIRMED' }),
      },
      order: {
        findMany: jest.fn().mockImplementation(soloSuyas(cuenta([anticipo]))),
        findFirst: lecturas(viva),
        count: jest.fn().mockResolvedValue(0),
        update: jest.fn().mockResolvedValue({ tableId: 'mesa-1' }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      payment: { count: jest.fn().mockResolvedValue(0) },
      cfdi: { count: jest.fn().mockResolvedValue(0) },
      cfdiGlobalOrden: { count: jest.fn().mockResolvedValue(0) },
      venue: { findUniqueOrThrow: jest.fn().mockResolvedValue({ organizationId: 'org-1' }) },
      activityLog: { create: jest.fn().mockResolvedValue({}) },
      idempotencyRequest: { updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      reservationNoShowCorrection: { findUnique: jest.fn().mockResolvedValue(null) },
      classSession: { count: jest.fn().mockResolvedValue(0) },
    }
    ;(cuentasDeSusComandas as jest.Mock).mockResolvedValue(['ord-1'])
    ;(lockTableOrderScope as jest.Mock).mockResolvedValue({ venueId: 'venue-1', tables: [], orders: [] })
    ;(retirarComandasDeVentaAnulada as jest.Mock).mockResolvedValue({ kdsOrderIds: [], kdsOrderItemIds: [] })
    ;(assertNoLiveTerminalCharge as jest.Mock).mockResolvedValue(undefined)
    ;(devolverCanjesDeVentaAnuladaEnTx as jest.Mock).mockResolvedValue({ pointsRefunded: 0, stampRewardsReturned: [], filasQuitadas: 0 })
    ;(bloquearCobroParaReembolso as jest.Mock).mockResolvedValue({
      original: { id: 'pay-ant', amount: '200.00', tipAmount: '0.00' },
      refundedSalesCents: 0,
      refundedTipsCents: 0,
    })
    ;(writeRefundInTx as jest.Mock).mockResolvedValue({ refundPaymentId: 'ref-ant', replay: false })
    ;(reverseSalePostingEnTx as jest.Mock).mockResolvedValue({ outcome: 'REVERSED', movements: 2 })
    ;(reconcileTableAfterOrderRemovedInTransaction as jest.Mock).mockResolvedValue({ tableFreed: true, tables: [] })
  })

  const cmd = () => ({
    reservationId: 'res-1',
    venueId: 'venue-1',
    actor,
    source: 'DASHBOARD' as const,
    now: new Date('2026-12-14T18:05:00Z'),
  })

  it('🔴 sólo el anticipo: se deshace, se anula el anticipo sin mover dinero y la cuenta queda cancelada', async () => {
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    const res = await undoCheckIn(tx, cmd(), tx)

    expect(res.outcome).toBe('UNDONE')
    expect(bloquearCobroParaReembolso).toHaveBeenCalledWith(tx, { venueId: 'venue-1', paymentId: 'pay-ant', expectedOrderId: 'ord-1' })
    expect(writeRefundInTx).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        originalPaymentId: 'pay-ant',
        venueId: 'venue-1',
        salesRefundCents: 20000,
        tipRefundCents: 0,
        refundedItems: [],
        reason: 'CANCELLED_ORDER',
        staffId: 'staff-1',
        idempotencyKey: 'resdep-undo:ord-1',
        tenderCommission: 'NONE',
        shift: 'INHERIT_ORIGINAL',
        // Codex c4 #1: el anticipo anulado vuelve a deberse si la cuenta debía (D19); un efectivo tardío ya no la deja «Pagada».
        reabreSaldo: true,
        skipNegativeCostObligation: true,
        viaReserva: true,
      }),
    )
    expect(enqueueRefundPaymentEffectsInTx).toHaveBeenCalledWith(tx, 'ref-ant', 'pay-ant')
    expect(reverseSalePostingEnTx).toHaveBeenCalledWith(tx, expect.objectContaining({ venueId: 'venue-1', orderId: 'ord-1' }))
    expect(tx.order.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'ord-1', venueId: 'venue-1' },
        data: expect.objectContaining({
          status: 'CANCELLED',
          kitchenPendingAt: null,
          specialRequests: 'Cancelada: Se deshizo la llegada',
        }),
      }),
    )
    // hz:nube0000:na59c6c6: la etiqueta con la que la llegada siguiente sabe que esa cuenta no es la suya, y lo que se avisa al guardar.
    expect(tx.order.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { tags: { push: ['llegada-deshecha', 'llegada-deshecha:res-1'] } } }),
    )
    expect(res.cuentaCancelada).toMatchObject({ orderId: 'ord-1', orderNumber: 'RES-1', hadBoundTable: false })
    expect(reconcileTableAfterOrderRemovedInTransaction).toHaveBeenCalledWith(tx, expect.anything(), 'ord-1')
    expect(retirarComandasDeVentaAnulada).toHaveBeenCalledWith(tx, 'venue-1', 'ord-1', expect.anything())
    expect(devolverCanjesDeVentaAnuladaEnTx).toHaveBeenCalledWith(tx, expect.objectContaining({ venueId: 'venue-1', orderId: 'ord-1' }))
    // El anticipo se queda en la reserva: su depósito no se toca (cancelarla lo devuelve como hoy).
    expect(tx.reservation.update).not.toHaveBeenCalled()
    expect(tx.reservation.updateMany.mock.calls[0][0].data).not.toHaveProperty('depositStatus')
    expect(tx.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'RESERVATION_DEPOSIT_UNAPPLIED', entity: 'Order', entityId: 'ord-1' }),
      }),
    )
    // hz:nube0000:na59c6c6: comandas → su cuenta, y sólo entonces se leen sus cobros, su contenido y se escribe la reserva (Codex código
    // r1 #7). El cobro, al final.
    const turno = (f: unknown) => (f as jest.Mock).mock.invocationCallOrder[0]
    expect(lockOrdersForUpdate).toHaveBeenCalledWith(tx, { venueId: 'venue-1', orderIds: ['ord-1'] })
    expect(turno(tomarCandadoDeComandas)).toBeLessThan(turno(lockOrdersForUpdate))
    expect(turno(lockOrdersForUpdate)).toBeLessThan(turno(tx.order.findMany))
    expect(turno(tx.order.findMany)).toBeLessThan(turno(tx.reservation.updateMany))
    expect(turno(tx.reservation.updateMany)).toBeLessThan(turno(bloquearCobroParaReembolso))
  })

  // Codex c1 #1: la apertura de la cuenta toma el MISMO candado de la fila de la reserva. Leer la reserva y sus cuentas ANTES de
  // tenerlo dejaba pasar una cuenta con anticipo que la apertura guardaba en medio: la reserva quedaba «Confirmada» con su anticipo vivo.
  it('🔴 toma el candado de la fila de la reserva ANTES de leer la reserva, sus cuentas y sus cobros', async () => {
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    await undoCheckIn(tx, cmd(), tx)

    const candados = (tx.$queryRaw.mock.calls as [string[] | Prisma.Sql, ...unknown[]][]).map(([trozos, ...valores]) => ({
      sql: ('strings' in trozos ? trozos.strings : trozos).join('?'),
      valores,
    }))
    const i = candados.findIndex(c => /FROM "Reservation" WHERE id = \? AND "venueId" = \? FOR UPDATE/.test(c.sql))
    expect(i).toBeGreaterThanOrEqual(0)
    expect(candados[i].valores).toEqual(['res-1', 'venue-1'])
    const candado = tx.$queryRaw.mock.invocationCallOrder[i]
    expect(candado).toBeLessThan(tx.reservation.findFirst.mock.invocationCallOrder[0])
    expect(candado).toBeLessThan(tx.order.findMany.mock.invocationCallOrder[0])
  })

  it('🔴 un cobro real vivo junto al anticipo: el rechazo de siempre, sin tocar nada', async () => {
    tx.order.findMany.mockImplementation(soloSuyas(cuenta([anticipo, tarjeta])))
    const { undoCheckIn, CHECK_IN_UNDO_HAS_PAYMENT } = await import('@/services/reservation/checkIn.service')

    const err = await undoCheckIn(tx, cmd(), tx).catch(e => e)

    expect(err).toBeInstanceOf(ConflictError)
    expect(err.code).toBe(CHECK_IN_UNDO_HAS_PAYMENT)
    // Ningún aviso manda a devolver ni a cancelar: esa cuenta puede traer también lo de otra persona.
    expect(err.message).toBe('Esta reserva ya tiene un cobro: mientras lo tenga, la llegada no se puede deshacer.')
    expect(tx.reservation.updateMany).not.toHaveBeenCalled()
    expect(writeRefundInTx).not.toHaveBeenCalled()
  })

  it('🔴 un cobro real ya devuelto completo no frena: se anula el anticipo', async () => {
    tx.order.findMany.mockImplementation(soloSuyas(cuenta([anticipo, tarjeta, devolucionDeTarjeta])))
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    const res = await undoCheckIn(tx, cmd(), tx)

    expect(res.outcome).toBe('UNDONE')
    expect(writeRefundInTx).toHaveBeenCalledWith(tx, expect.objectContaining({ originalPaymentId: 'pay-ant' }))
  })

  it('🔴 un cobro real devuelto a medias sigue frenando', async () => {
    const aMedias = { ...devolucionDeTarjeta, amount: '-100.00', tipAmount: '0.00' }
    tx.order.findMany.mockImplementation(soloSuyas(cuenta([anticipo, tarjeta, aMedias])))
    const { undoCheckIn, CHECK_IN_UNDO_HAS_PAYMENT } = await import('@/services/reservation/checkIn.service')

    await expect(undoCheckIn(tx, cmd(), tx)).rejects.toMatchObject({ code: CHECK_IN_UNDO_HAS_PAYMENT })
    expect(writeRefundInTx).not.toHaveBeenCalled()
  })

  it('🔴 sin anticipo y con su cuenta cobrada y reembolsada (ya no se debe): se suelta de la reserva y queda como historia', async () => {
    tx.order.findMany.mockImplementation(soloSuyas(cuenta([tarjeta, devolucionDeTarjeta])))
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    const res = await undoCheckIn(tx, cmd(), tx)

    expect(res).toMatchObject({ outcome: 'UNDONE', cuentaCancelada: null })
    expect(tx.order.update.mock.calls).toEqual([
      [
        {
          where: { id: 'ord-1', venueId: 'venue-1' },
          data: { reservationId: null, tags: { push: ['llegada-deshecha', 'llegada-deshecha:res-1'] } },
          select: { id: true },
        },
      ],
    ])
    expect(tx.activityLog.create.mock.calls[0][0].data.data).toMatchObject({ releasedOrderId: 'ord-1', releasedOrderNumber: 'RES-1' })
    expect(lockTableOrderScope).not.toHaveBeenCalled()
    expect(writeRefundInTx).not.toHaveBeenCalled()
  })

  it('🔴 el anticipo ya anulado (reintento): se deshace como hoy, sin escribir otra devolución', async () => {
    const yaAnulado = {
      ...devolucionDeTarjeta,
      id: 'ref-ant',
      amount: '-200.00',
      tipAmount: '0.00',
      processorData: { originalPaymentId: 'pay-ant' },
    }
    tx.order.findMany.mockImplementation(soloSuyas(cuenta([anticipo, yaAnulado], 'CANCELLED')))
    tx.order.findFirst = lecturas(null)
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    const res = await undoCheckIn(tx, cmd(), tx)

    expect(res.outcome).toBe('UNDONE')
    expect(writeRefundInTx).not.toHaveBeenCalled()
  })

  it('🔴 sin transacción con reintento (rechazo de un pase): con anticipo se rechaza como hoy', async () => {
    const { undoCheckIn, CHECK_IN_UNDO_HAS_PAYMENT } = await import('@/services/reservation/checkIn.service')

    await expect(undoCheckIn(tx, cmd())).rejects.toMatchObject({ code: CHECK_IN_UNDO_HAS_PAYMENT })
    expect(tx.reservation.updateMany).not.toHaveBeenCalled()
  })

  it('🔴 un cobro de terminal en curso frena antes de escribir la devolución', async () => {
    ;(assertNoLiveTerminalCharge as jest.Mock).mockRejectedValue(
      new ConflictError('cobro en curso', 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE'),
    )
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    await expect(undoCheckIn(tx, cmd(), tx)).rejects.toMatchObject({ code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE' })
    expect(writeRefundInTx).not.toHaveBeenCalled()
    expect(tx.order.update).not.toHaveBeenCalled()
  })

  it('🔴 otro cobro pendiente sobre la cuenta (en línea, por confirmar) frena', async () => {
    tx.payment.count.mockResolvedValue(1)
    const { undoCheckIn, CHECK_IN_UNDO_HAS_PAYMENT } = await import('@/services/reservation/checkIn.service')

    await expect(undoCheckIn(tx, cmd(), tx)).rejects.toMatchObject({ code: CHECK_IN_UNDO_HAS_PAYMENT })
    expect(tx.payment.count).toHaveBeenCalledWith({
      where: { venueId: 'venue-1', orderId: 'ord-1', status: { in: ['PENDING', 'PROCESSING'] } },
    })
    expect(writeRefundInTx).not.toHaveBeenCalled()
  })

  it('🔴 la cuenta ya facturada frena (factura individual viva)', async () => {
    tx.cfdi.count.mockResolvedValue(1)
    const { undoCheckIn, CHECK_IN_UNDO_HAS_PAYMENT } = await import('@/services/reservation/checkIn.service')

    await expect(undoCheckIn(tx, cmd(), tx)).rejects.toMatchObject({ code: CHECK_IN_UNDO_HAS_PAYMENT })
    expect(tx.cfdi.count).toHaveBeenCalledWith({
      where: { venueId: 'venue-1', orderId: 'ord-1', status: { notIn: ['CANCELLED', 'VALIDATION_FAILED', 'STAMP_FAILED'] } },
    })
    expect(writeRefundInTx).not.toHaveBeenCalled()
  })

  it('🔴 la cuenta dentro de una factura global frena', async () => {
    tx.cfdiGlobalOrden.count.mockResolvedValue(1)
    const { undoCheckIn, CHECK_IN_UNDO_HAS_PAYMENT } = await import('@/services/reservation/checkIn.service')

    await expect(undoCheckIn(tx, cmd(), tx)).rejects.toMatchObject({ code: CHECK_IN_UNDO_HAS_PAYMENT })
    expect(writeRefundInTx).not.toHaveBeenCalled()
  })

  it('🔴 mientras esperaba su cuenta alguien la canceló, pero su anticipo sigue vivo: el rechazo de siempre, sin tocar nada', async () => {
    tx.order.findFirst = jest.fn().mockImplementation(async () => null)
    tx.order.findFirst.mockResolvedValueOnce(viva)
    const { undoCheckIn, CHECK_IN_UNDO_HAS_PAYMENT } = await import('@/services/reservation/checkIn.service')

    await expect(undoCheckIn(tx, cmd(), tx)).rejects.toMatchObject({ code: CHECK_IN_UNDO_HAS_PAYMENT })
    expect(tx.reservation.updateMany).not.toHaveBeenCalled()
    expect(writeRefundInTx).not.toHaveBeenCalled()
  })

  it('🔴 otro producto en la cuenta frena antes de escribir nada (hz:nube0000:na59c6c6)', async () => {
    tx.order.findFirst = lecturas(viva, {
      ...cuentaConLoReservado,
      items: [...cuentaConLoReservado.items, { productId: 'shampoo', quantity: 1, externalId: null }],
    })
    const { undoCheckIn, CHECK_IN_UNDO_ORDER_HAS_ITEMS } = await import('@/services/reservation/checkIn.service')

    await expect(undoCheckIn(tx, cmd(), tx)).rejects.toMatchObject({
      code: CHECK_IN_UNDO_ORDER_HAS_ITEMS,
      message: 'Su cuenta RES-1 ya no trae sólo lo de la reserva: mientras siga así, la llegada no se puede deshacer.',
      details: { orderId: 'ord-1', orderNumber: 'RES-1' },
    })
    expect(tx.reservation.updateMany).not.toHaveBeenCalled()
    expect(writeRefundInTx).not.toHaveBeenCalled()
  })

  it('🔴 un canje en la cuenta: el rechazo de quitar el descuento tumba todo antes de la devolución', async () => {
    ;(devolverCanjesDeVentaAnuladaEnTx as jest.Mock).mockRejectedValue(new Error('No se puede modificar una orden ya pagada'))
    const { undoCheckIn } = await import('@/services/reservation/checkIn.service')

    await expect(undoCheckIn(tx, cmd(), tx)).rejects.toThrow(/pagada/)
    expect(writeRefundInTx).not.toHaveBeenCalled()
  })
})
