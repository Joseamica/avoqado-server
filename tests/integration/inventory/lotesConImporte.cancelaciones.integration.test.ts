/**
 * «Lotes con importe», F1, T8a (hz:77bc0e80:D41) — las dos CANCELACIONES que regresan insumo, contra PostgreSQL real, con el
 * interruptor apagado (hoy) y prendido:
 *
 * - E19, cancelar una venta (`reverseSalePosting`): prendido regresa lo que se llevaron sus salidas (I). R2 lo reparte con lo que
 *   paga deuda con el saldo de ANTES y sólo lo demás va a un lote; el movimiento lleva I entero; el costo del insumo no se mueve
 *   (hz:nube0000:na8087e3: sólo lo mueven recibir mercancía con precio y editarlo a mano).
 * - E20, cancelar un vale por área que ya consumió (`cancelAreaTicket`): prendido el lote nuevo vale Σ lo que salió (`costImpact`),
 *   aunque R1 ya no cuadre con «cantidad × costo del lote».
 *
 * En cada caso prendido se revisa I1 por lote: importe inicial + Σ movimientos del lote − importe en venta = lo que pagó deuda.
 * Cada caso tiene su gemelo apagado: el de hoy, sin importe.
 */
import {
  AreaSettlementRoute,
  AreaTicketInventoryReservationMode,
  BatchStatus,
  FulfillmentMode,
  InventoryMethod,
  Prisma,
  RawMaterialMovementType,
  StaffRole,
  TerminalStatus,
  TerminalType,
  Unit,
  UnitType,
} from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { adjustStock } from '@/services/dashboard/rawMaterial.service'
import type { AdjustStockDto } from '@/schemas/dashboard/inventory.schema'
import { quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { cancelAreaTicket, issueAreaTicket } from '@/services/mobile/areaTicketV7.mobile.service'
import { encenderIvaPorProducto } from '@tests/__helpers__/iva-por-producto'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

jest.setTimeout(60_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)
const txt = (v: Prisma.Decimal | null | undefined) => (v == null ? null : N(v).toFixed())

describe('lotes con importe · cancelaciones (T8a)', () => {
  let orgId: string, venueId: string, categoryId: string, staffId: string, deviceUid: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  beforeAll(async () => {
    const org = await prisma.organization.create({
      data: { name: `Org cancelaciones ${tag()}`, email: `cancelaciones-${tag()}@t.mx`, phone: '5555555555' },
    })
    orgId = org.id
    venueId = (
      await prisma.venue.create({
        data: { organizationId: orgId, name: `V cancelaciones ${tag()}`, slug: `vcancel-${tag()}`, status: 'ACTIVE', seatCapExempt: true },
      })
    ).id
    await encenderIvaPorProducto(venueId)
    categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Cat', slug: `ccancel-${tag()}`, availableDays: [] } })).id
    staffId = (
      await prisma.staff.create({ data: { email: `cancelaciones-${tag()}@example.test`, firstName: 'Prueba', lastName: 'Cancelaciones' } })
    ).id
    await prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.MANAGER, active: true } })

    // El vale por área externo (E20): área que retiene hasta cobrar, aparato que emite y reserva del stock al emitir.
    const area = await prisma.fulfillmentArea.create({
      data: {
        venueId,
        name: `Área externa ${tag()}`,
        fulfillmentMode: FulfillmentMode.HOLD_UNTIL_PAID,
        settlementRoute: AreaSettlementRoute.EXTERNAL,
      },
    })
    deviceUid = `issue-cancelaciones-${tag()}`
    await prisma.terminal.create({
      data: {
        venueId,
        name: 'Emisión cancelaciones',
        type: TerminalType.POS_ANDROID,
        status: TerminalStatus.ACTIVE,
        deviceUid,
        fulfillmentAreaId: area.id,
        canIssueAreaTickets: true,
      },
    })
    await prisma.venueAreaTicketSettings.create({
      data: {
        venueId,
        enabled: true,
        inventoryReservationMode: AreaTicketInventoryReservationMode.HOLD_AVAILABLE_STOCK,
        recordWasteOnCancel: false,
      },
    })
  })

  afterEach(() => ponerModoDeLotes(null))

  afterAll(async () => {
    // Sin ids no se borra nada: Prisma ignora un filtro undefined y vaciaría la tabla.
    if (!orgId || !venueId || !staffId) return
    await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
    await prisma.inventoryMovement.deleteMany({ where: { inventory: { venueId } } })
    await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId } } })
    await prisma.inventoryPosting.deleteMany({ where: { venueId } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.areaTicketInventoryReservation.deleteMany({ where: { venueId } })
    await prisma.areaTicketExternalSettlement.deleteMany({ where: { venueId } })
    await prisma.areaTicket.deleteMany({ where: { venueId } })
    await prisma.recipeLine.deleteMany({ where: { recipe: { product: { venueId } } } })
    await prisma.recipe.deleteMany({ where: { product: { venueId } } })
    await prisma.lowStockAlert.deleteMany({ where: { venueId } })
    await prisma.stockBatch.deleteMany({ where: { venueId } })
    await prisma.rawMaterial.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.terminal.deleteMany({ where: { venueId } })
    await prisma.fulfillmentArea.deleteMany({ where: { venueId } })
    await prisma.venueAreaTicketSettings.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.staffVenue.deleteMany({ where: { staffId } })
    await prisma.staff.deleteMany({ where: { id: staffId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
  })

  // ── fixtures ──────────────────────────────────────────────────────────────

  /** Insumo en KG con su saldo y costo vigente (sin lotes: se siembran aparte con `lote`). */
  async function insumo(saldo: string, costo: string) {
    return (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: `Insumo ${tag()}`,
          sku: `MP-${tag()}`,
          currentStock: N(saldo),
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          minimumStock: N(0),
          reorderPoint: N(0),
          costPerUnit: N(costo),
          avgCostPerUnit: N(costo),
        },
      })
    ).id
  }

  /**
   * Un lote ACTIVE. Prendido guarda `importe` (sembrado: crear lotes con importe es de T5); apagado no guarda nada, como hoy.
   * `haceMin` ordena el FIFO: el de más minutos sale primero.
   */
  async function lote(rawMaterialId: string, kg: string, costo: string, importe: string, prendido: boolean, haceMin = 60) {
    return (
      await prisma.stockBatch.create({
        data: {
          rawMaterialId,
          venueId,
          batchNumber: `L-${tag()}`,
          initialQuantity: N(kg),
          remainingQuantity: N(kg),
          unit: Unit.KILOGRAM,
          costPerUnit: N(costo),
          receivedDate: new Date(Date.now() - haceMin * 60_000),
          status: BatchStatus.ACTIVE,
          ...(prendido ? { remainingValue: N(importe) } : {}),
        },
      })
    ).id
  }

  async function platillo(rawMaterialId: string, kgPorPorcion: string) {
    const p = await prisma.product.create({
      data: {
        venueId,
        categoryId,
        name: `Platillo ${tag()}`,
        sku: `SKU-${tag()}`,
        price: '100.00',
        taxRate: N(0),
        trackInventory: true,
        inventoryMethod: InventoryMethod.RECIPE,
        unit: Unit.PIECE,
      },
    })
    await prisma.recipe.create({
      data: {
        productId: p.id,
        portionYield: 1,
        totalCost: N(1),
        lines: { create: [{ rawMaterialId, quantity: N(kgPorPorcion), unit: Unit.KILOGRAM, isOptional: false }] },
      },
    })
    return p.id
  }

  /** Vende 1 porción por el camino real de la venta (vale de inventario aplicado). Devuelve la orden. */
  async function vender(productId: string) {
    const order = await prisma.order.create({
      data: { venueId, orderNumber: `CAN-${tag()}`, subtotal: N(100), taxAmount: N(0), total: N(100) },
    })
    const item = await prisma.orderItem.create({
      data: { orderId: order.id, productId, quantity: 1, unitPrice: N(100), taxAmount: N(0), total: N(100) },
    })
    const posting = await prisma.$transaction(tx =>
      createSalePostingInTx(tx, { venueId, orderId: order.id, items: [{ id: item.id, productId, quantity: 1, modifiers: [] }] }),
    )
    await applySalePosting(posting.id)
    return order.id
  }

  /** Entra 1 kg por un ajuste (E14): paga deuda primero; si todo paga deuda, su lote nace agotado (DEPLETED, $0). */
  const entrar1kg = async (rm: string) => {
    const ajuste: AdjustStockDto = { quantity: 1, type: RawMaterialMovementType.ADJUSTMENT, reason: 'prueba' }
    await adjustStock(venueId, rm, ajuste, staffId)
  }
  /** El lote al que fue la devolución (por su movimiento); el lote agotado del ajuste se queda como estaba. */
  const loteDeLaDevolucion = async (orderId: string) => {
    const [m] = await devolucion(orderId)
    return prisma.stockBatch.findUniqueOrThrow({
      where: { id: m.batchId! },
      select: { id: true, remainingQuantity: true, remainingValue: true, status: true },
    })
  }

  const cancelarVenta = async (orderId: string) => {
    const r = await reverseSalePosting({ venueId, orderId, reason: 'prueba de lotes' })
    expect(r.outcome).toBe('REVERSED')
  }

  const lotesDe = (rawMaterialId: string) =>
    prisma.stockBatch.findMany({
      where: { rawMaterialId },
      select: { id: true, remainingQuantity: true, remainingValue: true, costPerUnit: true, status: true },
      orderBy: { receivedDate: 'asc' },
      take: 10,
    })
  const insumoDe = async (rm: string) => {
    const r = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: rm }, select: { currentStock: true, costPerUnit: true } })
    return { saldo: txt(r.currentStock), costo: txt(r.costPerUnit) }
  }
  /** El movimiento de la devolución por venta cancelada (ADJUSTMENT con la orden por referencia). */
  const devolucion = (orderId: string) =>
    prisma.rawMaterialMovement.findMany({
      where: { venueId, reference: orderId, type: RawMaterialMovementType.ADJUSTMENT },
      select: { quantity: true, costImpact: true, batchId: true },
      take: 5,
    })

  /** I1 de un lote: importe inicial + Σ movimientos del lote − importe en venta. Es lo que pagó deuda (0 si no pagó). */
  async function pagoDeDeuda(batchId: string, inicial: string) {
    const l = await prisma.stockBatch.findUniqueOrThrow({ where: { id: batchId }, select: { status: true, remainingValue: true } })
    const enVenta = l.status === BatchStatus.ACTIVE || l.status === BatchStatus.DEPLETED ? N(l.remainingValue ?? 0) : N(0)
    const movs = await prisma.rawMaterialMovement.findMany({ where: { batchId }, select: { costImpact: true }, take: 20 })
    return movs
      .reduce((s, m) => s.add(m.costImpact ?? 0), N(inicial))
      .sub(enVenta)
      .toFixed(2)
  }

  // ── E19: cancelar una venta ─────────────────────────────────────────────────

  describe.each([
    ['apagado = hoy', false],
    ['prendido', true],
  ])('E19 cancelar una venta · %s', (_nombre, prendido) => {
    beforeEach(() => ponerModoDeLotes(prendido ? new Date() : null))

    it('regresa a su lote original: 1 de 3 kg ($10.00) sale con $3.33 y regresa con $3.33', async () => {
      const rm = await insumo('3', '3.3333')
      const a = await lote(rm, '3', '3.3333', '10.00', prendido)
      const orden = await vender(await platillo(rm, '1'))

      await cancelarVenta(orden)

      const [l] = await lotesDe(rm)
      expect([txt(l.remainingQuantity), l.status, txt(l.remainingValue)]).toEqual(['3', BatchStatus.ACTIVE, prendido ? '10' : null])
      expect((await devolucion(orden)).map(m => [txt(m.quantity), txt(m.costImpact), m.batchId])).toEqual([
        ['1', prendido ? '3.33' : null, a],
      ])
      // El costo del insumo no se mueve: nada entró ni se compró (hz:nube0000:na8087e3; antes pasaba a 3.3322 por el centavo).
      expect(await insumoDe(rm)).toEqual({ saldo: '3', costo: '3.3333' })
      if (prendido) expect(await pagoDeDeuda(a, '10.00')).toBe('0.00')
    })

    it('sin lote y con el saldo ya en 0: nace un lote nuevo que vale lo que salió ($3.33)', async () => {
      const rm = await insumo('0', '3.3333')
      const orden = await vender(await platillo(rm, '1')) // saldo −1, salió sin lote a $3.33 (prendido) / $3.3333 (apagado)
      await entrar1kg(rm) // paga la deuda

      await cancelarVenta(orden)

      const nuevo = await loteDeLaDevolucion(orden)
      expect([txt(nuevo.remainingQuantity), nuevo.status, txt(nuevo.remainingValue)]).toEqual([
        '1',
        BatchStatus.ACTIVE,
        prendido ? '3.33' : null,
      ])
      expect((await devolucion(orden)).map(m => [txt(m.quantity), txt(m.costImpact)])).toEqual([['1', prendido ? '3.33' : null]])
      expect((await lotesDe(rm)).map(l => l.status)).toEqual([BatchStatus.DEPLETED, BatchStatus.ACTIVE]) // el del ajuste, agotado
      expect((await insumoDe(rm)).saldo).toBe('1')
      if (prendido) expect(await pagoDeDeuda(nuevo.id, '0')).toBe('0.00')
    })

    it('el caso exacto de la deuda: 2 kg vendidos sin stock ($20), entra 1 kg (saldo −1) → $10 pagan deuda y $10 van al lote', async () => {
      const rm = await insumo('0', '10')
      const orden = await vender(await platillo(rm, '2')) // saldo −2, salió sin lote: $20
      await entrar1kg(rm) // saldo −1

      await cancelarVenta(orden)

      const nuevo = await loteDeLaDevolucion(orden)
      expect([txt(nuevo.remainingQuantity), nuevo.status, txt(nuevo.remainingValue)]).toEqual([
        '1',
        BatchStatus.ACTIVE,
        prendido ? '10' : null,
      ])
      expect((await devolucion(orden)).map(m => [txt(m.quantity), txt(m.costImpact)])).toEqual([['2', prendido ? '20' : null]])
      expect(await insumoDe(rm)).toEqual({ saldo: '1', costo: '10' })
      // I1: el lote nació del movimiento ligado (inicial 0) → 0 + $20 − $10 en venta = $10, lo que pagó deuda.
      if (prendido) expect(await pagoDeDeuda(nuevo.id, '0')).toBe('10.00')
    })

    // El lote nuevo vale lo que SALIÓ, no el vigente × cantidad: se vende a $10/kg y el costo sube a $20 antes de cancelar.
    it('sin lote, con el costo ya en $20 y el saldo en 0: el lote nuevo vale los $10 con que salió, no $20', async () => {
      const rm = await insumo('0', '10')
      const orden = await vender(await platillo(rm, '1')) // saldo −1, salió sin lote a $10 (prendido)
      await prisma.rawMaterial.update({ where: { id: rm }, data: { costPerUnit: N(20), avgCostPerUnit: N(20) } })
      await entrar1kg(rm) // paga la deuda: saldo 0

      await cancelarVenta(orden)

      const nuevo = await loteDeLaDevolucion(orden)
      expect([txt(nuevo.remainingQuantity), nuevo.status, txt(nuevo.remainingValue)]).toEqual([
        '1',
        BatchStatus.ACTIVE,
        prendido ? '10' : null,
      ])
      expect((await devolucion(orden)).map(m => [txt(m.quantity), txt(m.costImpact)])).toEqual([['1', prendido ? '10' : null]])
      if (prendido) expect(await pagoDeDeuda(nuevo.id, '0')).toBe('0.00')
    })

    it('sin lote, con el costo ya en $20 y el saldo en −1: $10 pagan deuda y al lote van $10 (su parte de R2), no $20', async () => {
      const rm = await insumo('0', '10')
      const orden = await vender(await platillo(rm, '2')) // saldo −2, salió sin lote: $20
      await prisma.rawMaterial.update({ where: { id: rm }, data: { costPerUnit: N(20), avgCostPerUnit: N(20) } })
      await entrar1kg(rm) // saldo −1

      await cancelarVenta(orden)

      const nuevo = await loteDeLaDevolucion(orden)
      expect([txt(nuevo.remainingQuantity), nuevo.status, txt(nuevo.remainingValue)]).toEqual([
        '1',
        BatchStatus.ACTIVE,
        prendido ? '10' : null,
      ])
      expect((await devolucion(orden)).map(m => [txt(m.quantity), txt(m.costImpact)])).toEqual([['2', prendido ? '20' : null]])
      if (prendido) expect(await pagoDeDeuda(nuevo.id, '0')).toBe('10.00')
    })

    it('con el saldo en −2: todo paga deuda, no nace lote y el movimiento lleva los $20 sin lote', async () => {
      const rm = await insumo('0', '10')
      const orden = await vender(await platillo(rm, '2')) // saldo −2

      await cancelarVenta(orden)

      expect(await lotesDe(rm)).toHaveLength(0)
      expect((await devolucion(orden)).map(m => [txt(m.quantity), txt(m.costImpact), m.batchId])).toEqual([
        ['2', prendido ? '20' : null, null],
      ])
      expect(await insumoDe(rm)).toEqual({ saldo: '0', costo: '10' })
    })

    // 🔴 hz:nube0000:na8087e3: del 9 al 21-dic, prendido, cancelar promediaba el costo del insumo con lo que valía el LOTE que
    // regresaba. La venta no había movido ese costo, así que regresarla tampoco puede: aquí daba $40 sin que nada cambiara.
    it('🔴 vender y cancelar deja el costo como estaba con dos lotes a distinto costo ($60, no $40)', async () => {
      const rm = await insumo('4', '60')
      const barato = await lote(rm, '2', '20', '40.00', prendido, 120)
      await lote(rm, '2', '100', '200.00', prendido, 60)
      const orden = await vender(await platillo(rm, '2')) // se lleva entero el lote de $20

      await cancelarVenta(orden)

      const [l] = await lotesDe(rm)
      expect([l.id, txt(l.remainingQuantity), l.status, txt(l.remainingValue)]).toEqual([
        barato,
        '2',
        BatchStatus.ACTIVE,
        prendido ? '40' : null,
      ])
      expect(await insumoDe(rm)).toEqual({ saldo: '4', costo: '60' })
    })

    // Corregir a mano el costo del insumo no toca sus lotes: guardan lo que costaron. Aquí daba $52 por kilo y sus recetas subían igual.
    it('🔴 cancelar no trae de regreso el costo que el dueño ya corrigió a mano ($2.50, con su lote a $250)', async () => {
      const rm = await insumo('100', '2.5')
      await lote(rm, '100', '250', '25000.00', prendido)
      const producto = await platillo(rm, '20')
      const orden = await vender(producto)

      await cancelarVenta(orden)

      expect(await insumoDe(rm)).toEqual({ saldo: '100', costo: '2.5' })
      expect(txt((await prisma.recipe.findUniqueOrThrow({ where: { productId: producto } })).totalCost)).toBe('1') // no se recalculó
    })

    // El límite aceptado: con una compra a otro precio entre la venta y su cancelación, el costo se queda en el que dejó la compra.
    it('con una compra en medio, el costo se queda en el de la compra ($20) y cada lote conserva su dinero', async () => {
      const rm = await insumo('2', '10')
      const a = await lote(rm, '2', '10', '20.00', prendido, 120)
      const orden = await vender(await platillo(rm, '2')) // lote A agotado: se llevó sus $20
      // La compra (T6) ya la prueba su suite: aquí se siembra lo que deja, un lote de 2 kg a $20 y el insumo a $20.
      await lote(rm, '2', '20', '40.00', prendido, 60)
      await prisma.rawMaterial.update({ where: { id: rm }, data: { currentStock: N(2), costPerUnit: N(20), avgCostPerUnit: N(20) } })

      await cancelarVenta(orden)

      const [la, lb] = await lotesDe(rm)
      expect([la.id, txt(la.remainingQuantity), la.status]).toEqual([a, '2', BatchStatus.ACTIVE])
      expect([txt(la.remainingValue), txt(lb.remainingValue)]).toEqual(prendido ? ['20', '40'] : [null, null])
      expect(await insumoDe(rm)).toEqual({ saldo: '4', costo: '20' })
      if (prendido) expect(await pagoDeDeuda(a, '20.00')).toBe('0.00')
    })

    it('lote RETENIDO (sobrante de T4): suma lo que regresa a su importe y liberarlo regresa TODO su valor', async () => {
      const rm = await insumo('3', '3.3333')
      const a = await lote(rm, '3', '3.3333', '10.00', prendido)
      const orden = await vender(await platillo(rm, '1')) // lote 2 kg, $6.67
      await quarantineBatch(venueId, a, 'prueba de retención', staffId) // SPOILAGE −$6.67 (prendido)

      await cancelarVenta(orden)

      const [retenido] = await lotesDe(rm)
      expect([txt(retenido.remainingQuantity), retenido.status, txt(retenido.remainingValue)]).toEqual([
        '3',
        BatchStatus.QUARANTINED,
        prendido ? '10' : null,
      ])
      // Lo que llega a un lote retenido no entra al disponible: su movimiento va en cantidad 0 e importe 0 (spec §5).
      expect((await devolucion(orden)).map(m => [txt(m.quantity), txt(m.costImpact)])).toEqual([['0', null]])
      expect((await insumoDe(rm)).saldo).toBe('0')

      await releaseBatchFromQuarantine(venueId, a, 'prueba de liberación', staffId)

      const liberacion = await prisma.rawMaterialMovement.findFirstOrThrow({
        where: { batchId: a, type: RawMaterialMovementType.ADJUSTMENT, quantity: { gt: 0 } },
        select: { quantity: true, costImpact: true },
      })
      // Prendido regresa los $10.00 enteros que guarda el lote; apagado, 3 × 3.3333 como hoy.
      expect([txt(liberacion.quantity), txt(liberacion.costImpact)]).toEqual(['3', prendido ? '10' : '9.9999'])
      expect((await insumoDe(rm)).saldo).toBe('3')
      if (prendido) expect(await pagoDeDeuda(a, '10.00')).toBe('0.00')
    })
  })

  describe('E19 cancelar una venta · prendido', () => {
    beforeEach(() => ponerModoDeLotes(new Date()))

    it('la venta salió de DOS lotes a costos distintos: cada uno recupera lo suyo ($10 a A y $20 a B)', async () => {
      const rm = await insumo('4', '17.5')
      const a = await lote(rm, '1', '10', '10.00', true, 120)
      const b = await lote(rm, '3', '20', '60.00', true, 60)
      const orden = await vender(await platillo(rm, '2')) // 1 kg de A ($10) y 1 kg de B ($20)

      await cancelarVenta(orden)

      expect((await lotesDe(rm)).map(l => [l.id, txt(l.remainingQuantity), l.status, txt(l.remainingValue)])).toEqual([
        [a, '1', BatchStatus.ACTIVE, '10'],
        [b, '3', BatchStatus.ACTIVE, '60'],
      ])
      const regresos = (await devolucion(orden)).map(m => [m.batchId, txt(m.quantity), txt(m.costImpact)])
      expect(regresos).toHaveLength(2)
      expect(regresos).toEqual(
        expect.arrayContaining([
          [a, '1', '10'],
          [b, '1', '20'],
        ]),
      )
      expect(await pagoDeDeuda(a, '10.00')).toBe('0.00')
      expect(await pagoDeDeuda(b, '60.00')).toBe('0.00')
    })

    it('R21: una salida SIN costo guardado (fila vieja) regresa a 1 kg × $5 del costo vigente, no a $0 ni al costo del lote', async () => {
      // Lote y venta de antes de prender (el lote sin importe); la salida se deja sin costo, como una fila vieja.
      await ponerModoDeLotes(null)
      const rm = await insumo('3', '4')
      const a = await lote(rm, '3', '4', '12.00', false)
      const orden = await vender(await platillo(rm, '1'))
      const salidas = await prisma.rawMaterialMovement.updateMany({
        where: { venueId, batchId: a, quantity: { lt: 0 } },
        data: { costImpact: null },
      })
      expect(salidas.count).toBe(1)
      await prisma.rawMaterial.update({ where: { id: rm }, data: { costPerUnit: N(5), avgCostPerUnit: N(5) } })
      await ponerModoDeLotes(new Date())

      await cancelarVenta(orden)

      // El lote parte de su importe inicial (2 kg × $4 = $8) y suma los $5 que regresan.
      const [l] = await lotesDe(rm)
      expect([txt(l.remainingQuantity), l.status, txt(l.remainingValue)]).toEqual(['3', BatchStatus.ACTIVE, '13'])
      expect((await devolucion(orden)).map(m => [txt(m.quantity), txt(m.costImpact), m.batchId])).toEqual([['1', '5', a]])
      // I1 desde que el lote tomó importe (al cancelar, $8): la salida vieja no guardó costo y cuenta $0 → 8 + 0 + 5 − 13 = 0.
      expect(await pagoDeDeuda(a, '8.00')).toBe('0.00')
    })
  })

  // ── E20: cancelar un vale por área que ya consumió ──────────────────────────

  describe.each([
    ['apagado = hoy', false],
    ['prendido', true],
  ])('E20 cancelar un vale por área · %s', (_nombre, prendido) => {
    beforeEach(() => ponerModoDeLotes(prendido ? new Date() : null))

    it('salida de dos lotes a distinto costo (0.5 kg de $40 y 1 kg de un lote de 3 kg por $100): regresa lo que salió', async () => {
      const rm = await insumo('3.5', '20')
      const a = await lote(rm, '0.5', '80', '40.00', prendido, 120)
      const b = await lote(rm, '3', '33.33333333', '100.00', prendido, 60)
      const producto = await platillo(rm, '1.5')
      const ticket = await issueAreaTicket(venueId, {
        idempotencyKey: `issue-t8a-${tag()}`,
        deviceUid,
        lines: [{ clientLineId: 'l1', productId: producto, quantity: '1' }],
      })

      await cancelAreaTicket(venueId, ticket.id, { idempotencyKey: `cancel-t8a-${tag()}`, deviceUid, reason: 'prueba de lotes' })

      const reserva = await prisma.areaTicketInventoryReservation.findFirstOrThrow({
        where: { areaTicketId: ticket.id, inventoryKind: 'RAW_MATERIAL' },
      })
      expect(reserva.status).toBe('RELEASED')
      const regreso = await prisma.rawMaterialMovement.findUniqueOrThrow({ where: { id: reserva.reversalMovementId! } })
      const nuevo = await prisma.stockBatch.findUniqueOrThrow({
        where: { id: regreso.batchId! },
        select: { id: true, remainingQuantity: true, remainingValue: true, costPerUnit: true },
      })
      expect(txt(nuevo.remainingQuantity)).toBe('1.5')
      if (prendido) {
        // R1: el lote A se vacía y se lleva sus $40; del B sale 1 de 3 kg: centavos($100 × 1 ÷ 3) = $33.33. Antes la revisión de
        // ±0.0001 contra «1 × 33.33333333» lo daba por no confiable y regresaba al vigente ($20 × 1.5 = $30).
        expect(txt(nuevo.remainingValue)).toBe('73.33')
        expect(txt(nuevo.costPerUnit)).toBe('48.88666667')
        expect(txt(regreso.costImpact)).toBe('73.33')
        expect(await pagoDeDeuda(a, '40.00')).toBe('0.00')
        expect(await pagoDeDeuda(b, '100.00')).toBe('0.00')
        expect(await pagoDeDeuda(nuevo.id, '0')).toBe('0.00')
      } else {
        // Hoy: 0.5 × 80 + 1 × 33.33333333 = 73.33333333 ÷ 1.5, a 8 decimales; el movimiento, costo del lote × cantidad a 4.
        expect(nuevo.remainingValue).toBeNull()
        expect(txt(nuevo.costPerUnit)).toBe('48.88888889')
        expect(txt(regreso.costImpact)).toBe('73.3333')
      }
      expect((await insumoDe(rm)).saldo).toBe('3.5')
    })
  })
})
