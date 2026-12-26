/**
 * Corregir el costo de un ingrediente corrige también lo que ya tiene (hz:bda06625:D1; founder, 22-dic: «a», «que se corrija solo»),
 * contra PostgreSQL real, con los lotes en centavos prendidos (como en producción).
 *
 * El DUEÑO capturó $250 el kilo en vez de $2.50 y lo corrige en la ficha: lo que tiene pasa a valer el costo nuevo y la siguiente venta
 * suma ése. Lo que entró con orden de compra o desde otra sucursal conserva lo que se pagó, y lo ya vendido no se reescribe.
 */
import { randomUUID } from 'node:crypto'
import { FeatureCategory, InterVenueTransferMode, Prisma, PurchaseOrderStatus, RawMaterialMovementType, Unit } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { adjustStock, createRawMaterial, updateRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { getBatchesForRawMaterial, quarantineBatch, releaseBatchFromQuarantine } from '@/services/dashboard/fifoBatch.service'
import {
  createInterVenueTransfer,
  dispatchInterVenueTransfer,
  receiveInterVenueTransfer,
} from '@/services/dashboard/interVenueTransfer.service'
import { getGlobalMovements } from '@/services/dashboard/productInventory.service'
import { receiveAllItems } from '@/services/dashboard/purchaseOrder.service'
import { getInventoryValuation, getIngredientUsageReport } from '@/services/dashboard/report.service'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { ponerModoDeLotes } from '@tests/__helpers__/modoDeLotes'

jest.setTimeout(60_000)

const N = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v)

describe('corregir el costo de un ingrediente con existencia', () => {
  let orgId: string, venueId: string, categoryId: string, staffId: string
  let n = 0
  const tag = () => `${Date.now()}-${++n}`

  // Un negocio por prueba: el costo de ventas del periodo es de todo el negocio.
  beforeEach(async () => {
    await ponerModoDeLotes(new Date())
    orgId = (await prisma.organization.create({ data: { name: `Org ${tag()}`, email: `cc-${tag()}@example.test`, phone: '5555555555' } }))
      .id
    venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V ${tag()}`, slug: `vcc-${tag()}`, status: 'ACTIVE' } }))
      .id
    categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Cat', slug: `ccc-${tag()}` } })).id
    staffId = (await prisma.staff.create({ data: { email: `cc-${tag()}@example.test`, firstName: 'Prueba', lastName: 'Costo' } })).id
  })
  afterEach(() => ponerModoDeLotes(null))

  /** Alta en la ficha del ingrediente, con su existencia inicial. */
  const alta = async (costo: number, existencia: number) =>
    (
      await createRawMaterial(
        venueId,
        {
          name: `Harina ${tag()}`,
          sku: `MP-${tag()}`,
          category: 'GRAINS',
          currentStock: existencia,
          unit: Unit.KILOGRAM,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: costo,
          avgCostPerUnit: costo,
          perishable: false,
        } as any,
        { staffId },
      )
    ).id

  /** El DUEÑO escribe el costo y guarda: lo que manda la ficha del DASHBOARD. */
  const corregirCosto = (rawMaterialId: string, costo: number) =>
    updateRawMaterial(venueId, rawMaterialId, { costPerUnit: costo, avgCostPerUnit: costo } as any, staffId)

  async function vender1Kg(rawMaterialId: string) {
    const p = await prisma.product.create({
      data: { venueId, categoryId, name: `Pan ${tag()}`, sku: `P-${tag()}`, price: '100', trackInventory: true, inventoryMethod: 'RECIPE' },
    })
    await prisma.recipe.create({
      data: { productId: p.id, totalCost: N(1), lines: { create: [{ rawMaterialId, quantity: N(1), unit: Unit.KILOGRAM }] } },
    })
    const order = await prisma.order.create({
      data: { venueId, orderNumber: `CC-${tag()}`, subtotal: N(100), taxAmount: N(0), total: N(100) },
    })
    const item = await prisma.orderItem.create({
      data: { orderId: order.id, productId: p.id, quantity: 1, unitPrice: N(100), taxAmount: N(0), total: N(100) },
    })
    const posting = await prisma.$transaction(tx =>
      createSalePostingInTx(tx, {
        venueId,
        orderId: order.id,
        items: [{ id: item.id, productId: p.id, quantity: 1, modifiers: [] as any }],
      }),
    )
    await aplicarHastaQueDescuente(posting.id)
  }

  // Como en producción: si el descuento choca (el lote lo tiene otra venta o la corrección) el vale queda PARTIAL_FAILED y
  // `inventory-posting-sweeper` lo vuelve a aplicar, con el mismo tope de 15 intentos.
  async function aplicarHastaQueDescuente(postingId: string) {
    let issues: unknown = []
    for (let intento = 1; intento <= 15; intento++) {
      const r = await applySalePosting(postingId)
      // En esta prueba nadie más toma el vale: `null` no es «ya lo aplicó otro», es que algo anda mal.
      if (!r) throw new Error(`No se pudo reclamar el vale en el intento ${intento}; issues previos: ${JSON.stringify(issues)}`)
      if (r.applied) return
      issues = r.issues
      await new Promise(res => setTimeout(res, 30))
    }
    throw new Error(`La venta no descontó tras 15 intentos: ${JSON.stringify(issues)}`)
  }

  const costoDeVentas = async () =>
    (await computePeriodCogsCents(venueId, new Date(Date.now() - 86_400_000), new Date(Date.now() + 1000))) / 100
  const valorDeLosLotes = async (rawMaterialId: string) =>
    Number(
      (await prisma.stockBatch.aggregate({ where: { rawMaterialId, status: 'ACTIVE' }, _sum: { remainingValue: true } }))._sum
        .remainingValue,
    )

  it('la venta de después suma el costo corregido ($2.50), no el mal capturado ($250)', async () => {
    const harina = await alta(250, 10)
    await corregirCosto(harina, 2.5)
    await vender1Kg(harina)

    expect(await costoDeVentas()).toBe(2.5)
  })

  it('lo que valen los lotes es lo que dice «Valor del inventario» ($25.00)', async () => {
    const harina = await alta(250, 10)
    await corregirCosto(harina, 2.5)

    const valuacion = (await getInventoryValuation(venueId)).summary.totalCurrentValue
    expect(valuacion).toBe(25)
    expect(await valorDeLosLotes(harina)).toBe(valuacion)
  })

  it('lo que se vendió antes de corregir no se reescribe', async () => {
    const harina = await alta(250, 10)
    await vender1Kg(harina)
    await corregirCosto(harina, 2.5)

    expect(await costoDeVentas()).toBe(250)
  })

  it('la salida de hoy, a mano: «Ajustar Stock» +9 y luego −9 cambia el lote mal capturado por uno al costo corregido, sin tocar el costo de ventas', async () => {
    const harina = await alta(250, 10)
    await vender1Kg(harina)
    await corregirCosto(harina, 2.5)
    // Primero sube y luego baja: la baja se lleva lo más viejo (lo mal capturado) y la existencia nunca pasa por 0.
    for (const quantity of [9, -9])
      await adjustStock(
        venueId,
        harina,
        { quantity, type: RawMaterialMovementType.ADJUSTMENT, reason: 'Corrección de costo' } as any,
        staffId,
      )

    expect(Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: harina } })).currentStock)).toBe(9)
    expect(await valorDeLosLotes(harina)).toBe(22.5)
    expect(await costoDeVentas()).toBe(250)
    await vender1Kg(harina)
    expect(await costoDeVentas()).toBe(252.5)
  })

  // ── qué lotes ──────────────────────────────────────────────────────────────

  const lotes = async (rawMaterialId: string) =>
    (
      await prisma.stockBatch.findMany({
        where: { rawMaterialId },
        select: { id: true, remainingQuantity: true, remainingValue: true, costPerUnit: true, status: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 10,
      })
    ).map(l => ({
      id: l.id,
      q: Number(l.remainingQuantity),
      vale: Number(l.remainingValue),
      costo: Number(l.costPerUnit),
      status: l.status,
    }))
  const correcciones = (rawMaterialId: string) =>
    prisma.rawMaterialMovement.findMany({
      where: { rawMaterialId, reason: { startsWith: 'Corrección de costo' } },
      orderBy: { createdAt: 'asc' },
      take: 10,
    })
  const errorDe = (p: Promise<unknown>) =>
    p.then(
      () => null,
      (e: unknown) => e as { statusCode?: number; message?: string },
    )

  /** Recibe `kilos` a `precio` con una orden de compra, por el servicio de siempre. */
  async function comprar(rawMaterialId: string, kilos: number, precio: number) {
    const supplier = await prisma.supplier.create({ data: { venueId, name: `Proveedor ${tag()}` } })
    const total = N(kilos).mul(precio)
    const oc = await prisma.purchaseOrder.create({
      data: {
        venueId,
        supplierId: supplier.id,
        orderNumber: `OC-${tag()}`,
        status: PurchaseOrderStatus.CONFIRMED,
        orderDate: new Date(),
        subtotal: total,
        taxAmount: N(0),
        total,
        items: { create: [{ rawMaterialId, quantityOrdered: N(kilos), unit: Unit.KILOGRAM, unitPrice: N(precio), total }] },
      },
    })
    await receiveAllItems(venueId, oc.id, { receivedDate: new Date().toISOString() } as any, staffId)
  }

  it('la promesa: 10 kg a mano a $250 y 5 de una orden a $3; se vende 1, se corrige a $2.50, y sólo lo comprado conserva su precio', async () => {
    const harina = await alta(250, 10)
    await comprar(harina, 5, 3)
    await vender1Kg(harina)
    const [aMano, comprado] = await lotes(harina)
    const res = await corregirCosto(harina, 2.5)

    expect(await lotes(harina)).toEqual([
      { ...aMano, vale: 22.5 },
      { ...comprado, vale: 15 },
    ])
    // La lista de lotes (MCP `stock_batches`) trae lo que vale hoy cada uno, no sólo el costo con que entró.
    expect((await getBatchesForRawMaterial(venueId, harina)).map(l => Number(l.remainingValue))).toEqual([22.5, 15])
    // Lo que el panel le dice al DUEÑO: todo lo que tiene en venta, lo comprado incluido.
    expect(res.stockCostCorrection).toEqual({ before: 2265, after: 37.5, keptOwnPrice: true })
    for (let i = 0; i < 10; i++) await vender1Kg(harina)
    // $250 de antes + 9 kg a $2.50 + 1 kg comprado a $3
    expect(await costoDeVentas()).toBe(275.5)
  })

  it('lo que llegó de otra sucursal conserva el valor con que salió', async () => {
    const feature = await prisma.feature.upsert({
      where: { code: 'INVENTORY_TRACKING' },
      update: {},
      create: { code: 'INVENTORY_TRACKING', name: 'Inventario', category: FeatureCategory.OPERATIONS, monthlyPrice: 0 },
    })
    const destinoVenue = (
      await prisma.venue.create({ data: { organizationId: orgId, name: `D ${tag()}`, slug: `vccd-${tag()}`, status: 'ACTIVE' } })
    ).id
    await prisma.venueFeature.createMany({
      data: [venueId, destinoVenue].map(v => ({ venueId: v, featureId: feature.id, monthlyPrice: 0 })),
    })
    const origen = await alta(4, 10)
    const destino = await prisma.rawMaterial.create({
      data: {
        venueId: destinoVenue,
        name: `Harina ${tag()}`,
        sku: `MP-${tag()}`,
        currentStock: 0,
        unit: Unit.KILOGRAM,
        unitType: 'WEIGHT',
        minimumStock: 0,
        reorderPoint: 0,
        costPerUnit: 4,
        avgCostPerUnit: 4,
      },
    })
    const t = await createInterVenueTransfer(
      venueId,
      {
        mode: InterVenueTransferMode.PUSH,
        sourceVenueId: venueId,
        destinationVenueId: destinoVenue,
        items: [{ sourceRawMaterialId: origen, destinationRawMaterialId: destino.id, quantity: '3' }],
      },
      staffId,
    )
    const items = [{ itemId: t.items[0].id, quantity: '3' }]
    await dispatchInterVenueTransfer(venueId, t.id, { idempotencyKey: randomUUID(), items }, staffId)
    await receiveInterVenueTransfer(destinoVenue, t.id, { idempotencyKey: randomUUID(), items }, staffId)

    const res = await updateRawMaterial(destinoVenue, destino.id, { costPerUnit: 1 } as any, staffId)
    expect((await lotes(destino.id)).map(l => l.vale)).toEqual([12])
    expect(await correcciones(destino.id)).toHaveLength(0)
    expect(res.stockCostCorrection).toEqual({ before: 12, after: 12, keptOwnPrice: true })
  })

  it('un lote retenido no se toca, y se dice: al liberarlo entra con lo mismo que salió', async () => {
    const harina = await alta(250, 10)
    const [lote] = await lotes(harina)
    await quarantineBatch(venueId, lote.id, 'revisión', staffId)
    const res = await corregirCosto(harina, 2.5)
    expect((await lotes(harina))[0].vale).toBe(2500)
    expect(await correcciones(harina)).toHaveLength(0)
    expect(res.stockCostCorrection).toEqual({ before: 0, after: 0, keptOwnPrice: true })

    await releaseBatchFromQuarantine(venueId, lote.id, 'está bien', staffId)
    const entrada = await prisma.rawMaterialMovement.findFirstOrThrow({ where: { rawMaterialId: harina }, orderBy: { createdAt: 'desc' } })
    expect(Number(entrada.costImpact)).toBe(2500)
  })

  // ── el rastro y la repetición ──────────────────────────────────────────────

  it('deja un renglón por lote, de 0 kg, con la diferencia en pesos, el lote y quién lo hizo; guardar otra vez lo mismo no deja otro', async () => {
    const harina = await alta(250, 10)
    const [lote] = await lotes(harina)
    await corregirCosto(harina, 2.5)
    const repetido = await corregirCosto(harina, 2.5)
    expect(repetido.stockCostCorrection).toBeUndefined()

    const renglones = await correcciones(harina)
    expect(renglones).toHaveLength(1)
    expect(renglones[0]).toMatchObject({
      type: 'ADJUSTMENT',
      batchId: lote.id,
      createdBy: staffId,
      reason: 'Corrección de costo: lo que había valía $2,500.00 y ahora vale $25.00',
    })
    expect([renglones[0].quantity, renglones[0].costImpact, renglones[0].previousStock, renglones[0].newStock].map(Number)).toEqual([
      0, -2475, 10, 10,
    ])
    // I1 (D41): el importe del lote en venta es la suma de sus movimientos.
    const suma = await prisma.rawMaterialMovement.aggregate({ where: { batchId: lote.id }, _sum: { costImpact: true } })
    expect(Number(suma._sum.costImpact)).toBe(25)
  })

  it('en el Historial se ve con sus pesos y con quién lo hizo', async () => {
    await prisma.staffVenue.create({ data: { staffId, venueId, role: 'OWNER' } })
    const harina = await alta(250, 10)
    await corregirCosto(harina, 2.5)
    const { data } = await getGlobalMovements(venueId, { page: 1, limit: 50 })
    expect(data[0]).toMatchObject({ quantity: 0, totalCost: -2475, previousStock: 10, newStock: 10, staffName: 'Prueba Costo' })
  })

  it('en el Historial también sale el nombre del dueño de la organización, que no está dado de alta en la sucursal (Codex código r1 #4)', async () => {
    await prisma.staffOrganization.create({ data: { staffId, organizationId: orgId, role: 'OWNER' } })
    const harina = await alta(250, 10)
    await corregirCosto(harina, 2.5)
    const renglon = (await getGlobalMovements(venueId, { page: 1, limit: 50 })).data[0]
    // Sin precio por unidad: el de hoy cambiaría el pasado en el exporte.
    expect(renglon).toMatchObject({ staffName: 'Prueba Costo', cost: 0, totalCost: -2475 })
  })

  it('cambiar otra cosa de la ficha no toca los lotes ni deja renglón', async () => {
    const harina = await alta(250, 10)
    const antes = await lotes(harina)
    const res = await updateRawMaterial(venueId, harina, { name: `Harina fina ${tag()}` } as any, staffId)
    expect(res.stockCostCorrection).toBeUndefined()
    expect(await lotes(harina)).toEqual(antes)
  })

  it('sin existencia no hay nada que corregir ni que decir', async () => {
    const harina = await alta(250, 0)
    expect((await corregirCosto(harina, 2.5)).stockCostCorrection).toBeUndefined()
    expect(await correcciones(harina)).toHaveLength(0)
  })

  it('«Uso de ingredientes» no cuenta la corrección como uso', async () => {
    const harina = await alta(250, 10)
    await vender1Kg(harina)
    const uso = async () =>
      ((await getIngredientUsageReport(venueId, new Date(Date.now() - 86_400_000), new Date(Date.now() + 1000))) as any).materials
    await prisma.rawMaterial.update({ where: { id: harina }, data: { costPerUnit: 2.5 } })
    const antes = JSON.stringify(await uso())
    await prisma.rawMaterial.update({ where: { id: harina }, data: { costPerUnit: 250 } })
    await corregirCosto(harina, 2.5)
    expect(JSON.stringify(await uso())).toBe(antes)
    // Ni mete al reporte un ingrediente que en ese periodo sólo se corrigió (Codex código r1 #3).
    const azucar = await alta(250, 10)
    await new Promise(r => setTimeout(r, 20)) // el alta queda antes del periodo
    const desde = new Date()
    await corregirCosto(azucar, 2.5)
    expect(((await getIngredientUsageReport(venueId, desde, new Date(Date.now() + 1000))) as any).materials).toEqual([])
  })

  // ── cuando no se puede ─────────────────────────────────────────────────────

  it('una venta tiene tomado el lote en ese instante: 409 y no cambia nada, tampoco el costo', async () => {
    const harina = await alta(250, 10)
    const [lote] = await lotes(harina)
    let soltar!: () => void
    const suelto = new Promise<void>(r => (soltar = r))
    let tomado!: () => void
    const yaTomado = new Promise<void>(r => (tomado = r))
    const venta = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "StockBatch" WHERE id = ${lote.id} FOR UPDATE`
        tomado()
        await suelto
      },
      { timeout: 20_000 },
    )
    await yaTomado
    const error = await errorDe(corregirCosto(harina, 2.5))
    soltar()
    await venta

    expect(error).toMatchObject({ statusCode: 409 })
    expect(Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: harina } })).costPerUnit)).toBe(250)
    expect(await lotes(harina)).toEqual([lote])
    expect(await correcciones(harina)).toHaveLength(0)
  })

  it('ventas y corrección de verdad al mismo tiempo: cada lote sigue cuadrando con sus movimientos', async () => {
    const harina = await alta(250, 10)
    const corregirHastaQuePase = async () => {
      for (let i = 0; ; i++) {
        const error = await errorDe(corregirCosto(harina, 2.5))
        if (!error) return
        if (error.statusCode !== 409 || i > 20) throw error
        await new Promise(r => setTimeout(r, 30))
      }
    }
    await Promise.all([vender1Kg(harina), corregirHastaQuePase(), vender1Kg(harina), vender1Kg(harina)])
    expect(await lotes(harina)).toMatchObject([{ q: 7, vale: 17.5 }])
    expect(await correcciones(harina)).toHaveLength(1)
    for (const l of await lotes(harina)) {
      const suma = await prisma.rawMaterialMovement.aggregate({ where: { batchId: l.id }, _sum: { costImpact: true } })
      expect(Number(suma._sum.costImpact)).toBe(l.vale)
    }
  })

  it('«Ajustar Stock» +1 que empezó antes de la corrección y termina después: el lote nuevo nace al costo corregido (Codex r2 #1)', async () => {
    const harina = await alta(250, 1)
    let soltar!: () => void
    const suelto = new Promise<void>(r => (soltar = r))
    let tomado!: () => void
    const yaTomado = new Promise<void>(r => (tomado = r))
    const correccion = prisma.$transaction(
      async tx => {
        await tx.rawMaterial.update({
          where: { id: harina },
          data: { costPerUnit: 2.5, avgCostPerUnit: 2.5, perishable: true, shelfLifeDays: 1 },
        })
        tomado()
        await suelto
      },
      { timeout: 20_000 },
    )
    await yaTomado
    const entrada = adjustStock(venueId, harina, { quantity: 1, type: RawMaterialMovementType.ADJUSTMENT, reason: 'llegó' } as any, staffId)
    // La entrada ya leyó los $250 y espera el ingrediente: sin esa espera la prueba no ejercita la relectura.
    for (let i = 0; ; i++) {
      const [{ esperan }] = await prisma.$queryRaw<{ esperan: number }[]>`
        SELECT count(*)::int AS esperan FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%"RawMaterial"%'`
      if (esperan > 0) break
      if (i > 100) throw new Error('la entrada nunca esperó el ingrediente')
      await new Promise(r => setTimeout(r, 50))
    }
    soltar()
    await Promise.all([correccion, entrada])

    const nuevo = (await lotes(harina))[1]
    expect(nuevo).toMatchObject({ q: 1, vale: 2.5, costo: 2.5 })
    // Y con la caducidad de esa misma edición: nada de costo nuevo con vida útil vieja (Codex código r1 #2).
    expect((await prisma.stockBatch.findUniqueOrThrow({ where: { id: nuevo.id } })).expirationDate).not.toBeNull()
    const mov = await prisma.rawMaterialMovement.findFirstOrThrow({ where: { batchId: nuevo.id } })
    expect(Number(mov.costImpact)).toBe(2.5)
  })

  it('el tope cuenta lo que ya salió del lote: si esa venta se cancela, el importe todavía cabe (Codex r2 #8)', async () => {
    const harina = await alta(10_000, 10)
    await vender1Kg(harina)
    // 9 kg a $111,111 son $999,999, que caben; con los $10,000 del kilo vendido, ya no.
    expect(await errorDe(corregirCosto(harina, 111_111))).toMatchObject({ statusCode: 400 })
    expect((await lotes(harina))[0].vale).toBe(90_000)
    // Y cuenta lo que de verdad salió, no el costo con que entró: tras corregir, otro kilo sale a $100,000 (Codex código r1 #1).
    await corregirCosto(harina, 100_000)
    await vender1Kg(harina)
    expect(await errorDe(corregirCosto(harina, 115_000))).toMatchObject({ statusCode: 400 }) // $920,000 + $110,000
    expect((await lotes(harina))[0].vale).toBe(800_000)
  })

  it('el tope sólo cuenta ventas: ni un «Uso» a mano que entra lo afloja, ni uno que sale lo aprieta (Codex código r3)', async () => {
    const aMano = (id: string, quantity: number, type: RawMaterialMovementType = RawMaterialMovementType.USAGE) =>
      adjustStock(venueId, id, { quantity, type, reason: 'a mano' } as any, staffId)
    const entra = await alta(10, 0)
    // Un «Uso» que suma ya no se acepta (hz:77bc0e80:D41): así quedaron guardados los de antes.
    await aMano(entra, 1000, RawMaterialMovementType.ADJUSTMENT)
    await prisma.rawMaterialMovement.updateMany({
      where: { rawMaterialId: entra, quantity: 1000 },
      data: { type: RawMaterialMovementType.USAGE },
    })
    expect(await errorDe(corregirCosto(entra, 1000))).toMatchObject({ statusCode: 400 }) // $1,000,000 justos no caben
    const sale = await alta(200, 1000)
    await aMano(sale, -500)
    await corregirCosto(sale, 1800)
    expect((await lotes(sale))[0]).toMatchObject({ q: 500, vale: 900_000 })
  })

  it('el tope no cuenta lo que ya regresó: retener y liberar dos veces, o cancelar la venta, no estorban la corrección (Codex código r2 #1)', async () => {
    const harina = await alta(60_000, 10)
    const [lote] = await lotes(harina)
    for (let i = 0; i < 2; i++) {
      await quarantineBatch(venueId, lote.id, 'revisión', staffId)
      await releaseBatchFromQuarantine(venueId, lote.id, 'está bien', staffId)
    }
    for (let i = 0; i < 9; i++) await vender1Kg(harina)
    const ventas = await prisma.order.findMany({ where: { venueId }, select: { id: true }, take: 10 })
    for (const v of ventas) await reverseSalePosting({ venueId, orderId: v.id, reason: 'prueba', staffId })
    expect((await lotes(harina))[0]).toMatchObject({ q: 10, vale: 600_000 })
    await corregirCosto(harina, 50_000) // $500,000: con los $540,000 que salieron y ya regresaron no cabría
    expect((await lotes(harina))[0].vale).toBe(500_000)
  })

  it('un costo con el que lo que hay no cabe se rechaza en llano y no cambia nada', async () => {
    const harina = await alta(250, 10)
    const antes = await lotes(harina)
    const error = await errorDe(corregirCosto(harina, 250_000))
    expect(error).toMatchObject({ statusCode: 400 })
    expect(error?.message).toMatch(/costo/i)
    expect(Number((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: harina } })).costPerUnit)).toBe(250)
    expect(await lotes(harina)).toEqual(antes)
  })

  it('$0 con «Lo hacemos aquí»: lo que hay pasa a valer $0', async () => {
    const pan = await alta(250, 10)
    await updateRawMaterial(venueId, pan, { costPerUnit: 0, producedInHouse: true } as any, staffId)
    expect((await lotes(pan))[0].vale).toBe(0)
    await vender1Kg(pan)
    expect(await costoDeVentas()).toBe(0)
  })
})
