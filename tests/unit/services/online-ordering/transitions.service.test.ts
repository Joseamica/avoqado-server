// tests/unit/services/online-ordering/transitions.service.test.ts
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { BadRequestError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.mock('@/services/kds/kitchenTicketAuthoring.service', () => ({
  __esModule: true,
  armarComandasTrasCommit: jest.fn(async () => undefined),
}))
jest.mock('@/services/kds/kitchenDisplayStations', () => ({ __esModule: true, debeMarcarCocina: jest.fn() }))
// hz:a8104ac8:D1: devolver los canjes al anular se prueba con la base en anularDevuelveCanjes.integration.test.ts.
jest.mock('@/services/shared/orderCancelGuard', () => ({
  __esModule: true,
  findLiveTerminalCharge: jest.fn(),
  devolverCanjesDeVentaAnuladaEnTx: jest.fn(async () => ({
    pointsRefunded: 0,
    stampRewardsReturned: [],
    filasQuitadas: 0,
    clientasConPremio: [],
  })),
}))
jest.mock('@/services/mobile/order.mobile.service', () => ({ __esModule: true, cancelOrder: jest.fn() }))
jest.mock('@/services/online-ordering/cortesiaDeFolio', () => ({ __esModule: true, despertarPasesTrasCommit: jest.fn() }))
jest.mock('@/services/online-ordering/notifications.service', () => ({
  __esModule: true,
  notifyOrderEvent: jest.fn(async () => undefined),
}))
jest.mock('@/services/online-ordering/settings.service', () => ({ __esModule: true, getSettings: jest.fn() }))
jest.mock('@/services/online-ordering/card/release.service', () => ({ __esModule: true, releaseCharge: jest.fn(async () => 'RELEASED') }))
jest.mock('@/services/online-ordering/card/capture.service', () => ({
  __esModule: true,
  acceptCardOnlineOrder: jest.fn(async () => ({ outcome: 'CONFIRMING_PAYMENT' })),
}))
jest.mock('@/services/online-ordering/folios.service', () => ({
  ...jest.requireActual('@/services/online-ordering/folios.service'),
  cerrarFolioEnCeroEnTx: jest.fn(async () => ({ cerrado: false })),
  trasCerrarFolioEnCero: jest.fn(),
}))
jest.mock('@/communication/sockets/managers/socketManager', () => ({
  __esModule: true,
  socketManager: { broadcastToVenue: jest.fn() },
}))
jest.mock('@/services/mobile/permission-override.mobile.service', () => ({
  ...jest.requireActual('@/services/mobile/permission-override.mobile.service'),
  exigirPinDeOperacionEnTx: jest.fn(),
  pinGastadoEnSuLlave: jest.fn(),
}))

import { socketManager } from '@/communication/sockets/managers/socketManager'
import { armarComandasTrasCommit } from '@/services/kds/kitchenTicketAuthoring.service'
import { debeMarcarCocina } from '@/services/kds/kitchenDisplayStations'
import { devolverCanjesDeVentaAnuladaEnTx, findLiveTerminalCharge } from '@/services/shared/orderCancelGuard'
import { cancelOrder } from '@/services/mobile/order.mobile.service'
import { despertarPasesTrasCommit } from '@/services/online-ordering/cortesiaDeFolio'
import { notifyOrderEvent } from '@/services/online-ordering/notifications.service'
import { getSettings } from '@/services/online-ordering/settings.service'
import { releaseCharge } from '@/services/online-ordering/card/release.service'
import { acceptCardOnlineOrder } from '@/services/online-ordering/card/capture.service'
import { cerrarFolioEnCeroEnTx, trasCerrarFolioEnCero } from '@/services/online-ordering/folios.service'
import {
  acceptOnlineOrder,
  cancelOnlineOrderByCustomer,
  casTransitionInTx,
  cancelOnlineOrderByStaff,
  expireOnlineOrder,
  markOnlineOrderDelivered,
  markOnlineOrderReady,
  rejectOnlineOrder,
} from '@/services/online-ordering/transitions.service'
import {
  AutorizacionNoSirveError,
  exigirPinDeOperacionEnTx,
  pinGastadoEnSuLlave,
} from '@/services/mobile/permission-override.mobile.service'

const D = (v: string) => new Prisma.Decimal(v)
const NOW = new Date('2026-10-14T18:30:00.000Z')
const base = { venueId: 'v1', orderId: 'ord1', staffId: 'staff1', now: NOW }
const OPEN = ['PENDING', 'CONFIRMED', 'PREPARING', 'READY']
const PAID = { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: D('206.00') }

const row = (o: { status?: string; order?: Record<string, unknown>; acceptDeadlineAt?: Date; requiresAcceptance?: boolean } = {}) => ({
  id: 'oo1',
  requiresAcceptance: o.requiresAcceptance ?? true,
  status: o.status ?? 'PENDING_ACCEPTANCE',
  paymentMode: 'PAY_AT_PICKUP',
  acceptDeadlineAt: o.acceptDeadlineAt ?? new Date(NOW.getTime() + 300_000),
  order: { orderNumber: 'WABCD', status: 'PENDING', paymentStatus: 'PENDING', paidAmount: D('0'), ...(o.order ?? {}) },
})

beforeEach(() => {
  ;(getSettings as jest.Mock).mockResolvedValue({ defaultPrepMinutes: 15 })
  ;(debeMarcarCocina as jest.Mock).mockResolvedValue(true)
  ;(findLiveTerminalCharge as jest.Mock).mockResolvedValue(null)
  ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => fn(prismaMock))
  ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValue([{ id: 'ord1' }]) // lockExistingOrderForPayment
  prismaMock.onlineOrder.findFirst.mockReset() // sin lecturas «Once» sobrantes de otra prueba
  prismaMock.onlineOrder.findFirst.mockResolvedValue(row() as any)
  prismaMock.onlineOrder.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.order.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.onlineOrderCharge.findUnique.mockReset() // por omisión sin cargo: pagar al recoger, igual que en 1a
  prismaMock.onlineOrderCharge.findUnique.mockResolvedValue(null)
  prismaMock.onlineOrderCharge.updateMany.mockResolvedValue({ count: 1 })
  ;(cancelOrder as jest.Mock).mockImplementation(async (_v: string, orderId: string, _r: unknown, _s: unknown, dentroDeLaTx: any) => {
    await dentroDeLaTx(prismaMock, { orderId })
  })
})

describe('acceptOnlineOrder', () => {
  it('S11 · «Mi equipo» en $0 por un beneficio: aceptar lo cierra pagado en la MISMA transacción, después del CAS', async () => {
    ;(cerrarFolioEnCeroEnTx as jest.Mock).mockResolvedValueOnce({ cerrado: true, postingId: 'post1', cas: { r: 'NOT_FOLIO' } })
    await expect(acceptOnlineOrder(base)).resolves.toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
    expect(cerrarFolioEnCeroEnTx).toHaveBeenCalledWith(prismaMock, {
      venueId: 'v1',
      orderId: 'ord1',
      marcarCocina: true,
      minutes: 15,
      reloj: expect.any(Function),
    })
    expect((cerrarFolioEnCeroEnTx as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(
      prismaMock.onlineOrder.updateMany.mock.invocationCallOrder[0],
    )
    // Después del commit: el vale de inventario (la comanda y los avisos ya los da la aceptación de hoy).
    expect(trasCerrarFolioEnCero).toHaveBeenCalledWith(
      { venueId: 'v1', orderId: 'ord1', staffId: 'staff1', marcarCocina: true, minutes: 15 },
      { cerrado: true, postingId: 'post1', cas: { r: 'NOT_FOLIO' } },
    )
  })

  it('S11 · el cierre en $0 no corre si el CAS de aceptar perdió (otro actor ganó)', async () => {
    prismaMock.onlineOrder.updateMany.mockResolvedValueOnce({ count: 0 })
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce(row() as any)
      .mockResolvedValueOnce({ status: 'ACCEPTED', acceptDeadlineAt: NOW } as any)
    await acceptOnlineOrder(base)
    expect(cerrarFolioEnCeroEnTx).not.toHaveBeenCalled()
  })

  it('aceptar un folio sin pagar responde PAYMENT_REQUIRED y no escribe nada', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ requiresAcceptance: false }) as any)
    await expect(acceptOnlineOrder(base)).resolves.toEqual({ outcome: 'PAYMENT_REQUIRED' })
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
  })

  it('aceptar un pedido de «Mi equipo» sin pagar sigue igual', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ requiresAcceptance: true }) as any)
    await expect(acceptOnlineOrder(base)).resolves.toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
  })

  it('un folio ya cobrado (PAID) sí se acepta', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(
      row({ requiresAcceptance: false, order: { paymentStatus: 'PAID', paidAmount: D('10') } }) as any,
    )
    await expect(acceptOnlineOrder(base)).resolves.toMatchObject({ outcome: 'OK' })
  })

  it('CAS desde «por aceptar» con la hora vigente; confirma la Order sólo si sigue PENDING; arma comanda, avisa y audita', async () => {
    const r = await acceptOnlineOrder({ ...base, estimatedMinutes: 20 })

    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.where).toEqual({ id: 'oo1', status: { in: ['PENDING_ACCEPTANCE'] }, acceptDeadlineAt: { gt: NOW } })
    expect(cas.data).toEqual({ status: 'ACCEPTED', acceptedAt: NOW, estimatedReadyAt: new Date(NOW.getTime() + 20 * 60_000) })

    const orderUpdate = prismaMock.order.updateMany.mock.calls[0][0] as any
    expect(orderUpdate.where).toEqual({ id: 'ord1', venueId: 'v1', status: { in: ['PENDING'] } })
    expect(orderUpdate.data).toEqual({ status: 'CONFIRMED', kitchenPendingAt: NOW })

    expect(r).toEqual({ outcome: 'OK', status: 'ACCEPTED', estimatedReadyAt: new Date(NOW.getTime() + 20 * 60_000).toISOString() })
    expect(debeMarcarCocina).toHaveBeenCalledWith('v1', { orderId: 'ord1' })
    expect(armarComandasTrasCommit).toHaveBeenCalledWith('v1', 'ord1', 'ROUND')
    expect(notifyOrderEvent).toHaveBeenCalledWith('ord1', 'ACCEPTED')
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_ORDER_ACCEPTED', staffId: 'staff1' }))
  })

  it('M-7: el socket de la bandeja lleva el estado de la cuenta cuando esta transición la movió, y no lo inventa si no', async () => {
    await acceptOnlineOrder(base)
    expect(socketManager.broadcastToVenue).toHaveBeenCalledWith(
      'v1',
      'order_updated',
      expect.objectContaining({ orderId: 'ord1', onlineStatus: 'ACCEPTED', status: 'CONFIRMED' }),
    )
    ;(socketManager.broadcastToVenue as jest.Mock).mockClear()
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ order: PAID }) as any)
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 }) // la cuenta cobrada no se reabre
    await acceptOnlineOrder(base)
    const payload = (socketManager.broadcastToVenue as jest.Mock).mock.calls[0][2]
    expect(payload).toMatchObject({ onlineStatus: 'ACCEPTED' })
    expect(payload).not.toHaveProperty('status')
  })

  it('sin minutos usa el tiempo de preparación del negocio', async () => {
    await acceptOnlineOrder(base)
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.data.estimatedReadyAt).toEqual(new Date(NOW.getTime() + 15 * 60_000))
  })

  it('sin comanda que marcar no deja marca ni arma comanda (igual que el cobro)', async () => {
    ;(debeMarcarCocina as jest.Mock).mockResolvedValue(false)
    await acceptOnlineOrder(base)
    expect((prismaMock.order.updateMany.mock.calls[0][0] as any).data).toEqual({ status: 'CONFIRMED' })
    expect(armarComandasTrasCommit).not.toHaveBeenCalled()
  })

  it('el reloj se toma DESPUÉS del candado: esperar la orden no estira la hora límite (R1)', async () => {
    const antes = new Date('2026-10-14T18:39:59.000Z')
    const despues = new Date('2026-10-14T18:40:01.000Z')
    jest.useFakeTimers({ now: antes, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] })
    try {
      ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(async () => {
        jest.setSystemTime(despues) // la espera del candado cruzó la hora límite (18:40:00)
        return [{ id: 'ord1' }]
      })
      prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ acceptDeadlineAt: new Date('2026-10-14T18:40:00.000Z') }) as any)
      await acceptOnlineOrder({ venueId: 'v1', orderId: 'ord1', staffId: 'staff1' }) // sin `now`: reloj real
      const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
      expect(cas.where.acceptDeadlineAt).toEqual({ gt: despues })
      expect(cas.data.acceptedAt).toEqual(despues)
    } finally {
      jest.useRealTimers()
    }
  })

  it('si aceptar pierde por la hora, se vence ahí mismo y responde EXPIRED (R1)', async () => {
    const vencida = new Date(NOW.getTime() - 1_000)
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce(row({ acceptDeadlineAt: vencida }) as any) // aceptar: lectura bajo el candado
      .mockResolvedValueOnce({ status: 'PENDING_ACCEPTANCE', acceptDeadlineAt: vencida } as any) // relectura tras perder el CAS
      .mockResolvedValueOnce(row({ acceptDeadlineAt: vencida }) as any) // vencer: lectura bajo el candado
    prismaMock.onlineOrder.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 })

    await expect(acceptOnlineOrder(base)).resolves.toEqual({ outcome: 'STALE', status: 'EXPIRED' })
    expect((prismaMock.onlineOrder.updateMany.mock.calls[1][0] as any).data).toMatchObject({ status: 'EXPIRED', expiredAt: NOW })
    expect(notifyOrderEvent).toHaveBeenCalledWith('ord1', 'EXPIRED')
    expect(notifyOrderEvent).not.toHaveBeenCalledWith('ord1', 'ACCEPTED')
  })

  it('una Order cancelada por otra vía no se revive: el pedido se sincroniza a CANCELLED_BY_STAFF y se avisa DESPUÉS del commit (R2)', async () => {
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce(row({ order: { status: 'CANCELLED' } }) as any)
      .mockResolvedValueOnce({ status: 'CANCELLED_BY_STAFF' } as any)
    prismaMock.onlineOrder.findMany.mockResolvedValue([
      { id: 'oo1', orderId: 'ord1', venueId: 'v1', order: { orderNumber: 'WABCD', status: 'CANCELLED' } },
    ] as any)
    let committed = false
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => {
      const r = await fn(prismaMock)
      committed = true
      return r
    })
    const avisoTrasCommit: boolean[] = []
    ;(notifyOrderEvent as jest.Mock).mockImplementation(async () => {
      avisoTrasCommit.push(committed)
    })

    await expect(acceptOnlineOrder(base)).resolves.toEqual({ outcome: 'STALE', status: 'CANCELLED_BY_STAFF' })
    const sync = prismaMock.onlineOrder.findMany.mock.calls[0][0] as any
    expect(sync.where).toMatchObject({ venueId: 'v1', orderId: 'ord1', order: { status: { in: ['CANCELLED', 'DELETED'] } } })
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.where).toEqual({ id: 'oo1', status: { in: ['PENDING_ACCEPTANCE', 'AWAITING_ARRIVAL', 'ACCEPTED', 'READY'] } })
    expect(cas.data).toMatchObject({ status: 'CANCELLED_BY_STAFF', cancelledBy: 'ORDER_CANCELLED_ELSEWHERE' })
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    // I-1: el comensal y la bandeja se enteran UNA vez, con el texto neutro de «cancelado», y sólo después del commit.
    expect(notifyOrderEvent).toHaveBeenCalledTimes(1)
    expect(notifyOrderEvent).toHaveBeenCalledWith('ord1', 'CANCELLED')
    expect(avisoTrasCommit).toEqual([true])
    expect(socketManager.broadcastToVenue).toHaveBeenCalledWith(
      'v1',
      'order_updated',
      expect.objectContaining({ orderId: 'ord1', onlineStatus: 'CANCELLED_BY_STAFF', status: 'CANCELLED' }),
    )
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ONLINE_ORDER_CANCELLED_BY_STAFF', entityId: 'oo1', staffId: null }),
    )
    expect(armarComandasTrasCommit).not.toHaveBeenCalled()
  })

  it('R2: si otra pasada ya cerró el pedido (el CAS de la fila pierde), esta transición no avisa', async () => {
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce(row({ order: { status: 'CANCELLED' } }) as any)
      .mockResolvedValueOnce({ status: 'CANCELLED_BY_STAFF' } as any)
    prismaMock.onlineOrder.findMany.mockResolvedValue([
      { id: 'oo1', orderId: 'ord1', venueId: 'v1', order: { orderNumber: 'WABCD', status: 'CANCELLED' } },
    ] as any)
    prismaMock.onlineOrder.updateMany.mockResolvedValue({ count: 0 })

    await expect(acceptOnlineOrder(base)).resolves.toEqual({ outcome: 'STALE', status: 'CANCELLED_BY_STAFF' })
    expect(notifyOrderEvent).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('un pedido ya cobrado se acepta aunque haya pasado la hora, sin reabrir la Order, y la cocina se entera (R1, hz:15ec4b14:D2)', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ order: PAID, acceptDeadlineAt: new Date(NOW.getTime() - 60_000) }) as any)
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 }) // la Order COMPLETED no está en `PENDING`

    await expect(acceptOnlineOrder(base)).resolves.toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.where.acceptDeadlineAt).toBeUndefined()
    const [intento, marca] = prismaMock.order.updateMany.mock.calls.map((c: any[]) => c[0])
    expect(intento.where.status).toEqual({ in: ['PENDING'] })
    // Sólo la marca de cocina, sin tocar su estado; lo que ya tenía comanda no se repite (`kitchenTicketAuthoring`).
    expect(marca).toEqual({
      where: { id: 'ord1', venueId: 'v1', status: { notIn: ['CANCELLED', 'DELETED'] } },
      data: { kitchenPendingAt: NOW },
    })
    expect(armarComandasTrasCommit).toHaveBeenCalledTimes(1)
    expect(armarComandasTrasCommit).toHaveBeenCalledWith('v1', 'ord1', 'ROUND')
  })

  it('si otro ganó (count 0) responde STALE con el estado vigente y NO toca la Order ni avisa', async () => {
    prismaMock.onlineOrder.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce(row() as any)
      .mockResolvedValueOnce({ status: 'ACCEPTED', acceptDeadlineAt: new Date(NOW.getTime() + 300_000) } as any)
    await expect(acceptOnlineOrder(base)).resolves.toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    expect(notifyOrderEvent).not.toHaveBeenCalled()
  })

  it('una orden de otro negocio o inexistente es NOT_FOUND (el candado no la encuentra)', async () => {
    ;(prismaMock.$queryRaw as jest.Mock).mockResolvedValue([])
    await expect(acceptOnlineOrder(base)).resolves.toEqual({ outcome: 'NOT_FOUND' })
  })
})

describe('rejectOnlineOrder', () => {
  it('REJECTED con motivo; la Order abierta se cancela; avisa y audita', async () => {
    const r = await rejectOnlineOrder({ ...base, reason: 'OUT_OF_ITEMS', note: 'sin pollo' })
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.data).toEqual({ status: 'REJECTED', rejectReason: 'OUT_OF_ITEMS', rejectNote: 'sin pollo', rejectedAt: NOW })
    const orderUpdate = prismaMock.order.updateMany.mock.calls[0][0] as any
    expect(orderUpdate.where.status).toEqual({ in: OPEN })
    expect(orderUpdate.data).toEqual({ status: 'CANCELLED' })
    expect(findLiveTerminalCharge).toHaveBeenCalledWith(prismaMock, { venueId: 'v1', orderId: 'ord1' })
    expect(r).toEqual({ outcome: 'OK', status: 'REJECTED' })
    expect(notifyOrderEvent).toHaveBeenCalledWith('ord1', 'REJECTED')
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_ORDER_REJECTED' }))
  })

  // hz:00e03653:D9: lo que regresa el rechazo (puntos, premio) se firma con quien rechazó; si falló la tarjeta, no fue nadie.
  it.each([
    ['OUT_OF_ITEMS', base.staffId],
    ['PAYMENT_FAILED', null],
  ])('rechazo por %s: sus canjes regresados y su renglón van a nombre de %s', async (reason, quien) => {
    await rejectOnlineOrder({ ...base, reason: reason as any })
    expect((devolverCanjesDeVentaAnuladaEnTx as jest.Mock).mock.calls[0][1].staffId ?? null).toBe(quien)
    expect((logAction as jest.Mock).mock.calls.map(([a]) => [a.action, a.staffId ?? null])).toEqual([['ONLINE_ORDER_REJECTED', quien]])
  })

  it('M-7: el socket del rechazo dice que la cuenta quedó cancelada', async () => {
    await rejectOnlineOrder({ ...base, reason: 'OUT_OF_ITEMS' })
    expect(socketManager.broadcastToVenue).toHaveBeenCalledWith(
      'v1',
      'order_updated',
      expect.objectContaining({ onlineStatus: 'REJECTED', status: 'CANCELLED' }),
    )
  })

  it('M-1: si la cuenta NO se pudo cancelar (ya cerrada sin dinero, p. ej. una cortesía), todo se revierte y responde STALE sin avisar', async () => {
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce(row({ order: { status: 'COMPLETED' } }) as any)
      .mockResolvedValueOnce({ status: 'PENDING_ACCEPTANCE' } as any) // relectura después de revertir
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 })
    let revertida = false
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => {
      try {
        return await fn(prismaMock)
      } catch (error) {
        revertida = true // Prisma revierte la transacción cuando el callback lanza
        throw error
      }
    })

    await expect(rejectOnlineOrder({ ...base, reason: 'TOO_BUSY' })).resolves.toEqual({ outcome: 'STALE', status: 'PENDING_ACCEPTANCE' })
    expect(revertida).toBe(true)
    expect(notifyOrderEvent).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    expect(socketManager.broadcastToVenue).not.toHaveBeenCalled()
  })

  it('M-1: vencer tampoco responde OK si la cuenta no se canceló', async () => {
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce(row({ order: { status: 'COMPLETED' }, acceptDeadlineAt: NOW }) as any)
      .mockResolvedValueOnce({ status: 'PENDING_ACCEPTANCE' } as any)
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 })
    await expect(expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })).resolves.toEqual({
      outcome: 'STALE',
      status: 'PENDING_ACCEPTANCE',
    })
    expect(notifyOrderEvent).not.toHaveBeenCalled()
  })

  it('con dinero en la cuenta no toca nada: HAS_PAYMENTS (R1)', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ order: PAID }) as any)
    await expect(rejectOnlineOrder({ ...base, reason: 'TOO_BUSY' })).resolves.toEqual({ outcome: 'HAS_PAYMENTS' })
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
  })

  it('con un cobro de terminal en curso tampoco: HAS_PAYMENTS (§C.6)', async () => {
    ;(findLiveTerminalCharge as jest.Mock).mockResolvedValue({ requestId: 'tpr1' })
    await expect(rejectOnlineOrder({ ...base, reason: 'TOO_BUSY' })).resolves.toEqual({ outcome: 'HAS_PAYMENTS' })
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
  })

  it('R46: un folio (`requiresAcceptance:false`) no se rechaza: STALE con su estado, sin escribir ni avisar (se quita con «Cancelar folio»)', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ requiresAcceptance: false }) as any)
    await expect(rejectOnlineOrder({ ...base, reason: 'OTHER' })).resolves.toEqual({ outcome: 'STALE', status: 'PENDING_ACCEPTANCE' })
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    expect(notifyOrderEvent).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })
})

describe('expireOnlineOrder', () => {
  it('R52: con un reloj (el trabajo de cada 30 s), la hora se lee DESPUÉS del candado: el CAS y `expiredAt` usan la hora de la escritura', async () => {
    const PASADA = new Date('2026-10-14T18:30:00.000Z')
    const BAJO_CANDADO = new Date('2026-10-14T18:30:07.000Z')
    let ahora = PASADA
    ;(prismaMock.$queryRaw as jest.Mock).mockImplementation(async () => {
      ahora = BAJO_CANDADO // la espera del candado de la orden
      return [{ id: 'ord1' }]
    })
    await expect(expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', reloj: () => ahora })).resolves.toEqual({
      outcome: 'OK',
      status: 'EXPIRED',
    })
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.where.acceptDeadlineAt).toEqual({ lte: BAJO_CANDADO })
    expect(cas.data).toEqual({ status: 'EXPIRED', expiredAt: BAJO_CANDADO })
  })

  it('S9: vencer un folio con premio: el premio regresa en la misma transacción y la cuenta sigue en $134 (sólo cambia su estado)', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(
      row({ requiresAcceptance: false, acceptDeadlineAt: NOW, order: { paidAmount: D('0') } }) as any,
    )
    ;(devolverCanjesDeVentaAnuladaEnTx as jest.Mock).mockResolvedValueOnce({
      pointsRefunded: 0,
      stampRewardsReturned: ['csr1'],
      filasQuitadas: 1,
      clientasConPremio: ['cana'],
    })

    await expect(expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })).resolves.toEqual({ outcome: 'OK', status: 'EXPIRED' })

    expect(devolverCanjesDeVentaAnuladaEnTx).toHaveBeenCalledWith(prismaMock, {
      venueId: 'v1',
      orderId: 'ord1',
      camino: 'pedidoEnLinea:EXPIRE',
    })
    const devolver = (devolverCanjesDeVentaAnuladaEnTx as jest.Mock).mock.invocationCallOrder[0]
    expect(prismaMock.onlineOrder.updateMany.mock.invocationCallOrder[0]).toBeLessThan(devolver)
    expect(devolver).toBeLessThan(prismaMock.order.updateMany.mock.invocationCallOrder[0])
    // La cuenta no se recalcula: sólo su estado. La cortesía conserva los $85 y el total sigue en el precio que vio la clienta.
    expect((prismaMock.order.updateMany.mock.calls[0][0] as any).data).toEqual({ status: 'CANCELLED' })
    // Después del commit, el pase de Wallet de la clienta se despierta.
    expect(despertarPasesTrasCommit).toHaveBeenCalledWith('v1', ['cana'])
    expect((despertarPasesTrasCommit as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(
      prismaMock.order.updateMany.mock.invocationCallOrder[0],
    )
  })

  it('S9: si la transición no gana (STALE), nada se despierta', async () => {
    prismaMock.onlineOrder.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce(row() as any)
      .mockResolvedValueOnce({ status: 'ACCEPTED', acceptDeadlineAt: NOW } as any)
    await expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })
    expect(devolverCanjesDeVentaAnuladaEnTx).not.toHaveBeenCalled()
    expect(despertarPasesTrasCommit).not.toHaveBeenCalled()
  })

  it('sólo vence si la hora ya pasó y se audita con actor de sistema', async () => {
    const r = await expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.where).toEqual({ id: 'oo1', status: { in: ['PENDING_ACCEPTANCE'] }, acceptDeadlineAt: { lte: NOW } })
    expect(cas.data).toEqual({ status: 'EXPIRED', expiredAt: NOW })
    expect(r).toEqual({ outcome: 'OK', status: 'EXPIRED' })
    expect(notifyOrderEvent).toHaveBeenCalledWith('ord1', 'EXPIRED')
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_ORDER_EXPIRED', staffId: null }))
  })

  it('si el restaurante aceptó justo antes (count 0) es STALE y no avisa', async () => {
    prismaMock.onlineOrder.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce(row() as any)
      .mockResolvedValueOnce({ status: 'ACCEPTED', acceptDeadlineAt: NOW } as any)
    await expect(expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })).resolves.toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
    expect(notifyOrderEvent).not.toHaveBeenCalled()
  })

  it('una cuenta ya cobrada no se vence: HAS_PAYMENTS (el job lo cuenta como noop)', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ order: PAID }) as any)
    await expect(expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })).resolves.toEqual({ outcome: 'HAS_PAYMENTS' })
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
  })

  describe('R44: un folio cuyo abono se reembolsó completo (cuenta PARTIAL con dinero neto 0)', () => {
    const PARCIAL = { paymentStatus: 'PARTIAL', paidAmount: D('50.00') }
    const folio = (requiresAcceptance = false) => row({ requiresAcceptance, acceptDeadlineAt: NOW, order: PARCIAL })
    /** Σ de los Payment COMPLETED de la cuenta (los reembolsos son filas negativas). */
    const neto = (amount: string, tipAmount = '0') =>
      prismaMock.payment.groupBy.mockResolvedValue([{ orderId: 'ord1', _sum: { amount: D(amount), tipAmount: D(tipAmount) } }])
    beforeEach(() => prismaMock.payment.groupBy.mockResolvedValue([]))

    it('vence (EXPIRED) SIN cancelar la cuenta; el CAS repite estado, hora y requiresAcceptance:false', async () => {
      prismaMock.onlineOrder.findFirst.mockResolvedValue(folio() as any)
      neto('0.00')
      await expect(expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })).resolves.toEqual({ outcome: 'OK', status: 'EXPIRED' })

      const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
      expect(cas.where).toEqual({
        id: 'oo1',
        status: { in: ['PENDING_ACCEPTANCE'] },
        acceptDeadlineAt: { lte: NOW },
        requiresAcceptance: false,
      })
      expect(cas.data).toEqual({ status: 'EXPIRED', expiredAt: NOW })
      expect(prismaMock.order.updateMany).not.toHaveBeenCalled() // la cuenta queda como la dejó el reembolso
      // S9 (decisión 15 del plan): la venta no se anula, pero sus beneficios sí regresan a la clienta (y su fila queda como cortesía).
      expect(devolverCanjesDeVentaAnuladaEnTx).toHaveBeenCalledWith(prismaMock, {
        venueId: 'v1',
        orderId: 'ord1',
        camino: 'pedidoEnLinea:EXPIRE',
      })
      // El neto se lee bajo el candado, sólo de esta cuenta y de lo COMPLETED.
      expect(prismaMock.payment.groupBy).toHaveBeenCalledWith(
        expect.objectContaining({ by: ['orderId'], where: { orderId: { in: ['ord1'] }, status: 'COMPLETED' } }),
      )
      expect((prismaMock.$queryRaw as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
        prismaMock.payment.groupBy.mock.invocationCallOrder[0],
      )
      expect(notifyOrderEvent).toHaveBeenCalledWith('ord1', 'EXPIRED')
      expect(socketManager.broadcastToVenue).toHaveBeenCalledWith(
        'v1',
        'order_updated',
        expect.objectContaining({ onlineStatus: 'EXPIRED' }),
      )
      const payload = (socketManager.broadcastToVenue as jest.Mock).mock.calls[0][2]
      expect(payload).not.toHaveProperty('status') // la cuenta no se movió
    })

    it('con dinero neto (un abono que sigue) NO vence: HAS_PAYMENTS (R18)', async () => {
      prismaMock.onlineOrder.findFirst.mockResolvedValue(folio() as any)
      neto('50.00')
      await expect(expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })).resolves.toEqual({ outcome: 'HAS_PAYMENTS' })
      expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    })

    it('la propina cuenta: importe devuelto pero propina sin devolver ⇒ hay dinero y no vence', async () => {
      prismaMock.onlineOrder.findFirst.mockResolvedValue(folio() as any)
      neto('0.00', '10.00')
      await expect(expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })).resolves.toEqual({ outcome: 'HAS_PAYMENTS' })
      expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    })

    it('con un cobro de terminal en curso tampoco vence: HAS_PAYMENTS', async () => {
      prismaMock.onlineOrder.findFirst.mockResolvedValue(folio() as any)
      neto('0.00')
      ;(findLiveTerminalCharge as jest.Mock).mockResolvedValue({ requestId: 'tpr1' })
      await expect(expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })).resolves.toEqual({ outcome: 'HAS_PAYMENTS' })
      expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    })

    it('sólo el folio y sólo al vencer: «Mi equipo» con la misma cuenta, o la clienta que cancela, siguen en HAS_PAYMENTS', async () => {
      neto('0.00')
      prismaMock.onlineOrder.findFirst.mockResolvedValue(folio(true) as any)
      await expect(expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })).resolves.toEqual({ outcome: 'HAS_PAYMENTS' })
      prismaMock.onlineOrder.findFirst.mockResolvedValue(folio() as any)
      prismaMock.onlineOrder.findUnique.mockResolvedValue({ orderId: 'ord1', venueId: 'v1' } as any)
      await expect(cancelOnlineOrderByCustomer({ venueId: 'v1', trackingToken: 't'.repeat(64), now: NOW })).resolves.toEqual({
        outcome: 'HAS_PAYMENTS',
      })
      expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    })
  })
})

describe('markOnlineOrderReady', () => {
  it('ACCEPTED → READY; la Order sólo desde CONFIRMED/PREPARING; avisa al comensal', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'ACCEPTED', order: { status: 'CONFIRMED' } }) as any)
    const r = await markOnlineOrderReady(base)
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.where.status).toEqual({ in: ['ACCEPTED'] })
    expect(cas.data).toEqual({ status: 'READY', readyAt: NOW })
    const orderUpdate = prismaMock.order.updateMany.mock.calls[0][0] as any
    expect(orderUpdate.where.status).toEqual({ in: ['CONFIRMED', 'PREPARING'] })
    expect(orderUpdate.data).toEqual({ status: 'READY' })
    expect(r).toEqual({ outcome: 'OK', status: 'READY' })
    expect(notifyOrderEvent).toHaveBeenCalledWith('ord1', 'READY')
  })

  it('D661 (Task 5): con la devolución reservada o hecha no se marca «Listo»: STALE con la marca, nada escrito ni avisado', async () => {
    const MARCA = new Date('2026-10-14T18:00:00.000Z')
    for (const marca of ['refundRequestedAt', 'refundedAt'] as const) {
      jest.clearAllMocks()
      prismaMock.onlineOrder.findFirst.mockResolvedValue({
        ...row({ status: 'ACCEPTED', requiresAcceptance: false, order: { status: 'CONFIRMED', paymentStatus: 'PAID' } }),
        paymentMode: 'CARD_ONLINE',
        [marca]: MARCA,
      } as any)
      await expect(markOnlineOrderReady(base)).resolves.toEqual({ outcome: 'STALE', status: 'ACCEPTED', [marca]: MARCA.toISOString() })
      expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
      expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
      expect(notifyOrderEvent).not.toHaveBeenCalled()
      expect(logAction).not.toHaveBeenCalled()
    }
  })

  it('una Order ya cobrada (COMPLETED) no regresa a abierta: sólo el pedido pasa a READY (R1)', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'ACCEPTED', order: PAID }) as any)
    prismaMock.order.updateMany.mockResolvedValue({ count: 0 })
    await expect(markOnlineOrderReady(base)).resolves.toEqual({ outcome: 'OK', status: 'READY' })
    expect((prismaMock.order.updateMany.mock.calls[0][0] as any).where.status).toEqual({ in: ['CONFIRMED', 'PREPARING'] })
  })
})

describe('markOnlineOrderDelivered', () => {
  it('pagar al recoger exige la orden PAGADA, leída bajo el candado', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'READY', order: { status: 'READY' } }) as any)
    await expect(markOnlineOrderDelivered(base)).resolves.toEqual({ outcome: 'PAYMENT_REQUIRED' })
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
  })

  /** Un pedido con tarjeta en línea listo, con la venta en `paymentStatus`; «Nadie» = sin aceptación. */
  const tarjetaLista = (paymentStatus: string, requiresAcceptance: boolean) =>
    ({
      ...row({ status: 'READY', requiresAcceptance, order: { status: 'READY', paymentStatus, paidAmount: D('100') } }),
      paymentMode: 'CARD_ONLINE',
    }) as any

  it('D661 (Ruling 25): un pedido con tarjeta de «Mi equipo» se entrega como antes aunque su venta no esté PAGADA (sigue la excepción M-2)', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(tarjetaLista('PARTIAL', true))
    await expect(markOnlineOrderDelivered(base)).resolves.toEqual({ outcome: 'OK', status: 'COMPLETED' })
    expect((prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any).data).toEqual({ status: 'COMPLETED', completedAt: NOW })
  })

  it('D661 (Ruling 25): un pedido con tarjeta de «Nadie» sin la venta PAGADA no se entrega: 409 PAYMENT_REQUIRED, la misma regla de los folios', async () => {
    for (const paymentStatus of ['PARTIAL', 'PENDING', 'REFUNDED']) {
      jest.clearAllMocks()
      prismaMock.onlineOrder.findFirst.mockResolvedValue(tarjetaLista(paymentStatus, false))
      await expect(markOnlineOrderDelivered(base)).resolves.toEqual({ outcome: 'PAYMENT_REQUIRED' })
      expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    }
    // Con la venta PAGADA se entrega.
    prismaMock.onlineOrder.findFirst.mockResolvedValue(tarjetaLista('PAID', false))
    await expect(markOnlineOrderDelivered(base)).resolves.toEqual({ outcome: 'OK', status: 'COMPLETED' })
  })

  it('entregar un CARD_ONLINE con refundRequestedAt o refundedAt → 409', async () => {
    const MARCA = new Date('2026-10-14T18:00:00.000Z')
    for (const status of ['ACCEPTED', 'READY']) {
      for (const marca of ['refundRequestedAt', 'refundedAt'] as const) {
        jest.clearAllMocks()
        prismaMock.onlineOrder.findFirst.mockResolvedValue({
          ...row({ status, requiresAcceptance: false, order: PAID }),
          paymentMode: 'CARD_ONLINE',
          [marca]: MARCA,
        } as any)
        // STALE con el estado real: la API lo contesta 409 ORDER_STATE_CHANGED con la marca (el controlador lo prueba).
        await expect(markOnlineOrderDelivered(base)).resolves.toEqual({ outcome: 'STALE', status, [marca]: MARCA.toISOString() })
        expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
        expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
        expect(logAction).not.toHaveBeenCalled()
        expect(socketManager.broadcastToVenue).not.toHaveBeenCalled()
      }
    }
  })

  it('entregar uno marcado «No lo recogió» → 409 con su estado', async () => {
    const CORTE = new Date('2026-10-14T10:00:05.000Z')
    const noLoRecogio = { ...row({ status: 'COMPLETED', requiresAcceptance: false, order: PAID }), paymentMode: 'CARD_ONLINE' }
    prismaMock.onlineOrder.findFirst.mockResolvedValue({ ...noLoRecogio, notPickedUpAt: CORTE } as any)
    await expect(markOnlineOrderDelivered(base)).resolves.toEqual({
      outcome: 'STALE',
      status: 'COMPLETED',
      notPickedUpAt: CORTE.toISOString(),
    })
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()

    // «Devuelto» (Task 5: COMPLETED + refundedAt) tampoco es éxito.
    prismaMock.onlineOrder.findFirst.mockResolvedValue({ ...noLoRecogio, notPickedUpAt: CORTE, refundedAt: CORTE } as any)
    await expect(markOnlineOrderDelivered(base)).resolves.toEqual({
      outcome: 'STALE',
      status: 'COMPLETED',
      notPickedUpAt: CORTE.toISOString(),
      refundedAt: CORTE.toISOString(),
    })

    // El cierre del día ganó entre la lectura bajo el candado y el CAS (no toma el candado): la relectura trae su marca.
    prismaMock.onlineOrder.findFirst
      .mockReset()
      .mockResolvedValueOnce({ ...noLoRecogio, status: 'ACCEPTED' } as any)
      .mockResolvedValueOnce({ status: 'COMPLETED', acceptDeadlineAt: NOW, notPickedUpAt: CORTE } as any)
    prismaMock.onlineOrder.updateMany.mockResolvedValue({ count: 0 })
    await expect(markOnlineOrderDelivered(base)).resolves.toEqual({
      outcome: 'STALE',
      status: 'COMPLETED',
      notPickedUpAt: CORTE.toISOString(),
    })
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('con la orden pagada pasa a COMPLETED desde READY o ACCEPTED; la Order se completa sólo si sigue abierta', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'READY', order: PAID }) as any)
    const r = await markOnlineOrderDelivered(base)
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.where.status).toEqual({ in: ['READY', 'ACCEPTED'] })
    expect(cas.data).toEqual({ status: 'COMPLETED', completedAt: NOW })
    const orderUpdate = prismaMock.order.updateMany.mock.calls[0][0] as any
    expect(orderUpdate.where.status).toEqual({ in: OPEN })
    expect(orderUpdate.data).toEqual({ status: 'COMPLETED', completedAt: NOW })
    expect(r).toEqual({ outcome: 'OK', status: 'COMPLETED' })
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_ORDER_COLLECTED' }))
  })
  it('A12: entregar un pedido que YA está entregado responde éxito sin escribir, sin socket ni otra bitácora', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'COMPLETED', order: PAID }) as any)
    await expect(markOnlineOrderDelivered(base)).resolves.toEqual({ outcome: 'OK', status: 'COMPLETED', unchanged: true })
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    expect(socketManager.broadcastToVenue).not.toHaveBeenCalled()
  })

  it('A12: también si la entrega automática ganó un instante antes (el CAS de «entregado» pierde y relee COMPLETED)', async () => {
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce(row({ status: 'READY', order: PAID }) as any)
      .mockResolvedValueOnce({ status: 'COMPLETED', acceptDeadlineAt: NOW } as any)
    prismaMock.onlineOrder.updateMany.mockResolvedValue({ count: 0 })
    await expect(markOnlineOrderDelivered(base)).resolves.toEqual({ outcome: 'OK', status: 'COMPLETED', unchanged: true })
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('A12: entregar algo cancelado o rechazado sigue siendo STALE', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'CANCELLED_BY_STAFF', order: PAID }) as any)
    await expect(markOnlineOrderDelivered(base)).resolves.toEqual({ outcome: 'STALE', status: 'CANCELLED_BY_STAFF' })
  })
})

describe('cancelOnlineOrderByCustomer', () => {
  it('sólo mientras está por aceptar; busca por token y lo valida DENTRO del venue de la URL', async () => {
    prismaMock.onlineOrder.findUnique.mockResolvedValue({ orderId: 'ord1', venueId: 'v1' } as any)
    const r = await cancelOnlineOrderByCustomer({ venueId: 'v1', trackingToken: 'T'.repeat(32), now: NOW })
    expect(prismaMock.onlineOrder.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { trackingToken: 'T'.repeat(32) } }))
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.where.status).toEqual({ in: ['PENDING_ACCEPTANCE'] })
    expect(cas.data).toEqual({ status: 'CANCELLED_BY_CUSTOMER', cancelledAt: NOW, cancelledBy: 'CUSTOMER' })
    expect(r).toEqual({ outcome: 'OK', status: 'CANCELLED_BY_CUSTOMER' })
    // H9: el comensal recibe la confirmación de su cancelación, como cuando cancela el personal
    expect(notifyOrderEvent).toHaveBeenCalledWith('ord1', 'CANCELLED')
  })

  it('un token de otro negocio es NOT_FOUND', async () => {
    prismaMock.onlineOrder.findUnique.mockResolvedValue({ orderId: 'ord1', venueId: 'OTRO' } as any)
    await expect(cancelOnlineOrderByCustomer({ venueId: 'v1', trackingToken: 'T'.repeat(32) })).resolves.toEqual({ outcome: 'NOT_FOUND' })
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
  })

  it('con dinero en la cuenta el comensal ya no cancela: HAS_PAYMENTS (R1)', async () => {
    prismaMock.onlineOrder.findUnique.mockResolvedValue({ orderId: 'ord1', venueId: 'v1' } as any)
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ order: PAID }) as any)
    await expect(cancelOnlineOrderByCustomer({ venueId: 'v1', trackingToken: 'T'.repeat(32), now: NOW })).resolves.toEqual({
      outcome: 'HAS_PAYMENTS',
    })
    expect(notifyOrderEvent).not.toHaveBeenCalled()
  })
})

describe('cancelOnlineOrderByStaff (R1: reutiliza la cancelación existente)', () => {
  beforeEach(() => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue({ id: 'oo1', status: 'ACCEPTED', order: { orderNumber: 'WABCD' } } as any)
  })

  it('llama cancelOrder (candados, comandas y guardas existentes) y hace el CAS del pedido en SU transacción', async () => {
    const r = await cancelOnlineOrderByStaff(base)
    expect(cancelOrder).toHaveBeenCalledWith('v1', 'ord1', undefined, 'staff1', expect.any(Function))
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.where).toEqual({
      id: 'oo1',
      OR: [{ status: { in: ['ACCEPTED', 'READY'] } }, { status: 'PENDING_ACCEPTANCE', requiresAcceptance: false }],
    })
    expect(cas.data).toEqual({ status: 'CANCELLED_BY_STAFF', cancelledAt: NOW, cancelledBy: 'staff1' })
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled() // la Order la escribe la cancelación existente
    expect(r).toEqual({ outcome: 'OK', status: 'CANCELLED_BY_STAFF' })
    expect(notifyOrderEvent).toHaveBeenCalledWith('ord1', 'CANCELLED')
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_ORDER_CANCELLED_BY_STAFF' }))
  })

  it('si la guarda existente rechaza por dinero (400), responde HAS_PAYMENTS', async () => {
    ;(cancelOrder as jest.Mock).mockRejectedValue(new BadRequestError('Cannot cancel a paid order'))
    await expect(cancelOnlineOrderByStaff(base)).resolves.toEqual({ outcome: 'HAS_PAYMENTS' })
    expect(notifyOrderEvent).not.toHaveBeenCalled()
  })

  it('un pedido de «Mi equipo» por aceptar sigue sin poder cancelarse por aquí (STALE) sin tocar la cuenta', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue({
      id: 'oo1',
      status: 'PENDING_ACCEPTANCE',
      requiresAcceptance: true,
      order: { orderNumber: 'WABCD' },
    } as any)
    await expect(cancelOnlineOrderByStaff(base)).resolves.toEqual({ outcome: 'STALE', status: 'PENDING_ACCEPTANCE' })
    expect(cancelOrder).not.toHaveBeenCalled()
  })

  it('un folio por pagar (PENDING_ACCEPTANCE, sin aceptación) se cancela: CANCELLED_BY_STAFF, y el CAS repite la condición', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue({
      id: 'oo1',
      status: 'PENDING_ACCEPTANCE',
      requiresAcceptance: false,
      order: { orderNumber: 'WABCD' },
    } as any)
    const r = await cancelOnlineOrderByStaff(base)
    expect(r).toEqual({ outcome: 'OK', status: 'CANCELLED_BY_STAFF' })
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.where).toEqual({
      id: 'oo1',
      OR: [{ status: { in: ['ACCEPTED', 'READY'] } }, { status: 'PENDING_ACCEPTANCE', requiresAcceptance: false }],
    })
  })

  it('un folio por pagar con dinero responde HAS_PAYMENTS', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue({
      id: 'oo1',
      status: 'PENDING_ACCEPTANCE',
      requiresAcceptance: false,
      order: { orderNumber: 'WABCD' },
    } as any)
    ;(cancelOrder as jest.Mock).mockRejectedValue(new BadRequestError('Cannot cancel a paid order'))
    await expect(cancelOnlineOrderByStaff(base)).resolves.toEqual({ outcome: 'HAS_PAYMENTS' })
  })

  // H6: con mocks no hay transacción que revertir. Aquí sólo se prueba que el gancho LANZA (es lo que hace que la transacción
  // real de `cancelOrder` se deshaga); que la `Order` NO quede cancelada lo prueba Postgres en la tarea 15.
  it('si el CAS dentro de la cancelación pierde, el gancho LANZA y responde el estado vigente sin avisar', async () => {
    let lanzoElGancho: unknown = null
    ;(cancelOrder as jest.Mock).mockImplementation(async (_v: string, orderId: string, _r: unknown, _s: unknown, dentroDeLaTx: any) => {
      try {
        await dentroDeLaTx(prismaMock, { orderId })
      } catch (error) {
        lanzoElGancho = error
        throw error
      }
    })
    prismaMock.onlineOrder.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce({ id: 'oo1', status: 'ACCEPTED', order: { orderNumber: 'WABCD' } } as any)
      .mockResolvedValueOnce({ status: 'COMPLETED' } as any)
    await expect(cancelOnlineOrderByStaff(base)).resolves.toEqual({ outcome: 'STALE', status: 'COMPLETED' })
    expect(lanzoElGancho).toBeInstanceOf(Error)
    expect(notifyOrderEvent).not.toHaveBeenCalled()
  })

  it('si mientras cancelaba pasó a esperar (`AWAITING_ARRIVAL`), a la caja le dice «Por entregar»', async () => {
    ;(cancelOrder as jest.Mock).mockImplementation((_v, orderId, _r, _s, dentroDeLaTx) => dentroDeLaTx(prismaMock, { orderId }))
    prismaMock.onlineOrder.updateMany.mockResolvedValue({ count: 0 })
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce({ id: 'oo1', status: 'PENDING_ACCEPTANCE', requiresAcceptance: false, order: { orderNumber: 'WABCD' } } as any)
      .mockResolvedValueOnce({ status: 'AWAITING_ARRIVAL' } as any)
    await expect(cancelOnlineOrderByStaff(base)).resolves.toEqual({ outcome: 'STALE', status: 'ACCEPTED' })
  })
})

describe('cargo de tarjeta (fase 2): la máquina lo lee bajo el candado', () => {
  const CARD = { id: 'ch1', status: 'AUTHORIZED' }

  it('rechazar con el cargo CAPTURING responde CONFIRMING_PAYMENT y no escribe nada', async () => {
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue({ ...CARD, status: 'CAPTURING' } as any)
    await expect(rejectOnlineOrder({ ...base, reason: 'TOO_BUSY' })).resolves.toEqual({ outcome: 'CONFIRMING_PAYMENT' })
    expect(prismaMock.onlineOrderCharge.findUnique).toHaveBeenCalledWith({
      where: { onlineOrderId: 'oo1' },
      select: { id: true, status: true },
    })
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrderCharge.updateMany).not.toHaveBeenCalled()
    expect(notifyOrderEvent).not.toHaveBeenCalled()
  })

  it('vencer con el cargo CAPTURING tampoco escribe', async () => {
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue({ ...CARD, status: 'CAPTURING' } as any)
    await expect(expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })).resolves.toEqual({ outcome: 'CONFIRMING_PAYMENT' })
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
  })

  it('rechazar con el cargo AUTHORIZED lo pasa a RELEASING en la misma transacción', async () => {
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue(CARD as any)
    await expect(rejectOnlineOrder({ ...base, reason: 'TOO_BUSY' })).resolves.toEqual({ outcome: 'OK', status: 'REJECTED' })
    expect(prismaMock.onlineOrderCharge.updateMany).toHaveBeenCalledWith({
      where: { id: 'ch1', status: 'AUTHORIZED' },
      data: { status: 'RELEASING' },
    })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
  })

  it('el resultado OK lleva releaseChargeId sólo si el cargo SÍ pasó a RELEASING', async () => {
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue(CARD as any)
    const args = { kind: 'REJECT' as const, venueId: 'v1', orderId: 'ord1', now: NOW, onlineData: () => ({}) }
    await expect(casTransitionInTx(prismaMock, args)).resolves.toMatchObject({ r: 'OK', releaseChargeId: 'ch1' })
    prismaMock.onlineOrderCharge.updateMany.mockResolvedValue({ count: 0 }) // otro actor ya lo movió
    const r = await casTransitionInTx(prismaMock, args)
    expect(r).toMatchObject({ r: 'OK' })
    expect(r).not.toHaveProperty('releaseChargeId')
  })

  it('una transición que no cancela no libera el cargo autorizado', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'ACCEPTED', order: { status: 'CONFIRMED' } }) as any)
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue(CARD as any)
    await expect(markOnlineOrderReady(base)).resolves.toEqual({ outcome: 'OK', status: 'READY' })
    expect(prismaMock.onlineOrderCharge.updateMany).not.toHaveBeenCalled()
  })

  it('con allowCapturing la transición sí corre sobre un cargo CAPTURING (la captura termina su propia aceptación)', async () => {
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue({ ...CARD, status: 'CAPTURING' } as any)
    const r = await casTransitionInTx(prismaMock, {
      kind: 'ACCEPT',
      venueId: 'v1',
      orderId: 'ord1',
      now: NOW,
      allowCapturing: true,
      onlineData: () => ({}),
    })
    expect(r).toMatchObject({ r: 'OK', orderStatus: 'CONFIRMED' })
  })

  it('pedido sin cargo (pagar al recoger) se comporta igual que hoy: no lee estados de tarjeta ni libera', async () => {
    await expect(rejectOnlineOrder({ ...base, reason: 'TOO_BUSY' })).resolves.toEqual({ outcome: 'OK', status: 'REJECTED' })
    expect(prismaMock.onlineOrderCharge.updateMany).not.toHaveBeenCalled()
    expect(releaseCharge).not.toHaveBeenCalled()
  })

  it('T6: rechazar, vencer y cancelar el cliente liberan la tarjeta DESPUÉS del commit, sólo si movieron el cargo', async () => {
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue(CARD as any)
    let committed = false
    ;(prismaMock.$transaction as jest.Mock).mockImplementation(async (fn: any) => {
      committed = false
      const r = await fn(prismaMock)
      committed = true
      return r
    })
    const trasCommit: boolean[] = []
    ;(releaseCharge as jest.Mock).mockImplementation(async () => {
      trasCommit.push(committed)
      return 'RELEASED'
    })
    await rejectOnlineOrder({ ...base, reason: 'TOO_BUSY' })
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ acceptDeadlineAt: new Date(NOW.getTime() - 1) }) as any)
    await expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })
    prismaMock.onlineOrder.findUnique.mockResolvedValue({ orderId: 'ord1', venueId: 'v1' } as any)
    await cancelOnlineOrderByCustomer({ venueId: 'v1', trackingToken: 'tok', now: NOW })
    expect(releaseCharge).toHaveBeenCalledTimes(3)
    expect(releaseCharge).toHaveBeenCalledWith('ch1')
    expect(trasCommit).toEqual([true, true, true])
    ;(releaseCharge as jest.Mock).mockClear()
    prismaMock.onlineOrderCharge.updateMany.mockResolvedValue({ count: 0 }) // otro actor ya lo movió
    await rejectOnlineOrder({ ...base, reason: 'TOO_BUSY' })
    expect(releaseCharge).not.toHaveBeenCalled()
  })

  it('T6: aceptar un pedido CARD_ONLINE va a la captura; pagar al recoger no', async () => {
    prismaMock.onlineOrder.count.mockResolvedValueOnce(1)
    await expect(acceptOnlineOrder(base)).resolves.toEqual({ outcome: 'CONFIRMING_PAYMENT' })
    expect(prismaMock.onlineOrder.count).toHaveBeenCalledWith({ where: { orderId: 'ord1', venueId: 'v1', paymentMode: 'CARD_ONLINE' } })
    expect(acceptCardOnlineOrder).toHaveBeenCalledWith(base)
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    ;(acceptCardOnlineOrder as jest.Mock).mockClear()
    prismaMock.onlineOrder.count.mockResolvedValueOnce(0)
    await expect(acceptOnlineOrder(base)).resolves.toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })
    expect(acceptCardOnlineOrder).not.toHaveBeenCalled()
  })

  it('T9 (decisión 18): aceptar un folio pagado va por el único camino a «Por entregar» (`prepararFolioPagado`): el dinero gana a la hora y marca la cocina aunque la cuenta ya esté cerrada', async () => {
    prismaMock.onlineOrder.count.mockResolvedValueOnce(0).mockResolvedValueOnce(1) // no es tarjeta; sí es folio
    prismaMock.onlineOrder.findFirst.mockResolvedValue(
      row({
        requiresAcceptance: false,
        acceptDeadlineAt: new Date(NOW.getTime() - 60_000),
        order: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: D('206.00') },
      }) as any,
    )
    prismaMock.order.updateMany.mockResolvedValueOnce({ count: 0 }) // la TPV ya cerró la cuenta: no se reabre

    await expect(acceptOnlineOrder(base)).resolves.toMatchObject({ outcome: 'OK', status: 'ACCEPTED' })

    expect(prismaMock.onlineOrder.count).toHaveBeenNthCalledWith(2, {
      where: { orderId: 'ord1', venueId: 'v1', requiresAcceptance: false },
    })
    // Sin la condición de hora: un folio pagado no vence (tabla 7b, «Pagado»).
    expect((prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any).where).toEqual({ id: 'oo1', status: { in: ['PENDING_ACCEPTANCE'] } })
    expect(prismaMock.order.updateMany).toHaveBeenLastCalledWith({
      where: { id: 'ord1', venueId: 'v1', status: { notIn: ['CANCELLED', 'DELETED'] } },
      data: { kitchenPendingAt: NOW },
    })
    expect(armarComandasTrasCommit).toHaveBeenCalledWith('v1', 'ord1', 'ROUND')
  })
})

describe('D661 (3A): un apartado de tarjeta de «Nadie» se abre (= se cobra) sólo desde una caja, y sólo el cobro fallido lo rechaza', () => {
  /** El apartado: `CARD_ONLINE` sin aceptación (su modo, guardado al confirmar). */
  const apartado = (o: Parameters<typeof row>[0] = {}) => ({ ...row({ requiresAcceptance: false, ...o }), paymentMode: 'CARD_ONLINE' })
  /** Los conteos de `acceptOnlineOrder` contestan como la fila: ¿es tarjeta?, ¿es de «Nadie»? */
  const pedidoQue = (o: { tarjeta: boolean; nadie: boolean }) =>
    prismaMock.onlineOrder.count.mockImplementation((async ({ where }: any) => {
      if (where.paymentMode === 'CARD_ONLINE' && !o.tarjeta) return 0
      if (where.requiresAcceptance === false && !o.nadie) return 0
      return 1
    }) as any)
  afterEach(() => prismaMock.onlineOrder.count.mockReset())

  it('un folio de caja sigue sin poder rechazarse a mano (R46)', async () => {
    const STALE = { outcome: 'STALE', status: 'PENDING_ACCEPTANCE' }
    const sellar = jest.fn(async () => undefined)
    // Un folio de caja: ni a mano ni con la bandera del cobro (no tiene cargo que sellar).
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ requiresAcceptance: false }) as any)
    await expect(rejectOnlineOrder({ ...base, reason: 'OTHER' })).resolves.toEqual(STALE)
    await expect(rejectOnlineOrder({ ...base, reason: 'PAYMENT_FAILED', porFalloDeCobro: true, afterCas: sellar })).resolves.toEqual(STALE)
    // Un apartado de tarjeta de «Nadie» a mano (la bandeja, el panel y el MCP nunca mandan la bandera ni el gancho).
    prismaMock.onlineOrder.findFirst.mockResolvedValue(apartado() as any)
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue({ id: 'ch1', status: 'AUTHORIZED' } as any)
    await expect(rejectOnlineOrder({ ...base, reason: 'OTHER' })).resolves.toEqual(STALE)
    await expect(rejectOnlineOrder({ ...base, reason: 'PAYMENT_FAILED' })).resolves.toEqual(STALE)
    // La bandera sin el gancho que sella el cargo en la misma transacción, o con otro motivo, tampoco.
    await expect(rejectOnlineOrder({ ...base, reason: 'PAYMENT_FAILED', porFalloDeCobro: true })).resolves.toEqual(STALE)
    await expect(rejectOnlineOrder({ ...base, reason: 'OTHER', porFalloDeCobro: true, afterCas: sellar })).resolves.toEqual(STALE)
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrderCharge.updateMany).not.toHaveBeenCalled()
    expect(notifyOrderEvent).not.toHaveBeenCalled()
  })

  it('D661: sólo el escritor interno del cargo (cobro fallido) rechaza un apartado CARD_ONLINE de «Nadie» con PAYMENT_FAILED, sellando el cargo en esa MISMA transacción', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(apartado() as any)
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue({ id: 'ch1', status: 'CAPTURING' } as any)
    const sellar = jest.fn(async (tx: any) => tx.onlineOrderCharge.updateMany({ where: { id: 'ch1', status: 'CAPTURING' }, data: {} }))
    await expect(
      rejectOnlineOrder({ ...base, reason: 'PAYMENT_FAILED', porFalloDeCobro: true, allowCapturing: true, afterCas: sellar }),
    ).resolves.toEqual({ outcome: 'OK', status: 'REJECTED' })
    expect(prismaMock.onlineOrder.updateMany).toHaveBeenCalledWith({
      where: { id: 'oo1', status: { in: ['PENDING_ACCEPTANCE'] } },
      data: expect.objectContaining({ status: 'REJECTED', rejectReason: 'PAYMENT_FAILED' }),
    })
    expect(prismaMock.order.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'CANCELLED' } }))
    expect(sellar).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ r: 'OK' }))
    // Una sola transacción: el rechazo y el sello del cargo se confirman (o se revierten) juntos.
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(prismaMock.onlineOrderCharge.updateMany.mock.invocationCallOrder[0]).toBeGreaterThan(
      prismaMock.onlineOrder.updateMany.mock.invocationCallOrder[0],
    )
  })

  it('D661 (fix 1): aceptar SIN cobrar la tarjeta una cuenta ya pagada por otro camino suelta lo apartado en la MISMA transacción (releaseChargeId); sin dinero, o con el cargo ya cobrado, el cargo no se toca', async () => {
    const aceptar = () =>
      casTransitionInTx(prismaMock, { kind: 'ACCEPT', venueId: 'v1', orderId: 'ord1', now: NOW, onlineData: () => ({}) })
    // El apartado de «Nadie» que otro cobro ya saldó.
    prismaMock.onlineOrder.findFirst.mockResolvedValue(apartado({ order: { paymentStatus: 'PAID', paidAmount: D('250') } }) as any)
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue({ id: 'ch1', status: 'AUTHORIZED' } as any)
    await expect(aceptar()).resolves.toMatchObject({ r: 'OK', releaseChargeId: 'ch1' })
    expect(prismaMock.onlineOrderCharge.updateMany).toHaveBeenCalledWith({
      where: { id: 'ch1', status: 'AUTHORIZED' },
      data: { status: 'RELEASING' },
    })
    // La captura acepta con el cargo ya CAPTURED en su misma transacción: nada que soltar.
    ;(prismaMock.onlineOrderCharge.updateMany as jest.Mock).mockClear()
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue({ id: 'ch1', status: 'CAPTURED' } as any)
    expect(await aceptar()).not.toHaveProperty('releaseChargeId')
    // «Mi equipo» sin dinero con la tarjeta apartada (no es el camino de hoy: la captura la cobra): este paso no la suelta.
    prismaMock.onlineOrder.findFirst.mockResolvedValue({ ...row({ requiresAcceptance: true }), paymentMode: 'CARD_ONLINE' } as any)
    prismaMock.onlineOrderCharge.findUnique.mockResolvedValue({ id: 'ch1', status: 'AUTHORIZED' } as any)
    expect(await aceptar()).not.toHaveProperty('releaseChargeId')
    expect(prismaMock.onlineOrderCharge.updateMany).not.toHaveBeenCalled()
  })

  it('aceptar un pedido «Nadie» CARD_ONLINE sin la apertura explícita de una caja responde OPEN_FROM_CAJA y nunca llega a la captura', async () => {
    pedidoQue({ tarjeta: true, nadie: true })
    await expect(acceptOnlineOrder(base)).resolves.toEqual({ outcome: 'OPEN_FROM_CAJA' })
    expect(acceptCardOnlineOrder).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrder.updateMany).not.toHaveBeenCalled()
    // Con la apertura explícita: la captura de siempre.
    await expect(acceptOnlineOrder({ ...base, abrirPagadoEnLinea: true })).resolves.toEqual({ outcome: 'CONFIRMING_PAYMENT' })
    expect(acceptCardOnlineOrder).toHaveBeenCalledWith({ ...base, abrirPagadoEnLinea: true })
  })

  it('D661 + D662: abrir un apartado de «Nadie» no lleva la marca de persona a la captura; aceptar «Mi equipo» con tarjeta sí', async () => {
    pedidoQue({ tarjeta: true, nadie: true })
    await acceptOnlineOrder({ ...base, abrirPagadoEnLinea: true, porPersona: true })
    expect((acceptCardOnlineOrder as jest.Mock).mock.calls[0][0]).not.toHaveProperty('porPersona')
    ;(acceptCardOnlineOrder as jest.Mock).mockClear()
    pedidoQue({ tarjeta: true, nadie: false })
    await acceptOnlineOrder({ ...base, porPersona: true })
    expect(acceptCardOnlineOrder).toHaveBeenCalledWith({ ...base, porPersona: true })
  })

  it('«Mi equipo» con tarjeta y los folios de caja aceptan sin el campo, como hoy', async () => {
    pedidoQue({ tarjeta: true, nadie: false })
    await expect(acceptOnlineOrder(base)).resolves.toEqual({ outcome: 'CONFIRMING_PAYMENT' })
    expect(acceptCardOnlineOrder).toHaveBeenCalledWith(base)
    ;(acceptCardOnlineOrder as jest.Mock).mockClear()
    // Un folio de caja (sin tarjeta) sin pagar: su respuesta de siempre, sin la captura.
    pedidoQue({ tarjeta: false, nadie: true })
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ requiresAcceptance: false }) as any)
    await expect(acceptOnlineOrder(base)).resolves.toEqual({ outcome: 'PAYMENT_REQUIRED' })
    expect(acceptCardOnlineOrder).not.toHaveBeenCalled()
  })
})

describe('D662 parte 2 (v3) · staffAnsweredAt: el toque de una PERSONA, una sola vez, en la transacción del CAS ganador', () => {
  const toques = () =>
    (prismaMock.onlineOrder.updateMany.mock.calls as any[]).map(c => c[0]).filter(a => 'staffAnsweredAt' in (a.data ?? {}))

  it('aceptar con la marca porPersona escribe staffAnsweredAt = el now del CAS, sólo si estaba vacío (nunca se pisa)', async () => {
    await acceptOnlineOrder({ ...base, porPersona: true })
    const cas = prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any
    expect(cas.data).toEqual(expect.objectContaining({ status: 'ACCEPTED', acceptedAt: NOW }))
    expect(cas.data).not.toHaveProperty('staffAnsweredAt')
    expect(toques()).toEqual([{ where: { id: expect.any(String), staffAnsweredAt: null }, data: { staffAnsweredAt: NOW } }])
  })

  it('aceptar SIN la marca (caminos del sistema) no escribe staffAnsweredAt', async () => {
    await acceptOnlineOrder(base)
    expect(toques()).toEqual([])
  })

  it('rechazar con la marca escribe staffAnsweredAt (sin pisar); sin ella (aviso de Stripe, captura fallida del sistema) no', async () => {
    await rejectOnlineOrder({ ...base, reason: 'OUT_OF_ITEMS', porPersona: true })
    expect((prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any).data).toEqual(
      expect.objectContaining({ status: 'REJECTED', rejectedAt: NOW }),
    )
    expect(toques()).toEqual([{ where: { id: expect.any(String), staffAnsweredAt: null }, data: { staffAnsweredAt: NOW } }])
    prismaMock.onlineOrder.updateMany.mockClear()
    await rejectOnlineOrder({ ...base, reason: 'PAYMENT_FAILED' })
    expect(toques()).toEqual([])
  })

  it('si el CAS pierde (otro actor ganó), no se escribe staffAnsweredAt', async () => {
    prismaMock.onlineOrder.updateMany.mockResolvedValueOnce({ count: 0 })
    prismaMock.onlineOrder.findFirst
      .mockResolvedValueOnce(row() as any)
      .mockResolvedValueOnce({ status: 'ACCEPTED', acceptDeadlineAt: NOW } as any)
    await acceptOnlineOrder({ ...base, porPersona: true })
    expect(prismaMock.onlineOrder.updateMany).toHaveBeenCalledTimes(1)
    expect(toques()).toEqual([])
    expect(prismaMock.order.updateMany).not.toHaveBeenCalled()
  })

  it('vencer nunca escribe staffAnsweredAt', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ acceptDeadlineAt: new Date(NOW.getTime() - 1) }) as any)
    await expireOnlineOrder({ venueId: 'v1', orderId: 'ord1', now: NOW })
    expect((prismaMock.onlineOrder.updateMany.mock.calls[0][0] as any).data).toEqual({ status: 'EXPIRED', expiredAt: NOW })
    expect(toques()).toEqual([])
  })
})

describe('Permisos 4d-2 (hz:a3cf9914:D28): «Listo», «Entregado» y «Cancelar folio» con el PIN de un gerente', () => {
  const con = (accion: string, permiso: string, requerido = true) => ({
    token: 'tok',
    llave: `pedido-en-linea:${accion}:ord1`,
    permisos: [permiso],
    pidio: 'sv',
    requerido,
  })
  const LISTO = con('listo', 'orders:update')
  const ENTREGADO = con('entregado', 'orders:update')
  const CANCELAR = con('cancelar', 'orders:cancel-unpaid')
  const exigir = exigirPinDeOperacionEnTx as jest.Mock
  const gastado = pinGastadoEnSuLlave as jest.Mock
  const bitacoraEnTx = (action: string) => ({
    data: {
      action,
      entity: 'OnlineOrder',
      entityId: 'oo1',
      staffId: 'staff1',
      venueId: 'v1',
      data: { orderNumber: 'WABCD', autorizadoPor: 'sv-gerente' },
    },
  })
  beforeEach(() => {
    jest.clearAllMocks()
    exigir.mockReset().mockResolvedValue('sv-gerente')
    gastado.mockReset().mockResolvedValue(false)
    prismaMock.activityLog.create.mockResolvedValue({} as any)
  })

  it('«Listo»: el PIN se gasta en la transacción del CAS y la bitácora va adentro con quién autorizó (no se repite afuera)', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'ACCEPTED', order: { status: 'CONFIRMED' } }) as any)
    await expect(markOnlineOrderReady({ ...base, autorizacion: LISTO })).resolves.toEqual({ outcome: 'OK', status: 'READY' })
    expect(exigir).toHaveBeenCalledWith(prismaMock, 'v1', LISTO)
    expect(exigir.mock.invocationCallOrder[0]).toBeGreaterThan(prismaMock.onlineOrder.updateMany.mock.invocationCallOrder[0])
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(bitacoraEnTx('ONLINE_ORDER_READY'))
    expect(logAction).not.toHaveBeenCalled()
    expect(notifyOrderEvent).toHaveBeenCalledWith('ord1', 'READY')
  })

  it('«Listo» con un PIN que ya no sirve: su 403 y nada se avisa ni se audita', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'ACCEPTED', order: { status: 'CONFIRMED' } }) as any)
    exigir.mockRejectedValue(new AutorizacionNoSirveError('NO_SIRVE'))
    await expect(markOnlineOrderReady({ ...base, autorizacion: LISTO })).rejects.toBeInstanceOf(AutorizacionNoSirveError)
    expect(notifyOrderEvent).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('«Listo» con el permiso propio: el PIN no se toca y la bitácora es la de hoy', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'ACCEPTED', order: { status: 'CONFIRMED' } }) as any)
    await markOnlineOrderReady({ ...base, autorizacion: { ...LISTO, requerido: false } })
    expect(exigir).not.toHaveBeenCalled()
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ONLINE_ORDER_READY' }))
  })

  it('«Listo» que este mismo PIN ya hizo (respuesta perdida): OK con aplicadoAqui; con el PIN libre, el 409 de hoy', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'READY', order: { status: 'READY' } }) as any)
    await expect(markOnlineOrderReady({ ...base, autorizacion: LISTO })).resolves.toEqual({ outcome: 'STALE', status: 'READY' })
    gastado.mockResolvedValue(true)
    await expect(markOnlineOrderReady({ ...base, autorizacion: LISTO })).resolves.toEqual({
      outcome: 'OK',
      status: 'READY',
      aplicadoAqui: true,
    })
    expect(gastado).toHaveBeenCalledWith(prismaMock, 'v1', LISTO)
    expect(exigir).not.toHaveBeenCalled()
  })

  it('reenvío de «Listo» o «Entregado» que este PIN ya hizo, con el pedido devuelto o «No lo recogió» después: el aviso de hoy, no un OK (Codex plan r3 nuevo #3)', async () => {
    const MARCA = new Date('2026-12-16T18:00:00.000Z')
    gastado.mockResolvedValue(true)
    for (const marca of ['notPickedUpAt', 'refundRequestedAt', 'refundedAt'] as const) {
      for (const [hacer, a] of [
        [markOnlineOrderReady, LISTO],
        [markOnlineOrderDelivered, ENTREGADO],
      ] as const) {
        prismaMock.onlineOrder.findFirst.mockResolvedValue({
          ...row({ status: 'COMPLETED', order: PAID }),
          paymentMode: 'CARD_ONLINE',
          [marca]: MARCA,
        } as any)
        const r = await hacer({ ...base, autorizacion: a })
        expect(r).toMatchObject({ outcome: 'STALE', status: 'COMPLETED', [marca]: MARCA.toISOString() })
        expect(r).not.toHaveProperty('aplicadoAqui')
      }
    }
    expect(exigir).not.toHaveBeenCalled()
  })

  it('«Entregado»: el PIN se gasta en la transacción; el ya entregado por este mismo PIN sale con aplicadoAqui', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'READY', order: PAID }) as any)
    await expect(markOnlineOrderDelivered({ ...base, autorizacion: ENTREGADO })).resolves.toEqual({ outcome: 'OK', status: 'COMPLETED' })
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(bitacoraEnTx('ONLINE_ORDER_COLLECTED'))
    expect(logAction).not.toHaveBeenCalled()

    jest.clearAllMocks()
    gastado.mockResolvedValue(true)
    prismaMock.onlineOrder.findFirst.mockResolvedValue(row({ status: 'COMPLETED', order: PAID }) as any)
    await expect(markOnlineOrderDelivered({ ...base, autorizacion: ENTREGADO })).resolves.toEqual({
      outcome: 'OK',
      status: 'COMPLETED',
      aplicadoAqui: true,
    })
    expect(exigir).not.toHaveBeenCalled()
  })

  it('«Cancelar folio»: el PIN se gasta en el gancho de la cancelación (después de sus guardas), con la bitácora adentro', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue({ id: 'oo1', status: 'ACCEPTED', order: { orderNumber: 'WABCD' } } as any)
    await expect(cancelOnlineOrderByStaff({ ...base, autorizacion: CANCELAR })).resolves.toEqual({
      outcome: 'OK',
      status: 'CANCELLED_BY_STAFF',
    })
    expect(exigir).toHaveBeenCalledWith(prismaMock, 'v1', CANCELAR)
    expect(exigir.mock.invocationCallOrder[0]).toBeGreaterThan(prismaMock.onlineOrder.updateMany.mock.invocationCallOrder[0])
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(bitacoraEnTx('ONLINE_ORDER_CANCELLED_BY_STAFF'))
    expect(logAction).not.toHaveBeenCalled()
  })

  it('«Cancelar folio» con dinero: HAS_PAYMENTS como hoy y el PIN libre', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue({ id: 'oo1', status: 'ACCEPTED', order: { orderNumber: 'WABCD' } } as any)
    ;(cancelOrder as jest.Mock).mockRejectedValueOnce(new BadRequestError('Cannot cancel a paid order'))
    await expect(cancelOnlineOrderByStaff({ ...base, autorizacion: CANCELAR })).resolves.toEqual({ outcome: 'HAS_PAYMENTS' })
    expect(exigir).not.toHaveBeenCalled()
  })

  it('«Cancelar folio» que este mismo PIN ya canceló: OK con aplicadoAqui', async () => {
    prismaMock.onlineOrder.findFirst.mockResolvedValue({ id: 'oo1', status: 'CANCELLED_BY_STAFF', order: { orderNumber: 'WABCD' } } as any)
    gastado.mockResolvedValue(true)
    await expect(cancelOnlineOrderByStaff({ ...base, autorizacion: CANCELAR })).resolves.toEqual({
      outcome: 'OK',
      status: 'CANCELLED_BY_STAFF',
      aplicadoAqui: true,
    })
    expect(cancelOrder).not.toHaveBeenCalled()
  })
})
