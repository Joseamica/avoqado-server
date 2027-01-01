/**
 * Customer Dashboard Controller
 *
 * Thin HTTP orchestration layer.
 * Extracts req data → Calls service → Sends response.
 *
 * Business logic lives in customer.dashboard.service.ts (HTTP-agnostic).
 *
 * @see src/controllers/dashboard/venue.dashboard.controller.ts:1-21 - Thin controller pattern explained
 */

import { NextFunction, Request, Response } from 'express'
import { ForbiddenError } from '@/errors/AppError'
import { tienePermisoEnVenue } from '@/middlewares/permissionFlag.middleware'
import { veElContacto } from '@/middlewares/veElContacto'
import * as customerService from '@/services/dashboard/customer.dashboard.service'
import { previewEliminacion } from '@/services/customers/eliminarCliente'
import { importarClientas, previsualizar } from '@/services/customers/importar/importarClientas'

/**
 * GET /api/dashboard/:venueId/customers
 * Get all customers with pagination and filters
 */
export async function getCustomers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const { page, pageSize, limit, search, customerGroupId, noGroup, tags, sortBy, sortOrder, hasPendingBalance } = req.query
    // `limit` = alias de `pageSize` (Android/iOS mandan ?limit=50 desde siempre y se ignoraba: salían 20). `pageSize` gana.
    // El tope de 100 lo pone el servicio. En la ruta del dashboard, `CustomersQuerySchema` no declara `limit` y lo quita.
    const tamanoPedido = pageSize ?? limit

    const result = await customerService.getCustomers(
      venueId,
      page ? Number(page) : undefined,
      tamanoPedido ? Number(tamanoPedido) : undefined,
      search as string | undefined,
      customerGroupId as string | undefined,
      noGroup as boolean | undefined,
      tags as string | undefined,
      sortBy as 'createdAt' | 'totalSpent' | 'visitCount' | 'lastVisit' | undefined,
      sortOrder as 'asc' | 'desc' | undefined,
      hasPendingBalance as boolean | undefined,
      { sinContacto: !(await veElContacto(req)) },
    )

    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/dashboard/:venueId/customers/:customerId
 * Get a single customer by ID
 */
export async function getCustomerById(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, customerId } = req.params

    const customer = await customerService.getCustomerById(venueId, customerId)

    res.status(200).json(customer)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/dashboard/:venueId/customers
 * Create a new customer
 *
 * El actor sale de `authContext.userId` (patrón de `decideCustomerApproval` abajo): el
 * consentimiento de marketing que este endpoint pueda otorgar necesita quién lo capturó.
 *
 * También es el alta del POS (`POST /mobile/venues/:venueId/customers`), que llega sin pasar por Zod.
 */
export async function createCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const customerData = req.body
    const { userId } = (req as any).authContext

    // hz:2eb4740a:D14: un grupo da rebaja; entrar a uno desde el alta pide lo mismo que meterlo después.
    if (customerData.customerGroupId && !(await tienePermisoEnVenue(req, 'customer-groups:update'))) {
      throw new ForbiddenError('No tienes permiso para poner a un cliente en un grupo. Pídeselo a un gerente.', 'PERMISSION_DENIED')
    }

    const customer = await customerService.createCustomer(venueId, customerData, userId)
    const { consentWarning, ...rest } = customer as typeof customer & {
      consentWarning?: { code: string; reason: string }
    }

    res.status(201).json({
      message: 'Customer created successfully',
      customer: rest,
      ...(consentWarning ? { warning: consentWarning.code, reason: consentWarning.reason } : {}),
    })
  } catch (error) {
    next(error)
  }
}

/** hz:c222f6db:D1 · Importar clientas con su paquete: qué pasaría con cada renglón del Excel. No escribe. */
export async function previewCustomerImport(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const sinContacto = !(await veElContacto(req))
    res.status(200).json({ rows: await previsualizar(req.params.venueId, req.body.rows, { sinContacto }) })
  } catch (error) {
    next(error)
  }
}

/** Guarda una tanda. Contesta 200 con el resultado de cada renglón: uno que falla no detiene a los demás. */
export async function importCustomers(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { userId } = (req as any).authContext
    const sinContacto = !(await veElContacto(req))
    const rows = await importarClientas(req.params.venueId, req.body.rows, { staffId: userId, origen: 'PANEL' }, { sinContacto })
    res.status(200).json({ rows })
  } catch (error) {
    next(error)
  }
}

/**
 * PUT /api/dashboard/:venueId/customers/:customerId
 * Update an existing customer
 *
 * El actor sale de `authContext.userId`, igual que en create — necesario si el update
 * cambia `marketingConsent` (grant/revoke vía consent.service).
 */
export async function updateCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, customerId } = req.params
    const updateData = req.body
    const { userId } = (req as any).authContext

    const customer = await customerService.updateCustomer(venueId, customerId, updateData, userId, {
      sinContacto: !(await veElContacto(req)),
      puedeCambiarGrupo: await tienePermisoEnVenue(req, 'customer-groups:update'),
    })
    const { consentWarning, ...rest } = customer as typeof customer & {
      consentWarning?: { code: string; reason: string }
    }

    res.status(200).json({
      message: 'Customer updated successfully',
      customer: rest,
      ...(consentWarning ? { warning: consentWarning.code, reason: consentWarning.reason } : {}),
    })
  } catch (error) {
    next(error)
  }
}

/**
 * DELETE /api/dashboard/:venueId/customers/:customerId
 * Soft delete a customer (set active=false)
 */
export async function deleteCustomer(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, customerId } = req.params
    const { userId } = (req as any).authContext

    const result = await customerService.deleteCustomer(venueId, customerId, userId)

    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

/** GET …/customers/:customerId/deletion-preview — lo que ve el diálogo de «Eliminar cliente» (hz:575c6f3a:D1). */
export async function getCustomerDeletionPreview(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, customerId } = req.params
    res.status(200).json(await previewEliminacion(venueId, customerId))
  } catch (error) {
    next(error)
  }
}

/**
 * GET /api/dashboard/:venueId/customers/stats
 * Get customer statistics for dashboard
 */
export async function getCustomerStats(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params

    const stats = await customerService.getCustomerStats(venueId)

    res.status(200).json(stats)
  } catch (error) {
    next(error)
  }
}

/**
 * POST /api/dashboard/:venueId/customers/:customerId/settle-balance
 * Settle pending balance for a customer (mark pay-later orders as paid)
 */
/**
 * Fase 1 — la bandeja "En espera de aprobación".
 */
export async function getCustomersAwaitingApproval(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const { page, pageSize } = req.query as unknown as { page: number; pageSize: number }

    const result = await customerService.listCustomersAwaitingApproval(venueId, { page, pageSize })

    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

/**
 * Fase 1 — aprobar o rechazar a un cliente para que pueda reservar en línea.
 *
 * El actor sale de `authContext.userId` (NUNCA del body): quién aprobó es dato de auditoría
 * y no puede venir del cliente HTTP.
 */
export async function decideCustomerApproval(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, customerId } = req.params
    const { decision, reason, expectedVersion } = req.body
    const { userId } = (req as any).authContext

    const result = await customerService.decideCustomerApprovalFromDashboard(venueId, customerId, {
      decision,
      reason,
      expectedVersion,
      actorStaffId: userId,
    })

    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}

export async function settleCustomerBalance(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, customerId } = req.params
    const { notes } = req.body
    const { userId } = (req as any).authContext

    const result = await customerService.settleCustomerBalance(venueId, customerId, notes, userId)

    res.status(200).json(result)
  } catch (error) {
    next(error)
  }
}
