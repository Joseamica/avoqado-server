jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { error: jest.fn(), warn: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/dashboard/reservationSettings.service', () => ({
  __esModule: true,
  getReservationSettings: jest.fn(async () => ({ scheduling: { noShowGraceMin: 15 } })),
}))
jest.mock('@/services/dashboard/reservation.dashboard.service', () => ({
  __esModule: true,
  RESERVATION_INCLUDE: {},
}))
// Las lecturas de la cuenta de la llegada (hz:e1c9f36f:D3: la suya o la que la recibió al juntarse) son las de verdad, sobre el
// simulacro de `prisma`; sólo la apertura dentro de la transacción se simula.
jest.mock('@/services/reservation/createOrderFromReservation', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/reservation/createOrderFromReservation'),
  abrirCuentaDeLaLlegadaEnTx: jest.fn(),
}))
jest.mock('@/services/reservation/reservationPrepaymentTender', () => ({
  __esModule: true,
  ensureReservationPrepaymentTender: jest.fn(),
}))
jest.mock('@/utils/serializableRetry', () => ({
  __esModule: true,
  withSerializableRetry: jest.fn((fn: any) => fn({})),
  // enTxDelKiosco abre con la red por traba real, sobre el `prisma.$transaction` falso de la prueba.
  withDeadlockRetry: jest.requireActual('@/utils/serializableRetry').withDeadlockRetry,
}))

import { prismaMock } from '@tests/__helpers__/setup'
import { checkInReservationAndOpenOrder } from '@/services/reservation/checkIn.service'
import { abrirCuentaDeLaLlegadaEnTx as createOrderFromReservation } from '@/services/reservation/createOrderFromReservation'
import { ensureReservationPrepaymentTender } from '@/services/reservation/reservationPrepaymentTender'

/**
 * Fase 0.C — wrapper COUNTER: check-in puro en tx + orden TPV fuera de la tx, respuesta PLANA
 * (spec tests 6, 10, 16, 20). Una orden preexistente NO es error.
 */
const NOW = new Date('2026-08-22T18:00:00.000Z')
const cmd = {
  reservationId: 'res-1',
  venueId: 'v1',
  actor: { type: 'HUMAN' as const, staffId: 'staff-1' },
  source: 'POS_ANDROID' as const,
  now: NOW,
}

function armReservation(status = 'CONFIRMED', extra: Record<string, unknown> = {}) {
  const row = {
    id: 'res-1',
    venueId: 'v1',
    confirmationCode: 'RES-1',
    status,
    startsAt: NOW,
    statusLog: [],
    productId: 'svc-1',
    productIds: [],
    ...extra,
  }
  prismaMock.venue.findUniqueOrThrow.mockResolvedValue({ organizationId: 'org-del-venue' } as any)
  prismaMock.product.findMany.mockResolvedValue([{ id: 'svc-1', name: 'Yoga', price: null, duration: 60 }] as any)
  // La lectura «¿trae anticipo pagado en línea?» (hz:fa9494ad:D14) contesta que no, salvo en sus pruebas.
  prismaMock.reservation.findFirst.mockImplementation(async (q: any) => (q?.where?.depositStatus ? null : row) as any)
  // D1: el candado del kiosco relee la clase de la reserva bloqueada (sin clase: cita suelta).
  ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValue([{ id: 'res-1', classSessionId: null }])
  prismaMock.reservation.updateMany.mockResolvedValue({ count: 1 } as any)
  prismaMock.reservation.findUniqueOrThrow.mockResolvedValue({ ...row, status: 'CHECKED_IN', checkedInAt: NOW } as any)
  prismaMock.activityLog.create.mockResolvedValue({} as any)
}

describe('checkInReservationAndOpenOrder', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(prismaMock))
    armReservation()
  })

  it('test 16/20: orden nueva → respuesta PLANA con los campos de la reserva en la raíz + services + orderId + orderCreated:true', async () => {
    ;(createOrderFromReservation as jest.Mock).mockResolvedValue({ orderId: 'ord-1', created: true })

    const r = await checkInReservationAndOpenOrder(cmd)

    // Lo que Reservation.kt decodifica: campos en raíz, sin sobre anidado.
    expect(r).toEqual(
      expect.objectContaining({ id: 'res-1', status: 'CHECKED_IN', confirmationCode: 'RES-1', orderId: 'ord-1', orderCreated: true }),
    )
    expect((r as any).reservation).toBeUndefined()
    expect(r.services).toEqual([{ id: 'svc-1', name: 'Yoga', price: null, duration: 60 }])
    expect(r.orderError).toBeUndefined()
    expect(createOrderFromReservation).toHaveBeenCalledWith(expect.anything(), {
      reservationId: 'res-1',
      venueId: 'v1',
      createdByStaffId: 'staff-1',
      noReabrirAnulada: false,
    })
  })

  it('orden viva preexistente → orderId de la existente, orderCreated:false (NO es error)', async () => {
    ;(createOrderFromReservation as jest.Mock).mockResolvedValue({ orderId: 'ord-old', created: false })
    const r = await checkInReservationAndOpenOrder(cmd)
    expect(r).toEqual(expect.objectContaining({ orderId: 'ord-old', orderCreated: false }))
    expect(r.orderError).toBeUndefined()
  })

  it('test 20: perdedor de carrera (P2002 sobre reservationId) → orderId del ganador releído fuera de tx, orderCreated:false', async () => {
    ;(createOrderFromReservation as jest.Mock).mockRejectedValue(
      Object.assign(new Error('Unique constraint'), { code: 'P2002', meta: { target: 'Order_reservationId_alive_or_merged_key' } }),
    )
    prismaMock.order.findFirst.mockResolvedValue({ id: 'ord-winner' } as any)

    const r = await checkInReservationAndOpenOrder(cmd)

    expect(r).toEqual(expect.objectContaining({ orderId: 'ord-winner', orderCreated: false }))
    expect(r.orderError).toBeUndefined()
    expect(prismaMock.order.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ reservationId: 'res-1', status: { notIn: ['CANCELLED', 'DELETED'] } }) }),
    )
  })

  it('test 6: la orden falla → 200 plano con orderId:null, orderCreated:false, orderError:ORDER_CREATION_FAILED + ActivityLog ORDER_FROM_RESERVATION_FAILED; el check-in NO se revierte', async () => {
    ;(createOrderFromReservation as jest.Mock).mockRejectedValue(new Error('sales disabled'))

    const r = await checkInReservationAndOpenOrder(cmd)

    expect(r).toEqual(
      expect.objectContaining({ status: 'CHECKED_IN', orderId: null, orderCreated: false, orderError: 'ORDER_CREATION_FAILED' }),
    )
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: 'ORDER_FROM_RESERVATION_FAILED',
        entityId: 'res-1',
        actorType: 'HUMAN',
        actorStaffId: 'staff-1',
      }),
    })
  })

  it('el check-in puro corre DENTRO de prisma.$transaction y la orden FUERA (withSerializableRetry aparte)', async () => {
    ;(createOrderFromReservation as jest.Mock).mockResolvedValue({ orderId: 'ord-1', created: true })
    await checkInReservationAndOpenOrder(cmd)
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    const { withSerializableRetry } = jest.requireMock('@/utils/serializableRetry')
    expect(withSerializableRetry).toHaveBeenCalledTimes(1)
    // hz:fa9494ad:D14: el cierre de la cuenta con anticipo exige que la transacción también repita un interbloqueo.
    expect(withSerializableRetry).toHaveBeenCalledWith(expect.any(Function), {
      timeoutMs: 15_000,
      maxWaitMs: 5_000,
      reintentarInterbloqueo: true,
      etiqueta: 'abrirOrden',
    })
    expect(ensureReservationPrepaymentTender).not.toHaveBeenCalled()
  })

  describe('hz:fa9494ad:D14 · reserva con anticipo pagado en línea', () => {
    const conAnticipo = () =>
      prismaMock.reservation.findFirst.mockImplementation(
        async (q: any) =>
          (q?.where?.depositStatus === 'PAID'
            ? { id: 'res-1' }
            : { id: 'res-1', venueId: 'v1', status: 'CONFIRMED', startsAt: NOW, statusLog: [], productId: 'svc-1', productIds: [] }) as any,
      )

    it('asegura el medio «Pagado en línea» ANTES de abrir la cuenta, fuera de su transacción', async () => {
      conAnticipo()
      const orden: string[] = []
      ;(ensureReservationPrepaymentTender as jest.Mock).mockImplementation(async () => void orden.push('medio'))
      ;(createOrderFromReservation as jest.Mock).mockImplementation(async () => (orden.push('cuenta'), { orderId: 'ord-1', created: true }))

      await checkInReservationAndOpenOrder(cmd)

      expect(orden).toEqual(['medio', 'cuenta'])
      expect(ensureReservationPrepaymentTender).toHaveBeenCalledWith(prismaMock, 'v1')
    })

    it('🔴 si el medio no se puede asegurar, la cuenta NO se abre: la llegada queda y contesta ORDER_CREATION_FAILED', async () => {
      conAnticipo()
      ;(ensureReservationPrepaymentTender as jest.Mock).mockRejectedValue(new Error('base ocupada'))

      const r = await checkInReservationAndOpenOrder(cmd)

      expect(createOrderFromReservation).not.toHaveBeenCalled()
      expect(r).toEqual(
        expect.objectContaining({ status: 'CHECKED_IN', orderId: null, orderCreated: false, orderError: 'ORDER_CREATION_FAILED' }),
      )
    })
  })

  // nuevo — la visita ya la pagó el pase
  it('reserva de pase ⇒ no abre orden por cobrar', async () => {
    prismaMock.aggregatorBooking.findUnique.mockResolvedValueOnce({ id: 'b1' } as any)
    ;(createOrderFromReservation as jest.Mock).mockResolvedValue({ orderId: 'ord-1', created: true })

    const r = await checkInReservationAndOpenOrder(cmd)

    expect(createOrderFromReservation).not.toHaveBeenCalled()
    expect(prismaMock.aggregatorBooking.findUnique).toHaveBeenCalledWith({ where: { reservationId: 'res-1' }, select: { id: true } })
    expect(r).toMatchObject({ id: 'res-1', status: 'CHECKED_IN', orderId: null, orderCreated: false })
    expect(r.services).toEqual([{ id: 'svc-1', name: 'Yoga', price: null, duration: 60 }])
    expect(r.orderError).toBeUndefined()
    expect('orderError' in r).toBe(false)
  })

  it('D6 · Codex A3 #4: si lo que corre DESPUÉS de guardar la llegada truena, la respuesta sigue siendo «applied» (la llave la guarda)', async () => {
    prismaMock.aggregatorBooking.findUnique.mockRejectedValueOnce(new Error('se cayó la conexión a la base'))

    const r = await checkInReservationAndOpenOrder(cmd)

    expect(r).toMatchObject({
      id: 'res-1',
      status: 'CHECKED_IN',
      outcome: 'applied',
      orderId: null,
      orderCreated: false,
      orderError: 'ORDER_CREATION_FAILED',
    })
    expect(createOrderFromReservation).not.toHaveBeenCalled()
  })

  // 0.e — la cola del kiosco reenvía el toque: un reenvío nunca reabre una venta.
  it('KIOSK ya registrada: devuelve la orden viva y NO crea otra, aunque la anterior se haya cancelado', async () => {
    armReservation('CHECKED_IN')
    // La orden del primer toque ya se canceló: hubo cuenta, pero ninguna sigue viva.
    prismaMock.order.findFirst.mockImplementation(((args: any) =>
      Promise.resolve(args?.where?.status ? null : { id: 'ord-cancelada' })) as any)
    ;(createOrderFromReservation as jest.Mock).mockResolvedValue({ orderId: 'ord-nueva', created: true })

    const r = await checkInReservationAndOpenOrder({
      ...cmd,
      actor: { type: 'SERVICE', servicePrincipalId: 'kiosk' },
      source: 'KIOSK',
    })

    expect(r).toMatchObject({ id: 'res-1', status: 'CHECKED_IN', orderId: null, orderCreated: false })
    expect('orderError' in r).toBe(false)
    expect(createOrderFromReservation).not.toHaveBeenCalled()
    expect(prismaMock.order.findFirst).toHaveBeenCalledWith({
      where: { reservationId: 'res-1', venueId: 'v1', status: { notIn: ['CANCELLED', 'DELETED'] } },
      select: { id: true },
    })
  })

  // Codex c1 #5 (hz:fa9494ad:D14): la llegada quedó guardada pero su cuenta nunca nació (p. ej. no se pudo asegurar el medio del
  // anticipo); el reintento del kiosco contestaba «ya llegaste» sin cuenta para siempre. Igual que recepción: la intenta otra vez.
  // Codex c2 #2: sólo la llegada que el kiosco registró con su lista o su código intentó abrir cuenta.
  it.each(['KIOSK_LIST', 'KIOSK_CODE'])(
    '🔴 KIOSK ya registrada por %s que nunca tuvo cuenta (su primer intento falló) ⇒ sí intenta abrirla, sin reabrir una anulada',
    async checkInMethod => {
      armReservation('CHECKED_IN', { checkInMethod, noShowCorrection: null })
      prismaMock.order.findFirst.mockResolvedValue(null)
      ;(createOrderFromReservation as jest.Mock).mockResolvedValue({ orderId: 'ord-1', created: true })

      const r = await checkInReservationAndOpenOrder({ ...cmd, actor: { type: 'SERVICE', servicePrincipalId: 'kiosk' }, source: 'KIOSK' })

      expect(createOrderFromReservation).toHaveBeenCalledTimes(1)
      expect(createOrderFromReservation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ noReabrirAnulada: true }))
      expect(r).toMatchObject({ outcome: 'already', orderId: 'ord-1', orderCreated: true })
    },
  )

  // Codex c2 #2 (regresión de c1 #5): la corrección de un «No asistió» (D4) y la llegada por QR o teléfono sólo registran asistencia:
  // nunca intentaron abrir cuenta. El reenvío del kiosco no la abre (ni aplica el anticipo ni cierra una venta), como antes de c1 #5.
  it.each([
    ['la corrección de un «No asistió»', { checkInMethod: 'KIOSK_LIST', noShowCorrection: { id: 'corr-1' } }],
    ['la llegada por QR', { checkInMethod: 'QR', noShowCorrection: null }],
    ['la llegada por teléfono', { checkInMethod: 'PHONE', noShowCorrection: null }],
    ['la llegada por QR verificada por el personal', { checkInMethod: 'STAFF', noShowCorrection: null }],
  ])('🔴 KIOSK ya registrada por %s, sin cuenta ⇒ NO la abre y contesta sin error', async (_caso, llegada) => {
    armReservation('CHECKED_IN', llegada)
    prismaMock.order.findFirst.mockResolvedValue(null)
    ;(createOrderFromReservation as jest.Mock).mockResolvedValue({ orderId: 'ord-1', created: true })

    const r = await checkInReservationAndOpenOrder({ ...cmd, actor: { type: 'SERVICE', servicePrincipalId: 'kiosk' }, source: 'KIOSK' })

    expect(createOrderFromReservation).not.toHaveBeenCalled()
    expect(r).toMatchObject({ outcome: 'already', orderId: null, orderCreated: false })
    expect('orderError' in r).toBe(false)
  })

  it('KIOSK ya registrada con orden viva ⇒ devuelve ESA orden', async () => {
    armReservation('CHECKED_IN')
    prismaMock.order.findFirst.mockResolvedValue({ id: 'ord-viva' } as any)

    const r = await checkInReservationAndOpenOrder({ ...cmd, actor: { type: 'SERVICE', servicePrincipalId: 'kiosk' }, source: 'KIOSK' })

    expect(r).toMatchObject({ orderId: 'ord-viva', orderCreated: false })
    expect(createOrderFromReservation).not.toHaveBeenCalled()
  })

  it('COUNTER ya registrada que nunca tuvo cuenta (su primer intento falló) ⇒ sí intenta abrirla', async () => {
    armReservation('CHECKED_IN')
    prismaMock.order.findFirst.mockResolvedValue(null)
    ;(createOrderFromReservation as jest.Mock).mockResolvedValue({ orderId: 'ord-1', created: true })

    const r = await checkInReservationAndOpenOrder(cmd)

    expect(createOrderFromReservation).toHaveBeenCalledTimes(1)
    // hz:a3cf9914:D27: «no reabrir la anulada» se decide dentro de la transacción que crea la cuenta.
    expect(createOrderFromReservation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ noReabrirAnulada: true }))
    expect(r).toMatchObject({ orderId: 'ord-1', orderCreated: true })
  })

  // hz:ea4f509b:D6 (dirección B): el POS imprime la comanda sólo con `applied`; con `already` enseña «Ya estaba así».
  it('D6 · llegada nueva ⇒ outcome «applied»; ya registrada ⇒ «already»', async () => {
    ;(createOrderFromReservation as jest.Mock).mockResolvedValue({ orderId: 'ord-1', created: true })
    expect(await checkInReservationAndOpenOrder(cmd)).toMatchObject({ outcome: 'applied' })

    armReservation('CHECKED_IN')
    prismaMock.order.findFirst.mockResolvedValue({ id: 'ord-1' } as any)
    expect(await checkInReservationAndOpenOrder(cmd)).toMatchObject({ outcome: 'already', orderId: 'ord-1', orderCreated: false })
  })

  it('D6 · COUNTER ya registrada cuya orden se canceló ⇒ NO abre otra (como el kiosco), outcome «already»', async () => {
    armReservation('CHECKED_IN')
    // Sin orden viva, pero sí hubo una (cancelada). Por lo que se pregunta, no por el orden de las lecturas (hz:a3cf9914:D27).
    prismaMock.order.findFirst.mockImplementation(((args: any) =>
      Promise.resolve(args?.where?.status ? null : { id: 'ord-cancelada' })) as any)
    ;(createOrderFromReservation as jest.Mock).mockResolvedValue({ orderId: 'ord-nueva', created: true })

    const r = await checkInReservationAndOpenOrder(cmd)

    expect(createOrderFromReservation).not.toHaveBeenCalled()
    expect(r).toMatchObject({ outcome: 'already', orderId: null, orderCreated: false })
    expect('orderError' in r).toBe(false)
  })

  // hz:fa9494ad:D14 (Codex c4 #2): GERENTE deshace una llegada con anticipo (su cuenta se anula con el reverso), la clienta llega de
  // verdad y la apertura de la segunda cuenta falla. Antes el reintento contestaba «ya registrada» sin cuenta para siempre: la cuenta
  // anulada por el deshacer contaba como «ya hubo cuenta».
  it('🔴 COUNTER ya registrada cuya única cuenta la anuló «Deshacer llegada» ⇒ SÍ intenta abrir la de la llegada vigente', async () => {
    armReservation('CHECKED_IN')
    prismaMock.order.findFirst.mockImplementation(((args: any) =>
      Promise.resolve(args?.where?.status || args?.where?.payments?.none ? null : { id: 'ord-deshecha' })) as any)
    ;(createOrderFromReservation as jest.Mock).mockResolvedValue({ orderId: 'ord-nueva', created: true })

    const r = await checkInReservationAndOpenOrder(cmd)

    expect(prismaMock.order.findFirst).toHaveBeenCalledWith({
      where: {
        reservationId: 'res-1',
        venueId: 'v1',
        payments: { none: { venueId: 'v1', idempotencyKey: { startsWith: 'resdep-undo:' } } },
      },
      select: { id: true },
    })
    expect(createOrderFromReservation).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ noReabrirAnulada: true }))
    expect(r).toMatchObject({ outcome: 'already', orderId: 'ord-nueva', orderCreated: true })
  })

  it('si el check-in puro truena (409), NO se intenta la orden', async () => {
    armReservation('NO_SHOW')
    await expect(checkInReservationAndOpenOrder(cmd)).rejects.toMatchObject({ statusCode: 409 })
    expect(createOrderFromReservation).not.toHaveBeenCalled()
  })
})
