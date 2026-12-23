/**
 * «Lotes con importe», F1, T6 y T6a (hz:77bc0e80:D41) — las compras contra PostgreSQL real: la tarifa del renglón (R3), la marca
 * `valuedAtLineRate` y la cantidad de cada entrega del POST `/receive` (la meta acumulada menos lo que traen los lotes).
 *
 * Prendido, cada caso revisa I1 por renglón (lo que guardan sus lotes en venta + lo que pagó deuda = la suma de su Historial) e I3
 * con las cifras EXACTAS del plan (t5). Apagado, las cifras de hoy: el lote nace nulo y la marca no se escribe.
 *
 * Los cuatro caminos: el POST `/receive` (`receivePurchaseOrder`), «Recibir» del renglón (`updatePurchaseOrderItemStatus`), «Recibir
 * todo» (`receiveAllItems`) y el móvil (`receiveStock`, también «Recibir artículo» del panel con `permitirBorrador`); y la factura XML,
 * que recibe por el mismo núcleo. Los renglones «de antes de F1b» se siembran directo en la base (ajuste 2).
 */
import { BatchStatus, Prisma, PurchaseOrderItemStatus, PurchaseOrderStatus, RawMaterialMovementType, Unit, UnitType } from '@prisma/client'
import { randomUUID } from 'node:crypto'

import prisma from '@/utils/prismaClient'
import { receiveStock } from '@/services/mobile/purchase-order.mobile.service'
import {
  receiveAllItems,
  receiveNoItems,
  receivePurchaseOrder,
  updatePurchaseOrderItemStatus,
} from '@/services/dashboard/purchaseOrder.service'
import { confirmSupplierInvoiceInventory, previewSupplierInvoiceInventory } from '@/services/dashboard/supplierInvoiceInventory.service'
import { approvePurchaseOrder } from '@/services/dashboard/purchaseOrderWorkflow.service'
import { centavos, repartirEntrada } from '@/services/inventory/importeDelLote'
import { adjustStock } from '@/services/dashboard/rawMaterial.service'
import { aTiempo, esperarBloqueado } from '../../__helpers__/candadosDePostgres'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

jest.setTimeout(90_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const pesos = (v: Prisma.Decimal.Value | null | undefined) => (v == null ? null : N(v).toFixed(2))
const cant = (v: Prisma.Decimal.Value) => N(v).toFixed(3)
const prender = () => ponerModoDeLotes(new Date())
const errorDe = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e as { statusCode?: number; message?: string },
  )

const PESO: Unit[] = [Unit.KILOGRAM, Unit.GRAM, Unit.MILLIGRAM, Unit.POUND]

describe('lotes con importe · compras con la tarifa del renglón (T6, T6a)', () => {
  const orgIds: string[] = []
  const venueIds: string[] = []
  const staffIds: string[] = []
  let staffId: string

  beforeAll(async () => {
    const s = randomUUID()
    staffId = (await prisma.staff.create({ data: { email: `compras-${s}@example.test`, firstName: 'Prueba', lastName: 'Compras' } })).id
    staffIds.push(staffId)
  })

  afterEach(() => ponerModoDeLotes(null))

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro vacío de `in` sólo si la lista existe.
    if (venueIds.length > 0) {
      await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.stockBatch.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.purchaseOrderInvoiceLine.deleteMany({ where: { invoice: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrderInvoice.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.supplierItemCode.deleteMany({ where: { supplier: { venueId: { in: venueIds } } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.lowStockAlert.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (orgIds.length > 0) {
      await prisma.idempotencyRequest.deleteMany({ where: { organizationId: { in: orgIds } } })
      await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    }
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
  })

  // ── fixtures ──────────────────────────────────────────────────────────────

  type Renglon = {
    unidad: Unit
    pedido: string
    precio: string
    total: string
    /** Lo recibido ANTES de F1b, sembrado directo (ajuste 2). */
    recibido?: string
    estado?: PurchaseOrderItemStatus
  }

  /** Una sucursal con un insumo (y otro para un segundo renglón) y una orden con sus renglones; el primero es del insumo principal. */
  async function escena(o: { insumo: Unit; renglones: Renglon[]; estado?: PurchaseOrderStatus; saldo?: string; impuesto?: string }) {
    const s = randomUUID().slice(0, 12)
    const org = await prisma.organization.create({
      data: { name: `Org compras ${s}`, email: `compras-${s}@avoqado.test`, phone: '5550000000' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `Compras ${s}`, slug: `compras-${s}`, status: 'ACTIVE' },
    })
    venueIds.push(venue.id)
    const insumo = (nombre: string, saldo = '0') =>
      prisma.rawMaterial.create({
        data: {
          venueId: venue.id,
          name: `${nombre} ${s}`,
          sku: `${nombre}-${s}`,
          currentStock: N(saldo),
          unit: o.insumo,
          unitType: PESO.includes(o.insumo) ? UnitType.WEIGHT : UnitType.COUNT,
          minimumStock: N(0),
          reorderPoint: N(0),
          costPerUnit: N(10),
          avgCostPerUnit: N(10),
        },
      })
    const principal = await insumo('Principal', o.saldo)
    const otro = o.renglones.length > 1 ? await insumo('Otro') : null
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${s}` } })
    const suma = o.renglones.reduce((a, r) => a.add(r.total), N(0))
    const oc = await prisma.purchaseOrder.create({
      data: {
        venueId: venue.id,
        supplierId: supplier.id,
        orderNumber: `OC-${s}`,
        status: o.estado ?? PurchaseOrderStatus.CONFIRMED,
        orderDate: new Date(),
        subtotal: suma,
        taxAmount: N(o.impuesto ?? 0),
        total: suma.add(o.impuesto ?? 0),
      },
    })
    const ids: string[] = []
    for (const [i, r] of o.renglones.entries()) {
      const fila = await prisma.purchaseOrderItem.create({
        data: {
          purchaseOrderId: oc.id,
          rawMaterialId: i === 0 ? principal.id : otro!.id,
          quantityOrdered: N(r.pedido),
          quantityReceived: N(r.recibido ?? 0),
          receiveStatus: r.estado ?? (r.recibido ? PurchaseOrderItemStatus.RECEIVED : PurchaseOrderItemStatus.PENDING),
          unit: r.unidad,
          unitPrice: N(r.precio),
          total: N(r.total),
        },
      })
      ids.push(fila.id)
    }
    return { orgId: org.id, venueId: venue.id, mpId: principal.id, poId: oc.id, renglon: ids[0], renglones: ids }
  }
  type Escena = Awaited<ReturnType<typeof escena>>

  const post = (e: Escena, cantidad: number, renglon = e.renglon) =>
    receivePurchaseOrder(
      e.venueId,
      e.poId,
      { receivedDate: new Date().toISOString(), items: [{ purchaseOrderItemId: renglon, quantityReceived: cantidad }] } as any,
      staffId,
    )
  const corregir = (e: Escena, cantidad: number, estado: PurchaseOrderItemStatus = PurchaseOrderItemStatus.RECEIVED) =>
    updatePurchaseOrderItemStatus(e.venueId, e.poId, e.renglon, { receiveStatus: estado, quantityReceived: cantidad } as any, staffId)
  const movil = (e: Escena, cantidad: number, llave?: string, opciones?: { permitirBorrador?: boolean }) =>
    receiveStock(e.poId, e.venueId, [{ itemId: e.renglon, receivedQuantity: cantidad }], staffId, llave, opciones)

  /** Los lotes del renglón, en el orden en que nacieron (`remainingValue` se pide explícito: el `omit` global lo esconde). */
  const lotes = (renglon: string) =>
    prisma.stockBatch.findMany({
      where: { purchaseOrderItemId: renglon },
      select: { id: true, initialQuantity: true, remainingQuantity: true, remainingValue: true, costPerUnit: true, status: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 50,
    })
  /** El Historial de la orden para el insumo: cada movimiento con su importe, en orden. */
  const historial = (e: Escena) =>
    prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId: e.mpId, reference: e.poId },
      select: { type: true, quantity: true, costImpact: true, batchId: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 50,
    })
  const marca = async (renglon: string) =>
    (await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: renglon }, select: { valuedAtLineRate: true } })).valuedAtLineRate
  const recibido = async (renglon: string) =>
    (await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: renglon }, select: { quantityReceived: true } })).quantityReceived
  const saldo = async (mpId: string) => cant((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: mpId } })).currentStock)

  /** Lo que el renglón tiene EN VENTA (I1: ACTIVE o DEPLETED; retenido o caducado, 0). */
  const enVenta = async (renglon: string) =>
    (await lotes(renglon))
      .filter(l => l.status === BatchStatus.ACTIVE || l.status === BatchStatus.DEPLETED)
      .reduce((a, l) => a.add(l.remainingValue ?? 0), N(0))

  /** I1 por renglón, sin deuda ni ventas de por medio: lo que guardan sus lotes en venta = la suma de su Historial, al centavo. */
  async function cuadraI1(e: Escena) {
    const suma = (await historial(e)).reduce((a, m) => a.add(m.costImpact ?? 0), N(0))
    expect(pesos(await enVenta(e.renglon))).toBe(suma.toFixed(2))
    for (const l of await lotes(e.renglon)) expect(N(l.remainingValue ?? 0).isNegative()).toBe(false)
  }

  /** I1 del insumo, con las salidas: lo que guardan todos sus lotes en venta = la suma de TODO su Historial (compras y salidas). */
  async function cuadraI1DelInsumo(mpId: string) {
    const todos = await prisma.stockBatch.findMany({
      where: { rawMaterialId: mpId },
      select: { status: true, remainingQuantity: true, remainingValue: true },
      take: 50,
    })
    const movs = await prisma.rawMaterialMovement.findMany({ where: { rawMaterialId: mpId }, select: { costImpact: true }, take: 50 })
    const guardado = todos
      .filter(l => l.status === BatchStatus.ACTIVE || l.status === BatchStatus.DEPLETED)
      .reduce((a, l) => a.add(l.remainingValue ?? 0), N(0))
    expect(guardado.toFixed(2)).toBe(movs.reduce((a, m) => a.add(m.costImpact ?? 0), N(0)).toFixed(2))
    for (const l of todos) {
      expect(N(l.remainingQuantity).isNegative()).toBe(false)
      expect(N(l.remainingValue ?? 0).isNegative()).toBe(false)
    }
  }

  /** La carga del encendido (T11) sobre los lotes nacidos apagado: cada uno toma el importe con que entró, en centavos. */
  async function cargaDelEncendido(renglon: string) {
    for (const l of await lotes(renglon)) {
      if (l.remainingValue !== null) continue
      const entrada = await prisma.rawMaterialMovement.findFirstOrThrow({ where: { batchId: l.id }, select: { costImpact: true } })
      await prisma.stockBatch.update({ where: { id: l.id }, data: { remainingValue: centavos(entrada.costImpact!) } })
    }
  }

  /** Una salida REAL por el FIFO (T3): el ajuste que quita del inventario. */
  const salida = (e: Escena, cantidad: number) =>
    adjustStock(
      e.venueId,
      e.mpId,
      { quantity: -cantidad, type: RawMaterialMovementType.ADJUSTMENT, reason: 'salida de prueba' } as any,
      staffId,
    )

  /** Todo lo que «No recibido» o «Dañado» podría tocar, para comparar antes y después de un rechazo. */
  const foto = async (e: Escena) => ({
    saldo: await saldo(e.mpId),
    lotes: (
      await prisma.stockBatch.findMany({
        where: { rawMaterialId: e.mpId },
        select: { id: true, initialQuantity: true, remainingQuantity: true, remainingValue: true, status: true },
        orderBy: { id: 'asc' },
        take: 50,
      })
    ).map(l => [l.id, cant(l.initialQuantity), cant(l.remainingQuantity), pesos(l.remainingValue), l.status]),
    movimientos: await prisma.rawMaterialMovement.count({ where: { rawMaterialId: e.mpId } }),
    renglones: (
      await prisma.purchaseOrderItem.findMany({
        where: { purchaseOrderId: e.poId },
        select: { id: true, quantityReceived: true, receiveStatus: true },
        orderBy: { id: 'asc' },
        take: 10,
      })
    ).map(r => [r.id, cant(r.quantityReceived), r.receiveStatus]),
    orden: (await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: e.poId }, select: { status: true } })).status,
  })

  // ── POST /receive (T6a) ───────────────────────────────────────────────────

  describe('POST /receive', () => {
    it('apagado: 1 lb a $100 de un insumo en kilos vale $100.00 como hoy; el lote nace nulo y no hay marca', async () => {
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.POUND, pedido: '1', precio: '100', total: '100' }] })

      await post(e, 1)

      const [lote] = await lotes(e.renglon)
      expect(lote.remainingValue).toBeNull()
      expect(await marca(e.renglon)).toBeNull()
      const [mov] = await historial(e)
      expect(pesos(mov.costImpact)).toBe('100.00')
      expect(await saldo(e.mpId)).toBe('0.454')
    })

    it('prendido: 1 lb a $100 recibida completa es un lote de 0.454 kg por $100.00 (no $100.09), muestra 220.26431718 y marca', async () => {
      await prender()
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.POUND, pedido: '1', precio: '100', total: '100' }] })

      await post(e, 1)

      const [lote] = await lotes(e.renglon)
      expect(cant(lote.initialQuantity)).toBe('0.454')
      expect(pesos(lote.remainingValue)).toBe('100.00')
      expect(N(lote.costPerUnit).toFixed()).toBe('220.26431718')
      expect(await marca(e.renglon)).toBe(true)
      const [mov] = await historial(e)
      expect(cant(mov.quantity)).toBe('0.454')
      expect(pesos(mov.costImpact)).toBe('100.00')
      expect(await saldo(e.mpId)).toBe('0.454')
      await cuadraI1(e)
    })

    it.each([
      ['un renglón', 1],
      ['dos renglones (el segundo pendiente)', 2],
    ])(
      'prendido, diez entregas de 0.1 lb en una orden de %s: 6 lotes de 0.045 kg a $9.91 y 4 de 0.046 kg a $10.13, $99.98',
      async (_nombre, n) => {
        await prender()
        const renglones: Renglon[] = [{ unidad: Unit.POUND, pedido: '1', precio: '100', total: '100' }]
        if (n === 2) renglones.push({ unidad: Unit.KILOGRAM, pedido: '1', precio: '10', total: '10' })
        const e = await escena({ insumo: Unit.KILOGRAM, renglones })

        for (let i = 0; i < 10; i++) await post(e, 0.1)

        const todos = await lotes(e.renglon)
        expect(todos.map(l => cant(l.initialQuantity))).toEqual([
          '0.045',
          '0.046',
          '0.045',
          '0.045',
          '0.046',
          '0.045',
          '0.046',
          '0.045',
          '0.045',
          '0.046',
        ])
        expect(todos.map(l => pesos(l.remainingValue))).toEqual([
          '9.91',
          '10.13',
          '9.91',
          '9.91',
          '10.13',
          '9.91',
          '10.13',
          '9.91',
          '9.91',
          '10.13',
        ])
        expect(cant(todos.reduce((a, l) => a.add(l.initialQuantity), N(0)))).toBe('0.454')
        expect(pesos(await enVenta(e.renglon))).toBe('99.98') // I3: 10 entregas, a lo más 10 × ½ centavo de $100
        expect(await saldo(e.mpId)).toBe('0.454')
        expect(cant(await recibido(e.renglon))).toBe('1.000')
        expect(await marca(e.renglon)).toBe(true)
        await cuadraI1(e)
      },
    )

    it('prendido, 11 lb por $1,100: recibir 10 lb (4.536 kg, $999.92) y corregir a 11 lb (0.454 kg, $100.08) suma $1,100.00', async () => {
      await prender()
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.POUND, pedido: '11', precio: '100', total: '1100' }] })

      await post(e, 10)
      await corregir(e, 11)

      const todos = await lotes(e.renglon)
      expect(todos.map(l => [cant(l.initialQuantity), pesos(l.remainingValue)])).toEqual([
        ['4.536', '999.92'],
        ['0.454', '100.08'],
      ])
      expect(pesos(await enVenta(e.renglon))).toBe('1100.00')
      expect(await saldo(e.mpId)).toBe('4.990')
      await cuadraI1(e)
    })

    it('prendido, entregas de 600 mg en un insumo en kilos: la segunda no mueve los gramos (sin lote ni dinero); la tercera los trae', async () => {
      await prender()
      const e = await escena({
        insumo: Unit.KILOGRAM,
        renglones: [{ unidad: Unit.MILLIGRAM, pedido: '1800', precio: '0.01', total: '18' }],
      })

      await post(e, 600)
      await post(e, 600)
      expect((await lotes(e.renglon)).length).toBe(1)
      expect(cant(await recibido(e.renglon))).toBe('1200.000')
      expect((await historial(e)).length).toBe(1)
      await post(e, 600)

      const todos = await lotes(e.renglon)
      expect(todos.map(l => [cant(l.initialQuantity), pesos(l.remainingValue)])).toEqual([
        ['0.001', '9.00'],
        ['0.001', '9.00'],
      ])
      expect(pesos(await enVenta(e.renglon))).toBe('18.00')
      expect(await saldo(e.mpId)).toBe('0.002')
      await cuadraI1(e)
    })

    it('apagado, las mismas tres entregas de 600 mg entran como hoy: 1 g cada una', async () => {
      const e = await escena({
        insumo: Unit.KILOGRAM,
        renglones: [{ unidad: Unit.MILLIGRAM, pedido: '1800', precio: '0.01', total: '18' }],
      })

      for (let i = 0; i < 3; i++) await post(e, 600)

      expect((await lotes(e.renglon)).map(l => [cant(l.initialQuantity), l.remainingValue])).toEqual(Array(3).fill(['0.001', null]))
      expect(await saldo(e.mpId)).toBe('0.003')
      expect(cant(await recibido(e.renglon))).toBe('1800.000')
    })

    it('prendido, Δ negativo (los lotes traen más que la meta): 409 sin tocar la existencia ni lo recibido', async () => {
      await prender()
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.KILOGRAM, pedido: '2', precio: '10', total: '20' }] })
      await post(e, 0.5)
      const [lote] = await lotes(e.renglon)
      await prisma.stockBatch.update({
        where: { id: lote.id },
        data: { initialQuantity: N('1.6'), remainingQuantity: N('1.6'), remainingValue: lote.remainingValue },
      })

      const error = await errorDe(post(e, 1))

      expect(error?.statusCode).toBe(409)
      expect(await saldo(e.mpId)).toBe('0.500')
      expect(cant(await recibido(e.renglon))).toBe('0.500')
      expect((await lotes(e.renglon)).length).toBe(1)
    })

    it('prendido, renglón con total negativo (de antes de T0b): 400 sin tocar la existencia; apagado, se recibe como hoy', async () => {
      await prender()
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.KILOGRAM, pedido: '2', precio: '10', total: '-20' }] })

      const error = await errorDe(post(e, 1))

      expect(error?.statusCode).toBe(400)
      expect(error?.message).toMatch(/negativo/)
      expect(await saldo(e.mpId)).toBe('0.000')
      expect(await marca(e.renglon)).toBeNull()
      await ponerModoDeLotes(null)
      await post(e, 1)
      expect(await saldo(e.mpId)).toBe('1.000')
    })

    it('ajuste 2: 0.001 lb recibidas antes de F1b (sin lote) y 0.999 lb prendido: regla de hoy (0.453 kg por $99.90) y sin marca', async () => {
      await prender()
      const e = await escena({
        insumo: Unit.KILOGRAM,
        estado: PurchaseOrderStatus.PARTIAL,
        renglones: [{ unidad: Unit.POUND, pedido: '1', precio: '100', total: '100', recibido: '0.001' }],
      })

      await post(e, 0.999)

      const [lote] = await lotes(e.renglon)
      expect(cant(lote.initialQuantity)).toBe('0.453')
      expect(pesos(lote.remainingValue)).toBe('99.90')
      expect(await marca(e.renglon)).toBeNull()
      await cuadraI1(e)
    })

    it('ajuste 2, prendido: 0.999 lb ($997.80); la última 0.001 lb sola es 400 por el POST y entra corrigiendo el renglón ($2.20)', async () => {
      await prender()
      const e = await escena({
        insumo: Unit.KILOGRAM,
        renglones: [{ unidad: Unit.POUND, pedido: '1', precio: '1000', total: '1000' }],
      })

      await post(e, 0.999)
      const error = await errorDe(post(e, 0.001))
      expect(error?.statusCode).toBe(400)
      expect(cant(await recibido(e.renglon))).toBe('0.999')
      expect((await lotes(e.renglon)).length).toBe(1)
      await corregir(e, 1)

      const todos = await lotes(e.renglon)
      expect(todos.map(l => [cant(l.initialQuantity), pesos(l.remainingValue)])).toEqual([
        ['0.453', '997.80'],
        ['0.001', '2.20'],
      ])
      expect(pesos(await enVenta(e.renglon))).toBe('1000.00')
      expect(await marca(e.renglon)).toBe(true)
      await cuadraI1(e)
    })

    it('1 lb por $100 con 0.499 lb recibidas apagado y el resto prendido: regla de hoy, $49.90 + $50.10 = $100.00, sin marca', async () => {
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.POUND, pedido: '1', precio: '100', total: '100' }] })
      await post(e, 0.499)
      await cargaDelEncendido(e.renglon)
      await prender()

      await post(e, 0.501)

      expect((await historial(e)).map(m => pesos(m.costImpact))).toEqual(['49.90', '50.10'])
      expect(pesos((await lotes(e.renglon)).at(-1)!.remainingValue)).toBe('50.10')
      expect(await marca(e.renglon)).toBeNull()
      await cuadraI1(e)
    })

    it('0.042 lb por $42: veinte entregas de 0.002 lb apagado y una más prendido; cada una se convierte sola, ningún Δ negativo', async () => {
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.POUND, pedido: '0.042', precio: '1000', total: '42' }] })
      for (let i = 0; i < 20; i++) await post(e, 0.002)
      await cargaDelEncendido(e.renglon)
      await prender()

      await post(e, 0.002)

      const todos = await lotes(e.renglon)
      expect(todos).toHaveLength(21)
      const ultimo = todos.at(-1)!
      expect(cant(ultimo.initialQuantity)).toBe('0.001')
      expect(pesos(ultimo.remainingValue)).toBe('2.00')
      for (const m of await historial(e)) expect(N(m.costImpact!).isNegative()).toBe(false)
      expect(await saldo(e.mpId)).toBe('0.021')
      expect(await marca(e.renglon)).toBeNull()
      await cuadraI1(e)
    })

    it.each([
      ['apagado', false],
      ['prendido', true],
    ])('ajuste 2, %s: 400 mg que solos convierten a 0.000 kg siguen en 400, sin lote ni marca', async (_n, encendido) => {
      if (encendido) await prender()
      const e = await escena({
        insumo: Unit.KILOGRAM,
        renglones: [{ unidad: Unit.MILLIGRAM, pedido: '1000', precio: '0.01', total: '10' }],
      })

      const error = await errorDe(post(e, 400))

      expect(error?.statusCode).toBe(400)
      expect(await saldo(e.mpId)).toBe('0.000')
      expect(cant(await recibido(e.renglon))).toBe('0.000')
      expect(await marca(e.renglon)).toBeNull()
    })
  })

  // ── Cada escritor del total, recibido completo: el lote vale el total guardado ──

  describe('recibido completo, el lote vale el total guardado (I3)', () => {
    it.each([
      ['POS: 0.125 kg a $51 con el total guardado $6.38 (ajuste 3)', Unit.KILOGRAM, Unit.KILOGRAM, '0.125', '51', '6.38', '0.125', '6.38'],
      [
        'asistente: 1.0004 kg a $1,000 guardado como 1.000 kg por $1,000.40',
        Unit.KILOGRAM,
        Unit.KILOGRAM,
        '1',
        '1000',
        '1000.40',
        '1.000',
        '1000.40',
      ],
      [
        'asistente: 0.00349 lb a $1,000/lb guardado como 0.003 lb por $3.49',
        Unit.KILOGRAM,
        Unit.POUND,
        '0.003',
        '1000',
        '3.49',
        '0.001',
        '3.49',
      ],
      ['3 cajas por $1,234.57 de una vez', Unit.PIECE, Unit.PIECE, '3', '411.5233', '1234.57', '3.000', '1234.57'],
    ])('%s', async (_n, insumo, unidad, pedido, precio, total, kilos, valor) => {
      await prender()
      const e = await escena({ insumo, renglones: [{ unidad, pedido, precio, total }] })

      await receiveAllItems(e.venueId, e.poId, {}, staffId)

      const [lote] = await lotes(e.renglon)
      expect(cant(lote.initialQuantity)).toBe(kilos)
      expect(pesos(lote.remainingValue)).toBe(valor)
      await cuadraI1(e)
    })

    it('0.00349 lb: el lote muestra $3,490/kg contra el costo vigente del insumo; el dinero queda exacto', async () => {
      await prender()
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.POUND, pedido: '0.003', precio: '1000', total: '3.49' }] })

      await receiveAllItems(e.venueId, e.poId, {}, staffId)

      const [lote] = await lotes(e.renglon)
      expect(N(lote.costPerUnit).toFixed()).toBe('3490')
      expect(pesos(lote.remainingValue)).toBe('3.49')
      // El costo vigente del insumo sigue al precio (D10): $1,000/lb ÷ 0.453592 kg/lb ≈ $2,204.62/kg.
      expect(N((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: e.mpId } })).costPerUnit).toFixed(2)).toBe('2204.62')
    })

    it('una orden con $100 de IVA en pesos: el lote suma el total del renglón, sin el IVA', async () => {
      await prender()
      const e = await escena({
        insumo: Unit.KILOGRAM,
        impuesto: '100',
        renglones: [{ unidad: Unit.KILOGRAM, pedido: '1', precio: '100', total: '100' }],
      })

      await receiveAllItems(e.venueId, e.poId, {}, staffId)

      expect(pesos(await enVenta(e.renglon))).toBe('100.00')
    })

    it('un renglón de reposición de 0 unidades por $0.00: «Recibir todo» no crea lote ni divide entre 0', async () => {
      await prender()
      const e = await escena({ insumo: Unit.PIECE, renglones: [{ unidad: Unit.PIECE, pedido: '0', precio: '5', total: '0' }] })

      await receiveAllItems(e.venueId, e.poId, {}, staffId)

      expect(await lotes(e.renglon)).toHaveLength(0)
      expect(await historial(e)).toHaveLength(0)
    })

    it.each([
      ['importe de $1,000 y descuento de $50', 100000, 5000, 33333, 15200, '950.00'],
      ['por $10.00 (la del móvil de 1 en 1 da $9.99)', 1000, 0, 333, 160, '10.00'],
    ])(
      'factura XML: 3 kg con %s, confirmada desde la factura: el lote vale el total del renglón',
      async (_n, importe, descuento, unitario, iva, valor) => {
        await prender()
        // La factura crea su propia orden desde el CFDI.
        const s = randomUUID().slice(0, 12)
        const org = await prisma.organization.create({ data: { name: `XML ${s}`, email: `xml-${s}@avoqado.test`, phone: '5550000000' } })
        orgIds.push(org.id)
        const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `XML ${s}`, slug: `xml-${s}` } })
        venueIds.push(venue.id)
        const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: 'Proveedor', taxId: 'AAA010101AAA' } })
        const mp = await prisma.rawMaterial.create({
          data: {
            venueId: venue.id,
            name: `Harina ${s}`,
            sku: `HAR-${s}`,
            unit: Unit.GRAM,
            unitType: UnitType.WEIGHT,
            currentStock: 0,
            minimumStock: 0,
            reorderPoint: 0,
            costPerUnit: 0,
            avgCostPerUnit: 0,
          },
        })
        const invoice = await prisma.purchaseOrderInvoice.create({
          data: {
            venueId: venue.id,
            supplierId: supplier.id,
            uuid: randomUUID(),
            emisorRfc: 'AAA010101AAA',
            emisorNombre: 'Proveedor',
            fechaEmision: new Date(),
            currency: 'MXN',
            cfdiType: 'I',
            subtotalCents: importe,
            descuentoCents: descuento,
            ivaCents: iva,
            totalCents: importe - descuento + iva,
            matchStatus: 'NO_ORDER',
            lines: {
              create: {
                rawMaterialId: mp.id,
                cantidad: 3,
                claveUnidad: 'KGM',
                purchaseUnit: 'KILOGRAM',
                supplierItemCode: `H-${s}`,
                descripcion: mp.name,
                valorUnitarioCents: unitario,
                importeCents: importe,
                descuentoCents: descuento,
              },
            },
          },
        })

        const vista = await previewSupplierInvoiceInventory(venue.id, invoice.id)
        const orden = await confirmSupplierInvoiceInventory(venue.id, invoice.id, vista.confirmationToken, staffId)
        await approvePurchaseOrder(venue.id, orden.purchaseOrderId, staffId)
        const recepcion = await previewSupplierInvoiceInventory(venue.id, invoice.id)
        await confirmSupplierInvoiceInventory(venue.id, invoice.id, recepcion.confirmationToken, staffId)

        const [renglon] = await prisma.purchaseOrderItem.findMany({ where: { purchaseOrderId: orden.purchaseOrderId }, take: 2 })
        expect(pesos(renglon.total)).toBe(valor)
        const [lote] = await lotes(renglon.id)
        expect(cant(lote.initialQuantity)).toBe('3000.000')
        expect(pesos(lote.remainingValue)).toBe(valor)
        expect(await marca(renglon.id)).toBe(true)
        const [mov] = await prisma.rawMaterialMovement.findMany({ where: { rawMaterialId: mp.id }, take: 2 })
        expect(pesos(mov.costImpact)).toBe(valor)
      },
    )
  })

  // ── Entregas en partes y correcciones (límite declarado de I3) ──────────────

  describe('en partes y con correcciones', () => {
    it('3 cajas por $1,234.57 de 1 en 1: 3 × $411.52 = $1,234.56 (el límite declarado)', async () => {
      await prender()
      const e = await escena({ insumo: Unit.PIECE, renglones: [{ unidad: Unit.PIECE, pedido: '3', precio: '411.5233', total: '1234.57' }] })

      for (let i = 0; i < 3; i++) await post(e, 1)

      expect((await lotes(e.renglon)).map(l => pesos(l.remainingValue))).toEqual(['411.52', '411.52', '411.52'])
      expect(pesos(await enVenta(e.renglon))).toBe('1234.56')
      await cuadraI1(e)
    })

    it('una orden de 3 kg por $10.00 recibida de 1 en 1 desde el móvil suma $9.99', async () => {
      await prender()
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.KILOGRAM, pedido: '3', precio: '3.3333', total: '10' }] })

      for (let i = 0; i < 3; i++) await movil(e, 1)

      expect((await lotes(e.renglon)).map(l => pesos(l.remainingValue))).toEqual(['3.33', '3.33', '3.33'])
      expect(pesos(await enVenta(e.renglon))).toBe('9.99')
      expect(await marca(e.renglon)).toBe(true)
      await cuadraI1(e)
    })

    it('5 unidades por $5.01: 3 ($3.01) + 2 ($2.00), bajar a 2 (R1: $2.00 y $1.00) y volver a 5 ($3.01) suma $5.02', async () => {
      await prender()
      const e = await escena({ insumo: Unit.PIECE, renglones: [{ unidad: Unit.PIECE, pedido: '5', precio: '1.002', total: '5.01' }] })

      await post(e, 3)
      await post(e, 2)
      const antes = (await lotes(e.renglon)).map(l => N(l.remainingValue!))
      expect(antes.map(v => v.toFixed(2))).toEqual(['3.01', '2.00'])
      await corregir(e, 2)
      const baja = (await historial(e)).at(-1)!
      expect(pesos(baja.costImpact)).toBe('-3.00')
      // R1 del más nuevo al más viejo: el de 2 se va entero ($2.00) y del de 3 sale 1 (3.01 × 1 ÷ 3 = $1.00).
      const despues = await lotes(e.renglon)
      expect(despues.map((l, i) => antes[i].sub(l.remainingValue!).toFixed(2))).toEqual(['1.00', '2.00'])
      expect(despues.map(l => [cant(l.remainingQuantity), pesos(l.remainingValue)])).toEqual([
        ['2.000', '2.01'],
        ['0.000', '0.00'],
      ])
      await corregir(e, 5)

      expect(pesos(await enVenta(e.renglon))).toBe('5.02')
      expect(pesos((await historial(e)).at(-1)!.costImpact)).toBe('3.01')
      await cuadraI1(e)
    })

    it('9 unidades por $0.01: recibir 5 ($0.01), bajar a 3 y subir a 4: la entrega de 1 vale $0.00, nunca negativa', async () => {
      await prender()
      const e = await escena({ insumo: Unit.PIECE, renglones: [{ unidad: Unit.PIECE, pedido: '9', precio: '0.0011', total: '0.01' }] })

      await post(e, 5)
      await corregir(e, 3)
      await corregir(e, 4)

      const ultimo = (await lotes(e.renglon)).at(-1)!
      expect(cant(ultimo.initialQuantity)).toBe('1.000')
      expect(pesos(ultimo.remainingValue)).toBe('0.00')
      expect(pesos((await historial(e)).at(-1)!.costImpact)).toBe('0.00')
      await cuadraI1(e)
    })

    it('3 kg por $100: recibir 2 ($66.67), bajar a 1 (−$33.34, queda $33.33) y completar (+$66.67) suma $100.00', async () => {
      await prender()
      const e = await escena({
        insumo: Unit.KILOGRAM,
        renglones: [{ unidad: Unit.KILOGRAM, pedido: '3', precio: '33.3333', total: '100' }],
      })

      await post(e, 2)
      await corregir(e, 1)
      expect(pesos((await historial(e)).at(-1)!.costImpact)).toBe('-33.34')
      expect(pesos(await enVenta(e.renglon))).toBe('33.33')
      await corregir(e, 3)

      expect(pesos((await historial(e)).at(-1)!.costImpact)).toBe('66.67')
      expect(pesos(await enVenta(e.renglon))).toBe('100.00')
      await cuadraI1(e)
    })

    it('apagado: las mismas operaciones dan las cifras de hoy (sin redondear) y ningún lote guarda importe', async () => {
      const e = await escena({
        insumo: Unit.KILOGRAM,
        renglones: [{ unidad: Unit.KILOGRAM, pedido: '3', precio: '33.3333', total: '100' }],
      })

      await post(e, 2)
      await corregir(e, 1)
      await corregir(e, 3)

      expect((await historial(e)).map(m => N(m.costImpact!).toFixed())).toEqual(['66.6666', '-33.3333', '66.6666'])
      for (const l of await lotes(e.renglon)) expect(l.remainingValue).toBeNull()
      expect(await marca(e.renglon)).toBeNull()

      // Deshacer (bajar a 0): sale lo de hoy, −33.3333 × 3, y ningún lote guarda importe.
      await corregir(e, 0)
      expect(N((await historial(e)).at(-1)!.costImpact!).toFixed()).toBe('-99.9999')
      expect(await saldo(e.mpId)).toBe('0.000')
      for (const l of await lotes(e.renglon)) expect(l.remainingValue).toBeNull()
    })

    it('la corrección con deuda: el lote nuevo guarda lo que no se llevó la deuda (I1 con R2)', async () => {
      await prender()
      const e = await escena({
        insumo: Unit.KILOGRAM,
        saldo: '-1',
        renglones: [{ unidad: Unit.KILOGRAM, pedido: '3', precio: '10', total: '30' }],
      })

      await movil(e, 3)

      const [lote] = await lotes(e.renglon)
      const [mov] = await historial(e)
      expect(pesos(mov.costImpact)).toBe('30.00')
      const { valorPagado, valorDelLote } = repartirEntrada(N('30'), N('3'), N('1'))
      expect(pesos(lote.remainingValue)).toBe(valorDelLote.toFixed(2))
      expect(valorPagado.add(lote.remainingValue ?? 0).toFixed(2)).toBe('30.00')
      expect(cant(lote.remainingQuantity)).toBe('2.000')
    })
  })

  // ── Los caminos del renglón: «No recibido», «Recibir todo», móvil, panel ────

  describe('caminos del renglón', () => {
    it('«No recibido» → «Recibir todo» prendido: baja a $0 y vuelve a $100; la orden pasa por CANCELLED y conserva la marca', async () => {
      await prender()
      const e = await escena({
        insumo: Unit.KILOGRAM,
        renglones: [{ unidad: Unit.KILOGRAM, pedido: '3', precio: '33.3333', total: '100' }],
      })

      await receiveAllItems(e.venueId, e.poId, {}, staffId)
      expect(pesos(await enVenta(e.renglon))).toBe('100.00')
      await receiveNoItems(e.venueId, e.poId, {}, staffId)
      expect(await saldo(e.mpId)).toBe('0.000')
      expect(pesos(await enVenta(e.renglon))).toBe('0.00')
      expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: e.poId } })).status).toBe(PurchaseOrderStatus.CANCELLED)
      expect(await marca(e.renglon)).toBe(true)
      await cuadraI1(e)

      await receiveAllItems(e.venueId, e.poId, {}, staffId)

      expect(await saldo(e.mpId)).toBe('3.000')
      expect(pesos(await enVenta(e.renglon))).toBe('100.00')
      expect(await marca(e.renglon)).toBe(true)
      await cuadraI1(e)
    })

    it('2 kg a $10.005/kg de un insumo en miligramos ($20.01) y «No recibido»: se van $20.01 y el Historial queda en $0', async () => {
      await prender()
      const e = await escena({
        insumo: Unit.MILLIGRAM,
        renglones: [{ unidad: Unit.KILOGRAM, pedido: '2', precio: '10.005', total: '20.01' }],
      })

      await receiveAllItems(e.venueId, e.poId, {}, staffId)
      await receiveNoItems(e.venueId, e.poId, {}, staffId)

      expect((await historial(e)).map(m => pesos(m.costImpact))).toEqual(['20.01', '-20.01'])
      expect(pesos(await enVenta(e.renglon))).toBe('0.00')
    })

    it('un lote de antes de F1b sin salidas (su entrada guardó $100.05): deshacerlo prendido se lleva $100.05 y el Historial queda en $0', async () => {
      const e = await escena({
        insumo: Unit.KILOGRAM,
        renglones: [{ unidad: Unit.KILOGRAM, pedido: '3', precio: '33.35', total: '100.05' }],
      })
      await post(e, 3)
      // La carga del encendido (T11) le da al lote el importe con que entró.
      const [lote] = await lotes(e.renglon)
      await prisma.stockBatch.update({ where: { id: lote.id }, data: { remainingValue: N('100.05') } })
      await prender()

      await receiveNoItems(e.venueId, e.poId, {}, staffId)

      expect((await historial(e)).map(m => pesos(m.costImpact))).toEqual(['100.05', '-100.05'])
      expect(pesos(await enVenta(e.renglon))).toBe('0.00')
      expect(await marca(e.renglon)).toBeNull()
    })

    it('un lote de antes de F1b que ya tuvo una salida: la corrección hacia arriba prendida vale sólo su entrega, sin marcar', async () => {
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.KILOGRAM, pedido: '3', precio: '3.3333', total: '10' }] })
      await post(e, 1)
      const [viejo] = await lotes(e.renglon)
      // La salida de 0.5 kg y la carga del encendido (T11): le queda cantidad × costo, 0.5 × 3.3333 = $1.67.
      await prisma.stockBatch.update({ where: { id: viejo.id }, data: { remainingQuantity: N('0.5'), remainingValue: N('1.67') } })
      await prender()

      await corregir(e, 3)

      const nuevo = (await lotes(e.renglon)).at(-1)!
      expect(pesos(nuevo.remainingValue)).toBe('6.67') // centavos(3.3333 × 2)
      expect(pesos((await historial(e)).at(-1)!.costImpact)).toBe('6.67')
      expect(await marca(e.renglon)).toBeNull()
    })

    it('«Recibir artículo» del panel sobre un BORRADOR (`permitirBorrador`): vale con la tarifa y marca el renglón', async () => {
      await prender()
      const e = await escena({
        insumo: Unit.KILOGRAM,
        estado: PurchaseOrderStatus.DRAFT,
        renglones: [{ unidad: Unit.KILOGRAM, pedido: '3', precio: '3.3333', total: '10' }],
      })

      await movil(e, 3, 'panel-1', { permitirBorrador: true })

      const [lote] = await lotes(e.renglon)
      expect(pesos(lote.remainingValue)).toBe('10.00')
      expect(await marca(e.renglon)).toBe(true)
      await cuadraI1(e)
    })

    it('la respuesta de la ÚLTIMA entrega se pierde y se repite con la misma llave en una orden RECEIVED: gana la constancia, sin segundo lote', async () => {
      await prender()
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.KILOGRAM, pedido: '2', precio: '10', total: '20' }] })

      await movil(e, 1, 'envio-1')
      await movil(e, 1, 'envio-2')
      expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: e.poId } })).status).toBe(PurchaseOrderStatus.RECEIVED)
      const repetida = await movil(e, 1, 'envio-2')

      expect(repetida).toHaveProperty('recepcionYaRegistrada', true)
      expect((await lotes(e.renglon)).map(l => pesos(l.remainingValue))).toEqual(['10.00', '10.00'])
      expect(await saldo(e.mpId)).toBe('2.000')
      await cuadraI1(e)
    })

    it('dos primeras entregas a la vez del mismo renglón: una sola marca, un lote por entrega con su importe', async () => {
      await prender()
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.KILOGRAM, pedido: '10', precio: '10', total: '100' }] })
      // Un «estorbo» toma el candado de la orden; las dos entregas esperan y entran una tras otra.
      let soltar: () => void = () => undefined
      const puede = new Promise<void>(r => (soltar = r))
      let avisar: (pid: number) => void = () => undefined
      const pidP = new Promise<number>(r => (avisar = r))
      const fin = prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT id FROM "PurchaseOrder" WHERE id = ${e.poId} FOR UPDATE`
          const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
          avisar(Number(pid))
          await puede
        },
        { timeout: 45_000 },
      )
      const pid = await aTiempo(pidP, 10_000, 'el estorbo no tomó su candado')
      // Por el POST /receive: relee lo recibido bajo el candado y suma su entrega (el móvil sin «vi» usa a propósito la lectura de antes).
      const resultados = Promise.allSettled([post(e, 2), post(e, 3)])
      try {
        const primero = await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /PurchaseOrder/ })
        expect(primero).not.toBeNull()
        expect(
          await esperarBloqueado(prisma, { bloqueadoPor: [pid, primero!.pid], consulta: /PurchaseOrder/, excepto: [primero!.pid] }),
        ).not.toBeNull()
      } finally {
        soltar()
      }
      await fin
      const r = await resultados

      expect(r.map(x => x.status)).toEqual(['fulfilled', 'fulfilled'])
      expect(await marca(e.renglon)).toBe(true)
      expect((await lotes(e.renglon)).map(l => `${cant(l.initialQuantity)} ${pesos(l.remainingValue)}`).sort()).toEqual([
        '2.000 20.00',
        '3.000 30.00',
      ])
      expect(await saldo(e.mpId)).toBe('5.000')
      await cuadraI1(e)
    })

    it('prendido, recibido completo y con una salida: «No recibido» y «Dañado» se niegan como hoy, sin tocar nada', async () => {
      await prender()
      const e = await escena({
        insumo: Unit.KILOGRAM,
        renglones: [{ unidad: Unit.KILOGRAM, pedido: '3', precio: '33.3333', total: '100' }],
      })
      await receiveAllItems(e.venueId, e.poId, {}, staffId)
      await salida(e, 1)
      expect((await lotes(e.renglon)).map(l => [cant(l.remainingQuantity), pesos(l.remainingValue)])).toEqual([['2.000', '66.67']])
      const antes = await foto(e)

      const noRecibido = await errorDe(receiveNoItems(e.venueId, e.poId, {}, staffId))
      const danado = await errorDe(corregir(e, 0, PurchaseOrderItemStatus.DAMAGED))

      for (const error of [noRecibido, danado]) {
        expect(error?.statusCode).toBe(400)
        expect(error?.message).toMatch(/ya se consumieron/)
      }
      expect(await foto(e)).toEqual(antes)
      await cuadraI1DelInsumo(e.mpId)
    })

    it('prendido, después de una venta del mismo insumo: bajar el renglón y «Dañado» sacan con R1 y I1 se mantiene', async () => {
      await prender()
      const e = await escena({
        insumo: Unit.KILOGRAM,
        renglones: [
          { unidad: Unit.KILOGRAM, pedido: '3', precio: '33.3333', total: '100' },
          { unidad: Unit.KILOGRAM, pedido: '3', precio: '3.3333', total: '10' },
        ],
      })
      // El segundo renglón también es del insumo principal: la venta y «Dañado» tocan el mismo FIFO.
      await prisma.purchaseOrderItem.update({ where: { id: e.renglones[1] }, data: { rawMaterialId: e.mpId } })
      await corregir(e, 3)
      await updatePurchaseOrderItemStatus(
        e.venueId,
        e.poId,
        e.renglones[1],
        { receiveStatus: PurchaseOrderItemStatus.RECEIVED, quantityReceived: 3 } as any,
        staffId,
      )
      await salida(e, 1) // FIFO: sale del lote más viejo, el de $100 (100 × 1 ÷ 3 = $33.33)
      expect((await lotes(e.renglon)).map(l => [cant(l.remainingQuantity), pesos(l.remainingValue)])).toEqual([['2.000', '66.67']])

      // Bajar el renglón consumido de 3 a 2: R1 sobre lo que le queda, 66.67 × 1 ÷ 2 = 33.335 → $33.34.
      await corregir(e, 2)
      expect(pesos((await historial(e)).at(-1)!.costImpact)).toBe('-33.34')
      expect((await lotes(e.renglon)).map(l => [cant(l.remainingQuantity), pesos(l.remainingValue)])).toEqual([['1.000', '33.33']])

      // «Dañado» del segundo renglón, sin consumo propio: se va su lote entero ($10.00) con R1.
      await updatePurchaseOrderItemStatus(
        e.venueId,
        e.poId,
        e.renglones[1],
        { receiveStatus: PurchaseOrderItemStatus.DAMAGED } as any,
        staffId,
      )
      const danado = await prisma.rawMaterialMovement.findFirstOrThrow({
        where: { rawMaterialId: e.mpId, type: RawMaterialMovementType.SPOILAGE },
        select: { quantity: true, costImpact: true },
      })
      expect([cant(danado.quantity), pesos(danado.costImpact)]).toEqual(['-3.000', '-10.00'])
      expect((await lotes(e.renglones[1])).map(l => [cant(l.remainingQuantity), pesos(l.remainingValue)])).toEqual([['0.000', '0.00']])
      expect(await saldo(e.mpId)).toBe('1.000')
      await cuadraI1DelInsumo(e.mpId) // $33.33 en el lote = 100 + 10 − 33.33 − 33.34 − 10
    })

    it('prendido, «Recibir» con total negativo: 400 sin tocar la existencia', async () => {
      await prender()
      const e = await escena({ insumo: Unit.KILOGRAM, renglones: [{ unidad: Unit.KILOGRAM, pedido: '2', precio: '10', total: '-20' }] })

      const error = await errorDe(corregir(e, 2))

      expect(error?.statusCode).toBe(400)
      expect(await saldo(e.mpId)).toBe('0.000')
      expect(await lotes(e.renglon)).toHaveLength(0)
    })
  })
})
