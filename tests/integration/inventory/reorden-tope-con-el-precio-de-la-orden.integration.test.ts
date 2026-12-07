import prisma from '@/utils/prismaClient'
import {
  createPurchaseOrdersFromSuggestions,
  getReorderSuggestions,
  runAutoReorderForVenue,
} from '@/services/dashboard/autoReorder.service'
import { Decimal } from '@prisma/client/runtime/library'
import { sendPurchaseOrderEmailAsync } from '@/services/dashboard/purchaseOrder.service'
import { sendPurchaseOrderEmail } from '@/services/resend.service'

// El correo al proveedor se intercepta: se lee lo que diría, nunca sale (Codex r1 #10: comprobar el importe que ve el proveedor).
jest.mock('@/services/resend.service', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/resend.service'),
  sendPurchaseOrderEmail: jest.fn().mockResolvedValue(true),
}))

// D42 (hz:77bc0e80:D42): el reorden automático elegía al proveedor y aprobaba el «Tope de gasto diario» con el precio YA rebajado por
// volumen y sin IVA, pero escribía la orden con el precio de lista más IVA. Con lista $100, 50 % por volumen y tope entre los dos
// importes, salía al proveedor una orden que pasaba el tope. Ahora la orden lleva el precio que da el proveedor por esa cantidad y el
// tope compara el total con IVA, el mismo que dice la orden.
describe('D42 · el reorden usa el mismo precio para el tope y para la orden', () => {
  const venueIds: string[] = []
  const orgIds: string[] = []

  // Un consumo de 72 en 90 días da 72 / 90 × 30 días × 1.25 = 30 de cantidad sugerida.
  const CANTIDAD = 30

  async function negocioConDescuentoPorVolumen({ precio = '100', descuento = '0.5' } = {}) {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D42 ${sufijo}`, email: `d42-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `D42 ${sufijo}`, slug: `d42-${sufijo}`, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
    venueIds.push(venue.id)
    const supplier = await prisma.supplier.create({
      data: { venueId: venue.id, name: `Proveedor D42 ${sufijo}`, email: 'compras@proveedor-d42.mx' },
    })
    const rawMaterial = await prisma.rawMaterial.create({
      data: {
        venueId: venue.id,
        name: `Insumo D42 ${sufijo}`,
        sku: `D42-${sufijo}`.slice(0, 60),
        category: 'OTHER',
        currentStock: new Decimal(0),
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        minimumStock: new Decimal(0),
        reorderPoint: new Decimal(10),
        costPerUnit: new Decimal(100),
        avgCostPerUnit: new Decimal(100),
      },
    })
    await prisma.supplierPricing.create({
      data: {
        supplierId: supplier.id,
        rawMaterialId: rawMaterial.id,
        pricePerUnit: new Decimal(precio),
        unit: 'KILOGRAM',
        minimumQuantity: new Decimal(1),
        bulkDiscount: new Decimal(descuento),
        effectiveFrom: new Date(Date.now() - 86_400_000),
      },
    })
    // Lo que sí se usó (sin consumo la sugerencia es 0 y el reorden no pide nada).
    await prisma.rawMaterialMovement.create({
      data: {
        venueId: venue.id,
        rawMaterialId: rawMaterial.id,
        type: 'USAGE',
        quantity: new Decimal(-72),
        unit: 'KILOGRAM',
        previousStock: new Decimal(72),
        newStock: new Decimal(0),
        createdAt: new Date(Date.now() - 5 * 86_400_000),
      },
    })
    const { suggestions } = await getReorderSuggestions(venue.id)
    const cantidad = suggestions.find(s => s.rawMaterial.id === rawMaterial.id)!.suggestion.suggestedQuantity
    return { venueId: venue.id, rawMaterialId: rawMaterial.id, supplierId: supplier.id, cantidad }
  }

  const reordenPremium = {
    venueHasFeatureAccess: async () => true,
    getVenueBaseTier: async () => 'PREMIUM' as any,
    hasCapabilityGrant: async () => false,
    sendPurchaseOrderEmailAsync: async () => true,
  }

  afterEach(async () => {
    if (venueIds.length > 0) {
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.supplierPricing.deleteMany({ where: { supplier: { venueId: { in: venueIds } } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (orgIds.length > 0) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    venueIds.length = 0
    orgIds.length = 0
  })

  afterAll(async () => {
    await prisma.$disconnect()
  })

  it('🔴 la orden lleva el precio con el descuento por volumen que se usó para elegir al proveedor', async () => {
    const n = await negocioConDescuentoPorVolumen()
    expect(n.cantidad).toBe(CANTIDAD)

    const creadas = await createPurchaseOrdersFromSuggestions(n.venueId, [n.rawMaterialId])

    const renglon = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: creadas.orders[0].id } })
    expect(renglon.unitPrice.toString()).toBe('50')
    expect(renglon.total.toString()).toBe(new Decimal(n.cantidad).mul(50).toString())
    const orden = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: creadas.orders[0].id } })
    expect(orden.total.toString()).toBe(new Decimal(n.cantidad).mul(50).mul('1.16').toDecimalPlaces(2).toString())
  })

  it('🔴 el tope compara el total con IVA: una orden que lo pasaría no sale', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const subtotal = new Decimal(n.cantidad).mul(50)
    // Entre el subtotal rebajado (lo que antes comparaba) y el total con IVA (lo que dice la orden).
    const tope = subtotal.mul('1.08').toNumber()

    const res = await runAutoReorderForVenue(n.venueId, { enabled: true, dailyCapMxn: tope, minUrgency: 'LOW' }, reordenPremium)

    expect(res.skippedCap).toBe(1)
    expect(res.ordersCreated).toBe(0)
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(0)
  })

  it('con un tope que alcanza el total con IVA, la orden sale y no lo pasa', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const tope = new Decimal(n.cantidad).mul(50).mul('1.16').toNumber()

    const res = await runAutoReorderForVenue(n.venueId, { enabled: true, dailyCapMxn: tope, minUrgency: 'LOW' }, reordenPremium)

    expect(res.ordersCreated).toBe(1)
    const orden = await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId: n.venueId } })
    expect(orden.total.toNumber()).toBeLessThanOrEqual(tope)
  })

  /** Una orden automática de hoy (o de ayer) que ya existía, cancelada con parte recibida. */
  async function ordenAutomaticaPrevia(
    n: { venueId: string; rawMaterialId: string; supplierId: string },
    opciones: { recibido: number; ayer?: boolean },
  ) {
    const fecha = new Date(Date.now() - (opciones.ayer ? 2 * 86_400_000 : 0))
    await prisma.purchaseOrder.create({
      data: {
        venueId: n.venueId,
        supplierId: n.supplierId,
        orderNumber: `PO-D42-${Math.random().toString(36).slice(2, 10)}`,
        status: 'CANCELLED',
        orderDate: fecha,
        createdAt: fecha,
        autoGenerated: true,
        subtotal: new Decimal(5000),
        taxAmount: new Decimal(800),
        total: new Decimal(5800),
        items: {
          create: {
            rawMaterialId: n.rawMaterialId,
            quantityOrdered: new Decimal(100),
            quantityReceived: new Decimal(opciones.recibido),
            unit: 'KILOGRAM',
            unitPrice: new Decimal(50),
            total: new Decimal(5000),
          },
        },
      },
    })
  }

  it('🔴 Codex r1 #1: dos corridas a la vez sobre la misma sucursal crean UNA sola orden', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const config = { enabled: true, dailyCapMxn: 10_000, minUrgency: 'LOW' as const }
    // Antes las dos leían «no hay orden abierta» y «gastado 0» al mismo tiempo y las dos creaban la suya.
    const [a, b] = await Promise.all([
      runAutoReorderForVenue(n.venueId, config, reordenPremium),
      runAutoReorderForVenue(n.venueId, config, reordenPremium),
    ])
    expect(a.ordersCreated + b.ordersCreated).toBe(1)
    expect(a.skippedOpenPo + b.skippedOpenPo).toBe(1)
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
  })

  it('🔴 Codex r1 #3: una orden automática de HOY cancelada con parte recibida sigue contando lo que llegó', async () => {
    const n = await negocioConDescuentoPorVolumen()
    // 10 kg recibidos × $50 = $500 + IVA = $580 ya gastado hoy. La nueva: 30 × $50 = $1,500 + IVA = $1,740.
    await ordenAutomaticaPrevia(n, { recibido: 10 })
    const sinLugar = await runAutoReorderForVenue(
      n.venueId,
      { enabled: true, dailyCapMxn: 580 + 1740 - 0.01, minUrgency: 'LOW' },
      reordenPremium,
    )
    expect(sinLugar.skippedCap).toBe(1)
    expect(sinLugar.ordersCreated).toBe(0)

    const conLugar = await runAutoReorderForVenue(n.venueId, { enabled: true, dailyCapMxn: 580 + 1740, minUrgency: 'LOW' }, reordenPremium)
    expect(conLugar.ordersCreated).toBe(1)
  })

  it('una orden automática de OTRO día no cuenta para el tope de hoy', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await ordenAutomaticaPrevia(n, { recibido: 100, ayer: true })
    const res = await runAutoReorderForVenue(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    expect(res.ordersCreated).toBe(1)
  })

  it('🔴 Codex r1 #5: el proveedor lee el precio aprobado, sin recortarlo, y el total del tope', async () => {
    // $10.50 con 4.61 % por volumen = $10.01595 por kg; 30 kg = $300.4785 + IVA = $348.56 (al centavo una sola vez).
    const n = await negocioConDescuentoPorVolumen({ precio: '10.5', descuento: '0.0461' })
    ;(sendPurchaseOrderEmail as jest.Mock).mockClear()

    const res = await runAutoReorderForVenue(
      n.venueId,
      { enabled: true, dailyCapMxn: 348.56, minUrgency: 'LOW' },
      { ...reordenPremium, sendPurchaseOrderEmailAsync },
    )

    expect(res.ordersCreated).toBe(1)
    expect(res.emailsSent).toBe(1)
    const correo = (sendPurchaseOrderEmail as jest.Mock).mock.calls[0][0]
    expect(correo.items[0].unitPrice).toBe('10.01595')
    expect(correo.total).toBe('348.56')
    // El documento cuadra al centavo: subtotal + IVA = total.
    expect(new Decimal(correo.subtotal).add(correo.taxAmount).toFixed(2)).toBe('348.56')
  })
})
