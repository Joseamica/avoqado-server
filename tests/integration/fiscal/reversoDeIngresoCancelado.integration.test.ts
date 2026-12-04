/**
 * El ingreso de un pedido de reparto que la plataforma cancela DESPUÉS de contabilizarlo sale solo del libro (hz:7dc9092c:D15).
 *
 * 🔴 POR QUÉ EXISTE: el generador sólo lee cobros de pedidos NO cancelados y nunca mira lo que ya escribió. Si el contador
 * generaba el mes y luego Uber o Rappi cancelaban el pedido, la venta, el IVA y la propina se quedaban en el Estado de
 * resultados contable aunque el panel ya los había quitado. Ahora la siguiente generación escribe la póliza espejo
 * («Pedido cancelado #N · anula la póliza F»), en la misma fecha, con las cuentas al revés.
 *
 * Contra PostgreSQL real, con la ingesta y la cancelación REALES del reparto: la llave única del espejo, la lectura de lo ya
 * escrito y dos generaciones a la vez no los dice un mock.
 */
import { DeliveryChannelLink, DeliveryProvider, OrderSource } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'

import prisma from '@/utils/prismaClient'
import { applyDeliveryRefund } from '@/services/delivery-channels/core/applyDeliveryRefund.service'
import { cancelDeliveryOrder } from '@/services/delivery-channels/core/cancelDeliveryOrder.service'
import { ingestDeliveryOrder } from '@/services/delivery-channels/core/deliveryOrderIngestion.service'
import type { NormalizedDeliveryOrder } from '@/services/delivery-channels/core/types'
import { getAccountingReports } from '@/services/fiscal/accountingReports.service'
import { generatePoliciesForVenue } from '@/services/fiscal/autoPosting.service'
import { limpiarNegocios, nuevoNegocio, type Negocio } from './exclusionContable.fixtures'

jest.setTimeout(120_000)

const periodo = formatInTimeZone(new Date(), 'America/Mexico_City', 'yyyy-MM')

describe('pedido de reparto cancelado después de contabilizarlo (hz:7dc9092c:D15)', () => {
  let x: Negocio
  let link: DeliveryChannelLink
  let n = 0

  /** Un pedido de Uber como lo deja la ingesta real: $116 de venta y $10 de propina (o la que se pida) pagados por la plataforma. */
  async function pedido(propina = '10.00') {
    const sufijo = ++n
    const externalOrderId = `d15-${Date.now()}-${sufijo}`
    const normalized: NormalizedDeliveryOrder = {
      externalId: externalOrderId,
      displayId: `D15-${sufijo}`,
      source: OrderSource.UBER_EATS,
      items: [{ externalId: `a-${sufijo}`, lineId: 'a', name: `Tacos ${sufijo}`, quantity: 1, unitPrice: '116.00', total: '116.00' }],
      payment: {
        currency: 'MXN',
        saleAmount: '116.00',
        merchantFees: '0.00',
        discountAmount: '0.00',
        tipAmount: propina,
        externallyPaidSale: '116.00',
        externallyPaidTip: propina,
        cashDueSale: '0.00',
        cashDueTip: '0.00',
      },
      customer: { name: 'Cliente D15' },
      raw: { fuente: 'test' },
      placedAt: new Date(),
    }
    const { order } = await ingestDeliveryOrder(normalized, link)
    return { orderId: order.id, externalOrderId }
  }

  const generar = () => generatePoliciesForVenue(x.venueId, { period: periodo })

  /** Las pólizas cuyo origen es un cobro de esta orden (venta, devolución y sus espejos). */
  async function polizasDe(orderId: string) {
    const pagos = (await prisma.payment.findMany({ where: { orderId }, select: { id: true }, take: 50 })).map(p => p.id)
    return prisma.journalEntry.findMany({
      where: { organizationId: x.organizationId, sourceId: { in: pagos } },
      select: { idempotencyKey: true, source: true, type: true, date: true, concept: true, lines: true },
      orderBy: { folio: 'asc' },
      take: 50,
    })
  }

  /** Saldo neto (cargos − abonos) por cuenta de esas pólizas: todo en 0 = la orden no dejó nada en el libro. */
  async function netoPorCuenta(orderId: string) {
    const neto = new Map<string, number>()
    for (const e of await polizasDe(orderId))
      for (const l of e.lines) neto.set(l.ledgerAccountId, (neto.get(l.ledgerAccountId) ?? 0) + l.debitCents - l.creditCents)
    return [...neto.values()]
  }

  const ingresosDelLibro = async () => (await getAccountingReports(x.venueId, periodo)).incomeStatement.ingresos.totalCents

  beforeAll(async () => {
    x = await nuevoNegocio()
    link = await prisma.deliveryChannelLink.create({
      data: { venueId: x.venueId, provider: DeliveryProvider.UBER_EATS, externalLocationId: `store-d15-${x.rfc}`, webhookSecret: 'x' },
    })
  })

  afterAll(async () => {
    // Si beforeAll no llegó a crear el negocio, no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!x?.venueId) return
    const venueId = x.venueId
    const ordenes = (await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 100 })).map(o => o.id)
    const pagos = (await prisma.payment.findMany({ where: { venueId }, select: { id: true }, take: 100 })).map(p => p.id)
    await prisma.journalEntry.deleteMany({ where: { organizationId: x.organizationId } })
    await prisma.deliveryLineAction.deleteMany({ where: { venueId } })
    await prisma.venueTransaction.deleteMany({ where: { venueId } })
    await prisma.paymentEffect.deleteMany({ where: { paymentId: { in: pagos } } })
    await prisma.paymentAllocation.deleteMany({ where: { paymentId: { in: pagos } } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.orderItemModifier.deleteMany({ where: { orderItem: { orderId: { in: ordenes } } } })
    await prisma.orderItemSelloIva.deleteMany({ where: { orderItem: { orderId: { in: ordenes } } } })
    await prisma.kdsOrder.deleteMany({ where: { venueId } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.deliveryChannelLink.deleteMany({ where: { venueId } })
    await prisma.venueTenderTypeRevision.deleteMany({ where: { venueId } })
    await prisma.venueTenderType.deleteMany({ where: { venueId } })
    await limpiarNegocios()
  })

  it('generar → la plataforma cancela → generar: el espejo deja en 0 ventas, IVA, banco y propina; repetir (y a la vez) no lo duplica', async () => {
    const { orderId, externalOrderId } = await pedido()

    await generar()
    const [venta] = await polizasDe(orderId)
    expect(venta).toMatchObject({ source: 'PAYMENT', type: 'INGRESO' })
    expect(await ingresosDelLibro()).toBeGreaterThan(0)

    expect((await cancelDeliveryOrder(externalOrderId, DeliveryProvider.UBER_EATS, 'el cliente canceló')).outcome).toBe('CANCELLED')
    const r = await generar()

    const polizas = await polizasDe(orderId)
    expect(polizas.map(e => e.idempotencyKey)).toEqual([venta.idempotencyKey, `anula:${venta.idempotencyKey}`])
    const espejo = polizas[1]
    expect(espejo).toMatchObject({ source: 'ADJUSTMENT', type: 'DIARIO', date: venta.date })
    expect(espejo.concept).toMatch(/^Pedido cancelado #D15-\d+ · anula la póliza \d+$/)
    expect(r.posted).toBe(1)
    expect((await netoPorCuenta(orderId)).every(v => v === 0)).toBe(true)
    expect(await ingresosDelLibro()).toBe(0)

    // Generar dos veces más, y dos a la vez: sigue habiendo UN solo espejo.
    await generar()
    await generar()
    await Promise.all([generar(), generar()])
    expect((await polizasDe(orderId)).map(e => e.idempotencyKey)).toEqual([venta.idempotencyKey, `anula:${venta.idempotencyKey}`])
    expect(await ingresosDelLibro()).toBe(0)
  })

  it('con la devolución de la plataforma ya contabilizada: se anulan las dos y el pedido queda en 0', async () => {
    const { orderId, externalOrderId } = await pedido()
    expect((await applyDeliveryRefund({ externalOrderId, provider: 'UBER_EATS', montoDevuelto: '20.00', motivo: 'reporte' })).outcome).toBe(
      'APPLIED',
    )
    await generar()
    expect((await polizasDe(orderId)).map(e => e.source).sort()).toEqual(['PAYMENT', 'REFUND'])

    expect((await cancelDeliveryOrder(externalOrderId, DeliveryProvider.UBER_EATS, 'el cliente canceló')).outcome).toBe('CANCELLED')
    await generar()

    const llaves = (await polizasDe(orderId)).map(e => e.idempotencyKey)
    expect(llaves.filter(k => k?.startsWith('anula:'))).toHaveLength(2)
    expect((await netoPorCuenta(orderId)).every(v => v === 0)).toBe(true)
    expect(await ingresosDelLibro()).toBe(0)
  })

  it('cancelado ANTES de generar: no se escribe nada (como hoy)', async () => {
    const { orderId, externalOrderId } = await pedido()
    expect((await cancelDeliveryOrder(externalOrderId, DeliveryProvider.UBER_EATS, 'el cliente canceló')).outcome).toBe('CANCELLED')
    await generar()
    expect(await polizasDe(orderId)).toEqual([])
  })

  it('una orden cancelada cuyo dinero NO es de la plataforma (devolución sin venta, reembolsar y luego cancelar) no recibe espejo', async () => {
    // Codex r1 #2: la papelera y «reembolsa y después cancela» dejan CANCELLED una orden con dinero de la caja o la terminal. Ese
    // dinero sí salió (o la comisión sí se pagó): anular sus pólizas borraría del libro un movimiento real.
    const { orderId } = await pedido()
    await prisma.payment.updateMany({ where: { orderId }, data: { source: 'POS' } })
    await generar()
    await prisma.order.update({ where: { id: orderId }, data: { status: 'CANCELLED' } })
    await generar()

    const polizas = await polizasDe(orderId)
    expect(polizas.map(e => e.source)).toEqual(['PAYMENT'])
    expect(polizas.some(e => e.idempotencyKey?.startsWith('anula:'))).toBe(false)
    expect((await netoPorCuenta(orderId)).some(v => v !== 0)).toBe(true)
  })

  it('D16: una cuenta de la póliza original ya inactiva deja ESE pedido pendiente (y dice cuál reactivar), los demás se anulan; reactivada, se anula', async () => {
    // hz:117e7d39:D16. Antes, `postJournalEntry` rechazaba el espejo («No puedes postear a una cuenta inactiva») y toda la generación
    // salía en error, cada vez, hasta reactivar la cuenta; los espejos siguientes tampoco se escribían.
    const conPropina = await pedido()
    const sinPropina = await pedido('0.00')
    await generar()
    const [ventaA] = await polizasDe(conPropina.orderId)
    const [ventaB] = await polizasDe(sinPropina.orderId)
    // La cuenta de propinas sólo la usa la venta con propina: desactivarla bloquea un espejo y no el otro.
    const soloDeA = ventaA.lines.find(l => !ventaB.lines.some(m => m.ledgerAccountId === l.ledgerAccountId))!
    expect(soloDeA).toBeDefined()
    for (const { externalOrderId } of [conPropina, sinPropina])
      expect((await cancelDeliveryOrder(externalOrderId, DeliveryProvider.UBER_EATS, 'el cliente canceló')).outcome).toBe('CANCELLED')
    const cuenta = await prisma.ledgerAccount.update({
      where: { id: soloDeA.ledgerAccountId },
      data: { isActive: false },
      select: { code: true, name: true },
    })

    try {
      const r = await generar()
      expect(r.espejosPendientesPorCuentaInactiva).toEqual({ pendientes: 1, cuentas: [`${cuenta.code} ${cuenta.name}`] })
      expect((await polizasDe(conPropina.orderId)).map(e => e.idempotencyKey)).toEqual([ventaA.idempotencyKey])
      expect((await polizasDe(sinPropina.orderId)).map(e => e.idempotencyKey)).toEqual([
        ventaB.idempotencyKey,
        `anula:${ventaB.idempotencyKey}`,
      ])
      expect((await netoPorCuenta(sinPropina.orderId)).every(v => v === 0)).toBe(true)
    } finally {
      await prisma.ledgerAccount.update({ where: { id: soloDeA.ledgerAccountId }, data: { isActive: true } })
    }

    const r2 = await generar()
    expect(r2.espejosPendientesPorCuentaInactiva).toBeUndefined()
    expect((await polizasDe(conPropina.orderId)).map(e => e.idempotencyKey)).toEqual([
      ventaA.idempotencyKey,
      `anula:${ventaA.idempotencyKey}`,
    ])
    expect((await netoPorCuenta(conPropina.orderId)).every(v => v === 0)).toBe(true)
  })

  it('regresión: un pedido que NO se cancela conserva su venta en el libro', async () => {
    const { orderId } = await pedido()
    await generar()
    expect((await polizasDe(orderId)).map(e => e.source)).toEqual(['PAYMENT'])
    expect((await netoPorCuenta(orderId)).some(v => v !== 0)).toBe(true)
  })
})
