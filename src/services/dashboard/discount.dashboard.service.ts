/**
 * Discount Dashboard Service
 *
 * HTTP-agnostic business logic for discount management.
 * Controllers orchestrate HTTP, services contain logic.
 *
 * @see CLAUDE.md - Layered Architecture section
 * @see docs/CUSTOMER_DISCOUNT_IMPLEMENTATION_PLAN.md - Phase 2 specifications
 */

import prisma from '@/utils/prismaClient'
import { quedaHecho } from '@/utils/quedaHecho'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { cambiosDeDescuento, valorDeDescuento } from './cambiosDeDescuento'
import { CAMBIO_CRUZADO, dondeEscribir, esCambioCruzado, validarCambioDeDescuento, valorAlEditar } from './reglasDeDescuento'
import logger from '@/config/logger'
import { DiscountType, DiscountScope, OrderStatus, Prisma } from '@prisma/client'
import { logAction } from './activity-log.service'
import { esCompatibleConLigas } from './paymentLinkDiscount'
import { cuantasAplicaciones, PARTE_QUE_CUENTA } from '@/services/shared/aplicacionDelDescuento'
import { CAMPOS_PARA_ENTRAR_SOLO } from '@/services/shared/descuentoSoloEnLaCaja'
import {
  comoQueda,
  EN_LA_CAJA_SIN_CLIENTE,
  exigirQueNoSePongaSolo,
  exigirQuePuedaEntrarSolo,
  exigirQueSigaEntrandoSolo,
} from '@/services/shared/descuentoSoloEnLaCajaTx'
import { anotarDescuentoBorradoEnTx } from '@/services/shared/descuentoBorrado'
import { getContext } from '@/observability/executionContext'

// ==========================================
// TYPES & INTERFACES
// ==========================================

interface DiscountListItem {
  id: string
  name: string
  description: string | null
  type: DiscountType
  value: number
  scope: DiscountScope
  customerGroupId: string | null
  customerGroup: {
    id: string
    name: string
    color: string | null
  } | null
  isAutomatic: boolean
  autoApplyInPos: boolean
  priority: number
  validFrom: Date | null
  validUntil: Date | null
  maxTotalUses: number | null
  currentUses: number
  isStackable: boolean
  active: boolean
  createdAt: Date
  // Coupon codes count
  _count: {
    couponCodes: number
    customerDiscounts: number
    orderDiscounts: number
  }
  /** Si el descuento cabe en una liga de pago (lo usa el selector de ligas). */
  paymentLinkCompatibility?: { ok: boolean; razon: string | null }
}

interface PaginatedDiscountsResponse {
  data: DiscountListItem[]
  meta: {
    totalCount: number
    pageSize: number
    currentPage: number
    totalPages: number
    hasNextPage: boolean
    hasPrevPage: boolean
  }
}

interface CreateDiscountRequest {
  name: string
  description?: string
  type: DiscountType
  value: number
  scope?: DiscountScope
  // Target IDs
  targetItemIds?: string[]
  targetCategoryIds?: string[]
  targetModifierIds?: string[]
  targetModifierGroupIds?: string[]
  customerGroupId?: string
  // Automatic application
  isAutomatic?: boolean
  /** La CAJA lo pone sola al agregar el producto; `isAutomatic` manda en la tienda en línea. */
  autoApplyInPos?: boolean
  priority?: number
  // Rules
  minPurchaseAmount?: number
  maxDiscountAmount?: number
  minQuantity?: number
  // BOGO
  buyQuantity?: number
  getQuantity?: number
  getDiscountPercent?: number
  buyItemIds?: string[]
  getItemIds?: string[]
  // Time-based
  validFrom?: Date
  validUntil?: Date
  daysOfWeek?: number[]
  timeFrom?: string
  timeUntil?: string
  // Usage limits
  maxTotalUses?: number
  maxUsesPerCustomer?: number
  // Comp-specific
  requiresApproval?: boolean
  compReason?: string
  // Tax handling
  applyBeforeTax?: boolean
  modifyTaxBasis?: boolean
  // Stacking
  isStackable?: boolean
  stackPriority?: number
  // Status
  active?: boolean
}

interface UpdateDiscountRequest {
  name?: string
  description?: string | null
  type?: DiscountType
  value?: number
  scope?: DiscountScope
  targetItemIds?: string[]
  targetCategoryIds?: string[]
  targetModifierIds?: string[]
  targetModifierGroupIds?: string[]
  customerGroupId?: string | null
  isAutomatic?: boolean
  /** La CAJA lo pone sola al agregar el producto; `isAutomatic` manda en la tienda en línea. */
  autoApplyInPos?: boolean
  priority?: number
  minPurchaseAmount?: number | null
  maxDiscountAmount?: number | null
  minQuantity?: number | null
  buyQuantity?: number | null
  getQuantity?: number | null
  getDiscountPercent?: number | null
  buyItemIds?: string[]
  getItemIds?: string[]
  validFrom?: Date | null
  validUntil?: Date | null
  daysOfWeek?: number[]
  timeFrom?: string | null
  timeUntil?: string | null
  maxTotalUses?: number | null
  maxUsesPerCustomer?: number | null
  requiresApproval?: boolean
  compReason?: string | null
  applyBeforeTax?: boolean
  modifyTaxBasis?: boolean
  isStackable?: boolean
  stackPriority?: number
  active?: boolean
}

interface DiscountStatsResponse {
  totalDiscounts: number
  activeDiscounts: number
  automaticDiscounts: number
  totalRedemptions: number
  totalSaved: number
  topDiscounts: Array<{
    id: string
    name: string
    type: DiscountType
    redemptions: number
    totalSaved: number
  }>
}

// ==========================================
// DISCOUNT CRUD OPERATIONS
// ==========================================

/**
 * Get all discounts for a venue with pagination and filtering
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param page - Page number (1-indexed)
 * @param pageSize - Items per page
 * @param search - Search term (name, description)
 * @param type - Filter by discount type
 * @param scope - Filter by discount scope
 * @param isAutomatic - Filter by automatic flag
 * @param active - Filter by active status
 */
export async function getDiscounts(
  venueId: string,
  page: number = 1,
  pageSize: number = 20,
  search?: string,
  type?: DiscountType,
  scope?: DiscountScope,
  isAutomatic?: boolean,
  active?: boolean,
): Promise<PaginatedDiscountsResponse> {
  const skip = (page - 1) * pageSize

  // Build where clause
  const where: Prisma.DiscountWhereInput = {
    venueId,
    ...(search && {
      OR: [
        { name: { contains: search, mode: 'insensitive' as const } },
        { description: { contains: search, mode: 'insensitive' as const } },
      ],
    }),
    ...(type && { type }),
    ...(scope && { scope }),
    ...(isAutomatic !== undefined && { isAutomatic }),
    ...(active !== undefined && { active }),
  }

  // Execute count and fetch in parallel
  const [totalCount, discounts] = await Promise.all([
    prisma.discount.count({ where }),
    prisma.discount.findMany({
      where,
      skip,
      take: pageSize,
      orderBy: [{ priority: 'desc' }, { createdAt: 'desc' }, { id: 'desc' }],
      include: {
        customerGroup: {
          select: {
            id: true,
            name: true,
            color: true,
          },
        },
        _count: {
          select: {
            couponCodes: true,
            customerDiscounts: true,
            orderDiscounts: true,
          },
        },
      },
    }),
  ])

  const totalPages = Math.ceil(totalCount / pageSize)

  return {
    data: discounts.map(d => {
      const compat = esCompatibleConLigas(d)
      return {
        ...d,
        value: Number(d.value),
        paymentLinkCompatibility: { ok: compat.ok, razon: compat.ok ? null : compat.razon },
      }
    }) as unknown as DiscountListItem[],
    meta: {
      totalCount,
      pageSize,
      currentPage: page,
      totalPages,
      hasNextPage: page < totalPages,
      hasPrevPage: page > 1,
    },
  }
}

/**
 * Get a single discount by ID
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param discountId - Discount ID
 * @throws NotFoundError if discount not found
 */
export async function getDiscountById(venueId: string, discountId: string) {
  const discount = await prisma.discount.findFirst({
    where: {
      id: discountId,
      venueId,
    },
    include: {
      customerGroup: {
        select: {
          id: true,
          name: true,
          color: true,
        },
      },
      couponCodes: {
        select: {
          id: true,
          code: true,
          maxUses: true,
          currentUses: true,
          validFrom: true,
          validUntil: true,
          active: true,
        },
        orderBy: { createdAt: 'desc' },
        take: 10,
      },
      customerDiscounts: {
        include: {
          customer: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              email: true,
              phone: true,
            },
          },
        },
        take: 10,
      },
      _count: {
        select: {
          couponCodes: true,
          customerDiscounts: true,
          orderDiscounts: true,
        },
      },
    },
  })

  if (!discount) {
    throw new NotFoundError('El descuento no existe')
  }

  // Uso: un agregado acotado (nunca se cargan filas). `pos` = todo lo que no vino de una liga de pago. hz:b0c28cec:D17 v2: sin las
  // cuentas anuladas o borradas (no se usó el descuento), como el reporte «Descuentos» y el tope por clienta.
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Una cuenta separada en dos es UN uso, no dos.
  const [uso] = await prisma.$queryRaw<Array<{ total: number; ligasPagadas: number }>>`
    SELECT ${cuantasAplicaciones()} AS total, ${cuantasAplicaciones(Prisma.sql`o.source::text = 'PAYMENT_LINK'`)} AS "ligasPagadas"
    FROM "OrderDiscount" od
    JOIN "Order" o ON o.id = od."orderId"
    WHERE od."discountId" = ${discountId} AND o."venueId" = ${venueId} AND ${PARTE_QUE_CUENTA}`
  const { total, ligasPagadas } = uso

  // Los mismos dos datos que frenan «Caja». `couponCodes` y `customerDiscounts` de arriba no sirven: traen 10 y también los apagados.
  const { couponCodes, customerDiscounts } = CAMPOS_PARA_ENTRAR_SOLO
  const activos = await prisma.discount.findUnique({ where: { id: discountId, venueId }, select: { couponCodes, customerDiscounts } })

  return {
    ...discount,
    hasActiveCoupon: !!activos?.couponCodes.length,
    hasAssignedCustomers: !!activos?.customerDiscounts.length,
    usage: { total, pos: total - ligasPagadas, ligasPagadas },
    value: Number(discount.value),
    minPurchaseAmount: discount.minPurchaseAmount ? Number(discount.minPurchaseAmount) : null,
    maxDiscountAmount: discount.maxDiscountAmount ? Number(discount.maxDiscountAmount) : null,
    getDiscountPercent: discount.getDiscountPercent ? Number(discount.getDiscountPercent) : null,
  }
}

/**
 * Create a new discount
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param data - Discount data
 * @param createdById - StaffVenue.id (ficha) de quien lo crea; puede faltar (dueño de la organización sin ficha aquí)
 * @param actorStaffId - Staff.id de quien lo crea: firma la bitácora (si falta, la ficha)
 */
export async function createDiscount(venueId: string, data: CreateDiscountRequest, createdById?: string, actorStaffId?: string) {
  const invalido = validarCambioDeDescuento(null, data as unknown as Record<string, unknown>)
  if (invalido) throw new BadRequestError(invalido)

  // Validate customer group if provided
  if (data.customerGroupId) {
    const group = await prisma.customerGroup.findFirst({
      where: { id: data.customerGroupId, venueId },
    })
    if (!group) {
      throw new BadRequestError('El grupo de clientes no existe en este negocio')
    }
  }

  // Validate BOGO configuration
  if (data.scope === 'QUANTITY' || data.buyQuantity || data.getQuantity) {
    if (!data.buyQuantity || !data.getQuantity) {
      throw new BadRequestError('Para «Compra X y lleva Y» indica cuántos se compran y cuántos se llevan')
    }
    if (data.getDiscountPercent === undefined) {
      data.getDiscountPercent = 100 // Default: free item
    }
  }

  // Validate time-based configuration
  if (data.timeFrom && !data.timeUntil) {
    throw new BadRequestError('Indica también la hora de fin del horario')
  }
  if (data.timeUntil && !data.timeFrom) {
    throw new BadRequestError('Indica también la hora de inicio del horario')
  }

  // Validate value based on type
  if (data.type === 'PERCENTAGE') {
    if (data.value < 0 || data.value > 100) {
      throw new BadRequestError('El porcentaje del descuento debe estar entre 0 y 100')
    }
  } else if (data.type === 'FIXED_AMOUNT') {
    if (data.value < 0) {
      throw new BadRequestError('El monto del descuento no puede ser negativo')
    }
  } else if (data.type === 'COMP') {
    data.value = 100 // Comp is always 100%
  }

  const discount = await withDeadlockRetry(
    async tx => {
      await exigirQuePuedaEntrarSolo(tx, { venueId, discountId: null, resultante: comoQueda(null, data) })
      const nuevo = await tx.discount.create({
        data: {
          venueId,
          name: data.name,
          description: data.description,
          type: data.type,
          value: data.value,
          scope: data.scope || 'ORDER',
          targetItemIds: data.targetItemIds || [],
          targetCategoryIds: data.targetCategoryIds || [],
          targetModifierIds: data.targetModifierIds || [],
          targetModifierGroupIds: data.targetModifierGroupIds || [],
          customerGroupId: data.customerGroupId,
          isAutomatic: data.isAutomatic ?? false,
          autoApplyInPos: data.autoApplyInPos ?? false,
          priority: data.priority ?? 0,
          minPurchaseAmount: data.minPurchaseAmount,
          maxDiscountAmount: data.maxDiscountAmount,
          minQuantity: data.minQuantity,
          buyQuantity: data.buyQuantity,
          getQuantity: data.getQuantity,
          getDiscountPercent: data.getDiscountPercent,
          buyItemIds: data.buyItemIds || [],
          getItemIds: data.getItemIds || [],
          validFrom: data.validFrom,
          validUntil: data.validUntil,
          daysOfWeek: data.daysOfWeek || [],
          timeFrom: data.timeFrom,
          timeUntil: data.timeUntil,
          maxTotalUses: data.maxTotalUses,
          maxUsesPerCustomer: data.maxUsesPerCustomer,
          requiresApproval: data.requiresApproval ?? false,
          compReason: data.compReason,
          applyBeforeTax: data.applyBeforeTax ?? true,
          modifyTaxBasis: data.modifyTaxBasis ?? true,
          isStackable: data.isStackable ?? false,
          stackPriority: data.stackPriority ?? 0,
          active: data.active ?? true,
          createdById,
        },
        include: {
          customerGroup: {
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
        },
      })
      await quedaHecho(tx, 'create_discount')
      return nuevo
    },
    { etiqueta: 'createDiscount' },
  )

  logger.info(`🎟️ Discount created: ${discount.name} (${discount.id}) for venue ${venueId}`)

  logAction({
    staffId: actorStaffId ?? createdById,
    venueId,
    action: 'DISCOUNT_CREATED',
    entity: 'Discount',
    entityId: discount.id,
    data: { name: discount.name, value: valorDeDescuento(discount), ...(discount.autoApplyInPos && { autoApplyInPos: true }) },
  })

  return {
    ...discount,
    value: Number(discount.value),
  }
}

/**
 * Update an existing discount
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param discountId - Discount ID
 * @param data - Update data
 * @throws NotFoundError if discount not found
 */
export async function updateDiscount(venueId: string, discountId: string, data: UpdateDiscountRequest) {
  // Check discount exists
  const existing = await prisma.discount.findFirst({
    where: { id: discountId, venueId },
  })
  if (!existing) {
    throw new NotFoundError('El descuento no existe')
  }
  const invalido = validarCambioDeDescuento(existing, data as unknown as Record<string, unknown>)
  if (invalido) throw new BadRequestError(invalido)

  // Validate customer group if provided
  if (data.customerGroupId) {
    const group = await prisma.customerGroup.findFirst({
      where: { id: data.customerGroupId, venueId },
    })
    if (!group) {
      throw new BadRequestError('El grupo de clientes no existe en este negocio')
    }
  }

  // Validate value based on type
  const type = data.type ?? existing.type
  const value = data.value ?? Number(existing.value)
  const valor = valorAlEditar(existing.type, data)

  if (type === 'PERCENTAGE') {
    if (value < 0 || value > 100) {
      throw new BadRequestError('El porcentaje del descuento debe estar entre 0 y 100')
    }
  } else if (type === 'FIXED_AMOUNT') {
    if (value < 0) {
      throw new BadRequestError('El monto del descuento no puede ser negativo')
    }
  }

  const discount = await withDeadlockRetry(
    async tx => {
      await exigirQueSigaEntrandoSolo(tx, { venueId, discountId, cambio: { ...data, value: valor } })
      return tx.discount.update({
        where: dondeEscribir(discountId, existing, data as unknown as Record<string, unknown>),
        data: {
          ...(data.name !== undefined && { name: data.name }),
          ...(data.description !== undefined && { description: data.description }),
          ...(data.type !== undefined && { type: data.type }),
          ...(valor !== undefined && { value: valor }),
          ...(data.scope !== undefined && { scope: data.scope }),
          ...(data.targetItemIds !== undefined && { targetItemIds: data.targetItemIds }),
          ...(data.targetCategoryIds !== undefined && { targetCategoryIds: data.targetCategoryIds }),
          ...(data.targetModifierIds !== undefined && { targetModifierIds: data.targetModifierIds }),
          ...(data.targetModifierGroupIds !== undefined && { targetModifierGroupIds: data.targetModifierGroupIds }),
          ...(data.customerGroupId !== undefined && { customerGroupId: data.customerGroupId }),
          ...(data.isAutomatic !== undefined && { isAutomatic: data.isAutomatic }),
          ...(data.autoApplyInPos !== undefined && { autoApplyInPos: data.autoApplyInPos }),
          ...(data.priority !== undefined && { priority: data.priority }),
          ...(data.minPurchaseAmount !== undefined && { minPurchaseAmount: data.minPurchaseAmount }),
          ...(data.maxDiscountAmount !== undefined && { maxDiscountAmount: data.maxDiscountAmount }),
          ...(data.minQuantity !== undefined && { minQuantity: data.minQuantity }),
          ...(data.buyQuantity !== undefined && { buyQuantity: data.buyQuantity }),
          ...(data.getQuantity !== undefined && { getQuantity: data.getQuantity }),
          ...(data.getDiscountPercent !== undefined && { getDiscountPercent: data.getDiscountPercent }),
          ...(data.buyItemIds !== undefined && { buyItemIds: data.buyItemIds }),
          ...(data.getItemIds !== undefined && { getItemIds: data.getItemIds }),
          ...(data.validFrom !== undefined && { validFrom: data.validFrom }),
          ...(data.validUntil !== undefined && { validUntil: data.validUntil }),
          ...(data.daysOfWeek !== undefined && { daysOfWeek: data.daysOfWeek }),
          ...(data.timeFrom !== undefined && { timeFrom: data.timeFrom }),
          ...(data.timeUntil !== undefined && { timeUntil: data.timeUntil }),
          ...(data.maxTotalUses !== undefined && { maxTotalUses: data.maxTotalUses }),
          ...(data.maxUsesPerCustomer !== undefined && { maxUsesPerCustomer: data.maxUsesPerCustomer }),
          ...(data.requiresApproval !== undefined && { requiresApproval: data.requiresApproval }),
          ...(data.compReason !== undefined && { compReason: data.compReason }),
          ...(data.applyBeforeTax !== undefined && { applyBeforeTax: data.applyBeforeTax }),
          ...(data.modifyTaxBasis !== undefined && { modifyTaxBasis: data.modifyTaxBasis }),
          ...(data.isStackable !== undefined && { isStackable: data.isStackable }),
          ...(data.stackPriority !== undefined && { stackPriority: data.stackPriority }),
          ...(data.active !== undefined && { active: data.active }),
        },
        include: {
          customerGroup: {
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
        },
      })
    },
    { etiqueta: 'updateDiscount' },
  ).catch(error => {
    throw esCambioCruzado(error) ? new ConflictError(CAMBIO_CRUZADO) : error
  })

  logger.info(`🎟️ Discount updated: ${discount.name} (${discount.id})`)

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'DISCOUNT_UPDATED',
    entity: 'Discount',
    entityId: discount.id,
    data: { name: discount.name, ...cambiosDeDescuento(existing, discount, data) },
  })

  return {
    ...discount,
    value: Number(discount.value),
  }
}

/**
 * Delete a discount
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param discountId - Discount ID
 * @throws NotFoundError if discount not found
 */
export async function deleteDiscount(venueId: string, discountId: string): Promise<void> {
  const existing = await prisma.discount.findFirst({
    where: { id: discountId, venueId },
  })
  if (!existing) {
    throw new NotFoundError('El descuento no existe')
  }

  await withDeadlockRetry(
    async tx => {
      const borrado = await tx.discount.delete({
        where: { id: discountId },
      })
      await anotarDescuentoBorradoEnTx(tx, borrado, getContext()?.userId)
    },
    { etiqueta: 'deleteDiscount' },
  )

  logger.info(`🗑️ Discount deleted: ${existing.name} (${discountId})`)
}

/**
 * Clone a discount (create a copy)
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param discountId - Discount ID to clone
 * @param createdById - StaffVenue.id (ficha) de quien lo clona; puede faltar (dueño de la organización sin ficha aquí)
 * @param actorStaffId - Staff.id de quien lo clona: firma la bitácora (si falta, la ficha)
 */
export async function cloneDiscount(venueId: string, discountId: string, createdById?: string, actorStaffId?: string) {
  const original = await prisma.discount.findFirst({
    where: { id: discountId, venueId },
  })
  if (!original) {
    throw new NotFoundError('El descuento no existe')
  }
  // «Duplicar» es crear: la copia no hereda un alcance o un límite que hoy ya no se permiten (Codex r2 #1, r5 #2).
  const invalido = validarCambioDeDescuento(null, original)
  if (invalido) throw new BadRequestError(`No se puede duplicar: ${invalido.charAt(0).toLowerCase()}${invalido.slice(1)}`)

  const clone = await withDeadlockRetry(
    tx =>
      tx.discount.create({
        data: {
          venueId,
          name: `${original.name} (copia)`,
          description: original.description,
          type: original.type,
          value: original.value,
          scope: original.scope,
          targetItemIds: original.targetItemIds,
          targetCategoryIds: original.targetCategoryIds,
          targetModifierIds: original.targetModifierIds,
          targetModifierGroupIds: original.targetModifierGroupIds,
          customerGroupId: original.customerGroupId,
          isAutomatic: original.isAutomatic,
          autoApplyInPos: false, // «Caja» se marca a mano en cada uno
          priority: original.priority,
          minPurchaseAmount: original.minPurchaseAmount,
          maxDiscountAmount: original.maxDiscountAmount,
          minQuantity: original.minQuantity,
          buyQuantity: original.buyQuantity,
          getQuantity: original.getQuantity,
          getDiscountPercent: original.getDiscountPercent,
          buyItemIds: original.buyItemIds,
          getItemIds: original.getItemIds,
          validFrom: original.validFrom,
          validUntil: original.validUntil,
          daysOfWeek: original.daysOfWeek,
          timeFrom: original.timeFrom,
          timeUntil: original.timeUntil,
          maxTotalUses: original.maxTotalUses,
          maxUsesPerCustomer: original.maxUsesPerCustomer,
          requiresApproval: original.requiresApproval,
          compReason: original.compReason,
          applyBeforeTax: original.applyBeforeTax,
          modifyTaxBasis: original.modifyTaxBasis,
          isStackable: original.isStackable,
          stackPriority: original.stackPriority,
          active: false, // Clone starts inactive
          currentUses: 0, // Reset usage counter
          createdById,
        },
        include: {
          customerGroup: {
            select: {
              id: true,
              name: true,
              color: true,
            },
          },
        },
      }),
    { etiqueta: 'cloneDiscount' },
  )

  logger.info(`🎟️ Discount cloned: ${original.name} -> ${clone.name} (${clone.id})`)

  logAction({
    staffId: actorStaffId ?? createdById,
    venueId,
    action: 'DISCOUNT_CLONED',
    entity: 'Discount',
    entityId: clone.id,
    data: { name: clone.name, clonedFromId: original.id },
  })

  return {
    ...clone,
    value: Number(clone.value),
  }
}

// ==========================================
// DISCOUNT STATISTICS
// ==========================================

/**
 * Get discount statistics for a venue
 *
 * @param venueId - Venue ID (multi-tenant filter)
 */
export async function getDiscountStats(venueId: string): Promise<DiscountStatsResponse> {
  // S9 (P2-5, codex-faseA-r6 #6): sólo las cuentas vivas. Una cancelada o borrada no dio el descuento (la cortesía de un folio que nunca
  // se pagó sumaba un canje y su ahorro); un folio revivido y pagado sí cuenta. Totales y top en la base (decisión 28 del plan): antes
  // se traían todas las filas del negocio para sumarlas en memoria.
  const vivas = {
    order: { venueId, status: { notIn: ['CANCELLED', 'DELETED'] as OrderStatus[] } },
  } satisfies Prisma.OrderDiscountWhereInput
  // 🔴 Encargo 04edc5 (founder «C»): la cortesía de Mesas deja el renglón en $0 SIN fila (la de Mostrador/«Cobrar» sí tiene su
  // fila COMP y ya cuenta). Mismo regalo, dos cifras: lo regalado en Mesas se suma al ahorro. Los canjes siguen siendo filas
  // (acciones): una fila COMP puede llevar uno o varios renglones y Mesas no deja fila, así que no hay una unidad común (Codex p2 #2).
  const cortesiaEnCero = { isCortesia: true, total: 0, discountAmount: { gt: 0 } } satisfies Prisma.OrderItemWhereInput
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Los canjes cuentan aplicaciones (una cuenta separada en dos es UNO) y el ahorro suma sus partes.
  const [totalDiscounts, activeDiscounts, automaticDiscounts, [totales], top, regaladoEnMesas] = await Promise.all([
    prisma.discount.count({ where: { venueId } }),
    prisma.discount.count({ where: { venueId, active: true } }),
    prisma.discount.count({ where: { venueId, isAutomatic: true, active: true } }),
    prisma.$queryRaw<Array<{ canjes: number; ahorro: Prisma.Decimal | null }>>`
      SELECT ${cuantasAplicaciones()} AS canjes, SUM(od.amount) AS ahorro
      FROM "OrderDiscount" od
      JOIN "Order" o ON o.id = od."orderId"
      WHERE o."venueId" = ${venueId} AND ${PARTE_QUE_CUENTA}`,
    prisma.$queryRaw<Array<{ discountId: string; canjes: number; ahorro: Prisma.Decimal }>>`
      SELECT od."discountId", ${cuantasAplicaciones()} AS canjes, SUM(od.amount) AS ahorro
      FROM "OrderDiscount" od
      JOIN "Order" o ON o.id = od."orderId"
      WHERE o."venueId" = ${venueId} AND od."discountId" IS NOT NULL AND ${PARTE_QUE_CUENTA}
      GROUP BY od."discountId"
      ORDER BY canjes DESC, od."discountId" ASC
      LIMIT 5`,
    prisma.orderItem.aggregate({ where: { ...cortesiaEnCero, order: vivas.order }, _sum: { discountAmount: true } }),
  ])

  const ids = top.map(t => t.discountId)
  const catalogo = ids.length
    ? await prisma.discount.findMany({
        where: { venueId, id: { in: ids } },
        select: { id: true, name: true, type: true },
        take: ids.length,
      })
    : []
  const porId = new Map(catalogo.map(d => [d.id, d]))
  const topDiscounts = top.flatMap(t => {
    const d = porId.get(t.discountId)
    return d ? [{ id: d.id, name: d.name, type: d.type, redemptions: t.canjes, totalSaved: Number(t.ahorro) }] : []
  })
  const totalRedemptions = totales.canjes
  const totalSaved = Number((Number(totales.ahorro ?? 0) + Number(regaladoEnMesas?._sum?.discountAmount ?? 0)).toFixed(2))

  return {
    totalDiscounts,
    activeDiscounts,
    automaticDiscounts,
    totalRedemptions,
    totalSaved,
    topDiscounts,
  }
}

// ==========================================
// CUSTOMER DISCOUNT ASSIGNMENT
// ==========================================

/**
 * Assign a discount to a customer
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param discountId - Discount ID
 * @param customerId - Customer ID
 * @param assignedById - Staff ID who assigned the discount
 * @param options - Optional validity overrides
 */
export async function assignDiscountToCustomer(
  venueId: string,
  discountId: string,
  customerId: string,
  assignedById?: string,
  options?: {
    validFrom?: Date
    validUntil?: Date
    maxUses?: number
    /** Staff.id de quien asigna: firma la bitácora (si falta, la ficha), con o sin ficha en la sucursal (hz:0817eb11:D1). */
    actorStaffId?: string
  },
) {
  const registrarAsignacion = (id: string, reasignado: boolean) =>
    logAction({
      staffId: options?.actorStaffId ?? assignedById,
      venueId,
      action: 'DISCOUNT_ASSIGNED_TO_CUSTOMER',
      entity: 'CustomerDiscount',
      entityId: id,
      data: { discountId, customerId, reasignado },
    })

  // Verify discount exists and belongs to venue
  const discount = await prisma.discount.findFirst({
    where: { id: discountId, venueId },
  })
  if (!discount) {
    throw new NotFoundError('El descuento no existe')
  }

  // Verify customer exists and belongs to venue
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, venueId },
  })
  if (!customer) {
    throw new NotFoundError('El cliente no existe')
  }

  // Check if already assigned
  const existing = await prisma.customerDiscount.findUnique({
    where: {
      customerId_discountId: { customerId, discountId },
    },
  })

  if (!existing?.active) exigirQueNoSePongaSolo(discount, EN_LA_CAJA_SIN_CLIENTE)

  const cambio = { maxUses: options?.maxUses }
  const invalido = validarCambioDeDescuento(existing, cambio)
  if (invalido) throw new BadRequestError(invalido)

  if (existing) {
    // Update existing assignment. El límite sólo se escribe si se manda: reescribir el leído pisaba el de otra edición
    // hecha en medio (Codex, diseño D14 v2 #2); si se manda, se escribe sólo si sigue como se leyó.
    const updated = await prisma.customerDiscount
      .update({
        where: dondeEscribir(existing.id, { maxUses: existing.maxUses }, cambio),
        data: {
          active: true,
          validFrom: options?.validFrom ?? existing.validFrom,
          validUntil: options?.validUntil ?? existing.validUntil,
          ...(options?.maxUses !== undefined && { maxUses: options.maxUses }),
          // Quien reasigna se queda como autor; sin ficha, null (no la ficha de quien la asignó antes).
          assignedById: assignedById ?? null,
        },
        include: {
          discount: { select: { id: true, name: true, type: true, value: true } },
          customer: { select: { id: true, firstName: true, lastName: true, email: true } },
        },
      })
      .catch(error => {
        throw esCambioCruzado(error) ? new ConflictError(CAMBIO_CRUZADO) : error
      })
    logger.info(`🎟️ Customer discount updated: ${discount.name} for customer ${customerId}`)
    registrarAsignacion(updated.id, true)
    return updated
  }

  // Create new assignment
  const assignment = await prisma.customerDiscount.create({
    data: {
      customerId,
      discountId,
      assignedById,
      validFrom: options?.validFrom,
      validUntil: options?.validUntil,
      maxUses: options?.maxUses,
    },
    include: {
      discount: { select: { id: true, name: true, type: true, value: true } },
      customer: { select: { id: true, firstName: true, lastName: true, email: true } },
    },
  })

  logger.info(`🎟️ Discount assigned to customer: ${discount.name} -> ${customerId}`)
  registrarAsignacion(assignment.id, false)

  return assignment
}

/**
 * Remove a discount from a customer
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param discountId - Discount ID
 * @param customerId - Customer ID
 */
export async function removeDiscountFromCustomer(venueId: string, discountId: string, customerId: string): Promise<void> {
  // Verify discount exists and belongs to venue
  const discount = await prisma.discount.findFirst({
    where: { id: discountId, venueId },
  })
  if (!discount) {
    throw new NotFoundError('El descuento no existe')
  }

  const assignment = await prisma.customerDiscount.findUnique({
    where: {
      customerId_discountId: { customerId, discountId },
    },
  })

  if (!assignment) {
    throw new NotFoundError('Ese cliente no tiene asignado este descuento')
  }

  await prisma.customerDiscount.delete({
    where: { id: assignment.id },
  })

  logger.info(`🗑️ Discount removed from customer: ${discount.name} from ${customerId}`)
}

/**
 * Get all discounts assigned to a customer
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param customerId - Customer ID
 */
export async function getCustomerDiscounts(venueId: string, customerId: string) {
  // Verify customer exists and belongs to venue
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, venueId },
  })
  if (!customer) {
    throw new NotFoundError('El cliente no existe')
  }

  const assignments = await prisma.customerDiscount.findMany({
    where: {
      customerId,
      discount: { venueId },
    },
    include: {
      discount: {
        select: {
          id: true,
          name: true,
          description: true,
          type: true,
          value: true,
          scope: true,
          validFrom: true,
          validUntil: true,
          active: true,
        },
      },
    },
    orderBy: { assignedAt: 'desc' },
  })

  return assignments.map(a => ({
    ...a,
    discount: {
      ...a.discount,
      value: Number(a.discount.value),
    },
  }))
}

// ==========================================
// AUTOMATIC DISCOUNTS
// ==========================================

/**
 * Get all automatic discounts for a venue that are currently valid
 *
 * @param venueId - Venue ID (multi-tenant filter)
 */
export async function getActiveAutomaticDiscounts(venueId: string) {
  const now = new Date()

  const discounts = await prisma.discount.findMany({
    where: {
      venueId,
      active: true,
      isAutomatic: true,
      AND: [
        // Valid from check
        { OR: [{ validFrom: null }, { validFrom: { lte: now } }] },
        // Valid until check
        { OR: [{ validUntil: null }, { validUntil: { gte: now } }] },
        // Usage limits check (can't use lt: field reference in Prisma, need raw query or skip)
        // For now, we'll filter in application code if needed
      ],
    },
    include: {
      customerGroup: {
        select: {
          id: true,
          name: true,
        },
      },
    },
    orderBy: [{ priority: 'desc' }, { createdAt: 'asc' }],
  })

  return discounts.map(d => ({
    ...d,
    value: Number(d.value),
    minPurchaseAmount: d.minPurchaseAmount ? Number(d.minPurchaseAmount) : null,
    maxDiscountAmount: d.maxDiscountAmount ? Number(d.maxDiscountAmount) : null,
    getDiscountPercent: d.getDiscountPercent ? Number(d.getDiscountPercent) : null,
  }))
}
