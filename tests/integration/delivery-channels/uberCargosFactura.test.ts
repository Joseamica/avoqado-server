/**
 * Integration (Postgres REAL) — hz:9509ef76:D1: un pedido de Uber Eats con un CARGO DEL COMERCIO (bolsa, envío propio) se factura.
 *
 * Sobre el pedido real del sandbox (`pedido-con-modificadores-uapi.json`) Uber le suma $5 de cargos al total que liquida al negocio.
 * Antes la ingesta no guardaba esos $5 en ninguna columna y la factura se detenía: «El total de la factura ($194) no coincide con
 * lo cobrado ($199)». Ahora quedan en `deliveryFeeAmount` y salen en su propio concepto, en la individual y en la global.
 *
 * Sólo crea filas propias (sufijo único) y las borra en `afterAll`, falle o no.
 */
import { DeliveryProvider, type DeliveryChannelLink } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { loadOrderForCfdiFromDb } from '@/services/fiscal/cfdi.service'
import { ORDER_SELECT, ticketParaGlobal } from '@/services/fiscal/cfdiGlobal.service'
import { ingestDeliveryOrder } from '@/services/delivery-channels/core/deliveryOrderIngestion.service'
import { mapUberOrder } from '@/services/delivery-channels/providers/uber-eats/uber.mapper'
import pedidoConModificadores from '../../fixtures/delivery/uber/pedido-con-modificadores-uapi.json'

jest.setTimeout(60_000)

/** 🔴 La base es compartida por ~20 sesiones: fuera de una base de PRUEBAS no se toca nada. */
const esBaseDePrueba = (nombre: string) =>
  nombre === 'av-db-25-test' || /^(codex_testarudo_test_|avoqado_(?:[a-z0-9]+|cambio_r5)_test_)/.test(nombre)
{
  const url = new URL(process.env.DATABASE_URL ?? '')
  const nombre = decodeURIComponent(url.pathname.slice(1))
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || !esBaseDePrueba(nombre)) {
    throw new Error(`Base inesperada para esta prueba: ${url.hostname}/${nombre}`)
  }
}

describe('hz:9509ef76:D1 · pedido de Uber con cargos del comercio: se factura', () => {
  const sufijo = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  let orgId: string | undefined
  let venueId: string | undefined
  let link: DeliveryChannelLink

  beforeAll(async () => {
    orgId = (
      await prisma.organization.create({ data: { name: `Org uber-cargos ${sufijo}`, email: `uc-${sufijo}@t.mx`, phone: '5555555555' } })
    ).id
    venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V uber-cargos ${sufijo}`, slug: `v-uc-${sufijo}` } })).id
    link = await prisma.deliveryChannelLink.create({
      data: { venueId, provider: DeliveryProvider.UBER_EATS, externalLocationId: `uber-cargos-it-${sufijo}`, webhookSecret: 'x' },
    })
    await prisma.fiscalEmisor.create({
      data: { venueId, rfc: 'AAA010101AAA', legalName: sufijo, regimenFiscal: '601', lugarExpedicion: '01000' },
    })
  })

  afterAll(async () => {
    if (!venueId || !orgId) return
    // Sin `try/catch` a propósito: si la limpieza falla, jest pone el archivo en rojo (hz:52819893:D13).
    const ids = (await prisma.order.findMany({ where: { venueId }, select: { id: true } })).map(o => o.id)
    const pagos = (await prisma.payment.findMany({ where: { venueId }, select: { id: true } })).map(p => p.id)
    await prisma.deliveryOrderEvent.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venueTransaction.deleteMany({ where: { venueId } })
    await prisma.paymentEffect.deleteMany({ where: { paymentId: { in: pagos } } })
    await prisma.paymentAllocation.deleteMany({ where: { paymentId: { in: pagos } } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.orderItemModifier.deleteMany({ where: { orderItem: { orderId: { in: ids } } } })
    await prisma.kdsOrder.deleteMany({ where: { venueId } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.deliveryChannelLink.deleteMany({ where: { venueId } })
    await prisma.venueTenderTypeRevision.deleteMany({ where: { venueId } })
    await prisma.venueTenderType.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.fiscalEmisor.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('🔴 $194 de comida + $5 de cargos que Uber liquida: la individual sale por $199 con su concepto y la global la lleva', async () => {
    const raw = JSON.parse(JSON.stringify(pedidoConModificadores))
    const pedido = raw.order ?? raw
    pedido.id = `${pedido.id}-${sufijo}`
    pedido.payment.payment_detail.order_total.gross.amount_e5 += 500000 // +$5 de cargos del comercio
    const normalized = mapUberOrder(raw)
    expect(normalized.payment.merchantFees).toBe('5.00')

    const { order } = await ingestDeliveryOrder(normalized, link)
    const guardada = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(guardada.deliveryFeeAmount.toFixed(2)).toBe('5.00')

    const factura = (await loadOrderForCfdiFromDb(order.id, { permitirEfectivo: true }))!
    expect(factura.unsupportedReasons ?? []).toEqual([])
    expect(factura.totalCents).toBe(factura.paidCents)
    expect(factura.order.items.at(-1)).toMatchObject({
      productName: 'Cargos del pedido a domicilio',
      quantity: 1,
      product: { satProductKey: '90101800', satUnitKey: 'E48', objetoImp: '02' },
    })
    expect(Number(factura.order.items.at(-1)!.unitPrice)).toBe(5)

    const global = ticketParaGlobal(await prisma.order.findUniqueOrThrow({ where: { id: order.id }, select: ORDER_SELECT }))
    expect(global).toMatchObject({ ok: true, motivoReales: null, orden: { paidCents: factura.paidCents } })
  })
})
