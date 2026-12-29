/**
 * Discount Dashboard Controller
 *
 * Thin controller layer - orchestrates HTTP, delegates to service.
 * Contains NO business logic, only:
 * - Request/response handling
 * - Calling service functions
 * - Error responses
 *
 * @see CLAUDE.md - Layered Architecture section
 * @see src/services/dashboard/discount.dashboard.service.ts - Business logic
 */

import { Request, Response, NextFunction } from 'express'
import * as discountService from '@/services/dashboard/discount.dashboard.service'
import { aparatosQuePonenSoloElDescuento } from '@/services/dashboard/descuentoEnLaCaja/aparatos.service'
import { listarDescuentosAplicados } from '../../services/dashboard/descuentosAplicados.service'
import { pideDiaDeNegocio } from '../../utils/diaDeNegocio'
import {
  getDiscountsQuerySchema,
  createDiscountBodySchema,
  updateDiscountBodySchema,
  assignDiscountToCustomerBodySchema,
} from '@/schemas/dashboard/discount.schema'

/**
 * Resolve the caller's StaffVenue.id from their Staff.id (authContext.userId) + venue.
 * Discount.createdById/DiscountCustomer.assignedById FK to StaffVenue.id (not Staff.id) —
 * `authContext` has no `staffVenueId` field (see security.ts's AuthContext), so reading it
 * directly always yields `undefined`.
 *
 * hz:0817eb11:D1: un dueño de la organización pasa `checkPermission` sin tener ficha en esta sucursal. Antes esto lanzaba y el
 * panel le daba un 500; ahora el registro queda sin ficha de autor (la columna es opcional) y la bitácora se firma con su persona
 * (`authContext.userId`), igual que el ajuste de sellos y la tool `create_discount` del MCP.
 */
async function getStaffVenueId(venueId: string, userId: string): Promise<string | undefined> {
  const prisma = (await import('../../utils/prismaClient')).default
  const sv = await prisma.staffVenue.findUnique({
    where: { staffId_venueId: { staffId: userId, venueId } },
    select: { id: true },
  })
  return sv?.id
}

// ==========================================
// DISCOUNT CRUD
// ==========================================

/**
 * GET /api/v1/dashboard/venues/:venueId/discounts
 * List all discounts with pagination and filtering
 */
export async function getDiscounts(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const query = getDiscountsQuerySchema.parse(req.query)

    const result = await discountService.getDiscounts(
      venueId,
      query.page,
      query.pageSize,
      query.search,
      query.type,
      query.scope,
      query.isAutomatic,
      query.active,
    )

    res.json(result)
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/dashboard/venues/:venueId/discounts/:discountId
 * Get single discount by ID
 */
export async function getDiscountById(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, discountId } = req.params

    const discount = await discountService.getDiscountById(venueId, discountId)

    res.json(discount)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/dashboard/venues/:venueId/discounts
 * Create a new discount
 */
export async function createDiscount(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const body = createDiscountBodySchema.parse(req.body)
    const authContext = (req as any).authContext
    const staffVenueId = authContext?.userId ? await getStaffVenueId(venueId, authContext.userId) : undefined

    const discount = await discountService.createDiscount(venueId, body, staffVenueId, authContext?.userId)

    res.status(201).json(discount)
  } catch (error) {
    next(error)
  }
}

/**
 * PUT /api/v1/dashboard/venues/:venueId/discounts/:discountId
 * Update an existing discount
 */
export async function updateDiscount(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, discountId } = req.params
    const body = updateDiscountBodySchema.parse(req.body)

    const discount = await discountService.updateDiscount(venueId, discountId, body)

    res.json(discount)
  } catch (error) {
    next(error)
  }
}

/**
 * DELETE /api/v1/dashboard/venues/:venueId/discounts/:discountId
 * Delete a discount
 */
export async function deleteDiscount(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, discountId } = req.params

    await discountService.deleteDiscount(venueId, discountId)

    res.status(204).send()
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/v1/dashboard/venues/:venueId/discounts/:discountId/clone
 * Clone a discount
 */
export async function cloneDiscount(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, discountId } = req.params
    const authContext = (req as any).authContext
    const staffVenueId = authContext?.userId ? await getStaffVenueId(venueId, authContext.userId) : undefined

    const discount = await discountService.cloneDiscount(venueId, discountId, staffVenueId, authContext?.userId)

    res.status(201).json(discount)
  } catch (error) {
    next(error)
  }
}

// ==========================================
// DISCOUNT STATISTICS
// ==========================================

/**
 * GET /api/v1/dashboard/venues/:venueId/discounts/stats
 * Get discount statistics
 */
export async function getDiscountStats(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params

    const stats = await discountService.getDiscountStats(venueId)

    res.json(stats)
  } catch (error) {
    next(error)
  }
}

/**
 * Reporte «Descuentos» (encargo f998c8): agrupado por motivo + lista paginada (tope del servidor). Query ya validada en la ruta.
 */
export async function getAppliedDiscounts(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params
    const q = req.query as Record<string, string | undefined>
    const reporte = await listarDescuentosAplicados(venueId, {
      from: q.from,
      to: q.to,
      reason: q.reason,
      page: q.page ? Number(q.page) : undefined,
      pageSize: q.pageSize ? Number(q.pageSize) : undefined,
      // Marca de versión (hz:117e7d39:D6): sólo el panel nuevo pide días de 4:00 a 4:00; un panel viejo sigue con calendario.
      diaDeNegocio: pideDiaDeNegocio(req.query),
    })
    res.json(reporte)
  } catch (error) {
    next(error)
  }
}

// ==========================================
// CUSTOMER DISCOUNT ASSIGNMENT
// ==========================================

/**
 * POST /api/v1/dashboard/venues/:venueId/discounts/:discountId/customers
 * Assign a discount to a customer
 */
export async function assignDiscountToCustomer(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, discountId } = req.params
    const body = assignDiscountToCustomerBodySchema.parse(req.body)
    const authContext = (req as any).authContext
    const staffVenueId = authContext?.userId ? await getStaffVenueId(venueId, authContext.userId) : undefined

    const assignment = await discountService.assignDiscountToCustomer(venueId, discountId, body.customerId, staffVenueId, {
      validFrom: body.validFrom,
      validUntil: body.validUntil,
      maxUses: body.maxUses,
      actorStaffId: authContext?.userId,
    })

    res.status(201).json(assignment)
  } catch (error) {
    next(error)
  }
}

/**
 * DELETE /api/v1/dashboard/venues/:venueId/discounts/:discountId/customers/:customerId
 * Remove a discount from a customer
 */
export async function removeDiscountFromCustomer(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, discountId, customerId } = req.params

    await discountService.removeDiscountFromCustomer(venueId, discountId, customerId)

    res.status(204).send()
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/dashboard/venues/:venueId/customers/:customerId/discounts
 * Get all discounts assigned to a customer
 */
export async function getCustomerDiscounts(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, customerId } = req.params

    const discounts = await discountService.getCustomerDiscounts(venueId, customerId)

    res.json(discounts)
  } catch (error) {
    next(error)
  }
}

// ==========================================
// AUTOMATIC DISCOUNTS
// ==========================================

/**
 * GET /api/v1/dashboard/venues/:venueId/discounts/automatic
 * Get all active automatic discounts
 */
export async function getActiveAutomaticDiscounts(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId } = req.params

    const discounts = await discountService.getActiveAutomaticDiscounts(venueId)

    res.json(discounts)
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/v1/dashboard/venues/:venueId/discounts/pos-devices
 * Which registers already put a marked discount by themselves (hz:3d4be3d8:D3)
 */
export async function getDiscountPosDevices(req: Request, res: Response, next: NextFunction) {
  try {
    res.json(await aparatosQuePonenSoloElDescuento(req.params.venueId))
  } catch (error) {
    next(error)
  }
}
