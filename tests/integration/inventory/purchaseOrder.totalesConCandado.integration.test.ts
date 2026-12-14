import express, { type ErrorRequestHandler } from 'express'
import request from 'supertest'
import inventoryRouter from '@/routes/dashboard/inventory.routes'
import type AppError from '@/errors/AppError'
import { randomUUID } from 'node:crypto'
import prisma from '@/utils/prismaClient'
import {
  createPurchaseOrder,
  deletePurchaseOrder,
  recalculatePurchaseOrderStatus,
  receiveAllItems,
  updatePurchaseOrder,
  updatePurchaseOrderFees,
  updatePurchaseOrderItemStatus,
} from '@/services/dashboard/purchaseOrder.service'
import { createPurchaseOrder as createPurchaseOrderDelPos } from '@/services/mobile/purchase-order.mobile.service'
import { previewSupplierInvoiceInventory, confirmSupplierInvoiceInventory } from '@/services/dashboard/supplierInvoiceInventory.service'
import { rejectPurchaseOrder } from '@/services/dashboard/purchaseOrderWorkflow.service'
import { CreatePurchaseOrderSchema, CreatePurchaseOrderDto, UpdatePurchaseOrderSchema } from '@/schemas/dashboard/inventory.schema'
import { Decimal } from '@prisma/client/runtime/library'
import { Prisma } from '@prisma/client'

// El arnés de integración apaga la bitácora (logAction); esta prueba la lee, así que usa la real.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
jest.mock('@/services/resend.service', () => ({ sendPurchaseOrderEmail: jest.fn(async () => true) }))

jest.mock('@/middlewares/checkPermission.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkPermission.middleware'),
  checkPermission: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}))

// D51 (hz:77bc0e80:D51, Codex r3 de D43 #1 y #3): editar renglones y «Editar tarifas» calculan los totales con lo que hay en la orden
// BAJO SU CANDADO, siempre desde los renglones; y quien guarda una orden que cambió desde que la abrió recibe un 409.
describe('Orden de compra: los totales cuadran con sus tasas aunque dos personas guarden a la vez', () => {
  const venueIds: string[] = []
  const orgIds: string[] = []
  const staffIds: string[] = []

  async function negocio() {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D51 ${sufijo}`, email: `d51-${sufijo}@avoqado.test`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: { organizationId: org.id, name: `D51 ${sufijo}`, slug: `d51-${sufijo}`, timezone: 'America/Mexico_City', currency: 'MXN' },
    })
    venueIds.push(venue.id)
    const staff = await prisma.staff.create({ data: { email: `d51-${sufijo}@example.invalid`, firstName: 'Dueño', lastName: 'D51' } })
    staffIds.push(staff.id)
    const supplier = await prisma.supplier.create({ data: { venueId: venue.id, name: `Proveedor ${sufijo}` } })
    const rawMaterial = await prisma.rawMaterial.create({
      data: {
        venueId: venue.id,
        name: `Insumo ${sufijo}`,
        sku: `D51-${sufijo}`.slice(0, 60),
        category: 'OTHER',
        currentStock: new Decimal(0),
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        minimumStock: new Decimal(0),
        reorderPoint: new Decimal(10),
        costPerUnit: new Decimal(5),
        avgCostPerUnit: new Decimal(5),
      },
    })
    return { venueId: venue.id, supplierId: supplier.id, rawMaterialId: rawMaterial.id, staffId: staff.id }
  }
  type Negocio = Awaited<ReturnType<typeof negocio>>

  const crear = (n: Negocio, unitPrice: number, taxRate = 0.16, commissionRate = 0) =>
    createPurchaseOrder(n.venueId, {
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate,
      commissionRate,
      shippingAddressType: 'VENUE',
      items: [{ rawMaterialId: n.rawMaterialId, quantityOrdered: 1, unit: 'KILOGRAM', unitPrice }],
    })

  const renglones = (n: Negocio, unitPrice: number) => [
    { rawMaterialId: n.rawMaterialId, quantityOrdered: 1, unit: 'KILOGRAM' as const, unitPrice },
  ]

  const leer = (id: string) => prisma.purchaseOrder.findUniqueOrThrow({ where: { id } })

  it('r5-4: editar sólo la nota de una compra rechazada del XML conserva sus dos conceptos y $20,201.01', async () => {
    const n = await negocio()
    const base = await prisma.rawMaterial.update({
      where: { id: n.rawMaterialId },
      data: { unit: 'GRAM' },
      select: { venueId: true, unit: true, unitType: true, reorderPoint: true, costPerUnit: true, avgCostPerUnit: true },
    })
    const second = await prisma.rawMaterial.create({
      data: { ...base, name: 'Otro insumo', sku: 'OTRO', currentStock: 0, minimumStock: 0 },
    })
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { taxId: 'AAA010101AAA' } })
    const invoice = await prisma.purchaseOrderInvoice.create({
      data: {
        venueId: n.venueId,
        supplierId: n.supplierId,
        uuid: randomUUID(),
        emisorRfc: 'AAA010101AAA',
        emisorNombre: 'Proveedor',
        fechaEmision: new Date(),
        currency: 'MXN',
        cfdiType: 'I',
        subtotalCents: 2020101,
        descuentoCents: 0,
        ivaCents: 0,
        totalCents: 2020101,
        matchStatus: 'NO_ORDER',
        lines: {
          create: [1010050, 1010051].map((importeCents, index) => ({
            rawMaterialId: index === 0 ? n.rawMaterialId : second.id,
            cantidad: 1010000,
            claveUnidad: 'GRM',
            purchaseUnit: 'GRAM',
            supplierItemCode: `H-${index}`,
            descripcion: 'Harina',
            valorUnitarioCents: 1,
            importeCents,
            descuentoCents: 0,
          })),
        },
      },
    })
    const preview = await previewSupplierInvoiceInventory(n.venueId, invoice.id)
    const { purchaseOrderId } = await confirmSupplierInvoiceInventory(n.venueId, invoice.id, preview.confirmationToken, n.staffId)
    try {
      await rejectPurchaseOrder(n.venueId, purchaseOrderId, 'Cambiar la nota', n.staffId)
      const before = await prisma.purchaseOrder.findUniqueOrThrow({
        where: { id: purchaseOrderId },
        include: { items: { orderBy: { id: 'asc' } } },
      })
      expect(before.total.toFixed(2)).toBe('20201.01')
      expect(before.items.map(item => item.unitPrice.toFixed(8))).toEqual(['0.01000050', '0.01000050'])
      await updatePurchaseOrder(n.venueId, purchaseOrderId, {
        notes: 'Nota nueva',
        items: before.items.map(item => ({
          id: item.id,
          rawMaterialId: item.rawMaterialId!,
          unit: item.unit,
          quantityOrdered: item.quantityOrdered.toNumber(),
          unitPrice: item.unitPrice.toNumber(),
        })),
      })
      const after = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: purchaseOrderId }, include: { items: true } })
      expect(after.notes).toBe('Nota nueva')
      expect(after.total.toFixed(2)).toBe('20201.01')
      expect(after.items.map(item => [item.id, item.total.toFixed(2)]).sort()).toEqual(
        before.items.map(item => [item.id, item.total.toFixed(2)]).sort(),
      )
    } finally {
      await prisma.purchaseOrderInvoice.delete({ where: { id: invoice.id } })
      await prisma.supplierItemCode.deleteMany({ where: { venueId: n.venueId } })
    }
  })

  function datosConLlave(n: Negocio) {
    return {
      operationId: randomUUID(),
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0,
      commissionRate: 0,
      shippingAddressType: 'VENUE',
      items: renglones(n, 100),
    } satisfies CreatePurchaseOrderDto & { operationId: string }
  }

  const confirmar = (n: Negocio, cambios: Partial<CreatePurchaseOrderDto> & { allowDuplicate?: boolean } = {}) =>
    createPurchaseOrder(
      n.venueId,
      CreatePurchaseOrderSchema.parse({ body: { ...datosConLlave(n), status: 'CONFIRMED', ...cambios }, params: { venueId: n.venueId } })
        .body,
      n.staffId,
      'dashboard',
    )

  function comprasDelPanel(n: Negocio) {
    const app = express()
    app.use(express.json())
    app.use(
      '/venues/:venueId/inventory',
      (req, _res, next) => {
        req.authContext = { userId: n.staffId, venueId: n.venueId, orgId: '', role: 'OWNER' }
        next()
      },
      inventoryRouter,
    )
    const errorHandler: ErrorRequestHandler = (err: AppError, _req, res, _next) => {
      res.status(err.statusCode ?? 500).json({ message: err.message, code: err.code, details: err.details })
    }
    app.use(errorHandler)
    return { http: request(app), path: `/venues/${n.venueId}/inventory/purchase-orders` }
  }

  it('r17-1: el PUT parcial conserva el tope y responde la configuración completa', async () => {
    const n = await negocio()
    const { http } = comprasDelPanel(n)
    const path = `/venues/${n.venueId}/inventory/auto-reorder`
    const inicial = { enabled: false, dailyCapMxn: 500, minUrgency: 'LOW' }
    expect(await http.put(path).send(inicial)).toMatchObject({ status: 200, body: { config: inicial } })
    expect(await http.put(path).send({ minUrgency: 'HIGH' })).toMatchObject({
      status: 200,
      body: { config: { enabled: false, dailyCapMxn: 500, minUrgency: 'HIGH' } },
    })
    const estado = await prisma.venue.findUniqueOrThrow({ where: { id: n.venueId }, select: { autoReorderConfig: true } })
    expect(estado.autoReorderConfig).toEqual({ enabled: false, dailyCapMxn: 500, minUrgency: 'HIGH' })
    const bitacora = await prisma.activityLog.findMany({
      where: { venueId: n.venueId, action: 'AUTO_REORDER_CONFIG_UPDATED' },
      orderBy: { createdAt: 'asc' },
      select: { data: true },
    })
    expect(bitacora.map(fila => fila.data)).toEqual([{ dailyCapMxn: 500 }, { minUrgency: 'HIGH' }])
  })

  it('reorden: dos gerentes guardan campos distintos y sigue vigente la regla de dirección', async () => {
    const n = await negocio()
    const { http } = comprasDelPanel(n)
    const path = `/venues/${n.venueId}/inventory/auto-reorder`
    const responses = await Promise.all([http.put(path).send({ dailyCapMxn: 500 }), http.put(path).send({ minUrgency: 'HIGH' })])
    expect(responses.map(response => response.status)).toEqual([200, 200])
    expect((await http.get(path)).body.config).toEqual({ enabled: false, dailyCapMxn: 500, minUrgency: 'HIGH' })
    expect((await http.put(path).send({ enabled: true })).status).toBe(400)
    await prisma.venue.update({ where: { id: n.venueId }, data: { address: 'Calle de pruebas' } })
    expect((await http.put(path).send({ enabled: true, dailyCapMxn: null })).body.config).toEqual({
      enabled: true,
      dailyCapMxn: null,
      minUrgency: 'HIGH',
    })
  })

  it.each([false, true])('r19: el 400 de proveedor repetido no lleva datos de la ficha (borrado: %s)', async archived => {
    const n = await negocio()
    const { http } = comprasDelPanel(n)
    await prisma.supplier.create({ data: { venueId: n.venueId, name: 'CAFE NORTE', email: 'otro@example.invalid' } })
    const original = await prisma.supplier.create({
      data: {
        venueId: n.venueId,
        name: 'Cafe Norte',
        email: 'compras@example.invalid',
        active: false,
        deletedAt: archived ? new Date() : null,
      },
    })
    // El aviso repite lo que se escribió («cafe norte»), no el nombre guardado («Cafe Norte»).
    const res = await http.post(`/venues/${n.venueId}/inventory/suppliers`).send({ name: 'cafe norte' })
    expect(res).toMatchObject({
      status: 400,
      body: { code: 'SUPPLIER_NAME_ALREADY_EXISTS', message: 'Ya existe un proveedor llamado "cafe norte".' },
    })
    expect(JSON.stringify(res.body)).not.toContain('Cafe Norte')
    // El rechazo no lleva datos de la ficha: se leen en la lista de proveedores, con su permiso.
    expect(JSON.stringify(res.body)).not.toContain('compras@example.invalid')
    expect(JSON.stringify(res.body)).not.toContain(original.id)
  })

  it.each([
    ['es', { quantityOrdered: 0.0004, unitPrice: 100_000 }, 'Máximo 3 decimales'],
    ['en', { quantityOrdered: 1.2345 }, 'At most 3 decimal places'],
  ] as const)('r15-1: rechaza el redondeo en alta y edición (%s)', async (language, valores, message) => {
    const n = await negocio()
    const { http, path } = comprasDelPanel(n)
    const payload = datosConLlave(n)
    const items = [{ ...payload.items[0], ...valores }]
    expect(
      await http
        .post(path)
        .set('Accept-Language', language)
        .send({ ...payload, items }),
    ).toMatchObject({
      status: 400,
      body: { message },
    })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(0)

    const valid = [{ ...payload.items[0], quantityOrdered: 0.123, unitPrice: 1.12345678 }]
    const { body } = await http
      .post(path)
      .send({ ...payload, items: valid })
      .expect(201)
    const id = body.data.id
    expect(await http.put(`${path}/${id}`).set('Accept-Language', language).send({ items })).toMatchObject({
      status: 400,
      body: { message },
    })
    const saved = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: id } })
    expect(saved.quantityOrdered.toString()).toBe('0.123')
    expect(saved.unitPrice.toString()).toBe('1.12345678')
  })

  it('b15: el panel anterior crea y confirma la orden en dos pasos', async () => {
    const n = await negocio()
    const { http, path } = comprasDelPanel(n)
    const payload = { ...datosConLlave(n), operationId: undefined }
    const draft = await http.post(path).send(payload)
    expect(draft).toMatchObject({ status: 201, body: { data: { status: 'DRAFT' } } })
    const { id, orderNumber } = draft.body.data

    expect(await http.put(`${path}/${id}`).send({ status: 'CONFIRMED' })).toMatchObject({
      status: 200,
      body: { data: { id, orderNumber, status: 'CONFIRMED' } },
    })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
  })

  it('b15: el panel anterior edita los renglones sin enviar sus ids', async () => {
    const n = await negocio()
    const original = await confirmar(n, { status: 'DRAFT' })
    const { http, path } = comprasDelPanel(n)
    expect(await http.put(`${path}/${original.id}`).send({ items: renglones(n, 200), notes: 'Edición' })).toMatchObject({
      status: 200,
      body: { data: { notes: 'Edición', total: '200' } },
    })
  })

  it('b15: el primer paso del alta anterior espera el candado de comparación del proveedor', async () => {
    const n = await negocio()
    const supplierKey = `purchase-order-confirm:${n.venueId}:${n.supplierId}`
    let alta: ReturnType<typeof confirmar> | undefined
    try {
      await prisma.$transaction(async tx => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${supplierKey}, 0))`
        alta = confirmar(n, { operationId: undefined, status: undefined })
        let guardada = false
        void alta.then(
          () => {
            guardada = true
          },
          () => {
            guardada = true
          },
        )
        const hasta = Date.now() + 5_000
        let enEspera = false
        while (!guardada && !enEspera && Date.now() < hasta) {
          const [lock] = await tx.$queryRaw<{ enEspera: boolean }[]>`
            SELECT EXISTS (
              SELECT 1 FROM pg_locks
              WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
                AND NOT granted AND objsubid = 1
                AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${supplierKey}, 0)
            ) AS "enEspera"
          `
          enEspera = lock.enEspera
          if (!enEspera) await esperar(10)
        }
        expect(enEspera).toBe(true)
      })
    } finally {
      await alta
    }
    expect(await alta).toMatchObject({ status: 'DRAFT' })
  })

  it('b15: editar el precio sin id conserva 12 piezas por caja al recibir', async () => {
    const n = await negocio()
    await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { unit: 'PIECE', unitType: 'COUNT' } })
    const presentacion = await prisma.rawMaterialPresentation.create({
      data: { venueId: n.venueId, rawMaterialId: n.rawMaterialId, name: 'Caja', factorToBase: 12 },
    })
    const caja = { ...renglones(n, 100)[0], unit: 'PIECE' as const, presentationName: 'Caja', quantityOrdered: 2 }
    const original = await confirmar(n, { items: [caja], status: 'DRAFT' })
    await prisma.rawMaterialPresentation.update({ where: { id: presentacion.id }, data: { factorToBase: 24 } })

    await updatePurchaseOrder(n.venueId, original.id, { items: [{ ...caja, unitPrice: 110 }] })
    await updatePurchaseOrder(n.venueId, original.id, { status: 'CONFIRMED' })
    await receiveAllItems(n.venueId, original.id, {}, n.staffId)
    const stock = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: n.rawMaterialId } })
    expect(stock.currentStock.toNumber()).toBe(24)
  })

  it('r13-1: una alta confirmada sin llave no activa el aviso del panel', async () => {
    const n = await negocio()
    const { http, path } = comprasDelPanel(n)
    const payload = { ...datosConLlave(n), operationId: undefined }
    const anterior = await confirmar(n)
    const draft = await http.post(path).send(payload)
    expect(draft).toMatchObject({ status: 201, body: { data: { status: 'DRAFT' } } })
    const duplicate = await http.post(path).send({ ...payload, status: 'CONFIRMED' })
    expect(duplicate).toMatchObject({ status: 201, body: { data: { status: 'CONFIRMED' } } })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId, status: 'CONFIRMED' } })).toBe(2)
    expect((await leer(anterior.id)).orderNumber).toMatch(/-001$/)
  })

  it('r13-1: otra alta directa advierte del borrador del panel después de confirmarlo', async () => {
    const n = await negocio()
    const buyerB = await prisma.staff.create({
      data: { email: `buyer-b-${n.venueId}@example.invalid`, firstName: 'Comprador', lastName: 'B' },
    })
    staffIds.push(buyerB.id)
    const buyerA = comprasDelPanel(n)
    const { http, path } = comprasDelPanel({ ...n, staffId: buyerB.id })
    const draft = await buyerA.http.post(path).send(datosConLlave(n))
    expect(draft).toMatchObject({ status: 201, body: { data: { status: 'DRAFT' } } })
    const { id, orderNumber } = draft.body.data
    const payload = { ...datosConLlave(n), status: 'CONFIRMED', expectedStaffId: buyerB.id }

    expect(await buyerA.http.put(`${path}/${id}`).send({ status: 'CONFIRMED' })).toMatchObject({ status: 200 })
    expect(await http.post(path).send(payload)).toMatchObject({
      status: 409,
      body: { code: 'PURCHASE_ORDER_DUPLICATE', details: { id, orderNumber } },
    })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
    expect(await http.post(path).send({ ...payload, allowDuplicateOf: [id] })).toMatchObject({ status: 201 })
  })

  // D56 (#24): con dos órdenes iguales recientes salía un aviso por cada una. Uno solo las trae todas.
  it('d56: una confirmación cubre todas las iguales que había en ese aviso', async () => {
    const n = await negocio()
    const { http, path } = comprasDelPanel(n)
    const payload = { ...datosConLlave(n), status: 'CONFIRMED', expectedStaffId: n.staffId }
    const primera = await http.post(path).send(payload)
    const otraLlave = () => ({ ...payload, operationId: randomUUID() })
    const segunda = await http.post(path).send({ ...otraLlave(), allowDuplicateOf: [primera.body.data.id] })
    expect(segunda.status).toBe(201)

    const aviso = await http.post(path).send(otraLlave())
    expect(aviso).toMatchObject({ status: 409, body: { code: 'PURCHASE_ORDER_DUPLICATE', details: { id: segunda.body.data.id } } })
    expect(aviso.body.details.alsoMatching).toEqual([{ id: primera.body.data.id, orderNumber: primera.body.data.orderNumber }])
    expect(
      await http.post(path).send({ ...otraLlave(), allowDuplicateOf: [aviso.body.details.id, aviso.body.details.alsoMatching[0].id] }),
    ).toMatchObject({ status: 201 })
  })

  it.each(['DRAFT', 'PENDING_APPROVAL', 'REJECTED', 'APPROVED', 'SENT'] as const)(
    'r13-1: una compra del panel en %s no activa el aviso',
    async status => {
      const n = await negocio()
      const draft = await confirmar(n, { status: 'DRAFT' })
      expect(draft).toMatchObject({ status: 'DRAFT', createdInDashboard: true })
      await prisma.purchaseOrder.update({ where: { id: draft.id }, data: { status } })
      await expect(confirmar(n)).resolves.toMatchObject({ status: 'CONFIRMED' })
    },
  )

  it('un renglón nuevo con id null toma la equivalencia vigente aunque coincida con el que reemplaza', async () => {
    const n = await negocio()
    const presentation = await prisma.rawMaterialPresentation.create({
      data: { venueId: n.venueId, rawMaterialId: n.rawMaterialId, name: 'Caja', factorToBase: 12 },
    })
    const caja = { ...renglones(n, 100)[0], presentationName: 'Caja' }
    const original = await confirmar(n, { items: [caja], status: 'DRAFT' })
    await prisma.rawMaterialPresentation.update({ where: { id: presentation.id }, data: { factorToBase: 24 } })
    const { http, path } = comprasDelPanel(n)
    const res = await http.put(`${path}/${original.id}`).send({ items: [{ ...caja, id: null }] })
    expect(res).toMatchObject({ status: 200, body: { data: { items: [{ presentationFactor: '24' }] } } })
  })

  it('r6-1: una segunda confirmación igual con otra llave devuelve 409 y el folio original', async () => {
    const n = await negocio()
    const original = await confirmar(n)
    await expect(confirmar(n)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PURCHASE_ORDER_DUPLICATE',
      details: { id: original.id, orderNumber: original.orderNumber },
    })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
  })

  it.each(['SHIPPED', 'PARTIAL', 'RECEIVED'] as const)(
    'r8-1: fecha prevista, notas, tasas y estado %s no ocultan la compra parecida',
    async status => {
      const n = await negocio()
      const tomorrow = new Date(Date.now() + 86_400_000)
      const later = new Date(Date.now() + 2 * 86_400_000)
      const original = await confirmar(n, { expectedDeliveryDate: tomorrow.toISOString(), notes: 'Entregar a las 8' })
      await prisma.purchaseOrder.update({ where: { id: original.id }, data: { status } })
      await expect(
        confirmar(n, { expectedDeliveryDate: later.toISOString(), notes: 'Entregar a las 16', taxRate: 0.16 }),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'PURCHASE_ORDER_DUPLICATE',
        details: { id: original.id, orderNumber: original.orderNumber, createdAt: expect.any(Date) },
      })
      expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
    },
  )

  it.each([
    { shippingAddressType: 'VENUE' },
    { shippingAddress: 'Calle 2' },
    { shippingCity: 'Otra ciudad' },
    { shippingState: 'Otro estado' },
    { shippingZipCode: '12346' },
  ] as const)('r8-1: el cambio de domicilio %j todavía avisa y permite crear otra compra', async change => {
    const n = await negocio()
    const shipping = {
      shippingAddressType: 'CUSTOM' as const,
      shippingAddress: 'Calle 1',
      shippingCity: 'Ciudad',
      shippingState: 'Estado',
      shippingZipCode: '12345',
    }
    const original = await confirmar(n, shipping)
    await expect(confirmar(n, { ...shipping, ...change })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PURCHASE_ORDER_DUPLICATE',
      details: { id: original.id, orderNumber: original.orderNumber },
    })
    const other = await confirmar(n, { ...shipping, ...change, allowDuplicateOf: [original.id] })
    expect(other.id).not.toBe(original.id)
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(2)
  })

  it('r7-6: guarda 500 g y al recibir entran 500 g', async () => {
    const n = await negocio()
    await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { unit: 'GRAM' } })
    const order = await confirmar(n, { items: [{ ...renglones(n, 1)[0], unit: 'GRAM', quantityOrdered: 500 }] })
    const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: order.id } })
    expect(item.unit).toBe('GRAM')
    expect(item.quantityOrdered.toNumber()).toBe(500)
    await receiveAllItems(n.venueId, order.id, {}, n.staffId)
    const updated = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: n.rawMaterialId } })
    expect(updated.currentStock.toNumber()).toBe(500)
  })

  // hz:7b93121d:D2 (decisión ya en develop): el panel guarda la unidad que llega; sólo el asistente rechaza la que no cuadra.
  // Lo que protege la existencia es la recepción, que no convierte entre tipos de unidad.
  it('unión con D2: litros para un insumo en gramos se guarda como llega y la recepción no mueve la existencia', async () => {
    const n = await negocio()
    await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { unit: 'GRAM' } })
    const order = await confirmar(n, { items: [{ ...renglones(n, 1)[0], unit: 'LITER', quantityOrdered: 500 }] })
    const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: order.id } })
    expect(item.unit).toBe('LITER')
    const antes = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: n.rawMaterialId } })
    await expect(receiveAllItems(n.venueId, order.id, {}, n.staffId)).rejects.toMatchObject({ statusCode: 400 })
    const despues = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: n.rawMaterialId } })
    expect(despues.currentStock.toNumber()).toBe(antes.currentStock.toNumber())
  })

  it('r7-8: al editar renglones valida el impuesto con la tasa guardada', async () => {
    const n = await negocio()
    const original = await crear(n, 100, 1)
    await expect(
      updatePurchaseOrder(n.venueId, original.id, {
        items: [{ ...renglones(n, 10_000)[0], quantityOrdered: 10_000 }],
      }),
    ).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/impuesto/) })
    expect((await leer(original.id)).total.toNumber()).toBe(200)
  })

  it('r7-8: al subir una tarifa valida el impuesto con el subtotal guardado', async () => {
    const n = await negocio()
    const original = await createPurchaseOrder(n.venueId, {
      ...datosConLlave(n),
      items: [{ ...renglones(n, 10_000)[0], quantityOrdered: 10_000 }],
    })
    await expect(updatePurchaseOrderFees(n.venueId, original.id, { taxRate: 1 })).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringMatching(/impuesto/),
    })
    expect((await leer(original.id)).total.toNumber()).toBe(100_000_000)
  })

  it('r6-1: dos confirmaciones iguales simultáneas crean una sola orden', async () => {
    const n = await negocio()
    const results = await Promise.allSettled([confirmar(n), confirmar(n)])
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(results).toContainEqual(expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ statusCode: 409 }) }))
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
  })

  it('r9-1: dos compradores que vieron el folio del jueves crean una sola orden para el viernes', async () => {
    const n = await negocio()
    const thursday = new Date(Date.now() + 86_400_000).toISOString()
    const friday = new Date(Date.now() + 2 * 86_400_000).toISOString()
    const original = await confirmar(n, { expectedDeliveryDate: thursday })
    const next = { expectedDeliveryDate: friday }
    for (const buyer of ['A', 'B']) {
      await expect(confirmar(n, { ...next, notes: buyer })).rejects.toMatchObject({ details: { id: original.id } })
    }
    const seen = { allowDuplicateOf: [original.id], allowDuplicate: true }
    const results = await Promise.allSettled(['A', 'B'].map(buyer => confirmar(n, { ...next, ...seen, notes: buyer })))
    const created = results.filter(result => result.status === 'fulfilled')
    expect(created).toHaveLength(1)
    expect(results).toContainEqual(
      expect.objectContaining({
        status: 'rejected',
        reason: expect.objectContaining({
          statusCode: 409,
          details: {
            id: created[0].value.id,
            orderNumber: created[0].value.orderNumber,
            createdAt: expect.any(Date),
            alsoMatching: [],
          },
        }),
      }),
    )
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(2)
  })

  it('r9-4: editar precio y cantidad conserva la caja histórica; duplicar o elegir otra presentación usa el catálogo vigente', async () => {
    const n = await negocio()
    await prisma.rawMaterialPresentation.createMany({
      data: [
        { venueId: n.venueId, rawMaterialId: n.rawMaterialId, name: 'Caja', factorToBase: 12 },
        { venueId: n.venueId, rawMaterialId: n.rawMaterialId, name: 'Paquete', factorToBase: 6 },
      ],
    })
    const caja = { ...renglones(n, 100)[0], presentationName: 'Caja', quantityOrdered: 2 }
    const original = await confirmar(n, { items: [caja], status: 'DRAFT' })
    await prisma.rawMaterialPresentation.updateMany({
      where: { venueId: n.venueId, name: 'Caja' },
      data: { factorToBase: 24 },
    })
    const line = (orderId: string) => prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: orderId } })
    const factor = async (orderId: string) => (await line(orderId)).presentationFactor?.toNumber()
    const duplicate = await confirmar(n, { items: [{ ...caja, quantityOrdered: 4 }], status: 'DRAFT' })
    expect(await factor(duplicate.id)).toBe(24)

    const id = (await line(original.id)).id
    const update = UpdatePurchaseOrderSchema.parse({
      params: { venueId: n.venueId, purchaseOrderId: original.id },
      body: { items: [{ ...caja, id, unitPrice: 110 }] },
    })
    expect(update.body.items?.[0]).toHaveProperty('id', id)
    await updatePurchaseOrder(n.venueId, original.id, update.body)
    expect(await factor(original.id)).toBe(12)
    const corrected = { ...caja, id: (await line(original.id)).id, unitPrice: 110, quantityOrdered: 3 }
    await updatePurchaseOrder(n.venueId, original.id, { items: [corrected] })
    expect(await factor(original.id)).toBe(12)
    const changedPresentation = { ...caja, id: (await line(duplicate.id)).id, presentationName: 'Paquete' }
    await updatePurchaseOrder(n.venueId, duplicate.id, { items: [changedPresentation] })
    expect(await factor(duplicate.id)).toBe(6)
    await updatePurchaseOrder(n.venueId, original.id, { status: 'CONFIRMED' })
    await receiveAllItems(n.venueId, original.id, {}, n.staffId)
    const stock = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: n.rawMaterialId } })
    expect(stock.currentStock.toNumber()).toBe(36)
  })

  it.each([2, 3])('r10-3: quitar la caja de 12 y agregar %i cajas sin id usa la caja vigente de 24', async quantityOrdered => {
    const n = await negocio()
    const presentation = await prisma.rawMaterialPresentation.create({
      data: { venueId: n.venueId, rawMaterialId: n.rawMaterialId, name: 'Caja', factorToBase: 12 },
    })
    const caja = { ...renglones(n, 100)[0], presentationName: 'Caja', quantityOrdered: 2 }
    const original = await confirmar(n, { items: [caja], status: 'DRAFT' })
    await prisma.rawMaterialPresentation.update({ where: { id: presentation.id }, data: { factorToBase: 24 } })

    const body = UpdatePurchaseOrderSchema.parse({
      params: { venueId: n.venueId, purchaseOrderId: original.id },
      body: { items: [{ ...caja, id: null, quantityOrdered }] },
    }).body
    await updatePurchaseOrder(n.venueId, original.id, body)
    await updatePurchaseOrder(n.venueId, original.id, { status: 'CONFIRMED' })
    await receiveAllItems(n.venueId, original.id, {}, n.staffId)
    const stock = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: n.rawMaterialId } })
    expect(stock.currentStock.toNumber()).toBe(quantityOrdered * 24)
  })

  it('r6-1: una captura de otra cuenta no se confirma con el usuario actual', async () => {
    const n = await negocio()
    const other = await negocio()
    const body = CreatePurchaseOrderSchema.parse({
      body: { ...datosConLlave(n), status: 'CONFIRMED', expectedStaffId: other.staffId },
      params: { venueId: n.venueId },
    }).body
    await expect(createPurchaseOrder(n.venueId, body, n.staffId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PURCHASE_ORDER_ACTOR_CHANGED',
    })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(0)
  })

  it('r6-1: autorizar un folio permite otra igual y su reintento devuelve ese segundo folio', async () => {
    const n = await negocio()
    const original = await confirmar(n)
    const operationId = randomUUID()
    const orderDate = new Date().toISOString()
    const otra = await confirmar(n, { allowDuplicateOf: [original.id], operationId, orderDate })
    expect(otra.id).not.toBe(original.id)
    expect(await confirmar(n, { allowDuplicateOf: [original.id], operationId, orderDate })).toMatchObject({
      id: otra.id,
      orderNumber: otra.orderNumber,
    })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(2)
  })

  it('r6-1: dos renglones distintos con el mismo total permiten otra orden', async () => {
    const n = await negocio()
    const original = await confirmar(n)
    const other = await confirmar(n, { items: [{ ...renglones(n, 50)[0], quantityOrdered: 2 }] })
    expect(other.total.equals(original.total)).toBe(true)
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(2)
  })

  it('r6-1: compara los mismos renglones aunque cambien de orden y deja pasar si sólo quedan canceladas o vencidas', async () => {
    const n = await negocio()
    const second = await prisma.rawMaterial.create({
      data: {
        venueId: n.venueId,
        name: 'Segundo insumo',
        sku: 'SEGUNDO',
        category: 'OTHER',
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        currentStock: 0,
        minimumStock: 0,
        reorderPoint: 0,
        costPerUnit: 50,
        avgCostPerUnit: 50,
      },
    })
    const items = [...renglones(n, 25), { ...renglones(n, 50)[0], rawMaterialId: second.id }]
    const original = await confirmar(n, { items })
    const inverted = [...items].reverse()
    await expect(confirmar(n, { items: inverted })).rejects.toMatchObject({ code: 'PURCHASE_ORDER_DUPLICATE' })
    await prisma.purchaseOrder.update({ where: { id: original.id }, data: { status: 'CANCELLED' } })
    const other = await confirmar(n, { items: inverted })
    await prisma.purchaseOrder.update({ where: { id: other.id }, data: { createdAt: new Date(Date.now() - 31 * 60 * 1000) } })
    await expect(confirmar(n, { items })).resolves.toMatchObject({ status: 'CONFIRMED' })
  })

  it.each(['auto-reorden', 'CFDI', 'POS'])('r8-2: una compra reciente de %s no activa el aviso del panel', async origin => {
    const n = await negocio()
    await prisma.purchaseOrder.create({
      data: {
        venueId: n.venueId,
        supplierId: n.supplierId,
        orderNumber: origin === 'CFDI' ? 'XML-cfdi-test' : 'OC-EXTERNA',
        autoGenerated: origin === 'auto-reorden',
        createdById: origin === 'POS' ? n.staffId : undefined,
        orderDate: new Date(),
        subtotal: 100,
        total: 100,
        items: { create: [{ ...renglones(n, 100)[0], total: 100 }] },
      },
    })
    await expect(confirmar(n)).resolves.toMatchObject({ status: 'CONFIRMED' })
  })

  it.each([false, true])('r8-5: al reordenar, el renglón intacto conserva su factor y el reemplazado=%s usa el suyo', async replaced => {
    const n = await negocio()
    const second = await prisma.rawMaterial.create({
      data: {
        venueId: n.venueId,
        name: 'Segundo insumo',
        sku: 'SEGUNDO',
        category: 'OTHER',
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        currentStock: 0,
        minimumStock: 0,
        reorderPoint: 0,
        costPerUnit: 10,
        avgCostPerUnit: 10,
      },
    })
    await prisma.rawMaterialPresentation.createMany({
      data: [n.rawMaterialId, second.id].map(rawMaterialId => ({ venueId: n.venueId, rawMaterialId, name: 'Caja', factorToBase: 12 })),
    })
    const caja = { ...renglones(n, 100)[0], presentationName: 'Caja', quantityOrdered: 2 }
    const otraCaja = { ...caja, rawMaterialId: second.id, quantityOrdered: 1 }
    const original = await confirmar(n, { items: [caja, otraCaja], status: 'DRAFT' })
    await prisma.rawMaterialPresentation.updateMany({ where: { venueId: n.venueId }, data: { factorToBase: 24 } })
    const lines = await prisma.purchaseOrderItem.findMany({ where: { purchaseOrderId: original.id } })
    const cajaId = lines.find(item => item.quantityOrdered.equals(2))!.id
    const otraCajaId = lines.find(item => item.quantityOrdered.equals(1))!.id
    const editedItems = [
      { ...otraCaja, id: replaced ? undefined : otraCajaId, unitPrice: 110 },
      { ...caja, id: cajaId },
    ]
    await updatePurchaseOrder(n.venueId, original.id, {
      items: editedItems,
    })
    const items = await prisma.purchaseOrderItem.findMany({ where: { purchaseOrderId: original.id, presentationName: 'Caja' } })
    expect(items.find(item => item.quantityOrdered.equals(2))?.presentationFactor?.toNumber()).toBe(12)
    expect(items.find(item => item.quantityOrdered.equals(1))?.presentationFactor?.toNumber()).toBe(replaced ? 24 : 12)
    await updatePurchaseOrder(n.venueId, original.id, { status: 'CONFIRMED' })
    await receiveAllItems(n.venueId, original.id, {}, n.staffId)
    const stock = await prisma.rawMaterial.findUniqueOrThrow({ where: { id: n.rawMaterialId } })
    expect(stock.currentStock.toNumber()).toBe(24)
  })

  it('crea confirmada de una vez y dos altas simultáneas con la misma llave devuelven el mismo folio y dos asientos', async () => {
    const n = await negocio()
    const datos = { ...datosConLlave(n), status: 'CONFIRMED' as const }
    const [a, b] = await Promise.all([1, 2].map(() => createPurchaseOrder(n.venueId, datos, n.staffId)))
    expect(a.status).toBe('CONFIRMED')
    expect(JSON.parse(JSON.stringify(b))).toEqual(JSON.parse(JSON.stringify(a)))
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
    const asientos = await prisma.activityLog.findMany({ where: { venueId: n.venueId, entityId: a.id } })
    expect(asientos.map(a => a.action).sort()).toEqual(['PURCHASE_ORDER_CREATED', 'PURCHASE_ORDER_UPDATED'])
    expect(asientos.find(a => a.action === 'PURCHASE_ORDER_UPDATED')?.data).toMatchObject({
      estadoAnterior: 'DRAFT',
      estadoNuevo: 'CONFIRMED',
      renglonesReemplazados: false,
    })
    await expect(createPurchaseOrder(n.venueId, { ...datos, notes: 'Otros datos' }, n.staffId)).rejects.toMatchObject({
      statusCode: 409,
      message: 'Esta captura ya se guardó con otros datos. Ábrela de nuevo.',
    })
  })

  it('r6-3: el acuse de una orden eliminada responde 409 aunque el folio vuelva a existir', async () => {
    const n = await negocio()
    const datos = datosConLlave(n)
    const primera = await createPurchaseOrder(n.venueId, datos, n.staffId)
    await deletePurchaseOrder(n.venueId, primera.id)
    const otra = await createPurchaseOrder(n.venueId, { ...datos, operationId: randomUUID() }, n.staffId)
    expect(otra.orderNumber).toBe(primera.orderNumber)
    expect(otra.id).not.toBe(primera.id)

    await expect(createPurchaseOrder(n.venueId, datos, n.staffId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PURCHASE_ORDER_OPERATION_DELETED',
      message: 'La orden que guardaste se eliminó después. Revisa la lista.',
    })
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
  })

  it.each(['editar', 'tarifas'] as const)(
    '%s: reconoce el reintento antes de comparar la versión y devuelve la primera respuesta',
    async modo => {
      const n = await negocio()
      const original = await crear(n, 100)
      const datos = { operationId: randomUUID(), version: original.updatedAt.toISOString() }
      const enviar =
        modo === 'editar'
          ? (valor: number) => updatePurchaseOrder(n.venueId, original.id, { ...datos, notes: String(valor) }, n.staffId)
          : (valor: number) => updatePurchaseOrderFees(n.venueId, original.id, { ...datos, taxRate: valor }, n.staffId)
      const a = await enviar(0.08)
      await updatePurchaseOrder(n.venueId, original.id, { notes: 'Cambio posterior' }, n.staffId)
      expect(JSON.parse(JSON.stringify(await enviar(0.08)))).toEqual(JSON.parse(JSON.stringify(a)))
      await expect(enviar(0.1)).rejects.toMatchObject({
        statusCode: 409,
        message: 'Esta captura ya se guardó con otros datos. Ábrela de nuevo.',
      })
      const accion = modo === 'editar' ? 'PURCHASE_ORDER_UPDATED' : 'PURCHASE_ORDER_FEES_UPDATED'
      const esperados = modo === 'editar' ? 2 : 1
      const contar = () => prisma.activityLog.count({ where: { venueId: n.venueId, entityId: original.id, action: accion } })
      // El «Cambio posterior» va sin llave y asienta sin esperar (`void logAction`): con la base cargada llega tarde. Hasta 5 s.
      for (let i = 0; i < 50 && (await contar()) < esperados; i++) await esperar(100)
      expect(await contar()).toBe(esperados)
    },
  )

  /**
   * El total que corresponde a lo guardado (D51, Codex r3: como el CFDI, Total = SubTotal + impuestos): el subtotal de los renglones
   * al centavo, más su IVA al centavo, más su comisión al centavo. Lo que se ve suma lo que se cobra.
   */
  async function totalQueCorresponde(id: string) {
    const orden = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: true } })
    // Cada renglón al centavo y el subtotal es su suma (D51 r4 #4).
    const subtotal = orden.items.reduce(
      (s, i) => s.add(new Decimal(i.unitPrice).mul(i.quantityOrdered).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)),
      new Decimal(0),
    )
    const parte = (tasa: Decimal) => subtotal.mul(tasa).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
    return subtotal
      .add(parte(new Decimal(orden.taxRate)))
      .add(parte(new Decimal(orden.commissionRate)))
      .toFixed(2)
  }

  /** Otra persona tiene la orden bloqueada: corre `mientras` con el candado puesto y suelta cuando se le pide. */
  function otraPersonaConLaOrden(venueId: string, id: string, mientras: (tx: Prisma.TransactionClient) => Promise<unknown>) {
    let soltar!: () => void
    const suelta = new Promise<void>(r => (soltar = r))
    let avisar!: () => void
    const tieneElCandado = new Promise<void>(r => (avisar = r))
    const termino = prisma.$transaction(
      async tx => {
        await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${id} AND "venueId" = ${venueId} FOR UPDATE`)
        avisar()
        await suelta
        await mientras(tx)
      },
      { timeout: 20_000, maxWait: 5_000 },
    )
    return { tieneElCandado, soltar, termino }
  }

  const esperar = (ms: number) => new Promise(r => setTimeout(r, ms))

  afterEach(async () => {
    if (venueIds.length > 0) {
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    if (orgIds.length > 0) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    venueIds.length = 0
    orgIds.length = 0
    staffIds.length = 0
  })

  afterAll(async () => {
    await prisma.$disconnect()
  })

  it('🔴 el total es la suma de lo que se ve, como el CFDI: $10.013 al 16 % = $10.01 + $1.60 = $11.61, y «Editar tarifas» con lo mismo no lo mueve (D51 r3)', async () => {
    const n = await negocio()
    const orden = await crear(n, 10.013)
    const creada = await leer(orden.id)
    expect([creada.subtotal, creada.taxAmount, creada.total].map(v => new Decimal(v).toFixed(2))).toEqual(['10.01', '1.60', '11.61'])

    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.16, commissionRate: 0 })

    expect(new Decimal((await leer(orden.id)).total).toFixed(2)).toBe('11.61')
  })

  it('🔴 el COMPRADOR cambia renglones mientras el DUEÑO cambia las tasas: el total cuadra con las tasas guardadas ($236, no $242)', async () => {
    const n = await negocio()
    const orden = await crear(n, 100, 0.16, 0.05)

    const dueno = otraPersonaConLaOrden(n.venueId, orden.id, tx =>
      tx.purchaseOrder.update({ where: { id: orden.id }, data: { taxRate: new Decimal('0.08'), commissionRate: new Decimal('0.10') } }),
    )
    await dueno.tieneElCandado
    const comprador = updatePurchaseOrder(n.venueId, orden.id, { items: renglones(n, 200) } as never, n.staffId)
    await esperar(400) // el comprador ya leyó lo que lee sin candado y espera el de la orden
    dueno.soltar()
    await dueno.termino
    await comprador

    const guardada = await leer(orden.id)
    expect(new Decimal(guardada.taxRate).toString()).toBe('0.08')
    expect(new Decimal(guardada.total).toFixed(2)).toBe('236.00')
    expect(new Decimal(guardada.total).toFixed(2)).toBe(await totalQueCorresponde(orden.id))
  })

  it('🔴 el DUEÑO guarda «Editar tarifas» mientras el COMPRADOR cambia renglones: el total cuadra con los renglones ($236, no $118)', async () => {
    const n = await negocio()
    const orden = await crear(n, 100, 0.16, 0.05)
    const [renglon] = await prisma.purchaseOrderItem.findMany({ where: { purchaseOrderId: orden.id }, take: 1 })

    // Como guarda la edición real: renglón y totales de la orden juntos, con las tasas de ese momento (16 % + 5 % = $242).
    const comprador = otraPersonaConLaOrden(n.venueId, orden.id, async tx => {
      await tx.purchaseOrderItem.update({ where: { id: renglon.id }, data: { unitPrice: new Decimal(200), total: new Decimal(200) } })
      await tx.purchaseOrder.update({
        where: { id: orden.id },
        data: { subtotal: new Decimal(200), taxAmount: new Decimal(32), commission: new Decimal(10), total: new Decimal(242) },
      })
    })
    await comprador.tieneElCandado
    const dueno = updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.08, commissionRate: 0.1 })
    await esperar(400)
    comprador.soltar()
    await comprador.termino
    await dueno

    const guardada = await leer(orden.id)
    expect(new Decimal(guardada.total).toFixed(2)).toBe('236.00')
    expect(new Decimal(guardada.subtotal).toFixed(2)).toBe('200.00')
    expect(new Decimal(guardada.total).toFixed(2)).toBe(await totalQueCorresponde(orden.id))
  })

  it('🔴 guardar con la versión con que se abrió, si la orden cambió, contesta 409 y no escribe nada', async () => {
    const n = await negocio()
    const orden = await crear(n, 100)
    const abiertaCon = (await leer(orden.id)).updatedAt.toISOString()
    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.08 })
    const antes = await leer(orden.id)

    await expect(
      updatePurchaseOrder(n.venueId, orden.id, { items: renglones(n, 300), version: abiertaCon } as never, n.staffId),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ORDER_CHANGED' })
    await expect(updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.16, version: abiertaCon } as never)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PURCHASE_ORDER_CHANGED',
    })

    const despues = await leer(orden.id)
    expect(new Decimal(despues.total).toFixed(2)).toBe(new Decimal(antes.total).toFixed(2))
    expect(despues.updatedAt.getTime()).toBe(antes.updatedAt.getTime())
  })

  it('con la versión vigente sí guarda, y sin versión (pantallas viejas) guarda como antes', async () => {
    const n = await negocio()
    const orden = await crear(n, 100)
    const vigente = (await leer(orden.id)).updatedAt.toISOString()

    await updatePurchaseOrder(n.venueId, orden.id, { items: renglones(n, 150), version: vigente } as never, n.staffId)
    expect(new Decimal((await leer(orden.id)).total).toFixed(2)).toBe('174.00')

    await updatePurchaseOrder(n.venueId, orden.id, { items: renglones(n, 200) } as never, n.staffId)
    expect(new Decimal((await leer(orden.id)).total).toFixed(2)).toBe('232.00')
  })

  it('«Editar tarifas» queda en la bitácora del dueño con quién la cambió y de qué a qué', async () => {
    const n = await negocio()
    const orden = await crear(n, 100)

    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.08 }, n.staffId)

    // La bitácora se escribe sin esperarla (nunca frena ni tumba la operación): se le da hasta 5 s.
    let registro = null
    for (let i = 0; i < 50 && !registro; i++) {
      registro = await prisma.activityLog.findFirst({
        where: { venueId: n.venueId, entityId: orden.id, action: 'PURCHASE_ORDER_FEES_UPDATED' },
      })
      if (!registro) await esperar(100)
    }
    expect(registro).toMatchObject({ staffId: n.staffId, entity: 'PurchaseOrder' })
    expect(registro?.data).toMatchObject({ taxRateAnterior: '0.16', taxRateNuevo: '0.08', totalAnterior: '116', totalNuevo: '108' })
  })

  // ── Ronda 1 de Codex ────────────────────────────────────────────────────────────────────────────────────────────────

  it('🔴 una cantidad con más de 3 decimales se calcula como se guarda: 0.9996 kg × $10.014 al 16 % da $10.01 + $1.60 = $11.61 (Codex r1 #1)', async () => {
    const n = await negocio()
    const orden = await createPurchaseOrder(n.venueId, {
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0.16,
      commissionRate: 0,
      shippingAddressType: 'VENUE',
      items: [{ rawMaterialId: n.rawMaterialId, quantityOrdered: 0.9996, unit: 'KILOGRAM', unitPrice: 10.014 }],
    })
    const guardada = await leer(orden.id)
    expect(new Decimal(guardada.total).toFixed(2)).toBe('11.61')
    expect(new Decimal(guardada.total).toFixed(2)).toBe(await totalQueCorresponde(orden.id))
  })

  it('🔴 «Editar tarifas» con las mismas tasas no escribe nada: ni total, ni versión, ni bitácora (Codex r1 #5)', async () => {
    const n = await negocio()
    const orden = await crear(n, 100, 0.16, 0.05)
    const antes = await leer(orden.id)

    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.16, commissionRate: 0.05 }, n.staffId)

    const despues = await leer(orden.id)
    expect(despues.updatedAt.getTime()).toBe(antes.updatedAt.getTime())
    expect(new Decimal(despues.total).toFixed(2)).toBe('121.00')
    await esperar(300) // la bitácora se escribe sin esperarla
    expect(await prisma.activityLog.count({ where: { venueId: n.venueId, action: 'PURCHASE_ORDER_FEES_UPDATED' } })).toBe(0)
  })

  it('🔴 una compra preparada desde la factura (IVA del XML con la tasa en 0 %) conserva su IVA en «Editar tarifas» (Codex r1 #5)', async () => {
    const n = await negocio()
    const orden = await crear(n, 100, 0, 0)
    // Como la deja la factura del proveedor: subtotal $100 y $16 de impuestos del XML, con la tasa en 0 %.
    await prisma.purchaseOrder.update({ where: { id: orden.id }, data: { taxAmount: new Decimal(16), total: new Decimal(116) } })

    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0, commissionRate: 0 })
    expect(new Decimal((await leer(orden.id)).total).toFixed(2)).toBe('116.00')

    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0, commissionRate: 0.05 })
    const guardada = await leer(orden.id)
    expect(new Decimal(guardada.taxAmount).toFixed(2)).toBe('16.00')
    expect(new Decimal(guardada.commission).toFixed(2)).toBe('5.00')
    expect(new Decimal(guardada.total).toFixed(2)).toBe('121.00')
  })

  it('🔴 «Eliminar» espera el candado de la orden y no borra una que otra persona acaba de enviar (Codex r1 #4)', async () => {
    const n = await negocio()
    const orden = await crear(n, 100)

    const otra = otraPersonaConLaOrden(n.venueId, orden.id, tx =>
      tx.purchaseOrder.update({ where: { id: orden.id }, data: { status: 'SENT' } }),
    )
    await otra.tieneElCandado
    const borrar = deletePurchaseOrder(n.venueId, orden.id)
    const resultado = borrar.then(
      () => 'borrada',
      (e: { statusCode?: number }) => e.statusCode,
    )
    await esperar(400)
    otra.soltar()
    await otra.termino

    expect(await resultado).toBe(400)
    expect(await prisma.purchaseOrder.count({ where: { id: orden.id } })).toBe(1)
    expect(await prisma.purchaseOrderItem.count({ where: { purchaseOrderId: orden.id } })).toBe(1)
  })

  it('🔴 un escritor de renglones sube la versión aunque el estado no cambie: la edición abierta antes recibe 409 (Codex r1 #3)', async () => {
    const n = await negocio()
    const orden = await crear(n, 100)
    const abiertaCon = (await leer(orden.id)).updatedAt.toISOString()
    await esperar(5)

    // Una nota en el renglón, sin cambiar su estado ni el de la orden.
    const renglon = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: orden.id } })
    await updatePurchaseOrderItemStatus(n.venueId, orden.id, renglon.id, { receiveStatus: 'PENDING', notes: 'Faltó la caja' }, n.staffId)

    await expect(
      updatePurchaseOrder(n.venueId, orden.id, { items: renglones(n, 300), version: abiertaCon } as never, n.staffId),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ORDER_CHANGED' })
  })

  it('🔴 «Recalcular estado» sin cambios no sube la versión: la edición abierta antes sí guarda (Codex r2 #1)', async () => {
    const n = await negocio()
    const orden = await crear(n, 100)
    const antes = await leer(orden.id)
    await esperar(5)

    await recalculatePurchaseOrderStatus(n.venueId, orden.id, n.staffId)
    expect((await leer(orden.id)).updatedAt.getTime()).toBe(antes.updatedAt.getTime())

    await updatePurchaseOrder(n.venueId, orden.id, { items: renglones(n, 300), version: antes.updatedAt.toISOString() } as never, n.staffId)
    expect(new Decimal((await leer(orden.id)).total).toFixed(2)).toBe('348.00')
  })

  it('🔴 el renglón y el subtotal salen de la misma cantidad: 1.00049 kg × $500 da $500.00 en los dos, al crear y al editar (Codex r2 #2)', async () => {
    const n = await negocio()
    const renglon = [{ rawMaterialId: n.rawMaterialId, quantityOrdered: 1.00049, unit: 'KILOGRAM' as const, unitPrice: 500 }]
    const orden = await createPurchaseOrder(n.venueId, {
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0,
      commissionRate: 0,
      shippingAddressType: 'VENUE',
      items: renglon,
    })
    const importes = async () => {
      const o = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: orden.id }, include: { items: true } })
      return { renglon: new Decimal(o.items[0].total).toFixed(2), subtotal: new Decimal(o.subtotal).toFixed(2) }
    }
    expect(await importes()).toEqual({ renglon: '500.00', subtotal: '500.00' })

    await updatePurchaseOrder(n.venueId, orden.id, { items: renglon } as never, n.staffId)
    expect(await importes()).toEqual({ renglon: '500.00', subtotal: '500.00' })
  })

  it('🔴 «Editar tarifas» sólo recalcula lo que cambiaste: una orden vieja con IVA $0.23 lo conserva al cambiar sólo la comisión, y el total suma lo que se ve ($1.47 + $0.23 + $0.07) (D51 r3)', async () => {
    const n = await negocio()
    const orden = await crear(n, 1.469, 0.16, 0)
    // Como la dejó el cálculo viejo: IVA $0.23 y total $1.70 con la tasa en 16 %.
    await prisma.purchaseOrder.update({ where: { id: orden.id }, data: { taxAmount: new Decimal('0.23'), total: new Decimal('1.70') } })

    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.16, commissionRate: 0.05 }, n.staffId)

    const guardada = await leer(orden.id)
    expect(new Decimal(guardada.taxAmount).toFixed(2)).toBe('0.23')
    expect(new Decimal(guardada.commission).toFixed(2)).toBe('0.07')
    expect(new Decimal(guardada.total).toFixed(2)).toBe('1.77')
  })

  it('🔴 un impuesto fijo de antes ($1,600.49 sobre $10,000) no se toca al cambiar sólo la comisión: $12,100.49; cambiar el IVA sí lo recalcula (Codex r3 #1)', async () => {
    const n = await negocio()
    const orden = await crear(n, 10000, 0.16, 0)
    // Como lo guardó el panel viejo con impuesto fijo: $1,600.49 con la tasa en 16 %.
    await prisma.purchaseOrder.update({
      where: { id: orden.id },
      data: { taxAmount: new Decimal('1600.49'), total: new Decimal('11600.49') },
    })

    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.16, commissionRate: 0.05 }, n.staffId)
    let guardada = await leer(orden.id)
    expect([guardada.taxAmount, guardada.commission, guardada.total].map(v => new Decimal(v).toFixed(2))).toEqual([
      '1600.49',
      '500.00',
      '12100.49',
    ])

    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.08, commissionRate: 0.05 }, n.staffId)
    guardada = await leer(orden.id)
    expect([guardada.taxAmount, guardada.commission, guardada.total].map(v => new Decimal(v).toFixed(2))).toEqual([
      '800.00',
      '500.00',
      '11300.00',
    ])
  })

  it('🔴 «Editar tarifas» parte del subtotal guardado: con $500.25 guardados y 5 % de comisión el total es $500.25 + $80.04 + $25.01 (Codex r3 #2)', async () => {
    const n = await negocio()
    const orden = await crear(n, 500, 0.16, 0)
    // Una orden vieja cuyo subtotal no salió de sus renglones (alta del POS con 1.00049 kg): $500.25 y su IVA $80.04.
    await prisma.purchaseOrder.update({
      where: { id: orden.id },
      data: { subtotal: new Decimal('500.25'), taxAmount: new Decimal('80.04'), total: new Decimal('580.29') },
    })

    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.16, commissionRate: 0.05 }, n.staffId)

    const guardada = await leer(orden.id)
    expect([guardada.subtotal, guardada.taxAmount, guardada.commission, guardada.total].map(v => new Decimal(v).toFixed(2))).toEqual([
      '500.25',
      '80.04',
      '25.01',
      '605.30',
    ])
  })

  it('🔴 cada renglón al centavo y el subtotal es su suma: dos renglones de 0.5 kg × $2.01 dan $1.01 + $1.01 = $2.02, al crear, al editar y en el POS (D51 r4 #4)', async () => {
    const n = await negocio()
    const otro = await prisma.rawMaterial.create({
      data: {
        venueId: n.venueId,
        name: `Otro insumo ${n.rawMaterialId}`,
        sku: `D51B-${n.rawMaterialId}`.slice(0, 60),
        category: 'OTHER',
        currentStock: new Decimal(0),
        unit: 'KILOGRAM',
        unitType: 'WEIGHT',
        minimumStock: new Decimal(0),
        reorderPoint: new Decimal(10),
        costPerUnit: new Decimal(5),
        avgCostPerUnit: new Decimal(5),
      },
    })
    const dos = [n.rawMaterialId, otro.id].map(rawMaterialId => ({
      rawMaterialId,
      quantityOrdered: 0.5,
      unit: 'KILOGRAM' as const,
      unitPrice: 2.01,
    }))
    const importes = async (id: string) => {
      const o = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: { orderBy: { id: 'asc' } } } })
      return {
        renglones: o.items.map(i => new Decimal(i.total).toFixed(2)),
        partes: [o.subtotal, o.taxAmount, o.total].map(v => new Decimal(v).toFixed(2)),
      }
    }
    const esperado = { renglones: ['1.01', '1.01'], partes: ['2.02', '0.00', '2.02'] }

    const orden = await createPurchaseOrder(n.venueId, {
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0,
      commissionRate: 0,
      shippingAddressType: 'VENUE',
      items: dos,
    })
    expect(await importes(orden.id)).toEqual(esperado)

    await updatePurchaseOrder(n.venueId, orden.id, { items: dos } as never, n.staffId)
    expect(await importes(orden.id)).toEqual(esperado)

    const delPos = await createPurchaseOrderDelPos({
      venueId: n.venueId,
      staffId: n.staffId,
      supplierName: 'Proveedor del POS',
      items: dos.map(r => ({ rawMaterialId: r.rawMaterialId, quantity: 0.5, unit: 'KILOGRAM', unitPrice: 201 })),
    } as never)
    expect((await importes((delPos as { id: string }).id)).renglones).toEqual(['1.01', '1.01'])
    expect((await importes((delPos as { id: string }).id)).partes[0]).toBe('2.02')
  })

  it('🔴 el alta del POS calcula con la cantidad como se guarda: 1.00049 kg × $500 da renglón y subtotal de $500.00 y total $580.00 (Codex r3 #2)', async () => {
    const n = await negocio()
    const creada = await createPurchaseOrderDelPos({
      venueId: n.venueId,
      staffId: n.staffId,
      supplierName: 'Proveedor del POS',
      items: [{ rawMaterialId: n.rawMaterialId, quantity: 1.00049, unit: 'KILOGRAM', unitPrice: 50000 }] as never,
    })
    const o = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: (creada as { id: string }).id }, include: { items: true } })
    expect(new Decimal(o.items[0].total).toFixed(2)).toBe('500.00')
    expect([o.subtotal, o.taxAmount, o.total].map(v => new Decimal(v).toFixed(2))).toEqual(['500.00', '80.00', '580.00'])
    expect(new Decimal(o.total).toFixed(2)).toBe(await totalQueCorresponde(o.id))
  })

  it('🔴 la tasa se calcula como se guarda: 0.160049 sobre $10,000 queda en 16 % y $11,600.00, al crear y en «Editar tarifas» (Codex r2 #4)', async () => {
    const n = await negocio()
    const orden = await crear(n, 10000, 0.160049, 0)
    let guardada = await leer(orden.id)
    expect(new Decimal(guardada.taxRate).toFixed(4)).toBe('0.1600')
    expect(new Decimal(guardada.total).toFixed(2)).toBe('11600.00')

    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.08, commissionRate: 0 }, n.staffId)
    await updatePurchaseOrderFees(n.venueId, orden.id, { taxRate: 0.160049, commissionRate: 0 }, n.staffId)
    guardada = await leer(orden.id)
    expect(new Decimal(guardada.taxRate).toFixed(4)).toBe('0.1600')
    expect(new Decimal(guardada.total).toFixed(2)).toBe('11600.00')
  })

  it('«Eliminar» devuelve la orden con su proveedor, como antes (Codex r2 #7)', async () => {
    const n = await negocio()
    const orden = await crear(n, 100)
    const borrada = (await deletePurchaseOrder(n.venueId, orden.id)) as { supplier?: { id: string } }
    expect(borrada.supplier?.id).toBe(n.supplierId)
  })
})
