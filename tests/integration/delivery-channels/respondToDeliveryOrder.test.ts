/**
 * Que la cocina pueda decir "sí lo hago" o "no puedo".
 *
 * 🔴 El modo MANUAL ya se podía activar desde el dashboard pero NO había forma de aceptar un
 * pedido: entraban, nadie podía aceptarlos, y Uber los cancelaba a los ~11.5 minutos. Todos,
 * en silencio. Y era la única salida cuando el marketplace vende algo que la cocina no puede
 * preparar — pasa de verdad en un venue sin inventario, donde nada se marca como agotado.
 */
import { DeliveryProvider, OrderStatus } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { uberAdapter } from '@/services/delivery-channels/providers/uber-eats/uber.adapter'
import * as cancelacion from '@/services/delivery-channels/core/cancelDeliveryOrder.service'
import {
  acceptDeliveryOrder,
  denyDeliveryOrder,
  markDeliveryOrderReady,
} from '@/services/delivery-channels/core/respondToDeliveryOrder.service'

const ok = { ok: true, status: 200, raw: '' }

describe('responder a un pedido de marketplace desde el POS', () => {
  let venueId: string, orgId: string, linkId: string

  // 🔴 La orden lleva SU link (así la deja la ingesta real, Task 3) — el resolutor de
  // `contexto()` ya no adivina "el primer link del venue", lee éste.
  const nuevaOrden = async (status: OrderStatus, externalId: string) =>
    prisma.order.create({
      data: {
        venueId,
        orderNumber: `R-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        externalId,
        status,
        total: '100',
        subtotal: '100',
        taxAmount: '0',
        tipAmount: '0',
        deliveryChannelLinkId: linkId,
      },
    })

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org resp ${Date.now()}`, email: `x${Date.now()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    const v = await prisma.venue.create({ data: { organizationId: orgId, name: `V resp ${Date.now()}`, slug: `vp-${Date.now()}` } })
    venueId = v.id
    const link = await prisma.deliveryChannelLink.create({
      data: { venueId, provider: DeliveryProvider.UBER_EATS, externalLocationId: 'store-resp', webhookSecret: 'x' },
    })
    linkId = link.id
  })

  afterAll(async () => {
    // Si beforeAll no llegó a crear sus ids, no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId) return
    await prisma.kdsOrder.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.deliveryChannelLink.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  afterEach(() => jest.restoreAllMocks())

  it('🔴 ACEPTAR: es lo que faltaba para que el modo MANUAL no perdiera TODOS los pedidos', async () => {
    const spy = jest.spyOn(uberAdapter, 'acceptOrder').mockResolvedValue(ok)
    const o = await nuevaOrden(OrderStatus.PENDING, `UBER_EATS:acc-${Date.now()}`)

    const r = await acceptDeliveryOrder(venueId, o.id, 'staff-1')

    expect(r.outcome).toBe('ACCEPTED')
    // Se le manda a Uber el id SIN el prefijo del proveedor: ese prefijo es nuestro.
    expect(spy).toHaveBeenCalledWith(o.externalId!.split(':')[1], 'store-resp')
  })

  it('🔴 plazo vencido: se distingue, porque NO es un error del staff ni sirve reintentar', async () => {
    jest
      .spyOn(uberAdapter, 'acceptOrder')
      .mockResolvedValue({ ok: false, status: 400, raw: '{"message":"The order is no longer active."}' })
    const o = await nuevaOrden(OrderStatus.PENDING, `UBER_EATS:tarde-${Date.now()}`)

    const r = await acceptDeliveryOrder(venueId, o.id)

    expect(r.outcome).toBe('FAILED')
    expect(r.error).toBe('PEDIDO_YA_NO_ACTIVO')
  })

  it('🔴 "no puedo" ANTES de aceptar ⇒ RECHAZO limpio', async () => {
    // El cliente se entera al instante y recupera su dinero sin fricción.
    const spyDeny = jest.spyOn(uberAdapter, 'denyOrder').mockResolvedValue(ok)
    const spyCancel = jest.spyOn(uberAdapter, 'cancelOrder').mockResolvedValue(ok)
    const o = await nuevaOrden(OrderStatus.PENDING, `UBER_EATS:deny-${Date.now()}`)

    const r = await denyDeliveryOrder(venueId, o.id, 'OUT_OF_ITEMS', 'staff-1')

    expect(r.outcome).toBe('DENIED')
    expect(spyDeny).toHaveBeenCalled()
    expect(spyCancel).not.toHaveBeenCalled()
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('CANCELLED')
  })

  it('🔴 "no puedo" DESPUÉS de aceptar ⇒ CANCELACIÓN, no rechazo', async () => {
    // Ya dijimos que sí y el cliente está esperando: el protocolo es otro. Que el mesero
    // tenga que saber la diferencia sería pedirle que entienda la API de Uber para poder
    // decir que se acabó la carne.
    const spyDeny = jest.spyOn(uberAdapter, 'denyOrder').mockResolvedValue(ok)
    const spyCancel = jest.spyOn(uberAdapter, 'cancelOrder').mockResolvedValue(ok)
    const o = await nuevaOrden(OrderStatus.CONFIRMED, `UBER_EATS:canc-${Date.now()}`)

    const r = await denyDeliveryOrder(venueId, o.id, 'OUT_OF_ITEMS')

    expect(r.outcome).toBe('CANCELLED')
    expect(spyCancel).toHaveBeenCalled()
    expect(spyDeny).not.toHaveBeenCalled()
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('CANCELLED')
  })

  it('🔴 canal MANUAL: aceptado A MANO y luego cancelado ⇒ CANCELACIÓN (la venta sigue PENDING, pero Uber ya oyó que sí)', async () => {
    // hz:8bb3aa34:D1. `accept` sólo estampa `providerAcceptedAt`; decidir por el estado mandaba `deny` sobre un pedido aceptado, Uber
    // contestaba que no y «Cancelar pedido» fallaba siempre en la cocina.
    jest.spyOn(uberAdapter, 'acceptOrder').mockResolvedValue(ok)
    const spyDeny = jest.spyOn(uberAdapter, 'denyOrder').mockResolvedValue({ ok: false, status: 409, raw: '' })
    const spyCancel = jest.spyOn(uberAdapter, 'cancelOrder').mockResolvedValue(ok)
    const o = await nuevaOrden(OrderStatus.PENDING, `UBER_EATS:manual-${Date.now()}`)
    expect((await acceptDeliveryOrder(venueId, o.id, 'staff-1')).outcome).toBe('ACCEPTED')

    const r = await denyDeliveryOrder(venueId, o.id, 'TOO_BUSY', 'staff-1', true)

    expect(r.outcome).toBe('CANCELLED')
    expect(spyCancel).toHaveBeenCalledTimes(1)
    expect(spyDeny).not.toHaveBeenCalled()
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('CANCELLED')
  })

  it.each([
    ['cancelar uno aceptado', OrderStatus.CONFIRMED, 'cancelOrder', 'CANCELLED'],
    ['rechazar uno sin aceptar', OrderStatus.PENDING, 'denyOrder', 'DENIED'],
  ] as const)(
    '🔴 %s: Uber ya dijo que sí y aquí todavía no se guarda ⇒ ni «Listo» ni otro igual le hablan a Uber',
    async (_caso, estado, metodo, desenlace) => {
      const aviso = jest.spyOn(uberAdapter, metodo).mockResolvedValue(ok)
      const listo = jest.spyOn(uberAdapter, 'markOrderReady').mockResolvedValue(ok)
      const o = await nuevaOrden(estado, `UBER_EATS:hueco-${metodo}-${Date.now()}`)
      const deVerdad = cancelacion.cancelDeliveryOrder
      const enMedio: string[] = []
      // Las otras dos pantallas entran justo en ese instante.
      jest.spyOn(cancelacion, 'cancelDeliveryOrder').mockImplementationOnce(async (...a) => {
        enMedio.push((await markDeliveryOrderReady(venueId, o.id)).outcome)
        enMedio.push((await denyDeliveryOrder(venueId, o.id, 'OTHER')).outcome)
        return deVerdad(...a)
      })

      expect((await denyDeliveryOrder(venueId, o.id, 'OUT_OF_ITEMS')).outcome).toBe(desenlace)

      expect(enMedio).toEqual(['OP_IN_PROGRESS', 'OP_IN_PROGRESS'])
      expect(aviso).toHaveBeenCalledTimes(1)
      expect(listo).not.toHaveBeenCalled()
      const final = await prisma.order.findUniqueOrThrow({ where: { id: o.id } })
      expect([final.status, final.deliveryOpInFlight]).toEqual(['CANCELLED', null])
      // Y después, lo mismo.
      expect((await markDeliveryOrderReady(venueId, o.id)).outcome).toBe('ALREADY_DONE')
      expect(listo).not.toHaveBeenCalled()
    },
  )

  it('🔴 la cocina ya terminó todas sus comandas, el «listo» a Uber falló y la venta sigue abierta ⇒ no se cancela lo ya preparado', async () => {
    jest.spyOn(uberAdapter, 'acceptOrder').mockResolvedValue(ok)
    const cancelar = jest.spyOn(uberAdapter, 'cancelOrder').mockResolvedValue(ok)
    jest.spyOn(uberAdapter, 'markOrderReady').mockResolvedValue({ ok: false, status: 500, raw: '' })
    const o = await nuevaOrden(OrderStatus.PENDING, `UBER_EATS:terminado-${Date.now()}`)
    expect((await acceptDeliveryOrder(venueId, o.id, 'staff-1')).outcome).toBe('ACCEPTED')
    const comanda = (status: 'COMPLETED' | 'PREPARING') =>
      prisma.kdsOrder.create({ data: { venueId, orderId: o.id, orderNumber: o.orderNumber, orderType: 'DELIVERY', status } })
    await comanda('COMPLETED')
    const barra = await comanda('PREPARING')
    await prisma.kdsOrder.update({ where: { id: barra.id }, data: { status: 'COMPLETED' } })
    expect((await markDeliveryOrderReady(venueId, o.id)).outcome).toBe('FAILED')

    expect((await denyDeliveryOrder(venueId, o.id, 'TOO_BUSY', 'staff-1', true)).outcome).toBe('PROVEEDOR_NO_CANCELA')
    expect(cancelar).not.toHaveBeenCalled()
    expect((await prisma.order.findUniqueOrThrow({ where: { id: o.id } })).status).toBe('PENDING')

    // «Deshacer» en la barra: vuelve a estar en la cocina y sí se puede.
    await prisma.kdsOrder.update({ where: { id: barra.id }, data: { status: 'PREPARING' } })
    expect((await denyDeliveryOrder(venueId, o.id, 'TOO_BUSY', 'staff-1', true)).outcome).toBe('CANCELLED')
    expect(cancelar).toHaveBeenCalledTimes(1)
  })

  it('una orden que NO es de delivery no se toca', async () => {
    const o = await nuevaOrden(OrderStatus.PENDING, `mostrador-${Date.now()}`)
    expect((await acceptDeliveryOrder(venueId, o.id)).outcome).toBe('NOT_A_DELIVERY_ORDER')
  })

  it('rechazar dos veces no truena', async () => {
    jest.spyOn(uberAdapter, 'cancelOrder').mockResolvedValue(ok)
    const o = await nuevaOrden(OrderStatus.CANCELLED, `UBER_EATS:doble-${Date.now()}`)
    expect((await denyDeliveryOrder(venueId, o.id)).outcome).toBe('ALREADY_DONE')
  })
})
