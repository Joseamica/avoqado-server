/**
 * «Lotes con importe», F1b (hz:77bc0e80:D41) — la carga del encendido cruzada con CADA operación que mueve lotes, con los servicios
 * reales y contra PostgreSQL real.
 *
 * La carga corre con el servidor vivo, así que puede caer en medio de cualquier operación. Lo que se exige es que dé lo mismo que haber
 * pasado una después de la otra, sin descuadrar, sin interbloqueo y sin que la operación falle:
 *
 *  a. La operación ya movió sus lotes y no ha confirmado: la carga SE RINDE (con la operación todavía abierta), lo vuelve a intentar sola,
 *     y queda igual que «operación apagada y después la carga».
 *  b. La carga ya calculó y no ha confirmado: la operación la ESPERA, y queda igual que «la carga y después la operación prendida».
 *  c. La operación ya empezó su transacción y todavía no lee el modo: la carga pasa y la operación queda igual que en b. Si ya tenía lotes
 *     tomados (el cobro de vales los toma antes de leer el modo), la carga se rinde y queda igual que en a.
 *  d. La operación ya leyó «apagado» y todavía no toca sus lotes: la carga se rinde y queda igual que en a.
 *
 * Quién espera a quién se comprueba por conexión (`pg_blocking_pids`), no «alguien espera». Y la carga corre como si fuera OTRO proceso:
 * nunca avisa a la memoria de éste, así que la operación sólo puede enterarse por la base.
 *
 * «Igual» es la foto completa: cada lote (cantidad, importe, estado y costo que se muestra) y cada movimiento (tipo, cantidad, costo y
 * crédito), contra la misma operación sin cruce. Y la hora de cada movimiento queda del lado de la carga con que se calculó: de ahí sale
 * si un regreso es de una venta «de antes». Los importes de cada operación se comprueban en sus propias pruebas.
 */
import { randomUUID } from 'node:crypto'
import {
  AreaTicketInventoryReservationMode,
  BatchStatus,
  FeatureCategory,
  InterVenueTransferMode,
  InterVenueTransferVarianceReason,
  Prisma,
  PurchaseOrderItemStatus,
  PurchaseOrderStatus,
  RawMaterialCategory,
  RawMaterialMovementType,
  TerminalStatus,
  TerminalType,
  Unit,
  UnitType,
} from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { markExpiredBatches, quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
import { adjustStock, createRawMaterial } from '@/services/dashboard/rawMaterial.service'
import {
  receiveAllItems,
  receiveNoItems,
  receivePurchaseOrder,
  updatePurchaseOrderItemStatus,
} from '@/services/dashboard/purchaseOrder.service'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import { restockOrderItems } from '@/services/dashboard/inventoryRestock.service'
import { logWaste } from '@/services/shared/inventoryWaste.service'
import { confirmStockCount, createStockCount, updateStockCount } from '@/services/mobile/inventory.mobile.service'
import {
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
  resolveInterVenueTransferVariance,
} from '@/services/dashboard/interVenueTransfer.service'
import { cargarSiYaEsHora, INTERRUPTORES_DEL_BINARIO } from '@/services/inventory/cargaDelEncendido'
import { applyCustomerReturnPosting, applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { deshacerProduccion, registrarProduccion } from '@/services/inventory/produccion.service'
import { anotarRegresoEnTx } from '@/services/inventory/reponerLoQueFalta'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import {
  addTicketToCheckout,
  createAreaTicketCheckout,
  issueAreaTicket,
  materializeAreaTicketCheckout,
} from '@/services/mobile/areaTicketV7.mobile.service'
import { recordOrderPayment, retomarCobroDeValesAtorado } from '@/services/tpv/payment.tpv.service'
import { aTiempo, enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'
import { compuerta, hasta, ponerBoletoDeLotes, ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

/** Para parar una operación justo donde importa: el momento en que SU transacción lee el modo. */
type Pausa = ((tx: unknown) => Promise<void>) | null
const mockGancho: { alLeer: Pausa; yaLeido: Pausa; leyo: WeakSet<object> } = { alLeer: null, yaLeido: null, leyo: new WeakSet() }
jest.mock('@/services/inventory/modoDeLotes', () => {
  const real = jest.requireActual('@/services/inventory/modoDeLotes')
  return {
    ...real,
    modoDeLotesEnTx: async (tx: object, alRevisar?: boolean) => {
      if (mockGancho.alLeer) await mockGancho.alLeer(tx)
      mockGancho.leyo.add(tx)
      const modo = await real.modoDeLotesEnTx(tx, alRevisar)
      if (mockGancho.yaLeido) await mockGancho.yaLeido(tx)
      return modo
    },
  }
})

jest.setTimeout(60_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const txt = (v: Prisma.Decimal | null | undefined) => (v == null ? null : N(v).toFixed())
const DIA = 86_400_000

/** Una operación lista para correr: los insumos que se fotografían y lo que se cruza con la carga. */
type Escena = { insumos: string[]; correr: () => Promise<unknown> }
/** `tomaLotesAntes`: bloquea sus lotes antes de leer el modo. `sinMovimientos`: sólo le pone costo a algo, no mueve existencia. */
type Rasgos = { tomaLotesAntes?: true; sinMovimientos?: true }

/** La carga de otro proceso: escribe en la base y no le avisa a la memoria de éste. */
const DE_OTRO_PROCESO = INTERRUPTORES_DEL_BINARIO.map(i => ({ ...i, fijar: () => undefined }))

const pidDe = async (tx: Pick<Prisma.TransactionClient, '$queryRaw'>) =>
  Number((await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`)[0].pid)

describe('la carga del encendido cruzada con cada operación de lotes', () => {
  let orgId: string, venueId: string, otroVenueId: string, categoryId: string, staffId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: `Org cruces ${tag()}`, email: `cru-${tag()}@t.mx`, phone: '5555555555' } }))
      .id
    const venue = (nombre: string) =>
      prisma.venue.create({
        data: { organizationId: orgId, name: `${nombre} ${tag()}`, slug: `vcru-${tag()}`, status: 'ACTIVE', seatCapExempt: true },
      })
    venueId = (await venue('Cruces A')).id
    otroVenueId = (await venue('Cruces B')).id
    categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Cat', slug: `ccru-${tag()}` } })).id
    staffId = (await prisma.staff.create({ data: { email: `cru-${tag()}@example.test`, firstName: 'Prueba', lastName: 'Cruces' } })).id
    await prisma.staffVenue.create({ data: { staffId, venueId, role: 'MANAGER', active: true } })
    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    await prisma.venueFeature.createMany({
      data: [venueId, otroVenueId].map(v => ({ venueId: v, featureId: feature.id, monthlyPrice: 0 })),
    })
    // Para el vale: el aparato del área que lo emite y la caja que lo cobra.
    const area = await prisma.fulfillmentArea.create({ data: { venueId, name: `Cocina ${tag()}`, fulfillmentMode: 'HOLD_UNTIL_PAID' } })
    const aparato = { venueId, type: TerminalType.POS_ANDROID, status: TerminalStatus.ACTIVE }
    await prisma.terminal.createMany({
      data: [
        { ...aparato, name: 'Cocina', deviceUid: `area-${venueId}`, fulfillmentAreaId: area.id, canIssueAreaTickets: true },
        { ...aparato, name: 'Caja', deviceUid: `caja-${venueId}`, canCheckoutAreaTickets: true },
      ],
    })
    await prisma.venueAreaTicketSettings.create({
      data: { venueId, enabled: true, inventoryReservationMode: AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK },
    })
  })

  beforeEach(() => ponerModoDeLotes(null))
  afterEach(async () => {
    mockGancho.alLeer = null
    mockGancho.yaLeido = null
    jest.restoreAllMocks()
    await ponerModoDeLotes(null)
  })

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId || !otroVenueId || !staffId) return
    const venues = { in: [venueId, otroVenueId] }
    await prisma.interVenueTransfer.deleteMany({ where: { organizationId: orgId } })
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId: venues } })
    await prisma.inventoryWasteReport.deleteMany({ where: { venueId: venues } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId: venues } } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId: venues } })
    await prisma.areaTicketFulfillment.deleteMany({ where: { fulfillmentArea: { venueId } } })
    await prisma.areaTicketPaymentAttempt.deleteMany({ where: { checkoutSession: { venueId } } })
    await prisma.paymentAllocation.deleteMany({ where: { payment: { venueId } } })
    await prisma.payment.deleteMany({ where: { venueId: venues } })
    await prisma.areaTicketInventoryReservation.deleteMany({ where: { venueId } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId: venues } } })
    await prisma.areaTicket.deleteMany({ where: { venueId } })
    await prisma.areaTicketCheckoutSession.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId: venues } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
    await prisma.venueAreaTicketSettings.deleteMany({ where: { venueId } })
    await prisma.recipeLine.deleteMany({ where: { recipe: { product: { venueId: venues } } } })
    await prisma.recipe.deleteMany({ where: { product: { venueId: venues } } })
    await prisma.lowStockAlert.deleteMany({ where: { venueId: venues } })
    await prisma.stockCount.deleteMany({ where: { venueId: venues } })
    await prisma.stockBatch.deleteMany({ where: { venueId: venues } })
    await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: venues } } })
    await prisma.purchaseOrder.deleteMany({ where: { venueId: venues } })
    await prisma.supplier.deleteMany({ where: { venueId: venues } })
    await prisma.rawMaterial.deleteMany({ where: { venueId: venues } })
    await prisma.product.deleteMany({ where: { venueId: venues } })
    await prisma.menuCategory.deleteMany({ where: { venueId: venues } })
    await prisma.activityLog.deleteMany({ where: { venueId: venues } })
    await prisma.staffVenue.deleteMany({ where: { staffId } })
    await prisma.staff.deleteMany({ where: { id: staffId } })
    await prisma.venueFeature.deleteMany({ where: { venueId: venues } })
    await prisma.venue.deleteMany({ where: { id: venues } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // ── siembras ──────────────────────────────────────────────────────────────

  /** Insumo en KG con un lote de `kg` a $3.3333 el kilo (0 = sin lote): una salida de 1 kg cuesta $3.3333 apagado y $3.33 prendido. */
  async function insumo(kg: number, o: { venue?: string; vencido?: boolean; hechoAqui?: boolean } = {}) {
    const venue = o.venue ?? venueId
    const { id } = await prisma.rawMaterial.create({
      data: {
        venueId: venue,
        name: `Harina ${tag()}`,
        sku: `MP-${tag()}`,
        currentStock: N(kg),
        unit: Unit.KILOGRAM,
        unitType: UnitType.WEIGHT,
        minimumStock: N(0),
        reorderPoint: N(0),
        costPerUnit: N('3.3333'),
        avgCostPerUnit: N('3.3333'),
        producedInHouse: o.hechoAqui ?? false,
      },
    })
    if (kg === 0) return { rm: id, lote: '' }
    const lote = await prisma.stockBatch.create({
      data: {
        rawMaterialId: id,
        venueId: venue,
        batchNumber: `L-${tag()}`,
        initialQuantity: N(kg),
        remainingQuantity: N(kg),
        unit: Unit.KILOGRAM,
        costPerUnit: N('3.3333'),
        receivedDate: new Date(Date.now() - 2 * DIA),
        expirationDate: new Date(Date.now() + (o.vencido ? -1 : 30) * DIA),
        status: BatchStatus.ACTIVE,
      },
    })
    return { rm: id, lote: lote.id }
  }

  const ajustar = (rm: string, quantity: number) =>
    adjustStock(venueId, rm, { quantity, type: RawMaterialMovementType.ADJUSTMENT, reason: 'prueba' } as any, staffId)

  /** Un platillo que lleva 1 kg del insumo. */
  async function platillo(rm: string) {
    const { id } = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        name: `Pan ${tag()}`,
        sku: `SKU-${tag()}`,
        price: '100.00',
        trackInventory: true,
        inventoryMethod: 'RECIPE',
        recipe: { create: { totalCost: N(1), lines: { create: [{ rawMaterialId: rm, quantity: N(1), unit: Unit.KILOGRAM }] } } },
      },
    })
    return id
  }

  /** Una venta de ese platillo, con su vale de inventario listo para descontar. */
  async function venta(rm: string) {
    const productId = await platillo(rm)
    const order = await prisma.order.create({
      data: { venueId, orderNumber: `CRU-${tag()}`, subtotal: N(100), taxAmount: N(0), total: N(100) },
    })
    const item = await prisma.orderItem.create({
      data: { orderId: order.id, productId, quantity: 1, unitPrice: N(100), taxAmount: N(0), total: N(100) },
    })
    const vale = await prisma.$transaction(tx =>
      createSalePostingInTx(tx, {
        venueId,
        orderId: order.id,
        items: [{ id: item.id, productId, quantity: 1, modifiers: [] as any }],
      }),
    )
    return { orderId: order.id, itemId: item.id, productId, descontar: () => applySalePosting(vale.id) }
  }

  async function compra(rm: string) {
    const supplier = await prisma.supplier.create({ data: { venueId, name: `Proveedor ${tag()}` } })
    const po = await prisma.purchaseOrder.create({
      data: {
        venueId,
        supplierId: supplier.id,
        orderNumber: `PO-CRU-${tag()}`,
        status: PurchaseOrderStatus.CONFIRMED,
        orderDate: new Date(),
        subtotal: N(10),
        total: N(10),
        items: {
          create: {
            rawMaterialId: rm,
            quantityOrdered: N(3),
            quantityReceived: N(0),
            unit: Unit.KILOGRAM,
            unitPrice: N('3.3333'),
            total: N(10),
          },
        },
      },
      include: { items: true },
    })
    return { poId: po.id, renglon: po.items[0].id }
  }

  async function traslado(origen: string, destino: string, quantity: string) {
    const t = await createInterVenueTransfer(
      venueId,
      {
        mode: InterVenueTransferMode.PUSH,
        sourceVenueId: venueId,
        destinationVenueId: otroVenueId,
        items: [{ sourceRawMaterialId: origen, destinationRawMaterialId: destino, quantity }],
      },
      staffId,
    )
    const items = [{ itemId: t.items[0].id, quantity }]
    return { id: t.id, items, despachar: () => dispatchInterVenueTransfer(venueId, t.id, { idempotencyKey: randomUUID(), items }, staffId) }
  }

  /**
   * Un vale de un platillo de 1 kg, ya armado en la caja; devuelve su cobro en la terminal. El cierre del cobro es SERIALIZABLE y no se
   * repite solo: si choca, el dinero queda registrado y el barrido de cada minuto lo termina (`retomarCobroDeValesAtorado`).
   */
  async function vale(rm: string) {
    const k = tag()
    const productId = await platillo(rm)
    const emitido = await issueAreaTicket(venueId, {
      idempotencyKey: `vale-${k}`,
      deviceUid: `area-${venueId}`,
      staffId,
      lines: [{ clientLineId: `linea-${k}`, productId, quantity: '1' }],
    })
    const caja = { deviceUid: `caja-${venueId}`, staffId }
    const sesion = await createAreaTicketCheckout(venueId, { idempotencyKey: `sesion-${k}`, ...caja })
    await addTicketToCheckout(venueId, sesion.id, emitido.code, { idempotencyKey: `suma-${k}`, ...caja })
    const armada = await materializeAreaTicketCheckout(venueId, sesion.id, {
      idempotencyKey: `arma-${k}`,
      ...caja,
      source: 'AVOQADO_ANDROID',
      normalItems: [],
    })
    const orderId = armada.order!.id
    const cobro = {
      venueId,
      amount: Math.round(Number(armada.order!.total) * 100),
      tip: 0,
      status: 'COMPLETED',
      method: 'CASH',
      source: 'TPV',
      splitType: 'FULLPAYMENT',
      tpvId: `tpv-${venueId}`,
      staffId,
      paidProductsId: [],
      idempotencyKey: `cobro-${k}`,
      currency: 'MXN',
      isInternational: false,
    }
    return async () => {
      await recordOrderPayment(venueId, orderId, cobro as never, staffId)
      const { status } = await prisma.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: sesion.id }, select: { status: true } })
      if (status !== 'PAID') await retomarCobroDeValesAtorado(venueId, orderId)
      const fin = await prisma.areaTicketCheckoutSession.findUniqueOrThrow({ where: { id: sesion.id }, select: { status: true } })
      expect(fin.status).toBe('PAID')
    }
  }

  const OPERACIONES: Array<[string, () => Promise<Escena>, Rasgos?]> = [
    [
      'ajuste que quita',
      async () => {
        const { rm } = await insumo(3)
        return { insumos: [rm], correr: () => ajustar(rm, -1) }
      },
    ],
    [
      'ajuste que agrega',
      async () => {
        const { rm } = await insumo(3)
        return { insumos: [rm], correr: () => ajustar(rm, 1) }
      },
    ],
    [
      'merma',
      async () => {
        const { rm } = await insumo(3)
        const datos = { itemType: 'RAW_MATERIAL', itemId: rm, quantity: 1, unit: 'KILOGRAM', reasonCode: 'OTHER', note: 'Prueba' } as const
        return { insumos: [rm], correr: () => logWaste(venueId, staffId, { ...datos, idempotencyKey: randomUUID(), source: 'DASHBOARD' }) }
      },
    ],
    [
      'caducar un lote vencido',
      async () => {
        const { rm } = await insumo(3, { vencido: true })
        return { insumos: [rm], correr: () => markExpiredBatches(venueId) }
      },
    ],
    [
      'retener un lote',
      async () => {
        const { rm, lote } = await insumo(3)
        return { insumos: [rm], correr: () => quarantineBatch(venueId, lote, 'Empaque roto') }
      },
    ],
    [
      'liberar un lote retenido, con 2 kg ya vendidos sin lote',
      async () => {
        const { rm, lote } = await insumo(3)
        await quarantineBatch(venueId, lote, 'Empaque roto')
        await prisma.rawMaterial.update({ where: { id: rm }, data: { currentStock: N(-2) } })
        return { insumos: [rm], correr: () => releaseBatchFromQuarantine(venueId, lote, 'Certificado recibido') }
      },
    ],
    [
      'venta de un platillo',
      async () => {
        const { rm } = await insumo(3)
        const v = await venta(rm)
        return { insumos: [rm], correr: v.descontar }
      },
    ],
    [
      'venta sin existencia',
      async () => {
        const { rm } = await insumo(0)
        const v = await venta(rm)
        return { insumos: [rm], correr: v.descontar }
      },
    ],
    [
      'cancelación de una venta',
      async () => {
        const { rm } = await insumo(3)
        const v = await venta(rm)
        await v.descontar()
        return { insumos: [rm], correr: () => reverseSalePosting({ venueId, orderId: v.orderId, reason: 'prueba de cruces' }) }
      },
    ],
    [
      'reembolso que regresa al inventario',
      async () => {
        const { rm } = await insumo(3)
        const v = await venta(rm)
        await v.descontar()
        const reembolso = await prisma.payment.create({
          data: {
            venueId,
            orderId: v.orderId,
            amount: N(-100),
            tipAmount: 0,
            netAmount: N(-100),
            feePercentage: 0,
            feeAmount: 0,
            method: 'CASH',
            status: 'COMPLETED',
            type: 'REFUND',
          },
        })
        const regreso = await prisma.$transaction(tx =>
          anotarRegresoEnTx(tx, {
            venueId,
            orderId: v.orderId,
            refundPaymentId: reembolso.id,
            motivo: 'Devolución: regresa al inventario',
            reponer: [{ orderItemId: v.itemId, productId: v.productId, cantidad: 1 }],
            noReponer: [],
          }),
        )
        await applyCustomerReturnPosting(regreso.postingId!, staffId)
        const datos = { venueId, orderId: v.orderId, items: regreso.recetas, refundPaymentId: reembolso.id, staffId }
        return { insumos: [rm], correr: () => restockOrderItems(datos) }
      },
    ],
    [
      'salida de un traslado',
      async () => {
        const [origen, destino] = [await insumo(3), await insumo(0, { venue: otroVenueId })]
        const t = await traslado(origen.rm, destino.rm, '1')
        return { insumos: [origen.rm, destino.rm], correr: t.despachar }
      },
    ],
    [
      'recepción de un traslado',
      async () => {
        const [origen, destino] = [await insumo(3), await insumo(0, { venue: otroVenueId })]
        const t = await traslado(origen.rm, destino.rm, '1')
        await t.despachar()
        const correr = () => receiveInterVenueTransfer(otroVenueId, t.id, { idempotencyKey: randomUUID(), items: t.items }, staffId)
        return { insumos: [origen.rm, destino.rm], correr }
      },
    ],
    [
      'diferencia de un traslado',
      async () => {
        const [origen, destino] = [await insumo(3), await insumo(0, { venue: otroVenueId })]
        const t = await traslado(origen.rm, destino.rm, '1')
        await t.despachar()
        const items = t.items.map(i => ({ ...i, reason: InterVenueTransferVarianceReason.LOST_IN_TRANSIT }))
        const correr = () => resolveInterVenueTransferVariance(otroVenueId, t.id, { idempotencyKey: randomUUID(), items }, staffId)
        return { insumos: [origen.rm, destino.rm], correr }
      },
      { sinMovimientos: true },
    ],
    [
      'recepción de una compra',
      async () => {
        const { rm } = await insumo(3)
        const { poId, renglon } = await compra(rm)
        const datos = { receivedDate: new Date().toISOString(), items: [{ purchaseOrderItemId: renglon, quantityReceived: 3 }] } as any
        return { insumos: [rm], correr: () => receivePurchaseOrder(venueId, poId, datos, staffId) }
      },
    ],
    [
      'recepción de una compra en el POS',
      async () => {
        const { rm } = await insumo(3)
        const { poId, renglon } = await compra(rm)
        return { insumos: [rm], correr: () => receiveStock(poId, venueId, [{ itemId: renglon, receivedQuantity: 3 }], staffId) }
      },
    ],
    [
      '«recibir todo» de una compra',
      async () => {
        const { rm } = await insumo(3)
        const { poId } = await compra(rm)
        return { insumos: [rm], correr: () => receiveAllItems(venueId, poId, {} as any, staffId) }
      },
    ],
    [
      'compra ya recibida que se marca «no llegó»',
      async () => {
        const { rm } = await insumo(3)
        const { poId } = await compra(rm)
        await receiveAllItems(venueId, poId, {} as any, staffId)
        return { insumos: [rm], correr: () => receiveNoItems(venueId, poId, {} as any, staffId) }
      },
    ],
    [
      'corrección de una compra que baja',
      async () => {
        const { rm } = await insumo(0)
        const { poId, renglon } = await compra(rm)
        const poner = (quantityReceived: number) =>
          updatePurchaseOrderItemStatus(
            venueId,
            poId,
            renglon,
            { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived },
            staffId,
          )
        await poner(3)
        return { insumos: [rm], correr: () => poner(2) }
      },
    ],
    [
      'producción',
      async () => {
        const { rm } = await insumo(3, { hechoAqui: true })
        const datos = { idempotencyKey: `prod-${tag()}`, items: [{ rawMaterialId: rm, quantity: 1 }] }
        return { insumos: [rm], correr: () => registrarProduccion(venueId, staffId, datos) }
      },
    ],
    [
      'deshacer una producción',
      async () => {
        const { rm } = await insumo(3, { hechoAqui: true })
        const hecha = await registrarProduccion(venueId, staffId, {
          idempotencyKey: `prod-${tag()}`,
          items: [{ rawMaterialId: rm, quantity: 1 }],
        })
        return { insumos: [rm], correr: () => deshacerProduccion(venueId, staffId, hecha.runId) }
      },
    ],
    [
      'cobro de un vale en la terminal',
      async () => {
        const { rm } = await insumo(3)
        return { insumos: [rm], correr: await vale(rm) }
      },
      { tomaLotesAntes: true },
    ],
    [
      'conteo del POS que quita',
      async () => {
        const { rm } = await insumo(3)
        const conteo = await createStockCount(venueId, staffId, 'CYCLE', [], true, [rm])
        await updateStockCount(conteo.id, venueId, [{ id: conteo.items[0].id, counted: 2 }])
        return { insumos: [rm], correr: () => confirmStockCount(conteo.id, venueId, staffId) }
      },
    ],
    [
      'alta de un insumo con existencia',
      async () => {
        const insumos: string[] = []
        const datos = {
          name: `Alta ${tag()}`,
          sku: `ALTA-${tag()}`,
          unit: Unit.PIECE,
          category: RawMaterialCategory.OTHER,
          currentStock: 7,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: 1.235,
          perishable: false,
        } as any
        return { insumos, correr: async () => insumos.push((await createRawMaterial(venueId, datos)).id) }
      },
    ],
  ]

  // ── la foto y la carga ────────────────────────────────────────────────────

  /** Todo lo que guardan los insumos: existencia, lotes y movimientos, en el orden en que nacieron. */
  async function foto(insumos: string[]) {
    return Promise.all(
      insumos.map(async id => {
        const rm = await prisma.rawMaterial.findUniqueOrThrow({ where: { id }, select: { currentStock: true } })
        const lotes = await prisma.stockBatch.findMany({
          where: { rawMaterialId: id },
          select: { remainingQuantity: true, remainingValue: true, status: true, costPerUnit: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 10,
        })
        const movimientos = await prisma.rawMaterialMovement.findMany({
          where: { rawMaterialId: id },
          select: { type: true, quantity: true, costImpact: true, cogsCredit: true, batchId: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          take: 20,
        })
        // Lo despachado hacia otra sucursal y lo que se perdió en el camino: también valen dinero.
        const despachos = await prisma.interVenueTransferAllocation.findMany({
          where: { sourceBatch: { rawMaterialId: id } },
          select: {
            quantityDispatched: true,
            quantityReceived: true,
            valueDispatched: true,
            item: { select: { varianceLines: { select: { quantity: true, costImpact: true }, take: 5 } } },
          },
          take: 5,
        })
        return {
          despachos: despachos.map(d => [
            txt(d.quantityDispatched),
            txt(d.quantityReceived),
            txt(d.valueDispatched),
            d.item.varianceLines.map(v => [txt(v.quantity), txt(v.costImpact)]),
          ]),
          existencia: txt(rm.currentStock),
          lotes: lotes.map(l => [txt(l.remainingQuantity), txt(l.remainingValue), l.status, txt(l.costPerUnit)]),
          movimientos: movimientos.map(m => [
            m.type,
            txt(m.quantity),
            txt(m.costImpact),
            txt(m.cogsCredit),
            m.batchId ? 'lote' : 'sin lote',
          ]),
        }
      }),
    )
  }

  const cargar = async (antesDeConfirmar?: (tx: Prisma.TransactionClient) => Promise<void>): Promise<void> => {
    await ponerBoletoDeLotes('5 minutes')
    expect(await cargarSiYaEsHora(prisma, { interruptores: DE_OTRO_PROCESO, antesDeConfirmar })).toBe(true)
  }

  const idsDe = async (insumos: string[]) =>
    new Set(
      (await prisma.rawMaterialMovement.findMany({ where: { rawMaterialId: { in: insumos } }, select: { id: true }, take: 50 })).map(
        m => m.id,
      ),
    )

  /** Los movimientos que escribió la operación, por la regla con que se decide si su venta es de antes de la carga. */
  async function ladoDeLaCarga(insumos: string[], habia: Set<string>) {
    const [{ loadedAt }] = await prisma.$queryRaw<Array<{ loadedAt: Date }>>`SELECT "loadedAt" FROM "ValuationSwitch" WHERE id = 'lotes'`
    const suyos = await prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: { in: insumos }, id: { notIn: [...habia] } },
      select: { createdAt: true },
      take: 50,
    })
    return [...new Set(suyos.map(m => (m.createdAt < loadedAt ? 'de antes' : 'nueva')))]
  }

  /** La operación y después la carga, sin cruzarse. */
  async function primeroLaOperacion(sembrar: () => Promise<Escena>) {
    const e = await sembrar()
    await e.correr()
    await cargar()
    const f = await foto(e.insumos)
    await ponerModoDeLotes(null)
    return f
  }
  /** La carga y después la operación, sin cruzarse. */
  async function primeroLaCarga(sembrar: () => Promise<Escena>) {
    const e = await sembrar()
    await cargar()
    await e.correr()
    const f = await foto(e.insumos)
    await ponerModoDeLotes(null)
    return f
  }

  /** Con `pid` abierto y sin soltar nada: la carga lo espera, se rinde sin él, y no cargó. */
  async function laCargaSeRinde(pid: number) {
    const esperando = (ms: number) => esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /LOCK TABLE "ValuationSwitch"/, ms })
    expect(await esperando(5_000)).not.toBeNull()
    expect(await hasta(async () => (await esperando(1)) === null, 2_000)).toBe(true)
    const [{ loadedAt }] = await prisma.$queryRaw<Array<{ loadedAt: Date | null }>>`
      SELECT "loadedAt" FROM "ValuationSwitch" WHERE id = 'lotes'`
    expect(loadedAt).toBeNull()
  }

  // ── los cuatro cruces ───────────────────────────────────────────────────────

  describe.each(OPERACIONES)('%s', (_nombre, sembrar, rasgos = {}) => {
    it('a · ya movió sus lotes y no ha confirmado: la carga se rinde, vuelve sola y queda como «primero la operación»', async () => {
      const esperado = await primeroLaOperacion(sembrar)
      const e = await sembrar()
      const habia = await idsDe(e.insumos)

      // La transacción que leyó el modo se queda esperando antes de confirmar, con todos sus candados.
      let llego!: (pid: number) => void
      const pid = new Promise<number>(r => (llego = r))
      const seguir = compuerta()
      const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
      const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((cuerpo: unknown, opciones?: object) => {
        if (typeof cuerpo !== 'function') return original(cuerpo, opciones)
        return original(
          async (tx: Prisma.TransactionClient) => {
            const r = await cuerpo(tx)
            if (mockGancho.leyo.has(tx)) {
              llego(await pidDe(tx))
              await seguir.promesa
            }
            return r
          },
          { ...opciones, timeout: 30_000 },
        )
      }) as never)
      const operacion = enEspera(e.correr())
      let carga: Promise<void> | undefined
      try {
        const suyo = await aTiempo(pid, 10_000, 'la operación no llegó a confirmar')
        espia.mockRestore()
        carga = enEspera(cargar())
        await laCargaSeRinde(suyo)
      } finally {
        seguir.abrir()
      }
      await operacion
      await carga

      expect(await foto(e.insumos)).toEqual(esperado)
      expect(await ladoDeLaCarga(e.insumos, habia)).toEqual(rasgos.sinMovimientos ? [] : ['de antes'])
    })

    it('b · la carga ya calculó y no ha confirmado: la operación la espera y queda como «primero la carga»', async () => {
      const esperado = await primeroLaCarga(sembrar)
      const e = await sembrar()
      const habia = await idsDe(e.insumos)

      let llego!: (pid: number) => void
      const pid = new Promise<number>(r => (llego = r))
      const seguir = compuerta()
      const carga = enEspera(
        cargar(async tx => {
          llego(await pidDe(tx))
          await seguir.promesa
        }),
      )
      const suyo = await aTiempo(pid, 10_000, 'la carga no llegó a calcular')
      const operacion = enEspera(e.correr())
      try {
        const espera = await esperarBloqueado(prisma, { bloqueadoPor: [suyo], consulta: /ValuationSwitch|StockBatch/, ms: 5_000 })
        expect(espera).not.toBeNull()
      } finally {
        seguir.abrir()
      }
      await carga
      await operacion

      expect(await foto(e.insumos)).toEqual(esperado)
      expect(await ladoDeLaCarga(e.insumos, habia)).toEqual(rasgos.sinMovimientos ? [] : ['nueva'])
    })

    it('c · empezó y todavía no lee el modo: la carga pasa y queda como «primero la carga» (o se rinde, si ya tomó lotes)', async () => {
      const esperado = await (rasgos.tomaLotesAntes ? primeroLaOperacion : primeroLaCarga)(sembrar)
      const e = await sembrar()
      const habia = await idsDe(e.insumos)

      let llego!: (pid: number) => void
      const pid = new Promise<number>(r => (llego = r))
      const seguir = compuerta()
      mockGancho.alLeer = async tx => {
        if (tx === prisma) return // la revisión de antes de la transacción: aquí importa la de adentro
        mockGancho.alLeer = null
        llego(await pidDe(tx as Prisma.TransactionClient))
        await seguir.promesa
      }
      const operacion = enEspera(e.correr())
      let carga: Promise<void> | undefined
      try {
        const suyo = await aTiempo(pid, 10_000, 'la operación no llegó a leer el modo en su transacción')
        carga = enEspera(cargar())
        if (rasgos.tomaLotesAntes) await laCargaSeRinde(suyo)
        else await aTiempo(carga, 4_000, 'la carga esperó a una operación que todavía no leía el modo')
      } finally {
        seguir.abrir()
      }
      await operacion
      await carga

      expect(await foto(e.insumos)).toEqual(esperado)
      expect(await ladoDeLaCarga(e.insumos, habia)).toEqual(rasgos.sinMovimientos ? [] : [rasgos.tomaLotesAntes ? 'de antes' : 'nueva'])
    })

    it('d · ya leyó el modo y todavía no toca sus lotes: la carga se rinde, vuelve sola y queda como «primero la operación»', async () => {
      const esperado = await primeroLaOperacion(sembrar)
      const e = await sembrar()
      const habia = await idsDe(e.insumos)

      let llego!: (pid: number) => void
      const pid = new Promise<number>(r => (llego = r))
      const seguir = compuerta()
      mockGancho.yaLeido = async tx => {
        if (tx === prisma) return
        mockGancho.yaLeido = null
        llego(await pidDe(tx as Prisma.TransactionClient))
        await seguir.promesa
      }
      const operacion = enEspera(e.correr())
      let carga: Promise<void> | undefined
      try {
        const suyo = await aTiempo(pid, 10_000, 'la operación no llegó a leer el modo en su transacción')
        carga = enEspera(cargar())
        await laCargaSeRinde(suyo)
      } finally {
        seguir.abrir()
      }
      await operacion
      await carga

      expect(await foto(e.insumos)).toEqual(esperado)
      expect(await ladoDeLaCarga(e.insumos, habia)).toEqual(rasgos.sinMovimientos ? [] : ['de antes'])
    })
  })

  // ── lo capturado se revisó con el modo viejo ──────────────────────────────

  it.each([
    [
      'ajuste del panel',
      async () => {
        const { rm } = await insumo(3)
        const datos = { quantity: -1.0004, type: RawMaterialMovementType.ADJUSTMENT, reason: 'Ajuste' } as any
        return { insumos: [rm], correr: () => adjustStock(venueId, rm, datos, staffId) }
      },
    ],
    [
      'recepción del panel',
      async () => {
        const { rm } = await insumo(3)
        const { poId, renglon } = await compra(rm)
        const datos = { receivedDate: new Date().toISOString(), items: [{ purchaseOrderItemId: renglon, quantityReceived: 1.0004 }] } as any
        return { insumos: [rm], correr: () => receivePurchaseOrder(venueId, poId, datos, staffId) }
      },
    ],
    [
      'recepción del POS',
      async () => {
        const { rm } = await insumo(3)
        const { poId, renglon } = await compra(rm)
        return { insumos: [rm], correr: () => receiveStock(poId, venueId, [{ itemId: renglon, receivedQuantity: 1.0004 }], staffId) }
      },
    ],
  ] as Array<[string, () => Promise<Escena>]>)(
    '🔴 %s con 4 decimales, revisado apagado y la carga entra antes de su transacción: se revisa otra vez y se rechaza igual que prendido, sin escribir nada',
    async (_nombre, sembrar) => {
      const e = await sembrar()
      const antes = (await foto(e.insumos)).map(f => [f.existencia, f.movimientos])
      // La primera lectura es la revisión (fuera de la transacción); la carga entra entre ella y la de adentro.
      mockGancho.alLeer = async tx => {
        if (tx === prisma) return
        mockGancho.alLeer = null
        await cargar()
      }
      await expect(e.correr()).rejects.toMatchObject({ statusCode: 400 })
      expect(mockGancho.alLeer).toBeNull() // sí llegó a su transacción, y ahí entró la carga
      expect((await foto(e.insumos)).map(f => [f.existencia, f.movimientos])).toEqual(antes)
    },
  )
})
