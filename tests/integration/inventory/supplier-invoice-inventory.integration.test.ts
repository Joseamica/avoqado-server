import { randomUUID } from 'node:crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { previewSupplierInvoiceInventory, confirmSupplierInvoiceInventory } from '@/services/dashboard/supplierInvoiceInventory.service'
import { approvePurchaseOrder } from '@/services/dashboard/purchaseOrderWorkflow.service'
import { updatePurchaseOrderItemStatus } from '@/services/dashboard/purchaseOrder.service'
import { setPresentations } from '@/services/dashboard/rawMaterialPresentation.service'
import { identifyInvoiceLine } from '@/services/dashboard/purchaseOrderInvoice.service'

// Integration setup mocks auditing globally; this suite verifies the real rows.
const auditWrites: Promise<unknown>[] = []
jest.mock('@/services/dashboard/activity-log.service', () => {
  const actual = jest.requireActual('@/services/dashboard/activity-log.service')
  return {
    ...actual,
    logAction: (...args: unknown[]) => {
      const result = actual.logAction(...args)
      auditWrites.push(result)
      return result
    },
  }
})
afterEach(async () => {
  await Promise.all(auditWrites.splice(0))
})

// Para probar que un renglón que truena DESPUÉS de que el anterior ya escribió revierte todo: el escritor real, salvo cuando una
// prueba pide que el renglón N truene. La revisión ya frena un saldo que se desbordaría (r4 #8), así que esa falla no llega aquí.
const mockFalla = { enLlamada: 0, llamadas: 0 }
jest.mock('@/services/dashboard/purchaseOrder.service', () => {
  const actual = jest.requireActual('@/services/dashboard/purchaseOrder.service')
  return {
    ...actual,
    applyItemReceiveStatusInTx: async (...args: unknown[]) => {
      mockFalla.llamadas++
      if (mockFalla.llamadas === mockFalla.enLlamada) throw new Error('falla forzada del renglón')
      return actual.applyItemReceiveStatusInTx(...args)
    },
  }
})
afterEach(() => {
  mockFalla.enLlamada = 0
  mockFalla.llamadas = 0
})

// The existing disposable-DB launcher migrates and drops this database. Never run on av-db-25.
beforeAll(() => {
  const url = new URL(process.env.TEST_DATABASE_URL!)
  if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname) || !url.pathname.startsWith('/avoqado_h1a_test_')) {
    throw new Error('Use scripts/run-with-launch-campaigns-test-db.cjs for this suite.')
  }
})

async function seed(twoLines = false) {
  const suffix = randomUUID()
  const organization = await prisma.organization.create({ data: { name: 'XML QA', email: `${suffix}@avoqado.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: organization.id, name: 'XML QA', slug: suffix } })
  const staff = await prisma.staff.create({ data: { email: `${suffix}-staff@avoqado.test`, firstName: 'XML', lastName: 'QA' } })
  const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: 'Proveedor', taxId: 'AAA010101AAA' } })
  const raws = []
  for (let n = 0; n < (twoLines ? 2 : 1); n++)
    raws.push(
      await prisma.rawMaterial.create({
        data: {
          venueId: venue.id,
          name: `Harina ${n}`,
          sku: `HARINA-${n}`,
          unit: 'GRAM',
          unitType: 'WEIGHT',
          currentStock: 0,
          minimumStock: 0,
          reorderPoint: 0,
          costPerUnit: 0,
          avgCostPerUnit: 0,
        },
      }),
    )
  const count = raws.length
  const invoice = await prisma.purchaseOrderInvoice.create({
    data: {
      venueId: venue.id,
      supplierId: supplier.id,
      uuid: suffix,
      emisorRfc: supplier.taxId!,
      emisorNombre: supplier.name,
      fechaEmision: new Date(),
      currency: 'MXN',
      cfdiType: 'I',
      subtotalCents: 100000 * count,
      descuentoCents: 10000 * count,
      ivaCents: 14400 * count,
      totalCents: 104400 * count,
      matchStatus: 'NO_ORDER',
      lines: {
        create: raws.map((raw, n) => ({
          id: `${suffix}-${n}`,
          rawMaterialId: raw.id,
          cantidad: 3,
          claveUnidad: 'KGM',
          purchaseUnit: 'KILOGRAM',
          supplierItemCode: `H-${n}`,
          descripcion: raw.name,
          valorUnitarioCents: 33333,
          importeCents: 100000,
          descuentoCents: 10000,
        })),
      },
    },
    include: { lines: { orderBy: { id: 'asc' } } },
  })
  return { venue, staff, supplier, raws, invoice }
}

async function prepare(f: Awaited<ReturnType<typeof seed>>) {
  const preview = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
  return confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, preview.confirmationToken, f.staff.id)
}

async function unknownSupplier() {
  const f = await seed()
  await prisma.supplier.delete({ where: { id: f.supplier.id } })
  return f
}

it.each([
  ['KGM', 'KILOGRAM', 'GRAM', 'WEIGHT', null, '3000', '0.3'],
  ['LTR', 'LITER', 'MILLILITER', 'VOLUME', null, '3000', '0.3'],
  ['H87', 'PIECE', 'PIECE', 'COUNT', null, '3', '300'],
  ['XBX', 'GRAM', 'GRAM', 'WEIGHT', 'caja de 12 kg', '36000', '0.025'],
])(
  'automatic supplier + actual receipt preserves %s quantities and costs',
  async (sat, unit, baseUnit, unitType, presentationName, baseQuantity, cost) => {
    const f = await unknownSupplier()
    await prisma.rawMaterial.update({ where: { id: f.raws[0].id }, data: { unit: baseUnit as any, unitType: unitType as any } })
    if (presentationName)
      await prisma.rawMaterialPresentation.create({
        data: { venueId: f.venue.id, rawMaterialId: f.raws[0].id, name: presentationName, factorToBase: 12000 },
      })
    await prisma.purchaseOrderInvoiceLine.update({
      where: { id: f.invoice.lines[0].id },
      data: { claveUnidad: sat, purchaseUnit: unit as any, presentationName },
    })
    const preview = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
    expect(preview.supplierWillBeCreated).toBe(true)
    expect(preview.lines[0].baseQuantity).toBe(baseQuantity)
    expect(await prisma.supplier.count({ where: { venueId: f.venue.id } })).toBe(0)
    const order = await confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, preview.confirmationToken, f.staff.id)
    const supplier = await prisma.supplier.findFirstOrThrow({ where: { venueId: f.venue.id } })
    expect(supplier.taxId).toBe('AAA010101AAA')
    expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: order.purchaseOrderId } })).supplierId).toBe(supplier.id)
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('0')
    const learned = await prisma.supplierItemCode.findFirstOrThrow({ where: { supplierId: supplier.id } })
    expect(learned.purchaseUnit).toBe(unit)
    expect(learned.presentationName).toBe(presentationName)
    if (presentationName)
      await prisma.rawMaterialPresentation.updateMany({ where: { rawMaterialId: f.raws[0].id }, data: { factorToBase: 24000 } })
    await approvePurchaseOrder(f.venue.id, order.purchaseOrderId, f.staff.id)
    const receipt = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
    expect(receipt.lines[0].baseQuantity).toBe(baseQuantity)
    await confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, receipt.confirmationToken, f.staff.id)
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe(baseQuantity)
    const batch = await prisma.stockBatch.findFirstOrThrow({ where: { venueId: f.venue.id } })
    expect(batch.initialQuantity.toString()).toBe(baseQuantity)
    expect(batch.costPerUnit.toString()).toBe(cost)
    expect(await prisma.rawMaterialMovement.count({ where: { venueId: f.venue.id } })).toBe(1)
    await Promise.all(auditWrites)
    const audit = await prisma.activityLog.findFirstOrThrow({
      where: { venueId: f.venue.id, action: 'SUPPLIER_CREATED', entityId: supplier.id },
    })
    expect(audit.staffId).toBe(f.staff.id)
    expect(audit.data).toMatchObject({ source: 'supplier-xml', invoiceId: f.invoice.id })
  },
)

it('two XMLs for one unregistered issuer cannot create two suppliers; retry reuses it', async () => {
  const f = await unknownSupplier()
  const second = await prisma.purchaseOrderInvoice.create({
    data: {
      venueId: f.venue.id,
      uuid: randomUUID(),
      emisorRfc: f.invoice.emisorRfc,
      emisorNombre: f.invoice.emisorNombre,
      fechaEmision: new Date(),
      currency: 'MXN',
      cfdiType: 'I',
      subtotalCents: 100000,
      descuentoCents: 10000,
      ivaCents: 14400,
      totalCents: 104400,
      matchStatus: 'NO_ORDER',
      lines: {
        create: {
          rawMaterialId: f.raws[0].id,
          cantidad: 3,
          claveUnidad: 'KGM',
          purchaseUnit: 'KILOGRAM',
          descripcion: 'Harina',
          valorUnitarioCents: 33333,
          importeCents: 100000,
          descuentoCents: 10000,
        },
      },
    },
  })
  const previews = await Promise.all([f.invoice.id, second.id].map(id => previewSupplierInvoiceInventory(f.venue.id, id)))
  const results = await Promise.allSettled(
    previews.map(p => confirmSupplierInvoiceInventory(f.venue.id, p.invoiceId, p.confirmationToken, f.staff.id)),
  )
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  const lost = previews[results.findIndex(r => r.status === 'rejected')]
  const refreshed = await previewSupplierInvoiceInventory(f.venue.id, lost.invoiceId)
  expect(refreshed.supplierWillBeCreated).toBe(false)
  await confirmSupplierInvoiceInventory(f.venue.id, lost.invoiceId, refreshed.confirmationToken, f.staff.id)
  expect(await prisma.supplier.count({ where: { venueId: f.venue.id } })).toBe(1)
  expect(await prisma.purchaseOrder.count({ where: { venueId: f.venue.id } })).toBe(2)
  expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(0)
})

it('a failed preparation rolls back the automatic supplier, learned codes and invoice claim', async () => {
  const f = await unknownSupplier()
  const preview = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
  // The actual staff FK fails AFTER the supplier has been created inside the transaction.
  await expect(confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, preview.confirmationToken, 'missing-staff')).rejects.toThrow()
  expect(await prisma.supplier.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect(await prisma.purchaseOrder.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect(await prisma.supplierItemCode.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect((await prisma.purchaseOrderInvoice.findUniqueOrThrow({ where: { id: f.invoice.id } })).inventoryPreparedAt).toBeNull()
  expect(await prisma.activityLog.count({ where: { venueId: f.venue.id, action: 'SUPPLIER_CREATED' } })).toBe(0)
})

it('the existing item route cannot receive a prepared XML before approval', async () => {
  const f = await seed()
  const prepared = await prepare(f)
  const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: prepared.purchaseOrderId } })
  await expect(
    updatePurchaseOrderItemStatus(
      f.venue.id,
      prepared.purchaseOrderId,
      item.id,
      { receiveStatus: 'RECEIVED', quantityReceived: 3 },
      f.staff.id,
    ),
  ).rejects.toMatchObject({ statusCode: 409 })
  expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect(await prisma.rawMaterialMovement.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('0')
  expect((await prisma.purchaseOrderItem.findUniqueOrThrow({ where: { id: item.id } })).quantityReceived.toString()).toBe('0')
})

it('concurrent legacy item receipts of an approved XML add stock exactly once', async () => {
  const f = await seed()
  const prepared = await prepare(f)
  await approvePurchaseOrder(f.venue.id, prepared.purchaseOrderId, f.staff.id)
  const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: prepared.purchaseOrderId } })
  await Promise.all(
    [1, 2].map(() =>
      updatePurchaseOrderItemStatus(
        f.venue.id,
        prepared.purchaseOrderId,
        item.id,
        { receiveStatus: 'RECEIVED', quantityReceived: 3 },
        f.staff.id,
      ),
    ),
  )
  expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('3000')
  expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(1)
  expect(await prisma.rawMaterialMovement.count({ where: { venueId: f.venue.id } })).toBe(1)
})

it('migration + preparation + actual approval + concurrent receipt: one batch, one movement, net cost', async () => {
  const f = await seed()
  const initial = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
  const preparation = await Promise.allSettled([
    confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, initial.confirmationToken, f.staff.id),
    confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, initial.confirmationToken, f.staff.id),
  ])
  expect(preparation.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  const order = await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId: f.venue.id }, include: { items: true } })
  expect(order.status).toBe('PENDING_APPROVAL')
  expect(order.subtotal.toString()).toBe('900')
  expect(order.total.toString()).toBe('1044')
  expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('0')
  await approvePurchaseOrder(f.venue.id, order.id, f.staff.id)
  const review = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
  const results = await Promise.allSettled([
    confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, review.confirmationToken, f.staff.id),
    confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, review.confirmationToken, f.staff.id),
  ])
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
  const batches = await prisma.stockBatch.findMany({ where: { venueId: f.venue.id }, take: 10 })
  expect(batches).toHaveLength(1)
  expect(batches[0].initialQuantity.toString()).toBe('3000')
  expect(batches[0].costPerUnit.toString()).toBe('0.3')
  expect(await prisma.rawMaterialMovement.count({ where: { venueId: f.venue.id } })).toBe(1)
  const receipt = await prisma.purchaseOrderInvoice.findUniqueOrThrow({ where: { id: f.invoice.id } })
  expect(receipt.inventoryReceivedAt).not.toBeNull()
  expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: order.id } })).receivedBy).toBe(f.staff.id)
  // Calling the existing order path with the same quantity also cannot add stock twice.
  await updatePurchaseOrderItemStatus(
    f.venue.id,
    order.id,
    order.items[0].id,
    { receiveStatus: 'RECEIVED', quantityReceived: 3 },
    f.staff.id,
  )
  expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('3000')
  expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(1)
})

it('the review rejects a balance that would overflow, and nothing is written', async () => {
  const f = await seed(true)
  const order = await prepare(f)
  await approvePurchaseOrder(f.venue.id, order.purchaseOrderId, f.staff.id)
  await prisma.rawMaterial.update({ where: { id: f.raws[1].id }, data: { currentStock: '999999999.999' } })
  await expect(previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)).rejects.toThrow(/excede la precisión del inventario/)
  expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect(await prisma.rawMaterialMovement.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('0')
  expect((await prisma.purchaseOrderInvoice.findUniqueOrThrow({ where: { id: f.invoice.id } })).inventoryReceivedAt).toBeNull()
  expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: order.purchaseOrderId } })).status).toBe('APPROVED')
})

it('a failure on the second item rolls back the first stock movement and both receipt stamps', async () => {
  const f = await seed(true)
  const order = await prepare(f)
  await approvePurchaseOrder(f.venue.id, order.purchaseOrderId, f.staff.id)
  const review = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
  mockFalla.llamadas = 0
  mockFalla.enLlamada = 2
  await expect(confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, review.confirmationToken, f.staff.id)).rejects.toThrow(
    /falla forzada/,
  )
  // El primer renglón sí corrió su escritor real antes de la falla.
  expect(mockFalla.llamadas).toBe(2)
  expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect(await prisma.rawMaterialMovement.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('0')
  expect((await prisma.purchaseOrderInvoice.findUniqueOrThrow({ where: { id: f.invoice.id } })).inventoryReceivedAt).toBeNull()
  expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: order.purchaseOrderId } })).status).toBe('APPROVED')
})

it('freezes the presentation factor at preparation and rejects an invoice from another venue', async () => {
  const f = await seed()
  await prisma.rawMaterialPresentation.create({
    data: { venueId: f.venue.id, rawMaterialId: f.raws[0].id, name: 'caja', factorToBase: 12000 },
  })
  await prisma.purchaseOrderInvoiceLine.update({
    where: { id: f.invoice.lines[0].id },
    data: { presentationName: 'caja', purchaseUnit: 'GRAM' },
  })
  const order = await prepare(f)
  await prisma.rawMaterialPresentation.updateMany({ where: { rawMaterialId: f.raws[0].id }, data: { factorToBase: 24000 } })
  await approvePurchaseOrder(f.venue.id, order.purchaseOrderId, f.staff.id)
  const review = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
  expect(review.lines[0].baseQuantity).toBe('36000')
  await expect(previewSupplierInvoiceInventory('another-venue', f.invoice.id)).rejects.toThrow(/no encontrada/i)
  await confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, review.confirmationToken, f.staff.id)
  expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('36000')
  const code = await prisma.supplierItemCode.findFirstOrThrow({ where: { venueId: f.venue.id, code: 'H-0' } })
  expect(code.presentationName).toBe('caja')
})

it('receives resale products through Inventory, without creating raw-material FIFO batches', async () => {
  const f = await seed()
  const category = await prisma.menuCategory.create({ data: { venueId: f.venue.id, name: 'Tienda', slug: 'tienda' } })
  const product = await prisma.product.create({
    data: { venueId: f.venue.id, categoryId: category.id, name: 'Mercancía', sku: 'MERC', price: 350, unit: 'PIECE', trackInventory: true },
  })
  const inventory = await prisma.inventory.create({ data: { venueId: f.venue.id, productId: product.id, currentStock: 2 } })
  await prisma.purchaseOrderInvoiceLine.update({
    where: { id: f.invoice.lines[0].id },
    data: { rawMaterialId: null, productId: product.id, claveUnidad: 'H87', purchaseUnit: 'PIECE' },
  })
  const order = await prepare(f)
  await approvePurchaseOrder(f.venue.id, order.purchaseOrderId, f.staff.id)
  const review = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
  await confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, review.confirmationToken, f.staff.id)
  expect((await prisma.inventory.findUniqueOrThrow({ where: { id: inventory.id } })).currentStock.toString()).toBe('5')
  const movement = await prisma.inventoryMovement.findFirstOrThrow({ where: { inventoryId: inventory.id } })
  expect(movement.unitCost?.toString()).toBe('300')
  expect(movement.type).toBe('PURCHASE')
  expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(0)
})

it('credit note with positive quantities cannot create a purchase or stock', async () => {
  const f = await seed()
  await prisma.purchaseOrderInvoice.update({ where: { id: f.invoice.id }, data: { cfdiType: 'E' } })
  await expect(previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)).rejects.toThrow(/tipo I/)
  await expect(confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, 'a'.repeat(64), f.staff.id)).rejects.toThrow(/tipo I/)
  expect(await prisma.purchaseOrder.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect((await prisma.purchaseOrderInvoice.findUniqueOrThrow({ where: { id: f.invoice.id } })).inventoryPreparedAt).toBeNull()
})

it('an approved order whose total changes after preview cannot receive stock from the XML', async () => {
  const f = await seed()
  const order = await prepare(f)
  await approvePurchaseOrder(f.venue.id, order.purchaseOrderId, f.staff.id)
  const review = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
  await prisma.purchaseOrder.update({ where: { id: order.purchaseOrderId }, data: { total: 1045 } })
  await expect(confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, review.confirmationToken, f.staff.id)).rejects.toThrow(
    /modificada/,
  )
  expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect(await prisma.rawMaterialMovement.count({ where: { venueId: f.venue.id } })).toBe(0)
  expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('0')
  expect((await prisma.purchaseOrderInvoice.findUniqueOrThrow({ where: { id: f.invoice.id } })).inventoryReceivedAt).toBeNull()
  expect((await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: order.purchaseOrderId } })).status).toBe('APPROVED')
})

// hz:02084675:D1 · por el asistente REAL (catálogo + herramienta + servicio + base): antes el catálogo le quitaba su token y nunca
// preparaba ni recibía. Los candados del MCP (plan y permisos) se prueban en sus pruebas unitarias.
jest.mock('@/mcp/planGate', () => ({ planGateMessage: async () => null }))
jest.mock('@/mcp/guard', () => ({ createGuard: () => ({ venueFilter: () => ({}), requirePermission: () => undefined }) }))
jest.mock('@/mcp/audit', () => ({ auditMcpWrite: async () => undefined, mcpProvenance: async () => ({ source: 'customer-mcp' }) }))

it('hz:02084675:D1 · el asistente prepara y recibe la factura con UN «sí» cada vez; la huella del panel no confirma', async () => {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js')
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js')
  const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js')
  const { configureToolCatalog } = await import('@/mcp/catalog')
  const { registerProcurementTools } = await import('@/mcp/tools/procurement')
  const f = await seed()
  const scope = { staffId: f.staff.id, activeOrg: 'org', allowedVenueIds: [f.venue.id], scopes: ['mcp:read', 'mcp:write'] } as any
  const server = new McpServer({ name: 'd1', version: '1' })
  configureToolCatalog(server, scope, 'manual')
  registerProcurementTools(server, scope)
  const client = new Client({ name: 't', version: '1' })
  const [a, b] = InMemoryTransport.createLinkedPair()
  await Promise.all([server.connect(a), client.connect(b)])
  const call = async (args: Record<string, unknown>) =>
    JSON.parse(((await client.callTool({ name: 'supplier_invoice_inventory', arguments: args })) as any).content[0].text)
  const base = { venueId: f.venue.id, invoiceId: f.invoice.id }
  try {
    const vista = await call(base)
    expect(vista).toMatchObject({ requiresConfirmation: true, review: { action: 'PREPARE' } })
    // La huella sin firma (la que da el panel) no confirma por el asistente.
    expect(await call({ ...base, confirm: true, confirmationToken: vista.review.confirmationToken })).toMatchObject({ ok: false })
    expect(await prisma.purchaseOrder.count({ where: { venueId: f.venue.id } })).toBe(0)

    expect(await call({ ...base, confirm: true, confirmationToken: vista.confirmationToken })).toMatchObject({ ok: true })
    const order = await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId: f.venue.id } })
    expect(order.status).toBe('PENDING_APPROVAL')
    await approvePurchaseOrder(f.venue.id, order.id, f.staff.id)

    const recibir = await call(base)
    expect(recibir).toMatchObject({ requiresConfirmation: true, review: { action: 'RECEIVE' } })
    expect(await call({ ...base, confirm: true, confirmationToken: recibir.confirmationToken })).toMatchObject({ ok: true })
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('3000')
    expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(1)
    // Repetir el mismo «sí» no suma otra vez.
    await call({ ...base, confirm: true, confirmationToken: recibir.confirmationToken }).catch(() => null)
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('3000')
    expect(await prisma.stockBatch.count({ where: { venueId: f.venue.id } })).toBe(1)
  } finally {
    await client.close()
    await server.close()
  }
})

// hz:2f62da98:D1 · La factura en cajas de 21.9044 kg se recibe como la orden hecha a mano (21.904 kg), por el importe exacto del CFDI.
it('💰 3 cajas de 21.9044 kg: se prepara, se recibe 65.713 kg y la entrada vale los $900 del CFDI', async () => {
  const f = await seed()
  const raw = { id: f.raws[0].id }
  await prisma.rawMaterial.update({ where: raw, data: { unit: 'KILOGRAM' } })
  await setPresentations(f.venue.id, raw.id, [{ name: 'Caja', factorToBase: 21.9044 }])
  await prisma.purchaseOrderInvoiceLine.update({
    where: { id: f.invoice.lines[0].id },
    data: { presentationName: 'Caja', purchaseUnit: 'KILOGRAM', claveUnidad: 'XBX' },
  })
  const order = await prepare(f)
  await approvePurchaseOrder(f.venue.id, order.purchaseOrderId, f.staff.id)
  const receipt = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
  expect(receipt.lines[0].baseQuantity).toBe('65.713')
  await confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, receipt.confirmationToken, f.staff.id)
  expect((await prisma.rawMaterial.findUniqueOrThrow({ where: raw })).currentStock.toString()).toBe('65.713')
  const movement = await prisma.rawMaterialMovement.findFirstOrThrow({ where: { venueId: f.venue.id } })
  expect(movement.costImpact!.toString()).toBe('900')
  const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: order.purchaseOrderId } })
  expect(item.quantityReceived.toString()).toBe('3')
  // Deshacer y volver a recibir deja lo mismo: ni kilos ni pesos de más.
  for (const [receiveStatus, saldo] of [
    ['NOT_PROCESSED', '0'],
    ['RECEIVED', '65.713'],
  ] as const) {
    await updatePurchaseOrderItemStatus(
      f.venue.id,
      order.purchaseOrderId,
      item.id,
      { receiveStatus, ...(receiveStatus === 'RECEIVED' ? { quantityReceived: 3 } : {}) },
      f.staff.id,
    )
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: raw })).currentStock.toString()).toBe(saldo)
  }
  const movimientos = await prisma.rawMaterialMovement.findMany({ where: { venueId: f.venue.id }, take: 10 })
  expect(movimientos.reduce((suma, m) => suma + Number(m.costImpact), 0)).toBeCloseTo(900, 4)
})

// Codex r1 #4: partida en entregas, la primera valía sus cajas exactas y la segunda los kilos redondeados entre el factor.
it('💰 recibida por partes, cada entrega vale sus cajas: suman $900 y al deshacer quedan $0', async () => {
  const f = await seed()
  await prisma.rawMaterial.update({ where: { id: f.raws[0].id }, data: { unit: 'KILOGRAM' } })
  await setPresentations(f.venue.id, f.raws[0].id, [{ name: 'Caja', factorToBase: 21.9044 }])
  await prisma.purchaseOrderInvoiceLine.update({
    where: { id: f.invoice.lines[0].id },
    data: { presentationName: 'Caja', purchaseUnit: 'KILOGRAM', claveUnidad: 'XBX' },
  })
  const { purchaseOrderId } = await prepare(f)
  await approvePurchaseOrder(f.venue.id, purchaseOrderId, f.staff.id)
  const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId } })
  const importe = async () =>
    (await prisma.rawMaterialMovement.findMany({ where: { venueId: f.venue.id }, take: 10 }))
      .reduce((suma, m) => suma.add(m.costImpact!), new Prisma.Decimal(0))
      .toString()
  const guardar = (receiveStatus: 'RECEIVED' | 'NOT_PROCESSED', quantityReceived?: number) =>
    updatePurchaseOrderItemStatus(f.venue.id, purchaseOrderId, item.id, { receiveStatus, quantityReceived }, f.staff.id)
  for (const [cajas, pagado] of [
    [1, '300'],
    [2, '600'],
    [3, '900'],
  ] as const) {
    await guardar('RECEIVED', cajas)
    expect(await importe()).toBe(pagado)
  }
  expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('65.713')
  await guardar('NOT_PROCESSED')
  expect(await importe()).toBe('0')
})

// hz:2f62da98:D2 · Renombrar la presentación en el insumo llega a las facturas sin preparar y a lo aprendido; lo ya preparado no cambia.
describe('renombrar una presentación (hz:2f62da98:D2)', () => {
  const conCaja = async () => {
    const f = await seed()
    await setPresentations(f.venue.id, f.raws[0].id, [
      { name: 'Caja', factorToBase: 12000, tareWeight: 500 },
      { name: 'Cono', factorToBase: 1000 },
    ])
    await prisma.purchaseOrderInvoiceLine.update({
      where: { id: f.invoice.lines[0].id },
      data: { presentationName: 'Caja', purchaseUnit: 'GRAM' },
    })
    const aprendido = { venueId: f.venue.id, supplierId: f.supplier.id, rawMaterialId: f.raws[0].id, purchaseUnit: 'GRAM' as const }
    await prisma.supplierItemCode.createMany({
      data: [
        { ...aprendido, code: 'CAJA-1', presentationName: 'Caja' },
        { ...aprendido, code: 'CONO-1', presentationName: 'Cono' },
      ],
    })
    return f
  }
  const nombres = async (f: Awaited<ReturnType<typeof seed>>) => ({
    linea: (await prisma.purchaseOrderInvoiceLine.findUniqueOrThrow({ where: { id: f.invoice.lines[0].id } })).presentationName,
    aprendidos: (
      await prisma.supplierItemCode.findMany({
        where: { venueId: f.venue.id, code: { endsWith: '-1' } },
        orderBy: { code: 'asc' },
        take: 5,
      })
    ).map(c => c.presentationName),
  })

  it('la factura pendiente y el código aprendido toman el nombre nuevo, y la compra se prepara', async () => {
    const f = await conCaja()
    const guardadas = await setPresentations(f.venue.id, f.raws[0].id, [
      { name: 'Caja grande', factorToBase: 12000, previousName: 'Caja' },
      { name: 'Cono', factorToBase: 1000 },
    ])
    expect(await nombres(f)).toEqual({ linea: 'Caja grande', aprendidos: ['Caja grande', 'Cono'] })
    // El empaque vacío que no viene en la petición se conserva también al renombrar.
    expect(guardadas.find(p => p.name === 'Caja grande')?.tareWeight?.toString()).toBe('500')
    expect((await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)).lines[0].baseQuantity).toBe('36000')
  })

  it('intercambiar dos nombres no los mezcla', async () => {
    const f = await conCaja()
    await setPresentations(f.venue.id, f.raws[0].id, [
      { name: 'Cono', factorToBase: 12000, previousName: 'Caja' },
      { name: 'Caja', factorToBase: 1000, previousName: 'Cono' },
    ])
    expect(await nombres(f)).toEqual({ linea: 'Cono', aprendidos: ['Cono', 'Caja'] })
  })

  // Codex r1 #1: el panel reenvía solo el guardado si se pierde la respuesta; la segunda vez no puede volver a intercambiar.
  it('repetir el mismo intercambio deja lo mismo', async () => {
    const f = await conCaja()
    for (let vez = 0; vez < 2; vez++) {
      await setPresentations(f.venue.id, f.raws[0].id, [
        { name: 'Cono', factorToBase: 12000, previousName: 'Caja' },
        { name: 'Caja', factorToBase: 1000, previousName: 'Cono' },
      ])
      expect(await nombres(f)).toEqual({ linea: 'Cono', aprendidos: ['Cono', 'Caja'] })
    }
  })

  // Codex r1 #2: la línea y lo aprendido siempre quedan con un nombre que existe en el insumo, gane quien gane.
  it('identificar a la vez que se renombra no deja vivo el nombre viejo', async () => {
    for (let vuelta = 0; vuelta < 12; vuelta++) {
      const f = await conCaja()
      await prisma.purchaseOrderInvoiceLine.update({
        where: { id: f.invoice.lines[0].id },
        data: { rawMaterialId: null, presentationName: null, purchaseUnit: null },
      })
      await Promise.allSettled([
        identifyInvoiceLine({
          venueId: f.venue.id,
          invoiceId: f.invoice.id,
          lineId: f.invoice.lines[0].id,
          rawMaterialId: f.raws[0].id,
          presentationName: 'Caja',
          actorId: f.staff.id,
        }),
        setPresentations(f.venue.id, f.raws[0].id, [
          { name: 'Caja grande', factorToBase: 12000, previousName: 'Caja' },
          { name: 'Cono', factorToBase: 1000 },
        ]),
      ])
      const existen = (await prisma.rawMaterialPresentation.findMany({ where: { rawMaterialId: f.raws[0].id }, take: 5 })).map(p => p.name)
      const aprendidos = await prisma.supplierItemCode.findMany({ where: { venueId: f.venue.id }, take: 5 })
      const usados = [(await nombres(f)).linea, ...aprendidos.map(c => c.presentationName)].filter(Boolean)
      expect(usados.filter(n => !existen.includes(n!))).toEqual([])
    }
  })

  it('una factura ya preparada conserva el nombre de su orden y se recibe', async () => {
    const f = await conCaja()
    const order = await prepare(f)
    await setPresentations(f.venue.id, f.raws[0].id, [{ name: 'Caja grande', factorToBase: 12000, previousName: 'Caja' }])
    expect((await nombres(f)).linea).toBe('Caja')
    await approvePurchaseOrder(f.venue.id, order.purchaseOrderId, f.staff.id)
    const receipt = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
    await confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, receipt.confirmationToken, f.staff.id)
    expect((await prisma.rawMaterial.findUniqueOrThrow({ where: { id: f.raws[0].id } })).currentStock.toString()).toBe('36000')
  })

  it('renombrar mientras se prepara: la línea y su orden quedan con el mismo nombre, y se puede recibir', async () => {
    const f = await conCaja()
    const preview = await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)
    await Promise.allSettled([
      confirmSupplierInvoiceInventory(f.venue.id, f.invoice.id, preview.confirmationToken, f.staff.id),
      setPresentations(f.venue.id, f.raws[0].id, [{ name: 'Caja grande', factorToBase: 12000, previousName: 'Caja' }]),
    ])
    const invoice = await prisma.purchaseOrderInvoice.findUniqueOrThrow({ where: { id: f.invoice.id } })
    const purchaseOrderId = invoice.purchaseOrderId ?? (await prepare(f)).purchaseOrderId
    const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId } })
    expect((await nombres(f)).linea).toBe(item.presentationName)
    await approvePurchaseOrder(f.venue.id, purchaseOrderId, f.staff.id)
    expect((await previewSupplierInvoiceInventory(f.venue.id, f.invoice.id)).action).toBe('RECEIVE')
  })

  it('no toca a otro insumo con el mismo nombre, y sin nombre anterior todo sigue como hoy', async () => {
    const f = await conCaja()
    const g = await conCaja()
    await setPresentations(f.venue.id, f.raws[0].id, [{ name: 'Caja grande', factorToBase: 12000, previousName: 'Caja' }])
    expect((await nombres(g)).linea).toBe('Caja')
    await setPresentations(g.venue.id, g.raws[0].id, [{ name: 'Otra', factorToBase: 12000 }])
    expect((await nombres(g)).linea).toBe('Caja')
  })
})
