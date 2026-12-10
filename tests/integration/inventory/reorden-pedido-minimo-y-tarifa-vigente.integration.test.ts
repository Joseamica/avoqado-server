import prisma from '@/utils/prismaClient'
import { Decimal } from '@prisma/client/runtime/library'
import {
  getReorderSuggestions,
  runAutoReorderForVenue,
  vistaPreviaDelReorden,
  type AutoReorderConfig,
} from '@/services/dashboard/autoReorder.service'
import { createSupplierPricing, getSupplierRecommendations, getSuppliers } from '@/services/dashboard/supplier.service'
import emailService from '@/services/email.service'

jest.mock('resend', () => ({
  Resend: class {
    emails = { send: jest.fn() }
  },
}))
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
  getVenueBaseTier: jest.fn().mockResolvedValue('PREMIUM'),
}))

// D46 (hz:77bc0e80:D46). Antes: el reorden preparaba la orden de un proveedor aunque quedara bajo su «pedido mínimo» (la compra
// manual la rechaza), y guardar una tarifa para mañana apagaba la de hoy, así que hoy el insumo se quedaba sin precio.
describe('D46 · pedido mínimo del proveedor y tarifa vigente en el reorden', () => {
  const DIA = 86_400_000
  const CONFIG: AutoReorderConfig = { enabled: true, dailyCapMxn: null, minUrgency: 'LOW' }
  const reordenPremium = {
    venueHasFeatureAccess: async () => true,
    getVenueBaseTier: async () => 'PREMIUM' as any,
    hasCapabilityGrant: async () => false,
  }

  beforeAll(() => {
    jest.spyOn(emailService, 'sendEmailWithResult').mockResolvedValue({ ok: true, resendId: 'qa-only', transient: false })
  })
  afterAll(async () => {
    await prisma.$disconnect()
  })

  /**
   * Una sucursal con `insumos` agotados de un proveedor que pide `minimo`. Cada insumo consumió 72 en 90 días, así que el reorden
   * sugiere 30; a $10 son $300 + IVA = $348 por insumo.
   */
  async function sucursal({ insumos = 1, minimo = null as number | null } = {}) {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D46 ${sufijo}`, email: `d46-${sufijo}@example.invalid`, phone: '5550000000', type: 'RESTAURANT' },
    })
    const venue = await prisma.venue.create({
      data: {
        organizationId: org.id,
        name: `D46 ${sufijo}`,
        slug: `d46-${sufijo}`,
        timezone: 'America/Mexico_City',
        currency: 'MXN',
        address: 'Dirección de QA',
        status: 'ACTIVE',
        autoReorderConfig: CONFIG as any,
      },
    })
    const supplier = await prisma.supplier.create({
      data: { venueId: venue.id, name: `Proveedor D46 ${sufijo}`, email: 'compras@example.invalid', minimumOrder: minimo },
    })
    const rawMaterialIds: string[] = []
    for (let k = 0; k < insumos; k++) {
      const rawMaterial = await prisma.rawMaterial.create({
        data: {
          venueId: venue.id,
          name: `Insumo D46 ${sufijo} ${k}`,
          sku: `D46-${k}-${sufijo}`.slice(0, 60),
          category: 'OTHER',
          currentStock: new Decimal(0),
          unit: 'KILOGRAM',
          unitType: 'WEIGHT',
          minimumStock: new Decimal(0),
          reorderPoint: new Decimal(10),
          costPerUnit: new Decimal(10),
          avgCostPerUnit: new Decimal(10),
        },
      })
      await prisma.supplierPricing.create({
        data: {
          supplierId: supplier.id,
          rawMaterialId: rawMaterial.id,
          pricePerUnit: new Decimal(10),
          unit: 'KILOGRAM',
          minimumQuantity: new Decimal(1),
          effectiveFrom: new Date(Date.now() - DIA),
        },
      })
      await prisma.rawMaterialMovement.create({
        data: {
          venueId: venue.id,
          rawMaterialId: rawMaterial.id,
          type: 'USAGE',
          quantity: new Decimal(-72),
          unit: 'KILOGRAM',
          previousStock: new Decimal(72),
          newStock: new Decimal(0),
          createdAt: new Date(Date.now() - 5 * DIA),
        },
      })
      rawMaterialIds.push(rawMaterial.id)
    }
    return { venueId: venue.id, supplierId: supplier.id, rawMaterialIds }
  }

  const ordenes = (venueId: string) => prisma.purchaseOrder.findMany({ where: { venueId }, include: { items: true } })

  it('🔴 un pedido de $348 a un proveedor que pide $500 no se prepara: se cuenta y no queda ninguna orden', async () => {
    const n = await sucursal({ minimo: 500 })

    const corrida = await runAutoReorderForVenue(n.venueId, CONFIG, reordenPremium)

    expect(corrida).toMatchObject({ ran: true, ordersCreated: 0, itemsOrdered: 0, skippedBajoElMinimo: 1 })
    expect(await ordenes(n.venueId)).toEqual([])
  })

  it('con dos insumos el mismo proveedor junta $696 y la orden se prepara «Por enviar», completa', async () => {
    const n = await sucursal({ insumos: 2, minimo: 500 })

    const corrida = await runAutoReorderForVenue(n.venueId, CONFIG, reordenPremium)

    expect(corrida).toMatchObject({ ordersCreated: 1, itemsOrdered: 2, skippedBajoElMinimo: 0 })
    const [orden] = await ordenes(n.venueId)
    expect(orden).toMatchObject({ status: 'DRAFT', autoGenerated: true })
    expect(orden.total.toString()).toBe('696')
    expect(orden.items).toHaveLength(2)
  })

  it('sin pedido mínimo se prepara como antes de D46', async () => {
    const n = await sucursal()

    const corrida = await runAutoReorderForVenue(n.venueId, CONFIG, reordenPremium)

    expect(corrida).toMatchObject({ ordersCreated: 1, itemsOrdered: 1, skippedBajoElMinimo: 0 })
    expect((await ordenes(n.venueId))[0].total.toString()).toBe('348')
  })

  it('🔴 una tarifa guardada para mañana no apaga la de hoy: hoy se pide a $10 y pasado mañana vale la de $25', async () => {
    const n = await sucursal()
    const [rawMaterialId] = n.rawMaterialIds
    const manana = new Date(Date.now() + DIA)
    const pasadoManana = new Date(Date.now() + 2 * DIA)

    await createSupplierPricing(n.venueId, n.supplierId, {
      rawMaterialId,
      pricePerUnit: 25,
      unit: 'KILOGRAM',
      minimumQuantity: 1,
      effectiveFrom: manana.toISOString(),
    })

    // Las dos siguen activas y no se enciman: la de hoy termina justo cuando empieza la nueva.
    const tarifas = await prisma.supplierPricing.findMany({ where: { rawMaterialId, active: true }, orderBy: { effectiveFrom: 'asc' } })
    expect(tarifas.map(t => [t.pricePerUnit.toString(), t.effectiveTo?.toISOString() ?? null])).toEqual([
      ['10', manana.toISOString()],
      ['25', null],
    ])

    const precioDeLaSugerencia = async (asOf?: Date) =>
      (await getReorderSuggestions(n.venueId, undefined, prisma, asOf)).suggestions[0].suggestion.recommendedSupplier?.effectivePrice
    expect(await precioDeLaSugerencia()).toBe(10)
    expect(await precioDeLaSugerencia(pasadoManana)).toBe(25)

    // El panel: «recomendar proveedor» y la lista de proveedores enseñan la de hoy.
    expect((await getSupplierRecommendations(n.venueId, rawMaterialId, 30)).map(r => r.pricing.pricePerUnit)).toEqual([10])
    expect(
      (await getSupplierRecommendations(n.venueId, rawMaterialId, 30, undefined, pasadoManana)).map(r => r.pricing.pricePerUnit),
    ).toEqual([25])
    const [proveedor] = (await getSuppliers(n.venueId)) as any[]
    expect(proveedor.pricing.map((p: any) => p.pricePerUnit.toString())).toEqual(['10'])

    // Y la corrida de hoy prepara la orden con el precio de hoy.
    await runAutoReorderForVenue(n.venueId, CONFIG, reordenPremium)
    expect((await ordenes(n.venueId))[0].items[0].unitPrice.toString()).toBe('10')
  })

  it('una tarifa «desde ahora» reemplaza a la de hoy y a la programada, como antes', async () => {
    const n = await sucursal()
    const [rawMaterialId] = n.rawMaterialIds
    const guardar = (pricePerUnit: number, desde: Date) =>
      createSupplierPricing(n.venueId, n.supplierId, {
        rawMaterialId,
        pricePerUnit,
        unit: 'KILOGRAM',
        minimumQuantity: 1,
        effectiveFrom: desde.toISOString(),
      })
    await guardar(25, new Date(Date.now() + DIA))

    await guardar(12, new Date())

    const activas = await prisma.supplierPricing.findMany({ where: { rawMaterialId, active: true } })
    expect(activas.map(t => t.pricePerUnit.toString())).toEqual(['12'])
  })

  // hz:78a44aa6:D3: «Esto se re-ordenaría hoy» seguía listando lo recién pedido. Contra la base: la lista y la corrida usan la misma regla.
  it('🔴 la vista previa dice lo que la corrida va a pedir y, después de pedir, que ya está pedido; con el porqué de lo demás', async () => {
    const n = await sucursal({ insumos: 3 })
    // Tope $400: de los tres de $348 sólo cabe uno.
    const config: AutoReorderConfig = { enabled: true, dailyCapMxn: 400, minUrgency: 'LOW' }
    const ajustar = (c: AutoReorderConfig) => prisma.venue.update({ where: { id: n.venueId }, data: { autoReorderConfig: c as any } })
    await ajustar(config)
    const porInsumo = async () => (await vistaPreviaDelReorden(n.venueId)).items.map(i => [i.name.slice(-1), i.skippedReason])

    const antes = (await vistaPreviaDelReorden(n.venueId)).items
    expect(antes.map(i => i.skippedReason)).toEqual([null, 'DAILY_CAP', 'DAILY_CAP'])
    expect(antes[0]).toMatchObject({ estimatedCost: 300, supplier: expect.stringContaining('Proveedor D46') })
    expect(antes[1]).toMatchObject({ estimatedCost: null, supplier: null })

    const corrida = await runAutoReorderForVenue(n.venueId, config, reordenPremium)
    expect(corrida).toMatchObject({ ordersCreated: 1, itemsOrdered: 1, skippedCap: 2 })
    const [orden] = await ordenes(n.venueId)
    const pedido = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: orden.items[0].rawMaterialId! } })
    expect(pedido.name).toBe(antes[0].name)

    const despues = await porInsumo()
    expect(despues).toContainEqual([pedido.name.slice(-1), 'OPEN_ORDER'])
    expect(despues.filter(([, motivo]) => motivo === 'DAILY_CAP')).toHaveLength(2)

    // Una compra manual de otro de los tres, rechazada hoy: frena ese insumo.
    const [rechazado, tercero] = n.rawMaterialIds.filter(id => id !== pedido.id)
    await prisma.purchaseOrder.create({
      data: {
        venueId: n.venueId,
        supplierId: n.supplierId,
        orderNumber: `QA-RECHAZADA-${n.venueId.slice(-8)}`,
        orderDate: new Date(),
        status: 'REJECTED',
        rejectedAt: new Date(),
        subtotal: 10,
        taxRate: 0.16,
        taxAmount: 1.6,
        total: 11.6,
        items: { create: { rawMaterialId: rechazado, quantityOrdered: 1, unit: 'KILOGRAM', unitPrice: 10, total: 10 } },
      },
    })
    const nombre = async (id: string) => (await prisma.rawMaterial.findUniqueOrThrow({ where: { id } })).name.slice(-1)
    expect(await porInsumo()).toContainEqual([await nombre(rechazado), 'REJECTED_ORDER'])

    // El tercero queda apenas bajo su punto de reorden, con «urgencia mínima: Alta».
    await prisma.rawMaterial.update({ where: { id: tercero }, data: { currentStock: new Decimal(9) } })
    await ajustar({ ...config, dailyCapMxn: null, minUrgency: 'HIGH' })
    expect(await porInsumo()).toContainEqual([await nombre(tercero), 'LOW_URGENCY'])
  })
})
