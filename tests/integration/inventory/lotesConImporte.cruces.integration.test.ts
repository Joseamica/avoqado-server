/**
 * «Lotes con importe», F1b (hz:77bc0e80:D41) — la carga del encendido cruzada con CADA operación que mueve lotes, con los servicios
 * reales y contra PostgreSQL real.
 *
 * La carga corre con el servidor vivo, así que puede caer en medio de cualquier operación. Lo que se exige es que dé lo mismo que haber
 * pasado una después de la otra, sin descuadrar, sin interbloqueo y sin que la operación falle:
 *
 *  a. La operación ya movió sus lotes y no ha confirmado: la carga la ESPERA, y queda igual que «operación apagada y después la carga».
 *  b. La carga ya calculó y no ha confirmado: la operación la ESPERA, y queda igual que «la carga y después la operación prendida».
 *  c. La operación ya empezó su transacción y todavía no lee el modo: la carga pasa SIN esperarla (no tiene tomado ningún lote; si lo
 *     tuviera, se trabarían) y la operación queda igual que en b.
 *
 * «Igual» es la foto completa: cada lote (cantidad, importe, estado y costo que se muestra) y cada movimiento (tipo, cantidad, costo y
 * crédito), contra la misma operación sin cruce. Los importes de cada operación se comprueban en sus propias pruebas.
 *
 * El vale por área no está: sembrar su cobro cuesta más que lo que añade, y lee el modo con la misma función al empezar.
 */
import { randomUUID } from 'node:crypto'
import {
  BatchStatus,
  FeatureCategory,
  InterVenueTransferMode,
  InterVenueTransferVarianceReason,
  Prisma,
  PurchaseOrderItemStatus,
  PurchaseOrderStatus,
  RawMaterialCategory,
  RawMaterialMovementType,
  Unit,
  UnitType,
} from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { markExpiredBatches, quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
import { adjustStock, createRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { receivePurchaseOrder, updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { restockOrderItems } from '@/services/dashboard/inventoryRestock.service'
import { logWaste } from '@/services/shared/inventoryWaste.service'
import { confirmStockCount, createStockCount, updateStockCount } from '@/services/mobile/inventory.mobile.service'
import {
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
  resolveInterVenueTransferVariance,
} from '@/services/dashboard/interVenueTransfer.service'
import { cargarSiYaEsHora } from '@/services/inventory/cargaDelEncendido'
import { applyCustomerReturnPosting, applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { registrarProduccion } from '@/services/inventory/produccion.service'
import { anotarRegresoEnTx } from '@/services/inventory/reponerLoQueFalta'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { aTiempo, enEspera } from '@tests/__helpers__/candadosDePostgres'
import { alguienEspera, compuerta, hasta, ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

/** Para parar una operación justo donde importa: el momento en que SU transacción lee el modo. */
const mockGancho: { alLeer: ((tx: unknown) => Promise<void>) | null; leyo: WeakSet<object> } = { alLeer: null, leyo: new WeakSet() }
jest.mock('@/services/inventory/modoDeLotes', () => {
  const real = jest.requireActual('@/services/inventory/modoDeLotes')
  return {
    modoDeLotesEnTx: async (tx: object) => {
      if (mockGancho.alLeer) await mockGancho.alLeer(tx)
      mockGancho.leyo.add(tx)
      return real.modoDeLotesEnTx(tx)
    },
  }
})

jest.setTimeout(60_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const txt = (v: Prisma.Decimal | null | undefined) => (v == null ? null : N(v).toFixed())
const DIA = 86_400_000

/** Una operación lista para correr: los insumos que se fotografían y lo que se cruza con la carga. */
type Escena = { insumos: string[]; correr: () => Promise<unknown> }

describe('la carga del encendido cruzada con cada operación de lotes', () => {
  let orgId: string, venueId: string, otroVenueId: string, categoryId: string, staffId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  beforeAll(async () => {
    orgId = (await prisma.organization.create({ data: { name: `Org cruces ${tag()}`, email: `cru-${tag()}@t.mx`, phone: '5555555555' } }))
      .id
    const venue = (nombre: string) =>
      prisma.venue.create({ data: { organizationId: orgId, name: `${nombre} ${tag()}`, slug: `vcru-${tag()}`, status: 'ACTIVE' } })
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
  })

  beforeEach(() => ponerModoDeLotes(null))
  afterEach(async () => {
    mockGancho.alLeer = null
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
    await prisma.payment.deleteMany({ where: { venueId: venues } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId: venues } } })
    await prisma.order.deleteMany({ where: { venueId: venues } })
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

  /** Una venta de un platillo que lleva 1 kg del insumo, con su vale listo para descontar. */
  async function venta(rm: string) {
    const producto = await prisma.product.create({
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
    const order = await prisma.order.create({
      data: { venueId, orderNumber: `CRU-${tag()}`, subtotal: N(100), taxAmount: N(0), total: N(100) },
    })
    const item = await prisma.orderItem.create({
      data: { orderId: order.id, productId: producto.id, quantity: 1, unitPrice: N(100), taxAmount: N(0), total: N(100) },
    })
    const vale = await prisma.$transaction(tx =>
      createSalePostingInTx(tx, {
        venueId,
        orderId: order.id,
        items: [{ id: item.id, productId: producto.id, quantity: 1, modifiers: [] as any }],
      }),
    )
    return { orderId: order.id, itemId: item.id, productId: producto.id, descontar: () => applySalePosting(vale.id) }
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

  const OPERACIONES: Array<[string, () => Promise<Escena>]> = [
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
        return {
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

  async function cargar(antesDeConfirmar?: () => Promise<void>): Promise<void> {
    await prisma.$executeRaw`UPDATE "ValuationSwitch" SET "boletoHasta" = clock_timestamp() + interval '5 minutes' WHERE id = 'lotes'`
    expect(await cargarSiYaEsHora(prisma, { antesDeConfirmar })).toBe(true)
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

  // ── los tres cruces ───────────────────────────────────────────────────────

  describe.each(OPERACIONES)('%s', (_nombre, sembrar) => {
    it('a · ya movió sus lotes y no ha confirmado: la carga la espera y queda como «primero la operación»', async () => {
      const esperado = await primeroLaOperacion(sembrar)
      const e = await sembrar()

      // La transacción que leyó el modo se queda esperando antes de confirmar, con todos sus candados.
      const [llego, seguir] = [compuerta(), compuerta()]
      const original = prisma.$transaction.bind(prisma) as (...a: unknown[]) => Promise<unknown>
      const espia = jest.spyOn(prisma, '$transaction').mockImplementation(((cuerpo: unknown, opciones?: object) => {
        if (typeof cuerpo !== 'function') return original(cuerpo, opciones)
        return original(
          async (tx: object) => {
            const r = await cuerpo(tx)
            if (mockGancho.leyo.has(tx)) {
              llego.abrir()
              await seguir.promesa
            }
            return r
          },
          { ...opciones, timeout: 30_000 },
        )
      }) as never)
      const operacion = enEspera(e.correr())
      await aTiempo(llego.promesa, 10_000, 'la operación no llegó a confirmar')
      espia.mockRestore()
      const carga = enEspera(cargar())
      try {
        expect(await hasta(alguienEspera, 5_000)).toBe(true)
      } finally {
        seguir.abrir()
      }
      await operacion
      await carga

      expect(await foto(e.insumos)).toEqual(esperado)
    })

    it('b · la carga ya calculó y no ha confirmado: la operación la espera y queda como «primero la carga»', async () => {
      const esperado = await primeroLaCarga(sembrar)
      const e = await sembrar()

      const [cargo, seguir] = [compuerta(), compuerta()]
      const carga = enEspera(
        cargar(async () => {
          cargo.abrir()
          await seguir.promesa
        }),
      )
      await aTiempo(cargo.promesa, 10_000, 'la carga no llegó a calcular')
      const operacion = enEspera(e.correr())
      try {
        expect(await hasta(alguienEspera, 5_000)).toBe(true)
      } finally {
        seguir.abrir()
      }
      await carga
      await operacion

      expect(await foto(e.insumos)).toEqual(esperado)
    })

    it('c · empezó y todavía no lee el modo: la carga pasa sin esperarla y queda como «primero la carga»', async () => {
      const esperado = await primeroLaCarga(sembrar)
      const e = await sembrar()

      const [llego, seguir] = [compuerta(), compuerta()]
      mockGancho.alLeer = async tx => {
        if (tx === prisma) return // la revisión de antes de la transacción: aquí importa la de adentro
        mockGancho.alLeer = null
        llego.abrir()
        await seguir.promesa
      }
      const operacion = enEspera(e.correr())
      await aTiempo(llego.promesa, 10_000, 'la operación no llegó a leer el modo en su transacción')
      try {
        await aTiempo(cargar(), 4_000, 'la carga esperó a una operación que todavía no leía el modo: se trabarían')
      } finally {
        seguir.abrir()
      }
      await operacion

      expect(await foto(e.insumos)).toEqual(esperado)
    })
  })
})
