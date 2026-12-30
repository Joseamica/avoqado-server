/**
 * Mobile Estimate Service
 *
 * Estimate (Presupuesto) management for iOS/Android POS apps.
 * Handles creation, status updates, and conversion to orders.
 */

import { Prisma } from '@prisma/client'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import { logAction } from '../dashboard/activity-log.service'
import prisma from '../../utils/prismaClient'
import { Decimal } from '@prisma/client/runtime/library'
import { assertVenueSalesEnabled } from '../venueSalesGuard'
import { turnoAbiertoDeLaCaja } from '../shared/turnoDeCaja'
import { cajaDeLaPeticion } from '../shared/cajaDelAparato'
import { decimalBind } from '../dashboard/listSummary.shared'
import {
  escaparLike,
  interpretarBusquedaDeClientes,
  plegarTexto,
  SEARCH_PREFILTER_CAP,
  sqlDeContactoCompleto,
  sqlNombreSinContacto,
  TABLA_DE_PLEGADO_SQL,
} from '../shared/customerSearch'

// ============================================================================
// TYPES
// ============================================================================

export interface ListEstimateFilters {
  status?: string
  dateFrom?: string
  dateTo?: string
  search?: string
  /** Quien busca no ve teléfonos ni correos: el correo sólo se encuentra completo (hz:e255fb63:D1). */
  sinContacto?: boolean
}

interface CreateEstimateItem {
  productId?: string
  productName: string
  quantity: number
  unitPrice: number // pesos, tal como se tecleó (IVA incluido)
}

interface CreateEstimateParams {
  venueId: string
  staffId: string
  staffName: string
  customerId?: string
  customerName?: string
  customerEmail?: string
  customerPhone?: string
  items: CreateEstimateItem[]
  notes?: string
  validUntil?: string
}

// ============================================================================
// LIST ESTIMATES
// ============================================================================

const plegada = (columna: Prisma.Sql) =>
  Prisma.sql`translate(lower(coalesce(${columna}, '')), ${TABLA_DE_PLEGADO_SQL.de}, ${TABLA_DE_PLEGADO_SQL.a})`

/** Folio, cliente, correo, notas o importe, sin fijarse en mayúsculas ni acentos, como Clientes. `null` = no se busca nada. */
function condicionDeBusqueda(search: string, sinContacto = false): Prisma.Sql | null {
  const texto = search.split('\u0000').join('').trim().slice(0, 100) // Postgres no acepta el byte nulo
  if (!texto) return null
  const patron = `%${escaparLike(plegarTexto(texto))}%`
  const nombre = Prisma.sql`"customerName"`
  const correo = Prisma.sql`"customerEmail"`
  const campos = [Prisma.sql`"estimateNumber"`, sinContacto ? sqlNombreSinContacto(nombre) : nombre, Prisma.sql`"notes"`]
  if (!sinContacto) campos.push(correo)
  const busqueda = interpretarBusquedaDeClientes(search, { sinContacto })
  const correoCompleto = busqueda && sqlDeContactoCompleto(busqueda, { correo })
  const total = rangoDelImporte(texto)
  return Prisma.join(
    [
      ...campos.map(campo => Prisma.sql`${plegada(campo)} LIKE ${patron} ESCAPE '!'`),
      ...(correoCompleto ? [correoCompleto] : []),
      ...(total ? [Prisma.sql`("total" >= ${decimalBind(total.gte)} AND "total" < ${decimalBind(total.lt)})`] : []),
    ],
    ' OR ',
  )
}

/**
 * hz:0ee8cafa:D4: un importe escrito como sale en la pantalla («1500», «1,500», «$1,500.00»). Sin centavos encuentra también los
 * suyos (mismo criterio que «Buscar» en Ventas); con centavos, ése. Lo que no es un importe contesta `null`.
 */
export function rangoDelImporte(texto: string): { gte: number; lt: number } | null {
  const numero = /^\$?\s*(\d{1,10}|\d{1,3}(?:,\d{3}){1,3})(\.\d{1,2})?$/.exec(texto)
  if (!numero) return null
  const gte = Number(numero[1].replace(/,/g, '') + (numero[2] ?? ''))
  const decimales = numero[2] ? numero[2].length - 1 : 0
  return { gte, lt: Number((gte + 10 ** -decimales).toFixed(2)) }
}

/**
 * List estimates for a venue with optional filters.
 */
export async function listEstimates(venueId: string, page: number, pageSize: number, filters?: ListEstimateFilters) {
  const skip = (page - 1) * pageSize
  const where: any = { venueId }

  if (filters?.status) {
    const statuses = filters.status.split(',').map(s => s.trim())
    where.status = { in: statuses }
  }

  if (filters?.dateFrom || filters?.dateTo) {
    where.createdAt = {}
    if (filters?.dateFrom) where.createdAt.gte = new Date(filters.dateFrom)
    if (filters?.dateTo) where.createdAt.lte = new Date(filters.dateTo + 'T23:59:59.999Z')
  }

  const buscado = filters?.search ? condicionDeBusqueda(filters.search, filters.sinContacto) : null
  if (buscado) {
    // ponytail: hasta los 5000 más nuevos que coincidan, el mismo tope que Clientes; si un negocio lo pasa, contar y paginar en SQL.
    const hallados = await prisma.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Estimate" WHERE "venueId" = ${venueId} AND (${buscado})
      ORDER BY "createdAt" DESC, "id" DESC LIMIT ${SEARCH_PREFILTER_CAP}`
    where.id = { in: hallados.map(e => e.id) }
  }

  const [estimates, total] = await Promise.all([
    prisma.estimate.findMany({
      where,
      include: {
        items: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: pageSize,
    }),
    prisma.estimate.count({ where }),
  ])

  return {
    estimates: estimates.map(formatEstimate),
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.ceil(total / pageSize),
    },
  }
}

// ============================================================================
// GET ESTIMATE DETAIL
// ============================================================================

/**
 * Get a single estimate with full details.
 */
export async function getEstimate(estimateId: string, venueId: string) {
  const estimate = await prisma.estimate.findFirst({
    where: { id: estimateId, venueId },
    include: {
      items: true,
    },
  })

  if (!estimate) {
    throw new NotFoundError('Presupuesto no encontrado')
  }

  return formatEstimate(estimate)
}

// ============================================================================
// CREATE ESTIMATE
// ============================================================================

/** Siguiente consecutivo del negocio en el día: EST-{YYYYMMDD}-NNN. Se compara como número: como texto, `-999` queda después de `-1000`. */
async function generateEstimateNumber(tx: Prisma.TransactionClient, venueId: string): Promise<string> {
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '')
  const prefix = `EST-${dateStr}-`

  const [fila] = await tx.$queryRaw<{ ultimo: number | null }[]>(
    Prisma.sql`SELECT max(split_part("estimateNumber", '-', 3)::int) AS ultimo FROM "Estimate"
      WHERE "venueId" = ${venueId} AND "estimateNumber" ~ ${`^${prefix}[0-9]+$`}`,
  )
  return `${prefix}${String((fila?.ultimo ?? 0) + 1).padStart(3, '0')}`
}

/**
 * Crea una cotización con el siguiente número del negocio. El candado dura la transacción: dos
 * cotizaciones a la vez no leen el mismo último número, y si la creación falla el número no se gasta.
 * Las que esperan el candado retienen su conexión y cuentan en el timeout: por eso no son los defaults de Prisma (5 s y 2 s).
 */
export async function crearConNumeroDeCotizacion<T>(
  venueId: string,
  crear: (tx: Prisma.TransactionClient, estimateNumber: string) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(
    async tx => {
      await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`estimate-number:${venueId}`}, 0))`)
      return crear(tx, await generateEstimateNumber(tx, venueId))
    },
    { timeout: 15_000, maxWait: 5_000 },
  )
}

/**
 * Create a new estimate.
 */
export async function createEstimate(params: CreateEstimateParams) {
  const { venueId, staffId, staffName, items, notes, validUntil } = params

  if (!items || items.length === 0) {
    throw new BadRequestError('Se requiere al menos un producto')
  }

  if (!staffName || !staffName.trim()) {
    throw new BadRequestError('staffName es requerido')
  }

  // Normalize items: accept both {productName, quantity, unitPrice} and {name, qty, price}
  const normalizedItems = items.map((item: any) => ({
    productId: item.productId || null,
    productName: item.productName || item.name || 'Producto',
    quantity: item.quantity ?? item.qty ?? 1,
    unitPrice: item.unitPrice ?? item.price ?? 0,
  }))

  // 🔴 PESOS 1:1, como todo el API: las dos apps mandan el precio tal como se tecleó junto al «$». Antes se dividía
  // entre 100 («centavos») y la respuesta multiplicaba por 100: la pantalla decía $100 y la base guardaba $1.
  let subtotal = new Decimal(0)
  const itemsData = normalizedItems.map(item => {
    const unitPrice = new Decimal(item.unitPrice).toDecimalPlaces(2)
    const totalPrice = unitPrice.mul(item.quantity).toDecimalPlaces(2)
    subtotal = subtotal.add(totalPrice)

    return {
      productId: item.productId || null,
      productName: item.productName,
      quantity: item.quantity,
      unitPrice,
      totalPrice,
    }
  })

  // 🔴 El precio YA trae el IVA (convención mexicana, igual que toda venta nativa): el total es la suma de los precios y
  // `taxAmount` queda en 0 — el desglose lo arma el CFDI con el tratamiento de cada producto. Antes se sumaba el 16 %
  // ENCIMA (`total = subtotal × 1.16`, el «$100 + tax» de EE.UU.) y la orden convertida le cobraba eso al cliente.
  const taxAmount = new Decimal(0)
  const total = subtotal

  const estimate = await crearConNumeroDeCotizacion(venueId, (tx, estimateNumber) =>
    tx.estimate.create({
      data: {
        venueId,
        estimateNumber,
        customerId: params.customerId || null,
        customerName: params.customerName || '',
        customerEmail: params.customerEmail || null,
        customerPhone: params.customerPhone || null,
        status: 'DRAFT',
        subtotal,
        taxAmount,
        total,
        notes: notes || null,
        validUntil: validUntil ? new Date(validUntil) : null,
        createdById: staffId,
        createdByName: staffName.trim(),
        items: {
          create: itemsData,
        },
      },
      include: {
        items: true,
      },
    }),
  )

  logAction({
    staffId,
    venueId,
    action: 'ESTIMATE_CREATED',
    entity: 'Estimate',
    entityId: estimate.id,
    data: { estimateNumber: estimate.estimateNumber, itemCount: items.length, total: total.toNumber(), source: 'MOBILE' },
  })

  return formatEstimate(estimate)
}

// ============================================================================
// UPDATE STATUS
// ============================================================================

const VALID_TRANSITIONS: Record<string, string[]> = {
  DRAFT: ['SENT', 'CANCELLED'],
  SENT: ['ACCEPTED', 'REJECTED', 'CANCELLED', 'EXPIRED'],
  ACCEPTED: ['CONVERTED', 'CANCELLED'],
  REJECTED: ['DRAFT', 'CANCELLED'],
  EXPIRED: ['DRAFT', 'CANCELLED'],
}

/**
 * Update the status of an estimate.
 */
export async function updateStatus(estimateId: string, venueId: string, newStatus: string, staffId: string) {
  const estimate = await prisma.estimate.findFirst({
    where: { id: estimateId, venueId },
  })

  if (!estimate) {
    throw new NotFoundError('Presupuesto no encontrado')
  }

  const allowed = VALID_TRANSITIONS[estimate.status] || []
  if (!allowed.includes(newStatus)) {
    throw new BadRequestError(`No se puede cambiar de ${estimate.status} a ${newStatus}`)
  }

  const updateData: any = { status: newStatus }

  if (newStatus === 'SENT') {
    updateData.sentAt = new Date()
  } else if (newStatus === 'ACCEPTED') {
    updateData.acceptedAt = new Date()
  }

  const updated = await prisma.estimate.update({
    where: { id: estimateId },
    data: updateData,
    include: {
      items: true,
    },
  })

  logAction({
    staffId,
    venueId,
    action: 'ESTIMATE_STATUS_UPDATED',
    entity: 'Estimate',
    entityId: estimate.id,
    data: { from: estimate.status, to: newStatus, source: 'MOBILE' },
  })

  return formatEstimate(updated)
}

// ============================================================================
// CONVERT TO ORDER
// ============================================================================

/**
 * Convert an accepted estimate into an order.
 * Creates an Order with OrderItems from the estimate items.
 */
export async function convertToOrder(estimateId: string, venueId: string, staffId: string) {
  const estimate = await prisma.estimate.findFirst({
    where: { id: estimateId, venueId },
    include: {
      items: true,
    },
  })

  if (!estimate) {
    throw new NotFoundError('Presupuesto no encontrado')
  }

  if (estimate.status !== 'ACCEPTED') {
    throw new BadRequestError(`Solo se pueden convertir presupuestos aceptados. Estado actual: ${estimate.status}`)
  }

  if (estimate.convertedOrderId) {
    throw new BadRequestError('Este presupuesto ya fue convertido a orden')
  }

  await assertVenueSalesEnabled(venueId)

  // Create order from estimate. D30: el folio lo pone la base al insertar (`order_number_next()`), nunca el reloj.

  // 🔴 Convertir el presupuesto lo hace una persona en el mostrador AHORA: la orden nace en el
  // turno abierto de ese momento (`../shared/turnoDeCaja.ts`). La FECHA del presupuesto no manda
  // — lo que nace hoy es la orden. Opcional: sin turno abierto la conversión ocurre igual.
  const currentShift = await turnoAbiertoDeLaCaja(prisma, venueId, await cajaDeLaPeticion(prisma, venueId))

  const order = await prisma.order.create({
    data: {
      venueId,
      shiftId: currentShift?.id ?? null,
      createdById: staffId,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      kitchenStatus: 'PENDING',
      type: 'TAKEOUT',
      source: 'AVOQADO_IOS',
      // La orden cobra la suma de los precios con el IVA dentro (abajo: `taxAmount` 0, `total` = subtotal), aun si el
      // presupuesto viejo guardó el 16 % sumado encima: es IVA incluido, como el mostrador
      // (ver `services/fiscal/contratoDePrecio.ts`).
      contratoDePrecio: 'IVA_INCLUIDO',
      subtotal: estimate.subtotal,
      discountAmount: new Prisma.Decimal(0),
      // IVA incluido: la orden debe la suma de sus renglones y guarda `taxAmount` 0, como toda venta nativa. Nunca el
      // `total` guardado del presupuesto, que en los creados antes del 28-sep-2026 traía el 16 % sumado encima.
      taxAmount: new Prisma.Decimal(0),
      total: estimate.subtotal,
      remainingBalance: estimate.subtotal,
      customerName: estimate.customerName || null,
      version: 1,
      items: {
        create: estimate.items.map((item, index) => ({
          productId: item.productId || null,
          productName: item.productName,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          discountAmount: new Prisma.Decimal(0),
          taxAmount: new Prisma.Decimal(0),
          total: item.totalPrice,
          sequence: index,
        })),
      },
    },
    include: {
      items: true,
    },
  })

  // Update estimate status to CONVERTED
  await prisma.estimate.update({
    where: { id: estimateId },
    data: {
      status: 'CONVERTED',
      convertedOrderId: order.id,
    },
  })

  logAction({
    staffId,
    venueId,
    action: 'ESTIMATE_CONVERTED',
    entity: 'Estimate',
    entityId: estimate.id,
    data: {
      estimateNumber: estimate.estimateNumber,
      orderId: order.id,
      orderNumber: order.orderNumber,
      source: 'MOBILE',
    },
  })

  return {
    estimate: formatEstimate({
      ...estimate,
      status: 'CONVERTED',
      convertedOrderId: order.id,
    }),
    order: {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      paymentStatus: order.paymentStatus,
      subtotal: Number(order.subtotal),
      taxAmount: Number(order.taxAmount),
      total: Number(order.total),
      items: order.items.map(item => ({
        id: item.id,
        productId: item.productId,
        productName: item.productName,
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        total: Number(item.total),
      })),
      createdAt: order.createdAt.toISOString(),
    },
  }
}

// ============================================================================
// HELPERS
// ============================================================================

function formatEstimate(estimate: any) {
  return {
    id: estimate.id,
    venueId: estimate.venueId,
    estimateNumber: estimate.estimateNumber,
    // Android lee `number` (iOS, `estimateNumber`): los dos nombres, sin quitar ninguno.
    number: estimate.estimateNumber,
    status: estimate.status,
    customerId: estimate.customerId,
    customerName: estimate.customerName,
    customerEmail: estimate.customerEmail,
    customerPhone: estimate.customerPhone,
    // Pesos 1:1, como todo el API (antes ×100, y las apps lo mostraban como pesos).
    subtotal: Number(estimate.subtotal),
    taxAmount: Number(estimate.taxAmount),
    total: Number(estimate.total),
    notes: estimate.notes,
    validUntil: estimate.validUntil ? estimate.validUntil.toISOString() : null,
    sentAt: estimate.sentAt ? estimate.sentAt.toISOString() : null,
    acceptedAt: estimate.acceptedAt ? estimate.acceptedAt.toISOString() : null,
    convertedOrderId: estimate.convertedOrderId,
    createdById: estimate.createdById,
    createdByName: estimate.createdByName,
    items: estimate.items
      ? estimate.items.map((item: any) => ({
          id: item.id,
          productId: item.productId,
          productName: item.productName,
          quantity: item.quantity,
          unitPrice: Number(item.unitPrice),
          totalPrice: Number(item.totalPrice),
          // Android lee `total` (iOS, `totalPrice`).
          total: Number(item.totalPrice),
        }))
      : [],
    createdAt: estimate.createdAt.toISOString(),
    updatedAt: estimate.updatedAt.toISOString(),
  }
}
