/**
 * La póliza de costo de ventas sigue al costo que LEE el panel, y cada sucursal lleva la suya (hz:7dc9092c:D5).
 *
 * 🔴 POR QUÉ EXISTE: la póliza comparaba el costo de UNA sucursal contra lo ya registrado de TODO el RFC (la segunda sucursal
 * de un mismo RFC se quedaba sin registrar) y sólo podía subir: un pedido cancelado bajaba el costo en el panel y el libro se
 * quedaba arriba. Ahora cada sucursal cuenta sólo sus pólizas y la diferencia va con signo: si el costo baja, un ajuste
 * «DEBE Inventario / HABER Costo de ventas».
 *
 * Contra PostgreSQL real: la llave única de la póliza, la lectura sin cancelados y dos generaciones a la vez no los dice un mock.
 */
import { Prisma, RawMaterialMovementType, Unit, UnitType, BatchStatus } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'

import prisma from '@/utils/prismaClient'
import { computePeriodCogsCentsRange, generateCogsPolicyForVenue } from '@/services/fiscal/cogs.service'
import { getMappings } from '@/services/fiscal/accountMapping.service'
import { postJournalEntry } from '@/services/fiscal/journalEntry.service'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'
import { limpiarNegocios, nuevoNegocio, type Negocio } from './exclusionContable.fixtures'

const N = (v: number) => new Prisma.Decimal(v)
const periodo = formatInTimeZone(new Date(), 'America/Mexico_City', 'yyyy-MM')
const [anio, mes] = periodo.split('-').map(Number)
const ultimoDia = `${periodo}-${new Date(Date.UTC(anio, mes, 0)).getUTCDate()}`

describe('póliza de costo de ventas por sucursal, que también baja (hz:7dc9092c:D5)', () => {
  let x: Negocio
  let centro: string, norte: string
  let costoAcct: string, inventarioAcct: string
  const insumoDe = new Map<string, { rawMaterialId: string; batchId: string; productId: string }>()

  async function sucursalConInsumo(venueId: string) {
    const etiqueta = `${venueId.slice(-6)}-${Date.now()}`
    const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Cat', slug: `d5-${etiqueta}` } })).id
    const productId = (
      await prisma.product.create({ data: { venueId, categoryId, name: 'Plato', sku: `D5-${etiqueta}`, price: '100.00' } })
    ).id
    const rawMaterialId = (
      await prisma.rawMaterial.create({
        data: {
          venueId,
          name: 'Insumo',
          sku: `D5-MP-${etiqueta}`,
          currentStock: N(1000),
          unit: Unit.KILOGRAM,
          unitType: UnitType.WEIGHT,
          minimumStock: N(0),
          reorderPoint: N(0),
          costPerUnit: N(1),
          avgCostPerUnit: N(1),
        },
      })
    ).id
    const batchId = (
      await prisma.stockBatch.create({
        data: {
          rawMaterialId,
          venueId,
          batchNumber: `D5-L-${etiqueta}`,
          initialQuantity: N(1000),
          remainingQuantity: N(1000),
          unit: Unit.KILOGRAM,
          costPerUnit: N(1),
          receivedDate: new Date(),
          status: BatchStatus.ACTIVE,
        },
      })
    ).id
    insumoDe.set(venueId, { rawMaterialId, batchId, productId })
  }

  /** Una venta ya aplicada con su vale: `pesos` de insumo salieron hoy. */
  async function venta(venueId: string, pesos: number): Promise<string> {
    const { rawMaterialId, batchId, productId } = insumoDe.get(venueId)!
    const order = await prisma.order.create({
      data: {
        venueId,
        orderNumber: `D5-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        total: N(100),
        subtotal: N(100),
        taxAmount: N(0),
        tipAmount: N(0),
      },
    })
    const posting = await prisma.inventoryPosting.create({
      data: {
        venueId,
        sourceKind: 'ORDER',
        sourceId: order.id,
        effectKind: 'SALE',
        orderId: order.id,
        status: 'APPLIED',
        appliedAt: new Date(),
      },
    })
    const linea = await prisma.inventoryPostingLine.create({
      data: { postingId: posting.id, effectKey: 'l1', productId, expectedQuantityBase: N(1), appliedQuantityBase: N(1), status: 'APPLIED' },
    })
    await prisma.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        batchId,
        type: RawMaterialMovementType.USAGE,
        quantity: N(-1),
        unit: Unit.KILOGRAM,
        previousStock: N(1000),
        newStock: N(999),
        costImpact: N(-pesos),
        postingLineId: linea.id,
        reference: order.id,
      },
    })
    return order.id
  }

  const cancelar = async (venueId: string, orderId: string) =>
    expect((await reverseSalePosting({ venueId, orderId, reason: 'pedido cancelado' })).outcome).toBe('REVERSED')

  /** Lo que el panel lee como costo del mes. */
  const panel = (venueId: string) => computePeriodCogsCentsRange(venueId, `${periodo}-01`, ultimoDia)

  /** Saldo de una cuenta en las pólizas de costo de la sucursal (cargos − abonos), en centavos. */
  async function saldo(venueId: string, ledgerAccountId: string): Promise<number> {
    const r = await prisma.journalLine.aggregate({
      where: { ledgerAccountId, journalEntry: { venueId, source: 'COGS', period: periodo } },
      _sum: { debitCents: true, creditCents: true },
    })
    return (r._sum.debitCents ?? 0) - (r._sum.creditCents ?? 0)
  }

  const llaves = async (venueId: string) =>
    (
      await prisma.journalEntry.findMany({
        where: { venueId, source: 'COGS', period: periodo },
        select: { idempotencyKey: true },
        orderBy: { folio: 'asc' },
        take: 50,
      })
    ).map(e => e.idempotencyKey)

  beforeAll(async () => {
    x = await nuevoNegocio()
    centro = x.venueId
    // Norte: otra sucursal de la MISMA organización y el MISMO RFC (comparte catálogo y mapeos).
    norte = (
      await prisma.venue.create({
        data: {
          organizationId: x.organizationId,
          name: `Norte ${x.rfc}`,
          slug: `d5-norte-${x.rfc}`.toLowerCase(),
          rfc: x.rfc,
          seatCapExempt: true,
        },
      })
    ).id
    await sucursalConInsumo(centro)
    await sucursalConInsumo(norte)
    const m = await getMappings(centro)
    costoAcct = m.mappings.find(r => r.movementType === 'COST_OF_GOODS_SOLD')!.account!.id
    inventarioAcct = m.mappings.find(r => r.movementType === 'INVENTORY')!.account!.id
  })

  afterAll(async () => {
    if (!x) return
    for (const venueId of [centro, norte].filter(Boolean)) {
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId } })
      await prisma.inventoryPostingLine.deleteMany({ where: { posting: { venueId } } })
      await prisma.inventoryPosting.deleteMany({ where: { venueId } })
      await prisma.stockBatch.deleteMany({ where: { venueId } })
      await prisma.rawMaterial.deleteMany({ where: { venueId } })
    }
    if (norte) {
      await prisma.journalEntry.deleteMany({ where: { venueId: norte } })
      await prisma.order.deleteMany({ where: { venueId: norte } })
      await prisma.product.deleteMany({ where: { venueId: norte } })
      await prisma.menuCategory.deleteMany({ where: { venueId: norte } })
      await prisma.activityLog.deleteMany({ where: { venueId: norte } })
      await prisma.venue.deleteMany({ where: { id: norte } })
    }
    await limpiarNegocios()
  })

  it('🔴 dos sucursales con el mismo RFC: cada una registra su costo completo, también la que ya tenía «sólo la diferencia»', async () => {
    await venta(centro, 100)
    await venta(norte, 60)
    // Norte ya tenía una póliza de antes de D5 por $20 (la llave vieja por total): la «diferencia» que dejaba el cálculo viejo.
    await postJournalEntry(
      norte,
      {
        date: `${periodo}-01`,
        source: 'COGS',
        idempotencyKey: `cogs:${norte}:${periodo}:t2000`,
        concept: `Costo de ventas ${periodo}`,
        lines: [
          { ledgerAccountId: costoAcct, debitCents: 2000, creditCents: 0 },
          { ledgerAccountId: inventarioAcct, debitCents: 0, creditCents: 2000 },
        ],
      },
      { staffId: null },
    )

    expect(await generateCogsPolicyForVenue(centro, periodo)).toEqual({ posted: true, cogsCents: 10000 })
    // Antes de D5: comparaba sus $60 contra los $100 + $20 de todo el RFC y no registraba nada.
    expect(await generateCogsPolicyForVenue(norte, periodo)).toEqual({ posted: true, cogsCents: 6000 })

    expect(await saldo(centro, costoAcct)).toBe(10000)
    expect(await saldo(norte, costoAcct)).toBe(6000)
    expect(await saldo(norte, inventarioAcct)).toBe(-6000)
    expect(await llaves(norte)).toEqual([`cogs:${norte}:${periodo}:t2000`, `cogs:${norte}:${periodo}:n1`])
  })

  it('🔴 un pedido cancelado baja el costo y el libro baja solo, con un ajuste', async () => {
    const extra = await venta(centro, 40)
    expect(await generateCogsPolicyForVenue(centro, periodo)).toEqual({ posted: true, cogsCents: 14000 })
    await cancelar(centro, extra)
    expect(await panel(centro)).toBe(10000)

    expect(await generateCogsPolicyForVenue(centro, periodo)).toEqual({ posted: true, cogsCents: 10000 })
    const ajuste = await prisma.journalEntry.findFirstOrThrow({
      where: { venueId: centro, idempotencyKey: `cogs:${centro}:${periodo}:n2` },
      select: { concept: true, lines: { select: { ledgerAccountId: true, debitCents: true, creditCents: true } } },
    })
    expect(ajuste.concept).toBe(`Ajuste de costo de ventas ${periodo} (inventario devuelto por cancelaciones o reembolsos)`)
    expect(ajuste.lines).toEqual(
      expect.arrayContaining([
        { ledgerAccountId: inventarioAcct, debitCents: 4000, creditCents: 0 },
        { ledgerAccountId: costoAcct, debitCents: 0, creditCents: 4000 },
      ]),
    )
    expect(await saldo(centro, costoAcct)).toBe(await panel(centro))
  })

  it('sube-baja-sube: el libro termina igual al panel, sin repetir llaves; sin cambios no registra nada', async () => {
    const a = await venta(centro, 25)
    await generateCogsPolicyForVenue(centro, periodo)
    await cancelar(centro, a)
    await generateCogsPolicyForVenue(centro, periodo)
    await venta(centro, 7)
    await generateCogsPolicyForVenue(centro, periodo)

    expect(await saldo(centro, costoAcct)).toBe(10700)
    expect(await panel(centro)).toBe(10700)
    const k = await llaves(centro)
    expect(new Set(k).size).toBe(k.length)
    expect(await generateCogsPolicyForVenue(centro, periodo)).toEqual({ posted: false, cogsCents: 10700, reason: 'upToDate' })
  })

  it('🔴 dos generaciones a la vez: una sola póliza nueva, y el libro cuadra', async () => {
    await venta(norte, 30)
    const antes = (await llaves(norte)).length
    // Las dos pueden decir «generada» (la segunda recibe la misma póliza por su llave): lo que importa es que haya UNA nueva.
    const r = await Promise.all([generateCogsPolicyForVenue(norte, periodo), generateCogsPolicyForVenue(norte, periodo)])
    expect(r.map(v => v.cogsCents)).toEqual([9000, 9000])
    expect((await llaves(norte)).length).toBe(antes + 1)
    expect(await saldo(norte, costoAcct)).toBe(9000)
  })

  it('🔴 cambiar la cuenta de costo en el mapeo no vuelve a cargar lo ya registrado', async () => {
    const otra = await prisma.ledgerAccount.findFirstOrThrow({
      where: { organizationId: x.organizationId, rfc: x.rfc, isPostable: true, isActive: true, id: { notIn: [costoAcct, inventarioAcct] } },
      select: { id: true },
    })
    const mapeo = {
      organizationId_rfc_movementType: { organizationId: x.organizationId, rfc: x.rfc, movementType: 'COST_OF_GOODS_SOLD' as const },
    }
    await prisma.accountMapping.update({ where: mapeo, data: { ledgerAccountId: otra.id } })
    try {
      // Antes de D5 se sumaba lo registrado en la cuenta NUEVA ($0) y se volvía a cargar todo el mes.
      expect(await generateCogsPolicyForVenue(centro, periodo)).toEqual({ posted: false, cogsCents: 10700, reason: 'upToDate' })
      // Lo nuevo va a la cuenta del mapeo vigente.
      await venta(centro, 3)
      expect(await generateCogsPolicyForVenue(centro, periodo)).toEqual({ posted: true, cogsCents: 11000 })
      expect(await saldo(centro, otra.id)).toBe(300)
      expect(await saldo(centro, costoAcct)).toBe(10700)
    } finally {
      await prisma.accountMapping.update({ where: mapeo, data: { ledgerAccountId: costoAcct } })
    }
  })

  it('todo cancelado: se revierte lo registrado', async () => {
    await venta(norte, 11)
    await generateCogsPolicyForVenue(norte, periodo)
    expect(await saldo(norte, costoAcct)).toBe(10100)
    for (const o of await prisma.order.findMany({ where: { venueId: norte }, select: { id: true }, take: 50 })) await cancelar(norte, o.id)
    expect(await panel(norte)).toBe(0)
    // La póliza vieja de $20 y lo de D5 se revierten juntos: el libro queda en $0.
    expect(await generateCogsPolicyForVenue(norte, periodo)).toEqual({ posted: true, cogsCents: 0 })
    expect(await saldo(norte, costoAcct)).toBe(0)
  })

  // Codex código r1 #6: si el RFC de la sucursal cambió después de calcular, el registro no escribe en el libro del otro RFC.
  it('🔴 el registro no escribe si el RFC con el que se calculó ya no es el de la sucursal', async () => {
    const antes = (await llaves(norte)).length
    await expect(
      postJournalEntry(
        norte,
        {
          date: `${periodo}-01`,
          source: 'COGS',
          idempotencyKey: `cogs:${norte}:${periodo}:rfc-viejo`,
          concept: `Ajuste de costo de ventas ${periodo}`,
          lines: [
            { ledgerAccountId: inventarioAcct, debitCents: 100, creditCents: 0 },
            { ledgerAccountId: costoAcct, debitCents: 0, creditCents: 100 },
          ],
        },
        { staffId: null },
        { organizationId: x.organizationId, rfc: 'XAXX010101000' },
      ),
    ).rejects.toThrow('El RFC de la sucursal cambió')
    expect((await llaves(norte)).length).toBe(antes)
  })

  it('mes cerrado: el ajuste no entra (como cualquier póliza nueva) y no deja nada a medias', async () => {
    await prisma.accountingPeriodLock.create({ data: { organizationId: x.organizationId, rfc: x.rfc, period: periodo } })
    try {
      await venta(centro, 5)
      const antes = await llaves(centro)
      await expect(generateCogsPolicyForVenue(centro, periodo)).rejects.toThrow('cerrado')
      expect(await llaves(centro)).toEqual(antes)
    } finally {
      await prisma.accountingPeriodLock.deleteMany({ where: { organizationId: x.organizationId, rfc: x.rfc, period: periodo } })
    }
  })
})
