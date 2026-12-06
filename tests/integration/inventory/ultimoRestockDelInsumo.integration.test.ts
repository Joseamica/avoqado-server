/**
 * hz:ca369b5a:D3 — «Último restock» del detalle del ingrediente, en Postgres de verdad: el listado de insumos trae la fecha de
 * la última ENTRADA de mercancía (compra recibida o traslado que llega). Ajustes, conteos y devoluciones posteriores no la
 * mueven, y un insumo sin entradas trae null.
 */
import { Prisma, RawMaterialMovementType, Unit } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getRawMaterials } from '@/services/dashboard/rawMaterial.service'
import { setupTestData, teardownTestData } from '@tests/helpers/test-data-setup'
import { cleanupInventoryTestData } from '@tests/helpers/inventory-test-helpers'

jest.setTimeout(60000)

describe('hz:ca369b5a:D3 · lastRestockAt del listado de insumos (Postgres real)', () => {
  let testData: Awaited<ReturnType<typeof setupTestData>>

  beforeAll(async () => {
    testData = await setupTestData()
  })
  afterAll(async () => {
    await cleanupInventoryTestData(testData.venue.id)
    await teardownTestData()
  })

  const insumo = (sku: string) =>
    prisma.rawMaterial.create({
      data: {
        venueId: testData.venue.id,
        name: `D3 ${sku}`,
        sku,
        unit: Unit.KILOGRAM,
        unitType: 'WEIGHT',
        costPerUnit: new Prisma.Decimal(10),
        avgCostPerUnit: new Prisma.Decimal(10),
        currentStock: new Prisma.Decimal(0),
        minimumStock: new Prisma.Decimal(0),
        reorderPoint: new Prisma.Decimal(0),
        active: true,
      },
    })
  const movimiento = (rawMaterialId: string, type: RawMaterialMovementType, quantity: number, createdAt: string) =>
    prisma.rawMaterialMovement.create({
      data: {
        venueId: testData.venue.id,
        rawMaterialId,
        type,
        quantity: new Prisma.Decimal(quantity),
        unit: Unit.KILOGRAM,
        previousStock: new Prisma.Decimal(0),
        newStock: new Prisma.Decimal(0),
        createdAt: new Date(createdAt),
      },
    })

  it('la última compra o traslado que entra; lo posterior que no es entrada no la mueve; sin entradas, null', async () => {
    const harina = await insumo('D3-HARINA')
    const azucar = await insumo('D3-AZUCAR')
    const sal = await insumo('D3-SAL')

    await movimiento(harina.id, 'PURCHASE', 10, '2026-12-01T10:00:00Z')
    await movimiento(harina.id, 'PURCHASE', 5, '2026-12-03T10:00:00Z')
    await movimiento(harina.id, 'ADJUSTMENT', 4, '2026-12-04T10:00:00Z')
    await movimiento(harina.id, 'COUNT', 2, '2026-12-04T11:00:00Z')
    await movimiento(harina.id, 'RETURN', -3, '2026-12-04T12:00:00Z')
    await movimiento(azucar.id, 'PURCHASE', 2, '2026-11-01T10:00:00Z')
    await movimiento(azucar.id, 'TRANSFER_IN', 1, '2026-11-20T10:00:00Z')
    await movimiento(sal.id, 'ADJUSTMENT', 5, '2026-12-01T10:00:00Z')
    await movimiento(sal.id, 'PURCHASE', -2, '2026-12-02T10:00:00Z') // «compra» que quita: no es entrada

    const rows = (await getRawMaterials(testData.venue.id)) as any[]
    const de = (id: string) => rows.find(r => r.id === id)

    expect(de(harina.id).lastRestockAt).toEqual(new Date('2026-12-03T10:00:00Z'))
    expect(de(azucar.id).lastRestockAt).toEqual(new Date('2026-11-20T10:00:00Z'))
    expect(de(sal.id).lastRestockAt).toBeNull()
    // lo de siempre sigue en la respuesta
    expect(de(harina.id)).toEqual(expect.objectContaining({ sku: 'D3-HARINA', lastCountAt: null, _count: { recipeLines: 0 } }))
  })
})
