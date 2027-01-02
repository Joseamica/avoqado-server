import type { Revisar } from '@/utils/ensayar'
import { Supplier, SupplierPricing, Prisma, Unit } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import AppError, { BadRequestError } from '../../errors/AppError'
import { CreateSupplierDto, UpdateSupplierDto } from '../../schemas/dashboard/inventory.schema'
import { Decimal } from '@prisma/client/runtime/library'
import { logAction } from './activity-log.service'
import { utcTs } from '../../utils/sqlDates'
import { mismoNombre } from '../../utils/mismoNombre'
import { DECIMALES_DEL_COSTO_POR_UNIDAD } from '../inventory/decimalesDelCosto'

/** Filters a supplier listing can be narrowed by. Shared by the screen and its export. */
export interface SupplierFilters {
  active?: boolean
  search?: string
  rating?: number
}

/**
 * The one place the supplier filter is written. The screen listing and the export count both
 * read from here on purpose: a second where-clause built for the export drifts from the one
 * behind the screen, and then the file quietly disagrees with what the user is looking at.
 */
function buildSuppliersWhereClause(venueId: string, filters?: SupplierFilters): Prisma.SupplierWhereInput {
  return {
    venueId,
    deletedAt: null, // Exclude soft-deleted records
    ...(filters?.active !== undefined && { active: filters.active }),
    ...(filters?.rating && { rating: { gte: filters.rating } }),
    ...(filters?.search && {
      OR: [
        { name: { contains: filters.search, mode: 'insensitive' } },
        { contactName: { contains: filters.search, mode: 'insensitive' } },
        { email: { contains: filters.search, mode: 'insensitive' } },
      ],
    }),
  }
}

/**
 * Row count for the supplier export, using the SAME filter builder as the listing. The
 * controller counts before fetching so it can refuse without first pulling every supplier —
 * each of which drags its pricing rows and its five latest purchase orders along with it.
 */
export async function countSuppliersForExport(venueId: string, filters?: SupplierFilters): Promise<number> {
  return prisma.supplier.count({ where: buildSuppliersWhereClause(venueId, filters) })
}

/** Lightweight MCP pages; the dashboard's detailed listing keeps its released shape. */
export async function getSuppliersPage(venueId: string, filters: SupplierFilters = {}, page: { limit?: number; offset?: number } = {}) {
  const limit = Math.min(Math.max(Math.trunc(page.limit ?? 50) || 50, 1), 100)
  const offset = Math.max(Math.trunc(page.offset ?? 0) || 0, 0)
  const where = buildSuppliersWhereClause(venueId, filters)
  const [total, rows] = await Promise.all([
    prisma.supplier.count({ where }),
    prisma.supplier.findMany({
      where,
      take: limit,
      skip: offset,
      orderBy: [{ rating: 'desc' }, { name: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        name: true,
        contactName: true,
        email: true,
        phone: true,
        rating: true,
        leadTimeDays: true,
        minimumOrder: true,
        active: true,
      },
    }),
  ])
  return { total, rows, limit, offset }
}

/**
 * Get all suppliers for a venue
 */
export async function getSuppliers(venueId: string, filters?: SupplierFilters): Promise<Supplier[]> {
  const where = buildSuppliersWhereClause(venueId, filters)

  const suppliers = await prisma.supplier.findMany({
    where,
    include: {
      pricing: {
        where: tarifaVigente(new Date()),
        include: {
          rawMaterial: {
            select: {
              id: true,
              name: true,
              unit: true,
            },
          },
        },
      },
      purchaseOrders: {
        select: {
          id: true,
          orderNumber: true,
          status: true,
          total: true,
          orderDate: true,
        },
        orderBy: {
          orderDate: 'desc',
        },
        take: 5,
      },
    },
    // `id` is the tie-breaker, not decoration: rating and name both repeat, and a non-unique
    // sort hands back a different arrangement per call — two exports taken minutes apart
    // stop being comparable, and any future pagination would drop rows outright.
    orderBy: [{ rating: 'desc' }, { name: 'asc' }, { id: 'asc' }],
  })

  return suppliers as any
}

/**
 * Get a single supplier by ID
 */
export async function getSupplier(venueId: string, supplierId: string): Promise<Supplier | null> {
  const supplier = await prisma.supplier.findFirst({
    where: {
      id: supplierId,
      venueId,
    },
    include: {
      pricing: {
        include: {
          rawMaterial: true,
        },
      },
      purchaseOrders: {
        orderBy: {
          orderDate: 'desc',
        },
        take: 20,
      },
    },
  })

  return supplier as any
}

/**
 * Create a new supplier
 */
export async function createSupplier(
  venueId: string,
  data: CreateSupplierDto,
  actor?: { staffId?: string; source?: string },
): Promise<Supplier> {
  const supplier = await prisma.$transaction(tx => createSupplierInTx(tx, venueId, data))

  logAction({
    venueId,
    action: 'SUPPLIER_CREATED',
    staffId: actor?.staffId,
    entity: 'Supplier',
    entityId: supplier.id,
    data: { name: supplier.name, ...(actor?.source ? { source: actor.source } : {}) },
  })

  return supplier
}

const candadoDeNombre = (tx: Prisma.TransactionClient, venueId: string, name: string) =>
  tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`supplier:create:${venueId}:${name.toLowerCase()}`}, 0))`)

/** The XML purchase creates its supplier in the SAME transaction as its order. */
export async function createSupplierInTx(tx: Prisma.TransactionClient, venueId: string, data: CreateSupplierDto): Promise<Supplier> {
  const name = data.name.trim()
  // Serialize equal normalized names, including simultaneous MCP/dashboard/XML requests.
  await candadoDeNombre(tx, venueId, name)
  const select = { id: true, deletedAt: true } as const
  const igual = await tx.supplier.findUnique({ where: { venueId_name: { venueId, name } }, select })
  const conEseNombre = (deletedAt: null | { not: null }) =>
    tx.supplier.findFirst({ where: { venueId, name: mismoNombre(name), deletedAt }, orderBy: { id: 'asc' }, select })
  if ((igual && !igual.deletedAt) || (await conEseNombre(null))) {
    // Sólo el aviso, con el nombre que escribió quien da de alta (nunca el guardado): los datos de esa ficha se ven en la lista de
    // proveedores, que pide su propio permiso.
    throw new BadRequestError(`Ya existe un proveedor llamado "${name}".`, 'SUPPLIER_NAME_ALREADY_EXISTS')
  }
  // hz:ca90a0aa:D3: el nombre es único contando a los borrados, y un borrado no sale en ninguna lista: regresa el MISMO, como un
  // producto borrado (founder, 29-sep: docs/decisiones-de-producto/precedentes.md del workspace). Su ficha queda sólo con lo que se
  // escribió ahora: lo vacío queda vacío, para que no vuelva en silencio un correo viejo ni se le enseñe a quien no puede verla. Sus
  // precios por insumo y sus códigos no se tocan: siguen siendo suyos, igual que al reactivar a uno desactivado.
  const borrado = igual ?? (await conEseNombre({ not: null }))
  if (borrado) {
    return tx.supplier.update({
      where: { id: borrado.id },
      data: {
        name,
        contactName: data.contactName ?? null,
        email: data.email ?? null,
        phone: data.phone ?? null,
        website: data.website ?? null,
        address: data.address ?? null,
        city: data.city ?? null,
        state: data.state ?? null,
        country: data.country,
        zipCode: data.zipCode ?? null,
        taxId: data.taxId ?? null,
        leadTimeDays: data.leadTimeDays,
        minimumOrder: data.minimumOrder ?? null,
        notes: data.notes ?? null,
        active: true,
        deletedAt: null,
        deletedBy: null,
      },
    })
  }
  return tx.supplier.create({ data: { ...data, name, venueId } })
}

/**
 * Update an existing supplier
 */
export async function updateSupplier(
  venueId: string,
  supplierId: string,
  data: UpdateSupplierDto,
  // `expectedUpdatedAt`: sólo escribe sobre la versión que quien confirma vio. `log`: datos extra para SU renglón de bitácora.
  actor?: { staffId?: string; expectedUpdatedAt?: Date; log?: Record<string, unknown> },
): Promise<Supplier> {
  const existing = await prisma.supplier.findFirst({
    // `deletedAt: null` is NOT cosmetic: without it a deleted supplier — one that no longer
    // shows up in any listing — can still be edited by id and handed back `active: true`.
    // That leaves an invisible but purchasable supplier, the exact opposite of deactivating it.
    where: { id: supplierId, venueId, deletedAt: null },
  })

  if (!existing) {
    throw new AppError(`Supplier with ID ${supplierId} not found`, 404)
  }

  const update = (db: Prisma.TransactionClient) =>
    db.supplier.update({ where: { id: supplierId, updatedAt: actor?.expectedUpdatedAt }, data }) // sin versión (panel) no filtra
  // Un renombre con versión (el conector) toma el candado del alta: dos a la vez no dejan dos proveedores con el mismo nombre.
  const { name } = data
  const supplier =
    actor?.expectedUpdatedAt && name
      ? await prisma.$transaction(async tx => {
          await candadoDeNombre(tx, venueId, name)
          const otro = await tx.supplier.findFirst({
            where: { venueId, id: { not: supplierId }, name: mismoNombre(name) },
            select: { id: true },
          })
          if (otro) throw new BadRequestError(`Ya existe un proveedor llamado "${name}".`, 'SUPPLIER_NAME_ALREADY_EXISTS')
          return update(tx)
        })
      : await update(prisma)

  // La orden mínima decide qué compras se pueden crear y qué prepara el reorden: su cambio queda con autor y con el antes y el
  // después, en pesos (0 y vacío son «sin mínimo»).
  const antes = existing.minimumOrder?.toNumber() || null
  const ahora = supplier.minimumOrder?.toNumber() || null
  logAction({
    venueId,
    action: 'SUPPLIER_UPDATED',
    staffId: actor?.staffId,
    entity: 'Supplier',
    entityId: supplier.id,
    data: { name: supplier.name, ...(antes !== ahora ? { minimumOrder: { antes, ahora } } : {}), ...actor?.log },
  })

  return supplier
}

/**
 * Delete a supplier (soft delete)
 */
export async function deleteSupplier(venueId: string, supplierId: string, staffId?: string): Promise<void> {
  const existing = await prisma.supplier.findFirst({
    where: { id: supplierId, venueId, deletedAt: null },
    include: {
      purchaseOrders: true,
    },
  })

  if (!existing) {
    throw new AppError(`Supplier with ID ${supplierId} not found`, 404)
  }

  if (existing.purchaseOrders.length > 0) {
    throw new AppError(
      `Cannot delete supplier ${existing.name} - it has ${existing.purchaseOrders.length} associated purchase order(s)`,
      400,
    )
  }

  // Soft delete: set deletedAt timestamp instead of actually deleting
  await prisma.supplier.update({
    where: { id: supplierId },
    data: {
      deletedAt: new Date(),
      deletedBy: staffId,
      active: false, // Also mark as inactive
    },
  })

  logAction({
    staffId,
    venueId,
    action: 'SUPPLIER_DELETED',
    entity: 'Supplier',
    entityId: supplierId,
    data: { name: existing.name },
  })
}

/**
 * Add or update supplier pricing for a raw material
 */
/** $28.00, o $0.0048 si tiene más decimales: redondear a 2 diría «$0.00» de un insumo por gramo (Codex r3 #3). */
export const precioEnTexto = (precio: Decimal) => (precio.decimalPlaces() <= 2 ? precio.toFixed(2) : precio.toString())

/** hz:39ee10e9:D9 · Lo que cambia al ponerle precio a un insumo: la tarifa que se va, la que queda y la programada en que termina. */
export type TarifaQueCambia = { antes: SupplierPricing | null; queda: SupplierPricing; siguiente: SupplierPricing | null }

export async function createSupplierPricing(
  venueId: string,
  supplierId: string,
  data: {
    rawMaterialId: string
    pricePerUnit: number
    unit: string
    minimumQuantity: number
    bulkDiscount?: number
    effectiveFrom: string
    effectiveTo?: string
    /** D3 (hz:e0204fcf:D3): sólo si el proveedor no tiene ya tarifa (vigente o programada). La manda el panel al guardar un insumo. */
    onlyIfMissing?: boolean
    /**
     * D2 (hz:b3f543f2:D2): el DUEÑO cambió en el editor de insumos el precio de un proveedor ya ligado; es la tarifa que vio. Sólo se
     * cambia si sigue siendo la vigente (si no, 409 con el precio que quedó); la programada no se toca. `null`: lo vio SIN precio
     * vigente (lo acaba de elegir, o el MCP no encontró ninguno): si alguien le puso uno mientras tanto, también 409 (Codex r1 #2 y #8).
     * Vale desde ahora y conserva el mínimo y el descuento por volumen de la que reemplaza: sólo cambia el precio (Codex r1 #10).
     */
    replacesPricingId?: string | null
  },
  actor?: { staffId?: string; source?: string; revisar?: Revisar<TarifaQueCambia> },
): Promise<SupplierPricing> {
  // Verify supplier exists and belongs to venue
  const supplier = await prisma.supplier.findFirst({
    where: {
      id: supplierId,
      venueId,
    },
  })

  if (!supplier) {
    throw new AppError(`Supplier with ID ${supplierId} not found`, 404)
  }

  // Verify raw material exists and belongs to venue
  const rawMaterial = await prisma.rawMaterial.findFirst({
    where: {
      id: data.rawMaterialId,
      venueId,
    },
  })

  if (!rawMaterial) {
    throw new AppError(`Raw material not found`, 404)
  }

  let precio: Prisma.Decimal | number | null = data.pricePerUnit
  const resultado = await prisma.$transaction(async tx => {
    // Un guardado a la vez por insumo y proveedor: dos a la vez no se veían y dejaban dos tarifas vigentes (Codex r1 #5).
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`tarifa:${supplierId}:${data.rawMaterialId}`}, 0))`
    const desde = new Date(data.effectiveFrom)
    let ahora = new Date()
    const deEsteInsumo = { supplierId, rawMaterialId: data.rawMaterialId, active: true }
    // Con `onlyIfMissing` empieza con el reloj del SERVIDOR: un navegador adelantado la mandaría como programada y pisaría el precio.
    let inicio = desde
    let hasta: Date | undefined // con `onlyIfMissing`, dónde termina la nueva si hay una programada
    let condiciones: { minimumQuantity: Decimal; bulkDiscount: Decimal | null } | undefined // D2: las de la tarifa que reemplaza
    let antes: SupplierPricing | null = null
    let siguiente: SupplierPricing | null = null
    const cambiaPrecio = data.replacesPricingId !== undefined
    if (data.onlyIfMissing || cambiaPrecio) {
      // D2 (Codex r2 #7, r3 #2 y r4 #2): a un proveedor dado de baja no se le guarda precio, ni el que el DUEÑO escribió ni el costo
      // del insumo; el reorden ya no lo usa. Se lee aquí, con su fila tomada: una baja a la vez espera a este guardado o este ve la baja.
      const vivo = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM "Supplier" WHERE id = ${supplierId} AND "venueId" = ${venueId} AND "deletedAt" IS NULL FOR SHARE`
      if (vivo.length === 0) throw new AppError('Este proveedor está dado de baja: ya no se le puede poner precio.', 400)
      if (data.onlyIfMissing) {
        // D2 (Codex r6 #3, r7 #3 y r8 #5): «al costo del insumo» es el YA guardado, leído aquí con su fila tomada: un cambio de costo a
        // la vez espera a este guardado o éste ve el nuevo. Si ya no sirve (en $0 o en otra unidad), se le pide al DUEÑO su precio.
        const [insumo] = await tx.$queryRaw<{ costPerUnit: Prisma.Decimal | null; unit: string }[]>`
          SELECT "costPerUnit", "unit"::text AS unit FROM "RawMaterial" WHERE id = ${data.rawMaterialId} FOR SHARE`
        precio = insumo && insumo.unit === data.unit && new Decimal(insumo.costPerUnit ?? 0).gt(0) ? insumo.costPerUnit : null
      }
      // Codex r9 #4: la hora con que se decide se toma DESPUÉS de esperar esos candados: una tarifa programada que empezó mientras
      // tanto ya cuenta como la de hoy (y da 409 si no es la que el DUEÑO vio).
      ahora = new Date()
      inicio = ahora
      // D3: guardar un insumo en el panel no pisa el precio propio del proveedor ni su tarifa programada. Decide con la MISMA tarifa
      // que el reorden lee hoy (la vigente más nueva; Codex r7 y r8). D2 (founder «A», Codex r5 #1 y #2): el costo del insumo entra
      // SÓLO si hoy no tiene ninguna, aunque la suya esté en otra unidad o en $0 (ésa se corrige escribiendo su precio); si sólo tiene
      // una programada, el costo vale hasta que ésa empieza. Lo decide aquí, no el panel: su copia de la ficha puede venir tarde o vieja.
      const deHoy = await tx.supplierPricing.findFirst({
        where: { supplierId, rawMaterialId: data.rawMaterialId, ...tarifaVigente(ahora) },
        orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }],
      })
      const proxima = await tx.supplierPricing.findFirst({
        where: { ...deEsteInsumo, effectiveFrom: { gt: ahora } },
        orderBy: [{ effectiveFrom: 'asc' }, { id: 'asc' }],
      })
      if (cambiaPrecio) {
        // D2: si otro la cambió mientras el DUEÑO editaba, no se pisa. Si la vigente ya trae justo lo que pide (su guardado anterior sí
        // llegó y perdió la respuesta), no hay nada que cambiar; se compara como lo guarda la columna, a 8 decimales (Codex r1 #7).
        const pedido = new Decimal(data.pricePerUnit).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD)
        if (deHoy && deHoy.unit === data.unit && new Decimal(deHoy.pricePerUnit).eq(pedido)) return { pricing: deHoy, creada: false }
        if ((deHoy?.id ?? null) !== data.replacesPricingId) {
          throw new AppError(
            deHoy
              ? `El precio de este proveedor cambió mientras editabas: ahora es $${precioEnTexto(new Decimal(deHoy.pricePerUnit))}. Vuelve a abrir el insumo.`
              : 'Este proveedor ya no tiene un precio vigente para este insumo. Vuelve a abrir el insumo.',
            409,
            true,
            'SUPPLIER_PRICE_CHANGED',
            deHoy ? { pricingId: deHoy.id, pricePerUnit: new Decimal(deHoy.pricePerUnit).toNumber(), unit: deHoy.unit } : null,
          )
        }
        // Codex r2 #1: el mínimo se mide en la unidad de la tarifa; si se corrige la unidad, «desde 10 L» no se vuelve «desde 10 kg».
        condiciones =
          deHoy && deHoy.unit === data.unit ? { minimumQuantity: deHoy.minimumQuantity, bulkDiscount: deHoy.bulkDiscount } : undefined
      } else {
        if (deHoy) return { pricing: deHoy, creada: false }
      }
      // Corrige la de hoy y no toca lo programado: se va lo que vale hoy y la nueva dura hasta que empieza la siguiente programada,
      // que es la decisión del proveedor (D46: dos activas no se pisan, valen por fecha).
      await tx.supplierPricing.updateMany({
        where: { ...tarifaVigente(ahora), supplierId, rawMaterialId: data.rawMaterialId },
        data: { active: false, effectiveTo: ahora },
      })
      antes = deHoy
      if (proxima && !(data.effectiveTo && new Date(data.effectiveTo) < proxima.effectiveFrom)) {
        hasta = proxima.effectiveFrom
        siguiente = proxima
      }
    } else if (inicio > ahora) {
      // D46 (hz:77bc0e80:D46): una tarifa programada no apaga la de hoy (el insumo se quedaba sin precio hasta esa fecha). Reemplaza a
      // lo programado para esa fecha o después, y la que vale hoy termina cuando empieza la nueva.
      await tx.supplierPricing.updateMany({
        where: { ...deEsteInsumo, effectiveFrom: { gte: desde } },
        data: { active: false, effectiveTo: ahora },
      })
      await tx.supplierPricing.updateMany({
        where: { ...deEsteInsumo, effectiveFrom: { lt: desde }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: desde } }] },
        data: { effectiveTo: desde },
      })
    } else {
      // Deactivate existing pricing for the same raw material from this supplier
      await tx.supplierPricing.updateMany({ where: deEsteInsumo, data: { active: false, effectiveTo: ahora } })
    }

    // Sólo con `onlyIfMissing` y sin costo guardado útil: la transacción se deshace y nada cambia (Codex r7 #3).
    if (precio === null)
      throw new BadRequestError('El insumo no tiene costo: escribe el precio de este proveedor.', 'SUPPLIER_PRICE_REQUIRED')
    const creada = await tx.supplierPricing.create({
      data: {
        supplierId,
        rawMaterialId: data.rawMaterialId,
        pricePerUnit: precio,
        unit: data.unit as Unit,
        minimumQuantity: condiciones?.minimumQuantity ?? data.minimumQuantity,
        bulkDiscount: condiciones ? condiciones.bulkDiscount : data.bulkDiscount,
        effectiveFrom: inicio,
        effectiveTo: hasta ?? (data.effectiveTo ? new Date(data.effectiveTo) : undefined),
      },
      include: {
        supplier: true,
        rawMaterial: true,
      },
    })
    actor?.revisar?.({ antes, queda: creada, siguiente })
    return { pricing: creada, creada: true }
  })
  const pricing = resultado.pricing
  if (!resultado.creada) return pricing

  // Un precio de compra nuevo (o programado) cambia lo que el reorden va a pedir: queda quién lo puso y desde cuándo vale.
  logAction({
    venueId,
    action: 'SUPPLIER_PRICING_CREATED',
    staffId: actor?.staffId,
    entity: 'SupplierPricing',
    entityId: pricing.id,
    data: {
      supplierId,
      rawMaterialId: data.rawMaterialId,
      pricePerUnit: Number(precio),
      unit: data.unit,
      effectiveFrom: pricing.effectiveFrom ?? data.effectiveFrom, // la que se guardó (con `onlyIfMissing`, el reloj del servidor)
      ...(actor?.source ? { source: actor.source } : {}),
    },
  })

  return pricing
}

/**
 * Get supplier pricing history for a raw material
 */
export async function getSupplierPricingHistory(venueId: string, rawMaterialId: string) {
  const rawMaterial = await prisma.rawMaterial.findFirst({
    where: {
      id: rawMaterialId,
      venueId,
    },
  })

  if (!rawMaterial) {
    throw new AppError(`Raw material not found`, 404)
  }

  const pricingHistory = await prisma.supplierPricing.findMany({
    where: {
      rawMaterialId,
    },
    include: {
      supplier: {
        select: {
          id: true,
          name: true,
          rating: true,
          leadTimeDays: true,
        },
      },
    },
    orderBy: {
      effectiveFrom: 'desc',
    },
  })

  return pricingHistory
}

/**
 * Precio que da el proveedor por ESTA cantidad (con su descuento por volumen). D42 (hz:77bc0e80:D42): la orden automática lleva
 * este mismo precio y el tope diario lo suma, así que va en Decimal y a 8 decimales, como la columna del renglón.
 */
export function precioPorEstaCantidad(
  pricing: { pricePerUnit: Decimal; minimumQuantity: Decimal; bulkDiscount: Decimal | null },
  quantity: number,
): number {
  return (
    quantity >= pricing.minimumQuantity.toNumber() && pricing.bulkDiscount
      ? pricing.pricePerUnit.mul(new Decimal(1).sub(pricing.bulkDiscount)).toDecimalPlaces(8)
      : pricing.pricePerUnit
  ).toNumber()
}

/** D46: la tarifa que vale en `asOf`: activa, ya empezó y no ha terminado. Dos activas del mismo insumo no se pisan: valen por fecha. */
export const tarifaVigente = (asOf: Date) =>
  ({
    active: true,
    effectiveFrom: { lte: asOf },
    OR: [{ effectiveTo: null }, { effectiveTo: { gt: asOf } }],
  }) satisfies Prisma.SupplierPricingWhereInput

type RatedSupplier = Pick<
  Supplier,
  'id' | 'name' | 'contactName' | 'email' | 'phone' | 'rating' | 'leadTimeDays' | 'reliabilityScore' | 'minimumOrder'
>
type RatedPricing = Pick<SupplierPricing, 'id' | 'unit' | 'pricePerUnit' | 'minimumQuantity' | 'bulkDiscount'>
type SupplierOffer = { supplier: RatedSupplier; pricing: RatedPricing }
type SupplierWeights = { priceWeight?: number; leadTimeWeight?: number; reliabilityWeight?: number }

/** Get best suppliers for a raw material based on price, lead time, and reliability. */
export async function getSupplierRecommendations(
  venueId: string,
  rawMaterialId: string,
  quantity: number = 1,
  weights?: SupplierWeights,
  asOf?: Date,
  db: Prisma.TransactionClient = prisma,
) {
  // Verify raw material exists
  const rawMaterial = await db.rawMaterial.findFirst({
    where: {
      id: rawMaterialId,
      venueId,
    },
  })

  if (!rawMaterial) {
    throw new AppError(`Raw material not found`, 404)
  }

  // D46: siempre la tarifa vigente (antes, sin fecha, el panel podía recomendar con una que aún no empezaba).
  const currentPricing = {
    rawMaterialId,
    pricePerUnit: { gte: 0 },
    // Sin fecha, «ahora» es el momento de leer: con la hora de llegada, un precio guardado «desde ahora» en medio dejaba la lista vacía.
    ...tarifaVigente(asOf ?? new Date()),
  } satisfies Prisma.SupplierPricingWhereInput

  // Get all active suppliers with pricing for this material
  const suppliers = await db.supplier.findMany({
    where: {
      venueId,
      active: true,
      deletedAt: null, // the auto-reorder cron buys from here: a deleted supplier must not supply
      pricing: {
        some: currentPricing,
      },
    },
    include: {
      pricing: {
        where: currentPricing,
        orderBy: [{ effectiveFrom: 'desc' }, { id: 'desc' }],
        take: 1,
      },
    },
  })

  return rankSupplierOffers(
    suppliers.map(supplier => ({ supplier, pricing: supplier.pricing[0] })),
    quantity,
    weights,
  )
}

/** Latest eligible price per supplier and candidate, including delivery times from the same snapshot. */
export async function getReorderSupplierOffers(db: Prisma.TransactionClient, venueId: string, materialIds: string[], asOf: Date) {
  const offers = await db.$queryRaw<(RatedSupplier & Omit<RatedPricing, 'id'> & { pricingId: string; rawMaterialId: string })[]>`
    SELECT DISTINCT ON (p."rawMaterialId", p."supplierId") p."rawMaterialId", p.id AS "pricingId", p.unit,
      p."pricePerUnit", p."minimumQuantity", p."bulkDiscount", s.id, s.name, s."contactName", s.email, s.phone,
      s.rating, s."leadTimeDays", s."reliabilityScore", s."minimumOrder"
    FROM "SupplierPricing" p
    JOIN "Supplier" s ON s.id = p."supplierId"
    WHERE s."venueId" = ${venueId} AND s.active AND s."deletedAt" IS NULL
      AND p."rawMaterialId" = ANY(${materialIds}::text[]) AND p.active AND p."pricePerUnit" >= 0
      AND p."effectiveFrom" <= ${utcTs(asOf)} AND (p."effectiveTo" IS NULL OR p."effectiveTo" > ${utcTs(asOf)})
    ORDER BY p."rawMaterialId", p."supplierId", p."effectiveFrom" DESC, p.id DESC
  `
  const byMaterial = new Map<string, SupplierOffer[]>()
  for (const { rawMaterialId, pricingId, unit, pricePerUnit, minimumQuantity, bulkDiscount, ...supplier } of offers) {
    const offer = { supplier, pricing: { id: pricingId, unit, pricePerUnit, minimumQuantity, bulkDiscount } }
    const group = byMaterial.get(rawMaterialId)
    if (group) group.push(offer)
    else byMaterial.set(rawMaterialId, [offer])
  }
  return byMaterial
}

export function rankSupplierOffers(offers: SupplierOffer[], quantity: number, weights?: SupplierWeights) {
  const { priceWeight = 0.5, leadTimeWeight = 0.2, reliabilityWeight = 0.3 } = weights ?? {}
  const prices = offers.map(({ pricing }) => precioPorEstaCantidad(pricing, quantity))
  const leadTimes = offers.map(({ supplier }) => supplier.leadTimeDays)
  const minPrice = Math.min(...prices)
  const maxPrice = Math.max(...prices)
  const minLeadTime = Math.min(...leadTimes)
  const maxLeadTime = Math.max(...leadTimes)

  const recommendations = offers.map(({ supplier, pricing }, index) => {
    const effectivePrice = prices[index]
    const totalCost = effectivePrice * quantity

    // Normalize metrics to 0-100 scale
    // Price score: Lower is better (inverse relationship)
    // El mismo precio que se compara arriba (Codex r1 #8: con dos cálculos distintos, un casi empate daba 0 y 0).
    const priceScore = maxPrice === minPrice ? 100 : ((maxPrice - effectivePrice) / (maxPrice - minPrice)) * 100

    // Lead time score: Faster is better (inverse relationship)
    const leadTimeScore = maxLeadTime === minLeadTime ? 100 : ((maxLeadTime - supplier.leadTimeDays) / (maxLeadTime - minLeadTime)) * 100

    // Reliability score: Higher is better (direct relationship)
    // El 0 es un dato (hz:b269897f:D10): un proveedor calificado en 0 no se recomienda como si tuviera 0.5.
    const reliabilityScore = (supplier.reliabilityScore?.toNumber() ?? 0.5) * 100

    // Calculate weighted total score
    const totalScore = priceScore * priceWeight + leadTimeScore * leadTimeWeight + reliabilityScore * reliabilityWeight

    return {
      supplier: {
        id: supplier.id,
        name: supplier.name,
        contactName: supplier.contactName,
        email: supplier.email,
        phone: supplier.phone,
        rating: supplier.rating?.toNumber() || null,
        leadTimeDays: supplier.leadTimeDays,
        reliabilityScore: supplier.reliabilityScore?.toNumber() ?? null,
        minimumOrder: supplier.minimumOrder?.toNumber() || null,
      },
      pricing: {
        id: pricing.id,
        pricePerUnit: pricing.pricePerUnit.toNumber(),
        unit: pricing.unit,
        minimumQuantity: pricing.minimumQuantity.toNumber(),
        bulkDiscount: pricing.bulkDiscount?.toNumber() || null,
        effectivePrice,
      },
      analysis: {
        quantity,
        totalCost,
        estimatedDeliveryDays: supplier.leadTimeDays,
        meetsMinimumOrder: supplier.minimumOrder ? totalCost >= supplier.minimumOrder.toNumber() : true,
        scores: {
          priceScore: Math.round(priceScore * 10) / 10,
          leadTimeScore: Math.round(leadTimeScore * 10) / 10,
          reliabilityScore: Math.round(reliabilityScore * 10) / 10,
          totalScore: Math.round(totalScore * 10) / 10,
        },
      },
    }
  })

  // Sort by total score descending
  recommendations.sort((a, b) => b.analysis.scores.totalScore - a.analysis.scores.totalScore)

  return recommendations
}

/**
 * Calculate supplier performance metrics
 */
export async function getSupplierPerformance(venueId: string, supplierId: string, startDate?: Date, endDate?: Date) {
  const supplier = await prisma.supplier.findFirst({
    where: {
      id: supplierId,
      venueId,
    },
  })

  if (!supplier) {
    throw new AppError(`Supplier not found`, 404)
  }

  const dateFilter = {
    ...(startDate && { gte: startDate }),
    ...(endDate && { lte: endDate }),
  }

  // Get all purchase orders in date range
  const purchaseOrders = await prisma.purchaseOrder.findMany({
    where: {
      supplierId,
      venueId,
      ...(Object.keys(dateFilter).length > 0 && { orderDate: dateFilter }),
    },
    include: {
      items: true,
    },
  })

  if (purchaseOrders.length === 0) {
    return {
      supplierId: supplier.id,
      supplierName: supplier.name,
      period: { startDate, endDate },
      orderCount: 0,
      totalSpent: 0,
      averageOrderValue: 0,
      onTimeDeliveryRate: 0,
      // The new metrics go out as null, not 0: "there is nothing to compute it from" and
      // "it filled 0%" are different things, and confusing them sinks a supplier that was
      // just created. `onTimeDeliveryRate` stays at 0 because the dashboard already consumes
      // it and changing its type would break deployed clients.
      ordersWithoutCommittedDate: 0,
      fillRate: null,
      otifRate: null,
      linesFullyDelivered: 0,
      linesShort: 0,
      qualityScore: supplier.reliabilityScore?.toNumber() || 0,
    }
  }

  // Calculate metrics
  const totalSpent = purchaseOrders.reduce((sum, po) => sum.add(po.total), new Decimal(0))
  const averageOrderValue = totalSpent.div(purchaseOrders.length)

  // On-time delivery (the "OT" in OTIF).
  //
  // 🔴 This used to return `false` when the committed date was missing, and that `false`
  // dropped out of the numerator but STAYED in the denominator: a supplier nobody ever set a
  // date for showed up at 0% on-time. This is a metric people use to decide who to buy from
  // — grading someone badly over data that was never captured is worse than not grading them
  // at all. Orders with no committed date are now left OUT of the calculation and reported
  // separately, so the missing data is visible.
  const completedOrders = purchaseOrders.filter(po => po.status === 'RECEIVED')
  const ratableOrders = completedOrders.filter(po => po.receivedDate && po.expectedDeliveryDate)
  const ordersWithoutCommittedDate = completedOrders.length - ratableOrders.length
  const onTimeOrders = ratableOrders.filter(po => new Date(po.receivedDate!) <= new Date(po.expectedDeliveryDate!))
  const onTimeDeliveryRate = ratableOrders.length > 0 ? (onTimeOrders.length / ratableOrders.length) * 100 : 0

  // Fill rate (the "IF" in OTIF): out of what was ordered, how much actually arrived.
  //
  // It is capped PER LINE at 100%: if the supplier over-ships one item and under-ships
  // another, the surplus CANNOT paper over the shortfall. Without that cap, an awful fill
  // plus one over-delivery can come out at 100% and the buyer never finds out.
  let totalOrdered = new Decimal(0)
  let totalFilled = new Decimal(0)
  let linesFullyDelivered = 0
  let linesShort = 0

  for (const po of completedOrders) {
    for (const item of po.items) {
      // Lo pedido al principio: una orden cerrada con «Cerrar lo que falta» sigue contando lo que no llegó (hz:5e629f81:D1).
      const ordered = new Decimal(item.quantityOrderedOriginal ?? item.quantityOrdered)
      if (ordered.lessThanOrEqualTo(0)) continue
      const received = new Decimal(item.quantityReceived ?? 0)
      const credited = Decimal.min(received, ordered) // the per-line cap
      totalOrdered = totalOrdered.add(ordered)
      totalFilled = totalFilled.add(credited)
      if (credited.equals(ordered)) linesFullyDelivered++
      else linesShort++
    }
  }

  const fillRate = totalOrdered.greaterThan(0) ? totalFilled.div(totalOrdered).mul(100).toNumber() : null

  // OTIF: orders that arrived on time AND complete. It is the number a buyer actually uses,
  // because "on time but incomplete" is no good to operate with.
  const otifOrders = ratableOrders.filter(po => {
    const onTime = new Date(po.receivedDate!) <= new Date(po.expectedDeliveryDate!)
    const complete = po.items.every(i =>
      new Decimal(i.quantityReceived ?? 0).greaterThanOrEqualTo(new Decimal(i.quantityOrderedOriginal ?? i.quantityOrdered)),
    )
    return onTime && complete
  })
  const otifRate = ratableOrders.length > 0 ? (otifOrders.length / ratableOrders.length) * 100 : null

  return {
    supplierId: supplier.id,
    supplierName: supplier.name,
    rating: supplier.rating?.toNumber() || null,
    period: { startDate, endDate },
    orderCount: purchaseOrders.length,
    totalSpent: totalSpent.toNumber(),
    averageOrderValue: averageOrderValue.toNumber(),
    onTimeDeliveryRate: Math.round(onTimeDeliveryRate * 10) / 10,
    // How many received orders fell outside the on-time calculation for lacking a committed
    // date. If this number is high, on-time delivery is not representative and whoever reads
    // it has to know that.
    ordersWithoutCommittedDate,
    fillRate: fillRate === null ? null : Math.round(fillRate * 10) / 10,
    otifRate: otifRate === null ? null : Math.round(otifRate * 10) / 10,
    linesFullyDelivered,
    linesShort,
    completedOrders: completedOrders.length,
    pendingOrders: purchaseOrders.filter(po => po.status === 'DRAFT' || po.status === 'SENT' || po.status === 'CONFIRMED').length,
    cancelledOrders: purchaseOrders.filter(po => po.status === 'CANCELLED').length,
    qualityScore: (supplier.reliabilityScore?.toNumber() || 0) * 100,
  }
}
