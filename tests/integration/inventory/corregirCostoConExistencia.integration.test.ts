/**
 * Corregir el costo de un ingrediente que ya tiene existencia (hz:bda06625:D1), contra PostgreSQL real, con los lotes en centavos
 * prendidos (como en producción).
 *
 * El DUEÑO capturó $250 el kilo en vez de $2.50, con 10 kg de existencia inicial, y lo corrige en la ficha del ingrediente. Hoy el
 * ingrediente y sus recetas ya dicen $2.50, pero el lote sigue guardando $2,500.00 y cada venta suma $250 al costo de ventas.
 *
 * `ROJA HOY`: lo que tiene que pasar cuando el DUEÑO dice que el costo estaba mal. Las demás ya pasan y tienen que seguir pasando.
 */
import { Prisma, RawMaterialMovementType, Unit } from '@prisma/client'

import prisma from '@/utils/prismaClient'
import { adjustStock, createRawMaterial, updateRawMaterial } from '@/services/dashboard/rawMaterial.service'
import { getInventoryValuation } from '@/services/dashboard/report.service'
import { computePeriodCogsCents } from '@/services/fiscal/cogs.service'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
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
        staffId,
      )
    ).id

  /**
   * El DUEÑO escribe el costo bueno y guarda: lo que hoy manda la ficha del DASHBOARD. Cuando exista cómo decir «estaba mal
   * capturado», se agrega AQUÍ y en ningún otro lado de esta prueba.
   */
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
    await applySalePosting(posting.id)
  }

  const costoDeVentas = async () =>
    (await computePeriodCogsCents(venueId, new Date(Date.now() - 86_400_000), new Date(Date.now() + 1000))) / 100
  const valorDeLosLotes = async (rawMaterialId: string) =>
    Number(
      (await prisma.stockBatch.aggregate({ where: { rawMaterialId, status: 'ACTIVE' }, _sum: { remainingValue: true } }))._sum
        .remainingValue,
    )

  it('ROJA HOY · la venta de después suma el costo corregido ($2.50), no el mal capturado ($250)', async () => {
    const harina = await alta(250, 10)
    await corregirCosto(harina, 2.5)
    await vender1Kg(harina)

    expect(await costoDeVentas()).toBe(2.5)
  })

  it('ROJA HOY · lo que valen los lotes es lo que dice «Valor del inventario» ($25.00)', async () => {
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
})
