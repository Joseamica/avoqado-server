import { randomUUID } from 'node:crypto'
import { SocketEventType } from '@/communication/sockets/types'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { operationHash } from '@/utils/operationHash'
import { logAction } from '@/services/dashboard/activity-log.service'
import { PrismaClient, type Prisma } from '@prisma/client'
import { createSupplierPricing } from '@/controllers/dashboard/inventory/supplier.controller'
import { receiveStock, updateStatus } from '@/services/mobile/purchase-order.mobile.service'
import prisma from '@/utils/prismaClient'
import socketManager from '@/communication/sockets'
import type { BroadcastingService } from '@/communication/sockets'
import { NightlyLowStockJob } from '@/jobs/nightly-low-stock.job'
import { purchaseOrderDispatchJob } from '@/jobs/purchase-order-dispatch.job'
import { deleteVenueDataTx } from '@/services/cleanup/liveDemoCleanup.service'
import { conNegocio } from '@/services/demo/candadoDemo'
import * as candadoDemo from '@/services/demo/candadoDemo'
import { rejectPurchaseOrder, submitForApproval } from '@/services/dashboard/purchaseOrderWorkflow.service'
import { getPendingPurchaseOrders, getPurchaseOrders } from '@/controllers/dashboard/inventory/purchaseOrder.controller'
import { checkPermission, staffHasPermissionInVenue } from '@/middlewares/checkPermission.middleware'
import { registerInventoryTools } from '@/mcp/tools/inventory'
import { registerProcurementTools } from '@/mcp/tools/procurement'
import { configureToolCatalog } from '@/mcp/catalog'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpScope } from '@/mcp/scope'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { listaExacta } from '../../__helpers__/listaExacta'
import { aTiempo, aparcarLaSiguienteTransaccion, esperarBloqueado, enEspera } from '../../__helpers__/candadosDePostgres'
import type { StaffRole } from '@prisma/client'
import type { Request, Response } from 'express'
import {
  correrReordenDeLaSucursal,
  createPurchaseOrdersFromSuggestions,
  gastoAutomaticoDeHoy,
  getReorderSuggestions,
  runAutoReorderForVenue,
  setAutoReorderConfig,
  type AutoReorderConfig,
  type AutoReorderDeps,
} from '@/services/dashboard/autoReorder.service'
import { Decimal } from '@prisma/client/runtime/library'
import {
  getPurchaseOrders as listPurchaseOrders,
  apartarFolio,
  cancelPurchaseOrder,
  cerrarLoQueFalta,
  crearConNumeroDeOrden,
  createPurchaseOrder,
  receiveAllItems,
  recalculatePurchaseOrderStatus,
  updatePurchaseOrder,
  updatePurchaseOrderFees,
  updatePurchaseOrderItemStatus,
} from '@/services/dashboard/purchaseOrder.service'
import {
  confirmAutoReorder,
  getAutoReorderReview,
  getPurchaseOrderWithReview,
  deliverAutoReorder,
  recordAutoReorderEmailEvent,
  resendAutoReorderEmail,
} from '@/services/dashboard/autoReorderDispatch.service'
import emailService, { type SealedEmailRequest } from '@/services/email.service'
const mockResendSend = jest.fn()
jest.mock('resend', () => ({
  Resend: class {
    emails = { send: (...args: unknown[]) => mockResendSend(...args) }
  },
}))
jest.mock('@/services/email.service', () => {
  const previous = process.env.RESEND_API_KEY
  process.env.RESEND_API_KEY = 'test-only'
  try {
    return jest.requireActual('@/services/email.service')
  } finally {
    if (previous === undefined) delete process.env.RESEND_API_KEY
    else process.env.RESEND_API_KEY = previous
  }
})
jest.mock('@/services/access/basePlan.service', () => ({
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn().mockResolvedValue(true),
  getVenueBaseTier: jest.fn().mockResolvedValue('PREMIUM'),
}))
jest.mock('@/utils/undeliverableEmail', () => ({
  ...jest.requireActual('@/utils/undeliverableEmail'),
  classifyUndeliverable: jest.fn().mockReturnValue(null),
  isDeliverableRecipient: (to: string) => to.endsWith('@example.invalid'),
}))

// D42 (hz:77bc0e80:D42): el reorden automático elegía al proveedor y aprobaba el «Tope de gasto diario» con el precio YA rebajado por
// volumen y sin IVA, pero escribía la orden con el precio de lista más IVA. Con lista $100, 50 % por volumen y tope entre los dos
// importes, salía al proveedor una orden que pasaba el tope. Ahora la orden lleva el precio que da el proveedor por esa cantidad y el
// tope compara el total con IVA, el mismo que dice la orden.
describe('D42 · el reorden usa el mismo precio para el tope y para la orden', () => {
  const venueIds: string[] = []
  const orgIds: string[] = []
  const staffIds: string[] = []

  // Un consumo de 72 en 90 días da 72 / 90 × 30 días × 1.25 = 30 de cantidad sugerida.
  const CANTIDAD = 30

  const unidadesDeCompra = [
    { unit: 'CAN', unitType: 'COUNT', label: 'lata' },
    { unit: 'LITER', unitType: 'VOLUME', label: 'L' },
    { unit: 'KILOGRAM', unitType: 'WEIGHT', label: 'kg' },
  ] as const

  async function negocioConDescuentoPorVolumen({
    precio = '100',
    descuento = '0.5',
    insumos = 1,
    consumo = 72,
    distintasUnidades = false,
    ivasCompra = [] as Array<'IVA_16' | 'IVA_0' | 'EXENTO'>,
  } = {}) {
    const sufijo = `${Date.now()}-${Math.random().toString(36).slice(2)}`
    const org = await prisma.organization.create({
      data: { name: `D42 ${sufijo}`, email: `d42-${sufijo}@example.invalid`, phone: '5550000000', type: 'RESTAURANT' },
    })
    orgIds.push(org.id)
    const venue = await prisma.venue.create({
      data: {
        organizationId: org.id,
        name: `D42 ${sufijo}`,
        slug: `d42-${sufijo}`,
        timezone: 'America/Mexico_City',
        currency: 'MXN',
        address: 'Dirección de QA',
        status: 'ACTIVE',
      },
    })
    venueIds.push(venue.id)
    const supplier = await prisma.supplier.create({
      data: { venueId: venue.id, name: `Proveedor D42 ${sufijo}`, email: 'compras@example.invalid' },
    })
    const rawMaterialIds: string[] = []
    for (let k = 0; k < insumos; k++) {
      const { unit, unitType } = distintasUnidades ? unidadesDeCompra[k] : unidadesDeCompra[2]
      const rawMaterial = await prisma.rawMaterial.create({
        data: {
          venueId: venue.id,
          name: `Insumo D42 ${sufijo} ${k}`,
          sku: `D42-${k}-${sufijo}`.slice(0, 60),
          category: 'OTHER',
          currentStock: new Decimal(0),
          unit,
          unitType,
          minimumStock: new Decimal(0),
          reorderPoint: new Decimal(10),
          costPerUnit: new Decimal(100),
          avgCostPerUnit: new Decimal(100),
          // D8: el IVA de compra de cada insumo (sin decirlo, el de siempre: IVA_16).
          ...(ivasCompra[k] && { ivaCompra: ivasCompra[k] }),
        },
      })
      await prisma.supplierPricing.create({
        data: {
          supplierId: supplier.id,
          rawMaterialId: rawMaterial.id,
          pricePerUnit: new Decimal(precio),
          unit,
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
          quantity: new Decimal(-consumo),
          unit,
          previousStock: new Decimal(consumo),
          newStock: new Decimal(0),
          createdAt: new Date(Date.now() - 5 * 86_400_000),
        },
      })
      rawMaterialIds.push(rawMaterial.id)
    }
    const rawMaterialId = rawMaterialIds[0]
    const { suggestions } = await getReorderSuggestions(venue.id)
    const cantidad = suggestions.find(s => s.rawMaterial.id === rawMaterialId)!.suggestion.suggestedQuantity
    return { venueId: venue.id, rawMaterialId, rawMaterialIds, supplierId: supplier.id, cantidad }
  }

  async function crearPersonal(venueId: string, role?: StaffRole) {
    const staff = await prisma.staff.create({
      data: { email: `d42-${Math.random().toString(36).slice(2)}@example.invalid`, firstName: 'Gerente', lastName: 'QA' },
    })
    staffIds.push(staff.id)
    if (role) await prisma.staffVenue.create({ data: { staffId: staff.id, venueId, role, active: true } })
    return staff
  }

  const crearGerente = async (venueId: string) => (await crearPersonal(venueId, 'MANAGER')).id

  const reordenPremium = {
    venueHasFeatureAccess: async () => true,
    getVenueBaseTier: async () => 'PREMIUM' as any,
    hasCapabilityGrant: async () => false,
  }

  /** Guarda el ajuste en la sucursal (la corrida lo relee bajo el candado) y corre el reorden. */
  async function correr(venueId: string, config: AutoReorderConfig, deps: Partial<AutoReorderDeps>, source?: 'manual') {
    await prisma.venue.update({ where: { id: venueId }, data: { autoReorderConfig: config as any } })
    return runAutoReorderForVenue(venueId, config, deps, source)
  }

  const sendThroughResend = emailService.sendEmailWithResult.bind(emailService)
  const correo = jest.spyOn(emailService, 'sendEmailWithResult')

  beforeEach(() => {
    jest.mocked(venueHasFeatureAccess).mockResolvedValue(true)
    mockResendSend.mockReset()
    correo.mockReset().mockResolvedValue({ ok: true, resendId: 'qa-only', transient: false })
  })

  async function ficha(venueId: string) {
    const po = await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId, autoGenerated: true, status: 'DRAFT' } })
    const data = await getAutoReorderReview(venueId, po.id)
    if (data?.state !== 'PENDING') throw new Error('Expected the pending order review')
    return { ...data, id: po.id }
  }

  // Intercepta la frontera de lectura, pero ejecuta las consultas y los escritores en Postgres.
  async function duranteLectura<T>(install: (db: Prisma.TransactionClient) => jest.SpyInstance, work: () => Promise<T>) {
    const rootQuery = install(prisma)
    const transaction = prisma.$transaction.bind(prisma)
    const spy = jest.spyOn(prisma, '$transaction').mockImplementation(((
      callback: (tx: Prisma.TransactionClient) => Promise<unknown>,
      options: unknown,
    ) =>
      (transaction as any)(async (tx: Prisma.TransactionClient) => {
        const query = install(tx)
        try {
          return await callback(tx)
        } finally {
          query.mockRestore()
        }
      }, options)) as never)
    try {
      return await work()
    } finally {
      spy.mockRestore()
      rootQuery.mockRestore()
    }
  }

  function interceptQuery(db: Prisma.TransactionClient, fragment: string, around: (read: () => Promise<unknown>) => Promise<unknown>) {
    const queryRaw = db.$queryRaw.bind(db)
    return jest.spyOn(db, '$queryRaw').mockImplementation((async (query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
      const read = () => queryRaw(query, ...values)
      const text = 'sql' in query ? query.sql : query.join('')
      return text.includes(fragment) ? around(read) : read()
    }) as never)
  }

  const configR20 = { enabled: true, dailyCapMxn: null, minUrgency: 'LOW' } as const

  it('r20-1: urgency and consumption belong to the same side of a sale', async () => {
    const n = await negocioConDescuentoPorVolumen({ consumo: 24 })
    const where = { id: n.rawMaterialId, venueId: n.venueId }
    await prisma.rawMaterial.update({ where, data: { currentStock: 8 } })
    const config = { ...configR20, minUrgency: 'HIGH' } as const
    let saleCommitted = false
    const result = await duranteLectura(
      db =>
        interceptQuery(db, 'FROM "RawMaterialMovement"', async read => {
          const rows = await read()
          if (!saleCommitted) {
            saleCommitted = true
            await prisma.$transaction(async tx => {
              await tx.rawMaterial.update({ where, data: { currentStock: 3 } })
              await tx.rawMaterialMovement.create({
                data: {
                  venueId: n.venueId,
                  rawMaterialId: n.rawMaterialId,
                  type: 'USAGE',
                  quantity: -5,
                  unit: 'KILOGRAM',
                  previousStock: 8,
                  newStock: 3,
                },
              })
            })
          }
          return rows
        }),
      () => correr(n.venueId, config, reordenPremium),
    )
    expect(saleCommitted).toBe(true)
    expect(result).toMatchObject({ ordersCreated: 0, skippedLowUrgency: 1 })
    expect(await correr(n.venueId, config, reordenPremium)).toMatchObject({ ordersCreated: 1 })
    expect((await ficha(n.venueId)).review.items[0].quantity).toBe('13')
  })

  it('r20-2: a price replacement after the tariff read still yields a draft at the price read', async () => {
    const n = await negocioConDescuentoPorVolumen({ precio: '10', descuento: '0' })
    let replaced = false
    const result = await duranteLectura(
      db =>
        interceptQuery(db, 'FROM "SupplierPricing"', async read => {
          const rows = await read()
          if (!replaced) {
            replaced = true
            const where = { supplierId: n.supplierId, rawMaterialId: n.rawMaterialId, active: true }
            const previous = await prisma.supplierPricing.findFirstOrThrow({ where })
            await prisma.$transaction(async tx => {
              await tx.supplierPricing.updateMany({ where, data: { active: false } })
              await tx.supplierPricing.create({
                data: {
                  ...where,
                  unit: previous.unit,
                  minimumQuantity: previous.minimumQuantity,
                  pricePerUnit: 11,
                  effectiveFrom: new Date(),
                },
              })
            })
          }
          return rows
        }),
      () => correr(n.venueId, configR20, reordenPremium),
    )
    expect(replaced).toBe(true)
    expect(result.ordersCreated).toBe(1)
    expect((await ficha(n.venueId)).review.items[0].unitPrice).toBe('10.00')
  })

  it('r20-3: two materials use the same supplier lead time even if it changes after the rate read', async () => {
    const n = await negocioConDescuentoPorVolumen({ precio: '10', descuento: '0', insumos: 2 })
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { leadTimeDays: 1 } })
    const slower = await prisma.supplier.create({ data: { venueId: n.venueId, name: 'Proveedor alterno', leadTimeDays: 2 } })
    await prisma.supplierPricing.createMany({
      data: n.rawMaterialIds.map(rawMaterialId => ({
        supplierId: slower.id,
        rawMaterialId,
        unit: 'KILOGRAM',
        minimumQuantity: 1,
        pricePerUnit: 10,
        effectiveFrom: new Date(Date.now() - 86400000),
      })),
    })
    let edited = false
    const result = await duranteLectura(
      db =>
        interceptQuery(db, 'FROM "SupplierPricing"', async read => {
          const before = await read()
          await prisma.supplier.update({ where: { id: n.supplierId }, data: { leadTimeDays: 3 } })
          edited = true
          return before
        }),
      () => correr(n.venueId, configR20, reordenPremium),
    )
    expect(edited).toBe(true)
    expect(result).toMatchObject({ ordersCreated: 1, itemsOrdered: 2 })
    expect(await prisma.purchaseOrder.findFirst({ where: { venueId: n.venueId } })).toMatchObject({ supplierId: n.supplierId })
  })

  it('r20-4: renaming and raising the reorder point after reading the summary cannot seal the old name', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const staffId = await crearGerente(n.venueId)
    await correr(n.venueId, configR20, reordenPremium)
    const where = { id: n.rawMaterialId, venueId: n.venueId }
    await prisma.rawMaterial.update({ where, data: { currentStock: 12 } })
    const { id, reviewKey } = await ficha(n.venueId)
    let edited = false
    const send = enEspera(
      duranteLectura(
        db => {
          const read = db.purchaseOrder.findFirst.bind(db.purchaseOrder)
          return jest.spyOn(db.purchaseOrder, 'findFirst').mockImplementation((async (args: Prisma.PurchaseOrderFindFirstArgs) => {
            const order = await read(args)
            if (!edited && args.where?.id === id && args.include?.dispatch) {
              await prisma.rawMaterial.update({ where, data: { name: 'Insumo renombrado', reorderPoint: 15 } })
              edited = true
            }
            return order
          }) as never)
        },
        () => confirmAutoReorder(n.venueId, id, staffId, reviewKey),
      ),
    )
    await expect(send).rejects.toThrow(/nombre|punto de reorden/i)
    expect(edited).toBe(true)
    expect(await prisma.purchaseOrderDispatch.count({ where: { purchaseOrderId: id } })).toBe(0)
    expect(await prisma.purchaseOrder.findUnique({ where: { id } })).toMatchObject({ status: 'DRAFT' })
    expect(correo).not.toHaveBeenCalled()
  })

  it('confirmation cannot use an old tariff with stock that fell after it changed', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const staffId = await crearGerente(n.venueId)
    const { id, reviewKey } = await ficha(n.venueId)
    const where = { id: n.rawMaterialId, venueId: n.venueId }
    await prisma.rawMaterial.update({ where, data: { currentStock: 12 } })
    let readPrice = false
    const send = enEspera(
      duranteLectura(
        db => {
          const read = db.$queryRaw.bind(db)
          return jest.spyOn(db, '$queryRaw').mockImplementation((async (query: TemplateStringsArray | Prisma.Sql, ...values: unknown[]) => {
            const rows = await read(query, ...values)
            const sql = Array.isArray(query) ? query.join(' ') : (query as Prisma.Sql).sql
            if (!readPrice && sql.includes('JOIN LATERAL') && sql.includes('"SupplierPricing"')) {
              readPrice = true
              await prisma.supplierPricing.updateMany({ where: { supplierId: n.supplierId }, data: { pricePerUnit: 102 } })
              await prisma.rawMaterial.update({ where, data: { currentStock: 0 } })
            }
            return rows
          }) as never)
        },
        () => confirmAutoReorder(n.venueId, id, staffId, reviewKey),
      ),
    )
    await expect(send).rejects.toThrow('Cambió la existencia')
    expect(readPrice).toBe(false)
    expect(await prisma.purchaseOrderDispatch.count({ where: { purchaseOrderId: id } })).toBe(0)
  })

  async function prepararDosBorradores() {
    const { venueId, rawMaterialIds } = await negocioConDescuentoPorVolumen({ precio: '50', descuento: '0', insumos: 2, consumo: 4 })
    const config = { enabled: true, dailyCapMxn: 232, minUrgency: 'LOW' } as const
    await prisma.rawMaterial.update({ where: { id: rawMaterialIds[1] }, data: { currentStock: 20 } })
    expect(await correr(venueId, config, reordenPremium)).toMatchObject({ ordersCreated: 1 })
    const first = await ficha(venueId)
    await prisma.rawMaterial.update({ where: { id: rawMaterialIds[1] }, data: { currentStock: 0 } })
    expect(await correr(venueId, config, reordenPremium)).toMatchObject({ ordersCreated: 1 })
    const second = await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId, id: { not: first.id }, status: 'DRAFT' } })
    const review = await getAutoReorderReview(venueId, second.id)
    if (review?.state !== 'PENDING') throw new Error('Expected the second order review')
    expect([first.review.total, review.review.total]).toEqual(['116.00', '116.00'])
    return { venueId, rawMaterialIds, first, second: { ...review, id: second.id } }
  }

  async function esperarEnviado(venueId: string, id: string) {
    for (let i = 0; i < 40; i++) {
      const data = await getAutoReorderReview(venueId, id)
      if (data?.state === 'SENT') return
      await new Promise(r => setTimeout(r, 25))
    }
    throw new Error('Expected the email to be recorded as sent')
  }

  afterEach(async () => {
    if (venueIds.length > 0) {
      await prisma.purchaseOrderDispatch.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrderItem.deleteMany({ where: { purchaseOrder: { venueId: { in: venueIds } } } })
      await prisma.purchaseOrder.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterialMovement.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.supplierPricing.deleteMany({ where: { supplier: { venueId: { in: venueIds } } } })
      await prisma.supplier.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.rawMaterial.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.activityLog.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.staffVenue.deleteMany({ where: { venueId: { in: venueIds } } })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (orgIds.length > 0) await prisma.organization.deleteMany({ where: { id: { in: orgIds } } })
    if (staffIds.length) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    staffIds.length = 0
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

    const res = await correr(n.venueId, { enabled: true, dailyCapMxn: tope, minUrgency: 'LOW' }, reordenPremium)

    expect(res.skippedCap).toBe(1)
    expect(res.ordersCreated).toBe(0)
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(0)
  })

  it('con un tope que alcanza el total con IVA, la orden sale y no lo pasa', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const tope = new Decimal(n.cantidad).mul(50).mul('1.16').toNumber()

    const res = await correr(n.venueId, { enabled: true, dailyCapMxn: tope, minUrgency: 'LOW' }, reordenPremium)

    expect(res.ordersCreated).toBe(1)
    const orden = await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId: n.venueId } })
    expect(orden.total.toNumber()).toBeLessThanOrEqual(tope)
  })

  // D8 (hz:b269897f:D8): el tope, el pedido mínimo y la orden cuentan el IVA de compra de CADA insumo, no un 16 % fijo.
  describe('D8 · IVA de compra por insumo en el reorden', () => {
    /** Dos insumos de $100 sin IVA de por medio (2 × $50): tortilla IVA_0 y detergente IVA_16. Con IVA: $100 + $116 = $216. */
    const tortillaYDetergente = () =>
      negocioConDescuentoPorVolumen({ precio: '50', descuento: '0', insumos: 2, consumo: 4, ivasCompra: ['IVA_0', 'IVA_16'] })

    const items = (ordenId: string) => prisma.purchaseOrderItem.findMany({ where: { purchaseOrderId: ordenId }, orderBy: { total: 'asc' } })

    it('🔴 con tope $216 entran los dos; la orden guarda cada renglón con su IVA, $200 + $16 = $216, y la tasa efectiva', async () => {
      const n = await tortillaYDetergente()
      const res = await correr(n.venueId, { enabled: true, dailyCapMxn: 216, minUrgency: 'LOW' }, reordenPremium)
      expect(res).toMatchObject({ ordersCreated: 1, itemsOrdered: 2, skippedCap: 0 })

      const orden = await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId: n.venueId } })
      expect([orden.subtotal, orden.taxAmount, orden.total].map(v => v.toFixed(2))).toEqual(['200.00', '16.00', '216.00'])
      expect(orden.taxRate.toString()).toBe('0.08')
      const renglones = await items(orden.id)
      const porInsumo = new Map(renglones.map(r => [r.rawMaterialId, r.ivaCompra]))
      expect(porInsumo.get(n.rawMaterialIds[0])).toBe('IVA_0')
      expect(porInsumo.get(n.rawMaterialIds[1])).toBe('IVA_16')
    })

    it('🔴 con tope $215.99 sólo entra uno: lo que cabe, según la regla de D42', async () => {
      const n = await tortillaYDetergente()
      const res = await correr(n.venueId, { enabled: true, dailyCapMxn: 215.99, minUrgency: 'LOW' }, reordenPremium)
      expect(res).toMatchObject({ ordersCreated: 1, itemsOrdered: 1, skippedCap: 1 })
      const orden = await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId: n.venueId } })
      expect(orden.total.toNumber()).toBeLessThanOrEqual(215.99)
      const [renglon] = await items(orden.id)
      // Una orden de un renglón: su total es $100 si es la tortilla (IVA_0) o $116 si es el detergente (IVA_16).
      expect(orden.total.toFixed(2)).toBe(renglon.ivaCompra === 'IVA_0' ? '100.00' : '116.00')
    })

    it('🔴 el medio centavo: dos renglones de $1.005 IVA_16 dan $2.34 en el tope, en la orden y en el importe sellado al enviar', async () => {
      const n = await negocioConDescuentoPorVolumen({ precio: '1.005', descuento: '0', insumos: 2, consumo: 1 })
      expect(n.cantidad).toBe(1)
      const res = await correr(n.venueId, { enabled: true, dailyCapMxn: 2.34, minUrgency: 'LOW' }, reordenPremium)
      expect(res).toMatchObject({ ordersCreated: 1, itemsOrdered: 2, skippedCap: 0 })
      const orden = await prisma.purchaseOrder.findFirstOrThrow({ where: { venueId: n.venueId } })
      expect([orden.subtotal, orden.taxAmount, orden.total].map(v => v.toFixed(2))).toEqual(['2.02', '0.32', '2.34'])

      const { id, reviewKey } = await ficha(n.venueId)
      await confirmAutoReorder(n.venueId, id, await crearGerente(n.venueId), reviewKey)
      await esperarEnviado(n.venueId, id)
      const sellado = await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where: { purchaseOrderId: id } })
      expect(sellado.amount.toFixed(2)).toBe('2.34')
    })

    it('con tope $2.33 los dos renglones de $1.005 ya no caben juntos', async () => {
      const n = await negocioConDescuentoPorVolumen({ precio: '1.005', descuento: '0', insumos: 2, consumo: 1 })
      const res = await correr(n.venueId, { enabled: true, dailyCapMxn: 2.33, minUrgency: 'LOW' }, reordenPremium)
      expect(res).toMatchObject({ ordersCreated: 1, itemsOrdered: 1, skippedCap: 1 })
    })

    it('🔴 del borrador al importe sellado: $216 se sella tal cual y el tope se revisa otra vez al sellar con el IVA de cada renglón', async () => {
      const n = await tortillaYDetergente()
      await correr(n.venueId, { enabled: true, dailyCapMxn: 216, minUrgency: 'LOW' }, reordenPremium)
      const { id, review } = await ficha(n.venueId)
      expect([review.subtotal, review.tax, review.total]).toEqual(['200.00', '16.00', '216.00'])
      const gerente = await crearGerente(n.venueId)

      // Con $215.99 el sellado se niega: la orden guardada vale $216.
      await setAutoReorderConfig(n.venueId, { enabled: true, dailyCapMxn: 215.99, minUrgency: 'LOW' })
      await expect(confirmAutoReorder(n.venueId, id, gerente, (await ficha(n.venueId)).reviewKey)).rejects.toThrow('tope de gasto')
      expect(await prisma.purchaseOrderDispatch.count({ where: { purchaseOrderId: id } })).toBe(0)

      // Con $216 se sella, con ese importe, y el gasto del día ya lo cuenta completo.
      await setAutoReorderConfig(n.venueId, { enabled: true, dailyCapMxn: 216, minUrgency: 'LOW' })
      await confirmAutoReorder(n.venueId, id, gerente, (await ficha(n.venueId)).reviewKey)
      await esperarEnviado(n.venueId, id)
      const sellado = await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where: { purchaseOrderId: id } })
      expect(sellado.amount.toFixed(2)).toBe('216.00')
      expect((await gastoAutomaticoDeHoy(prisma, n.venueId, new Date(Date.now() - 60_000))).toFixed(2)).toBe('216.00')
    })
  })

  /** Una orden automática de hoy (o de ayer) que ya existía, cancelada con parte recibida. */
  async function ordenAutomaticaPrevia(
    n: { venueId: string; rawMaterialId: string; supplierId: string },
    opciones: { recibido: number; ayer?: boolean },
  ) {
    const fecha = new Date(Date.now() - (opciones.ayer ? 2 * 86_400_000 : 0))
    // `createdAt` en el OTRO día (Codex r2 #6): el gasto se cuenta por `orderDate`; si volviera a contarse por `createdAt`, falla.
    const otroDia = new Date(Date.now() - (opciones.ayer ? 0 : 2 * 86_400_000))
    return prisma.purchaseOrder.create({
      data: {
        venueId: n.venueId,
        supplierId: n.supplierId,
        orderNumber: `PO-D42-${Math.random().toString(36).slice(2, 10)}`,
        status: 'CANCELLED',
        orderDate: fecha,
        createdAt: otroDia,
        approvedAt: fecha,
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
    const [a, b] = await Promise.all([correr(n.venueId, config, reordenPremium), correr(n.venueId, config, reordenPremium)])
    expect(a.ordersCreated + b.ordersCreated).toBe(1)
    expect(a.skippedOpenPo + b.skippedOpenPo).toBe(1)
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
  })

  it('r21-2: prepares and saves a folio with a one-connection pool, even with concurrent runs', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const config = configR20
    const url = new URL(process.env.TEST_DATABASE_URL!)
    url.searchParams.set('connection_limit', '1')
    const limited = new PrismaClient({ datasources: { db: { url: url.href } } })
    const transactions = jest.spyOn(prisma, '$transaction').mockImplementation(limited.$transaction.bind(limited))
    try {
      const results = await Promise.allSettled([correr(n.venueId, config, reordenPremium), correr(n.venueId, config, reordenPremium)])
      for (const result of results) if (result.status === 'rejected') throw result.reason
      expect(results.map(result => result.status === 'fulfilled' && result.value.ordersCreated).sort()).toEqual([0, 1])
      expect(await limited.purchaseOrder.findMany({ where: { venueId: n.venueId }, select: { orderNumber: true }, take: 2 })).toEqual([
        { orderNumber: expect.stringMatching(/^PO\d{8}-001$/) },
      ])
    } finally {
      transactions.mockRestore()
      await limited.$disconnect()
    }
  })

  it('r22-1: the nightly job prepares from a new snapshot after the purchase folio is held for two seconds', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await prisma.venue.update({ where: { id: n.venueId }, data: { autoReorderConfig: configR20 } })
    let folioLocked!: () => void
    const ready = new Promise<void>(resolve => (folioLocked = resolve))
    const holding = prisma.$transaction(async tx => {
      await apartarFolio(tx, n.venueId)
      await tx.supplierPricing.updateMany({
        where: { rawMaterialId: n.rawMaterialId, supplierId: n.supplierId },
        data: { pricePerUnit: 50 },
      })
      folioLocked()
      await tx.$executeRaw`SELECT pg_sleep(2)`
    })
    try {
      await aTiempo(Promise.race([ready, holding]), 3_000, 'purchase folio held')
      expect(await new NightlyLowStockJob().runNow(n.venueId)).toMatchObject({ errors: 0 })
      expect((await ficha(n.venueId)).review.items[0].unitPrice).toBe('25.00')
    } finally {
      await holding
    }
  })

  it('r23-1: another purchase saves while a material is locked, and nightly retries from a new snapshot', async () => {
    const n = await negocioConDescuentoPorVolumen({ insumos: 2 })
    await prisma.venue.update({ where: { id: n.venueId }, data: { autoReorderConfig: configR20 } })
    const line = { rawMaterialId: n.rawMaterialIds[1], quantityOrdered: 1, unitPrice: 50, unit: 'KILOGRAM' as const }
    const manual = await createPurchaseOrder(n.venueId, {
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0.16,
      commissionRate: 0,
      shippingAddressType: 'VENUE',
      items: [line],
    })

    const parked = aparcarLaSiguienteTransaccion(prisma)
    const holding = prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${n.rawMaterialId} AND "venueId" = ${n.venueId} FOR UPDATE`
    })
    let nightly: ReturnType<NightlyLowStockJob['runNow']> | undefined
    let save: ReturnType<typeof updatePurchaseOrder> | undefined
    try {
      const blocker = await aTiempo(parked.pid, 3_000, 'material row locked')
      nightly = new NightlyLowStockJob().runNow(n.venueId)
      const reorder = await esperarBloqueado(prisma, { bloqueadoPor: [blocker], consulta: /INSERT INTO .*"PurchaseOrderItem"/, ms: 3_000 })
      expect(reorder).not.toBeNull()
      const blockedAt = performance.now()
      // The price changes while that first attempt waits with its old snapshot: only a retry with a new snapshot orders at 25.
      // (Committed apart from the lock: inside it, a retry that started just before the commit still read the old price.)
      await prisma.supplierPricing.updateMany({
        where: { rawMaterialId: n.rawMaterialId, supplierId: n.supplierId },
        data: { pricePerUnit: 50 },
      })

      const start = performance.now()
      save = updatePurchaseOrder(n.venueId, manual.id, { items: [{ ...line, quantityOrdered: 2 }] })
      const saved = await aTiempo(save, 2_500, 'manual purchase saves before the material is released')
      expect(saved.total.toFixed(2)).toBe('116.00')
      console.info('Manual purchase wait with a locked reorder material (ms)', Math.round(performance.now() - start))
      expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId, autoGenerated: true } })).toBe(0)
      // The first attempt gives up after its 2 s lock wait. Released sooner, it would finish with the old price.
      await new Promise(r => setTimeout(r, Math.max(0, 2_300 - (performance.now() - blockedAt))))
    } finally {
      parked.soltar()
      parked.restaurar()
      await holding
      await Promise.all([nightly, save])
    }
    expect(await nightly).toMatchObject({ errors: 0 })
    const draft = await ficha(n.venueId)
    expect(draft.review.items).toHaveLength(1)
    expect(draft.review.items[0].unitPrice).toBe('25.00')
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId, autoGenerated: true } })).toBe(1)
  })

  it('r23-1: run now returns the busy conflict while the material is still locked', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await prisma.venue.update({ where: { id: n.venueId }, data: { autoReorderConfig: configR20 } })
    const parked = aparcarLaSiguienteTransaccion(prisma)
    const holding = prisma.$transaction(
      tx => tx.$queryRaw`SELECT id FROM "RawMaterial" WHERE id = ${n.rawMaterialId} AND "venueId" = ${n.venueId} FOR UPDATE`,
    )
    let run: Promise<unknown> | undefined
    try {
      await aTiempo(parked.pid, 3_000, 'material row locked')
      run = runAutoReorderForVenue(n.venueId, undefined, undefined, 'manual').catch((error: unknown) => error)
      expect(await aTiempo(run, 6_000, 'run now returns while the material is held')).toMatchObject({
        statusCode: 409,
        code: 'AUTO_REORDER_BUSY',
        message: 'Hay una corrida o un guardado en curso. Intenta de nuevo.',
      })
      expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId, autoGenerated: true } })).toBe(0)
    } finally {
      parked.soltar()
      parked.restaurar()
      await holding
      await run
    }
  })

  it('r22-3: one and 200 shortages use the same number of reads and prepare within ten seconds', async () => {
    const venues = await Promise.all([negocioConDescuentoPorVolumen(), negocioConDescuentoPorVolumen({ insumos: 200 })])
    const url = new URL(process.env.TEST_DATABASE_URL!)
    url.searchParams.set('connection_limit', '1')
    const limited = new PrismaClient({ datasources: { db: { url: url.href } }, log: [{ emit: 'event', level: 'query' }] })
    let reads = 0
    limited.$on('query', event => {
      if (/^\s*SELECT\b/i.test(event.query)) reads++
    })
    const transactions = jest.spyOn(prisma, '$transaction').mockImplementation(limited.$transaction.bind(limited))
    try {
      const samples = []
      for (const venue of venues) {
        reads = 0
        const start = performance.now()
        const result = await correr(venue.venueId, configR20, reordenPremium)
        samples.push({ reads, ms: Math.round(performance.now() - start) })
        expect(result).toMatchObject({ ordersCreated: 1, itemsOrdered: venue.rawMaterialIds.length })
      }
      console.info('Reorder reads and elapsed time for 1 and 200 shortages', samples)
      expect(samples[0].reads).toBeGreaterThan(0)
      expect(samples[1].reads).toBe(samples[0].reads)
      expect(samples[1].ms).toBeLessThan(10_000)
      expect(await prisma.purchaseOrderItem.count({ where: { purchaseOrder: { venueId: venues[1].venueId, autoGenerated: true } } })).toBe(
        200,
      )
    } finally {
      transactions.mockRestore()
      await limited.$disconnect()
    }
  })

  // hz:5e629f81:D1: con mercancía ya dentro la orden ya no se cancela; se cierra lo que falta, y el tope sigue contando lo confirmado.
  it('r27-1: after editing, receiving and closing what is missing, the cap still counts the exact confirmed amount', async () => {
    const n = await negocioConDescuentoPorVolumen({ precio: '25', descuento: '0', insumos: 2, consumo: 4 })
    await correr(n.venueId, { ...configR20, dailyCapMxn: 116 }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await confirmAutoReorder(n.venueId, id, staffId, reviewKey)
    await esperarEnviado(n.venueId, id)
    await updatePurchaseOrderFees(n.venueId, id, { taxRate: 0.25 })
    const since = new Date(Date.now() - 60_000)
    const spent = async () => (await gastoAutomaticoDeHoy(prisma, n.venueId, since)).toFixed(2)
    const sent = await spent()
    const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: id } })
    await updatePurchaseOrderItemStatus(n.venueId, id, item.id, { receiveStatus: 'RECEIVED', quantityReceived: 2 }, staffId)
    const partial = await spent()
    await expect(cancelPurchaseOrder(n.venueId, id, 'Cancel the rest', staffId)).rejects.toMatchObject({
      code: 'PURCHASE_ORDER_HAS_RECEIPTS',
    })
    const orden = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id }, include: { items: true } })
    const pendientes = orden.items.filter(i => i.quantityReceived.lessThan(i.quantityOrdered)).map(i => i.id)
    await cerrarLoQueFalta(
      n.venueId,
      id,
      { itemIds: pendientes, version: orden.updatedAt.toISOString(), operationId: randomUUID() },
      staffId,
    )
    expect([sent, partial, await spent()]).toEqual(['116.00', '116.00', '116.00'])
  })

  it.each(['dashboard', 'mobile'] as const)('r29-1: a %s cancellation tells the branch after the draft changes', async source => {
    const { venueId } = await negocioConDescuentoPorVolumen()
    await correr(venueId, configR20, reordenPremium)
    const { id } = await ficha(venueId)
    const staffId = await crearGerente(venueId)
    const reader = new PrismaClient()
    const broadcastToVenue = jest.fn(() => reader.purchaseOrder.findUniqueOrThrow({ where: { id, venueId }, select: { status: true } }))
    const broadcasting = jest
      .spyOn(socketManager, 'getBroadcastingService')
      .mockReturnValue({ broadcastToVenue } as unknown as BroadcastingService)
    try {
      if (source === 'dashboard') await cancelPurchaseOrder(venueId, id, 'Cancelado en el panel', staffId, true)
      else await updateStatus(id, venueId, 'CANCELLED', staffId)
      expect(broadcastToVenue).toHaveBeenCalledTimes(1)
      expect(broadcastToVenue).toHaveBeenCalledWith(venueId, 'auto_reorder_order_updated', { purchaseOrderId: id })
      await expect(broadcastToVenue.mock.results[0].value).resolves.toEqual({ status: 'CANCELLED' })
    } finally {
      broadcasting.mockRestore()
      await reader.$disconnect()
    }
  })

  it.each(['whole order', 'one line', 'mobile'] as const)(
    'r29-1: a %s reception tells the branch after closing the order',
    async source => {
      const { venueId } = await negocioConDescuentoPorVolumen()
      await correr(venueId, configR20, reordenPremium)
      const { id, reviewKey } = await ficha(venueId)
      const staffId = await crearGerente(venueId)
      await confirmAutoReorder(venueId, id, staffId, reviewKey)
      await esperarEnviado(venueId, id)
      if (source === 'whole order') await updatePurchaseOrder(venueId, id, { status: 'CONFIRMED' }, staffId)
      const broadcastToVenue = jest.fn()
      const broadcasting = jest
        .spyOn(socketManager, 'getBroadcastingService')
        .mockReturnValue({ broadcastToVenue } as unknown as BroadcastingService)
      try {
        if (source === 'whole order') await receiveAllItems(venueId, id, {}, staffId)
        else {
          const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: id } })
          const quantity = Number(item.quantityOrdered)
          if (source === 'one line') {
            await updatePurchaseOrderItemStatus(venueId, id, item.id, { receiveStatus: 'RECEIVED', quantityReceived: quantity }, staffId)
          } else await receiveStock(id, venueId, [{ itemId: item.id, receivedQuantity: quantity }], staffId)
        }
        expect(await getPurchaseOrderWithReview(venueId, id)).toMatchObject({ status: 'RECEIVED' })
        expect(broadcastToVenue).toHaveBeenCalledTimes(1)
        expect(broadcastToVenue).toHaveBeenCalledWith(venueId, 'auto_reorder_order_updated', { purchaseOrderId: id })
      } finally {
        broadcasting.mockRestore()
      }
    },
  )

  // D42 r15 (parada): un cruce con una persona sólo es hueco si su resultado NO se puede obtener haciendo las dos cosas una
  // tras otra. Enviar y luego subir el IVA de la otra orden es válido (la persona no tiene tope), así que el envío lee lo
  // guardado y NO espera a quien tiene abierta otra orden automática: esperar la fila tumbaba el envío tras una recepción
  // (Codex r15 #2, regresión del FOR SHARE de r14-1).
  it('r15-2: «Enviar al proveedor» no espera a quien tiene abierta otra orden automática y queda igual que «enviar y luego editar»', async () => {
    const { venueId, first, second } = await prepararDosBorradores()
    const staffId = await crearGerente(venueId)
    await confirmAutoReorder(venueId, first.id, staffId, first.reviewKey)
    await esperarEnviado(venueId, first.id)
    correo.mockClear()

    // Una transacción abierta sobre la orden ya enviada, con su fila tomada (como «Editar tarifas» o una recepción).
    const writer = aparcarLaSiguienteTransaccion(prisma)
    const edit = prisma.$transaction(async tx => {
      await tx.purchaseOrder.update({ where: { id: first.id, venueId }, data: { taxRate: 0.2, taxAmount: 20, total: 120 } })
    })
    let confirmation: Promise<unknown> = Promise.resolve(null)
    try {
      await aTiempo(writer.pid, 5_000, 'edición abierta')
      confirmation = confirmAutoReorder(venueId, second.id, staffId, second.reviewKey).then(
        () => null,
        error => error,
      )
      expect(await aTiempo(confirmation, 5_000, 'el envío no espera a la otra orden')).toBeNull()
      await esperarEnviado(venueId, second.id)
      writer.soltar()
      await edit
      const otra = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: first.id }, select: { total: true } })
      expect(otra.total.toFixed(2)).toBe('120.00')
    } finally {
      writer.soltar()
      writer.restaurar()
      await edit
      await confirmation
    }
  })

  it('r15-2: «Editar tarifas» de otra automática no espera a un envío en curso y guarda $120', async () => {
    const { venueId, first, second } = await prepararDosBorradores()
    const staffId = await crearGerente(venueId)
    await confirmAutoReorder(venueId, first.id, staffId, first.reviewKey)
    await esperarEnviado(venueId, first.id)

    const parked = aparcarLaSiguienteTransaccion(prisma)
    const confirmation = confirmAutoReorder(venueId, second.id, staffId, second.reviewKey)
    try {
      await aTiempo(parked.pid, 5_000, 'envío antes del commit')
      const updated = await aTiempo(updatePurchaseOrderFees(venueId, first.id, { taxRate: 0.2 }), 5_000, 'editar sin esperar')
      expect(updated.total.toFixed(2)).toBe('120.00')
    } finally {
      parked.soltar()
      parked.restaurar()
      await confirmation
      await esperarEnviado(venueId, second.id)
    }
  })

  it('una orden automática de OTRO día no cuenta para el tope de hoy', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await ordenAutomaticaPrevia(n, { recibido: 100, ayer: true })
    const res = await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    expect(res.ordersCreated).toBe(1)
  })

  it('sends the exact reviewed prices and VAT once with two concurrent confirmations', async () => {
    const n = await negocioConDescuentoPorVolumen({ precio: '10.5', descuento: '0.0461' })
    const res = await correr(n.venueId, { enabled: true, dailyCapMxn: 348.56, minUrgency: 'LOW' }, reordenPremium)
    expect(res).toMatchObject({ ordersCreated: 1, emailsSent: 0 })
    expect(correo).not.toHaveBeenCalled()
    const { id, reviewKey, review } = await ficha(n.venueId)
    expect(review.items[0].unitPrice).toBe('10.01595')
    expect(review.total).toBe('348.56')
    expect(new Decimal(review.subtotal).add(review.tax).toFixed(2)).toBe(review.total)
    const [first, second] = await Promise.all([crearGerente(n.venueId), crearGerente(n.venueId)])
    await Promise.all([confirmAutoReorder(n.venueId, id, first, reviewKey), confirmAutoReorder(n.venueId, id, second, reviewKey)])
    await esperarEnviado(n.venueId, id)
    expect(await getPurchaseOrderWithReview(n.venueId, id)).toMatchObject({ status: 'SENT', autoReorderReview: { state: 'SENT' } })
    await expect(cancelPurchaseOrder(n.venueId, id, 'Cancelación desde ficha anterior', second, true)).rejects.toMatchObject({
      statusCode: 409,
    })
    expect(correo).toHaveBeenCalledTimes(1)
    expect(correo).toHaveBeenCalledWith(
      expect.objectContaining({
        sealedRequest: expect.objectContaining({ to: review.to, text: expect.stringContaining('Total: $348.56 MXN') }),
        idempotencyKey: expect.stringContaining(`auto-reorder/${id}/`),
      }),
    )
  })

  it('rejects a stale preview, a staff member without permission, and a lower limit', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await expect(confirmAutoReorder(n.venueId, id, 'viewer', reviewKey)).rejects.toMatchObject({ statusCode: 403 })
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { email: 'nuevo@example.invalid' } })
    await expect(confirmAutoReorder(n.venueId, id, staffId, reviewKey)).rejects.toThrow('La orden cambió')
    const refreshed = await ficha(n.venueId)
    await setAutoReorderConfig(n.venueId, { enabled: true, dailyCapMxn: 1739.99, minUrgency: 'LOW' })
    await expect(confirmAutoReorder(n.venueId, id, staffId, refreshed.reviewKey)).rejects.toThrow('tope de gasto')
    expect(correo).not.toHaveBeenCalled()
  })

  it('excludes future or expired supplier prices from automatic drafts', async () => {
    const n = await negocioConDescuentoPorVolumen({ insumos: 2 })
    await prisma.supplierPricing.updateMany({
      where: { supplierId: n.supplierId, rawMaterialId: n.rawMaterialIds[0] },
      data: { effectiveTo: new Date(Date.now() - 60_000) },
    })
    await prisma.supplierPricing.updateMany({
      where: { supplierId: n.supplierId, rawMaterialId: n.rawMaterialIds[1] },
      data: { effectiveFrom: new Date(Date.now() + 60_000) },
    })
    const res = await correr(n.venueId, { enabled: true, dailyCapMxn: null, minUrgency: 'LOW' }, reordenPremium)
    expect(res.ordersCreated).toBe(0)
  })

  it('rejects a review if the saved draft no longer has the supplier price it shows', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 3000, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await prisma.supplierPricing.updateMany({ where: { supplierId: n.supplierId }, data: { pricePerUnit: 120 } })
    await expect(confirmAutoReorder(n.venueId, id, staffId, reviewKey)).rejects.toThrow('tarifa del proveedor')
    expect(correo).not.toHaveBeenCalled()
  })

  it('serializes adding an ingredient to a manual purchase with the automatic confirmation', async () => {
    const n = await negocioConDescuentoPorVolumen({ insumos: 2 })
    await correr(n.venueId, { enabled: true, dailyCapMxn: 3480, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    const manual = await crearConNumeroDeOrden(n.venueId, (tx, orderNumber) =>
      tx.purchaseOrder.create({
        data: {
          venueId: n.venueId,
          supplierId: n.supplierId,
          orderNumber,
          orderDate: new Date(),
          status: 'DRAFT',
          subtotal: 0,
          taxAmount: 0,
          total: 0,
        },
      }),
    )
    let started!: () => void
    let release!: () => void
    const holding = new Promise<void>(resolve => (started = resolve))
    const barrier = new Promise<void>(resolve => (release = resolve))
    const folio = crearConNumeroDeOrden(n.venueId, async () => {
      started()
      await barrier
    })
    await holding
    const edit = updatePurchaseOrder(n.venueId, manual.id, {
      items: [{ rawMaterialId: n.rawMaterialIds[0], quantityOrdered: 30, unitPrice: 50, unit: 'KILOGRAM' }],
    })
    let waited: boolean
    try {
      waited = await Promise.race([edit.then(() => false), new Promise<boolean>(resolve => setTimeout(() => resolve(true), 125))])
    } finally {
      release()
      await Promise.all([folio, edit])
    }
    expect(waited).toBe(true)
    await expect(confirmAutoReorder(n.venueId, id, staffId, reviewKey)).rejects.toThrow('otra orden abierta')
    expect(correo).not.toHaveBeenCalled()
  })

  it.each(['line edit', 'status recalculation'] as const)(
    'serializes reopening a cancelled manual order via %s on the folio lock',
    async method => {
      const n = await negocioConDescuentoPorVolumen()
      await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
      const { id, reviewKey } = await ficha(n.venueId)
      const staffId = await crearGerente(n.venueId)
      const manual = await crearConNumeroDeOrden(n.venueId, (tx, orderNumber) =>
        tx.purchaseOrder.create({
          data: {
            venueId: n.venueId,
            supplierId: n.supplierId,
            orderNumber,
            orderDate: new Date(),
            status: 'CANCELLED',
            subtotal: 150,
            taxAmount: 24,
            total: 174,
            items: {
              create: ['RECEIVED', 'PENDING', 'PENDING'].map(receiveStatus => ({
                rawMaterialId: n.rawMaterialId,
                quantityOrdered: 1,
                quantityReceived: receiveStatus === 'RECEIVED' ? 1 : 0,
                unit: 'KILOGRAM',
                unitPrice: 50,
                total: 50,
                receiveStatus: receiveStatus as 'RECEIVED' | 'PENDING',
              })),
            },
          },
          include: { items: true },
        }),
      )
      let started!: () => void
      let release!: () => void
      const holding = new Promise<void>(resolve => (started = resolve))
      const barrier = new Promise<void>(resolve => (release = resolve))
      const folio = crearConNumeroDeOrden(n.venueId, async () => {
        started()
        await barrier
      })
      await holding
      const edit =
        method === 'line edit'
          ? updatePurchaseOrderItemStatus(
              n.venueId,
              manual.id,
              manual.items.find(item => item.receiveStatus === 'PENDING')!.id,
              { receiveStatus: 'NOT_PROCESSED' },
              staffId,
            )
          : recalculatePurchaseOrderStatus(n.venueId, manual.id, staffId)
      let waited: boolean
      try {
        waited = await Promise.race([edit.then(() => false), new Promise<boolean>(resolve => setTimeout(() => resolve(true), 125))])
      } finally {
        release()
        await Promise.all([folio, edit])
      }
      expect(waited).toBe(true)
      expect(await prisma.purchaseOrder.findUnique({ where: { id: manual.id } })).toMatchObject({ status: 'PARTIAL' })
      await expect(confirmAutoReorder(n.venueId, id, staffId, reviewKey)).rejects.toThrow('otra orden abierta')
      expect(correo).not.toHaveBeenCalled()
    },
  )

  it('checks current urgency and a complete address before confirming a reviewed draft', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { currentStock: 9 } })
    await setAutoReorderConfig(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'CRITICAL' })
    await expect(confirmAutoReorder(n.venueId, id, staffId, reviewKey)).rejects.toThrow('urgencia')
    await prisma.venue.update({ where: { id: n.venueId }, data: { address: '', city: 'Ciudad de México' } })
    const refreshed = await ficha(n.venueId)
    await expect(confirmAutoReorder(n.venueId, id, staffId, refreshed.reviewKey)).rejects.toThrow('domicilio')
    expect(correo).not.toHaveBeenCalled()
  })

  it('reuses the stored message and key after a lost response', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    let started!: () => void
    const pending = new Promise<void>(resolve => (started = resolve))
    correo.mockImplementationOnce(async () => {
      started()
      return { ok: false, transient: true }
    })
    await confirmAutoReorder(n.venueId, id, staffId, reviewKey)
    await pending
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { email: 'distinto@example.invalid' } })
    await prisma.purchaseOrderDispatch.update({ where: { purchaseOrderId: id }, data: { nextAttemptAt: new Date(0) } })
    await deliverAutoReorder(n.venueId, id)
    await esperarEnviado(n.venueId, id)
    expect(correo).toHaveBeenCalledTimes(2)
    const [first, again] = correo.mock.calls.map(([request]) => request)
    if (!('sealedRequest' in first) || !('sealedRequest' in again)) throw new Error('Expected two sealed requests')
    expect(again.idempotencyKey).toBe(first.idempotencyKey)
    expect(again.sealedRequest).toEqual(first.sealedRequest)
  })

  it('seals the full Resend request before retrying under a different sender configuration', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    const originalSender = process.env.EMAIL_FROM
    const firstSender = 'First <first@example.invalid>'
    process.env.EMAIL_FROM = firstSender
    try {
      let started!: () => void
      const contacted = new Promise<void>(resolve => (started = resolve))
      mockResendSend
        .mockImplementationOnce(async () => {
          started()
          throw new Error('Lost response')
        })
        .mockResolvedValueOnce({ data: { id: 'qa-only' }, error: null })
      correo.mockImplementation(sendThroughResend)
      await confirmAutoReorder(n.venueId, id, staffId, reviewKey)
      await contacted
      const dispatch = await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where: { purchaseOrderId: id } })
      process.env.EMAIL_FROM = 'Second <second@example.invalid>'
      await prisma.purchaseOrderDispatch.update({ where: { purchaseOrderId: id }, data: { nextAttemptAt: new Date(0) } })
      await deliverAutoReorder(n.venueId, id)
      await esperarEnviado(n.venueId, id)
      expect(mockResendSend).toHaveBeenCalledTimes(2)
      expect(mockResendSend.mock.calls[1]).toEqual(mockResendSend.mock.calls[0])
      expect(mockResendSend.mock.calls[0][0]).toMatchObject({ from: firstSender })
      expect(dispatch.payload).toMatchObject({ sealedRequest: mockResendSend.mock.calls[0][0], ...mockResendSend.mock.calls[0][1] })
    } finally {
      if (originalSender === undefined) delete process.env.EMAIL_FROM
      else process.env.EMAIL_FROM = originalSender
    }
  })

  it('notifies eligible buyers in their chosen channels and preserves the stock-only audience', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { notifyOnLowStock: true } })
    const { organizationId } = await prisma.venue.findUniqueOrThrow({ where: { id: n.venueId }, select: { organizationId: true } })
    const owner = await crearPersonal(n.venueId)
    const cashier = await crearPersonal(n.venueId, 'CASHIER')
    const manager = await crearPersonal(n.venueId, 'MANAGER')
    const optedOut = await crearPersonal(n.venueId, 'CASHIER')
    await prisma.staffOrganization.create({ data: { organizationId, staffId: owner.id, role: 'OWNER' } })
    await prisma.venueRolePermission.createMany({
      data: [
        { venueId: n.venueId, role: 'CASHIER', modifiedBy: owner.id, ...listaExacta('CASHIER', ['inventory:read', 'inventory:update']) },
        { venueId: n.venueId, role: 'MANAGER', modifiedBy: owner.id, ...listaExacta('MANAGER', [], ['inventory:update']) },
      ],
    })
    await prisma.notificationPreference.createMany({
      data: [
        { venueId: n.venueId, staffId: owner.id, type: 'LOW_INVENTORY', channels: ['EMAIL'] },
        { venueId: n.venueId, staffId: optedOut.id, type: 'LOW_INVENTORY', enabled: false },
      ],
    })
    const digest = jest.spyOn(emailService, 'sendLowStockDigestEmail').mockResolvedValue(true)
    try {
      expect(await new NightlyLowStockJob().runNow(n.venueId)).toMatchObject({ errors: 0 })
      const deliveries = new Map(digest.mock.calls)
      expect(deliveries.get(owner.email)).toMatchObject({ items: [], pending: { count: 1 } })
      expect(deliveries.get(cashier.email)).toMatchObject({ items: [], pending: { count: 1 } })
      expect(deliveries.get(manager.email)).toMatchObject({ items: [{ id: n.rawMaterialId }] })
      expect(deliveries.get(manager.email)?.pending).toBeUndefined()
      expect(deliveries.has(optedOut.email)).toBe(false)
      const notifications = await prisma.notification.findMany({ where: { venueId: n.venueId }, take: 5 })
      expect(notifications).toHaveLength(2)
      expect(notifications).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            recipientId: cashier.id,
            actionLabel: 'Revisar y enviar',
            metadata: expect.objectContaining({ itemCount: 0 }),
          }),
          expect.objectContaining({ recipientId: manager.id, actionLabel: 'Ver inventario' }),
        ]),
      )
    } finally {
      digest.mockRestore()
    }
  })

  // hz:e255fb63:D1 (Codex código r7 #1)
  it('🔴 a quien no ve costos el correo le dice qué falta mandar, sin el importe de la compra', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { notifyOnLowStock: false } })
    const [ve, noVe] = [await crearPersonal(n.venueId, 'MANAGER'), await crearPersonal(n.venueId, 'CASHIER')]
    const compras = ['inventory:read', 'inventory:update']
    await prisma.venueRolePermission.createMany({
      data: [
        { venueId: n.venueId, role: 'MANAGER', modifiedBy: ve.id, ...listaExacta('MANAGER', [...compras, 'inventory:view-costs']) },
        { venueId: n.venueId, role: 'CASHIER', modifiedBy: ve.id, ...listaExacta('CASHIER', compras) },
      ],
    })
    const digest = jest.spyOn(emailService, 'sendLowStockDigestEmail').mockResolvedValue(true)
    process.env.COSTOS_SE_PUEDEN_OCULTAR = '1'
    try {
      expect(await new NightlyLowStockJob().runNow(n.venueId)).toMatchObject({ errors: 0 })
      const correo = new Map(digest.mock.calls)
      expect(correo.get(ve.email)?.pending?.orders[0].total).toMatch(/^\d+\.\d\d$/)
      expect(correo.get(noVe.email)?.pending?.orders[0]).toMatchObject({ orderNumber: expect.any(String), total: null })
    } finally {
      delete process.env.COSTOS_SE_PUEDEN_OCULTAR
      digest.mockRestore()
    }
  })

  it.each([true, false])(
    'r13-1: an organization owner retains a read-only permission set with venue membership active=%s',
    async active => {
      const n = await negocioConDescuentoPorVolumen()
      await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
      await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { notifyOnLowStock: false } })
      const { organizationId } = await prisma.venue.findUniqueOrThrow({ where: { id: n.venueId }, select: { organizationId: true } })
      const owner = await crearPersonal(n.venueId)
      const permissionSet = await prisma.permissionSet.create({
        data: { venueId: n.venueId, name: 'Read only', permissions: ['inventory:read'] },
      })
      await prisma.staffOrganization.create({ data: { organizationId, staffId: owner.id, role: 'OWNER' } })
      await prisma.staffVenue.create({
        data: { venueId: n.venueId, staffId: owner.id, role: 'CASHIER', active, permissionSetId: permissionSet.id },
      })
      const digest = jest.spyOn(emailService, 'sendLowStockDigestEmail').mockResolvedValue(true)
      try {
        for (const [permission, allowed] of [
          ['inventory:read', true],
          ['inventory:create', false],
          ['inventory:update', false],
        ] as const) {
          expect(await staffHasPermissionInVenue({ venueId: n.venueId, staffId: owner.id, permission })).toBe(allowed)
          const req = {
            params: { venueId: n.venueId },
            authContext: { userId: owner.id, orgId: organizationId, venueId: n.venueId, role: 'OWNER' },
            method: allowed ? 'GET' : 'POST',
          } as unknown as Request
          const status = jest.fn().mockReturnValue({ json: jest.fn() })
          const next = jest.fn()
          await checkPermission(permission)(req, { status } as unknown as Response, next)
          if (allowed) expect(next).toHaveBeenCalledWith()
          else {
            expect(status).toHaveBeenCalledWith(403)
            expect(next).not.toHaveBeenCalled()
          }
        }
        expect(await new NightlyLowStockJob().runNow(n.venueId)).toMatchObject({ errors: 0 })
        expect(digest).not.toHaveBeenCalled()
        expect(await prisma.notification.count({ where: { venueId: n.venueId } })).toBe(0)
      } finally {
        digest.mockRestore()
      }
    },
  )

  it.each(['before email', 'between email and bell'])('r13-4: rechecks purchase permission per channel when revoked %s', async when => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { notifyOnLowStock: false } })
    const manager = await crearPersonal(n.venueId, 'MANAGER')
    const cashier = await crearPersonal(n.venueId, 'CASHIER')
    const { organizationId } = await prisma.venue.findUniqueOrThrow({ where: { id: n.venueId }, select: { organizationId: true } })
    const owner = await crearPersonal(n.venueId)
    await prisma.staffOrganization.create({ data: { staffId: owner.id, organizationId, role: 'OWNER' } })
    const grant = await prisma.venueRolePermission.create({
      data: {
        venueId: n.venueId,
        role: 'CASHIER',
        modifiedBy: owner.id,
        ...listaExacta('CASHIER', ['inventory:read', 'inventory:update']),
      },
    })
    const digest = jest.spyOn(emailService, 'sendLowStockDigestEmail').mockImplementation(async email => {
      if (email === (when === 'before email' ? manager.email : cashier.email)) {
        await prisma.venueRolePermission.update({ where: { id: grant.id }, data: listaExacta('CASHIER', ['inventory:read']) })
      }
      return true
    })
    try {
      expect(await new NightlyLowStockJob().runNow(n.venueId)).toMatchObject({ errors: 0 })
      const deliveries = new Map(digest.mock.calls)
      const notifications = await prisma.notification.findMany({ where: { venueId: n.venueId, actionLabel: 'Revisar y enviar' }, take: 4 })
      const bellRecipients = notifications.map(notification => notification.recipientId)
      expect({ emailed: deliveries.has(cashier.email), inBell: bellRecipients.includes(cashier.id) }).toEqual({
        emailed: when === 'between email and bell',
        inBell: false,
      })
      expect(deliveries.get(owner.email)?.pending?.count).toBe(1)
      expect(bellRecipients).toContain(owner.id)
    } finally {
      digest.mockRestore()
    }
  })

  it('r14-3: suppresses both notices when the last pending order is cancelled before delivery', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id } = await ficha(n.venueId)
    await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { notifyOnLowStock: false } })
    const manager = await crearGerente(n.venueId)
    let inventoryChecks = 0
    jest.mocked(venueHasFeatureAccess).mockImplementation(async (venueId, code) => {
      if (venueId === n.venueId && code === 'INVENTORY_TRACKING' && ++inventoryChecks === 2) {
        await cancelPurchaseOrder(n.venueId, id, 'No longer needed', manager, true)
      }
      return true
    })
    const digest = jest.spyOn(emailService, 'sendLowStockDigestEmail').mockResolvedValue(true)
    try {
      expect(await new NightlyLowStockJob().runNow(n.venueId)).toMatchObject({ errors: 0 })
      expect(await prisma.purchaseOrder.findUnique({ where: { id } })).toMatchObject({ status: 'CANCELLED' })
      expect(digest).not.toHaveBeenCalled()
      expect(await prisma.notification.count({ where: { venueId: n.venueId } })).toBe(0)
    } finally {
      digest.mockRestore()
    }
  })

  it('r14-3: later emails and bells show only the order still pending after one is sent', async () => {
    const { venueId, rawMaterialIds, first, second } = await prepararDosBorradores()
    await prisma.rawMaterial.updateMany({ where: { venueId, id: { in: rawMaterialIds } }, data: { notifyOnLowStock: false } })
    const manager = await crearGerente(venueId)
    await crearGerente(venueId)
    const remaining = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id: second.id, venueId }, include: { venue: true } })
    const path = `/venues/${remaining.venue.slug}/inventory/purchase-orders/${second.id}`
    const digest = jest
      .spyOn(emailService, 'sendLowStockDigestEmail')
      .mockImplementationOnce(async () => {
        await confirmAutoReorder(venueId, first.id, manager, first.reviewKey)
        await esperarEnviado(venueId, first.id)
        return true
      })
      .mockResolvedValue(true)
    try {
      expect(await new NightlyLowStockJob().runNow(venueId)).toMatchObject({ errors: 0, emailsSent: 2, inAppNotificationsCreated: 2 })
      const [, firstEmail] = digest.mock.calls[0]
      const [, laterEmail] = digest.mock.calls[1]
      expect(firstEmail.pending).toMatchObject({ count: 2, url: expect.stringMatching(/\?pendientes=1$/) })
      expect(laterEmail.pending).toMatchObject({
        count: 1,
        url: expect.stringContaining(path),
        orders: [{ orderNumber: remaining.orderNumber }],
      })
      const bells = await prisma.notification.findMany({ where: { venueId }, take: 3 })
      expect(bells).toHaveLength(2)
      for (const bell of bells) {
        expect(bell).toMatchObject({ title: 'Tienes 1 orden lista para enviar', actionUrl: path })
      }
    } finally {
      digest.mockRestore()
    }
  })

  it.each(['before', 'after'] as const)(
    'r16-1/r19-1: a final delivery %s the open-order read does not prepare a duplicate',
    async timing => {
      const n = await negocioConDescuentoPorVolumen()
      const staffId = await crearGerente(n.venueId)
      const order = await prisma.purchaseOrder.create({
        data: {
          venueId: n.venueId,
          supplierId: n.supplierId,
          orderNumber: 'QA-RECEIVE',
          orderDate: new Date(),
          status: 'SENT',
          subtotal: 1500,
          total: 1740,
          items: { create: { rawMaterialId: n.rawMaterialId, quantityOrdered: 30, unit: 'KILOGRAM', unitPrice: 50, total: 1500 } },
        },
        include: { items: true },
      })
      const parked = aparcarLaSiguienteTransaccion(prisma)
      const receiving = receiveStock(order.id, n.venueId, [{ itemId: order.items[0].id, receivedQuantity: 30 }], staffId, randomUUID())
      try {
        await aTiempo(
          Promise.race([
            parked.pid,
            receiving.then(() => {
              throw new Error('Expected a parked receipt')
            }),
          ]),
          5_000,
          'receipt before commit',
        )
      } catch (error) {
        parked.soltar()
        await receiving.catch(() => undefined)
        throw error
      } finally {
        parked.restaurar()
      }
      const original = prisma.$transaction.bind(prisma)
      const transaction = jest.spyOn(prisma, '$transaction').mockImplementation(((
        work: (tx: Prisma.TransactionClient) => Promise<unknown>,
        options: unknown,
      ) =>
        (original as any)(async (tx: Prisma.TransactionClient) => {
          const query = interceptQuery(tx, 'FROM "PurchaseOrderItem" i', async read => {
            const before = timing === 'after' ? await read() : undefined
            parked.soltar()
            await receiving
            return before ?? read()
          })
          try {
            return await work(tx)
          } finally {
            query.mockRestore()
          }
        }, options)) as never)
      try {
        const result = await correr(n.venueId, { enabled: true, dailyCapMxn: null, minUrgency: 'LOW' }, reordenPremium)
        expect(await prisma.purchaseOrder.findUnique({ where: { id: order.id } })).toMatchObject({ status: 'RECEIVED' })
        expect(result).toMatchObject({ ordersCreated: 0, skippedOpenPo: 1 })
      } finally {
        transaction.mockRestore()
        parked.soltar()
        await receiving
      }
    },
  )

  it.each(['receipt', 'cancellation'] as const)('r19-1: a %s after the spend read gives a sequential result', async change => {
    const receiving = change === 'receipt'
    const n = await negocioConDescuentoPorVolumen({ precio: '50', descuento: '0', insumos: 2, consumo: 4 })
    const [x, y] = n.rawMaterialIds
    const staffId = await crearGerente(n.venueId)
    const config = { enabled: true, dailyCapMxn: receiving ? 176 : 348, minUrgency: 'LOW' } as const
    await prisma.rawMaterial.update({ where: { id: y }, data: { currentStock: 20 } })
    await correr(n.venueId, config, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    await confirmAutoReorder(n.venueId, id, staffId, reviewKey)
    await esperarEnviado(n.venueId, id)
    await updatePurchaseOrderFees(n.venueId, id, { taxRate: receiving ? 0.4 : 0.32 })
    if (receiving) {
      await cancelPurchaseOrder(n.venueId, id)
      await prisma.supplierPricing.updateMany({ where: { supplierId: n.supplierId }, data: { pricePerUnit: 25 } })
      await prisma.rawMaterial.update({ where: { id: x }, data: { currentStock: 2, reorderPoint: 3 } })
    }
    await prisma.rawMaterial.update({ where: { id: y }, data: { currentStock: 9 } })

    const snapshots: string[] = []
    const result = await correr(n.venueId, config, {
      ...reordenPremium,
      gastoAutomaticoDeHoy: async (...args) => {
        const gasto = await gastoAutomaticoDeHoy(...args)
        snapshots.push(gasto.toFixed(2))
        if (snapshots.length === 1) {
          if (receiving) await receiveAllItems(n.venueId, id, {}, staffId)
          else await cancelPurchaseOrder(n.venueId, id)
        }
        return gasto
      },
    })

    const drafts = await prisma.purchaseOrder.findMany({
      where: { venueId: n.venueId, status: 'DRAFT' },
      include: { items: true },
      take: 5,
    })
    // A receipt can cause a fresh snapshot, but the confirmed amount stays the same.
    expect(snapshots).toEqual(receiving ? ['116.00', '116.00'] : ['116.00'])
    expect(drafts.flatMap(po => po.items.map(item => item.rawMaterialId))).toEqual([y])
    expect(result.ordersCreated).toBe(1)
  })

  it('r19-1: a failed snapshot read rejects the run and can be retried', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const config = { ...configR20, dailyCapMxn: 5800 }
    jest.mocked(logAction).mockClear()
    await expect(
      correr(n.venueId, config, {
        ...reordenPremium,
        gastoAutomaticoDeHoy: async tx => {
          await tx.$queryRaw`SELECT 1 / 0`
          return new Decimal(0)
        },
      }),
    ).rejects.toThrow(/division by zero/i)
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(0)
    expect(logAction).not.toHaveBeenCalledWith(expect.objectContaining({ venueId: n.venueId, action: 'AUTO_REORDER_RUN' }))
    expect(await correr(n.venueId, config, reordenPremium)).toMatchObject({ ordersCreated: 1 })
  })

  it.each([
    ['prepare', 'GMT-6'],
    ['confirm', 'GMT-6'],
    ['prepare', '-05:00'],
  ])('r28-3: %s uses the Mexico City day for legacy timezone %s', async (phase, timezone) => {
    const { venueId } = await negocioConDescuentoPorVolumen({ precio: '50', descuento: '0', consumo: 4 })
    const staffId = await crearGerente(venueId)
    const legacyZone = () => prisma.venue.update({ where: { id: venueId }, data: { timezone } })
    const config = { enabled: true, dailyCapMxn: 116, minUrgency: 'LOW' } as const
    const start = new Date(Date.now() - 6 * 3_600_000)
    start.setUTCHours(6, 0, 0, 0)
    if (phase === 'prepare') await legacyZone()
    const gasto = jest.fn(gastoAutomaticoDeHoy)
    expect(await correr(venueId, config, { ...reordenPremium, gastoAutomaticoDeHoy: gasto })).toMatchObject({ ordersCreated: 1 })
    expect(gasto.mock.calls.map(([, venue, since]) => [venue, since])).toEqual([[venueId, start]])
    const { id, reviewKey } = await ficha(venueId)
    if (phase === 'confirm') await legacyZone()
    await confirmAutoReorder(venueId, id, staffId, reviewKey)
    await esperarEnviado(venueId, id)
    expect(await getPurchaseOrderWithReview(venueId, id)).toMatchObject({ status: 'SENT' })
    expect((await gastoAutomaticoDeHoy(prisma, venueId, start, 'confirm')).toFixed(2)).toBe('116.00')
  })

  it('r27-1: the run cannot reuse the cap of a cancelled order', async () => {
    const n = await negocioConDescuentoPorVolumen({ precio: '50', descuento: '0', consumo: 4 })
    const config = { enabled: true, dailyCapMxn: 116, minUrgency: 'LOW' } as const
    await correr(n.venueId, config, reordenPremium)
    const { id, reviewKey, review } = await ficha(n.venueId)
    expect(review.total).toBe('116.00')
    const staffId = await crearGerente(n.venueId)
    await confirmAutoReorder(n.venueId, id, staffId, reviewKey)
    await esperarEnviado(n.venueId, id)
    await cancelPurchaseOrder(n.venueId, id, 'Cancelación en el panel', staffId)
    expect(await correr(n.venueId, config, reordenPremium)).toMatchObject({ ordersCreated: 0, skippedCap: 1 })
    expect(correo).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('r27-1: cancelling keeps the cap for the next confirmation (update only: %s)', async updateOnly => {
    const { venueId, first, second } = await prepararDosBorradores()
    const staffId = await crearGerente(venueId)
    if (updateOnly) {
      const permissionSet = await prisma.permissionSet.create({
        data: { venueId, name: 'Update only', permissions: ['inventory:update'] },
      })
      await prisma.staffVenue.updateMany({ where: { staffId, venueId }, data: { permissionSetId: permissionSet.id } })
      expect(await staffHasPermissionInVenue({ venueId, staffId, permission: 'inventory:create' })).toBe(false)
    }
    await setAutoReorderConfig(venueId, { enabled: true, dailyCapMxn: 116, minUrgency: 'LOW' })
    await confirmAutoReorder(venueId, first.id, staffId, first.reviewKey)
    await esperarEnviado(venueId, first.id)
    const dispatch = await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where: { purchaseOrderId: first.id } })
    await cancelPurchaseOrder(venueId, first.id, 'Cancelación en el panel', staffId)
    const since = new Date(Date.now() - 60_000)
    await expect(
      recordAutoReorderEmailEvent({
        type: 'email.delivered',
        data: {
          email_id: dispatch.emailId!,
          tags: { auto_reorder_order: first.id, auto_reorder_confirmed: String(dispatch.keyStartedAt.getTime()) },
        },
      }),
    ).resolves.toBe(true)
    expect(await getPurchaseOrderWithReview(venueId, first.id)).toMatchObject({ status: 'CANCELLED' })
    expect(await prisma.purchaseOrderDispatch.findUnique({ where: { purchaseOrderId: first.id } })).toEqual(dispatch)
    expect((await gastoAutomaticoDeHoy(prisma, venueId, since, 'confirm')).toFixed(2)).toBe('116.00')
    await expect(confirmAutoReorder(venueId, second.id, staffId, second.reviewKey)).rejects.toMatchObject({
      statusCode: 409,
      message: expect.stringContaining('tope de gasto diario'),
    })
    expect(await getAutoReorderReview(venueId, second.id)).toMatchObject({ state: 'PENDING' })
  })

  it('r16-3: a busy purchase folio returns 409 while the other transaction still holds it', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: null, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    const parked = aparcarLaSiguienteTransaccion(prisma)
    const holding = prisma.$transaction(tx => apartarFolio(tx, n.venueId))
    let sending: Promise<unknown> | undefined
    try {
      await aTiempo(parked.pid, 5_000, 'purchase folio held')
      sending = confirmAutoReorder(n.venueId, id, staffId, reviewKey).catch((error: unknown) => error)
      expect(await aTiempo(sending, 6_000, 'confirmation with folio held')).toMatchObject({
        statusCode: 409,
        message: 'Otra persona está guardando una compra de esta sucursal. Vuelve a intentar en unos segundos.',
      })
    } finally {
      parked.soltar()
      parked.restaurar()
      await holding
      const outcome = await sending
      if (outcome && !(outcome instanceof Error)) await esperarEnviado(n.venueId, id)
    }
    expect(await getAutoReorderReview(n.venueId, id)).toMatchObject({ state: 'PENDING' })
    expect(correo).not.toHaveBeenCalled()
  })

  it('r16-4: replacing a supplier price keeps the previous tariff if the insert fails and preserves the endpoint response', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const original = await prisma.supplierPricing.findFirstOrThrow({ where: { supplierId: n.supplierId, rawMaterialId: n.rawMaterialId } })
    const body = {
      rawMaterialId: n.rawMaterialId,
      pricePerUnit: 100,
      unit: 'KILOGRAM',
      minimumQuantity: 1,
      bulkDiscount: 0.5,
      effectiveFrom: new Date().toISOString(),
    }
    const req = { params: { venueId: n.venueId, supplierId: n.supplierId }, body }
    const json = jest.fn()
    const status = jest.fn().mockReturnValue({ json })
    const next = jest.fn()
    const res = { status } as unknown as Response
    await createSupplierPricing({ ...req, body: { ...body, unit: 'INVALID' } } as unknown as Request, res, next)
    expect(next).toHaveBeenCalledWith(expect.any(Error))
    expect(await prisma.supplierPricing.findUnique({ where: { id: original.id } })).toMatchObject({ active: true, effectiveTo: null })

    next.mockClear()
    await createSupplierPricing(req as unknown as Request, res, next)
    expect(next).not.toHaveBeenCalled()
    expect(status).toHaveBeenCalledWith(201)
    expect(json).toHaveBeenCalledWith({
      success: true,
      message: 'Supplier pricing created successfully',
      data: expect.objectContaining({
        id: expect.any(String),
        active: true,
        supplierId: n.supplierId,
        rawMaterialId: n.rawMaterialId,
        supplier: expect.objectContaining({ id: n.supplierId }),
        rawMaterial: expect.objectContaining({ id: n.rawMaterialId }),
      }),
    })
  })

  it('r16-4: confirming during an identical price replacement can send with the last committed tariff', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    const parked = aparcarLaSiguienteTransaccion(prisma)
    const replacement = prisma.$transaction(async tx => {
      const current = await tx.supplierPricing.findFirstOrThrow({
        where: { supplierId: n.supplierId, rawMaterialId: n.rawMaterialId, active: true },
      })
      await tx.supplierPricing.update({ where: { id: current.id }, data: { active: false, effectiveTo: new Date() } })
      await tx.supplierPricing.create({
        data: {
          supplierId: current.supplierId,
          rawMaterialId: current.rawMaterialId,
          unit: current.unit,
          pricePerUnit: current.pricePerUnit,
          minimumQuantity: current.minimumQuantity,
          bulkDiscount: current.bulkDiscount,
          effectiveFrom: new Date(),
        },
      })
    })
    let outcome: Promise<unknown> | undefined
    try {
      await aTiempo(parked.pid, 5_000, 'price replacement before commit')
      outcome = confirmAutoReorder(n.venueId, id, staffId, reviewKey).catch((error: unknown) => error)
      expect(await aTiempo(outcome, 4_000, 'confirmation during price replacement')).toMatchObject({
        state: expect.stringMatching(/SENDING|SENT/),
      })
    } finally {
      parked.soltar()
      parked.restaurar()
      await replacement
      await outcome
    }
    await esperarEnviado(n.venueId, id)
    expect(correo).toHaveBeenCalledTimes(1)
  })

  it.each([1, 31])(
    'r17-3: replacing a volume tariff after the snapshot (new minimum %d) keeps the draft at the price read',
    async minimumQuantity => {
      const n = await negocioConDescuentoPorVolumen()
      const config = { ...configR20, dailyCapMxn: 1740 }
      const result = await correr(n.venueId, config, {
        ...reordenPremium,
        getReorderSuggestions: async (...args) => {
          const suggestions = await getReorderSuggestions(...args)
          const status = jest.fn().mockReturnValue({ json: jest.fn() })
          const next = jest.fn()
          await createSupplierPricing(
            {
              params: { venueId: n.venueId, supplierId: n.supplierId },
              body: {
                rawMaterialId: n.rawMaterialId,
                unit: 'KILOGRAM',
                pricePerUnit: 100,
                minimumQuantity,
                bulkDiscount: 0.5,
                effectiveFrom: new Date().toISOString(),
              },
            } as unknown as Request,
            { status } as unknown as Response,
            next,
          )
          expect(next).not.toHaveBeenCalled()
          expect(status).toHaveBeenCalledWith(201)
          return suggestions
        },
      })
      expect(result).toMatchObject({ ordersCreated: 1, skippedTarifaNoUsable: 0 })
      const { id, reviewKey, review } = await ficha(n.venueId)
      expect(review.total).toBe('1740.00')
      const staffId = await crearGerente(n.venueId)
      if (minimumQuantity === 31) {
        await expect(confirmAutoReorder(n.venueId, id, staffId, reviewKey)).rejects.toThrow('Cambió la tarifa del proveedor')
      } else {
        await confirmAutoReorder(n.venueId, id, staffId, reviewKey)
        await esperarEnviado(n.venueId, id)
      }
    },
  )

  it.each(['dashboard', 'mcp'] as const)('r16-6: %s returns rows and counts from before the same cancellation', async surface => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    let cancelCommitted!: () => void
    const cancelled = new Promise<void>(resolve => {
      cancelCommitted = resolve
    })
    const watch = (db: Prisma.TransactionClient) => {
      const findMany = db.purchaseOrder.findMany.bind(db.purchaseOrder)
      const count = db.purchaseOrder.count.bind(db.purchaseOrder)
      const listSpy = jest.spyOn(db.purchaseOrder, 'findMany').mockImplementationOnce((async (args: Prisma.PurchaseOrderFindManyArgs) => {
        const rows = await findMany(args)
        await cancelPurchaseOrder(n.venueId, id, 'Cancelación entre consultas', staffId)
        cancelCommitted()
        return rows
      }) as never)
      const countSpy = jest.spyOn(db.purchaseOrder, 'count').mockImplementation((async (args: Prisma.PurchaseOrderCountArgs) => {
        await aTiempo(cancelled, 3_000, 'cancellation committed before count')
        return count(args)
      }) as never)
      return () => {
        listSpy.mockRestore()
        countSpy.mockRestore()
      }
    }
    const restore = watch(prisma)
    const original = prisma.$transaction.bind(prisma)
    const transaction = jest.spyOn(prisma, '$transaction').mockImplementation(((
      work: (tx: Prisma.TransactionClient) => Promise<unknown>,
      options: unknown,
    ) =>
      (original as any)(async (tx: Prisma.TransactionClient) => {
        const stop = watch(tx)
        try {
          return await work(tx)
        } finally {
          stop()
        }
      }, options)) as never)
    try {
      if (surface === 'dashboard') {
        const req = { params: { venueId: n.venueId }, query: { search: 'Insumo' } } as unknown as Request
        const json = jest.fn()
        const next = jest.fn()
        await getPendingPurchaseOrders(req, { json } as unknown as Response, next)
        expect(next).not.toHaveBeenCalled()
        expect(json).toHaveBeenCalledWith(
          expect.objectContaining({
            data: [expect.objectContaining({ id })],
            pendingCount: 1,
            pagination: { page: 1, pageSize: 20, total: 1 },
          }),
        )
      } else {
        const handlers = await inventoryToolsFor(n.venueId, staffId)
        const result = await handlers.get('pending_auto_reorder_orders')!({ venueId: n.venueId, page: 1 })
        expect(JSON.parse(result.content[0].text)).toMatchObject({
          total: 1,
          orders: [expect.objectContaining({ path: expect.stringContaining(id) })],
        })
      }
    } finally {
      transaction.mockRestore()
      restore()
    }
  })

  it('r25-4: lists only the line count and loads the items from the detail', async () => {
    const n = await negocioConDescuentoPorVolumen({ insumos: 2 })
    await correr(n.venueId, configR20, reordenPremium)
    const { id } = await ficha(n.venueId)
    const req = { params: { venueId: n.venueId }, query: {} } as unknown as Request
    const json = jest.fn()
    const next = jest.fn()
    await getPendingPurchaseOrders(req, { json } as unknown as Response, next)
    expect(next).not.toHaveBeenCalled()
    const [row] = json.mock.calls[0][0].data
    expect(row).toMatchObject({ id, _count: { items: 2 } })
    expect(row).not.toHaveProperty('items')
    expect(await getPurchaseOrderWithReview(n.venueId, id)).toHaveProperty('items', [expect.anything(), expect.anything()])
  })

  it('r27-5: the history has no pending count or pagination even when an old panel sends pending filters', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const req = { params: { venueId: n.venueId }, query: { pendingOnly: 'true', pendingCountOnly: 'true' } } as unknown as Request
    const json = jest.fn()
    const next = jest.fn()
    await getPurchaseOrders(req, { json } as unknown as Response, next)
    expect(next).not.toHaveBeenCalled()
    expect(json).toHaveBeenCalledWith({ success: true, data: [expect.objectContaining({ status: 'DRAFT' })] })
  })

  it('r13-5: serves only the exact venue pending count, independently of list filters', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const other = await negocioConDescuentoPorVolumen()
    const config = { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' } as const
    await correr(n.venueId, config, reordenPremium)
    await correr(other.venueId, config, reordenPremium)
    const req = { params: { venueId: n.venueId }, query: { countOnly: 'true', search: 'no match' } } as unknown as Request
    const json = jest.fn()
    const next = jest.fn()
    await getPendingPurchaseOrders(req, { json } as unknown as Response, next)
    expect(next).not.toHaveBeenCalled()
    expect(json).toHaveBeenCalledWith({ success: true, pendingCount: 1 })
  })

  it('does not mark a low-stock alert as notified when everyone opts out', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { notifyOnLowStock: true } })
    const staffId = await crearGerente(n.venueId)
    await prisma.notificationPreference.create({
      data: { venueId: n.venueId, staffId, type: 'LOW_INVENTORY', enabled: false },
    })
    expect(await new NightlyLowStockJob().runNow(n.venueId)).toMatchObject({ errors: 0, emailsSent: 0, inAppNotificationsCreated: 0 })
    expect(await prisma.lowStockAlert.count({ where: { venueId: n.venueId, lastNotifiedAt: { not: null } } })).toBe(0)
  })

  it('r29: classifies an older draft as overdue even with an invalid stored timezone', async () => {
    const { venueId, rawMaterialId } = await negocioConDescuentoPorVolumen()
    await createPurchaseOrdersFromSuggestions(venueId, [rawMaterialId], {
      autoGenerated: true,
      orderDate: new Date(Date.now() - 2 * 86_400_000),
    })
    await correr(venueId, configR20, reordenPremium)
    await crearGerente(venueId)
    await prisma.venue.update({ where: { id: venueId }, data: { timezone: 'GMT-6' } })
    const digest = jest.spyOn(emailService, 'sendLowStockDigestEmail').mockResolvedValue(true)
    try {
      expect(await new NightlyLowStockJob().runNow(venueId)).toMatchObject({ errors: 0, emailsSent: 1 })
      expect(digest.mock.calls[0][1].pending?.orders).toEqual([expect.objectContaining({ overdue: true })])
    } finally {
      digest.mockRestore()
    }
  })

  async function inventoryToolsFor(venueId: string, staffId: string) {
    type Tool = (args: { venueId: string; page: number }) => Promise<{ content: Array<{ text: string }> }>
    const handlers = new Map<string, Tool>()
    const { organizationId } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { organizationId: true } })
    const scope: McpScope = {
      staffId,
      activeOrg: organizationId,
      allowedVenueIds: [venueId],
      perVenueAccess: new Map([
        [
          venueId,
          {
            userId: staffId,
            organizationId,
            venueId: venueId,
            role: 'MANAGER',
            corePermissions: ['inventory:read'],
            whiteLabelEnabled: false,
            enabledFeatures: [],
            featureAccess: {},
            featureMetadata: {},
          },
        ],
      ]),
    }
    registerInventoryTools(
      { tool: (name: string, _description: string, _schema: unknown, handler: Tool) => handlers.set(name, handler) } as never,
      scope,
    )
    return handlers
  }

  it.each(['DISABLED', 'PLAN_REQUIRED'] as const)(
    'r19-4: keeps the draft, explains %s, and only announces low stock',
    async sendBlockedReason => {
      const n = await negocioConDescuentoPorVolumen()
      const config = { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' } as const
      await correr(n.venueId, config, reordenPremium)
      const { id } = await ficha(n.venueId)
      await crearGerente(n.venueId)
      await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { notifyOnLowStock: true } })
      if (sendBlockedReason === 'DISABLED') await setAutoReorderConfig(n.venueId, { ...config, enabled: false })
      else jest.mocked(venueHasFeatureAccess).mockImplementation(async (_venueId, code) => code !== 'AUTO_REORDER')
      const digest = jest.spyOn(emailService, 'sendLowStockDigestEmail').mockResolvedValue(true)
      try {
        expect(await new NightlyLowStockJob().runNow(n.venueId)).toMatchObject({ errors: 0 })
        expect(digest).toHaveBeenCalledTimes(1)
        expect(digest.mock.calls[0][1]).toMatchObject({ items: [{ id: n.rawMaterialId }] })
        expect(digest.mock.calls[0][1].pending).toBeUndefined()
        const notifications = await prisma.notification.findMany({ where: { venueId: n.venueId }, take: 5 })
        expect(notifications).toMatchObject([{ actionLabel: 'Ver inventario' }])
        expect(await getPurchaseOrderWithReview(n.venueId, id)).toMatchObject({
          status: 'DRAFT',
          autoReorderReview: { state: 'PENDING', sendBlockedReason },
        })
      } finally {
        digest.mockRestore()
      }
    },
  )

  it('keeps the draft but suppresses purchase notices and gates the MCP when inventory access ends', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { notifyOnLowStock: false } })
    jest.mocked(venueHasFeatureAccess).mockImplementation(async (_venueId, code) => code !== 'INVENTORY_TRACKING')
    const digest = jest.spyOn(emailService, 'sendLowStockDigestEmail').mockResolvedValue(true)
    const handlers = await inventoryToolsFor(n.venueId, staffId)
    try {
      expect(await new NightlyLowStockJob().runNow(n.venueId)).toMatchObject({ errors: 0 })
      const result = await handlers.get('pending_auto_reorder_orders')!({ venueId: n.venueId, page: 1 })
      expect({
        emails: digest.mock.calls.length,
        notifications: await prisma.notification.count({ where: { venueId: n.venueId } }),
        tool: JSON.parse(result.content[0].text),
        state: (await getPurchaseOrderWithReview(n.venueId, id))?.status,
      }).toEqual({
        emails: 0,
        notifications: 0,
        tool: { ok: false, planRequired: true, error: expect.stringContaining('INVENTORY_TRACKING') },
        state: 'DRAFT',
      })
    } finally {
      digest.mockRestore()
    }
  })

  it('reconciles an acceptance without the HTTP response and records suppression without reopening the order', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    correo.mockResolvedValue({ ok: false, transient: true })
    await confirmAutoReorder(n.venueId, id, staffId, reviewKey)
    const dispatch = await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where: { purchaseOrderId: id } })
    const data = {
      email_id: 'qa-reconciled',
      tags: { auto_reorder_order: id, auto_reorder_confirmed: String(dispatch.keyStartedAt.getTime()) },
    }
    await recordAutoReorderEmailEvent({ type: 'email.sent', data })
    await esperarEnviado(n.venueId, id)
    await recordAutoReorderEmailEvent({ type: 'email.delivery_delayed', data })
    expect(await getAutoReorderReview(n.venueId, id)).toEqual({ state: 'SENT' })
    const broadcastToVenue = jest.fn()
    const broadcasting = jest
      .spyOn(socketManager, 'getBroadcastingService')
      .mockReturnValue({ broadcastToVenue } as unknown as BroadcastingService)
    try {
      await recordAutoReorderEmailEvent({ type: 'email.suppressed', data })
      await recordAutoReorderEmailEvent({ type: 'email.sent', data })
      expect(await getPurchaseOrderWithReview(n.venueId, id)).toMatchObject({
        status: 'SENT',
        autoReorderReview: { state: 'FAILED', reason: 'RECIPIENT' },
      })
      expect(broadcastToVenue).toHaveBeenCalledTimes(1)
      expect(broadcastToVenue).toHaveBeenCalledWith(n.venueId, 'auto_reorder_order_updated', { purchaseOrderId: id })
    } finally {
      broadcasting.mockRestore()
    }
  })

  it.each(['NEGOCIO_DEMO', 'EMAIL_SERVICE_UNAVAILABLE', 'rate_limit_exceeded', 'daily_quota_exceeded', 'monthly_quota_exceeded'])(
    'r23-2: retains a transient %s and sends once when the dispatcher retries',
    async errorCode => {
      const n = await negocioConDescuentoPorVolumen()
      await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
      const { id, reviewKey } = await ficha(n.venueId)
      const staffId = await crearGerente(n.venueId)
      // Let confirmation persist its dispatch, then drive both attempts through the worker's awaited entry point.
      const background = jest.spyOn(prisma.purchaseOrderDispatch, 'findFirst').mockResolvedValueOnce(null)
      try {
        await confirmAutoReorder(n.venueId, id, staffId, reviewKey)
        expect(background).toHaveBeenCalledTimes(1)
      } finally {
        background.mockRestore()
      }
      correo.mockImplementation(sendThroughResend).mockResolvedValueOnce({ ok: false, transient: true, errorCode })
      mockResendSend.mockResolvedValueOnce({ data: { id: 'qa-retry-accepted' }, error: null })

      await deliverAutoReorder(n.venueId, id)
      expect(await getPurchaseOrderWithReview(n.venueId, id)).toMatchObject({ status: 'SENT', autoReorderReview: { state: 'SENDING' } })
      expect(mockResendSend).not.toHaveBeenCalled()
      const dispatch = await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where: { purchaseOrderId: id } })
      expect(dispatch).toMatchObject({ emailStatus: 'SENDING' })
      expect(dispatch.nextAttemptAt.getTime()).toBeGreaterThan(dispatch.confirmedAt.getTime())

      await prisma.purchaseOrderDispatch.update({ where: { purchaseOrderId: id }, data: { nextAttemptAt: new Date(0) } })
      await deliverAutoReorder(n.venueId, id)
      expect(await getPurchaseOrderWithReview(n.venueId, id)).toMatchObject({ status: 'SENT', autoReorderReview: { state: 'SENT' } })
      expect(correo).toHaveBeenCalledTimes(2)
      expect(correo.mock.calls[1][0].idempotencyKey).toBe(correo.mock.calls[0][0].idempotencyKey)
      expect(mockResendSend).toHaveBeenCalledTimes(1)
    },
  )

  it.each([
    ['Invalid `from` field.', 'SERVICE'],
    ['Invalid `to` field.', 'RECIPIENT'],
  ])('b17: attributes a validation error (%s) to %s', async (message, reason) => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    await confirmarSinPrimerEnvio(n.venueId, id, await crearGerente(n.venueId), reviewKey)
    correo.mockImplementation(sendThroughResend)
    mockResendSend.mockResolvedValueOnce({ data: null, error: { statusCode: 400, name: 'validation_error', message } })
    await deliverAutoReorder(n.venueId, id)
    expect(await getPurchaseOrderWithReview(n.venueId, id)).toMatchObject({
      status: 'SENT',
      autoReorderReview: { state: 'FAILED', reason },
    })
  })

  async function confirmarSinPrimerEnvio(venueId: string, id: string, staffId: string, reviewKey: string) {
    const background = jest.spyOn(prisma.purchaseOrderDispatch, 'findFirst').mockResolvedValueOnce(null)
    try {
      await confirmAutoReorder(venueId, id, staffId, reviewKey)
      expect(background).toHaveBeenCalledTimes(1)
    } finally {
      background.mockRestore()
    }
  }

  it.each(['primer envío', 'primer envío sellado antes del cambio', 'reenvío de un sello anterior'] as const)(
    'r32-2: %s muestra lata, L y kg en HTML y texto',
    async path => {
      const n = await negocioConDescuentoPorVolumen({ insumos: unidadesDeCompra.length, distintasUnidades: true })
      await correr(n.venueId, configR20, reordenPremium)
      const { id, reviewKey, review } = await ficha(n.venueId)
      const staffId = await crearGerente(n.venueId)
      await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
      if (path !== 'primer envío') {
        const previous = await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where: { purchaseOrderId: id } })
        const { sealedRequest, idempotencyKey } = previous.payload as SealedEmailRequest
        const legacy = emailService.renderConfirmedPurchaseOrder(review)
        await prisma.purchaseOrderDispatch.update({
          where: { purchaseOrderId: id },
          data: {
            payload: { review, sealedRequest: { ...sealedRequest, ...legacy }, idempotencyKey },
            ...(path === 'reenvío de un sello anterior' && { emailStatus: 'SENT', emailId: 'old-email' }),
          },
        })
      }
      correo.mockImplementation(sendThroughResend)
      mockResendSend.mockResolvedValue({ data: { id: 'qa-with-units' }, error: null })
      if (path === 'reenvío de un sello anterior') {
        await expect(resendAutoReorderEmail(n.venueId, id, staffId, randomUUID())).resolves.toEqual({ state: 'SENT' })
      } else {
        await deliverAutoReorder(n.venueId, id)
      }

      expect(mockResendSend).toHaveBeenCalledTimes(1)
      const [[mail]] = mockResendSend.mock.calls
      for (const { unit, label } of unidadesDeCompra) {
        const item = review.items.find(item => item.unit === unit)!
        for (const body of [mail.text, mail.html]) {
          expect(body).toContain(`${item.name} · ${CANTIDAD} ${label} ·`)
          expect(body).not.toContain(` ${unit} ·`)
        }
      }
    },
  )

  it.each(['primer envío', 'reenvío'] as const)(
    'r32-2: el reintento de %s conserva el contenido anterior ligado a su llave',
    async path => {
      const n = await negocioConDescuentoPorVolumen()
      await correr(n.venueId, configR20, reordenPremium)
      const { id, reviewKey, review } = await ficha(n.venueId)
      const staffId = await crearGerente(n.venueId)
      await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
      const where = { purchaseOrderId: id }
      const { payload } = await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where })
      const { sealedRequest, idempotencyKey } = payload as SealedEmailRequest
      const legacy = { ...sealedRequest, ...emailService.renderConfirmedPurchaseOrder(review) }
      const resend = path === 'reenvío'
      const confirmationKey = resend ? randomUUID() : idempotencyKey
      if (resend) {
        await prisma.activityLog.create({
          data: {
            venueId: n.venueId,
            staffId,
            entity: 'PurchaseOrder',
            entityId: id,
            action: 'AUTO_REORDER_EMAIL_RESEND_REQUESTED',
            data: { confirmationKey, requestHash: operationHash({ ...legacy, tags: [] }) },
          },
        })
      }
      await prisma.purchaseOrderDispatch.update({
        where,
        data: {
          payload: { review, sealedRequest: legacy, idempotencyKey },
          ...(resend ? { emailStatus: 'SENT', emailId: 'old-email' } : { uncertain: true, nextAttemptAt: new Date(0) }),
        },
      })
      correo.mockImplementation(sendThroughResend)
      mockResendSend.mockResolvedValue({ data: { id: 'qa-recovered' }, error: null })
      if (resend) await resendAutoReorderEmail(n.venueId, id, staffId, confirmationKey)
      else await deliverAutoReorder(n.venueId, id)

      expect(mockResendSend).toHaveBeenCalledTimes(1)
      expect(mockResendSend).toHaveBeenCalledWith(expect.objectContaining({ html: legacy.html, text: legacy.text }), {
        idempotencyKey: confirmationKey,
      })
    },
  )

  it.each(['original', 'job', 'resend'] as const)(
    'r24-1: the %s dispatch never sends a demo purchase to an external address',
    async entry => {
      const n = await negocioConDescuentoPorVolumen()
      await prisma.venue.update({ where: { id: n.venueId }, data: { status: 'LIVE_DEMO' } })
      await correr(n.venueId, configR20, reordenPremium)
      const { id, reviewKey } = await ficha(n.venueId)
      const staffId = await crearGerente(n.venueId)
      correo.mockImplementation(sendThroughResend)
      mockResendSend.mockResolvedValue({ data: { id: 'qa-would-have-sent' }, error: null })

      if (entry === 'job' || entry === 'resend') {
        await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
        if (entry === 'job') {
          const waitForCompletion = purchaseOrderDispatchJob.waitForCompletion
          purchaseOrderDispatchJob.waitForCompletion = true
          try {
            await purchaseOrderDispatchJob.fireOnTick()
          } finally {
            purchaseOrderDispatchJob.waitForCompletion = waitForCompletion
          }
        } else {
          await deliverAutoReorder(n.venueId, id)
          await expect(resendAutoReorderEmail(n.venueId, id, staffId, randomUUID())).rejects.toMatchObject({
            statusCode: 409,
            code: 'DEMO',
          })
        }
      } else {
        await conNegocio(n.venueId, () => confirmAutoReorder(n.venueId, id, staffId, reviewKey))
      }
      for (let i = 0; i < 30 && (await getAutoReorderReview(n.venueId, id))?.state !== 'FAILED'; i++) {
        await new Promise(r => setTimeout(r, 25))
      }
      expect(mockResendSend).not.toHaveBeenCalled()
      expect(await getPurchaseOrderWithReview(n.venueId, id)).toMatchObject({
        status: 'SENT',
        autoReorderReview: { state: 'FAILED' },
      })
    },
  )

  it('b17: a cancellation before contacting Resend stops the already claimed email', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
    correo.mockImplementation(sendThroughResend)
    let release!: () => void
    let start!: () => void
    const blocked = new Promise<void>(resolve => (release = resolve))
    const started = new Promise<void>(resolve => (start = resolve))
    const demoCheck = jest.spyOn(candadoDemo, 'omitirPorDemo').mockImplementationOnce(async () => {
      start()
      await blocked
      return null
    })
    const handingOff = deliverAutoReorder(n.venueId, id)
    try {
      await aTiempo(started, 2_000, 'mail worker claimed the request')
      await cancelPurchaseOrder(n.venueId, id, 'Cancelación de prueba', staffId)
    } finally {
      release()
      await handingOff
      demoCheck.mockRestore()
    }
    expect(mockResendSend).not.toHaveBeenCalled()
  })

  it.each(['PARTIAL', 'RECEIVED'] as const)('r27-2: %s closes the email and blocks the worker and resend', async status => {
    const n = await negocioConDescuentoPorVolumen({ insumos: 2 })
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
    if (status === 'RECEIVED') {
      correo.mockResolvedValueOnce({ ok: false, transient: false, notSent: true })
      await deliverAutoReorder(n.venueId, id)
      correo.mockClear()
      const order = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id, venueId: n.venueId }, include: { items: true } })
      await receiveStock(
        id,
        n.venueId,
        order.items.map(item => ({
          itemId: item.id,
          receivedQuantity: item.quantityOrdered.toNumber(),
        })),
        staffId,
        randomUUID(),
      )
    } else {
      const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: id } })
      await updatePurchaseOrderItemStatus(n.venueId, id, item.id, { receiveStatus: 'RECEIVED', quantityReceived: 1 }, staffId)
    }

    await deliverAutoReorder(n.venueId, id)
    expect(correo).not.toHaveBeenCalled()
    await expect(resendAutoReorderEmail(n.venueId, id, staffId, randomUUID())).rejects.toMatchObject({ statusCode: 409 })
    expect(await getPurchaseOrderWithReview(n.venueId, id)).toMatchObject({ status })
    expect(await getPurchaseOrderWithReview(n.venueId, id)).not.toHaveProperty('autoReorderReview')
    expect(await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where: { purchaseOrderId: id } })).toMatchObject({
      emailStatus: 'STOPPED',
    })
  })

  it('b17: demo reset deletes an order with a queued supplier email', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await prisma.venue.update({ where: { id: n.venueId }, data: { status: 'LIVE_DEMO' } })
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    await confirmarSinPrimerEnvio(n.venueId, id, await crearGerente(n.venueId), reviewKey)

    await withDeadlockRetry(tx => deleteVenueDataTx(tx, n.venueId), { etiqueta: 'd42-demo-cleanup' })
    expect(await prisma.purchaseOrder.count({ where: { id, venueId: n.venueId } })).toBe(0)
    expect(await prisma.purchaseOrderDispatch.count({ where: { purchaseOrderId: id } })).toBe(0)
    expect(mockResendSend).not.toHaveBeenCalled()
  })

  it('r24-2: a purchase rejected after preparation blocks confirmation but leaves the draft cancellable', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    const other = await createPurchaseOrder(n.venueId, {
      supplierId: n.supplierId,
      orderDate: new Date().toISOString(),
      taxRate: 0.16,
      commissionRate: 0,
      shippingAddressType: 'VENUE',
      items: [{ rawMaterialId: n.rawMaterialId, quantityOrdered: 1, unitPrice: 50, unit: 'KILOGRAM' }],
    })
    await submitForApproval(n.venueId, other.id, staffId)
    await rejectPurchaseOrder(n.venueId, other.id, 'Revisar la compra', staffId)

    await expect(confirmAutoReorder(n.venueId, id, staffId, reviewKey)).rejects.toMatchObject({
      statusCode: 409,
      code: 'AUTO_REORDER_RECENT_REJECTION',
      message: expect.stringContaining('últimos 14 días'),
    })
    expect(await getAutoReorderReview(n.venueId, id)).toMatchObject({ state: 'PENDING' })
    expect(await prisma.purchaseOrderDispatch.count({ where: { purchaseOrderId: id } })).toBe(0)
    expect(correo).not.toHaveBeenCalled()
    await expect(cancelPurchaseOrder(n.venueId, id, 'Preparar de nuevo', staffId, true)).resolves.toMatchObject({ status: 'CANCELLED' })
  })

  it.each([null, 429, 504])('b17: after %s and a 403 the confirmation and its full VAT spend stand', async previous => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    await confirmarSinPrimerEnvio(n.venueId, id, await crearGerente(n.venueId), reviewKey)
    correo.mockImplementation(sendThroughResend)
    if (previous !== null) {
      mockResendSend.mockResolvedValueOnce({ data: null, error: { statusCode: previous, name: 'application_error' } })
      await deliverAutoReorder(n.venueId, id)
      await prisma.purchaseOrderDispatch.update({ where: { purchaseOrderId: id }, data: { nextAttemptAt: new Date(0) } })
    }
    mockResendSend.mockResolvedValueOnce({ data: null, error: { statusCode: 403, name: 'restricted_api_key' } })
    await deliverAutoReorder(n.venueId, id)
    const spend = await gastoAutomaticoDeHoy(prisma, n.venueId, new Date(Date.now() - 60_000), 'confirm')
    expect({ order: await getPurchaseOrderWithReview(n.venueId, id), spend: spend.toFixed(2) }).toMatchObject({
      order: { status: 'SENT', autoReorderReview: { state: 'FAILED', reason: 'SERVICE' } },
      spend: '1740.00',
    })
    const detail = await getPurchaseOrderWithReview(n.venueId, id)
    const rows = await listPurchaseOrders(n.venueId)
    const uncertain = { autoReorderReview: { uncertain: previous === 504 } }
    expect(detail).toMatchObject(uncertain)
    expect(rows.find(row => row.id === id)).toMatchObject(uncertain)
    if (previous !== null) expect(mockResendSend.mock.calls[1][1]).toEqual(mockResendSend.mock.calls[0][1])
  })

  it.each(['concurrent response', 'lost response'] as const)('r25-2: retries a %s and records one provider send', async firstOutcome => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    await confirmarSinPrimerEnvio(n.venueId, id, await crearGerente(n.venueId), reviewKey)
    correo.mockImplementation(sendThroughResend)
    const accepted = new Map<string, string>()
    mockResendSend.mockImplementation(async (_request, { idempotencyKey }) => {
      const resendId = accepted.get(idempotencyKey)
      if (resendId) return { data: { id: resendId }, error: null }
      accepted.set(idempotencyKey, 'qa-accepted-once')
      if (accepted.size === 1) {
        if (firstOutcome === 'lost response') throw new Error('Response lost')
        return { data: null, error: { statusCode: 409, name: 'concurrent_idempotent_requests' } }
      }
      return { data: { id: 'qa-accepted-once' }, error: null }
    })

    await deliverAutoReorder(n.venueId, id)
    expect(await getAutoReorderReview(n.venueId, id)).toMatchObject({ state: 'SENDING' })
    await prisma.purchaseOrderDispatch.update({ where: { purchaseOrderId: id }, data: { nextAttemptAt: new Date(0) } })
    await deliverAutoReorder(n.venueId, id)
    expect(await getAutoReorderReview(n.venueId, id)).toEqual({ state: 'SENT' })
    expect(mockResendSend).toHaveBeenCalledTimes(2)
    expect(mockResendSend.mock.calls[1]).toEqual(mockResendSend.mock.calls[0])
    expect(accepted.size).toBe(1)
  })

  it.each(['SENT', 'DELIVERED', 'SENDING', 'FAILED'] as const)(
    'b22: resends deliberately from %s with a fresh key and the sealed summary',
    async emailStatus => {
      const n = await negocioConDescuentoPorVolumen()
      await correr(n.venueId, configR20, reordenPremium)
      const { id, reviewKey } = await ficha(n.venueId)
      const staffId = await crearGerente(n.venueId)
      await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
      const where = { purchaseOrderId: id }
      const original = await prisma.purchaseOrderDispatch.update({ where, data: { emailStatus, uncertain: emailStatus === 'FAILED' } })
      await updatePurchaseOrderFees(n.venueId, id, { taxRate: 0.2 })
      await prisma.supplier.update({ where: { id: n.supplierId }, data: { email: 'nuevo@example.invalid' } })
      const orderBefore = await prisma.purchaseOrder.findUniqueOrThrow({ where: { id, venueId: n.venueId } })
      correo.mockImplementation(sendThroughResend)
      mockResendSend.mockResolvedValue({ data: { id: 'qa-resent' }, error: null })

      const send = (key: string) => resendAutoReorderEmail(n.venueId, id, staffId, key)
      await expect(resendAutoReorderEmail(n.venueId, id, 'viewer', randomUUID())).rejects.toMatchObject({ statusCode: 403 })
      // Quien confirmó leyó otra dirección: no sale (hz:3d4be3d8:D2).
      await expect(resendAutoReorderEmail(n.venueId, id, staffId, randomUUID(), undefined, 'viejo@example.invalid')).rejects.toMatchObject({
        code: 'RESEND_REQUEST_CHANGED',
      })
      expect(mockResendSend).not.toHaveBeenCalled()
      const key = randomUUID()
      const otherKey = randomUUID()
      await send(key)
      await send(otherKey)
      expect(mockResendSend).toHaveBeenCalledTimes(2)
      const [[mail, options], [otherMail, otherOptions]] = mockResendSend.mock.calls
      expect(options).toEqual({ idempotencyKey: key })
      expect(otherOptions).toEqual({ idempotencyKey: otherKey })
      expect(mail).toEqual(otherMail)
      expect(mail).toMatchObject({ to: 'nuevo@example.invalid', text: expect.stringContaining('Total: $1,740.00 MXN') })
      expect(mail.subject).toContain(orderBefore.orderNumber)
      expect(await prisma.purchaseOrder.findUniqueOrThrow({ where: { id, venueId: n.venueId } })).toEqual(orderBefore)
      expect(await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where })).toEqual(original)
      expect(
        await prisma.activityLog.count({
          where: { venueId: n.venueId, staffId, entityId: id, action: 'AUTO_REORDER_EMAIL_RESEND_REQUESTED' },
        }),
      ).toBe(2)

      if (emailStatus === 'SENDING') {
        await deliverAutoReorder(n.venueId, id)
        expect(mockResendSend).toHaveBeenCalledTimes(3)
        expect(mockResendSend.mock.calls[2][1]).toEqual({ idempotencyKey: (original.payload as { idempotencyKey: string }).idempotencyKey })
      }
    },
  )

  // hz:db2bd45c:D5: «Reenviar correo» pedido al asistente pasa por el catálogo REAL del MCP (vista previa → confirmar), no sólo por
  // la herramienta suelta. Antes el catálogo le quitaba su token al confirmar y el correo nunca salía.
  it('d5: el asistente reenvía el correo por el catálogo real: una vista previa y UN correo al confirmar', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { email: 'asistente@example.invalid' } })
    correo.mockImplementation(sendThroughResend)
    mockResendSend.mockResolvedValue({ data: { id: 'qa-mcp-resent' }, error: null })

    const { organizationId } = await prisma.venue.findUniqueOrThrow({ where: { id: n.venueId }, select: { organizationId: true } })
    const scope = {
      staffId,
      activeOrg: organizationId,
      allowedVenueIds: [n.venueId],
      scopes: ['mcp:read', 'mcp:write'],
      perVenueAccess: new Map([
        [
          n.venueId,
          {
            userId: staffId,
            organizationId,
            venueId: n.venueId,
            role: 'MANAGER',
            corePermissions: ['inventory:read', 'inventory:update', 'mcp:write'],
            whiteLabelEnabled: false,
            enabledFeatures: [],
            featureAccess: {},
            featureMetadata: {},
          },
        ],
      ]),
    } as unknown as McpScope
    const server = new McpServer({ name: 'd5', version: '1' })
    configureToolCatalog(server, scope, 'manual')
    registerProcurementTools(server, scope)
    const client = new Client({ name: 'd5', version: '1' })
    const [a, b] = InMemoryTransport.createLinkedPair()
    await Promise.all([server.connect(a), client.connect(b)])
    const call = async (args: Record<string, unknown>) =>
      JSON.parse(((await client.callTool({ name: 'resend_purchase_order_email', arguments: args })) as any).content[0].text)
    try {
      const preview = await call({ venueId: n.venueId, purchaseOrderId: id })
      // La dirección que enseña es la misma a la que sale abajo (hz:3d4be3d8:D2).
      expect(preview).toMatchObject({
        requiresConfirmation: true,
        previewToken: expect.any(String),
        supplierEmail: 'asistente@example.invalid',
        preview: expect.stringContaining('al correo asistente@example.invalid?'),
      })
      expect(mockResendSend).not.toHaveBeenCalled()

      const r = await call({
        venueId: n.venueId,
        purchaseOrderId: id,
        confirm: true,
        confirmationKey: preview.confirmationKey,
        previewToken: preview.previewToken,
      })
      expect(r).toMatchObject({ ok: true, emailState: 'SENT' })
      expect(mockResendSend).toHaveBeenCalledTimes(1)
      expect(mockResendSend.mock.calls[0][0]).toMatchObject({ to: 'asistente@example.invalid' })
      expect(mockResendSend.mock.calls[0][1]).toEqual({ idempotencyKey: preview.confirmationKey })
      expect(
        await prisma.activityLog.count({
          where: { venueId: n.venueId, staffId, entityId: id, action: 'AUTO_REORDER_EMAIL_RESEND_REQUESTED' },
        }),
      ).toBe(1)
    } finally {
      await client.close()
      await server.close()
    }
  })

  it.each(['lost response', 'before contacting Resend', 'double click'] as const)(
    'r31-1: the same confirmation recovers the provider result after %s',
    async scenario => {
      const n = await negocioConDescuentoPorVolumen()
      await correr(n.venueId, configR20, reordenPremium)
      const { id, reviewKey } = await ficha(n.venueId)
      const staffId = await crearGerente(n.venueId)
      await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
      const key = randomUUID()
      const accepted = new Map<string, unknown>()
      mockResendSend.mockImplementation(async (mail, { idempotencyKey }) => {
        if (accepted.has(idempotencyKey)) {
          expect(mail).toEqual(accepted.get(idempotencyKey))
        } else {
          accepted.set(idempotencyKey, mail)
          if (scenario === 'lost response') throw new Error('Resend accepted, response lost')
        }
        return { data: { id: 'qa-resent' }, error: null }
      })
      correo.mockImplementation(sendThroughResend)
      const send = () => resendAutoReorderEmail(n.venueId, id, staffId, key)
      if (scenario === 'before contacting Resend') {
        correo.mockRejectedValueOnce(new Error('Stopped before Resend'))
        await expect(send()).rejects.toThrow('Stopped before Resend')
        expect(mockResendSend).not.toHaveBeenCalled()
      } else if (scenario === 'lost response') {
        await expect(send()).resolves.toMatchObject({ state: 'FAILED', uncertain: true })
        correo.mockResolvedValueOnce({ ok: false, transient: true, notSent: true, errorCode: 'EMAIL_SERVICE_UNAVAILABLE' })
        // An attempt that cannot contact Resend does not settle the earlier lost response.
        await expect(send()).resolves.toMatchObject({ state: 'FAILED', uncertain: true })
        expect(mockResendSend).toHaveBeenCalledTimes(1)
      } else {
        await expect(Promise.all([send(), send()])).resolves.toEqual([{ state: 'SENT' }, { state: 'SENT' }])
      }
      await expect(send()).resolves.toEqual({ state: 'SENT' })
      expect([...accepted.keys()]).toEqual([key])
      expect(mockResendSend).toHaveBeenCalledTimes(scenario === 'double click' ? 3 : scenario === 'lost response' ? 2 : 1)
      expect(
        await prisma.activityLog.count({
          where: { venueId: n.venueId, staffId, entityId: id, action: 'AUTO_REORDER_EMAIL_RESEND_REQUESTED' },
        }),
      ).toBe(1)
    },
  )

  // D56 (hz:77bc0e80:D56, #7 y #16): un rechazo en el reintento no despeja el envío en duda, y el resultado queda en la bitácora.
  it('d56: a refusal on the retry keeps the first send in doubt, and each outcome is logged', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
    const key = randomUUID()
    const send = () => resendAutoReorderEmail(n.venueId, id, staffId, key)
    jest.mocked(logAction).mockClear()
    correo.mockResolvedValueOnce({ ok: false, transient: true, errorCode: 'timeout' })
    await expect(send()).resolves.toMatchObject({ state: 'FAILED', uncertain: true })
    correo.mockResolvedValueOnce({ ok: false, transient: false, statusCode: 403, errorCode: 'validation_error' })
    await expect(send()).resolves.toMatchObject({ state: 'FAILED', uncertain: true })
    await expect(send()).resolves.toEqual({ state: 'SENT' })

    const resultados = jest
      .mocked(logAction)
      .mock.calls.map(([entry]) => entry)
      .filter(entry => entry.action === 'AUTO_REORDER_EMAIL_RESEND_RESULT')
    expect(resultados).toHaveLength(3)
    expect(resultados[2]).toMatchObject({
      venueId: n.venueId,
      staffId,
      entity: 'PurchaseOrder',
      entityId: id,
      data: { confirmationKey: key, state: 'SENT' },
    })
  })

  it.each(['expired key', 'changed address'] as const)('r31-1: protects a prior attempt from %s', async change => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
    const key = randomUUID()
    const send = () => resendAutoReorderEmail(n.venueId, id, staffId, key)
    await expect(send()).resolves.toEqual({ state: 'SENT' })
    if (change === 'expired key') {
      await prisma.activityLog.updateMany({
        where: { venueId: n.venueId, entityId: id, action: 'AUTO_REORDER_EMAIL_RESEND_REQUESTED' },
        data: { createdAt: new Date(Date.now() - 24 * 60 * 60_000) },
      })
    } else {
      await prisma.supplier.update({ where: { id: n.supplierId }, data: { email: 'otro@example.invalid' } })
    }
    await expect(send()).rejects.toMatchObject({ code: change === 'expired key' ? 'RESEND_KEY_EXPIRED' : 'RESEND_REQUEST_CHANGED' })
    expect(correo).toHaveBeenCalledTimes(1)
  })

  it('r31: refuses resend if the order says SENT but already has a received quantity', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
    await prisma.purchaseOrderItem.updateMany({ where: { purchaseOrderId: id }, data: { quantityReceived: 1 } })
    await expect(getPurchaseOrderWithReview(n.venueId, id)).resolves.toMatchObject({
      autoReorderResend: { blockedReason: 'ORDER_NOT_SENT' },
    })
    await expect(resendAutoReorderEmail(n.venueId, id, staffId, randomUUID())).rejects.toMatchObject({ code: 'ORDER_NOT_SENT' })
    expect(correo).not.toHaveBeenCalled()
  })

  it('b22: stops resend when the supplier has no email or the order was cancelled', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, configR20, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    await confirmarSinPrimerEnvio(n.venueId, id, staffId, reviewKey)
    await prisma.supplier.update({ where: { id: n.supplierId }, data: { email: null } })
    await expect(resendAutoReorderEmail(n.venueId, id, staffId, randomUUID())).rejects.toMatchObject({ code: 'NO_EMAIL' })
    await cancelPurchaseOrder(n.venueId, id, 'Cancelación de prueba', staffId)
    await expect(resendAutoReorderEmail(n.venueId, id, staffId, randomUUID())).rejects.toMatchObject({ code: 'ORDER_NOT_SENT' })
    expect(correo).not.toHaveBeenCalled()
  })

  it('ignores a first rejection after the next attempt has claimed the same email', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    const staffId = await crearGerente(n.venueId)
    let firstStarted!: () => void
    let rejectFirst!: () => void
    const firstInFlight = new Promise<void>(resolve => (firstStarted = resolve))
    correo.mockImplementationOnce(async () => {
      firstStarted()
      await new Promise<void>(resolve => (rejectFirst = resolve))
      return { ok: false, transient: false, statusCode: 422, errorCode: 'validation_error' }
    })

    await confirmAutoReorder(n.venueId, id, staffId, reviewKey)
    await firstInFlight
    await prisma.purchaseOrderDispatch.update({
      where: { purchaseOrderId: id },
      data: { nextAttemptAt: new Date(Date.now() - 60_000) },
    })

    correo.mockImplementationOnce(async () => {
      rejectFirst()
      for (let i = 0; i < 12; i++) {
        await new Promise(resolve => setTimeout(resolve, 20))
        if ((await getAutoReorderReview(n.venueId, id))?.state === 'PENDING') break
      }
      return { ok: true, transient: false, resendId: 'qa-provider-accepted' }
    })
    await deliverAutoReorder(n.venueId, id)

    expect(await getAutoReorderReview(n.venueId, id)).toEqual({ state: 'SENT' })
    expect(correo).toHaveBeenCalledTimes(2)
    expect(correo.mock.calls[0][0].idempotencyKey).toBe(correo.mock.calls[1][0].idempotencyKey)
  })

  it('r19-2: records delivery separately from the email provider accepting the send', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    await confirmAutoReorder(n.venueId, id, await crearGerente(n.venueId), reviewKey)
    await esperarEnviado(n.venueId, id)
    const dispatch = await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where: { purchaseOrderId: id } })
    const data = {
      email_id: dispatch.emailId!,
      tags: { auto_reorder_order: id, auto_reorder_confirmed: String(dispatch.keyStartedAt.getTime()) },
    }
    await recordAutoReorderEmailEvent({ type: 'email.sent', data })
    expect(await getAutoReorderReview(n.venueId, id)).toEqual({ state: 'SENT' })
    await recordAutoReorderEmailEvent({ type: 'email.delivered', data })
    await recordAutoReorderEmailEvent({ type: 'email.delivered', data })
    expect(await getAutoReorderReview(n.venueId, id)).toEqual({ state: 'SENT', delivered: true })
    expect(await prisma.activityLog.count({ where: { venueId: n.venueId, entityId: id, action: 'AUTO_REORDER_EMAIL_DELIVERED' } })).toBe(1)
  })

  it.each(['Permanent', 'Transient', 'Undetermined', undefined])('r30-1: records a final bounce once (type: %s)', async type => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    await confirmAutoReorder(n.venueId, id, await crearGerente(n.venueId), reviewKey)
    await esperarEnviado(n.venueId, id)
    const dispatch = await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where: { purchaseOrderId: id } })
    const event = {
      type: 'email.bounced',
      data: {
        email_id: dispatch.emailId!,
        tags: { auto_reorder_order: id, auto_reorder_confirmed: String(dispatch.keyStartedAt.getTime()) },
        bounce: { type },
      },
    }
    const broadcastToVenue = jest.fn()
    const broadcast = jest
      .spyOn(socketManager, 'getBroadcastingService')
      .mockReturnValue({ broadcastToVenue } as unknown as BroadcastingService)
    try {
      await recordAutoReorderEmailEvent(event)
      await recordAutoReorderEmailEvent(event)
      expect(await getPurchaseOrderWithReview(n.venueId, id)).toMatchObject({
        status: 'SENT',
        autoReorderReview: { state: 'FAILED', reason: 'SERVICE', revision: 0, uncertain: false },
      })
      expect(broadcastToVenue).toHaveBeenCalledWith(n.venueId, SocketEventType.AUTO_REORDER_ORDER_UPDATED, { purchaseOrderId: id })
      expect(broadcastToVenue).toHaveBeenCalledTimes(1)
    } finally {
      broadcast.mockRestore()
    }
  })

  it('r27-2: a late bounce leaves the recorded email and received order alone', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await correr(n.venueId, { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' }, reordenPremium)
    const { id, reviewKey } = await ficha(n.venueId)
    await confirmAutoReorder(n.venueId, id, await crearGerente(n.venueId), reviewKey)
    await esperarEnviado(n.venueId, id)
    await prisma.purchaseOrder.update({ where: { id }, data: { status: 'RECEIVED' } })
    const dispatch = await prisma.purchaseOrderDispatch.findUniqueOrThrow({ where: { purchaseOrderId: id } })
    await recordAutoReorderEmailEvent({
      type: 'email.bounced',
      data: {
        email_id: dispatch.emailId!,
        tags: { auto_reorder_order: id, auto_reorder_confirmed: String(dispatch.keyStartedAt.getTime()) },
        bounce: { type: 'Permanent' },
      },
    })
    expect(await getAutoReorderReview(n.venueId, id)).toEqual({ state: 'SENT' })
    expect(await prisma.purchaseOrder.findUnique({ where: { id }, select: { status: true } })).toEqual({ status: 'RECEIVED' })
  })

  it('🔴 Codex r2 #6: dos corridas a la vez con insumos DISTINTOS no gastan dos veces el mismo tope', async () => {
    const n = await negocioConDescuentoPorVolumen({ insumos: 2 })
    // Cada insumo: 30 × $50 = $1,500 + IVA = $1,740. El tope alcanza para uno solo.
    const config = { enabled: true, dailyCapMxn: 1740, minUrgency: 'LOW' as const }
    const soloEste = (id: string): Partial<AutoReorderDeps> => ({
      ...reordenPremium,
      getReorderSuggestions: async (...args) => {
        const todo = await getReorderSuggestions(...args)
        return { ...todo, suggestions: todo.suggestions.filter(s => s.rawMaterial.id === id) }
      },
    })
    await prisma.venue.update({ where: { id: n.venueId }, data: { autoReorderConfig: config as any } })
    // Sin la fila del proceso (como dos copias del servidor): sólo el candado de Postgres las ordena. Con la fila, la segunda llamada
    // del mismo instante recibiría la MISMA corrida y la prueba no probaría nada (Codex r3 #7).
    const [a, b] = await Promise.all([
      correrReordenDeLaSucursal(n.venueId, config, soloEste(n.rawMaterialIds[0])),
      correrReordenDeLaSucursal(n.venueId, config, soloEste(n.rawMaterialIds[1])),
    ])
    expect(a.ordersCreated + b.ordersCreated).toBe(1)
    expect(a.skippedCap + b.skippedCap).toBe(1)
    const gastado = await prisma.purchaseOrder.aggregate({ where: { venueId: n.venueId }, _sum: { total: true } })
    expect(gastado._sum.total!.toNumber()).toBeLessThanOrEqual(1740)
  })

  it('r2 #3 and r3 #7: deleting a supplier after the snapshot allows a draft but prevents sending', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const result = await correr(n.venueId, configR20, {
      ...reordenPremium,
      createPurchaseOrdersFromSuggestions: async (...args) => {
        await prisma.supplier.update({ where: { id: n.supplierId }, data: { deletedAt: new Date(), active: false } })
        return createPurchaseOrdersFromSuggestions(...args)
      },
    })
    expect(result.ordersCreated).toBe(1)
    const { id, reviewKey } = await ficha(n.venueId)
    await expect(confirmAutoReorder(n.venueId, id, await crearGerente(n.venueId), reviewKey)).rejects.toThrow('debe estar activo')
    expect(correo).not.toHaveBeenCalled()
  })

  it('🔴 Codex r2 #2: guardar el ajuste espera a la corrida que está creando órdenes', async () => {
    const n = await negocioConDescuentoPorVolumen()
    let dentro!: () => void
    const yaDentro = new Promise<void>(r => (dentro = r))
    let soltar!: () => void
    const puerta = new Promise<void>(r => (soltar = r))
    const corrida = correr(
      n.venueId,
      { enabled: true, dailyCapMxn: 10_000, minUrgency: 'LOW' },
      {
        ...reordenPremium,
        createPurchaseOrdersFromSuggestions: (async (...args: Parameters<typeof createPurchaseOrdersFromSuggestions>) => {
          dentro()
          await puerta
          return createPurchaseOrdersFromSuggestions(...args)
        }) as typeof createPurchaseOrdersFromSuggestions,
      },
    )
    await yaDentro
    let guardado = false
    const guardar = setAutoReorderConfig(n.venueId, { enabled: false, dailyCapMxn: 50, minUrgency: 'LOW' }).then(() => (guardado = true))
    await new Promise(r => setTimeout(r, 400))
    expect(guardado).toBe(false) // «Configuración guardada» no llega mientras la corrida con el tope viejo sigue abierta
    soltar()
    expect((await corrida).ordersCreated).toBe(1)
    await guardar
    expect(guardado).toBe(true)
    const venue = await prisma.venue.findUniqueOrThrow({ where: { id: n.venueId }, select: { autoReorderConfig: true } })
    expect(venue.autoReorderConfig).toMatchObject({ enabled: false, dailyCapMxn: 50 })
  })

  it('shows each line to the cent, adding up to the subtotal, and rejects sending a cancelled purchase', async () => {
    const n = await negocioConDescuentoPorVolumen({ precio: '9.909833', descuento: '0', insumos: 2 })
    await correr(n.venueId, { enabled: true, dailyCapMxn: null, minUrgency: 'LOW' }, reordenPremium)
    const staffId = await crearGerente(n.venueId)
    const { id, reviewKey, review } = await ficha(n.venueId)
    // Una sola cuenta (D51): cada renglón al centavo y el subtotal es su suma. Sumando lo exacto daba $594.59 con renglones de $297.29.
    expect(review.items.map(i => i.total)).toEqual(['297.29', '297.29'])
    expect(review.subtotal).toBe('594.58')
    expect(review.total).toBe('689.71')
    await prisma.purchaseOrder.update({ where: { id }, data: { status: 'CANCELLED' } })
    await expect(confirmAutoReorder(n.venueId, id, staffId, reviewKey)).rejects.toThrow('ya no está pendiente')
    await expect(updatePurchaseOrder(n.venueId, id, { status: 'APPROVED' })).rejects.toMatchObject({ statusCode: 409 })
    const item = await prisma.purchaseOrderItem.findFirstOrThrow({ where: { purchaseOrderId: id } })
    await expect(
      updatePurchaseOrderItemStatus(n.venueId, id, item.id, { receiveStatus: 'RECEIVED', quantityReceived: 1 }, staffId),
    ).rejects.toMatchObject({ statusCode: 409 })
    await expect(receiveAllItems(n.venueId, id, {}, staffId)).rejects.toMatchObject({ statusCode: 409 })
    await expect(prisma.purchaseOrder.update({ where: { id }, data: { status: 'RECEIVED' } })).rejects.toThrow(
      'se canceló antes de enviarla',
    )
    expect(correo).not.toHaveBeenCalled()
  })

  it('r3 #2: materials replenished before the snapshot are not suggested', async () => {
    const n = await negocioConDescuentoPorVolumen()
    await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { currentStock: 40 } })
    expect(await correr(n.venueId, configR20, reordenPremium)).toMatchObject({ ordersCreated: 0, reason: 'nothing_low' })
  })

  it('preparing a draft does not block stock; later confirmation catches replenishment', async () => {
    const n = await negocioConDescuentoPorVolumen()
    const res = await correr(
      n.venueId,
      { enabled: true, dailyCapMxn: null, minUrgency: 'LOW' },
      {
        ...reordenPremium,
        createPurchaseOrdersFromSuggestions: async (...args) => {
          await prisma.rawMaterial.update({ where: { id: n.rawMaterialId }, data: { currentStock: new Decimal(40) } })
          return createPurchaseOrdersFromSuggestions(...args)
        },
      },
    )
    expect(res.ordersCreated).toBe(1)
    const staffId = await crearGerente(n.venueId)
    const { id, reviewKey } = await ficha(n.venueId)
    await expect(confirmAutoReorder(n.venueId, id, staffId, reviewKey)).rejects.toThrow('Cambió la existencia')
    expect(correo).not.toHaveBeenCalled()
  })

  it('🔴 Codex r4 #3: una orden hecha a mano por el mismo insumo justo antes de revisar las abiertas se ve, y no se pide otra', async () => {
    const n = await negocioConDescuentoPorVolumen()
    let soltarManual!: () => void
    const puerta = new Promise<void>(r => (soltarManual = r))
    let tieneFolio!: () => void
    const conFolio = new Promise<void>(r => (tieneFolio = r))
    // El COMPRADOR guarda «Crear Orden» con el mismo insumo: su alta ya tomó el folio y todavía no termina.
    const manual = crearConNumeroDeOrden(n.venueId, async (tx, orderNumber) => {
      const po = await tx.purchaseOrder.create({
        data: {
          venueId: n.venueId,
          supplierId: n.supplierId,
          orderNumber,
          status: 'DRAFT',
          orderDate: new Date(),
          subtotal: new Decimal(100),
          taxAmount: new Decimal(16),
          total: new Decimal(116),
          items: {
            create: {
              rawMaterialId: n.rawMaterialId,
              quantityOrdered: new Decimal(1),
              unit: 'KILOGRAM',
              unitPrice: new Decimal(100),
              total: new Decimal(100),
            },
          },
        },
      })
      tieneFolio()
      await puerta
      return po
    })
    await conFolio
    // Como «Ejecutar ahora»: espera hasta 3 s a que se suelte el folio. Sin eso sólo esperaba ~550 ms, y en un CI lento la orden manual
    // soltada a los 400 ms no alcanzaba a confirmar: AUTO_REORDER_BUSY.
    const corrida = correr(n.venueId, { enabled: true, dailyCapMxn: null, minUrgency: 'LOW' }, reordenPremium, 'manual')
    await new Promise(r => setTimeout(r, 400))
    soltarManual()
    await manual
    const res = await corrida
    // Antes la corrida revisaba las abiertas (la manual aún no se veía), esperaba el folio y creaba la suya: dos órdenes del insumo.
    expect(res.ordersCreated).toBe(0)
    expect(res.skippedOpenPo).toBe(1)
    expect(await prisma.purchaseOrder.count({ where: { venueId: n.venueId } })).toBe(1)
  })
})
