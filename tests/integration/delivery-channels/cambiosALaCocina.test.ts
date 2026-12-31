/**
 * Integration (REAL DB) — hz:0a8a6dbd:D6: lo que la app de reparto AGREGA o cambia de cantidad en un pedido que ya está en cocina
 * llega a la cocina como una comanda nueva, una sola vez. Antes la conciliación sólo buscaba renglones ausentes: el refresco salía
 * «RETIRADO» y nadie decía que ahora iba un agua.
 */
import { DeliveryChannelLink, DeliveryProvider, KdsOrderStatus, OrderSource, Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { DeliveryLineActionReconcilerJob } from '@/jobs/delivery-line-action-reconciler.job'
import { ingestDeliveryOrder } from '@/services/delivery-channels/core/deliveryOrderIngestion.service'
import { reconcileDeliveryOrderFromProvider } from '@/services/delivery-channels/core/deliveryReconciliation.service'
import { applyLineRemoval } from '@/services/delivery-channels/core/lineRemoval.service'
import * as respuestas from '@/services/delivery-channels/core/respondToDeliveryOrder.service'
import type { NormalizedDeliveryItem, NormalizedDeliveryOrder } from '@/services/delivery-channels/core/types'
import { uberAdapter } from '@/services/delivery-channels/providers/uber-eats/uber.adapter'
import { processUberEvent } from '@/services/delivery-channels/providers/uber-eats/uber.eventProcessor'
import { bumpKdsOrder, listKdsOrders } from '@/services/mobile/kds.mobile.service'

type Linea = { linea: string; nombre: string; precio: number; cantidad?: number; nota?: string; extra?: string }

describe('lo que la app agrega o cambia llega a la cocina (hz:0a8a6dbd:D6)', () => {
  let venueId: string, orgId: string
  let link: DeliveryChannelLink
  let n = 0

  const TACOS: Linea = { linea: 'a', nombre: 'Tacos', precio: 80 }
  const REFRESCO: Linea = { linea: 'b', nombre: 'Refresco', precio: 20 }
  const AGUA: Linea = { linea: 'c', nombre: 'Agua mineral', precio: 20, nota: 'sin hielo', extra: 'Limón' }

  const pedido = (externalId: string, lineas: Linea[], extra: Partial<NormalizedDeliveryOrder> = {}): NormalizedDeliveryOrder => {
    const items: NormalizedDeliveryItem[] = lineas.map(l => ({
      externalId: `cat-${l.linea}`,
      lineId: l.linea,
      name: l.nombre,
      quantity: l.cantidad ?? 1,
      unitPrice: l.precio.toFixed(2),
      total: (l.precio * (l.cantidad ?? 1)).toFixed(2),
      notes: l.nota ?? null,
      modifiers: l.extra ? [{ externalId: 'x-1', name: l.extra, quantity: 1, price: '0.00' }] : [],
    }))
    const venta = items.reduce((s, i) => s.plus(i.total), new Prisma.Decimal(0)).toFixed(2)
    return {
      externalId,
      displayId: `CC${externalId.slice(-4)}`,
      source: OrderSource.UBER_EATS,
      items,
      payment: {
        currency: 'MXN',
        saleAmount: venta,
        merchantFees: '0.00',
        discountAmount: '0.00',
        tipAmount: '0.00',
        externallyPaidSale: venta,
        externallyPaidTip: '0.00',
        cashDueSale: '0.00',
        cashDueTip: '0.00',
      },
      customer: { name: 'Cliente D6' },
      raw: { fuente: 'test' },
      placedAt: new Date(),
      ...extra,
    }
  }

  async function sembrar(lineas: Linea[], extra: Partial<NormalizedDeliveryOrder> = {}) {
    const externalId = `d6-${Date.now()}-${++n}`
    const { order } = await ingestDeliveryOrder(pedido(externalId, lineas, extra), link)
    return { order, externalId }
  }

  /** Uber contesta ESTA foto (el adaptador real, con su GET y su mapper reemplazados). */
  const uberDice = (foto: NormalizedDeliveryOrder) => {
    jest.spyOn(uberAdapter, 'fetchOrder').mockResolvedValue(foto)
    jest.spyOn(uberAdapter, 'normalizeOrder').mockImplementation(raw => raw as NormalizedDeliveryOrder)
  }
  const reconciliar = (orderId: string, eventId?: string) => reconcileDeliveryOrderFromProvider(orderId, { trigger: 'WEBHOOK', eventId })
  const comandas = (orderId: string) =>
    prisma.kdsOrder.findMany({ where: { orderId }, include: { items: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  const cambiosEnBitacora = (orderId: string) =>
    prisma.activityLog.findMany({ where: { venueId, entityId: orderId, action: 'DELIVERY_ORDER_ITEMS_CHANGED' } })

  async function evento(tipo: string, externalId: string) {
    const id = `ev-d6-${Date.now()}-${++n}`
    const fila = await prisma.deliveryOrderEvent.create({
      data: {
        provider: DeliveryProvider.UBER_EATS,
        externalEventId: id,
        eventType: tipo,
        payload: {
          event_id: id,
          event_type: tipo,
          resource_href: `https://test-api.uber.com/v2/eats/order/${externalId}`,
          meta: { user_id: link.externalLocationId, resource_id: externalId, status: 'pos' },
        },
        channelLinkId: link.id,
        venueId,
        dedupKey: `UBER_EATS:${id}`,
      },
    })
    return fila.id
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org D6 ${Date.now()}`, email: `d6${Date.now()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    const v = await prisma.venue.create({ data: { organizationId: orgId, name: `V D6 ${Date.now()}`, slug: `v-d6-${Date.now()}` } })
    venueId = v.id
    link = await prisma.deliveryChannelLink.create({
      data: { venueId, provider: DeliveryProvider.UBER_EATS, externalLocationId: `store-d6-${Date.now()}`, webhookSecret: 'x' },
    })
  })

  afterEach(() => jest.restoreAllMocks())

  afterAll(async () => {
    // Si beforeAll no llegó a crear sus ids, no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId) return
    const ids = (await prisma.order.findMany({ where: { venueId }, select: { id: true } })).map(o => o.id)
    const pagos = (await prisma.payment.findMany({ where: { venueId }, select: { id: true } })).map(p => p.id)
    await prisma.deliveryLineAction.deleteMany({ where: { venueId } })
    await prisma.deliveryOrderEvent.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { OR: [{ venueId }, { organizationId: orgId }] } })
    await prisma.venueTransaction.deleteMany({ where: { venueId } })
    await prisma.paymentEffect.deleteMany({ where: { paymentId: { in: pagos } } })
    await prisma.paymentAllocation.deleteMany({ where: { paymentId: { in: pagos } } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.orderItemModifier.deleteMany({ where: { orderItem: { orderId: { in: ids } } } })
    await prisma.kdsOrder.deleteMany({ where: { venueId } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.deliveryChannelLink.deleteMany({ where: { venueId } })
    await prisma.venueTenderTypeRevision.deleteMany({ where: { venueId } })
    await prisma.venueTenderType.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('refresco por agua al mismo precio: comanda nueva con sólo el agua, por imprimir, y no se repite al releer', async () => {
    const { order, externalId } = await sembrar([TACOS, REFRESCO])
    await prisma.kdsOrder.updateMany({ where: { orderId: order.id }, data: { printedAt: new Date() } })
    uberDice(pedido(externalId, [TACOS, AGUA]))

    await reconciliar(order.id, 'ev-1')

    const [original, nueva, ...sobran] = await comandas(order.id)
    expect(sobran).toHaveLength(0)
    expect(original.items.map(i => i.productName).sort()).toEqual(['RETIRADO · Refresco', 'Tacos'])
    expect(nueva).toMatchObject({
      orderNumber: original.orderNumber,
      orderType: 'DELIVERY',
      customerName: 'Cliente D6',
      printStationId: original.printStationId,
      status: 'NEW',
      printedAt: null,
    })
    expect(nueva.items).toHaveLength(1)
    expect(nueva.items[0]).toMatchObject({
      productName: 'AGREGADO · Agua mineral',
      quantity: 1,
      notes: 'sin hielo',
      modifiers: JSON.stringify(['Limón']),
      externalLineId: 'c',
      orderItemId: null,
    })
    // La tablet la ve sola: por imprimir, aunque la primera ya salió en papel.
    const enPantalla = (await listKdsOrders(venueId, 'NEW,PREPARING,READY')).filter(k => k.orderId === order.id)
    expect(enPantalla.map(k => k.needsPrint)).toEqual([false, true])

    // Los ~8 releídos del mismo aviso no mandan otra.
    await reconciliar(order.id, 'ev-1')
    await reconciliar(order.id, 'ev-2')
    expect(await comandas(order.id)).toHaveLength(2)
    const bitacora = await cambiosEnBitacora(order.id)
    expect(bitacora).toHaveLength(1)
    expect(bitacora[0].data).toMatchObject({
      eventId: 'ev-1',
      items: [{ lineId: 'c', productName: 'Agua mineral', quantity: 1, antes: null }],
    })
    // Lo que NO hace todavía: la cuenta sigue con sus dos renglones de siempre.
    expect(await prisma.orderItem.count({ where: { orderId: order.id } })).toBe(2)
  })

  it('el producto agregado sale en SU estación: trae el producto y la categoría del catálogo', async () => {
    const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Bebidas', slug: `bebidas-${Date.now()}` } })
    const agua = await prisma.product.create({
      data: {
        venueId,
        sku: `AGUA-${Date.now()}`,
        name: 'Agua mineral',
        price: 20,
        categoryId: categoria.id,
        externalId: 'UBER_EATS:cat-c',
      },
    })
    const { order, externalId } = await sembrar([TACOS, REFRESCO])
    uberDice(pedido(externalId, [TACOS, AGUA]))

    await reconciliar(order.id)

    const [, nueva] = await comandas(order.id)
    expect(nueva.items[0]).toMatchObject({ productId: agua.id, categoryId: categoria.id })
    await prisma.product.update({ where: { id: agua.id }, data: { externalId: null } })
  })

  it('la misma línea cambia de cantidad: si baja dice cuántos eran; si sube, sólo lo que falta preparar', async () => {
    const { order, externalId } = await sembrar([{ ...TACOS, cantidad: 2 }, REFRESCO])

    uberDice(pedido(externalId, [{ ...TACOS, cantidad: 1 }, REFRESCO]))
    await reconciliar(order.id)
    await reconciliar(order.id)
    uberDice(pedido(externalId, [{ ...TACOS, cantidad: 3 }, REFRESCO]))
    await reconciliar(order.id)
    await reconciliar(order.id)
    uberDice(pedido(externalId, [{ ...TACOS, cantidad: 4 }, REFRESCO]))
    await reconciliar(order.id)

    // Quien falta es UNA pieza: «No tengo este producto» quita la línea ENTERA en Uber, así que ese renglón no lo ofrece.
    uberDice(pedido(externalId, [{ ...TACOS, cantidad: 2 }, REFRESCO]))
    await reconciliar(order.id)

    const [original, menos, mas, otroMas, otroMenos, ...sobran] = await comandas(order.id)
    expect(sobran).toHaveLength(0)
    expect(menos.items).toMatchObject([{ productName: 'CAMBIÓ · Tacos (eran 2)', quantity: 1, externalLineId: 'a' }])
    // 1 → 3: «3x» junto a lo ya pedido se leería como más tacos de los que son.
    expect(mas.items).toMatchObject([{ productName: 'AGREGADO · Tacos (ahora son 3)', quantity: 2 }])
    expect(otroMas.items).toMatchObject([{ productName: 'AGREGADO · Tacos (ahora son 4)', quantity: 1 }])
    // Ligado al renglón de la venta: si después lo quitan, se marca en todas las comandas.
    const renglonDeLaVenta = original.items.find(i => i.externalLineId === 'a')!.orderItemId
    expect(renglonDeLaVenta).toEqual(expect.any(String))
    expect(menos.items[0].orderItemId).toBe(renglonDeLaVenta)
    expect([mas, otroMas].map(k => k.items[0].orderItemId)).toEqual([null, null])
    expect(otroMenos.items).toMatchObject([{ productName: 'CAMBIÓ · Tacos (eran 4)', quantity: 2, orderItemId: renglonDeLaVenta }])

    // Y si Uber quita los tacos, se tachan en TODAS, también donde sólo iba la diferencia.
    uberDice(pedido(externalId, [REFRESCO]))
    await reconciliar(order.id)
    const tacos = (await comandas(order.id)).flatMap(k => k.items).filter(i => i.externalLineId === 'a')
    expect(tacos).toHaveLength(5)
    expect(tacos.every(i => i.removedAt && i.productName.match(/RETIRADO/g)?.length === 1)).toBe(true)
  })

  it('lo agregado que luego quitan sale RETIRADO y no vuelve como nuevo', async () => {
    const { order, externalId } = await sembrar([TACOS])
    uberDice(pedido(externalId, [TACOS, AGUA]))
    await reconciliar(order.id)
    uberDice(pedido(externalId, [TACOS]))
    await reconciliar(order.id)
    await reconciliar(order.id)

    const todas = await comandas(order.id)
    expect(todas).toHaveLength(2)
    expect(todas[1].items).toMatchObject([{ productName: 'RETIRADO · AGREGADO · Agua mineral', removedAt: expect.any(Date) }])
    expect(todas[0].items).toMatchObject([{ productName: 'Tacos', removedAt: null }])
  })

  it('lo que la cocina ya retiró y Uber todavía enseña NO vuelve como agregado', async () => {
    const { order, externalId } = await sembrar([TACOS, REFRESCO])
    const refresco = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id, externalLineId: 'b' } })
    await prisma.$transaction(tx => applyLineRemoval(tx, { orderId: order.id, orderItemId: refresco.id, origin: 'STAFF' }))
    uberDice(pedido(externalId, [TACOS, REFRESCO]))

    await reconciliar(order.id)

    expect(await comandas(order.id)).toHaveLength(1)
  })

  it('Uber sube la venta: el dinero espera a una persona, pero la cocina sí se entera, también con el pedido ya detenido', async () => {
    const { order, externalId } = await sembrar([TACOS])
    uberDice(pedido(externalId, [TACOS, AGUA]))
    expect((await reconciliar(order.id)).outcome).toBe('BLOCKED_INCREASE')
    uberDice(pedido(externalId, [TACOS, AGUA, { linea: 'd', nombre: 'Flan', precio: 45 }]))
    expect((await reconciliar(order.id)).outcome).toBe('BLOCKED_INCREASE')

    const nombres = (await comandas(order.id)).map(k => k.items.map(i => i.productName))
    expect(nombres).toEqual([['Tacos'], ['AGREGADO · Agua mineral'], ['AGREGADO · Flan']])
    expect(await prisma.payment.count({ where: { orderId: order.id } })).toBe(1)
  })

  it('con el pedido ya cerrado en Uber no se manda nada a preparar', async () => {
    const { order, externalId } = await sembrar([TACOS, REFRESCO])
    uberDice(pedido(externalId, [TACOS, AGUA], { providerClosed: true }))
    await reconciliar(order.id)
    expect(await comandas(order.id)).toHaveLength(1)
  })

  it('«Listo» en la primera comanda no le dice «listo» a Uber mientras falte la agregada', async () => {
    const { order, externalId } = await sembrar([TACOS, REFRESCO])
    uberDice(pedido(externalId, [TACOS, AGUA]))
    await reconciliar(order.id)
    const listo = jest.spyOn(uberAdapter, 'markOrderReady').mockResolvedValue({ ok: true, status: 200, raw: '' })
    const [primera, agregada] = await comandas(order.id)

    await bumpKdsOrder(venueId, primera.id)
    // El barrido que reintenta los «listo» perdidos tampoco lo manda.
    await (new DeliveryLineActionReconcilerJob() as unknown as { reintentarListos(): Promise<number> }).reintentarListos()
    expect(listo.mock.calls.filter(c => c[0] === externalId)).toHaveLength(0)

    await bumpKdsOrder(venueId, agregada.id)
    const plazo = Date.now() + 5_000
    let sellado: Date | null = null
    while (!sellado && Date.now() < plazo) {
      sellado = (await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).readyReportedAt
      if (!sellado) await new Promise(r => setTimeout(r, 25))
    }
    expect(sellado).not.toBeNull()
    expect(listo.mock.calls.filter(c => c[0] === externalId)).toHaveLength(1)
    expect((await prisma.kdsOrder.findMany({ where: { orderId: order.id } })).every(k => k.status === KdsOrderStatus.COMPLETED)).toBe(true)
  })

  it('«Listo» mientras se está leyendo el cambio: no sale antes que la comanda nueva', async () => {
    const { order, externalId } = await sembrar([TACOS])
    const listo = jest.spyOn(uberAdapter, 'markOrderReady').mockResolvedValue({ ok: true, status: 200, raw: '' })
    uberDice(pedido(externalId, [TACOS, AGUA]))
    jest.spyOn(uberAdapter, 'fetchOrder').mockImplementation(async () => {
      await new Promise(r => setTimeout(r, 600))
      return pedido(externalId, [TACOS, AGUA])
    })

    const leyendo = reconciliar(order.id)
    await new Promise(r => setTimeout(r, 200))
    await bumpKdsOrder(venueId, (await comandas(order.id))[0].id)
    await leyendo
    await new Promise(r => setTimeout(r, 500))

    expect(await comandas(order.id)).toHaveLength(2)
    expect(listo.mock.calls.filter(c => c[0] === externalId)).toHaveLength(0)
    // Y la reserva quedó suelta: al terminar la segunda, sale.
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).deliveryOpInFlight).toBeNull()
  })

  it('si quitan lo agregado, esa comanda ya no frena el «listo»: ni al marcar la primera ni si ya estaba marcada', async () => {
    const listo = jest.spyOn(uberAdapter, 'markOrderReady').mockResolvedValue({ ok: true, status: 200, raw: '' })
    const barrido = new DeliveryLineActionReconcilerJob() as unknown as { reintentarListos(): Promise<number> }
    const avisos = (externalId: string) => listo.mock.calls.filter(c => c[0] === externalId).length

    // Quitan lo agregado y luego la cocina marca la primera: la segunda sólo trae lo tachado.
    const antes = await sembrar([TACOS])
    uberDice(pedido(antes.externalId, [TACOS, AGUA]))
    await reconciliar(antes.order.id)
    uberDice(pedido(antes.externalId, [TACOS]))
    await reconciliar(antes.order.id)
    await bumpKdsOrder(venueId, (await comandas(antes.order.id))[0].id)
    const plazo = Date.now() + 5_000
    while (avisos(antes.externalId) === 0 && Date.now() < plazo) await new Promise(r => setTimeout(r, 25))
    expect(avisos(antes.externalId)).toBe(1)

    // La cocina marcó la primera, y DESPUÉS quitan lo agregado: nadie vuelve a tocar «Listo»; lo manda el barrido.
    const aviso = jest.spyOn(respuestas, 'markDeliveryOrderReady')
    const despues = await sembrar([TACOS])
    uberDice(pedido(despues.externalId, [TACOS, AGUA]))
    await reconciliar(despues.order.id)
    await bumpKdsOrder(venueId, (await comandas(despues.order.id))[0].id)
    expect((await aviso.mock.results[0].value).outcome).toBe('KITCHEN_NOT_DONE')
    uberDice(pedido(despues.externalId, [TACOS]))
    await reconciliar(despues.order.id)
    expect(avisos(despues.externalId)).toBe(0)
    await barrido.reintentarListos()
    expect(avisos(despues.externalId)).toBe(1)
  })

  it('el aviso nuevo de Uber (el cliente editó su pedido) ya no se tira: llega a la cocina y se sigue releyendo', async () => {
    const { order, externalId } = await sembrar([TACOS, REFRESCO])
    uberDice(pedido(externalId, [TACOS, AGUA]))

    const r = await processUberEvent(await evento('orders.customer_order_edit', externalId))

    expect(r).toMatchObject({ outcome: 'FAILED', error: 'CAMBIO_SIN_CONFIRMAR', orderId: order.id })
    expect((await comandas(order.id))[1].items).toMatchObject([{ productName: 'AGREGADO · Agua mineral' }])
  })

  it('un aviso cuyo único rastro fue la comanda no se reporta como «la app no reflejó el cambio»', async () => {
    const { order, externalId } = await sembrar([TACOS, REFRESCO])
    uberDice(pedido(externalId, [TACOS, REFRESCO, { linea: 'e', nombre: 'Salsa', precio: 0 }]))
    const fila = await evento('orders.customer_order_edit', externalId)
    await processUberEvent(fila)
    await prisma.deliveryOrderEvent.update({ where: { id: fila }, data: { receivedAt: new Date(Date.now() - 4 * 3_600_000) } })
    await processUberEvent(fila)

    const incidencias = await prisma.activityLog.findMany({
      where: { venueId, entityId: order.id, action: { startsWith: 'DELIVERY_ORDER_CHANGE_UN' } },
    })
    expect(incidencias.map(i => i.action)).toEqual(['DELIVERY_ORDER_CHANGE_UNCONFIRMED'])
  })

  it('programado que cambia antes de su hora: no se adelanta a la cocina, y al liberarlo salen los dos', async () => {
    const { order, externalId } = await sembrar([TACOS, REFRESCO], { scheduledFor: new Date(Date.now() + 5 * 3_600_000) })
    uberDice(pedido(externalId, [TACOS, AGUA]))
    await processUberEvent(await evento('orders.customer_order_edit', externalId))
    expect(await comandas(order.id)).toHaveLength(0)

    expect((await processUberEvent(await evento('orders.release', externalId))).outcome).toBe('RELEASED')

    const nombres = (await comandas(order.id)).map(k => k.items.map(i => i.productName).sort())
    expect(nombres).toEqual([['RETIRADO · Refresco', 'Tacos'], ['AGREGADO · Agua mineral']])
  })

  it('programado que cambió y Uber no contesta al liberarlo: el aviso queda por reintentar y el reintento avisa a la cocina', async () => {
    const { order, externalId } = await sembrar([TACOS], { scheduledFor: new Date(Date.now() + 5 * 3_600_000) })
    uberDice(pedido(externalId, [TACOS, AGUA]))
    await processUberEvent(await evento('orders.customer_order_edit', externalId))
    const release = await evento('orders.release', externalId)
    jest.spyOn(uberAdapter, 'fetchOrder').mockRejectedValue(new Error('Uber no contesta'))

    expect((await processUberEvent(release)).outcome).toBe('FAILED')
    // La cocina ya tiene lo que se sabía: el reintento sólo falta por lo agregado.
    expect(await comandas(order.id)).toHaveLength(1)
    expect((await prisma.deliveryOrderEvent.findUniqueOrThrow({ where: { id: release } })).status).toBe('FAILED')

    uberDice(pedido(externalId, [TACOS, AGUA]))
    expect((await processUberEvent(release)).outcome).toBe('RELEASED')
    expect((await comandas(order.id)).map(k => k.items.map(i => i.productName))).toEqual([['Tacos'], ['AGREGADO · Agua mineral']])
  })
})
