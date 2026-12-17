/**
 * Integration (Postgres REAL) — hz:9509ef76:D2: el dueño comprueba con el comprobante del cliente que lo cobrado en una app fue crédito o
 * débito, y la factura de ESA venta sale con 04/28 en vez de 31. Un solo escritor con CAS, su bitácora, y nada de dinero cambia (el
 * reembolso sigue viendo el cobro como «no es tarjeta»).
 *
 * Sólo crea filas propias (sufijo único) y las borra en `afterAll`, falle o no.
 */
import { DeliveryProvider, type DeliveryChannelLink } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { loadOrderForCfdiFromDb } from '@/services/fiscal/cfdi.service'
import { ORDER_SELECT, ticketParaGlobal } from '@/services/fiscal/cfdiGlobal.service'
import { confirmarFormaDePago, formaDeLaApp } from '@/services/fiscal/formaDePagoComprobada.service'
import { mapFormaPago } from '@/services/fiscal/satCatalog'
import { esCobroConTarjeta } from '@/services/tpv/terminalRefundTarget'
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

describe('hz:9509ef76:D2 · forma de pago comprobada de un pedido de app', () => {
  const sufijo = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`
  let orgId: string | undefined
  let venueId: string | undefined
  let otroVenueId: string | undefined
  let link: DeliveryChannelLink
  let orderId: string
  let fiscalEmisorId: string

  const formaDeLaFactura = async (id: string) => {
    const f = (await loadOrderForCfdiFromDb(id, { permitirEfectivo: true }))!
    expect(f.unsupportedReasons ?? []).toEqual([])
    return mapFormaPago(f.paymentMethod, f.tenderSatFormaPago)
  }
  const confirmar = (clave: '04' | '28' | '31', anterior: '04' | '28' | '31', v = venueId!) =>
    confirmarFormaDePago({ venueId: v, orderId, clave, anterior, nota: 'Recibo de la app del cliente, tarjeta de débito', staffId: null })

  beforeAll(async () => {
    orgId = (
      await prisma.organization.create({ data: { name: `Org forma-app ${sufijo}`, email: `fa-${sufijo}@t.mx`, phone: '5555555555' } })
    ).id
    venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V forma-app ${sufijo}`, slug: `v-fa-${sufijo}` } })).id
    otroVenueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V2 forma-app ${sufijo}`, slug: `v2-fa-${sufijo}` } }))
      .id
    link = await prisma.deliveryChannelLink.create({
      data: { venueId, provider: DeliveryProvider.UBER_EATS, externalLocationId: `forma-app-it-${sufijo}`, webhookSecret: 'x' },
    })
    fiscalEmisorId = (
      await prisma.fiscalEmisor.create({
        data: { venueId, rfc: 'AAA010101AAA', legalName: sufijo, regimenFiscal: '601', lugarExpedicion: '01000' },
      })
    ).id
    const raw = JSON.parse(JSON.stringify(pedidoConModificadores))
    const pedido = raw.order ?? raw
    pedido.id = `${pedido.id}-${sufijo}`
    orderId = (await ingestDeliveryOrder(mapUberOrder(raw), link)).order.id
  })

  afterAll(async () => {
    if (!venueId || !orgId) return
    // Sin `try/catch` a propósito: si la limpieza falla, jest pone el archivo en rojo (hz:52819893:D13).
    const ids = (await prisma.order.findMany({ where: { venueId }, select: { id: true } })).map(o => o.id)
    const pagos = (await prisma.payment.findMany({ where: { venueId }, select: { id: true } })).map(p => p.id)
    await prisma.deliveryOrderEvent.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId: { in: [venueId, otroVenueId!] } } })
    await prisma.venueTransaction.deleteMany({ where: { venueId } })
    await prisma.cfdi.deleteMany({ where: { venueId } })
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
    await prisma.venue.deleteMany({ where: { id: { in: [venueId, otroVenueId!] } } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('sin comprobar: sale 31 y «Facturar» sabe que la cobró Uber Eats', async () => {
    expect(await formaDeLaApp(venueId!, orderId)).toEqual({ app: 'Uber Eats', clave: '31' })
    expect(await formaDeLaFactura(orderId)).toBe('31')
  })

  it('otro negocio no la encuentra ni la cambia', async () => {
    expect(await formaDeLaApp(otroVenueId!, orderId)).toBeNull()
    expect(await confirmar('28', '31', otroVenueId!)).toMatchObject({ ok: false, code: 'NO_ENCONTRADA' })
  })

  it('🔴 dos personas a la vez desde la misma vista: sólo una escribe y queda UNA bitácora', async () => {
    const [a, b] = await Promise.all([confirmar('28', '31'), confirmar('04', '31')])
    const ganadora = [a, b].filter(r => r.ok)
    expect(ganadora).toHaveLength(1)
    const clave = (ganadora[0] as { clave: string }).clave
    // Codex código r3 #1/#5: el 409 trae la forma de ahora (la que guardó la otra persona).
    expect([a, b].filter(r => !r.ok)).toEqual([expect.objectContaining({ code: 'CAMBIO_EN_OTRA_PANTALLA', actual: clave })])
    expect(await formaDeLaApp(venueId!, orderId)).toEqual({ app: 'Uber Eats', clave })
    const logs = await prisma.activityLog.findMany({ where: { venueId, action: 'PAYMENT_SAT_FORMA_CONFIRMED' }, take: 5 })
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ entity: 'Order', entityId: orderId, data: expect.objectContaining({ anterior: '31', nueva: clave }) })
    // Vuelve a «la app no lo dijo» para los casos que siguen.
    expect(await confirmar('31', clave as '04' | '28')).toMatchObject({ ok: true, cambio: true })
  })

  it('🔴 comprobada con débito: la individual y la global salen 28; el reembolso sigue sin verla como tarjeta', async () => {
    expect(await confirmar('28', '31')).toMatchObject({ ok: true, clave: '28', cambio: true })
    expect(await formaDeLaFactura(orderId)).toBe('28')
    const global = ticketParaGlobal(await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: ORDER_SELECT }))
    expect(global).toMatchObject({ ok: true, orden: { formaPago: '28' } })
    const pago = await prisma.payment.findFirstOrThrow({
      where: { orderId, venueId },
      select: { method: true, tenderSatFormaPago: true, externalSource: true, formaPagoComprobada: true },
    })
    expect(pago.formaPagoComprobada).toBe('28')
    expect(esCobroConTarjeta(pago)).toBe(false)
  })

  it('🔴 doble clic: uno cambia, el otro ve que ya quedó; repetir no escribe otra bitácora', async () => {
    const contar = () => prisma.activityLog.count({ where: { venueId, action: 'PAYMENT_SAT_FORMA_CONFIRMED' } })
    const antes = await contar()
    const [a, b] = await Promise.all([confirmar('31', '28'), confirmar('31', '28')])
    expect([a.ok, b.ok]).toEqual([true, true])
    expect([a, b].filter(r => r.ok && r.cambio)).toHaveLength(1)
    expect(await contar()).toBe(antes + 1)
    expect(await confirmar('31', '31')).toMatchObject({ ok: true, cambio: false })
    expect(await contar()).toBe(antes + 1)
    expect(await formaDeLaFactura(orderId)).toBe('31')
  })

  it('🔴 con la factura de la venta timbrándose no se cambia (saldría con la forma vieja)', async () => {
    const enCurso = await prisma.cfdi.create({
      data: {
        venueId: venueId!,
        orderId,
        fiscalEmisorId,
        flow: 'STAFF_B',
        status: 'STAMPING',
        protocoloIva: 1,
        receptorRfc: 'EKU9003173C9',
        receptorNombre: 'ESCUELA KEMPER URGATE',
        receptorRegimen: '601',
        receptorCp: '64000',
        usoCfdi: 'G03',
        formaPago: '31',
        metodoPago: 'PUE',
        subtotalCents: 0,
        taxCents: 0,
        totalCents: 0,
      },
    })
    expect(await confirmar('28', '31')).toMatchObject({ ok: false, code: 'FACTURA_EN_CURSO' })
    expect(await formaDeLaApp(venueId!, orderId)).toEqual({ app: 'Uber Eats', clave: '31' })
    // Ya timbrada: sí se cambia (después se sustituye).
    await prisma.cfdi.update({ where: { id: enCurso.id }, data: { status: 'STAMPED' } })
    expect(await confirmar('28', '31')).toMatchObject({ ok: true, cambio: true })
    expect(await confirmar('31', '28')).toMatchObject({ ok: true, cambio: true })
    await prisma.cfdi.delete({ where: { id: enCurso.id } })
  })

  it('🔴 Codex código r1 #2 · con una factura GLOBAL que trae la venta timbrándose o en duda tampoco se cambia', async () => {
    const global = await prisma.cfdi.create({
      data: {
        venueId: venueId!,
        fiscalEmisorId,
        flow: 'STAFF_B',
        isGlobal: true,
        status: 'STAMPING',
        protocoloIva: 1,
        receptorRfc: 'XAXX010101000',
        receptorNombre: 'PUBLICO EN GENERAL',
        receptorRegimen: '616',
        receptorCp: '64000',
        usoCfdi: 'S01',
        formaPago: '31',
        metodoPago: 'PUE',
        subtotalCents: 0,
        taxCents: 0,
        totalCents: 0,
      },
    })
    await prisma.cfdiGlobalOrden.create({ data: { cfdiId: global.id, orderId, huella: 'h' } })
    try {
      expect(await confirmar('28', '31')).toMatchObject({ ok: false, code: 'FACTURA_EN_CURSO', message: expect.stringMatching(/global/) })
      // En duda (el PAC pudo haberla timbrado): igual.
      await prisma.cfdi.update({
        where: { id: global.id },
        data: { status: 'STAMP_FAILED', enviadoAt: new Date(), falloDefinitivo: false },
      })
      expect(await confirmar('28', '31')).toMatchObject({ ok: false, code: 'FACTURA_EN_CURSO' })
      expect(await formaDeLaApp(venueId!, orderId)).toEqual({ app: 'Uber Eats', clave: '31' })
      // Ya timbrada: sí (la individual que se haga después sale con la nueva).
      await prisma.cfdi.update({ where: { id: global.id }, data: { status: 'STAMPED' } })
      expect(await confirmar('28', '31')).toMatchObject({ ok: true, cambio: true })
      expect(await confirmar('31', '28')).toMatchObject({ ok: true, cambio: true })
    } finally {
      await prisma.cfdiGlobalOrden.deleteMany({ where: { cfdiId: global.id } })
      await prisma.cfdi.delete({ where: { id: global.id } })
    }
  })

  it('una venta que no cobró una app se rechaza, y la base no acepta otra clave', async () => {
    const venta = await prisma.order.create({
      data: { venueId: venueId!, orderNumber: `fa-${sufijo}`, subtotal: 100, taxAmount: 0, total: 100, paymentStatus: 'PAID' },
    })
    const tarjeta = await prisma.payment.create({
      data: {
        venueId: venueId!,
        orderId: venta.id,
        amount: 100,
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 100,
        method: 'CREDIT_CARD',
        status: 'COMPLETED',
      },
    })
    expect(await formaDeLaApp(venueId!, venta.id)).toBeNull()
    expect(
      await confirmarFormaDePago({ venueId: venueId!, orderId: venta.id, clave: '28', anterior: '31', nota: 'prueba', staffId: null }),
    ).toMatchObject({ ok: false, code: 'NO_ES_DE_APP' })
    await expect(prisma.payment.update({ where: { id: tarjeta.id }, data: { formaPagoComprobada: '99' } })).rejects.toThrow(
      /Payment_formaPagoComprobada_valida/,
    )
  })
})
