/**
 * Integration (REAL DB) — Tarea 13 del KDS de Uber: `reconcileDeliveryOrderFromProvider`, el
 * corazón del dinero (spec §3.1). El dinero sólo se mueve cuando una foto FRESCA del proveedor,
 * leída bajo el candado del pedido, ya no trae el renglón; y entonces se escribe un REEMBOLSO
 * PARCIAL compensatorio con los deltas EXACTOS del bloque `payment` y el reparto fiscal por tasa.
 */
import {
  DeliveryChannelLink,
  DeliveryProvider,
  OrderSource,
  Prisma,
  PrismaClient,
  type IvaTratamiento,
  type OriginSystem,
} from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'
import logger from '@/config/logger'
import { ingestDeliveryOrder } from '@/services/delivery-channels/core/deliveryOrderIngestion.service'
import { applyDeliveryRefund } from '@/services/delivery-channels/core/applyDeliveryRefund.service'
import { LECTURA_PROVEEDOR_MS, reconcileDeliveryOrderFromProvider } from '@/services/delivery-channels/core/deliveryReconciliation.service'
import { applyLineRemoval } from '@/services/delivery-channels/core/lineRemoval.service'
import { uberAdapter } from '@/services/delivery-channels/providers/uber-eats/uber.adapter'
import type { NormalizedDeliveryItem, NormalizedDeliveryOrder, NormalizedDeliveryPayment } from '@/services/delivery-channels/core/types'
import { CANDADO_TX_TIMEOUT_MS } from '@/services/delivery-channels/core/deliveryOrderLock'
import { grossByRateForOrder } from '@/services/fiscal/autoPosting.service'
import { ivaDeDevolucion } from '@/services/fiscal/deliveryFiscalDelta'
import { mezclaDesdeTasas, splitPaymentIvaByOrderRates, tasasDe } from '@/services/fiscal/ivaMath'
import { mezclaPorTratamiento } from '@/services/fiscal/mezclaDeOrden'
import { liberarSellosDe, sellarRenglones } from '@/services/fiscal/sellosIva'
import { updateProduct } from '@/services/dashboard/product.dashboard.service'
import { getIncomeStatement } from '@/services/dashboard/accounting.dashboard.service'
import { loadDepositCandidates } from '@/services/dashboard/bankReconciliation.service'
import { getSalesSummary } from '@/services/dashboard/sales-summary.dashboard.service'
import { computeSalesByChannel } from '@/services/dashboard/salesSummaryCanales'
import { sqlCargosDeAppVigentes } from '@/services/dashboard/salesSummaryPoblacion'
import { ventasPorSucursal } from '@/services/negocios/ventasPorSucursal'
import { getCategoryBreakdown, getOrderSourcesBreakdown, reconcileCategoryBreakdown } from '@/jobs/nightly-sales-summary.job'
import { issueRefund, type IssueRefundInput } from '@/services/dashboard/refund.dashboard.service'
import { lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import { cargosDeAppVigentes } from '@/services/shared/ticketTotals'
import { writeRefundInTx, type WriteRefundInput } from '@/services/shared/writeRefundInTx'
import { desenlace, hastaQue, nuevoRfc, retener } from '../fiscal/exclusionContable.fixtures'
import type { TxConReintento } from '@/utils/serializableRetry'

type Renglon = { linea: string; nombre: string; precio: string; tasa?: number; trat?: IvaTratamiento }

describe('reconcileDeliveryOrderFromProvider (Tarea 13)', () => {
  let venueId: string, orgId: string
  let link: DeliveryChannelLink
  let n = 0

  const renglon = (r: Renglon, sufijo: number): NormalizedDeliveryItem => ({
    externalId: `${r.linea}-${sufijo}`,
    lineId: r.linea,
    name: `${r.nombre} ${sufijo}`,
    quantity: 1,
    unitPrice: r.precio,
    total: r.precio,
  })

  const pago = (venta: string, descuento: string, propina = '0.00', cargos = '0.00'): NormalizedDeliveryPayment => {
    const cobrado = new Prisma.Decimal(venta).plus(cargos).minus(descuento).toFixed(2)
    return {
      currency: 'MXN',
      saleAmount: venta,
      merchantFees: cargos,
      discountAmount: descuento,
      tipAmount: propina,
      externallyPaidSale: cobrado,
      externallyPaidTip: propina,
      cashDueSale: '0.00',
      cashDueTip: '0.00',
    }
  }

  /**
   * Una venta de reparto como la deja la ingesta real. Devuelve también `foto(...)`, que arma la
   * foto del proveedor con los renglones que SIGUEN y el nuevo bloque de dinero.
   */
  async function sembrar(renglones: Renglon[], p: NormalizedDeliveryPayment) {
    const sufijo = ++n
    const externalId = `recon-${Date.now()}-${sufijo}`
    const normalized: NormalizedDeliveryOrder = {
      externalId,
      displayId: `RC${sufijo}`,
      source: OrderSource.UBER_EATS,
      items: renglones.map(r => renglon(r, sufijo)),
      payment: p,
      customer: { name: 'Cliente T13' },
      raw: { fuente: 'test' },
      placedAt: new Date(),
    }
    const { order } = await ingestDeliveryOrder(normalized, link)
    const filas = await prisma.orderItem.findMany({ where: { orderId: order.id } })
    const item: Record<string, (typeof filas)[number]> = {}
    for (const f of filas) item[f.externalLineId!] = f
    for (const r of renglones) {
      if (r.tasa !== undefined) await prisma.product.update({ where: { id: item[r.linea].productId! }, data: { taxRate: r.tasa } })
      if (r.trat !== undefined) await prisma.product.update({ where: { id: item[r.linea].productId! }, data: { ivaTratamiento: r.trat } })
    }
    const foto = (
      siguen: string[],
      nuevo: NormalizedDeliveryPayment,
      extra: Partial<NormalizedDeliveryOrder> = {},
    ): NormalizedDeliveryOrder => ({
      ...normalized,
      items: renglones.filter(r => siguen.includes(r.linea)).map(r => renglon(r, sufijo)),
      payment: nuevo,
      ...extra,
    })
    return { order, item, foto }
  }

  /** El proveedor contesta ESTA foto (el adaptador real, con su GET y su mapper reemplazados). */
  const proveedorDevuelve = (foto: NormalizedDeliveryOrder) => {
    jest.spyOn(uberAdapter, 'fetchOrder').mockResolvedValue(foto)
    jest.spyOn(uberAdapter, 'normalizeOrder').mockImplementation(raw => raw as NormalizedDeliveryOrder)
  }

  /** Lo que T14 deja tras un 2xx de Uber: el retiro pedido por el cajero, aún sin acreditar. */
  const accionConfirmada = (order: { id: string; externalId: string | null }, orderItemId: string, lineId: string) =>
    prisma.deliveryLineAction.create({
      data: {
        venueId,
        orderId: order.id,
        orderItemId,
        provider: DeliveryProvider.UBER_EATS,
        externalOrderId: order.externalId!.split(':')[1],
        storeId: link.externalLocationId,
        lineId,
        action: 'REMOVE_ITEM',
        status: 'CONFIRMED',
        origin: 'STAFF',
      },
    })

  const reembolsos = (orderId: string) => prisma.payment.findMany({ where: { orderId, type: 'REFUND' }, orderBy: { createdAt: 'asc' } })
  const accionDe = (orderId: string, lineId: string) => prisma.deliveryLineAction.findFirstOrThrow({ where: { orderId, lineId } })
  /** Un reembolso MANUAL del dashboard (el núcleo real, ligado al cobro original). */
  const manual = async (orderId: string, cents: number) => {
    const original = await prisma.payment.findFirstOrThrow({ where: { orderId, type: { not: 'REFUND' } } })
    await prisma.$transaction(tx =>
      writeRefundInTx(tx as unknown as TxConReintento, {
        originalPaymentId: original.id,
        venueId,
        salesRefundCents: cents,
        tipRefundCents: 0,
        refundedItems: [],
        reason: 'OTHER',
        tenderCommission: 'NONE',
        shift: 'INHERIT_ORIGINAL',
        provenance: 'MANUAL',
      }),
    )
  }

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org recon ${Date.now()}`, email: `recon${Date.now()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    const v = await prisma.venue.create({ data: { organizationId: orgId, name: `V recon ${Date.now()}`, slug: `v-recon-${Date.now()}` } })
    venueId = v.id
    // Ruling R12: hay renglones al 0 % para probar el reparto por tasa; el venue representa un negocio con IVA
    // por producto encendido.
    await encenderIvaPorProducto(venueId)
    link = await prisma.deliveryChannelLink.create({
      data: { venueId, provider: DeliveryProvider.UBER_EATS, externalLocationId: `store-recon-${Date.now()}`, webhookSecret: 'x' },
    })
  })

  afterEach(() => jest.restoreAllMocks())

  afterAll(async () => {
    // Si beforeAll no llegó a crear sus ids, no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId) return
    const ids = (await prisma.order.findMany({ where: { venueId }, select: { id: true } })).map(o => o.id)
    const pagos = (await prisma.payment.findMany({ where: { venueId }, select: { id: true } })).map(p => p.id)
    await prisma.deliveryLineAction.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venueTransaction.deleteMany({ where: { venueId } })
    await prisma.paymentEffect.deleteMany({ where: { paymentId: { in: pagos } } })
    await prisma.paymentAllocation.deleteMany({ where: { paymentId: { in: pagos } } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.orderItemModifier.deleteMany({ where: { orderItem: { orderId: { in: ids } } } })
    await prisma.kdsOrder.deleteMany({ where: { venueId } })
    await prisma.orderItem.deleteMany({ where: { orderId: { in: ids } } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.deliveryChannelLink.deleteMany({ where: { venueId } })
    await prisma.venueTenderTypeRevision.deleteMany({ where: { venueId } })
    await prisma.venueTenderType.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  it('retiro de 50 con descuento que baja de 20 a 15 ⇒ REFUND de 45, no de 50, y la orden refleja al proveedor', async () => {
    const { order, item, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '20.00'),
    )
    proveedorDevuelve(foto(['a'], pago('150.00', '15.00'), { providerAccepted: true }))

    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })

    expect(r.outcome).toBe('REFUNDED')
    const [refund] = await reembolsos(order.id)
    expect(refund.amount.toString()).toBe('-45')
    expect(refund.tipAmount.toString()).toBe('0')
    expect(refund.idempotencyKey).toBe(`dlr:${order.id}:1`)
    expect(refund.shiftId).toBeNull()
    expect(refund.processorData).toMatchObject({
      refundReason: 'DELIVERY_ITEM_REMOVED',
      provenance: 'PROVIDER_ADJUSTMENT',
      providerAdjustment: true,
      generation: 1,
      refundedItems: [{ orderItemId: item.b.id, quantity: 1, amountCents: 5000 }],
    })
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(o.total.toString()).toBe('135')
    expect(o.subtotal.toString()).toBe('150')
    expect(o.discountAmount.toString()).toBe('15')
    expect(o.paidAmount.toString()).toBe('135')
    expect(o.remainingBalance.toString()).toBe('0')
    expect(o.providerAcceptedEvidence).toBe('PROVIDER_STATE')
    expect(o.deliveryReconcileBlocked).toBeNull()
    const accion = await accionDe(order.id, 'b')
    expect(accion).toMatchObject({ status: 'CONFIRMED', settlement: 'REFUNDED', refundPaymentId: refund.id, origin: 'PROVIDER' })
    expect((await prisma.orderItem.findUniqueOrThrow({ where: { id: item.b.id } })).removedAt).not.toBeNull()
    expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'DELIVERY_ORDER_REPRICED' } })).toBe(1)
  })

  it('hz:9509ef76:D1 (Codex r1 #2) · el reprecio NO mueve los cargos del cobro: la factura de ingreso timbra los del cobro original', async () => {
    const { order, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '0.00', '0.00', '5.00'),
    )
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).deliveryFeeAmount.toString()).toBe('5')
    proveedorDevuelve(foto(['a'], pago('150.00', '0.00', '0.00', '3.00'), { providerAccepted: true }))

    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })

    expect(r.outcome).toBe('REFUNDED')
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    // Los productos originales siguen en la cuenta (el retiro sólo los marca) y la factura de ingreso los timbra con ESTOS cargos:
    // $150 + $50 + $5 = los $205 que se cobraron. Lo devuelto ($52) lleva su nota de crédito.
    expect(o.deliveryFeeAmount.toString()).toBe('5')
    expect(o.total.toString()).toBe('153')
    expect(o.paidAmount.toString()).toBe('153')
  })

  it('la linea SIGUE presente ⇒ CONFIRMED/PENDING, cero dinero, sigue en el barrido', async () => {
    const { order, item, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '0.00'),
    )
    await accionConfirmada(order, item.b.id, 'b')
    proveedorDevuelve(foto(['a', 'b'], pago('200.00', '0.00')))

    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })

    expect(r.outcome).toBe('NO_ACTIONS')
    expect(await prisma.payment.count({ where: { orderId: order.id, type: 'REFUND' } })).toBe(0)
    expect((await accionDe(order.id, 'b')).settlement).toBe('PENDING')
    expect((await prisma.orderItem.findUniqueOrThrow({ where: { id: item.b.id } })).removedAt).toBeNull()
  })

  it('una accion ya REFUNDED no entra a la generacion 2, y original − Σ compensaciones = composicion superviviente', async () => {
    const { order, item, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Taco', precio: '50.00' },
        { linea: 'b', nombre: 'Agua', precio: '50.00', tasa: 0 },
        { linea: 'c', nombre: 'Torta', precio: '100.00' },
      ],
      pago('200.00', '0.00'),
    )
    proveedorDevuelve(foto(['b', 'c'], pago('150.00', '0.00')))
    expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')

    // A liquidada; ahora se retira B y la foto muestra A y B ausentes.
    proveedorDevuelve(foto(['c'], pago('100.00', '0.00')))
    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })

    expect(r.outcome).toBe('REFUNDED')
    const refunds = await reembolsos(order.id)
    expect(refunds).toHaveLength(2)
    expect((refunds[1].processorData as any).refundedItems.map((i: any) => i.orderItemId)).toEqual([item.b.id])
    expect((refunds[1].processorData as any).generation).toBe(2)
    expect(refunds[1].idempotencyKey).toBe(`dlr:${order.id}:2`)
    // La liquidación de A es terminal: su reembolso no se reescribe.
    expect(await accionDe(order.id, 'a')).toMatchObject({ settlement: 'REFUNDED', refundPaymentId: refunds[0].id })
    expect(await accionDe(order.id, 'b')).toMatchObject({ settlement: 'REFUNDED', refundPaymentId: refunds[1].id })
    // IVA de la venta al 16 %: $200 sobre {16 %: 150, 0 %: 50} = 20.69; superviviente (Torta $100) = 13.79.
    const fiscales = refunds.map(f => (f.processorData as any).fiscalByRateCents)
    expect(fiscales).toEqual([
      { v: 2, porTratamiento: { IVA_16: { baseCents: 4310, ivaCents: 690 } } },
      { v: 2, porTratamiento: { IVA_0: { baseCents: 5000, ivaCents: 0 } } },
    ])

    // original − Σ compensaciones = composición superviviente, leído del sistema: los renglones
    // guardados (con su tasa y su marca de retiro) y el IVA que la póliza toma de cada REFUND.
    const renglones = await prisma.orderItem.findMany({
      where: { orderId: order.id },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        quantity: true,
        unitPrice: true,
        total: true,
        discountAmount: true,
        removedAt: true,
        isCortesia: true,
        orderPromotionId: true,
        ivaTratamiento: true,
        product: { select: { taxRate: true, ivaTratamiento: true } },
      },
    })
    const mezcla = grossByRateForOrder(renglones)
    const ivaOriginal = splitPaymentIvaByOrderRates(20000, mezcla).taxCents
    const ivaSuperviviente = splitPaymentIvaByOrderRates(10000, grossByRateForOrder(renglones.filter(r => !r.removedAt))).taxCents
    const ivaDevuelto = refunds.reduce(
      (s, f) =>
        s + ivaDeDevolucion(f.id, new Prisma.Decimal(f.amount).times(-100).toNumber(), f.processorData, mezclaDesdeTasas(mezcla)).taxCents,
      0,
    )
    expect(ivaOriginal - ivaDevuelto).toBe(ivaSuperviviente)
    expect(ivaSuperviviente).toBe(1379)
  })

  it('P1-1: un reembolso manual intercalado entre dos retiros no deja IVA residual (sólo sobrevive el 0 %)', async () => {
    // Codex, auditoría final: A $100@16 %, B y C $100@0 %. Se retira B; devolución manual de $50
    // (IVA por la mezcla de la orden, como la póliza); se retira A. Sobrevive sólo C al 0 %:
    // el IVA que queda en libros tiene que ser CERO.
    const { order, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Taco', precio: '100.00' },
        { linea: 'b', nombre: 'Agua', precio: '100.00', tasa: 0 },
        { linea: 'c', nombre: 'Jugo', precio: '100.00', tasa: 0 },
      ],
      pago('300.00', '0.00'),
    )
    proveedorDevuelve(foto(['a', 'c'], pago('200.00', '0.00')))
    expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')

    const original = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id, type: { not: 'REFUND' } } })
    await prisma.$transaction(tx =>
      writeRefundInTx(tx as unknown as TxConReintento, {
        originalPaymentId: original.id,
        venueId,
        salesRefundCents: 5000,
        tipRefundCents: 0,
        refundedItems: [],
        reason: 'OTHER',
        tenderCommission: 'NONE',
        shift: 'INHERIT_ORIGINAL',
        provenance: 'MANUAL',
      }),
    )

    proveedorDevuelve(foto(['c'], pago('100.00', '0.00')))
    expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')

    const refunds = await reembolsos(order.id)
    // N-6: el manual es INDEPENDIENTE, no entra al Δ: se compensa A completo y una persona revisa.
    expect(refunds.map(f => f.amount.toString())).toEqual(['-100', '-50', '-100'])
    expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'DELIVERY_REFUND_POSSIBLE_DUPLICATE' } })).toBe(1)
    // IVA en libros = el de la venta − el de cada devolución, cada uno como lo postea la póliza.
    const renglones = await prisma.orderItem.findMany({
      where: { orderId: order.id },
      orderBy: { id: 'asc' },
      select: {
        id: true,
        quantity: true,
        unitPrice: true,
        total: true,
        discountAmount: true,
        removedAt: true,
        isCortesia: true,
        orderPromotionId: true,
        ivaTratamiento: true,
        product: { select: { taxRate: true, ivaTratamiento: true } },
      },
    })
    const mezcla = grossByRateForOrder(renglones)
    const ivaVenta = splitPaymentIvaByOrderRates(30000, mezcla).taxCents
    const ivaDevuelto = refunds.reduce(
      (s, f) =>
        s + ivaDeDevolucion(f.id, new Prisma.Decimal(f.amount).times(-100).toNumber(), f.processorData, mezclaDesdeTasas(mezcla)).taxCents,
      0,
    )
    expect(ivaVenta - ivaDevuelto).toBe(0)
    const ivaManual = ivaDeDevolucion(refunds[1].id, 5000, refunds[1].processorData, mezclaDesdeTasas(mezcla)).taxCents
    expect((refunds[2].processorData as any).fiscalByRateCents.v).toBe(2)
    expect(tasasDe((refunds[2].processorData as any).fiscalByRateCents.porTratamiento)).toEqual({ '0.16': ivaVenta - ivaManual })
  })

  describe('deriva de redondeo (re-revisión, Minor): 1 centavo por tasa se absorbe; 2 siguen bloqueando', () => {
    it('N-6: manual del renglón retirado y DESPUÉS la compensación del proveedor ⇒ se escribe y queda la bandera', async () => {
      const { order, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Taco', precio: '75.00' },
          { linea: 'b', nombre: 'Torta', precio: '75.00' },
        ],
        pago('150.00', '0.00'),
      )
      await manual(order.id, 7500)
      proveedorDevuelve(foto(['a'], pago('75.00', '0.00')))
      const gritos = jest.spyOn(logger, 'error')

      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')

      const refunds = await reembolsos(order.id)
      expect(refunds.map(f => f.amount.toString())).toEqual(['-75', '-75'])
      expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'DELIVERY_REFUND_POSSIBLE_DUPLICATE' } })).toBe(
        1,
      )
      // En libros quedan $0 de venta ⇒ $0 de IVA: la compensación descuenta el IVA de lo que el manual
      // no sacó ya, no el de la foto entera.
      const renglones = await prisma.orderItem.findMany({
        where: { orderId: order.id },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          quantity: true,
          unitPrice: true,
          total: true,
          discountAmount: true,
          isCortesia: true,
          orderPromotionId: true,
          ivaTratamiento: true,
          product: { select: { taxRate: true, ivaTratamiento: true } },
        },
      })
      const mezcla = grossByRateForOrder(renglones)
      const ivaDevuelto = refunds.reduce(
        (t, f) =>
          t +
          ivaDeDevolucion(f.id, new Prisma.Decimal(f.amount).times(-100).toNumber(), f.processorData, mezclaDesdeTasas(mezcla)).taxCents,
        0,
      )
      expect(splitPaymentIvaByOrderRates(15000, mezcla).taxCents - ivaDevuelto).toBe(0)
      expect(gritos.mock.calls.some(([m]) => String(m).startsWith('🚨') && String(m).includes('posible doble registro'))).toBe(true)
      expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).deliveryReconcileBlocked).toBeNull()
    })

    it('Δ = 0 con 1 centavo de deriva por el redondeo del manual ⇒ NO_DELTA, sin bloquear', async () => {
      // $75 + $75 con descuento de $75 (se cobran $75); manual de $0.04; Uber retira b y quita el descuento.
      const { order, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Taco', precio: '75.00' },
          { linea: 'b', nombre: 'Torta', precio: '75.00' },
        ],
        pago('150.00', '75.00'),
      )
      await manual(order.id, 4)
      proveedorDevuelve(foto(['a'], pago('75.00', '0.00')))

      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('NO_DELTA')
      expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).deliveryReconcileBlocked).toBeNull()
    })

    it('Δ de 1 centavo con IVA de −1 por redondeo ⇒ se compensa (REFUNDED), no FISCAL_PENDING', async () => {
      // $99.99 + $0.01; manual de $0.04; Uber retira el renglón de $0.01.
      const { order, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Taco', precio: '99.99' },
          { linea: 'b', nombre: 'Chicle', precio: '0.01' },
        ],
        pago('100.00', '0.00'),
      )
      await manual(order.id, 4)
      proveedorDevuelve(foto(['a'], pago('99.99', '0.00')))

      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
      const ultimo = (await reembolsos(order.id)).pop()!
      expect(ultimo.amount.toString()).toBe('-0.01')
      expect((ultimo.processorData as any).fiscalByRateCents).toEqual({ v: 2, porTratamiento: { IVA_16: { baseCents: 1, ivaCents: 0 } } })
    })

    it('una reclasificación de 2 centavos NO es deriva: sigue FISCAL_PENDING', async () => {
      const { order, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Chicle', precio: '0.14' },
          { linea: 'b', nombre: 'Agua', precio: '100.00', tasa: 0 },
        ],
        pago('100.14', '0.14'),
      )
      proveedorDevuelve(foto(['b'], pago('100.00', '0.00')))

      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('FISCAL_PENDING')
    })
  })

  describe('N-7: la compensación del proveedor excede lo que queda reembolsable del cobro', () => {
    const renglones: Renglon[] = [
      { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
      { linea: 'b', nombre: 'Horchata', precio: '50.00' },
    ]
    const cuentaBandera = (orderId: string) =>
      prisma.activityLog.count({ where: { venueId, entityId: orderId, action: 'DELIVERY_REFUND_POSSIBLE_DUPLICATE' } })

    it('Codex r5: $200, manual de $180 y Uber retira $50 ⇒ bloqueo VISIBLE, sin excepción; las pasadas siguientes callan', async () => {
      const { order, item, foto } = await sembrar(renglones, pago('200.00', '0.00'))
      await manual(order.id, 18000)
      proveedorDevuelve(foto(['a'], pago('150.00', '0.00')))
      const gritos = jest.spyOn(logger, 'error')

      const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })

      expect(r.outcome).toBe('BLOCKED_EXCEEDS_REFUNDABLE')
      const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
      expect(o.deliveryReconcileBlocked).toBe('EXCEEDS_REFUNDABLE')
      expect((await reembolsos(order.id)).map(f => f.amount.toString())).toEqual(['-180']) // ningún dinero nuevo
      expect(await cuentaBandera(order.id)).toBe(1)
      expect(gritos.mock.calls.filter(([m]) => String(m).startsWith('🚨') && String(m).includes('excede lo reembolsable'))).toHaveLength(1)
      // La cocina es independiente del dinero: el renglón SÍ queda retirado.
      expect((await prisma.orderItem.findUniqueOrThrow({ where: { id: item.b.id } })).removedAt).not.toBeNull()

      // Pasadas siguientes: bloqueada, sin lanzar, sin bandera nueva.
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })).outcome).toBe('BLOCKED_EXCEEDS_REFUNDABLE')
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'WEBHOOK' })).outcome).toBe('BLOCKED_EXCEEDS_REFUNDABLE')
      expect(await cuentaBandera(order.id)).toBe(1)
      expect((await reembolsos(order.id)).map(f => f.amount.toString())).toEqual(['-180'])
    })

    it('control: chargeback de $180 del reporte (no ligado al cobro) y retiro de $50 ⇒ se compensa y queda la bandera, como hoy', async () => {
      const { order, foto } = await sembrar(renglones, pago('200.00', '0.00'))
      expect(
        (
          await applyDeliveryRefund({
            externalOrderId: order.externalId!.split(':')[1],
            provider: 'UBER_EATS',
            montoDevuelto: '180.00',
            motivo: 'reporte',
          })
        ).outcome,
      ).toBe('APPLIED')
      proveedorDevuelve(foto(['a'], pago('150.00', '0.00')))

      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')

      expect((await reembolsos(order.id)).map(f => f.amount.toString())).toEqual(['-180', '-50'])
      expect(await cuentaBandera(order.id)).toBe(1)
      expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).deliveryReconcileBlocked).toBeNull()
    })
  })

  describe('M-2/N-1: el reporte de pagos de Uber frente al ajuste del retiro', () => {
    const renglones: Renglon[] = [
      { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
      { linea: 'b', nombre: 'Horchata', precio: '50.00' },
    ]
    const reporte = (order: { externalId: string | null }, monto: string) =>
      applyDeliveryRefund({
        externalOrderId: order.externalId!.split(':')[1],
        provider: 'UBER_EATS',
        montoDevuelto: monto,
        motivo: 'reporte',
      })

    const bandera = (orderId: string) =>
      prisma.activityLog.count({ where: { venueId, entityId: orderId, action: 'DELIVERY_REFUND_POSSIBLE_DUPLICATE' } })

    it('N-1: un chargeback INDEPENDIENTE se escribe completo aunque haya un retiro compensado; una persona lo revisa', async () => {
      // Codex, 2ª pasada: $200; retiro de $50 ya compensado; Uber reembolsa $80 por OTRO artículo.
      // Restar el ajuste dejaba $120 en libros; deben quedar $70, con la duda a la vista.
      const { order, foto } = await sembrar(renglones, pago('200.00', '0.00'))
      proveedorDevuelve(foto(['a'], pago('150.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
      const gritos = jest.spyOn(logger, 'error')

      expect((await reporte(order, '80.00')).outcome).toBe('APPLIED')

      expect((await reembolsos(order.id)).map(f => f.amount.toString())).toEqual(['-50', '-80'])
      const pagos = await prisma.payment.findMany({ where: { orderId: order.id }, select: { amount: true } })
      expect(pagos.reduce((t, p) => t.plus(p.amount), new Prisma.Decimal(0)).toString()).toBe('70')
      expect(await bandera(order.id)).toBe(1)
      expect(gritos.mock.calls.some(([m]) => String(m).startsWith('🚨') && String(m).includes('posible doble registro'))).toBe(true)
      // El mismo reporte otra vez no escribe ni vuelve a levantar la bandera.
      expect((await reporte(order, '80.00')).outcome).toBe('ALREADY_APPLIED')
      expect(await bandera(order.id)).toBe(1)
    })

    it('N-6: primero el chargeback, luego el retiro: la compensación se escribe y queda la bandera', async () => {
      const { order, foto } = await sembrar(renglones, pago('200.00', '0.00'))
      expect((await reporte(order, '50.00')).outcome).toBe('APPLIED')
      expect(await bandera(order.id)).toBe(0) // sin ajuste previo, el reporte no duda

      proveedorDevuelve(foto(['a'], pago('150.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')

      expect((await reembolsos(order.id)).map(f => f.amount.toString())).toEqual(['-50', '-50'])
      expect(await bandera(order.id)).toBe(1) // la reconciliación sí duda: hay un reembolso independiente
    })

    it('N-6 (Codex r4): tras un chargeback independiente completo, la relectura NO inventa un aumento', async () => {
      const { order, foto } = await sembrar(renglones, pago('200.00', '0.00'))
      proveedorDevuelve(foto(['a'], pago('150.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
      expect((await reporte(order, '80.00')).outcome).toBe('APPLIED')

      proveedorDevuelve({ ...foto(['a'], pago('150.00', '0.00')), providerClosed: true })
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'WEBHOOK' })).outcome).toBe('PROVIDER_CLOSED')

      const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
      expect(o.deliveryReconcileBlocked).toBeNull()
      const pagos = await prisma.payment.findMany({ where: { orderId: order.id }, select: { amount: true } })
      expect(pagos.reduce((t, p) => t.plus(p.amount), new Prisma.Decimal(0)).toString()).toBe('70')
      expect((await reembolsos(order.id)).map(f => f.amount.toString())).toEqual(['-50', '-80'])
    })
  })

  it('sube la propina ⇒ nada escrito, deliveryReconcileBlocked = INCREASE_UNSUPPORTED, y bloqueado no mueve dinero', async () => {
    const { order, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '0.00', '20.00'),
    )
    proveedorDevuelve(foto(['a'], pago('150.00', '0.00', '30.00')))

    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })

    expect(r.outcome).toBe('BLOCKED_INCREASE')
    expect(await prisma.payment.count({ where: { orderId: order.id, type: 'REFUND' } })).toBe(0)
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(o.deliveryReconcileBlocked).toBe('INCREASE_UNSUPPORTED')
    // I-1: el bloqueo deja rastro con su hora — de ahí cuenta la alerta de 24 h.
    expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'DELIVERY_ORDER_RECONCILE_BLOCKED' } })).toBe(1)
    expect(o.total.toString()).toBe('200')
    // La ausencia SÍ quedó acreditada: sigue en el barrido hasta que una persona decida.
    expect((await accionDe(order.id, 'b')).settlement).toBe('ACCREDITED')

    // Aunque la foto siguiente se vea sana, el pedido bloqueado espera a una persona.
    proveedorDevuelve(foto(['a'], pago('150.00', '0.00', '20.00')))
    expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })).outcome).toBe('BLOCKED_INCREASE')
    expect(await prisma.payment.count({ where: { orderId: order.id, type: 'REFUND' } })).toBe(0)
  })

  it('deltas 0 con composicion fiscal distinta ⇒ FISCAL_PENDING, nunca NO_DELTA', async () => {
    // $100@16% + $100@0% con descuento $100 → sobrevive el de 0% sin descuento: cobrado $100 en ambos, IVA 6.90 → 0
    const { order, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Taco', precio: '100.00' },
        { linea: 'b', nombre: 'Agua', precio: '100.00', tasa: 0 },
      ],
      pago('200.00', '100.00'),
    )
    proveedorDevuelve(foto(['b'], pago('100.00', '0.00')))

    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })

    expect(r.outcome).toBe('FISCAL_PENDING')
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(o.deliveryReconcileBlocked).toBe('FISCAL_RECLASS_UNSUPPORTED')
    expect(await prisma.payment.count({ where: { orderId: order.id, type: 'REFUND' } })).toBe(0)
    expect((await accionDe(order.id, 'a')).settlement).toBe('FISCAL_PENDING')
    expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'DELIVERY_ORDER_RECONCILE_BLOCKED' } })).toBe(1)
  })

  it('deltas 0 y fiscal 0 ⇒ NO_DELTA, y la orden refleja al proveedor', async () => {
    const { order, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Taco', precio: '50.00' },
        { linea: 'b', nombre: 'Torta', precio: '50.00' },
      ],
      pago('100.00', '50.00'),
    )
    proveedorDevuelve(foto(['b'], pago('50.00', '0.00')))

    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })

    expect(r.outcome).toBe('NO_DELTA')
    expect(await prisma.payment.count({ where: { orderId: order.id, type: 'REFUND' } })).toBe(0)
    expect((await accionDe(order.id, 'a')).settlement).toBe('NO_DELTA')
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(o.deliveryReconcileBlocked).toBeNull()
    expect(o.subtotal.toString()).toBe('50')
    expect(o.discountAmount.toString()).toBe('0')
    expect(o.total.toString()).toBe('50')
  })

  it('Q1bis: IVA devuelto negativo por tasa (la promo desaparece al retirar el exento) ⇒ FISCAL_PENDING, sin REFUND', async () => {
    // Cobrado [100@16% con descuento 50, 100@0%] = $150; sobrevive [100@16%] a $100 ⇒ Δventa 50,
    // pero el IVA al 16 % SUBE de 6.90 a 13.79: el reparto sería −6.89, que no existe como REFUND.
    const { order, item, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Taco', precio: '100.00' },
        { linea: 'b', nombre: 'Agua', precio: '100.00', tasa: 0 },
      ],
      pago('200.00', '50.00'),
    )
    await prisma.orderItem.update({ where: { id: item.a.id }, data: { discountAmount: 50 } })
    proveedorDevuelve(foto(['a'], pago('100.00', '0.00')))

    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })

    expect(r.outcome).toBe('FISCAL_PENDING')
    expect(await prisma.payment.count({ where: { orderId: order.id, type: 'REFUND' } })).toBe(0)
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(o.deliveryReconcileBlocked).toBe('FISCAL_RECLASS_UNSUPPORTED')
    expect(o.total.toString()).toBe('150')
    expect((await accionDe(order.id, 'b')).settlement).toBe('FISCAL_PENDING')

    // Otra pasada no lo "resuelve" sola devolviendo el dinero con un reparto inventado.
    expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })).outcome).toBe('FISCAL_PENDING')
    expect(await prisma.payment.count({ where: { orderId: order.id, type: 'REFUND' } })).toBe(0)
  })

  it('baja sólo la propina con un retiro aún PENDING ⇒ REFUND de propina con refundedItems vacío; el retiro espera', async () => {
    const { order, item, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '0.00', '20.00'),
    )
    await accionConfirmada(order, item.b.id, 'b')
    proveedorDevuelve(foto(['a', 'b'], pago('200.00', '0.00', '10.00')))

    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'WEBHOOK' })

    expect(r.outcome).toBe('REFUNDED')
    const [refund] = await reembolsos(order.id)
    expect(refund.amount.toString()).toBe('0')
    expect(refund.tipAmount.toString()).toBe('-10')
    expect((refund.processorData as any).refundedItems).toEqual([])
    expect((await accionDe(order.id, 'b')).settlement).toBe('PENDING')
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).tipAmount.toString()).toBe('10')
  })

  // hz:42319dbd:D1: el neto del cobro se guardaba sin la propina, pero toda devolución la resta de su neto.
  describe('el neto del cobro lleva la propina que deposita la plataforma', () => {
    const TZ = 'America/Mexico_City'
    /** Lo que Conciliación espera ver en el banco por este negocio, en centavos. */
    const depositoEsperado = async () => {
      const hoy = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date())
      const dias = await loadDepositCandidates(venueId, hoy, hoy, TZ)
      return dias.reduce((s, d) => s + d.netCents, 0)
    }
    const netoDe = async (orderId: string) =>
      (await prisma.payment.aggregate({ where: { orderId }, _sum: { netAmount: true } }))._sum.netAmount!.toFixed(2)
    const taco: Renglon[] = [{ linea: 'a', nombre: 'Taco', precio: '175.00' }]

    it('venta de 175 y propina de 20: neto 195, el depósito esperado sube 195 y devolver todo lo deja en 0', async () => {
      const antes = await depositoEsperado()
      const { order } = await sembrar(taco, pago('175.00', '0.00', '20.00'))
      expect(await netoDe(order.id)).toBe('195.00')
      expect((await depositoEsperado()) - antes).toBe(19_500)

      const cobro = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id } })
      await issueRefund({ venueId, paymentId: cobro.id, reason: 'OTHER', amount: 19_500 })
      expect((await reembolsos(order.id)).map(r => [r.amount.toFixed(2), r.tipAmount.toFixed(2)])).toEqual([['-175.00', '-20.00']])
      expect(await netoDe(order.id)).toBe('0.00')
      expect((await depositoEsperado()) - antes).toBe(0)
    })

    it('la plataforma baja la propina de 20 a 10: el neto que queda es 185', async () => {
      const { order, foto } = await sembrar(taco, pago('175.00', '0.00', '20.00'))
      proveedorDevuelve(foto(['a'], pago('175.00', '0.00', '10.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'WEBHOOK' })).outcome).toBe('REFUNDED')
      expect(await netoDe(order.id)).toBe('185.00')
    })

    it('sin propina no cambia: neto igual a la venta, y devolver todo lo deja en 0', async () => {
      const { order } = await sembrar(taco, pago('175.00', '15.00'))
      expect(await netoDe(order.id)).toBe('160.00')
      const cobro = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id } })
      await issueRefund({ venueId, paymentId: cobro.id, reason: 'OTHER', amount: 16_000 })
      expect(await netoDe(order.id)).toBe('0.00')
    })
  })

  // hz:2949dded:D1: el ajuste ya bajó la cuenta (`reprecio`), así que su reembolso no se vuelve a restar de las ventas.
  describe('el producto que la app retiró se resta UNA vez de las ventas', () => {
    const TZ = 'America/Mexico_City'
    const DIA_MS = 24 * 60 * 60 * 1000
    const c = (n: number | null | undefined) => Math.round(Number(n ?? 0) * 100)
    const dosProductos: Renglon[] = [
      { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
      { linea: 'b', nombre: 'Horchata', precio: '50.00' },
    ]

    /** Lo que dicen las cinco lecturas de las ventas del negocio, en centavos: [reembolsos, ventas netas]. */
    const leer = async (desde = new Date(Date.now() - DIA_MS / 2), hasta = new Date(Date.now() + DIA_MS / 2)) => {
      const rango = { startDate: desde.toISOString(), endDate: hasta.toISOString(), timezone: TZ }
      const [r, canales, sucursal, correo, movimientos] = await Promise.all([
        getSalesSummary(venueId, { ...rango, reportType: 'days' }),
        computeSalesByChannel(venueId, desde, hasta, TZ),
        ventasPorSucursal([venueId], TZ, desde, hasta, 'day'),
        getOrderSourcesBreakdown(venueId, desde, hasta, TZ),
        getSalesSummary(venueId, { ...rango, paymentMethod: 'OTHER', reportType: 'days' }),
      ])
      const suma = <T>(filas: T[], de: (f: T) => number | null | undefined) => filas.reduce((s, f) => s + c(de(f)), 0)
      return {
        brutas: c(r.summary.grossSales),
        cargos: [c(r.summary.serviceCosts), suma(r.byPeriod ?? [], p => p.metrics.serviceCosts)],
        propinas: c(r.summary.tips),
        cobrado: c(r.summary.totalCollected),
        cuantos: r.summary.refundCount ?? 0,
        cuantosPorCanal: canales.byChannel.reduce((s, f) => s + f.refundCount, 0),
        cabecera: [c(r.summary.refunds), c(r.summary.netSales)],
        porPeriodo: [suma(r.byPeriod ?? [], p => p.metrics.refunds), suma(r.byPeriod ?? [], p => p.metrics.netSales)],
        porCanal: [suma(canales.byChannel, f => f.refunds), suma(canales.byChannel, f => f.netSales)],
        porTipo: [suma(canales.byOrderType, f => f.refunds), suma(canales.byOrderType, f => f.netSales)],
        porSucursal: [suma(sucursal, f => f.refunds), suma(sucursal, f => f.netSales)],
        correo: suma(correo, f => f.netSales),
        movimientos: [c(movimientos.summary.refunds), movimientos.summary.refundCount ?? 0, c(movimientos.summary.totalCollected)],
        movimientosPorPeriodo: [
          suma(movimientos.byPeriod ?? [], p => p.metrics.refunds),
          suma(movimientos.byPeriod ?? [], p => p.metrics.totalCollected),
        ],
      }
    }
    const hoyEntero = () => ({
      startDate: new Date(Date.now() - DIA_MS / 2).toISOString(),
      endDate: new Date(Date.now() + DIA_MS / 2).toISOString(),
      timezone: TZ,
    })
    type Lectura = Awaited<ReturnType<typeof leer>>
    const resta = (a: unknown, b: unknown): unknown =>
      Array.isArray(a) ? a.map((x, i) => x - (b as number[])[i]) : (a as number) - (b as number)
    /** El negocio es de todo el archivo: se mide lo que cambió. */
    const cambio = (despues: Lectura, antes: Lectura) =>
      Object.fromEntries(Object.keys(antes).map(k => [k, resta(despues[k as keyof Lectura], antes[k as keyof Lectura])]))

    it('de $200 − $20 a $150 − $15 con propina de 20 a 10: netas $135, sin reembolso, en las cinco lecturas', async () => {
      const antes = await leer()
      const { order, foto } = await sembrar(dosProductos, pago('200.00', '20.00', '20.00'))
      proveedorDevuelve(foto(['a'], pago('150.00', '15.00', '10.00'), { providerAccepted: true }))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')

      expect(cambio(await leer(), antes)).toEqual({
        brutas: 15_000,
        cargos: [0, 0],
        propinas: 1_000,
        cobrado: 14_500,
        cuantos: 0,
        cuantosPorCanal: 0,
        cabecera: [0, 13_500],
        porPeriodo: [0, 13_500],
        porCanal: [0, 13_500],
        porTipo: [0, 13_500],
        porSucursal: [0, 13_500],
        correo: 13_500,
        // Con filtro de método son los movimientos: $180 + $20 cobrados y $45 + $10 devueltos.
        movimientos: [5_500, 1, 14_500],
        movimientosPorPeriodo: [5_500, 14_500],
      })
    })

    it('el ajuste llega otro día: corrige la venta del día en que se hizo y no toca las de hoy', async () => {
      const { order, foto } = await sembrar(dosProductos, pago('200.00', '0.00'))
      const haceTresDias = new Date(Date.now() - 3 * DIA_MS)
      await prisma.order.update({ where: { id: order.id }, data: { createdAt: haceTresDias } })
      await prisma.payment.updateMany({ where: { orderId: order.id }, data: { createdAt: haceTresDias } })
      const aquelDia = [new Date(haceTresDias.getTime() - DIA_MS / 2), new Date(haceTresDias.getTime() + DIA_MS / 2)] as const
      const [antesHoy, antesAquel] = [await leer(), await leer(...aquelDia)]
      expect(antesAquel.cabecera).toEqual([0, 20_000])
      const porDia = async () => {
        const filas = await ventasPorSucursal([venueId], TZ, aquelDia[0], new Date(Date.now() + DIA_MS / 2), 'day')
        return new Map(filas.map(f => [f.cubeta, [c(f.refunds), c(f.netSales)]]))
      }
      const diasAntes = await porDia()
      const diaDeLaVenta = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(haceTresDias.getTime() - 4 * 60 * 60 * 1000)
      expect(diasAntes.get(diaDeLaVenta)).toEqual([0, 20_000])

      proveedorDevuelve(foto(['a'], pago('150.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })).outcome).toBe('REFUNDED')

      const hoy = cambio(await leer(), antesHoy)
      expect(hoy).toMatchObject({
        brutas: 0,
        cuantos: 0,
        cabecera: [0, 0],
        porPeriodo: [0, 0],
        porCanal: [0, 0],
        porSucursal: [0, 0],
        correo: 0,
      })
      expect(cambio(await leer(...aquelDia), antesAquel)).toMatchObject({
        cabecera: [0, -5_000],
        porPeriodo: [0, -5_000],
        porCanal: [0, -5_000],
        porTipo: [0, -5_000],
        porSucursal: [0, -5_000],
        correo: -5_000,
      })
      // Día por día: sólo cambia el de la venta, y el del ajuste no estrena una fila en negativo.
      expect(await porDia()).toEqual(new Map(diasAntes).set(diaDeLaVenta, [0, 15_000]))
    })

    it('🔴 hz:89d0c1e8:D2 · con $5 de bolsa, el cobro de $205 no trae dinero de más: devolver $20 es un reembolso de $20', async () => {
      const antes = await leer()
      const { order } = await sembrar(dosProductos, pago('200.00', '0.00', '0.00', '5.00'))
      await manual(order.id, 2_000)

      const r = cambio(await leer(), antes) as Record<string, number[]>
      expect([r.cabecera, r.porPeriodo, r.porCanal, r.porTipo, r.porSucursal].map(([reembolsos]) => reembolsos)).toEqual(
        Array(5).fill(2_000),
      )
      expect([r.cuantos, r.cuantosPorCanal]).toEqual([1, 1])
    })

    it('las devoluciones que NO bajan la cuenta se siguen restando: la del panel y el contracargo de la app (sin `processorData`)', async () => {
      const antes = await leer()
      const { order } = await sembrar(dosProductos, pago('200.00', '0.00'))
      await manual(order.id, 3_000)
      const contracargo = await applyDeliveryRefund({
        externalOrderId: order.externalId!.split(':')[1],
        provider: 'UBER_EATS',
        montoDevuelto: '20.00',
        motivo: 'reporte',
      })
      expect(contracargo.outcome).toBe('APPLIED')
      expect((await reembolsos(order.id)).filter(r => r.processorData === null)).toHaveLength(1)

      expect(cambio(await leer(), antes)).toMatchObject({
        brutas: 20_000,
        cuantos: 2,
        cuantosPorCanal: 2,
        cabecera: [5_000, 15_000],
        porPeriodo: [5_000, 15_000],
        porCanal: [5_000, 15_000],
        porTipo: [5_000, 15_000],
        porSucursal: [5_000, 15_000],
        correo: 15_000,
      })
    })

    // hz:0a8a6dbd:D1: la bolsa y el envío que cobra el negocio también son venta.
    describe('con cargos del negocio (bolsa, envío)', () => {
      const todas = (reembolsos: number, netas: number) => ({
        cabecera: [reembolsos, netas],
        porPeriodo: [reembolsos, netas],
        porCanal: [reembolsos, netas],
        porTipo: [reembolsos, netas],
        porSucursal: [reembolsos, netas],
        correo: netas,
      })

      it('$200 − $20 + $5 de bolsa: brutas $205, netas $185 y lo cobrado cuadra con el cobro', async () => {
        const antes = await leer()
        await sembrar(dosProductos, pago('200.00', '20.00', '20.00', '5.00'))
        expect(cambio(await leer(), antes)).toMatchObject({
          brutas: 20_500,
          cargos: [500, 500],
          propinas: 2_000,
          cobrado: 20_500,
          ...todas(0, 18_500),
        })
      })

      it('Uber retira un producto y el cargo baja de $5 a $3: cuenta el cargo vigente, no el del cobro', async () => {
        const antes = await leer()
        const { order, foto } = await sembrar(dosProductos, pago('200.00', '0.00', '0.00', '5.00'))
        proveedorDevuelve(foto(['a'], pago('150.00', '0.00', '0.00', '3.00'), { providerAccepted: true }))
        expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
        expect(cambio(await leer(), antes)).toMatchObject({ brutas: 15_300, cargos: [300, 300], cobrado: 15_300, ...todas(0, 15_300) })
      })

      it('devuelto entero a mano: netas $0, no −$5', async () => {
        const antes = await leer()
        const { order } = await sembrar(dosProductos, pago('200.00', '0.00', '0.00', '5.00'))
        await manual(order.id, 20_500)
        expect(cambio(await leer(), antes)).toMatchObject({ brutas: 20_500, cobrado: 0, ...todas(20_500, 0) })
      })

      it('por cobrar: «Sin cobrar» pide la comida y el cargo', async () => {
        const antes = await getSalesSummary(venueId, hoyEntero())
        const { order } = await sembrar(dosProductos, pago('200.00', '0.00', '0.00', '5.00'))
        await prisma.payment.deleteMany({ where: { orderId: order.id } })
        await prisma.order.update({ where: { id: order.id }, data: { paymentStatus: 'PENDING', paidAmount: 0, remainingBalance: 205 } })
        const despues = await getSalesSummary(venueId, hoyEntero())
        expect(c(despues.summary.unpaidSales) - c(antes.summary.unpaidSales)).toBe(20_500)
        expect(c(despues.summary.grossSales) - c(antes.summary.grossSales)).toBe(0)
      })

      it('la regla en SQL es la de `cargosDeAppVigentes`, cuenta por cuenta', async () => {
        // [origen, app, subtotal, descuento, cargo por servicio, cargo de la app, IVA, propina, total, cargo vigente]
        const casos: Array<[OriginSystem, OrderSource, ...number[]]> = [
          ['DELIVERY_PLATFORM', 'UBER_EATS', 200, 20, 0, 5, 0, 20, 185, 5],
          ['DELIVERY_PLATFORM', 'UBER_EATS', 150, 0, 0, 5, 0, 0, 153, 3],
          // El cargo es igual a la propina: en Uber es cargo (su total nunca la lleva).
          ['DELIVERY_PLATFORM', 'UBER_EATS', 200, 0, 0, 0, 0, 20, 220, 20],
          // Rappi en efectivo ya cobrado: lo de encima es la propina.
          ['DELIVERY_PLATFORM', 'RAPPI', 200, 0, 0, 0, 0, 20, 220, 0],
          ['DELIVERY_PLATFORM', 'RAPPI', 200, 0, 0, 0, 0, 20, 230, 30],
          ['DELIVERY_PLATFORM', 'RAPPI', 200, 0, 10, 0, 0, 0, 210, 0],
          // Un total por debajo de la comida no es un cargo negativo.
          ['DELIVERY_PLATFORM', 'UBER_EATS', 200, 0, 0, 0, 0, 0, 180, 0],
          // Una venta del negocio, con propina en el total y con IVA aparte.
          ['AVOQADO', 'TPV', 200, 0, 0, 0, 0, 30, 230, 0],
          ['AVOQADO', 'TPV', 100, 0, 0, 0, 16, 0, 116, 0],
        ]
        for (const [
          originSystem,
          source,
          subtotal,
          discountAmount,
          serviceChargeAmount,
          deliveryFeeAmount,
          taxAmount,
          tipAmount,
          total,
          cargo,
        ] of casos) {
          const o = await prisma.order.create({
            data: {
              venueId,
              orderNumber: `CARGO-${++n}-${Date.now()}`,
              originSystem,
              source,
              subtotal,
              discountAmount,
              serviceChargeAmount,
              deliveryFeeAmount,
              taxAmount,
              tipAmount,
              total,
              contratoDePrecio: taxAmount ? 'IVA_APARTE' : 'IVA_INCLUIDO',
              status: 'COMPLETED',
              paymentStatus: 'PAID',
              createdAt: new Date(Date.now() - 30 * DIA_MS),
            },
          })
          const [conAlias] = await prisma.$queryRawUnsafe<Array<{ v: unknown }>>(
            `SELECT ${sqlCargosDeAppVigentes('o')} AS v FROM "Order" o WHERE o.id = $1`,
            o.id,
          )
          const [sinAlias] = await prisma.$queryRawUnsafe<Array<{ v: unknown }>>(
            `SELECT ${sqlCargosDeAppVigentes('"Order"')} AS v FROM "Order" WHERE id = $1`,
            o.id,
          )
          expect([cargosDeAppVigentes(o), Number(conAlias.v), Number(sinAlias.v)]).toEqual([cargo, cargo, cargo])
        }
      })
    })
  })

  // hz:0a8a6dbd:D2: el reparto del correo cobraba a la categoría del producto retirado una parte de lo que ya sólo pagaron las demás.
  describe('correo de la noche: la categoría del producto que la app retiró', () => {
    /** Un pedido con un producto de cada categoría, solo en su propia hora para que el desglose sea nada más suyo. */
    async function pedidoPorCategorias(
      antes: NormalizedDeliveryPayment,
      renglones: Renglon[] = [
        { linea: 'a', nombre: 'Tacos', precio: '80.00' },
        { linea: 'b', nombre: 'Bebidas', precio: '20.00' },
      ],
    ) {
      const cuantos = ++n
      const { order, item, foto } = await sembrar(renglones, antes)
      for (const { linea, nombre } of renglones) {
        const name = `${nombre} ${cuantos}`
        const categoria = await prisma.menuCategory.create({ data: { venueId, name, slug: `c${linea}-${cuantos}-${Date.now()}` } })
        await prisma.product.update({ where: { id: item[linea].productId! }, data: { categoryId: categoria.id } })
      }
      const hora = new Date(Date.now() - (10 + cuantos) * 24 * 60 * 60 * 1000)
      await prisma.order.update({ where: { id: order.id }, data: { createdAt: hora } })
      await prisma.payment.updateMany({ where: { orderId: order.id }, data: { createdAt: hora } })
      const [desde, hasta] = [new Date(hora.getTime() - 60_000), new Date(hora.getTime() + 60_000)]
      /** El desglose como sale en el correo; de paso, que sume las ventas netas del mismo correo. */
      const desglose = async () => {
        const { summary } = await getSalesSummary(venueId, { startDate: desde.toISOString(), endDate: hasta.toISOString() })
        const filas = reconcileCategoryBreakdown(await getCategoryBreakdown(venueId, desde, hasta), summary.netSales ?? 0, summary.refunds)
        expect(filas.reduce((s, f) => s + Math.round(f.netSales * 100), 0)).toBe(Math.round((summary.netSales ?? 0) * 100))
        return filas.map(f => [f.name.split(' ')[0], f.itemsSold, f.netSales])
      }
      return { order, item, foto, desglose }
    }

    it('mientras la cuenta no baja, el refresco conserva sus $20 (sin piezas); al bajar a $80, todo es de los tacos', async () => {
      const { order, item, foto, desglose } = await pedidoPorCategorias(pago('100.00', '0.00'))
      await prisma.$transaction(tx => applyLineRemoval(tx, { orderId: order.id, orderItemId: item.b.id, origin: 'STAFF' }))
      expect(await desglose()).toEqual([
        ['Tacos', 1, 80],
        ['Bebidas', 0, 20],
      ])

      proveedorDevuelve(foto(['a'], pago('80.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
      expect(await desglose()).toEqual([['Tacos', 1, 80]])
    })

    it('la app quita el producto y su promoción por el mismo importe (sin reembolso): los $80 son de los tacos', async () => {
      const { order, foto, desglose } = await pedidoPorCategorias(pago('100.00', '20.00'))
      proveedorDevuelve(foto(['a'], pago('80.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('NO_DELTA')
      expect(await desglose()).toEqual([['Tacos', 1, 80]])
    })

    it('la app cierra el pedido con el producto adentro y lo cobra: la cuenta sigue en $100 y el refresco conserva sus $20', async () => {
      const { order, item, foto, desglose } = await pedidoPorCategorias(pago('100.00', '0.00'))
      await prisma.$transaction(tx => applyLineRemoval(tx, { orderId: order.id, orderItemId: item.b.id, origin: 'STAFF' }))
      proveedorDevuelve(foto(['a', 'b'], pago('100.00', '0.00'), { providerClosed: true }))
      await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })
      expect((await accionDe(order.id, 'b')).settlement).toBe('NO_DELTA')
      expect(await desglose()).toEqual([
        ['Tacos', 1, 80],
        ['Bebidas', 0, 20],
      ])
    })

    it('dos retiros con finales distintos (Codex r1 #1): sale el que la app quitó y se queda el que cobró', async () => {
      const { order, item, foto, desglose } = await pedidoPorCategorias(pago('100.00', '20.00'), [
        { linea: 'a', nombre: 'Tacos', precio: '60.00' },
        { linea: 'b', nombre: 'Bebidas', precio: '20.00' },
        { linea: 'c', nombre: 'Postres', precio: '20.00' },
      ])
      // Se van el postre y su promoción: la cuenta baja a $80 sin reembolso.
      proveedorDevuelve(foto(['a', 'b'], pago('80.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('NO_DELTA')
      // La cocina también pide quitar la bebida, pero la app cierra el pedido con ella adentro.
      await prisma.$transaction(tx => applyLineRemoval(tx, { orderId: order.id, orderItemId: item.b.id, origin: 'STAFF' }))
      proveedorDevuelve(foto(['a', 'b'], pago('80.00', '0.00'), { providerClosed: true }))
      await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })
      expect((await accionDe(order.id, 'b')).settlement).toBe('NO_DELTA')
      expect((await accionDe(order.id, 'c')).settlement).toBe('NO_DELTA')
      expect(await desglose()).toEqual([
        ['Tacos', 1, 60],
        ['Bebidas', 0, 20],
      ])
    })

    it('un retiro ya ajustado y otro que viene en camino: sale sólo el ajustado', async () => {
      const { order, item, foto, desglose } = await pedidoPorCategorias(pago('100.00', '0.00'), [
        { linea: 'a', nombre: 'Tacos', precio: '50.00' },
        { linea: 'b', nombre: 'Bebidas', precio: '30.00' },
        { linea: 'c', nombre: 'Postres', precio: '20.00' },
      ])
      proveedorDevuelve(foto(['a', 'b'], pago('80.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
      await prisma.$transaction(tx => applyLineRemoval(tx, { orderId: order.id, orderItemId: item.b.id, origin: 'STAFF' }))
      expect(await desglose()).toEqual([
        ['Tacos', 1, 50],
        ['Bebidas', 0, 30],
      ])
    })

    it.each([
      ['al mismo precio', '20.00', 'NO_DELTA'],
      ['más barato', '15.00', 'REFUNDED'],
    ])('la app cambió el refresco por otro producto %s (r2 #1): los tacos dicen sus $80, no lo del sustituto', async (_, precio, final) => {
      const { order, foto, desglose } = await pedidoPorCategorias(pago('100.00', '0.00'))
      const venta = (80 + Number(precio)).toFixed(2)
      const conSustituto = foto(['a'], pago(venta, '0.00'))
      proveedorDevuelve({
        ...conSustituto,
        items: [...conSustituto.items, { ...conSustituto.items[0], lineId: 'sustituto', name: 'Agua', unitPrice: precio, total: precio }],
      })
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe(final)
      expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).subtotal.toFixed(2)).toBe(venta)
      // No tenemos renglón del sustituto: lo suyo sale en «Ventas sin producto», no en los tacos.
      expect(await desglose()).toEqual([
        ['Tacos', 1, 80],
        ['Ventas', null, Number(precio)],
      ])
    })

    it('el producto que se quedó trae un descuento en su renglón: la cuenta va en bruto y no aparece una venta sin producto', async () => {
      const { order, item, foto, desglose } = await pedidoPorCategorias(pago('100.00', '0.00'))
      proveedorDevuelve(foto(['a'], pago('80.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
      await prisma.orderItem.update({ where: { id: item.a.id }, data: { discountAmount: new Prisma.Decimal(8) } })
      expect(await desglose()).toEqual([['Tacos', 1, 80]])
    })

    it('todos los renglones retirados y la app cobró uno: lo cobrado se queda en su categoría', async () => {
      const { order, item, foto, desglose } = await pedidoPorCategorias(pago('100.00', '0.00'))
      proveedorDevuelve(foto(['a'], pago('80.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
      await prisma.$transaction(tx => applyLineRemoval(tx, { orderId: order.id, orderItemId: item.a.id, origin: 'STAFF' }))
      proveedorDevuelve(foto(['a'], pago('80.00', '0.00'), { providerClosed: true }))
      await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })
      expect((await accionDe(order.id, 'a')).settlement).toBe('NO_DELTA')
      expect(await desglose()).toEqual([['Tacos', 0, 80]])
    })

    it('el ajuste se queda esperando a una persona: la cuenta sigue en $100 y los $20 no se le pasan a los tacos', async () => {
      const { order, foto, desglose } = await pedidoPorCategorias(pago('100.00', '20.00'), [
        { linea: 'a', nombre: 'Tacos', precio: '80.00' },
        { linea: 'b', nombre: 'Bebidas', precio: '20.00', tasa: 0 },
      ])
      proveedorDevuelve(foto(['a'], pago('80.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('FISCAL_PENDING')
      expect(await desglose()).toEqual([
        ['Tacos', 1, 64],
        ['Bebidas', 0, 16],
      ])
    })
  })

  it('el GET que falla no escribe NADA y deja la accion intacta', async () => {
    const { order, item } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '0.00'),
    )
    await accionConfirmada(order, item.b.id, 'b')
    jest.spyOn(uberAdapter, 'fetchOrder').mockImplementation(() => new Promise((_, rej) => setTimeout(() => rej(new Error('abort')), 10)))

    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })

    expect(r.outcome).toBe('READ_FAILED')
    expect(await prisma.payment.count({ where: { orderId: order.id, type: 'REFUND' } })).toBe(0)
    expect(await accionDe(order.id, 'b')).toMatchObject({ status: 'CONFIRMED', settlement: 'PENDING' })
    expect((await prisma.orderItem.findUniqueOrThrow({ where: { id: item.b.id } })).removedAt).toBeNull()
  })

  it('Rappi 2b: una foto con envío como renglón o dinero de terceros no se reprecia (el reprecio no los sabe escribir)', async () => {
    const { order, item, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '0.00'),
    )
    await accionConfirmada(order, item.b.id, 'b')
    const antes = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    proveedorDevuelve(
      foto(['a'], { ...pago('150.00', '0.00'), shippingAsLine: '0.00', thirdPartyCashDue: '0.00', externallyPaidSale: '150.00' }),
    )
    expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })).outcome).not.toBe('READ_FAILED')

    const otra = await sembrar([{ linea: 'a', nombre: 'Cochinita', precio: '150.00' }], pago('150.00', '0.00'))
    proveedorDevuelve(otra.foto(['a'], { ...pago('150.00', '0.00'), shippingAsLine: '35.00', externallyPaidSale: '185.00' }))
    const r = await reconcileDeliveryOrderFromProvider(otra.order.id, { trigger: 'JOB' })

    expect(r.outcome).toBe('READ_FAILED')
    const despues = await prisma.order.findUniqueOrThrow({ where: { id: otra.order.id } })
    expect(despues.total.toFixed(2)).toBe('150.00')
    expect(despues.subtotal.toFixed(2)).toBe('150.00')
    expect(antes.id).toBe(order.id)
  })

  it(`el GET que nunca contesta se corta a los ${LECTURA_PROVEEDOR_MS} ms bajo el candado y no escribe NADA`, async () => {
    const { order, item } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '0.00'),
    )
    await accionConfirmada(order, item.b.id, 'b')
    let senal: AbortSignal | undefined
    // Un proveedor que ignora la señal: el límite tiene que valer igual.
    jest.spyOn(uberAdapter, 'fetchOrder').mockImplementation((_id: string, s?: AbortSignal) => {
      senal = s
      return new Promise(() => undefined)
    })

    const t0 = Date.now()
    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })
    const ms = Date.now() - t0

    expect(r.outcome).toBe('READ_FAILED')
    expect(ms).toBeGreaterThanOrEqual(LECTURA_PROVEEDOR_MS - 100)
    expect(ms).toBeLessThan(LECTURA_PROVEEDOR_MS + 5_000)
    expect(senal?.aborted).toBe(true)
    expect(await prisma.payment.count({ where: { orderId: order.id, type: 'REFUND' } })).toBe(0)
    expect(await accionDe(order.id, 'b')).toMatchObject({ status: 'CONFIRMED', settlement: 'PENDING' })
  }, 25_000)

  it('nunca acepta una foto del caller: dos reconciliaciones a la vez leen la foto fresca bajo el candado ⇒ un solo REFUND', async () => {
    const { order, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '20.00'),
    )
    proveedorDevuelve(foto(['a'], pago('150.00', '15.00')))

    const rs = await Promise.all([
      reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' }),
      reconcileDeliveryOrderFromProvider(order.id, { trigger: 'WEBHOOK' }),
    ])

    expect(rs.map(x => x.outcome).sort()).toEqual(['NO_ACTIONS', 'REFUNDED'])
    const refunds = await reembolsos(order.id)
    expect(refunds).toHaveLength(1)
    expect(refunds[0].amount.toString()).toBe('-45')
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).total.toString()).toBe('135')
  })

  it('replay: la misma reconciliación dos veces escribe UN solo REFUND', async () => {
    const { order, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '0.00'),
    )
    proveedorDevuelve(foto(['a'], pago('150.00', '0.00')))

    expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
    expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })).outcome).toBe('NO_ACTIONS')

    const refunds = await reembolsos(order.id)
    expect(refunds).toHaveLength(1)
    expect(refunds[0].amount.toString()).toBe('-50')
    expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'DELIVERY_ORDER_REPRICED' } })).toBe(1)
  })

  // ── Ronda de endurecimiento ────────────────────────────────────────────────────────────────

  it('Q-2 (N-6): un reembolso del dashboard en vuelo se serializa con la reconciliación y levanta la bandera de posible doble registro', async () => {
    const { order, item, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '0.00'),
    )
    await accionConfirmada(order, item.b.id, 'b')
    const original = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id, type: { not: 'REFUND' } } })
    let avisar!: () => void
    const manualEscribio = new Promise<void>(r => (avisar = r))
    let manual: Promise<unknown> | undefined
    jest.spyOn(uberAdapter, 'normalizeOrder').mockImplementation(raw => raw as NormalizedDeliveryOrder)
    // Mientras el reconciliador espera a Uber, una persona devuelve los $50 desde el dashboard: su tx
    // toma `Order FOR UPDATE`, escribe el REFUND y tarda en confirmar.
    jest.spyOn(uberAdapter, 'fetchOrder').mockImplementation(async () => {
      manual = prisma.$transaction(async tx => {
        await writeRefundInTx(tx as unknown as TxConReintento, {
          originalPaymentId: original.id,
          venueId,
          salesRefundCents: 5000,
          tipRefundCents: 0,
          refundedItems: [],
          reason: 'OTHER',
          tenderCommission: 'NONE',
          shift: 'INHERIT_ORIGINAL',
          provenance: 'MANUAL',
        })
        avisar()
        await new Promise(r => setTimeout(r, 500))
      })
      await manualEscribio
      return foto(['a'], pago('150.00', '0.00'))
    })

    const r = await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'WEBHOOK' })
    await manual

    // N-6 (reemplaza la base (b) de T13): el manual en vuelo se VE —el candado lo serializa— pero NO
    // entra al Δ: la compensación se escribe y queda la bandera de posible doble registro.
    expect(r.outcome).toBe('REFUNDED')
    const refunds = await reembolsos(order.id)
    expect(refunds.map(f => (f.processorData as any).provenance)).toEqual(['MANUAL', 'PROVIDER_ADJUSTMENT'])
    expect((await accionDe(order.id, 'b')).settlement).toBe('REFUNDED')
    expect(await prisma.activityLog.count({ where: { venueId, entityId: order.id, action: 'DELIVERY_REFUND_POSSIBLE_DUPLICATE' } })).toBe(1)
  })

  it('Q-4: la llave del ajuste ya existía (fuera del filtro) con un Δ nuevo ⇒ 🚨 y lanza; nada se liquida', async () => {
    const { order, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '0.00'),
    )
    const original = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id, type: { not: 'REFUND' } } })
    // Un ajuste que no está COMPLETED no cuenta para la generación, pero su llave `dlr:<orden>:1` sí existe.
    const viejo = await prisma.payment.create({
      data: {
        venueId,
        orderId: order.id,
        amount: 0,
        tipAmount: 0,
        method: 'OTHER',
        status: 'PENDING',
        type: 'REFUND',
        splitType: 'FULLPAYMENT',
        source: 'DELIVERY_PLATFORM',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 0,
        idempotencyKey: `dlr:${order.id}:1`,
        processorData: { originalPaymentId: original.id, provenance: 'PROVIDER_ADJUSTMENT' },
      },
    })
    proveedorDevuelve(foto(['a'], pago('150.00', '0.00')))

    await expect(reconcileDeliveryOrderFromProvider(order.id, { trigger: 'JOB' })).rejects.toThrow(/replay/)

    expect(await prisma.payment.count({ where: { orderId: order.id, type: 'REFUND', id: { not: viejo.id } } })).toBe(0)
    expect(await prisma.deliveryLineAction.count({ where: { orderId: order.id } })).toBe(0)
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).total.toString()).toBe('200')
  })

  it('Q-1: detrás de una lectura lenta que retiene el candado, la segunda acorta su plazo y devuelve READ_FAILED sin tronar', async () => {
    const { order, item } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '150.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
      ],
      pago('200.00', '0.00'),
    )
    await accionConfirmada(order, item.b.id, 'b')
    jest.spyOn(uberAdapter, 'fetchOrder').mockImplementation(() => new Promise(() => undefined))

    const t0 = Date.now()
    const rs = await Promise.all([
      reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' }),
      reconcileDeliveryOrderFromProvider(order.id, { trigger: 'WEBHOOK' }),
    ])

    expect(rs.map(x => x.outcome)).toEqual(['READ_FAILED', 'READ_FAILED'])
    expect(Date.now() - t0).toBeLessThan(CANDADO_TX_TIMEOUT_MS)
    expect(await prisma.payment.count({ where: { orderId: order.id, type: 'REFUND' } })).toBe(0)
    expect(await accionDe(order.id, 'b')).toMatchObject({ status: 'CONFIRMED', settlement: 'PENDING' })
  }, 40_000)

  it('Q-9: dos reconciliaciones con fotos DISTINTAS: la que toma el candado después usa SU foto, más fresca', async () => {
    const { order, item, foto } = await sembrar(
      [
        { linea: 'a', nombre: 'Cochinita', precio: '100.00' },
        { linea: 'b', nombre: 'Horchata', precio: '50.00' },
        { linea: 'c', nombre: 'Agua', precio: '50.00' },
      ],
      pago('200.00', '0.00'),
    )
    const fotoSinB = foto(['a', 'c'], pago('150.00', '0.00'))
    const fotoSinByC = foto(['a'], pago('100.00', '0.00'))
    jest.spyOn(uberAdapter, 'normalizeOrder').mockImplementation(raw => raw as NormalizedDeliveryOrder)
    // La primera lectura tarda: si alguien leyera FUERA del candado, la segunda (más fresca) llegaría antes.
    jest
      .spyOn(uberAdapter, 'fetchOrder')
      .mockImplementationOnce(() => new Promise(r => setTimeout(() => r(fotoSinB), 200)))
      .mockResolvedValueOnce(fotoSinByC)

    const rs = await Promise.all([
      reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' }),
      reconcileDeliveryOrderFromProvider(order.id, { trigger: 'WEBHOOK' }),
    ])

    expect(rs.map(x => x.outcome)).toEqual(['REFUNDED', 'REFUNDED'])
    const refunds = await reembolsos(order.id)
    expect(refunds.map(f => f.amount.toString())).toEqual(['-50', '-50'])
    expect(refunds.map(f => (f.processorData as any).refundedItems.map((i: any) => i.orderItemId))).toEqual([[item.b.id], [item.c.id]])
    expect((refunds[1].processorData as any).generation).toBe(2)
    const o = await prisma.order.findUniqueOrThrow({ where: { id: order.id } })
    expect(o.total.toString()).toBe('100')
    expect(o.deliveryReconcileBlocked).toBeNull()
  })

  it('Q-5: un ajuste del proveedor sin generación ni reparto fiscal no compila', () => {
    // @ts-expect-error — `generation` y `fiscalByRateCents` son obligatorios con PROVIDER_ADJUSTMENT
    const incompleto: WriteRefundInput = {
      originalPaymentId: 'p',
      venueId: 'v',
      salesRefundCents: 1,
      tipRefundCents: 0,
      refundedItems: [],
      reason: 'DELIVERY_ITEM_REMOVED',
      tenderCommission: 'NONE',
      shift: 'INHERIT_ORIGINAL',
      provenance: 'PROVIDER_ADJUSTMENT',
    }
    expect(incompleto.provenance).toBe('PROVIDER_ADJUSTMENT')
  })

  describe('plan 4b — el ajuste sale del tratamiento resuelto, sólo congela lo que ya no se mueve, y no se cruza con un cambio de IVA', () => {
    const AJUSTE = {
      statusCode: 409,
      code: 'IVA_PRODUCTO_CON_AJUSTE_DE_DELIVERY',
      message: 'Este producto ya tuvo ajustes de delivery (Uber). Para venderlo con otro IVA, crea un producto nuevo con el IVA correcto.',
    }
    const PRODUCTOS_NKU = '%FROM "Product" p%FOR NO KEY UPDATE%'
    let staffId = ''
    let bloqueador: PrismaClient
    let observador: PrismaClient
    const actor = () => ({ type: 'HUMAN' as const, staffId, impersonating: false })
    const mapa = async (orderId: string) => ((await reembolsos(orderId))[0].processorData as any).fiscalByRateCents
    /** La marca de la regla C de cada producto, en orden de id. */
    const marcas = async (...ids: string[]) =>
      (
        await prisma.product.findMany({ where: { id: { in: ids } }, orderBy: { id: 'asc' }, select: { ajusteDeliveryAlgunaVez: true } })
      ).map(p => p.ajusteDeliveryAlgunaVez)
    /** Los renglones de la orden con lo que decide su IVA (lo mismo que leen el reporte y la conciliación). */
    const renglonesDe = (orderId: string) =>
      prisma.orderItem.findMany({
        where: { orderId },
        orderBy: { id: 'asc' },
        select: {
          quantity: true,
          unitPrice: true,
          discountAmount: true,
          ivaTratamiento: true,
          product: { select: { taxRate: true, ivaTratamiento: true } },
        },
      })
    /** Alguien espera un candado que retiene `pid`, con una consulta como `like`; devuelve su pid. */
    const esperaDetrasDe = (pid: number, like: string, descripcion: string) =>
      hastaQue(
        observador,
        descripcion,
        4_000,
        Prisma.sql`SELECT a.pid FROM pg_stat_activity a
          WHERE a.datname = current_database() AND a.wait_event_type = 'Lock'
            AND ${pid}::int = ANY(pg_blocking_pids(a.pid)) AND a.query LIKE ${like}
          LIMIT 1`,
      )

    beforeAll(async () => {
      staffId = (await prisma.staff.create({ data: { email: `4b-r-${Date.now()}@example.test`, firstName: 'IVA', lastName: 'Plan 4b' } }))
        .id
      bloqueador = new PrismaClient()
      observador = new PrismaClient()
    })
    afterAll(async () => {
      await bloqueador.$disconnect()
      await observador.$disconnect()
      await prisma.activityLog.deleteMany({ where: { OR: [{ staffId }, { actorStaffId: staffId }] } })
      await prisma.staff.deleteMany({ where: { id: staffId } })
    })

    it('Review Focus 1 · un renglón SELLADO al 16 % con el producto ya en 0 %: FISCAL_PENDING, sin ajuste ni marca (Ruling 4b-R12)', async () => {
      const { order, item, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Café', precio: '116.00' },
          { linea: 'b', nombre: 'Torta', precio: '100.00' },
        ],
        pago('216.00', '0.00'),
      )
      await prisma.orderItem.update({ where: { id: item.a.id }, data: { ivaTratamiento: 'IVA_16' } }) // sellado por una factura
      await prisma.product.update({ where: { id: item.a.productId! }, data: { ivaTratamiento: 'IVA_0' } }) // sin marca: pasa
      proveedorDevuelve(foto(['a'], pago('116.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('FISCAL_PENDING')
      expect(await reembolsos(order.id)).toHaveLength(0)
      expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).deliveryReconcileBlocked).toBe(
        'FISCAL_RECLASS_UNSUPPORTED',
      )
      expect((await accionDe(order.id, 'b')).settlement).toBe('FISCAL_PENDING')
      expect(await marcas(item.a.productId!, item.b.productId!)).toEqual([false, false])
    })

    it('Review Focus 1 · sellado == producto: el ajuste congela; al liberar la factura DE VERDAD la mezcla no cambia y el producto ya no puede cambiar de IVA', async () => {
      const { order, item, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Café', precio: '116.00' },
          { linea: 'b', nombre: 'Torta', precio: '100.00' },
        ],
        pago('216.00', '0.00'),
      )
      const emisor = await prisma.fiscalEmisor.create({
        data: { venueId, rfc: nuevoRfc(), legalName: 'Plan 4b', regimenFiscal: '601', lugarExpedicion: '01000' },
      })
      const cfdi = await prisma.cfdi.create({
        data: {
          venueId,
          fiscalEmisorId: emisor.id,
          flow: 'STAFF_B',
          orderId: order.id,
          // D21: una heredada (sin protocoloIva) sólo puede existir terminada; este CFDI en DRAFT es de la ruta nueva.
          protocoloIva: 1,
          receptorRfc: 'XAXX010101000',
          receptorNombre: 'PÚBLICO EN GENERAL',
          receptorRegimen: '616',
          receptorCp: '01000',
          usoCfdi: 'S01',
          formaPago: '01',
          metodoPago: 'PUE',
          subtotalCents: 10000,
          taxCents: 1600,
          totalCents: 11600,
        } as Prisma.CfdiUncheckedCreateInput,
      })
      try {
        await prisma.$transaction(tx =>
          sellarRenglones(tx, { cfdiId: cfdi.id, intento: 1, renglones: [{ orderItemId: item.a.id, tratamiento: 'IVA_16' }] }),
        )
        proveedorDevuelve(foto(['a'], pago('116.00', '0.00')))
        expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
        // 21600 al 16 %: en libros 18621 + 2979; sobrevive el café sellado, 11600 ⇒ 10000 + 1600; se devuelve 8621 + 1379.
        expect(await mapa(order.id)).toEqual({ v: 2, porTratamiento: { IVA_16: { baseCents: 8621, ivaCents: 1379 } } })
        expect(await marcas(item.a.productId!, item.b.productId!)).toEqual([true, true])
        const congelada = mezclaPorTratamiento(await renglonesDe(order.id))
        expect(await prisma.$transaction(tx => liberarSellosDe(tx, cfdi.id))).toEqual({ liberados: 1 }) // la factura deja de contar
        expect((await prisma.orderItem.findUniqueOrThrow({ where: { id: item.a.id } })).ivaTratamiento).toBeNull()
        expect(mezclaPorTratamiento(await renglonesDe(order.id))).toEqual(congelada) // el café sigue a su producto: el mismo IVA
        expect(await desenlace(updateProduct(venueId, item.a.productId!, { ivaTratamiento: 'IVA_0' }, actor()))).toMatchObject(AJUSTE)
      } finally {
        await prisma.orderItemSelloIva.deleteMany({ where: { cfdiId: cfdi.id } })
        await prisma.cfdi.delete({ where: { id: cfdi.id } })
        await prisma.fiscalEmisor.delete({ where: { id: emisor.id } })
      }
    })

    it('mezcla con tasa 0 y exento: retirar lo exento guarda su base en EXENTO, sin IVA', async () => {
      const { order, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Café', precio: '50.00', tasa: 0 },
          { linea: 'b', nombre: 'Bolsa', precio: '30.00', trat: 'EXENTO' },
          { linea: 'c', nombre: 'Torta', precio: '116.00' },
        ],
        pago('196.00', '0.00'),
      )
      proveedorDevuelve(foto(['a', 'c'], pago('166.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
      expect(await mapa(order.id)).toEqual({ v: 2, porTratamiento: { EXENTO: { baseCents: 3000, ivaCents: 0 } } })
    })

    // Codex P1.3, su escenario exacto: hoy `fiscal` sale vacío y se declara NO_DELTA.
    it('Review Focus 6 · sin dinero de por medio, la base pasa de 5000/5000 (0 % / exento) a 10000 al 0 %: FISCAL_PENDING, nunca NO_DELTA', async () => {
      // $100 al 0 % + $100 exento con $100 de descuento (se cobran $100: mitad y mitad). Uber retira el exento y el descuento:
      // se siguen cobrando $100, ahora todo al 0 %.
      const { order, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Grano', precio: '100.00', tasa: 0 },
          { linea: 'b', nombre: 'Libro', precio: '100.00', trat: 'EXENTO' },
        ],
        pago('200.00', '100.00'),
      )
      proveedorDevuelve(foto(['a'], pago('100.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('FISCAL_PENDING')
      expect(await reembolsos(order.id)).toHaveLength(0)
      expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).deliveryReconcileBlocked).toBe(
        'FISCAL_RECLASS_UNSUPPORTED',
      )
      expect((await accionDe(order.id, 'b')).settlement).toBe('FISCAL_PENDING')
    })

    // Ruling F-2 (Codex P2): tras el chargeback COMPLETO del reporte (N-6) los libros ya no tienen la venta, el Δ sale en cero y
    // todo el retiro es faltante; iba a la base GRAVABLE (IVA_16) aunque Uber retirara un exento.
    it('Ruling F-2 · chargeback completo y luego Uber retira un exento: el ajuste congela EXENTO y el estado de resultados baja la base exenta, no la gravable', async () => {
      const { order, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Libro', precio: '50.00', trat: 'EXENTO' },
          { linea: 'b', nombre: 'Revista', precio: '50.00', trat: 'EXENTO' },
        ],
        pago('100.00', '0.00'),
      )
      const chargeback = await applyDeliveryRefund({
        externalOrderId: order.externalId!.split(':')[1],
        provider: 'UBER_EATS',
        montoDevuelto: '100.00',
        motivo: 'reporte',
      })
      expect(chargeback.outcome).toBe('APPLIED')
      // El venue es de todo el archivo: se compara el reporte antes y después del ajuste.
      const periodo = { from: '2020-01-01', to: '2099-12-31' }
      const antes = (await getIncomeStatement(venueId, periodo)).revenue

      proveedorDevuelve(foto(['a'], pago('50.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')

      const ajuste = (await reembolsos(order.id)).find(f => (f.processorData as any)?.provenance === 'PROVIDER_ADJUSTMENT')!
      expect(ajuste.amount.toString()).toBe('-50')
      expect((ajuste.processorData as any).fiscalByRateCents).toEqual({
        v: 2,
        porTratamiento: { EXENTO: { baseCents: 5000, ivaCents: 0 } },
      })
      // El mapa v2 de vuelta por el lector del estado de resultados (Ruling F-4).
      const despues = (await getIncomeStatement(venueId, periodo)).revenue
      expect(despues.exentoBaseCents! - antes.exentoBaseCents!).toBe(-5000)
      expect(despues.taxableBaseCents - antes.taxableBaseCents).toBe(0)
      expect(despues.ivaCents - antes.ivaCents).toBe(0)
    })

    // Ruling F-3: el candado de la base (4b-R7) sólo vigilaba NO_DELTA. Con la venta igual y SÓLO la propina cambiada, el ajuste
    // congelaba ± base sin dinero de venta (tasa 0 ↔ exento) y el reporte la movía de tratamiento. Con IVA_16 el IVA movido ya lo
    // frenaba (Q1bis): ese caso queda de control.
    it.each<[IvaTratamiento]>([['EXENTO'], ['IVA_16']])(
      'Ruling F-3 · un reembolso independiente se llevó lo de b y Uber retira b pero sólo cambia la propina (b en %s): FISCAL_PENDING, sin REFUND nuevo',
      async trat => {
        // $100 al 0 % + $100 de b con $100 de descuento y $20 de propina: se cobran $100, mitad y mitad. El reporte devuelve la
        // mitad de b ($50). Uber retira b y el descuento —la venta sigue en $100, ahora toda al 0 %— y baja la propina a $10.
        const { order, foto } = await sembrar(
          [
            { linea: 'a', nombre: 'Grano', precio: '100.00', trat: 'IVA_0' },
            { linea: 'b', nombre: 'Otro', precio: '100.00', trat },
          ],
          pago('200.00', '100.00', '20.00'),
        )
        const chargeback = await applyDeliveryRefund({
          externalOrderId: order.externalId!.split(':')[1],
          provider: 'UBER_EATS',
          montoDevuelto: '50.00',
          motivo: 'reporte',
        })
        expect(chargeback.outcome).toBe('APPLIED')
        proveedorDevuelve(foto(['a'], pago('100.00', '0.00', '10.00')))

        expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('FISCAL_PENDING')
        expect((await reembolsos(order.id)).map(f => f.amount.toString())).toEqual(['-50'])
        expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).deliveryReconcileBlocked).toBe(
          'FISCAL_RECLASS_UNSUPPORTED',
        )
        expect((await accionDe(order.id, 'b')).settlement).toBe('FISCAL_PENDING')
      },
    )

    it('Review Focus 3 · la siguiente vuelta lee un ajuste escrito en la forma VIEJA (llaves de tasa)', async () => {
      const { order, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Taco', precio: '50.00' },
          { linea: 'b', nombre: 'Agua', precio: '50.00', tasa: 0 },
          { linea: 'c', nombre: 'Torta', precio: '100.00' },
        ],
        pago('200.00', '0.00'),
      )
      proveedorDevuelve(foto(['b', 'c'], pago('150.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
      // El primer ajuste, como lo habría escrito el servidor ANTES del plan 4b.
      const [primero] = await reembolsos(order.id)
      await prisma.payment.update({
        where: { id: primero.id },
        data: { processorData: { ...(primero.processorData as object), fiscalByRateCents: { '0.16': 690 } } },
      })
      proveedorDevuelve(foto(['c'], pago('100.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
      expect(((await reembolsos(order.id))[1].processorData as any).fiscalByRateCents).toEqual({
        v: 2,
        porTratamiento: { IVA_0: { baseCents: 5000, ivaCents: 0 } },
      })
    })

    it('Review Focus 5 · carrera A — el ajuste va primero: el cambio de IVA espera el producto y, al confirmarse el ajuste con su marca, sale 409', async () => {
      const { order, item, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Café', precio: '100.00' },
          { linea: 'b', nombre: 'Torta', precio: '100.00' },
        ],
        pago('200.00', '0.00'),
      )
      proveedorDevuelve(foto(['a'], pago('100.00', '0.00')))
      const original = await prisma.payment.findFirstOrThrow({ where: { orderId: order.id, type: { not: 'REFUND' } } })
      // El bloqueador retiene el cobro original: la conciliación llega hasta él con los productos YA tomados.
      const cobro = await retener(bloqueador, tx => tx.$queryRaw`SELECT id FROM "Payment" WHERE id = ${original.id} FOR UPDATE`)
      let ajuste: Promise<unknown> = Promise.resolve()
      let cambio: Promise<unknown> = Promise.resolve()
      try {
        ajuste = desenlace(reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' }))
        const pidAjuste = await esperaDetrasDe(
          cobro.pid,
          '%FROM "Payment"%FOR UPDATE%',
          'la conciliación esperando el cobro, con los productos tomados',
        )
        cambio = desenlace(updateProduct(venueId, item.a.productId!, { ivaTratamiento: 'IVA_0' }, actor()))
        await esperaDetrasDe(pidAjuste, '%FROM "Product" AS product%', 'el cambio de IVA esperando el producto que retiene la conciliación')
      } finally {
        await cobro.soltar()
      }
      expect(await ajuste).toMatchObject({ ok: { outcome: 'REFUNDED' } })
      expect(await cambio).toMatchObject(AJUSTE)
      expect((await prisma.product.findUniqueOrThrow({ where: { id: item.a.productId! } })).ivaTratamiento).toBe('IVA_16')
      expect(await marcas(item.a.productId!, item.b.productId!)).toEqual([true, true])
      // 20000 al 16 %: en libros 17241 + 2759; sobrevive 10000 ⇒ 8621 + 1379.
      expect(await mapa(order.id)).toEqual({ v: 2, porTratamiento: { IVA_16: { baseCents: 8620, ivaCents: 1380 } } })
    })

    it('Review Focus 5 · carrera B — el cambio va primero: la conciliación espera el producto y congela el tratamiento NUEVO', async () => {
      const { order, item, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Café', precio: '100.00' },
          { linea: 'b', nombre: 'Torta', precio: '100.00' },
        ],
        pago('200.00', '0.00'),
      )
      proveedorDevuelve(foto(['b'], pago('100.00', '0.00')))
      const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Plan 4b', slug: `p4b-${order.id}`.toLowerCase() } })
      // El bloqueador retiene la categoría nueva: el UPDATE del producto (ya con el producto tomado) espera en su llave foránea.
      const fk = await retener(bloqueador, tx => tx.$queryRaw`SELECT id FROM "MenuCategory" WHERE id = ${categoria.id} FOR UPDATE`)
      let cambio: Promise<unknown> = Promise.resolve()
      let ajuste: Promise<unknown> = Promise.resolve()
      try {
        cambio = desenlace(updateProduct(venueId, item.a.productId!, { ivaTratamiento: 'IVA_0', categoryId: categoria.id }, actor()))
        const pidCambio = await esperaDetrasDe(
          fk.pid,
          '%UPDATE%"Product"%',
          'el cambio de IVA, con el producto ya tomado, esperando la categoría',
        )
        ajuste = desenlace(reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' }))
        await esperaDetrasDe(pidCambio, PRODUCTOS_NKU, 'la conciliación esperando el producto que retiene el cambio')
      } finally {
        await fk.soltar()
      }
      expect(await cambio).toHaveProperty('ok')
      expect(await ajuste).toMatchObject({ ok: { outcome: 'REFUNDED' } })
      expect(await marcas(item.a.productId!, item.b.productId!)).toEqual([true, true])
      // Café ya en IVA_0: en libros 10000 (0 %) + 8621 + 1379 (16 %); sobrevive la torta ⇒ se devuelve la base del 0 %.
      expect(await mapa(order.id)).toEqual({ v: 2, porTratamiento: { IVA_0: { baseCents: 10000, ivaCents: 0 } } })
    })

    it('Review Focus 5 · carrera C — dos conciliaciones de órdenes distintas con los mismos productos: la segunda espera en el producto menor sin tomar el mayor; las dos REFUNDED, sin 40P01', async () => {
      const renglones = [
        { linea: 'a', nombre: 'Café', precio: '100.00' },
        { linea: 'b', nombre: 'Torta', precio: '100.00' },
      ]
      const uno = await sembrar(renglones, pago('200.00', '0.00'))
      const dos = await sembrar(renglones, pago('200.00', '0.00'))
      // La segunda orden vende los MISMOS productos, con los renglones al revés.
      await prisma.orderItem.update({ where: { id: dos.item.a.id }, data: { productId: uno.item.b.productId } })
      await prisma.orderItem.update({ where: { id: dos.item.b.id }, data: { productId: uno.item.a.productId } })
      const ids = [uno.item.a.productId!, uno.item.b.productId!]
      const [{ id: menor }, { id: mayor }] = await prisma.$queryRaw<
        Array<{ id: string }>
      >`SELECT id FROM "Product" WHERE id = ANY(${ids}::text[]) ORDER BY id`
      const fotos = [uno.foto(['a'], pago('100.00', '0.00')), dos.foto(['a'], pago('100.00', '0.00'))]
      jest.spyOn(uberAdapter, 'normalizeOrder').mockImplementation(raw => raw as NormalizedDeliveryOrder)
      jest
        .spyOn(uberAdapter, 'fetchOrder')
        .mockImplementation((async (externalId: string) => fotos.find(f => f.externalId === externalId)) as never)
      // El bloqueador retiene el producto MENOR (su FOR SHARE choca con el NKU de las conciliaciones).
      const producto = await retener(bloqueador, tx => tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${menor} FOR SHARE`)
      let r1: Promise<unknown> = Promise.resolve()
      let r2: Promise<unknown> = Promise.resolve()
      try {
        r1 = desenlace(reconcileDeliveryOrderFromProvider(uno.order.id, { trigger: 'ROUTE' }))
        const pid1 = await esperaDetrasDe(producto.pid, PRODUCTOS_NKU, 'la primera conciliación esperando el producto menor')
        r2 = desenlace(reconcileDeliveryOrderFromProvider(dos.order.id, { trigger: 'ROUTE' }))
        await esperaDetrasDe(pid1, PRODUCTOS_NKU, 'la segunda conciliación formada detrás de la primera, en el MISMO producto menor')
        // Nadie retiene el mayor: en orden de id, quien espera el menor no tiene ninguno mayor (sin ciclo posible).
        await observador.$transaction(tx => tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${mayor} FOR NO KEY UPDATE NOWAIT`)
      } finally {
        await producto.soltar()
      }
      expect(await r1).toMatchObject({ ok: { outcome: 'REFUNDED' } })
      expect(await r2).toMatchObject({ ok: { outcome: 'REFUNDED' } })
      expect(await marcas(...ids)).toEqual([true, true])
    })
  })

  // El camino completo de quien devuelve a mano (panel, POS y asistente), no el núcleo suelto de `manual()`.
  describe('hz:4e5813dd:D4 — devolver a mano un pedido que la app ya ajustó', () => {
    const POR_IMPORTE = {
      statusCode: 400,
      message:
        'La app ya ajustó este pedido y ese descuento se registra solo. Si te descontó otro producto, elígelo en «Reembolsar productos».',
    }
    const YA_RETIRADO = { statusCode: 400, message: 'Ese producto ya lo retiró la app: su descuento se registra solo.' }
    let bloqueador: PrismaClient
    let observador: PrismaClient
    beforeAll(() => {
      bloqueador = new PrismaClient()
      observador = new PrismaClient()
    })
    afterAll(async () => {
      await bloqueador.$disconnect()
      await observador.$disconnect()
    })

    const devolver = async (orderId: string, que: Partial<IssueRefundInput>) => {
      const cobro = await prisma.payment.findFirstOrThrow({ where: { orderId, type: { not: 'REFUND' } }, select: { id: true } })
      return issueRefund({ venueId, paymentId: cobro.id, reason: 'OTHER', ...que })
    }
    const importes = async (orderId: string) => (await reembolsos(orderId)).map(f => f.amount.toString())
    const espera = (pid: number, descripcion: string) =>
      hastaQue(
        observador,
        descripcion,
        4_000,
        Prisma.sql`SELECT a.pid FROM pg_stat_activity a
          WHERE a.datname = current_database() AND a.wait_event_type = 'Lock' AND ${pid}::int = ANY(pg_blocking_pids(a.pid))
          LIMIT 1`,
      )
    const dosDe50 = () =>
      sembrar(
        [
          { linea: 'a', nombre: 'Taco', precio: '50.00' },
          { linea: 'b', nombre: 'Torta', precio: '50.00' },
        ],
        pago('100.00', '0.00'),
      )

    it('Uber retiró un producto de $50: por importe se niega, el retirado se niega y el otro producto sí se devuelve', async () => {
      const { order, item, foto } = await dosDe50()
      proveedorDevuelve(foto(['b'], pago('50.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')

      await expect(devolver(order.id, { amount: 5000 })).rejects.toMatchObject(POR_IMPORTE)
      await expect(devolver(order.id, { items: [{ orderItemId: item.a.id }] })).rejects.toMatchObject(YA_RETIRADO)
      expect(await importes(order.id)).toEqual(['-50'])

      expect(await devolver(order.id, { items: [{ orderItemId: item.b.id }] })).toMatchObject({ amount: 50, remainingRefundable: 0 })
      expect(await importes(order.id)).toEqual(['-50', '-50'])
    })

    // hz:866db0a4:D8: el pedido de la app nunca sumó al turno; devolverlo a mano no se lo resta a la caja abierta.
    it('devolverlo a mano no le resta al turno abierto de la caja', async () => {
      const empleado = await prisma.staff.create({ data: { email: `d8-${Date.now()}@example.test`, firstName: 'Caja', lastName: 'D8' } })
      const turno = await prisma.shift.create({
        data: { venueId, staffId: empleado.id, startTime: new Date(), status: 'OPEN', totalSales: 1000, totalTips: 100 },
      })
      try {
        const { order } = await dosDe50()
        await devolver(order.id, { amount: 5000 })

        const [devolucion] = await reembolsos(order.id)
        expect(devolucion.amount.toString()).toBe('-50')
        expect(devolucion.shiftId).toBeNull()
        const despues = await prisma.shift.findUniqueOrThrow({ where: { id: turno.id } })
        expect([despues.totalSales.toString(), despues.totalTips.toString()]).toEqual(['1000', '100'])
      } finally {
        await prisma.payment.updateMany({ where: { shiftId: turno.id }, data: { shiftId: null } })
        await prisma.shift.delete({ where: { id: turno.id } })
        await prisma.staff.delete({ where: { id: empleado.id } })
      }
    })

    it('la app sólo bajó la propina: por importe también se niega', async () => {
      const { order, foto } = await sembrar([{ linea: 'a', nombre: 'Taco', precio: '100.00' }], pago('100.00', '0.00', '20.00'))
      proveedorDevuelve(foto(['a'], pago('100.00', '0.00', '10.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')

      await expect(devolver(order.id, { amount: 1000 })).rejects.toMatchObject(POR_IMPORTE)
      expect(await reembolsos(order.id)).toHaveLength(1)
    })

    it('repetir con la misma llave una devolución hecha ANTES del ajuste contesta la guardada; una nueva ya se niega', async () => {
      const { order, foto } = await dosDe50()
      const primera = await devolver(order.id, { amount: 3000, idempotencyKey: `d4-antes-${order.id}` })
      proveedorDevuelve(foto(['b'], pago('50.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')

      expect(await devolver(order.id, { amount: 3000, idempotencyKey: `d4-antes-${order.id}` })).toEqual(primera)
      await expect(devolver(order.id, { amount: 1000, idempotencyKey: `d4-luego-${order.id}` })).rejects.toMatchObject(POR_IMPORTE)
      expect(await importes(order.id)).toEqual(['-30', '-50'])
    })

    // Codex r1 #1: cuando la app ya no va a registrar nada, negar la devolución dejaba el descuento sin quién lo registrara.
    /** El pedido de «Q1bis»: al faltar el Agua (0 %) se pierde la promoción, el IVA no se puede repartir y ninguna pasada escribe el ajuste. */
    const trabadoPorIva = async () => {
      const venta = await sembrar(
        [
          { linea: 'a', nombre: 'Taco', precio: '100.00' },
          { linea: 'b', nombre: 'Agua', precio: '100.00', tasa: 0 },
        ],
        pago('200.00', '50.00'),
      )
      await prisma.orderItem.update({ where: { id: venta.item.a.id }, data: { discountAmount: 50 } })
      proveedorDevuelve(venta.foto(['a'], pago('100.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(venta.order.id, { trigger: 'ROUTE' })).outcome).toBe('FISCAL_PENDING')
      return venta
    }
    /** El retiro que Uber aceptó pero no aplicó: cerró el pedido con el producto dentro. */
    const cerradoConElProducto = async () => {
      const venta = await dosDe50()
      await prisma.$transaction(tx =>
        applyLineRemoval(tx as unknown as TxConReintento, { orderId: venta.order.id, orderItemId: venta.item.b.id, origin: 'STAFF' }),
      )
      proveedorDevuelve(venta.foto(['a', 'b'], pago('100.00', '0.00'), { providerClosed: true }))
      expect((await reconcileDeliveryOrderFromProvider(venta.order.id, { trigger: 'JOB' })).outcome).toBe('PROVIDER_CLOSED')
      expect((await accionDe(venta.order.id, 'b')).settlement).toBe('NO_DELTA')
      return venta
    }

    it.each([
      ['trabado por el IVA', trabadoPorIva],
      ['cerrado por Uber con el producto dentro', cerradoConElProducto],
    ])('pedido %s: el ajuste no se va a escribir solo ⇒ por importe pasa y el producto retirado pasa', async (_caso, preparar) => {
      const uno = await preparar()
      expect((await prisma.orderItem.findUniqueOrThrow({ where: { id: uno.item.b.id } })).removedAt).not.toBeNull()
      expect(await devolver(uno.order.id, { amount: 5000 })).toMatchObject({ amount: 50 })
      expect(await importes(uno.order.id)).toEqual(['-50'])

      const otro = await preparar()
      await devolver(otro.order.id, { items: [{ orderItemId: otro.item.b.id }] })
      const [porProducto] = await reembolsos(otro.order.id)
      expect(porProducto.processorData).toMatchObject({ refundedItems: [{ orderItemId: otro.item.b.id, quantity: 1 }] })
    })

    it('retiro que Uber lleva más de 24 h sin reflejar: ya no se espera el ajuste y una persona lo registra; antes de 24 h se niega', async () => {
      const { order, item } = await dosDe50()
      await prisma.$transaction(tx =>
        applyLineRemoval(tx as unknown as TxConReintento, { orderId: order.id, orderItemId: item.b.id, origin: 'STAFF' }),
      )
      const haceHoras = (h: number) =>
        prisma.deliveryLineAction.updateMany({ where: { orderId: order.id }, data: { resolvedAt: new Date(Date.now() - h * 3_600_000) } })

      await haceHoras(23)
      await expect(devolver(order.id, { amount: 5000 })).rejects.toMatchObject(POR_IMPORTE)
      await expect(devolver(order.id, { items: [{ orderItemId: item.b.id }] })).rejects.toMatchObject(YA_RETIRADO)

      await haceHoras(25)
      expect(await devolver(order.id, { items: [{ orderItemId: item.b.id }] })).toMatchObject({ amount: 50 })
      expect(await importes(order.id)).toEqual(['-50'])
    })

    it('un ajuste ya escrito y un segundo retiro trabado: por importe se niega, el primero se niega y el segundo pasa', async () => {
      const { order, item, foto } = await sembrar(
        [
          { linea: 'a', nombre: 'Taco', precio: '100.00' },
          { linea: 'b', nombre: 'Agua', precio: '100.00', tasa: 0 },
          { linea: 'c', nombre: 'Torta', precio: '50.00' },
        ],
        pago('250.00', '50.00'),
      )
      await prisma.orderItem.update({ where: { id: item.a.id }, data: { discountAmount: 50 } })
      proveedorDevuelve(foto(['a', 'b'], pago('200.00', '50.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('REFUNDED')
      proveedorDevuelve(foto(['a'], pago('100.00', '0.00')))
      expect((await reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' })).outcome).toBe('FISCAL_PENDING')

      await expect(devolver(order.id, { amount: 5000 })).rejects.toMatchObject(POR_IMPORTE)
      await expect(devolver(order.id, { items: [{ orderItemId: item.c.id }] })).rejects.toMatchObject(YA_RETIRADO)
      expect(await importes(order.id)).toEqual(['-50'])

      await devolver(order.id, { items: [{ orderItemId: item.b.id }] })
      const [, segundo] = await reembolsos(order.id)
      expect(segundo.processorData).toMatchObject({ provenance: 'MANUAL', refundedItems: [{ orderItemId: item.b.id, quantity: 1 }] })
    })

    it('carrera: la devolución espera a un retiro que se está marcando, y al confirmarse se niega', async () => {
      const { order, item } = await dosDe50()
      const retiro = await retener(
        bloqueador,
        async tx => {
          await lockExistingOrderForPayment(tx, { venueId, orderId: order.id })
          await applyLineRemoval(tx, { orderId: order.id, orderItemId: item.a.id, origin: 'STAFF' })
        },
        { confirmar: true },
      )
      let porImporte: Promise<unknown> = Promise.resolve()
      try {
        porImporte = desenlace(devolver(order.id, { amount: 5000 }))
        await espera(retiro.pid, 'la devolución esperando el pedido que retiene el retiro')
      } finally {
        await retiro.soltar()
      }
      expect(await porImporte).toMatchObject(POR_IMPORTE)
      expect(await reembolsos(order.id)).toHaveLength(0)
    })

    it('carrera: la devolución espera al ajuste que se está escribiendo, y al confirmarse se niega', async () => {
      const { order, item, foto } = await dosDe50()
      proveedorDevuelve(foto(['b'], pago('50.00', '0.00')))
      // La conciliación aparta el pedido y se queda esperando un producto: ahí llega la devolución a mano.
      const producto = await retener(bloqueador, tx => tx.$queryRaw`SELECT id FROM "Product" WHERE id = ${item.a.productId} FOR SHARE`)
      let ajuste: Promise<unknown> = Promise.resolve()
      let porImporte: Promise<unknown> = Promise.resolve()
      try {
        ajuste = desenlace(reconcileDeliveryOrderFromProvider(order.id, { trigger: 'ROUTE' }))
        const pidAjuste = await espera(producto.pid, 'la conciliación esperando el producto')
        porImporte = desenlace(devolver(order.id, { amount: 5000 }))
        await espera(pidAjuste, 'la devolución esperando el pedido que retiene la conciliación')
      } finally {
        await producto.soltar()
      }
      expect(await ajuste).toMatchObject({ ok: { outcome: 'REFUNDED' } })
      expect(await porImporte).toMatchObject(POR_IMPORTE)
      expect(await importes(order.id)).toEqual(['-50'])
    })
  })
})
