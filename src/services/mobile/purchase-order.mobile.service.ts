/**
 * Mobile Purchase Order Service
 *
 * Purchase order management for iOS/Android POS apps.
 * Handles creation, status updates, and stock receiving.
 */

import prisma from '../../utils/prismaClient'
import { broadcastPurchaseOrder } from '../../communication/sockets'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { anotarRecepcionEnTx, firmaDeLaRecepcion, recepcionYaHechaEnTx } from '../shared/llaveDeLaRecepcion'
import { logAction, type LogActionParams } from '../dashboard/activity-log.service'
import { applyItemReceiveStatusInTx, apartarFolio } from '../dashboard/purchaseOrder.service'
import { recalcularRecetasDeInsumosSinEsperar } from '../dashboard/costRecalculationTrigger.service'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { motivoDeRenglonDeCompraInvalido, motivoDeUnidadDelRenglon } from '../shared/renglonDeCompra'
import type { UpdatePurchaseOrderItemStatusDto } from '../../schemas/dashboard/inventory.schema'
import { Prisma, PurchaseOrderItemStatus, PurchaseOrderStatus } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

// ============================================================================
// LIST PURCHASE ORDERS
// ============================================================================

export interface ListPOFilters {
  status?: string
  dateFrom?: string
  dateTo?: string
  search?: string
}

/**
 * List purchase orders for a venue with optional filters.
 */
export async function listPurchaseOrders(venueId: string, page: number, pageSize: number, filters?: ListPOFilters) {
  const skip = (page - 1) * pageSize
  const where: any = { venueId }

  if (filters?.status) {
    const statuses = filters.status.split(',').map(s => s.trim()) as PurchaseOrderStatus[]
    where.status = { in: statuses }
  }

  if (filters?.dateFrom || filters?.dateTo) {
    where.orderDate = {}
    if (filters?.dateFrom) where.orderDate.gte = new Date(filters.dateFrom)
    if (filters?.dateTo) where.orderDate.lte = new Date(filters.dateTo + 'T23:59:59.999Z')
  }

  if (filters?.search) {
    const term = filters.search.trim()
    where.OR = [
      { orderNumber: { contains: term, mode: 'insensitive' } },
      { supplier: { name: { contains: term, mode: 'insensitive' } } },
      { notes: { contains: term, mode: 'insensitive' } },
    ]
  }

  const [orders, total] = await Promise.all([
    prisma.purchaseOrder.findMany({
      where,
      include: {
        supplier: { select: { id: true, name: true } },
        items: {
          include: {
            rawMaterial: { select: { id: true, name: true, sku: true } },
            product: { select: { id: true, name: true, sku: true } }, // renglón de mercancía de reventa
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: pageSize,
    }),
    prisma.purchaseOrder.count({ where }),
  ])

  return {
    orders: orders.map(formatPurchaseOrder),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  }
}

// ============================================================================
// GET PURCHASE ORDER DETAIL
// ============================================================================

/**
 * Get a single purchase order with full details.
 */
export async function getPurchaseOrder(poId: string, venueId: string) {
  const po = await prisma.purchaseOrder.findFirst({
    where: { id: poId, venueId },
    include: {
      supplier: true,
      items: {
        include: {
          rawMaterial: { select: { id: true, name: true, sku: true, unit: true } },
          product: { select: { id: true, name: true, sku: true, unit: true } }, // renglón de mercancía de reventa
        },
      },
    },
  })

  if (!po) {
    throw new NotFoundError('Orden de compra no encontrada')
  }

  return formatPurchaseOrder(po)
}

// ============================================================================
// CREATE PURCHASE ORDER
// ============================================================================

interface CreatePOItem {
  rawMaterialId: string
  quantity: number
  unitPrice: number // cents
  unit?: string
  notes?: string
}

interface CreatePOParams {
  venueId: string
  staffId: string
  supplierName: string
  items: CreatePOItem[]
  notes?: string
  expectedDate?: string
}

/**
 * Create a new purchase order.
 * Finds or creates the supplier by name.
 */
/**
 * Busca y, si no está, crea. Si otra petición lo creó en el mismo instante (choque de llave única), usa el suyo, como el
 * `create_or_find_by` de Rails o un `INSERT … ON CONFLICT` (D41 · T0b, Codex t0b-r8 #1).
 */
async function crearOReusar<T>(buscar: () => Promise<T | null>, crear: () => Promise<T>): Promise<T> {
  const ya = await buscar()
  if (ya) return ya
  try {
    return await crear()
  } catch (e) {
    if ((e as { code?: string })?.code !== 'P2002') throw e
    const otro = await buscar()
    if (!otro) throw e
    return otro
  }
}

export async function createPurchaseOrder(params: CreatePOParams) {
  const { venueId, staffId, supplierName, items, notes, expectedDate } = params

  if (!supplierName || !supplierName.trim()) {
    throw new BadRequestError('supplierName es requerido')
  }

  if (!items || items.length === 0) {
    throw new BadRequestError('Se requiere al menos un producto')
  }

  // D41 · T0b: esta ruta no pasa por el esquema del panel. Antes de crear proveedor, insumo u orden, con sus mismos textos.
  for (const item of items) {
    const motivo = motivoDeRenglonDeCompraInvalido(item)
    if (motivo) throw new BadRequestError(motivo)
  }

  // Resolve rawMaterialIds: if a product ID is provided, find (or, below, create) its RawMaterial.
  // D41 · T0b: se resuelve SIN escribir nada, se revisa todo y sólo después se crean proveedor, insumos y orden, para que una
  // orden rechazada no deje altas sueltas (Codex t0b-r6 #4). Sólo artículos de ESTA sucursal (r5 #4): un id de otra se ligaba
  // a la orden y, al recibir, sumaba existencias allá.
  const resueltos = await Promise.all(
    items.map(async item => {
      // Un id que no es texto sería un filtro de Prisma (Codex t0b-r7 #4): no se busca y da el 400 de «sin destino».
      if (!item.rawMaterialId || typeof item.rawMaterialId !== 'string') return { item, insumo: null, producto: null }
      const insumo = await prisma.rawMaterial.findFirst({ where: { id: item.rawMaterialId, venueId }, select: { id: true, unit: true } })
      if (insumo) return { item, insumo, producto: null }
      // It might be a Product ID — look up the product and its RawMaterial by SKU
      const producto = await prisma.product.findFirst({
        where: { id: item.rawMaterialId, venueId },
        select: { id: true, name: true, sku: true },
      })
      if (!producto) return { item, insumo: null, producto: null }
      const sku = producto.sku || `PROD-${producto.id.slice(-6)}`
      const delSku = await prisma.rawMaterial.findFirst({ where: { venueId, sku, deletedAt: null }, select: { id: true, unit: true } })
      return delSku ? { item, insumo: delSku, producto: null } : { item, insumo: null, producto: { name: producto.name, sku } }
    }),
  )

  // 🔴 Un renglón TIENE que apuntar a algo. Esta ruta no monta `validateRequest`, así
  // que la única defensa que tenía era la restricción NOT NULL de la base: si la
  // resolución de arriba no encontraba insumo, Prisma rechazaba el insert y no se
  // guardaba nada. Al volver `rawMaterialId` opcional —para permitir mercancía de
  // reventa— esa red desapareció y el renglón se habría guardado apuntando a NULL:
  // imposible de recibir, revienta el PDF y las etiquetas de TODA la orden, y mata en
  // silencio el correo al proveedor (es fire-and-forget).
  //
  // Hoy el CHECK de la base también lo impide, pero ahí el usuario recibiría un 500
  // de Postgres. Esto le dice qué renglón está mal y por qué.
  const sinDestino = resueltos.filter(r => !r.insumo && !r.producto)
  if (sinDestino.length > 0) {
    throw new BadRequestError(
      `${sinDestino.length} renglón(es) de la orden no corresponden a ningún insumo ni producto de esta sucursal. ` +
        `Revisa que los artículos existan antes de crear la orden.`,
    )
  }

  // En grados, sólo si el insumo YA resuelto está en esos mismos grados: sin conversión (r6 #3). Uno que se crea aquí nace en piezas.
  for (const r of resueltos) {
    const motivo = motivoDeUnidadDelRenglon(r.item.unit, r.insumo?.unit ?? 'PIECE')
    if (motivo) throw new BadRequestError(motivo)
  }

  // D41 · T0b (Codex t0b-r8 #1 y #3): sin transacción, como en develop: una larga hacía esperar el alta de otra orden
  // simultánea y vencía a los 5 s. Lo que falta se crea con «crearOReusar»: si otra orden lo creó en ese instante, se usa el suyo.
  const supplier = await crearOReusar(
    () => prisma.supplier.findFirst({ where: { venueId, name: supplierName.trim(), deletedAt: null } }),
    () => prisma.supplier.create({ data: { venueId, name: supplierName.trim() } }),
  )

  // Generate order number
  const orderNumber = `PO-${Date.now()}`

  const resolvedItems = await Promise.all(
    resueltos.map(async ({ item, insumo, producto }) => {
      if (insumo) return { ...item, rawMaterialId: insumo.id }
      // Se vuelve a buscar justo antes de crearlo: otra orden del mismo producto pudo crearlo mientras tanto (Codex t0b-r7 #1).
      const rm = await crearOReusar(
        () => prisma.rawMaterial.findFirst({ where: { venueId, sku: producto!.sku, deletedAt: null }, select: { id: true } }),
        () =>
          prisma.rawMaterial.create({
            data: {
              venueId,
              name: producto!.name,
              sku: producto!.sku,
              category: 'OTHER',
              currentStock: 0,
              minimumStock: 0,
              reorderPoint: 0,
              reservedStock: 0,
              costPerUnit: 0,
              avgCostPerUnit: 0,
              unit: 'PIECE',
              unitType: 'COUNT',
            },
            select: { id: true },
          }),
      )
      return { ...item, rawMaterialId: rm.id }
    }),
  )

  // Calculate totals
  let subtotal = 0
  const itemsData = resolvedItems.map(item => {
    const unitPrice = (item.unitPrice || 0) / 100 // cents to dollars
    const total = unitPrice * item.quantity
    subtotal += total

    return {
      rawMaterialId: item.rawMaterialId,
      quantityOrdered: item.quantity,
      unit: (item.unit as any) || 'PIECE',
      unitPrice,
      total,
      notes: item.notes || null,
    }
  })

  const taxRate = 0.16
  const taxAmount = subtotal * taxRate
  const total = subtotal + taxAmount

  const po = await prisma.$transaction(async tx => {
    await apartarFolio(tx, venueId)
    return tx.purchaseOrder.create({
      data: {
        venueId,
        supplierId: supplier.id,
        orderNumber,
        status: 'DRAFT',
        orderDate: new Date(),
        expectedDeliveryDate: expectedDate ? new Date(expectedDate) : null,
        subtotal: new Decimal(subtotal.toFixed(2)),
        taxAmount: new Decimal(taxAmount.toFixed(2)),
        taxRate: new Decimal(taxRate.toFixed(4)),
        total: new Decimal(total.toFixed(2)),
        createdById: staffId,
        createdBy: staffId,
        notes: notes || null,
        items: {
          create: itemsData.map(item => ({
            rawMaterialId: item.rawMaterialId,
            quantityOrdered: new Decimal(item.quantityOrdered.toString()),
            unit: item.unit as any,
            unitPrice: new Decimal(item.unitPrice.toFixed(4)),
            total: new Decimal(item.total.toFixed(2)),
            notes: item.notes,
          })),
        },
      },
      include: {
        supplier: { select: { id: true, name: true } },
        items: {
          include: {
            rawMaterial: { select: { id: true, name: true, sku: true } },
            product: { select: { id: true, name: true, sku: true } }, // renglón de mercancía de reventa
          },
        },
      },
    })
  })

  logAction({
    staffId,
    venueId,
    action: 'PURCHASE_ORDER_CREATED',
    entity: 'PurchaseOrder',
    entityId: po.id,
    data: { orderNumber, supplierName, itemCount: items.length, total, source: 'MOBILE' },
  })

  return formatPurchaseOrder(po)
}

// ============================================================================
// UPDATE STATUS
// ============================================================================

const VALID_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ['PENDING_APPROVAL', 'SENT', 'CANCELLED'],
  PENDING_APPROVAL: ['APPROVED', 'REJECTED'],
  REJECTED: ['DRAFT', 'CANCELLED'],
  APPROVED: ['SENT', 'CANCELLED'],
  SENT: ['CONFIRMED', 'SHIPPED', 'PARTIAL', 'RECEIVED', 'CANCELLED'],
  CONFIRMED: ['SHIPPED', 'PARTIAL', 'RECEIVED', 'CANCELLED'],
  SHIPPED: ['PARTIAL', 'RECEIVED', 'CANCELLED'],
  PARTIAL: ['RECEIVED', 'CANCELLED'],
}

/**
 * Update the status of a purchase order.
 */
export async function updateStatus(poId: string, venueId: string, newStatus: string, staffId: string) {
  const po = await prisma.purchaseOrder.findFirst({
    where: { id: poId, venueId },
  })

  if (!po) {
    throw new NotFoundError('Orden de compra no encontrada')
  }

  if (po.autoGenerated && po.status === 'DRAFT' && newStatus !== 'CANCELLED') {
    throw new ConflictError('Esta orden del reorden está por enviar. Ábrela en el panel de Avoqado para revisarla y enviarla al proveedor.')
  }

  const allowed = VALID_TRANSITIONS[po.status] || []
  if (!allowed.includes(newStatus)) {
    throw new BadRequestError(`No se puede cambiar de ${po.status} a ${newStatus}`)
  }

  const updateData: any = { status: newStatus as PurchaseOrderStatus }

  if (newStatus === 'APPROVED') {
    updateData.approvedBy = staffId
    updateData.approvedAt = new Date()
  } else if (newStatus === 'REJECTED') {
    updateData.rejectedBy = staffId
    updateData.rejectedAt = new Date()
  }

  const updated = await prisma.$transaction(async tx => {
    if (po.status === 'REJECTED' && newStatus === 'DRAFT') await apartarFolio(tx, venueId)
    return tx.purchaseOrder.update({
      where: { id: poId, venueId, status: po.status },
      data: updateData,
      include: {
        supplier: { select: { id: true, name: true } },
        items: {
          include: {
            rawMaterial: { select: { id: true, name: true, sku: true } },
            product: { select: { id: true, name: true, sku: true } }, // renglón de mercancía de reventa
          },
        },
      },
    })
  })

  logAction({
    staffId,
    venueId,
    action: 'PURCHASE_ORDER_STATUS_UPDATED',
    entity: 'PurchaseOrder',
    entityId: po.id,
    data: { from: po.status, to: newStatus, source: 'MOBILE' },
  })

  if (updated.autoGenerated) broadcastPurchaseOrder(venueId, poId)
  return formatPurchaseOrder(updated)
}

// ============================================================================
// RECEIVE STOCK
// ============================================================================

interface ReceiveItem {
  itemId: string // PurchaseOrderItem ID
  receivedQuantity: number
}

/**
 * Receive stock for a purchase order.
 *
 * Delegates each item to applyItemReceiveStatusInTx — the same receive
 * state-machine used by the dashboard — inside ONE transaction, so every
 * received item gets its FIFO StockBatch, the quantity is converted from the
 * PO unit to the raw material's storage unit, currentStock and the PURCHASE
 * movement commit atomically, and over-receiving beyond quantityOrdered is
 * rejected.
 */
export async function receiveStock(
  poId: string,
  venueId: string,
  items: ReceiveItem[],
  staffId: string,
  llave?: string,
  opciones: { permitirBorrador?: boolean } = {},
) {
  const po = await prisma.purchaseOrder.findFirst({
    where: { id: poId, venueId },
    include: {
      items: {
        include: {
          rawMaterial: true,
          product: true, // renglón de mercancía de reventa
        },
      },
    },
  })

  if (!po) {
    throw new NotFoundError('Orden de compra no encontrada')
  }

  const validStatuses: string[] = ['SENT', 'CONFIRMED', 'SHIPPED', 'PARTIAL', 'APPROVED']
  // El panel recibe también sobre un borrador, como siempre lo hizo con su PUT (hz:a66e7173:D14, Codex r4 #4); la tablet no.
  if (opciones.permitirBorrador) validStatuses.push('DRAFT')
  // Con número de envío el estado se revisa DESPUÉS de la constancia, con la orden bloqueada: un reintento de algo que ya entró
  // contesta «ya entró» aunque la orden ya diga «Recibida» (2a v11).
  if (!llave && !validStatuses.includes(po.status)) {
    throw new BadRequestError(`No se puede recibir stock en estado ${po.status}`)
  }

  // Mobile sends DELTAS (quantity received in this scan); the shared
  // state-machine takes the ABSOLUTE accumulated target, so convert first.
  // Repite sola la transacción entera si choca en un bloqueo mutuo con una venta (40P01, hz:a66e7173:D1). La bitácora nace en
  // cada intento y sale en su retorno: se escribe sólo la del intento que se confirmó entero (Codex D14 r6).
  // Con número de envío sólo cuentan los renglones con id y cantidad > 0 (los demás se saltan, como hoy), y un renglón repetido se
  // rechaza: su meta no se puede comparar con lo recibido bajo el candado (Codex código r1 #2 y #4).
  const enviados = llave ? items.filter(i => typeof i.itemId === 'string' && i.itemId && i.receivedQuantity > 0).map(i => i.itemId) : []
  const repetido = new Set(enviados).size !== enviados.length
  // Con número de envío, a lo más 3 decimales EXACTOS (los de «Ya recibidos»): así cada cantidad que mueve inventario también sube
  // «Ya recibidos» y «subió» se decide sólo con eso (Codex código r1-r5: la familia de las fracciones). Se cuentan con Decimal, no con
  // una tolerancia de flotante (r5 #4). La tablet manda enteros; el panel, kilos. Sin número, todo como hoy.
  if (llave && items.some(i => i.receivedQuantity > 0 && new Prisma.Decimal(i.receivedQuantity).decimalPlaces() > 3)) {
    throw new BadRequestError('La cantidad recibida lleva a lo más 3 decimales.')
  }
  const firma = llave ? firmaDeLaRecepcion(items) : ''
  const { asientos, insumos, yaRegistrada, autoOrderChanged } = await withDeadlockRetry(
    async tx => {
      const asientos: LogActionParams[] = []
      const insumos = new Set<string>()
      // 🔴 La orden se bloquea y su estado se revisa otra vez (hz:a66e7173:D1): si «No recibido» la canceló mientras este escaneo
      // esperaba, la mercancía no se mete sobre una orden cancelada. La meta (lo de antes + este escaneo) sigue saliendo de la
      // lectura de arriba A PROPÓSITO (2a v11, r6 #1): leerla bajo el candado sumaría dos veces las mismas cajas de dos tablets.
      // El reintento de UNA tablet lo frena el número de envío (`Idempotency-Key`); sin número, todo queda como hoy.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${poId} AND "venueId" = ${venueId} FOR UPDATE`)
      if (llave && (await recepcionYaHechaEnTx(tx, venueId, poId, llave, firma))) {
        return { asientos, insumos, yaRegistrada: true, autoOrderChanged: false }
      }
      // El renglón repetido se rechaza DESPUÉS de la constancia: si el número ya entró, su firma es otra y contesta 409 (r3 #2).
      if (repetido) throw new BadRequestError('Un renglón viene repetido en la recepción. Vuelve a abrir la orden.')
      const vigente = await tx.purchaseOrder.findFirst({ where: { id: poId, venueId }, select: { status: true } })
      if (!vigente || !validStatuses.includes(vigente.status)) {
        throw new BadRequestError(`No se puede recibir stock en estado ${vigente?.status ?? 'desconocido'}`)
      }
      // Con número de envío, lo recibido de cada renglón se lee bajo el candado: un renglón que ya no es de la orden detiene todo
      // (sin constancia), y ningún renglón baja (2a v11, r8 #3: la meta sale de la lectura de antes y otra recepción pudo subirlo).
      const bajoCandado = new Map<string, Prisma.Decimal>()
      if (llave) {
        const filas = await tx.purchaseOrderItem.findMany({
          where: { purchaseOrderId: poId, id: { in: enviados } },
          select: { id: true, quantityReceived: true },
          take: enviados.length,
        })
        filas.forEach(f => bajoCandado.set(f.id, new Prisma.Decimal(f.quantityReceived)))
        if (enviados.some(id => !bajoCandado.has(id) || !po.items.some(i => i.id === id))) {
          throw new ConflictError('La orden cambió. Vuelve a abrirla.', 'RECEIVE_ORDER_CHANGED')
        }
      }
      for (const receiveItem of items) {
        const poItem = po.items.find(i => i.id === receiveItem.itemId)
        if (!poItem) continue
        if (!(receiveItem.receivedQuantity > 0)) continue

        // Con Decimal (hz:a66e7173:D14, Codex r3 #3): en flotante 0.6 + 1.1 = 1.7000000000000002 y completar un renglón de 1.7 se rechazaba.
        const meta = new Prisma.Decimal(poItem.quantityReceived).plus(receiveItem.receivedQuantity)
        const targetQty = meta.toNumber()
        if (meta.greaterThan(poItem.quantityOrdered)) {
          throw new BadRequestError(
            `No se puede recibir ${receiveItem.receivedQuantity} ${poItem.unit} de "${poItem.rawMaterial?.name ?? poItem.product?.name ?? 'el artículo'}": ` +
              `excede la cantidad ordenada (${Number(poItem.quantityOrdered)} ${poItem.unit}).`,
          )
        }
        if (llave) {
          if (meta.lessThanOrEqualTo(bajoCandado.get(poItem.id)!)) continue
        }

        await applyItemReceiveStatusInTx(
          tx,
          venueId,
          poId,
          poItem.id,
          {
            receiveStatus: PurchaseOrderItemStatus.RECEIVED,
            quantityReceived: targetQty,
          } as UpdatePurchaseOrderItemStatusDto,
          staffId,
          asientos,
          insumos,
        )
      }

      // El estado de la orden se calcula aquí, con la orden bloqueada desde arriba (Codex r4 #2, hz:a66e7173:D1). Después del
      // commit, un «Dañado» guardado en el DASHBOARD en medio quedaba pisado con «Recibida» calculada de una lectura vieja.
      const updatedPO = await tx.purchaseOrder.findFirst({
        where: { id: poId },
        include: { items: true },
      })

      let autoOrderChanged = false
      if (updatedPO) {
        // Un renglón marcado «Dañado» o «No se tramitará» ya está resuelto (hz:a66e7173:D14, Codex r4 #1): sin esto, recibir el
        // resto de la orden la dejaba «Recibida parcialmente» para siempre.
        const resuelto = (item: (typeof updatedPO.items)[number]) =>
          item.receiveStatus === PurchaseOrderItemStatus.DAMAGED ||
          item.receiveStatus === PurchaseOrderItemStatus.NOT_PROCESSED ||
          Number(item.quantityReceived) >= Number(item.quantityOrdered)
        const allReceived = updatedPO.items.every(resuelto)
        const someReceived = updatedPO.items.some(item => Number(item.quantityReceived) > 0)

        let newStatus: PurchaseOrderStatus = updatedPO.status
        if (allReceived) {
          newStatus = 'RECEIVED'
        } else if (someReceived) {
          newStatus = 'PARTIAL'
        }

        // Quién recibió: la PRIMERA recepción, como el PUT del panel; quien completa días después no la borra (hz:a66e7173:D14,
        // Codex r5 #8). Antes sólo se sellaba al completar, y con el nombre de quien completaba.
        const sello =
          (newStatus === 'RECEIVED' || newStatus === 'PARTIAL') && !updatedPO.receivedBy && staffId
            ? { receivedBy: staffId, receivedDate: updatedPO.receivedDate ?? new Date() }
            : {}
        if (newStatus !== updatedPO.status || Object.keys(sello).length) {
          await tx.purchaseOrder.update({
            where: { id: poId },
            data: { status: newStatus, ...sello },
          })
        }
        autoOrderChanged = updatedPO.autoGenerated && newStatus !== updatedPO.status
      }
      // La constancia sólo si algún renglón subió (r7 #1, r8 #4): si nada se movió, su reintento se porta como hoy.
      // «Subió» lo dice la base, no un cálculo aparte (Codex código r1 #1, r2 #1 y #2: el núcleo redondea a 3 decimales y
      // convierte unidades): se relee lo recibido de los renglones enviados y se compara con lo leído bajo el candado.
      if (llave) {
        const despues = await tx.purchaseOrderItem.findMany({
          where: { purchaseOrderId: poId, id: { in: enviados } },
          select: { id: true, quantityReceived: true },
          take: enviados.length,
        })
        if (despues.some(f => bajoCandado.has(f.id) && new Prisma.Decimal(f.quantityReceived).greaterThan(bajoCandado.get(f.id)!))) {
          await anotarRecepcionEnTx(tx, venueId, poId, llave, firma)
        }
      }
      return { asientos, insumos, yaRegistrada: false, autoOrderChanged }
    },
    { etiqueta: 'receiveStock' },
  )
  if (yaRegistrada) return { ...(await getPurchaseOrder(poId, venueId)), recepcionYaRegistrada: true }
  if (autoOrderChanged) broadcastPurchaseOrder(venueId, poId)
  asientos.forEach(asiento => void logAction(asiento))
  // Las recetas de los insumos cuyo costo movió la recepción, después del commit (hz:a66e7173:D10).
  recalcularRecetasDeInsumosSinEsperar(venueId, [...insumos])

  logAction({
    staffId,
    venueId,
    action: 'PURCHASE_ORDER_RECEIVED',
    entity: 'PurchaseOrder',
    entityId: po.id,
    data: {
      itemsReceived: items.length,
      source: 'MOBILE',
    },
  })

  // Return updated PO
  return getPurchaseOrder(poId, venueId)
}

// ============================================================================
// HELPERS
// ============================================================================

/**
 * Format a Prisma PurchaseOrder for the mobile API response.
 *
 * BUG FIX (Bug 3): The Android client expects item fields named
 *   { productId, productName, sku, orderedQuantity, receivedQuantity, unitCost }
 * while the internal database uses the raw-material terminology
 *   { rawMaterialId, rawMaterialName, rawMaterialSku, quantityOrdered, quantityReceived, unitPrice }.
 *
 * To maintain backward compatibility with existing clients (e.g. iOS) while
 * also satisfying the Android client's expectations, each item includes BOTH
 * sets of field names. The mobile app's Kotlin models use @SerialName to map
 * the legacy names onto its internal fields (see PurchaseOrderModels.kt), and
 * the added aliases give us flexibility if/when Android switches to reading
 * the new names directly.
 */
function formatPurchaseOrder(po: any) {
  return {
    id: po.id,
    venueId: po.venueId,
    orderNumber: po.orderNumber,
    supplierName: po.supplier?.name || '',
    status: po.status,
    orderDate: po.orderDate.toISOString(),
    expectedDeliveryDate: po.expectedDeliveryDate ? po.expectedDeliveryDate.toISOString() : null,
    // Alias for Android client which reads `expectedDate`
    expectedDate: po.expectedDeliveryDate ? po.expectedDeliveryDate.toISOString() : null,
    receivedDate: po.receivedDate ? po.receivedDate.toISOString() : null,
    supplier: po.supplier
      ? {
          id: po.supplier.id,
          name: po.supplier.name,
        }
      : null,
    subtotal: Math.round(Number(po.subtotal) * 100),
    taxAmount: Math.round(Number(po.taxAmount) * 100),
    total: Math.round(Number(po.total) * 100),
    notes: po.notes,
    createdBy: po.createdBy,
    createdByName: '',
    items: po.items
      ? po.items.map((item: any) => {
          const unitPriceCents = Math.round(Number(item.unitPrice) * 100)
          const totalCents = Math.round(Number(item.total) * 100)
          const quantityOrdered = Number(item.quantityOrdered)
          const quantityReceived = Number(item.quantityReceived)

          return {
            id: item.id,
            // Legacy/internal field names (preserved for iOS and backward compatibility)
            rawMaterialId: item.rawMaterialId,
            // Un renglón puede ser mercancía de reventa (`product`) en vez de insumo.
            // Sin el respaldo, iOS y Android pintan un renglón SIN NOMBRE y sin id con
            // el que casarlo al escanear. Los campos NO cambian de forma ni
            // desaparecen: sólo dejan de venir en null cuando la línea es de producto.
            rawMaterialName: item.rawMaterial?.name ?? item.product?.name ?? null,
            rawMaterialSku: item.rawMaterial?.sku ?? item.product?.sku ?? null,
            quantityOrdered,
            quantityReceived,
            unitPrice: unitPriceCents,
            // New field aliases expected by the Android client
            productId: item.productId ?? item.rawMaterialId,
            productName: item.rawMaterial?.name ?? item.product?.name ?? null,
            sku: item.rawMaterial?.sku ?? item.product?.sku ?? null,
            // Qué tipo de renglón es, para que el cliente no tenga que adivinar por
            // cuál de los dos ids vino. Campo NUEVO y opcional: los clientes viejos
            // simplemente lo ignoran.
            itemKind: item.productId ? 'PRODUCT' : 'RAW_MATERIAL',
            orderedQuantity: quantityOrdered,
            receivedQuantity: quantityReceived,
            // `unitCost` is expressed in decimal currency (not cents) to match
            // the Android `CreatePOItemRequest.unitCost: Double` contract.
            unitCost: Number(item.unitPrice),
            // Also expose the purchase-order-item id under the Android name
            purchaseOrderItemId: item.id,
            unit: item.unit,
            total: totalCents,
            receiveStatus: item.receiveStatus,
            notes: item.notes,
          }
        })
      : [],
    createdAt: po.createdAt.toISOString(),
    updatedAt: po.updatedAt.toISOString(),
  }
}
