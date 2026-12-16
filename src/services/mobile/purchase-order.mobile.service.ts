/**
 * Mobile Purchase Order Service
 *
 * Purchase order management for iOS/Android POS apps.
 * Handles creation, status updates, and stock receiving.
 */

import prisma from '../../utils/prismaClient'
import { broadcastPurchaseOrder } from '../../communication/sockets'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import {
  anotarRecepcionEnTx,
  firmaDeLaRecepcion,
  ordenCambio,
  recepcionYaHechaEnTx,
  renglonCerradoSinMercancia,
} from '../shared/llaveDeLaRecepcion'
import { revisarPesadas, type Pesada } from '../shared/pesadaDeRecepcion'
import { logAction, type LogActionParams } from '../dashboard/activity-log.service'
import {
  applyItemReceiveStatusInTx,
  apartarFolio,
  importeDelRenglon,
  updatePurchaseOrderStatusBasedOnItems,
  yaEntroMercanciaEnTx,
  exigirSinMercanciaParaCancelar,
} from '../dashboard/purchaseOrder.service'
import { recalcularRecetasDeInsumosSinEsperar } from '../dashboard/costRecalculationTrigger.service'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { cantidadDelInventario, rechazarSiExcedeLaPrecision } from '../inventory/precisionDelInventario'
import { calcularTotalesPorRenglon } from '../shared/purchaseOrderAmounts'
import { ivaDeCompraDe, ivaDeCompraDelProducto } from '../shared/ivaDeCompra'
import { motivoDeRenglonDeCompraInvalido, motivoDeUnidadDelRenglon } from '../shared/renglonDeCompra'
import type { UpdatePurchaseOrderItemStatusDto } from '../../schemas/dashboard/inventory.schema'
import { Prisma, PurchaseOrderItemStatus, PurchaseOrderStatus } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { modoDeLotesEnTx, repetirSiCambioElModo } from '../inventory/modoDeLotes'

// Sin orden, Postgres devuelve al final el renglón recién actualizado y quien recibe tecleando por posición se equivoca de
// producto (hz:8a5afd58:D3). El id es cuid: orden de captura, el mismo que usa el panel.
const ORDEN_DE_LOS_RENGLONES = { id: 'asc' } as const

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
          orderBy: ORDEN_DE_LOS_RENGLONES,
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
        orderBy: ORDEN_DE_LOS_RENGLONES,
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
      const insumo = await prisma.rawMaterial.findFirst({
        where: { id: item.rawMaterialId, venueId, deletedAt: null }, // uno borrado cae al 400 de «sin destino», antes de escribir nada
        select: { id: true, unit: true },
      })
      if (insumo) return { item, insumo, producto: null }
      // It might be a Product ID — look up the product and its RawMaterial by SKU
      const producto = await prisma.product.findFirst({
        where: { id: item.rawMaterialId, venueId },
        select: { id: true, name: true, sku: true, ivaTratamiento: true },
      })
      if (!producto) return { item, insumo: null, producto: null }
      const sku = producto.sku || `PROD-${producto.id.slice(-6)}`
      const delSku = await prisma.rawMaterial.findFirst({ where: { venueId, sku, deletedAt: null }, select: { id: true, unit: true } })
      return delSku
        ? { item, insumo: delSku, producto: null }
        : { item, insumo: null, producto: { name: producto.name, sku, ivaTratamiento: producto.ivaTratamiento } }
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
        `Revisa que los productos o insumos existan antes de crear la orden.`,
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
        async () => {
          const creado = await prisma.rawMaterial.create({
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
              // D8: la sombra nace con el IVA de venta de su producto, traducido. Una que ya existía conserva el suyo.
              ivaCompra: ivaDeCompraDelProducto(producto!.ivaTratamiento),
            },
            select: { id: true, ivaCompra: true },
          })
          // Sólo cuando se creó aquí (no al reusar la de otra orden): la bitácora del dueño ve el alta y con qué IVA nació (D8, S2).
          void logAction({
            venueId,
            staffId,
            action: 'RAW_MATERIAL_CREATED',
            entity: 'RawMaterial',
            entityId: creado.id,
            data: { name: producto!.name, ivaCompra: creado.ivaCompra, source: 'mobile-purchase-order' },
          })
          return creado
        },
      )
      return { ...item, rawMaterialId: rm.id }
    }),
  )

  // Calculate totals — con la fórmula del panel (D51, Codex r3 #2): cada renglón con su cantidad y su precio como los guarda su
  // columna, y el total como suma de partes al centavo. Con la cantidad tal como llegó (1.00049 kg × $500) el subtotal decía $500.25
  // y los renglones guardados daban $500.00.
  const itemsData = resolvedItems.map(item => {
    const quantityOrdered = new Decimal(item.quantity).toDecimalPlaces(3, Decimal.ROUND_HALF_UP)
    const unitPrice = new Decimal(item.unitPrice || 0).div(100).toDecimalPlaces(4, Decimal.ROUND_HALF_UP) // centavos → pesos
    return {
      rawMaterialId: item.rawMaterialId,
      quantityOrdered,
      unit: (item.unit as any) || 'PIECE',
      unitPrice,
      total: importeDelRenglon({ unitPrice, quantityOrdered }),
      notes: item.notes || null,
    }
  })

  // D8: la tablet no elige impuestos. Cada renglón toma el IVA de compra del insumo al que apunta (una sombra recién creada ya
  // lleva el suyo) y la orden se cuenta por renglón; la tasa de cabecera es la derivada, para los lectores viejos.
  const ivas = await ivaDeCompraDe(
    prisma,
    venueId,
    itemsData.map(item => ({ rawMaterialId: item.rawMaterialId })),
  )
  const totales = calcularTotalesPorRenglon(
    itemsData.map((item, i) => ({ ...item, ivaCompra: ivas[i] })),
    0,
  )
  const total = totales.totalAmount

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
        subtotal: totales.subtotal,
        taxAmount: totales.taxAmount,
        taxRate: totales.taxRate,
        total,
        createdById: staffId,
        createdBy: staffId,
        notes: notes || null,
        items: {
          create: itemsData.map((item, i) => ({
            rawMaterialId: item.rawMaterialId,
            quantityOrdered: item.quantityOrdered,
            unit: item.unit as any,
            unitPrice: item.unitPrice,
            total: item.total.toDecimalPlaces(2, Decimal.ROUND_HALF_UP),
            ivaCompra: ivas[i],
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
    data: { orderNumber, supplierName, itemCount: items.length, total: total.toNumber(), source: 'MOBILE' },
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

  // `from` es el estado con que se escribe: el leído al empezar, o el de ahora si una cancelación lo releyó bajo el candado (Codex r4
  // #7); la bitácora dice ése, no el leído al empezar (Codex r5 #5).
  const { updated, from } = await prisma.$transaction(async tx => {
    let estadoEsperado = po.status
    if (po.status === 'REJECTED' && newStatus === 'DRAFT') await apartarFolio(tx, venueId)
    // Cancelar una orden que ya recibió mercancía: el mismo candado que el panel (hz:5e629f81:D1), con la orden bloqueada.
    if (newStatus === 'CANCELLED') {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${poId} AND "venueId" = ${venueId} FOR UPDATE`)
      // Con la orden bloqueada se decide con su estado de ahora: si otra persona la recibió o la cerró mientras tanto, la respuesta es
      // la misma que si la petición hubiera llegado después (Codex r3 #11).
      const vigente = await tx.purchaseOrder.findFirst({ where: { id: poId, venueId }, select: { status: true } })
      if (vigente && vigente.status !== po.status && !(VALID_TRANSITIONS[vigente.status] || []).includes(newStatus)) {
        throw new BadRequestError(`No se puede cambiar de ${vigente.status} a ${newStatus}`)
      }
      if (vigente) estadoEsperado = vigente.status
      await exigirSinMercanciaParaCancelar(tx, poId)
    }
    const escrita = await tx.purchaseOrder.update({
      where: { id: poId, venueId, status: estadoEsperado },
      data: updateData,
      include: {
        supplier: { select: { id: true, name: true } },
        items: {
          orderBy: ORDEN_DE_LOS_RENGLONES,
          include: {
            rawMaterial: { select: { id: true, name: true, sku: true } },
            product: { select: { id: true, name: true, sku: true } }, // renglón de mercancía de reventa
          },
        },
      },
    })
    return { updated: escrita, from: estadoEsperado }
  })

  logAction({
    staffId,
    venueId,
    action: 'PURCHASE_ORDER_STATUS_UPDATED',
    entity: 'PurchaseOrder',
    entityId: po.id,
    data: { from, to: newStatus, source: 'MOBILE' },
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
  // «Ya recibidos» que vio quien capturó (hz:b269897f:D1, dirección 1). Sin él, se compara con la lectura de antes del candado.
  quantityReceivedBefore?: number | null
  // «Pesar en báscula» (CEDIS, hz:8c61d087:D1): una por captura, con lo que marcó la báscula, el cartón y la nota. Opcional; sin
  // ellas, todo como hoy.
  pesadas?: Pesada[] | null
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
export function receiveStock(...a: Parameters<typeof recibirUnaVez>): ReturnType<typeof recibirUnaVez> {
  return repetirSiCambioElModo(() => recibirUnaVez(...a))
}

async function recibirUnaVez(
  poId: string,
  venueId: string,
  items: ReceiveItem[],
  staffId: string,
  llave?: string,
  opciones: { permitirBorrador?: boolean; confirmarRepetida?: boolean } = {},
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
  // Renglones con id y cantidad > 0 (los demás se saltan, como hoy), y lo que vio quien capturó cada uno (hz:b269897f:D1).
  const enviado = (i: ReceiveItem) => typeof i.itemId === 'string' && !!i.itemId && i.receivedQuantity > 0
  const enviados = items.filter(enviado).map(i => i.itemId)
  const loQueVio = new Map(
    items.filter(i => enviado(i) && i.quantityReceivedBefore != null).map(i => [i.itemId, i.quantityReceivedBefore!]),
  )
  // Con número de envío o con lo que vio, el estado se revisa DESPUÉS de la constancia y del cruce, con la orden bloqueada: un
  // reintento de algo que ya entró contesta «ya entró» aunque la orden ya diga «Recibida» (2a v11), y un cruce de un renglón con
  // «vi» siempre sale 409. Sin ninguno de los dos, todo como `develop` (Codex r5 #1).
  const conPrecondicion = Boolean(llave) || loQueVio.size > 0
  if (!conPrecondicion && !validStatuses.includes(po.status)) {
    throw new BadRequestError(`No se puede recibir stock en estado ${po.status}`)
  }

  // Mobile sends DELTAS (quantity received in this scan); the shared
  // state-machine takes the ABSOLUTE accumulated target, so convert first.
  // Repite sola la transacción entera si choca en un bloqueo mutuo con una venta (40P01, hz:a66e7173:D1). La bitácora nace en
  // cada intento y sale en su retorno: se escribe sólo la del intento que se confirmó entero (Codex D14 r6).
  // Con número de envío o con lo que vio, un renglón repetido se rechaza: su meta no se puede comparar con lo recibido bajo el
  // candado y la segunda copia pisaría a la primera (Codex código r1 #2 y #4).
  const repetido = conPrecondicion && new Set(enviados).size !== enviados.length
  // Con número de envío, a lo más 3 decimales EXACTOS (los de «Ya recibidos»): así cada cantidad que mueve inventario también sube
  // «Ya recibidos» y «subió» se decide sólo con eso (Codex código r1-r5: la familia de las fracciones). Se cuentan con Decimal, no con
  // una tolerancia de flotante (r5 #4). La tablet manda enteros; el panel, kilos. Sin número, todo como hoy.
  // También con «vi» sin número (Codex r7 #8).
  if (conPrecondicion && items.some(i => i.receivedQuantity > 0 && new Prisma.Decimal(i.receivedQuantity).decimalPlaces() > 3)) {
    throw new BadRequestError('La cantidad recibida lleva a lo más 3 decimales.')
  }
  // Las pesadas se revisan antes de escribir nada: lo que entra de cada una, sumado, tiene que ser lo que se recibe, en un renglón
  // comprado por peso.
  const pesadas = items
    .filter(i => enviado(i) && i.pesadas != null)
    .flatMap(i => {
      const renglon = po.items.find(r => r.id === i.itemId)
      // Con número de envío, un renglón que ya no es de la orden lo decide la constancia (si ya entró, «ya registrada») y si no, el
      // «La orden cambió» de abajo: no un 404 antes de mirarla (Codex r5 #7).
      if (!renglon && llave) return []
      if (!renglon) throw new NotFoundError('Renglón de la orden no encontrado')
      // En cajas, el peso se liga a ESTA entrega: las cajas tienen que contarse sobre lo que vio quien pesó (el panel lo manda).
      if (renglon.presentationFactor && i.quantityReceivedBefore == null) {
        throw new BadRequestError('Para recibir pesando un renglón en cajas, vuelve a abrir la orden y pesa otra vez.')
      }
      return [revisarPesadas(renglon, i.receivedQuantity, i.pesadas)]
    })
  // Lo que pesó cada renglón en cajas (v4.1): el lote nace con esos kilos, no con cajas × factor.
  const pesoDe = new Map(pesadas.flatMap(p => ('peso' in p && p.peso ? [[p.itemId, { cajas: p.cajas, peso: p.peso }] as const] : [])))
  const firma = llave ? firmaDeLaRecepcion(items) : ''
  // Lotes con importe (hz:77bc0e80:D41): con este modo se revisan los decimales ANTES de abrir la transacción, que lo compara con el suyo:
  // si ya es otro, no escribe nada y se empieza de nuevo.
  const { prendido: revisarDecimales } = await modoDeLotesEnTx(prisma)
  // T10, prendido: sin número de envío ni «vi», más de 3 decimales se rechaza antes de la transacción (con ellos ya se rechazaba).
  if (!conPrecondicion) {
    for (const i of items.filter(enviado)) {
      rechazarSiExcedeLaPrecision(revisarDecimales, i.receivedQuantity, po.items.find(r => r.id === i.itemId)?.rawMaterial?.name)
    }
    // Prendido, lo validado es lo que se suma, se compara con lo ordenado y se recibe: 3 decimales (Codex r2 #1). Apagado, lo de hoy.
    items = items.map(i => (enviado(i) ? { ...i, receivedQuantity: cantidadDelInventario(revisarDecimales, i.receivedQuantity) } : i))
  }
  const { asientos, insumos, yaRegistrada, autoOrderChanged } = await withDeadlockRetry(
    async tx => {
      const asientos: LogActionParams[] = []
      const insumos = new Set<string>()
      // Lotes con importe (hz:77bc0e80:D41): UNA lectura del modo por intento, para todos los renglones.
      const { prendido: lotesConImporte } = await modoDeLotesEnTx(tx, revisarDecimales)
      // 🔴 La orden se bloquea y su estado se revisa otra vez (hz:a66e7173:D1): si «No recibido» la canceló mientras este escaneo
      // esperaba, la mercancía no se mete sobre una orden cancelada. El reintento de UNA tablet lo frena el número de envío
      // (`Idempotency-Key`).
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${poId} AND "venueId" = ${venueId} FOR UPDATE`)
      if (llave && (await recepcionYaHechaEnTx(tx, venueId, poId, llave, firma))) {
        return { asientos, insumos, yaRegistrada: true, autoOrderChanged: false }
      }
      // El renglón repetido se rechaza DESPUÉS de la constancia (si el número ya entró, su firma es otra y contesta 409, r3 #2) y
      // ANTES del cruce.
      if (repetido) throw new BadRequestError('Un renglón viene repetido en la recepción. Vuelve a abrir la orden.')
      // Con número de envío o con lo que vio, lo recibido de cada renglón se lee bajo el candado.
      const bajoCandado = new Map<string, Prisma.Decimal>()
      const cerrados = new Set<string>()
      // Renglones a los que alguien ya les cerró lo que faltaba (hz:5e629f81:D1), con lo pedido que les quedó.
      const yaCerrados = new Map<string, Prisma.Decimal>()
      const ultimas = new Map<string, { at: Date; cantidad: Prisma.Decimal }>()
      // También sin «vi»: la última entrega de cada renglón decide «¿Son otras?» (los renglones sin «vi» no preguntan, como `develop`).
      if (enviados.length) {
        const filas = await tx.purchaseOrderItem.findMany({
          where: { purchaseOrderId: poId, id: { in: enviados } },
          select: {
            id: true,
            quantityReceived: true,
            receiveStatus: true,
            lastReceiptAt: true,
            lastReceiptQuantity: true,
            quantityOrdered: true,
            quantityOrderedOriginal: true,
          },
          take: enviados.length,
        })
        filas.forEach(f => {
          bajoCandado.set(f.id, new Prisma.Decimal(f.quantityReceived))
          if (f.quantityOrderedOriginal != null) yaCerrados.set(f.id, new Prisma.Decimal(f.quantityOrdered))
          if (renglonCerradoSinMercancia(f)) cerrados.add(f.id)
          if (f.lastReceiptAt && f.lastReceiptQuantity) ultimas.set(f.id, { at: f.lastReceiptAt, cantidad: f.lastReceiptQuantity })
        })
      }
      // Lo que se manda a un renglón al que ya le cerraron lo que faltaba no cabe: «La orden cambió» (la tablet 2.25.70+ suelta su
      // envío en duda y recarga), con o sin «vi». Va justo después de la constancia (un envío que sí entró antes del cierre contesta
      // «ya entró») y ANTES del cruce, del estado (con todo cerrado la orden ya dice «Recibida») y de «¿Son otras?», que con la misma
      // cantidad preguntaría por algo que ya no puede entrar (hz:5e629f81:D1, Codex r1 #2 y r2 #1).
      if (
        items.some(i => {
          const pedido = enviado(i) ? yaCerrados.get(i.itemId) : undefined
          return pedido && bajoCandado.get(i.itemId)!.plus(i.receivedQuantity).greaterThan(pedido)
        })
      ) {
        throw ordenCambio()
      }
      // Sólo «vi» decide un cruce (dirección 1, como `changeFromQuantity` de Shopify): si otra recepción movió un renglón desde que
      // quien captura vio «Ya recibidos», «La orden cambió» sin escribir nada y sin constancia (una copia atrasada trae el mismo «vi»
      // y vuelve a chocar sola). Va antes que el estado: si la otra recepción cerró la orden, también es «La orden cambió» (Codex r1
      // #4). Un renglón sin «vi» se porta como `develop` (Codex r5 #1).
      // Un renglón «Dañado» / «No se tramitará» sin mercancía no se recibe con «vi»: ninguna pantalla lo ofrece, así que quien lo manda lo
      // vio abierto y otra persona lo cerró (Codex r14 #3 y #4: un «Dañado» que regresa el renglón al número visto ya no lo reabre).
      if (
        [...loQueVio].some(
          ([id, vio]) => !po.items.some(i => i.id === id) || cerrados.has(id) || !bajoCandado.get(id)?.equals(new Prisma.Decimal(vio)),
        )
      ) {
        throw ordenCambio()
      }
      const vigente = await tx.purchaseOrder.findFirst({ where: { id: poId, venueId }, select: { status: true } })
      // Con número y «vi» (la tablet de hoy), la orden que se cerró desde que se capturó también es «La orden cambió»: la tablet
      // suelta el envío en duda y recarga. Con el 400 se quedaba con «Confirmar» para siempre en una orden cancelada (Codex r7 #3).
      // Sin «vi» (app vieja), el 400 como `develop` (Codex r5 #1).
      if (!vigente || !validStatuses.includes(vigente.status)) {
        if (llave && loQueVio.size > 0) throw ordenCambio()
        throw new BadRequestError(`No se puede recibir stock en estado ${vigente?.status ?? 'desconocido'}`)
      }
      // Con número de envío, un renglón que ya no es de la orden detiene todo (sin constancia), como `develop`.
      if (llave && enviados.some(id => !bajoCandado.has(id) || !po.items.some(i => i.id === id))) throw ordenCambio()
      // «¿Son otras?» (founder 8-dic, «A»): quien no vio que su entrega entró vuelve a capturarla sobre «Recibido» ya al día y su «vi»
      // pasa. Si el renglón recibió esa MISMA cantidad hace menos de 10 min, se pregunta sin escribir nada; «Sí, llegaron otras» repite
      // el envío con `confirmarRepetida`. Sólo con «vi»: la tablet publicada no sabría contestar y se porta como `develop`.
      if (!opciones.confirmarRepetida) {
        const repetidos = items.filter(i => {
          const u = enviado(i) && loQueVio.has(i.itemId) ? ultimas.get(i.itemId) : undefined
          return u && Date.now() - u.at.getTime() < VENTANA_DE_REPETIDA_MS && u.cantidad.equals(new Prisma.Decimal(i.receivedQuantity))
        })
        if (repetidos.length) throw await recepcionRepetida(tx, venueId, poId, po.items, repetidos, ultimas)
      }
      // El sello «Recibió» lo pone la primera entrega con mercancía (r4 #10): se lee aquí, bajo el candado y antes de escribir.
      const yaHabiaMercancia = await yaEntroMercanciaEnTx(tx, poId)
      let metio = false
      for (const receiveItem of items) {
        const poItem = po.items.find(i => i.id === receiveItem.itemId)
        if (!poItem) continue
        if (!(receiveItem.receivedQuantity > 0)) continue

        // La meta es lo recibido más esta entrega, con Decimal (hz:a66e7173:D14, Codex r3 #3: en flotante 0.6 + 1.1 =
        // 1.7000000000000002 y completar un renglón de 1.7 se rechazaba). Lo recibido es lo que vio quien capturó (ya comprobado
        // igual bajo el candado) o, sin ese dato, la lectura de antes del candado A PROPÓSITO, como `develop` (2a v11, r6 #1).
        const vio = loQueVio.get(poItem.id)
        // Sin «vi» (la tablet y el panel publicados) un renglón «Dañado» / «No se tramitará» sin mercancía se reabre y recibe, como
        // `develop`: con un 400 la tablet repetía su envío en duda para siempre (r16 #3) y saltarlo daba «éxito» sin esa mercancía (r17 #2).
        const meta = new Prisma.Decimal(vio ?? poItem.quantityReceived).plus(receiveItem.receivedQuantity)
        const targetQty = meta.toNumber()
        if (meta.greaterThan(poItem.quantityOrdered)) {
          throw new BadRequestError(
            `No se puede recibir ${receiveItem.receivedQuantity} ${poItem.unit} de "${poItem.rawMaterial?.name ?? poItem.product?.name ?? 'el producto o insumo'}": ` +
              `excede la cantidad ordenada (${Number(poItem.quantityOrdered)} ${poItem.unit}).`,
          )
        }
        // Con número de envío ningún renglón baja (2a v11, r8 #3): otra recepción pudo subirlo después de la lectura de antes.
        if (llave && meta.lessThanOrEqualTo(bajoCandado.get(poItem.id)!)) continue

        const entro = await applyItemReceiveStatusInTx(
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
          lotesConImporte,
          pesoDe.get(poItem.id),
        )
        metio = entro || metio
      }

      // El estado de la orden, con la orden bloqueada desde arriba (Codex r4 #2, hz:a66e7173:D1) y con la misma regla por cantidades
      // que el PUT de «Dañado» y el POST `/receive` (hz:b269897f:D1): «Dañado» y «No se tramitará» cuentan como resueltos. El sello
      // «Recibió», sólo si esta entrega metió mercancía (Codex r5 #9).
      const autoOrderChanged = await updatePurchaseOrderStatusBasedOnItems(poId, staffId, tx, metio ? { yaHabiaMercancia } : undefined)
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
          await anotarRecepcionEnTx(
            tx,
            venueId,
            poId,
            llave,
            firma,
            pesadas.length ? (JSON.parse(JSON.stringify(pesadas)) as Prisma.InputJsonValue) : undefined,
          )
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
      ...(pesadas.length ? { pesadas } : {}),
    },
  })

  // Return updated PO
  return getPurchaseOrder(poId, venueId)
}

// ============================================================================
// HELPERS
// ============================================================================

const VENTANA_DE_REPETIDA_MS = 10 * 60 * 1000

/**
 * 409 `RECEIVE_LOOKS_REPEATED` (hz:b269897f:D1): por renglón, lo que se iba a recibir otra vez, cuándo entró la entrega igual y, si la
 * bitácora lo dice, quién la registró. Quién es sólo para que la persona lo reconozca: nunca decide nada.
 */
async function recepcionRepetida(
  tx: Prisma.TransactionClient,
  venueId: string,
  poId: string,
  renglones: Array<{ id: string; unit: string; rawMaterial: { name: string } | null; product: { name: string } | null }>,
  repetidos: ReceiveItem[],
  ultimas: Map<string, { at: Date; cantidad: Prisma.Decimal }>,
) {
  const desde = Math.min(...repetidos.map(r => ultimas.get(r.itemId)!.at.getTime())) - 60_000
  const asientos = await tx.activityLog.findMany({
    where: {
      venueId,
      entity: 'PurchaseOrder',
      entityId: poId,
      action: 'PURCHASE_ORDER_ITEM_RECEIVED',
      createdAt: { gte: new Date(desde) },
      // Sólo los asientos de ESTOS renglones: los de otros renglones no pueden desplazarlos del tope (Codex r18 #3).
      OR: repetidos.map(r => ({ data: { path: ['purchaseOrderItemId'], equals: r.itemId } })),
    },
    orderBy: { createdAt: 'desc' },
    select: { data: true, staffId: true, staff: { select: { firstName: true, lastName: true } } },
    take: 50,
  })
  // Se nombra a alguien sólo si es la ÚNICA persona que tocó ESE renglón desde poco antes de la entrega: un guardado sin cambio de otra
  // haría nombrar a quien no fue (Codex r17 #5), y un asiento de la orden entera no dice qué renglón (r18 #3). Con duda, sin nombre.
  const quien = (itemId: string) => {
    const delRenglon = asientos.filter(x => (x.data as { purchaseOrderItemId?: string } | null)?.purchaseOrderItemId === itemId)
    const personas = new Set(delRenglon.map(x => x.staffId))
    const a = delRenglon[0]
    return personas.size === 1 && a?.staff ? [a.staff.firstName, a.staff.lastName].filter(Boolean).join(' ') : undefined
  }
  const detalle = repetidos.map(r => {
    const renglon = renglones.find(x => x.id === r.itemId)!
    return {
      itemId: r.itemId,
      nombre: renglon.rawMaterial?.name ?? renglon.product?.name ?? 'el producto o insumo',
      cantidad: r.receivedQuantity,
      unidad: renglon.unit,
      recibidoEn: ultimas.get(r.itemId)!.at.toISOString(),
      por: quien(r.itemId),
    }
  })
  const primero = detalle[0]
  return new ConflictError(
    detalle.length === 1
      ? `Hace poco ya se recibió esa misma cantidad de "${primero.nombre}". ¿Son otras?`
      : 'Hace poco ya se recibieron esas mismas cantidades. ¿Son otras?',
    'RECEIVE_LOOKS_REPEATED',
    { repetidos: detalle },
  )
}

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
