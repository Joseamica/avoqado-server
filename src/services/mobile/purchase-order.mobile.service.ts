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
  createPurchaseOrder as createPurchaseOrderDelPanel,
  updatePurchaseOrderStatusBasedOnItems,
  yaEntroMercanciaEnTx,
  exigirSinMercanciaParaCancelar,
} from '../dashboard/purchaseOrder.service'
import { correoDeLaOrden } from '../dashboard/correoDeLaOrden.service'
import { recalcularRecetasDeInsumosSinEsperar } from '../dashboard/costRecalculationTrigger.service'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import type { IvaCompra } from '../shared/purchaseOrderAmounts'
import { cantidadDelInventario, rechazarSiExcedeLaPrecision } from '../inventory/precisionDelInventario'
import { motivoDeRenglonDeCompraInvalido, motivoDeUnidadDelRenglon, motivoDeUnidadQueNoCuadra } from '../shared/renglonDeCompra'
import type { CreatePurchaseOrderDto, UpdatePurchaseOrderItemStatusDto } from '../../schemas/dashboard/inventory.schema'
import { Prisma, PurchaseOrderItemStatus, PurchaseOrderStatus, Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { costosSugeridosDeCompra } from '../shared/costoSugeridoDeCompra'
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
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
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
/** hz:99a60f18:D1: los costos que la hoja «Crear orden» le pone a cada renglón (`costosSugeridosDeCompra`). */
export const costosSugeridos = (venueId: string, supplierId: string | null, ids: string[]) =>
  costosSugeridosDeCompra(prisma, venueId, supplierId, ids)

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

  // hz:99a60f18:D1: a dónde iría el correo, si se puede mandar y el último intento (campo nuevo; las apps viejas no lo leen).
  return { ...formatPurchaseOrder(po), correoAlProveedor: await correoDeLaOrden(po) }
}

// ============================================================================
// CREATE PURCHASE ORDER
// ============================================================================

/** Un renglón como llega de la tablet. `tipo` lo trae el contrato nuevo; en el viejo lo decide el servidor por el id. */
export interface RenglonMovil {
  id: string
  tipo?: 'PRODUCT' | 'RAW_MATERIAL'
  quantity: number | string
  /** En pesos. Un texto del contrato viejo («12.50») se lee por su texto. */
  unitCostPesos: number | string | null
  unit: string | null
  ivaCompra?: IvaCompra
}

export interface CrearOrdenMovil {
  venueId: string
  staffId: string
  /** Contrato nuevo (hz:99a60f18:D1): la llave hace que «Reintentar» devuelva la misma orden. */
  operationId?: string
  supplierId?: string
  /** Contrato viejo: el proveedor por nombre (se crea si no existe). */
  supplierName?: string
  orderDate?: string
  expectedDeliveryDate?: string | null
  notes?: string | null
  items: RenglonMovil[]
}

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

/**
 * El proveedor que la app manda por su nombre (iOS de hoy y las ANDROID viejas). Si alguien lo borró, regresa el MISMO: el nombre es
 * único en la sucursal contando a los borrados, así que crearlo otra vez tronaba con un 500 (hz:ca90a0aa:D1). Lo mismo que ya se
 * decidió para un producto borrado que vuelve (founder, 29-sep): `docs/decisiones-de-producto/precedentes.md` del workspace.
 */
const proveedorPorNombre = (venueId: string, name: string, staffId: string) => {
  const select = { id: true } as const
  return crearOReusar(
    () => prisma.supplier.findFirst({ where: { venueId, name, deletedAt: null }, select }),
    async () => {
      const borrado = await prisma.supplier.findFirst({ where: { venueId, name, deletedAt: { not: null } }, select })
      if (!borrado) return prisma.supplier.create({ data: { venueId, name }, select })
      const { count } = await prisma.supplier.updateMany({
        where: { id: borrado.id, deletedAt: { not: null } }, // dos a la vez: sólo una lo regresa y lo anota
        data: { deletedAt: null, deletedBy: null, active: true },
      })
      if (count > 0) {
        logAction({
          staffId,
          venueId,
          action: 'SUPPLIER_UPDATED',
          entity: 'Supplier',
          entityId: borrado.id,
          data: { name, restaurado: true },
        })
      }
      return borrado
    },
  )
}

const SIN_DESTINO = (n: number) =>
  `${n} renglón(es) de la orden no corresponden a ningún insumo ni producto de esta sucursal. ` +
  `Revisa que los productos o insumos existan antes de crear la orden.`

/** La tablet vieja no enseña ni manda la unidad: «2» pensando en 2 bolsas entraría como 2 kg. Sin unidad, sólo lo que va por pieza.
 *  Hasta la 2.25.80 la app no pinta este motivo, sólo «Error al crear orden de compra (400)». */
const SIN_UNIDAD = (nombre: string) =>
  `"${nombre}" no se lleva por pieza y esta versión de la app no dice la unidad. Actualiza la app o haz la orden en el panel.`

/**
 * El alta de la tablet (hz:99a60f18:D1 + hz:db2bd45c:D1). Guarda con el alta del PANEL: cada renglón apunta al insumo o al producto
 * que se pidió (ya no nace un insumo «sombra» que no subía las existencias del producto), con su costo, su unidad y su IVA de compra.
 * Nace en borrador y SIN correo (founder, «b»): el correo es un paso aparte («Mandar por correo», founder «A»). Con `operationId`
 * un reintento devuelve la misma orden sin volver a revisar el catálogo (un producto archivado entre los dos toques no lo vuelve
 * 400). Sin costo (tablets viejas) usa el costo sugerido; sin sugerido, $0 como antes.
 */
export async function createPurchaseOrder(input: CrearOrdenMovil) {
  const { venueId, staffId, operationId } = input
  if (!input.items?.length) throw new BadRequestError('Se requiere al menos un producto')
  // D41 · T0b: antes de crear proveedor u orden, con los textos de siempre.
  for (const item of input.items) {
    const motivo = motivoDeRenglonDeCompraInvalido({ unitPrice: item.unitCostPesos, quantity: item.quantity })
    if (motivo) throw new BadRequestError(motivo)
  }

  const yaGuardada = operationId
    ? await prisma.purchaseOrderOperation.findUnique({
        where: { venueId_operationId: { venueId, operationId } },
        select: { venueId: true },
      })
    : null

  let items: CreatePurchaseOrderDto['items']
  if (yaGuardada) {
    // Contrato nuevo y la llave ya guardó: el mismo cuerpo, sin catálogo. D51 devuelve la orden o su 409 si el cuerpo cambió.
    items = input.items.map(item => renglonDelPanel(item, item.tipo!, item.unitCostPesos!, item.unit!, item.ivaCompra!))
  } else {
    if (!operationId && !input.supplierName?.trim()) throw new BadRequestError('supplierName es requerido')
    const proveedorPrevio = operationId
      ? null
      : await prisma.supplier.findFirst({ where: { venueId, name: input.supplierName!.trim(), deletedAt: null }, select: { id: true } })
    const ids = input.items.map(item => (typeof item.id === 'string' ? item.id : ''))
    const sugeridos = new Map(
      (await costosSugeridosDeCompra(prisma, venueId, input.supplierId ?? proveedorPrevio?.id ?? null, ids.filter(Boolean))).map(s => [
        s.id,
        s,
      ]),
    )
    const sinDestino = input.items.filter((item, i) => {
      const s = sugeridos.get(ids[i])
      return !s || (item.tipo && item.tipo !== s.tipo)
    })
    if (sinDestino.length > 0) throw new BadRequestError(SIN_DESTINO(sinDestino.length))
    const noComprable = input.items.map((_, i) => sugeridos.get(ids[i])!).find(s => !s.comprable)
    if (noComprable) throw new BadRequestError(noComprable.motivo!)

    items = input.items.map((item, i) => {
      const s = sugeridos.get(ids[i])!
      if (!item.unit && s.unidad && s.unidad !== 'UNIT' && s.unidad !== 'PIECE') throw new BadRequestError(SIN_UNIDAD(s.nombre))
      const unidad = item.unit ?? s.unidad!
      // Lo mismo que revisa el panel, pero ANTES de crear un proveedor nuevo: una orden rechazada no deja altas sueltas (r6 #4).
      const motivo =
        motivoDeUnidadDelRenglon(unidad, s.unidad) ??
        motivoDeUnidadQueNoCuadra(unidad, { name: s.nombre, unit: s.unidad }, s.tipo === 'PRODUCT')
      if (motivo) throw new BadRequestError(motivo)
      return renglonDelPanel(item, s.tipo, item.unitCostPesos ?? s.costo ?? 0, unidad, item.ivaCompra ?? (s.ivaCompra as IvaCompra))
    })
    if (new Set(ids).size < ids.length) {
      throw new BadRequestError(
        'Hay productos o insumos repetidos en más de un renglón. Junta las cantidades en un solo renglón por producto o insumo.',
      )
    }
  }

  const supplierId = input.supplierId ?? (await proveedorPorNombre(venueId, input.supplierName!.trim(), staffId)).id

  const po = await createPurchaseOrderDelPanel(
    venueId,
    {
      ...(operationId && { operationId }),
      status: PurchaseOrderStatus.DRAFT,
      supplierId,
      orderDate: input.orderDate ?? new Date().toISOString(),
      ...(input.expectedDeliveryDate && { expectedDeliveryDate: input.expectedDeliveryDate }),
      ...(input.notes && { notes: input.notes }),
      items,
    } as CreatePurchaseOrderDto,
    staffId,
    'internal',
    { rechazarUnidadIncompatible: true, fuente: 'MOBILE' },
  )
  // La fila recién leída (con sus renglones y nombres), no el valor del alta.
  return getPurchaseOrder(po.id, venueId)
}

/** La cantidad y el costo se leen por su TEXTO con Decimal y se dejan como los guarda su columna (3 y 8 decimales): «1.00049999999999999»
 *  kg era 1.000 en develop y por `Number` sería 1.001 (Codex t0b-r6 #2). */
const comoSeGuarda = (x: number | string, decimales: number) =>
  new Decimal(String(x).trim()).toDecimalPlaces(decimales, Decimal.ROUND_HALF_UP).toNumber()

function renglonDelPanel(
  item: RenglonMovil,
  tipo: 'PRODUCT' | 'RAW_MATERIAL',
  unitPrice: number | string,
  unit: string,
  ivaCompra: IvaCompra,
) {
  return {
    ...(tipo === 'PRODUCT' ? { productId: item.id } : { rawMaterialId: item.id }),
    quantityOrdered: comoSeGuarda(item.quantity, 3),
    unit: unit as Unit,
    unitPrice: comoSeGuarda(unitPrice, 8),
    ivaCompra,
  }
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
 *
 * hz:99a60f18:D1 (founder, «A», como Square): «Enviar orden» sólo cambia el estado; el correo al proveedor es un paso aparte que
 * confirma quien la manda (`correoDeLaOrden.service.ts`). La respuesta trae `correoAlProveedor` para que la tablet ofrezca mandarlo.
 * La escritura va condicionada al estado leído y, si la tablet la manda, a la versión que vio (`updatedAt`): dos toques a la vez
 * escriben una sola vez y una orden editada mientras tanto no sale. Pedir «Enviada» sobre una orden que ya lo está (respuesta
 * perdida, doble toque) no escribe nada.
 */
export async function updateStatus(poId: string, venueId: string, newStatus: string, staffId: string, updatedAt?: string) {
  const po = await prisma.purchaseOrder.findFirst({
    where: { id: poId, venueId },
  })

  if (!po) {
    throw new NotFoundError('Orden de compra no encontrada')
  }

  // El reorden se envía desde su ficha del panel, con su propio correo sellado.
  if (po.autoGenerated && ((po.status === 'DRAFT' && newStatus !== 'CANCELLED') || (newStatus === 'SENT' && po.status !== 'SENT'))) {
    throw new ConflictError('Esta orden del reorden está por enviar. Ábrela en el panel de Avoqado para revisarla y enviarla al proveedor.')
  }

  const repetido = newStatus === 'SENT' && po.status === 'SENT'
  const allowed = VALID_TRANSITIONS[po.status] || []
  if (!repetido && !allowed.includes(newStatus)) {
    throw new BadRequestError(`No se puede cambiar de ${po.status} a ${newStatus}`)
  }

  const updateData: Prisma.PurchaseOrderUpdateManyMutationInput = { status: newStatus as PurchaseOrderStatus }

  if (newStatus === 'APPROVED') {
    updateData.approvedBy = staffId
    updateData.approvedAt = new Date()
  } else if (newStatus === 'REJECTED') {
    updateData.rejectedBy = staffId
    updateData.rejectedAt = new Date()
  }

  // Codex r10 #1: «Enviada» otra vez con una versión que ya no es la de hoy (otra tablet la envió, o la respuesta se perdió) no
  // contesta «Enviada»: la tablet ofrecería el correo con lo que nadie revisó. Sin versión (apps viejas) contesta como siempre.
  if (repetido && updatedAt && po.updatedAt.getTime() !== new Date(updatedAt).getTime()) {
    throw new ConflictError('Esta orden ya se envió. Revisa lo que lleva antes de mandarla por correo.')
  }

  // `from` es el estado con que se escribe: el leído al empezar, o el de ahora si una cancelación lo releyó bajo el candado (Codex r4
  // #7); la bitácora dice ése, no el leído al empezar (Codex r5 #5).
  const { updated, from } = await prisma.$transaction(async tx => {
    let estadoEsperado = po.status
    if (!repetido) {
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
      const { count } = await tx.purchaseOrder.updateMany({
        where: { id: poId, venueId, status: estadoEsperado, ...(updatedAt && { updatedAt: new Date(updatedAt) }) },
        data: updateData,
      })
      if (count === 0) {
        throw new ConflictError(
          newStatus === 'SENT'
            ? 'La orden cambió desde que la abriste. Revísala y vuelve a tocar «Enviar orden».'
            : 'La orden cambió mientras la cambiabas. Ábrela de nuevo.',
        )
      }
    }
    const escrita = await tx.purchaseOrder.findFirstOrThrow({
      where: { id: poId, venueId },
      include: {
        supplier: { select: { id: true, name: true, email: true, active: true } },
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

  if (!repetido) {
    logAction({
      staffId,
      venueId,
      action: 'PURCHASE_ORDER_STATUS_UPDATED',
      entity: 'PurchaseOrder',
      entityId: po.id,
      data: { from, to: newStatus, source: 'MOBILE' },
    })
    if (updated.autoGenerated) broadcastPurchaseOrder(venueId, poId)
  }
  return { ...formatPurchaseOrder(updated), correoAlProveedor: await correoDeLaOrden(updated) }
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
    // hz:99a60f18:D1, Codex r8 #11: aditivo, en centavos como los demás. Va dentro del total; sin él la tablet no cuadraba.
    commission: Math.round(Number(po.commission ?? 0) * 100),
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
            // hz:99a60f18:D1: aditivos. La tablet recibe en la presentación comprada y enseña el IVA del renglón.
            presentationName: item.presentationName ?? null,
            presentationFactor: item.presentationFactor != null ? Number(item.presentationFactor) : null,
            ivaCompra: item.ivaCompra ?? null,
          }
        })
      : [],
    createdAt: po.createdAt.toISOString(),
    updatedAt: po.updatedAt.toISOString(),
  }
}
