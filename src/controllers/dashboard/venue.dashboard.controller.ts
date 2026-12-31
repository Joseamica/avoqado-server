// src/controllers/dashboard/venue.dashboard.controller.ts

/**
 * Venue Dashboard Controller
 *
 * ⚠️ DESIGN PRINCIPLE: Thin Controller Pattern
 *
 * Controllers are HTTP orchestration layers that:
 * 1. Extract data from HTTP request (req.body, req.params, req.authContext)
 * 2. Call service layer with clean data (no HTTP concepts)
 * 3. Send HTTP response (res.status(...).json(...))
 * 4. Pass errors to global error handler (next(error))
 *
 * Controllers should NOT:
 * ❌ Contain business logic (belongs in services)
 * ❌ Access database directly (use services)
 * ❌ Perform complex validations (use Zod schemas + middleware)
 *
 * Why thin controllers?
 * - Business logic is reusable (services can be called from CLI, tests, etc.)
 * - Easier to test (mock services instead of HTTP)
 * - Clear separation of concerns (HTTP ≠ Business Logic)
 */
import { NextFunction, Request, Response } from 'express'
import * as venueDashboardService from '../../services/dashboard/venue.dashboard.service'
import { puedeVerDocumentosKyc } from '../../services/dashboard/venueKyc.service'
import * as planStateService from '../../services/dashboard/planState.service'
import { cotizacionDeTuPlanSinRomper, versionDeTuPlanSinRomper } from '../../services/billing/cotizacionDeLaOferta'
import { LECTURA_ACOTADA } from '../../services/billing/tarjetaQueCobraria'
import { conElPlanDeLaV2 } from '../../services/billing/planOfferV2'
import { getVenuePlanInfo } from '../../services/access/basePlan.service'
import { MODULE_CODES, moduleService } from '../../services/modules/module.service'
import * as seatReconciliationService from '../../services/dashboard/seatReconciliation.service'
import { quienSeQuedaAlComprar } from '../../services/planesLibres/compraDePlan.service'
import type { CancellationInput } from '@/services/shared/cancellationReason'
import { vistaDeDatosDeLaSucursal } from '../../middlewares/permisoDelGuardadoDeLaSucursal.middleware'
import { sinCamposReservados } from '../../services/access/camposReservados'
import { CreateVenueDto, ListVenuesQueryDto, ConvertDemoVenueDto } from '../../schemas/dashboard/venue.schema'
import { EnhancedCreateVenueBody } from '../../schemas/dashboard/cost-management.schema'
import logger from '../../config/logger'
import AppError from '../../errors/AppError'
import { toLegacyVenuePayload } from '../../utils/legacyProductPayload'
import { esSuperadminDeLaSesion } from '../../services/access/rolVigente'
import { esPanelConSucursal } from '../../services/access/duenoDeEstaOrganizacion'
import { resolveRequestVenueId, staffHasPermissionInVenue } from '../../middlewares/checkPermission.middleware'
import { ForbiddenError } from '../../errors/AppError'

export async function listVenues(req: Request<{}, any, any, ListVenuesQueryDto>, res: Response, next: NextFunction): Promise<void> {
  try {
    const sesion = req.authContext
    // hz:025bca09:D2: la sucursal que `checkPermission('venues:read')` acaba de validar en esta misma petición.
    const venueId = sesion ? resolveRequestVenueId(req as unknown as Request, sesion) : undefined
    if (!sesion?.orgId || !venueId) {
      return next(new Error('Contexto del negocio no encontrado...'))
    }
    // Una sesión de aparato (POS, TPV) o la de la ayuda por WhatsApp es de UNA sucursal: nunca lista otra (Codex r3 #1).
    const deAparato = !!(sesion.origen || sesion.terminalSerialNumber) || sesion.venueId === 'support-personal'
    if (deAparato && venueId !== sesion.venueId) {
      res.status(200).json([])
      return
    }
    const queryOptions: ListVenuesQueryDto = req.query // ya validado

    const venues = await venueDashboardService.listVenuesForOrganization(sesion.orgId, venueId, queryOptions)

    res.status(200).json(venues.map(toLegacyVenuePayload))
  } catch (error) {
    next(error) // 6. Manejo de error HTTP (Controller)
  }
}

export async function createVenue(req: Request<{}, any, CreateVenueDto>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId // 1. Extraer de req (Controller)
    if (!orgId) {
      // 2. Sanity check básico (Controller)
      return next(new Error('Contexto del negocio no encontrado...'))
    }
    const venueData: CreateVenueDto = req.body // 3. Extraer de req (Controller, ya validado)

    // 4. Llamada al servicio con datos limpios (Controller delega)
    const newVenue = await venueDashboardService.createVenueForOrganization(orgId, venueData)

    res.status(201).json(toLegacyVenuePayload(newVenue)) // 5. Enviar respuesta HTTP (Controller)
  } catch (error) {
    next(error) // 6. Manejo de error HTTP (Controller)
  }
}

/**
 * ¿La ficha se busca sin el filtro de la organización de la sesión? (hz:0817eb11:D4)
 *
 * El superadmin, siempre. Y la sesión del PANEL de la propia persona: su ruta ya pasó `checkPermission('venues:read')` contra
 * ESTA sucursal (`:venueId`), y el panel cambia de sucursal desde la liga sin cambiar la sesión, así que un dueño con dos
 * organizaciones recibía 404 («Este registro ya no existe» en Documentación Fiscal). Una sesión de alcance limitado (PIN de la
 * TPV o del POS, la ayuda por WhatsApp, «Ver como») o una sin sucursal todavía (`pending`, `pending-invitation`) conserva el
 * filtro: `checkPermission` mira la CUENTA, no el alcance de esa sesión (Codex r1 y r2 de D4).
 */
async function sinFiltroDeOrganizacion(sesion: Request['authContext']): Promise<boolean> {
  return esPanelConSucursal(sesion) || esSuperadminDeLaSesion(sesion)
}

/**
 * Las 13 rutas de hz:82a72277:D2 (editar, borrar, plan, tarjetas, suspender, cerrar, reactivar) sobre la sucursal de la liga.
 * Rumbo A del founder, tras la parada de Codex r5: como el selector de sucursal, una sucursal de OTRA organización sólo si está
 * operativa. Suspendida o cerrada conserva el filtro (el 404 de antes de D2); el superadmin, siempre, como en el selector. Una de la
 * propia organización la encuentra igual el filtro. La ficha (`getVenueById`, D4) sigue con `sinFiltroDeOrganizacion`: sólo lee.
 * Reactivar acepta además la SUSPENDED (`oSuspendida`): es la salida de lo que la misma liga dejó suspender; sin eso la pantalla
 * «Suspendido» ofrecía «Reactivar Establecimiento» y contestaba «no existe» (full-testing de D2). La de Avoqado (ADMIN_SUSPENDED)
 * y la cerrada siguen con el filtro.
 */
async function sinFiltroParaEscribir(
  sesion: Request['authContext'],
  venueId: string,
  opciones: { oSuspendida?: boolean } = {},
): Promise<boolean> {
  if (!(await sinFiltroDeOrganizacion(sesion))) return false
  return (await venueDashboardService.sucursalOperativa(venueId, opciones)) || esSuperadminDeLaSesion(sesion)
}

export async function getVenueById(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId // 1. Extraer de req (Controller)
    if (!orgId) {
      // 2. Sanity check básico (Controller)
      return next(new Error('Contexto del negocio no encontrado...'))
    }
    const venueId: string = req.params.venueId // 3. Extraer de req (Controller, ya validado)

    // 4. Llamada al servicio con datos limpios (Controller delega)
    const skipOrgCheck = await sinFiltroDeOrganizacion(req.authContext)
    // hz:a3cf9914:D31 (Codex r4 #1 y r8 #5): quien entra sólo con «Editar datos de la sucursal» recibe sólo los datos que «Este local»
    // usa, y se leen solos: sin cargar antes la ficha completa.
    if ((req as any).soloDatosDeLaSucursal) {
      res.status(200).json(await venueDashboardService.getDatosDeLaSucursal(orgId, venueId, { skipOrgCheck }))
      return
    }
    // Las ligas del KYC (INE, carátula bancaria…) sólo para el dueño, un administrador o el superadmin (hz:9ec1f8a5:D2)
    const conDocumentosKyc = await puedeVerDocumentosKyc(venueId, req.authContext)
    const venue = await venueDashboardService.getVenueById(orgId, venueId, { skipOrgCheck, conDocumentosKyc })

    res.status(200).json(toLegacyVenuePayload(venue)) // 5. Enviar respuesta HTTP (Controller)
  } catch (error) {
    next(error) // 6. Manejo de error HTTP (Controller)
  }
}

export async function getVenueBySlug(req: Request<{ slug: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      return next(new Error('Contexto del negocio no encontrado'))
    }
    const slug: string = req.params.slug

    // SUPERADMIN can access any venue across organizations
    const skipOrgCheck = await esSuperadminDeLaSesion(req.authContext)
    // hz:54570a1c:D2 (Codex r1 #1): se contesta la sucursal cuyo permiso se revisó (`venueIdDesdeElSlug`), aunque el slug cambie
    // de dueño entre las dos lecturas.
    const venue = await venueDashboardService.getVenueBySlug(orgId, slug, { skipOrgCheck, venueId: (req.params as any).venueId })

    res.status(200).json({
      success: true,
      data: venue,
    })
  } catch (error) {
    next(error)
  }
}

export async function updateVenue(req: Request<{ venueId: string }, any, any>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      return next(new Error('Contexto del negocio no encontrado'))
    }

    const venueId: string = req.params.venueId
    const updateData = sinCamposReservados(req.body) // 400 con la exención de plan o Pago al personal (I4, fase 3)

    // Superadmin, o el panel de la persona sobre la sucursal de la liga (checkPermission ya la revisó; hz:82a72277:D2)
    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)
    const updatedVenue = await venueDashboardService.updateVenue(orgId, venueId, updateData, {
      skipOrgCheck,
      staffId: req.authContext?.userId, // hz:f32fb920:D6: la bitácora dice quién guardó
    })

    res.status(200).json({
      success: true,
      // hz:a3cf9914:D31 (Codex r4 #1): quien no administra la sucursal recibe sólo los datos.
      data: (req as any).soloDatosDeLaSucursal ? vistaDeDatosDeLaSucursal(updatedVenue as Record<string, unknown>) : updatedVenue,
      message: 'Venue updated successfully',
    })
  } catch (error) {
    next(error)
  }
}

export async function deleteVenue(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      return next(new Error('Contexto del negocio no encontrado'))
    }

    const venueId: string = req.params.venueId

    // Superadmin, o el panel de la persona sobre la sucursal de la liga (checkPermission ya la revisó; hz:82a72277:D2)
    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)
    await venueDashboardService.deleteVenue(orgId, venueId, { skipOrgCheck })

    res.status(200).json({
      success: true,
      message: 'Venue deleted successfully',
    })
  } catch (error) {
    next(error)
  }
}

/**
 * Enhanced venue creation with payment processing and pricing configuration
 */
export async function createEnhancedVenue(
  req: Request<{}, any, EnhancedCreateVenueBody>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const userId = req.authContext?.userId
    if (!userId) {
      logger.error('User context not found in enhanced venue creation')
      return next(new Error('Contexto de usuario no encontrado'))
    }

    // na5adb84 (decisión «A»): sólo superadmin (guardia de la ruta). El negocio nuevo nace en la organización del negocio donde
    // está parado (`x-venue-id` o el del token, como las rutas con `checkPermission`); ver `createEnhancedVenue`.
    const venueDelPermisoId = resolveRequestVenueId(req, req.authContext!)
    if (!venueDelPermisoId) {
      return next(new ForbiddenError('Abre primero una sucursal del negocio donde quieres crear la nueva.'))
    }

    const venueData: EnhancedCreateVenueBody = req.body

    logger.info('Creating enhanced venue', {
      venueDelPermisoId,
      userId,
      venueName: venueData.name,
      enablePaymentProcessing: venueData.enablePaymentProcessing,
      setupPricingStructure: venueData.setupPricingStructure,
      pricingTier: venueData.pricingTier,
    })

    // Create the venue with enhanced features
    const newVenue = await venueDashboardService.createEnhancedVenue({ userId, venueDelPermisoId }, venueData)

    res.status(201).json({
      success: true,
      data: newVenue,
      message: 'Enhanced venue created successfully',
    })
  } catch (error) {
    logger.error('Error creating enhanced venue', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      userId: req.authContext?.userId,
      venueName: req.body?.name,
    })
    next(error)
  }
}

/**
 * Convert demo venue to real venue
 */
export async function convertDemoVenue(
  req: Request<{ venueId: string }, any, ConvertDemoVenueDto>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      logger.error('Organization context not found in demo venue conversion')
      return next(new Error('Contexto del negocio no encontrado'))
    }

    const venueId: string = req.params.venueId
    const conversionData: ConvertDemoVenueDto = req.body
    const staffId = req.authContext?.userId

    if (!staffId) {
      logger.error('User context not found in demo venue conversion')
      return next(new Error('Contexto de usuario no encontrado'))
    }

    logger.info('Converting demo venue to real', {
      orgId,
      venueId,
      staffId,
      rfc: conversionData.rfc,
    })

    // Superadmin, o el panel de la persona sobre la sucursal de la liga (checkPermission ya la revisó; hz:82a72277:D2)
    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)
    const updatedVenue = await venueDashboardService.convertDemoVenue(orgId, venueId, staffId, conversionData, { skipOrgCheck })

    res.status(200).json({
      success: true,
      data: updatedVenue,
      message: 'Demo venue converted to real successfully',
    })
  } catch (error) {
    // Planes editables (B2, Task 8): un rechazo a propósito (otra pestaña ya lo convirtió, la oferta cambió, el plan no es válido) es
    // un warn, no un error en Better Stack (como el checkout, D7).
    if (error instanceof AppError && error.statusCode < 500)
      logger.warn('Demo venue conversion refused', {
        message: error.message,
        code: error.code,
        statusCode: error.statusCode,
        orgId: req.authContext?.orgId,
        venueId: req.params?.venueId,
      })
    else
      logger.error('Error converting demo venue', {
        error: error instanceof Error ? error.message : 'Unknown error',
        orgId: req.authContext?.orgId,
        venueId: req.params?.venueId,
      })
    next(error)
  }
}

/**
 * Upload venue document (tax or ID document)
 * Returns file buffer for frontend to upload to Firebase Storage
 *
 * Flow:
 * 1. Frontend sends file to this endpoint
 * 2. Backend validates file (size, type, permissions)
 * 3. Backend returns file buffer as base64
 * 4. Frontend uploads to Firebase Storage
 * 5. Frontend gets public URL from Firebase
 * 6. Frontend sends URL to conversion endpoint
 *
 * This pattern follows how companies like Stripe handle file uploads:
 * - Backend validates, frontend uploads to cloud storage
 * - Only store URLs in database (not binary data)
 * - Use CDN for fast global delivery
 */
export async function uploadVenueDocument(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      logger.error('Organization context not found in document upload')
      return next(new Error('Contexto del negocio no encontrado'))
    }

    const venueId: string = req.params.venueId

    // Check if file was uploaded (using multer middleware)
    if (!req.file) {
      return next(new Error('No document file uploaded'))
    }

    const file = req.file

    // Validate file exists
    if (!file.buffer) {
      return next(new Error('File buffer is empty'))
    }

    // Auto-detect document type based on field name or query parameter
    let documentType: string
    if (req.query.type) {
      // Option 1: Use query parameter if provided
      documentType = (req.query.type as string).toLowerCase()
    } else if (file.fieldname) {
      // Option 2: Auto-detect from form field name
      const fieldName = file.fieldname.toLowerCase()
      if (fieldName.includes('tax') || fieldName.includes('csf') || fieldName.includes('fiscal')) {
        documentType = 'csf'
      } else if (fieldName.includes('acta')) {
        documentType = 'acta'
      } else if (fieldName.includes('id') || fieldName.includes('identif')) {
        documentType = 'id'
      } else {
        documentType = 'document' // Default generic name
      }
    } else {
      documentType = 'document' // Fallback
    }

    // Get file extension
    const extension = file.originalname.split('.').pop()?.toLowerCase() || 'pdf'

    // Rename file based on document type: CSF.pdf, ID.jpg, or Document.pdf
    let cleanFilename: string
    if (documentType === 'csf') {
      cleanFilename = `CSF.${extension}`
    } else if (documentType === 'acta') {
      cleanFilename = `ACTA.${extension}`
    } else if (documentType === 'id') {
      cleanFilename = `ID.${extension}`
    } else {
      cleanFilename = `Document.${extension}`
    }

    // Return file as base64 for frontend to upload to Firebase Storage
    const base64 = file.buffer.toString('base64')

    logger.info('Document validated, returning to frontend for Firebase upload', {
      orgId,
      venueId,
      originalFilename: file.originalname,
      cleanFilename,
      documentType,
      size: file.size,
      mimeType: file.mimetype,
    })

    res.status(200).json({
      success: true,
      data: {
        buffer: base64,
        filename: cleanFilename, // ✅ Now returns CSF.pdf or ID.jpg
        mimeType: file.mimetype,
        size: file.size,
      },
      message: 'Document validated successfully',
    })
  } catch (error) {
    logger.error('Error validating venue document', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Update venue payment method
 * Allows venue owner to change the Stripe payment method
 */
export async function updateVenuePaymentMethod(
  req: Request<{ venueId: string }, any, { paymentMethodId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      return next(new Error('Contexto del negocio no encontrado'))
    }

    const venueId: string = req.params.venueId
    const { paymentMethodId } = req.body

    // Call service to update payment method
    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)
    await venueDashboardService.updateVenuePaymentMethod(orgId, venueId, paymentMethodId, { skipOrgCheck })

    res.status(200).json({
      success: true,
      message: 'Payment method updated successfully',
    })
  } catch (error) {
    logger.error('Error updating venue payment method', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Create Stripe Customer Portal session
 * Generates a URL to Stripe's hosted billing portal for subscription management
 */
export async function createBillingPortalSession(
  req: Request<{ venueId: string }, any, { returnUrl: string; flujo?: unknown }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      return next(new Error('Contexto del negocio no encontrado'))
    }

    const venueId: string = req.params.venueId
    const { returnUrl } = req.body

    // Call service to create billing portal session
    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)
    // Planes editables (B2, Task 7): `flujo` sin revisar; sólo con versión del editor y `PONER_TARJETA` se pide el flujo de la tarjeta.
    const portalUrl = await venueDashboardService.createVenueBillingPortalSession(orgId, venueId, returnUrl, {
      skipOrgCheck,
      flujo: req.body.flujo,
    })

    res.status(200).json({
      success: true,
      url: portalUrl,
    })
  } catch (error) {
    logger.error('Error creating billing portal session', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * List payment methods for a venue
 */
export async function listVenuePaymentMethods(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      return next(new Error('Organization context not found'))
    }

    const venueId: string = req.params.venueId
    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)
    const userId = req.authContext?.userId
    const paymentMethods = await venueDashboardService.listVenuePaymentMethods(orgId, venueId, {
      skipOrgCheck,
      // «Ver como» nunca: `staffHasPermissionInVenue` no apaga al superadmin como lo hace `checkPermission` (Codex r3).
      puedeElegirPredeterminada: async () =>
        !!userId &&
        !req.authContext?.isImpersonating &&
        staffHasPermissionInVenue({ staffId: userId, venueId, permission: 'billing:payment-methods:manage' }),
    })

    res.status(200).json({
      success: true,
      data: paymentMethods,
    })
  } catch (error) {
    logger.error('Error listing payment methods', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Detach (delete) a payment method from a venue
 */
export async function detachVenuePaymentMethod(
  req: Request<{ venueId: string; paymentMethodId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      return next(new Error('Organization context not found'))
    }

    const venueId: string = req.params.venueId
    const paymentMethodId: string = req.params.paymentMethodId
    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)

    await venueDashboardService.detachVenuePaymentMethod(orgId, venueId, paymentMethodId, {
      skipOrgCheck,
      staffId: req.authContext?.userId,
    })

    res.status(200).json({
      success: true,
      message: 'Payment method deleted successfully',
    })
  } catch (error) {
    logger.error('Error detaching payment method', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      venueId: req.params?.venueId,
      paymentMethodId: req.params?.paymentMethodId,
    })
    next(error)
  }
}

/**
 * Get the venue's base-plan (PLAN_PRO) lifecycle state.
 * GET /api/v1/dashboard/venues/:venueId/plan
 */
export async function getVenuePlan(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    // Planes editables (B2, Task 7): con versión del editor, «Tu plan» trae `cotizacion` (de la MISMA lectura de Stripe). Sin ella,
    // `data` es exactamente `getPlanState`, con las llamadas a Stripe de hoy (`retrievePlanSubscription(id)`); si leer la oferta
    // falla, el mismo `data`, sin `cotizacion` (la lectura de Stripe, abajo).
    // La versión se lee UNA vez, primero: sólo con ella se pide la tarjeta de la prueba sin tarjeta (`conTarjeta`) y se cotiza.
    // 🔴 Codex b2-code #7: con ella, la suscripción también se lee con el tope corto (5 s, sin reintentos), como las demás lecturas
    // informativas de la pantalla; si no contesta, «Tu plan» se degrada como hoy. Con el puntero leído en una versión del editor de
    // definición ilegible (r2 #7), el mismo tope, sin la tarjeta ni la cotización. Sin versión del editor, con la v1 dañada o con el
    // puntero ilegible (r3 R3-2), la llamada de hoy.
    const { vigente, delEditor } = await versionDeTuPlanSinRomper(venueId)
    // Planes libres, ola 12: «Tu plan» sólo muestra; el contrato nuevo se lee degradando (el lector es estricto por omisión).
    const { planState, suscripcion } = await planStateService.getPlanStateYSuscripcion(venueId, {
      degradar: true,
      // Planes libres E9: la tarjeta guardada, los avisos de pago y los botones de «Tu plan».
      conBotones: true,
      ...(vigente
        ? { conTarjeta: true, stripeTimeoutMs: LECTURA_ACOTADA.timeout, conVersionDelEditor: true }
        : delEditor
          ? { stripeTimeoutMs: LECTURA_ACOTADA.timeout, conVersionDelEditor: true }
          : // B4: sin versión del editor, la oferta del Básico de hoy, sin volver a leer la versión.
            { conVersionDelEditor: false }),
    })
    const cotizacion = vigente ? await cotizacionDeTuPlanSinRomper(vigente, venueId, planState, suscripcion) : null
    // A7: con una v2 vigente, el plan por su id y con el nombre de la vigente (de la MISMA lectura de la oferta).
    const estado = conElPlanDeLaV2(planState, vigente)
    res.status(200).json({ success: true, data: cotizacion ? { ...estado, cotizacion } : estado })
  } catch (error) {
    logger.error('Error getting venue plan state', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Get ONLY the venue's plan-tier gating signal: { tier, grandfathered, exempt }.
 * GET /api/v1/dashboard/venues/:venueId/plan-tier
 *
 * Unlike GET /plan (billing:subscriptions:read — ADMIN/OWNER only, returns price + Stripe ids),
 * this is the minimal, non-sensitive signal the tier-gate needs and is readable by EVERY venue
 * role (features:read). Without it, sub-ADMIN staff (MANAGER/CASHIER/…) can't discover their
 * venue is grandfathered or which tier it's on, so the dashboard FeatureGate wrongly paywalls
 * them. Mirrors the mobile settings `plan` field — same getVenuePlanInfo() source.
 */
export async function getVenuePlanTier(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    // `grantedFeatureCodes` es ADITIVO: un dashboard viejo lo ignora. Sólo códigos (#10, 21-sep).
    const [plan, basico] = await Promise.all([getVenuePlanInfo(venueId), planStateService.basicPlanActive(venueId)])
    // Comisiones también se da por módulo (`venueHasCommissionsAccess`, la puerta de sus rutas): sin esto el panel le ponía candado a
    // quien sí las tiene. Sólo aquí, que es lo que lee el panel: las apps y el MCP no cierran Comisiones con esta lista (hz:8b989ab1:D2).
    const concedidas = plan.grantedFeatureCodes ?? []
    if (!plan.exempt && !concedidas.includes('COMMISSIONS') && (await moduleService.isModuleEnabled(venueId, MODULE_CODES.COMMISSIONS))) {
      plan.grantedFeatureCodes = [...concedidas, 'COMMISSIONS'].sort()
    }
    // Plan Básico: el chip del negocio dice «Básico» y no «Free». ADITIVO y sólo cuando es verdad: sin Básico, la respuesta de siempre.
    res.status(200).json({ success: true, data: basico ? { ...plan, basicPlanActive: true } : plan })
  } catch (error) {
    logger.error('Error getting venue plan tier', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Schedule cancellation of the base plan at period end (cancel_at_period_end=true).
 * POST /api/v1/dashboard/venues/:venueId/plan/cancel
 */
export async function cancelVenuePlan(
  req: Request<{ venueId: string }, any, CancellationInput & { purpose?: 'BASIC_PLAN' }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const { reason, comment, purpose } = req.body ?? {}
    const planState = await planStateService.cancelPlan(venueId, { reason, comment, purpose, staffId: (req as any).authContext?.userId })
    res.status(200).json({ success: true, data: planState })
  } catch (error) {
    logger.error('Error canceling venue plan', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Undo a scheduled base-plan cancellation (cancel_at_period_end=false).
 * POST /api/v1/dashboard/venues/:venueId/plan/reactivate
 */
export async function reactivateVenuePlan(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const planState = await planStateService.reactivatePlan(venueId, (req as any).authContext?.userId)
    res.status(200).json({ success: true, data: planState })
  } catch (error) {
    logger.error('Error reactivating venue plan', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Apply the cancellation-retention discount (30% off, 3 months) to the venue's base plan. Allowed once
 * while no discount is active (anti-abuse), and only with an active base plan.
 * POST /api/v1/dashboard/venues/:venueId/plan/retention-offer
 */
export async function applyVenueRetentionOffer(
  req: Request<{ venueId: string }, any, { offer?: 'discount' }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const planState = await planStateService.applyRetentionOffer(venueId, req.authContext?.userId)
    res.status(200).json({ success: true, data: planState })
  } catch (error) {
    logger.error('Error applying venue retention offer', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Preview a Pro→Free downgrade: whether a "choose who stays" selection is required (the venue
 * has more active users than the Free seat cap allows), the cap, the current active-seat count,
 * and the roster the owner picks from (OWNER row flagged isOwner).
 * GET /api/v1/dashboard/venues/:venueId/plan/downgrade-preview
 */
export async function getVenueDowngradePreview(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    // Planes libres B2-S2: con ?planId=, contra el tope del plan que compraría; sin él, la bajada a Gratis de siempre.
    const { planId, intervalo, liga } = req.query as { planId?: string; intervalo?: 'MONTHLY' | 'YEARLY'; liga?: string }
    const preview = planId
      ? await quienSeQuedaAlComprar(venueId, { planId, intervalo: intervalo ?? 'MONTHLY', ...(liga ? { ligaToken: liga } : {}) })
      : await seatReconciliationService.getDowngradePreview(venueId)
    res.status(200).json({ success: true, data: preview })
  } catch (error) {
    logger.error('Error getting venue downgrade preview', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Schedule a Pro→Free downgrade (cancel-at-period-end) capturing the "choose who stays"
 * selection. The selection is executed at period end (non-kept seats deactivated) by the
 * Stripe webhook; reactivating before period end cancels it. Returns the updated PlanState.
 * POST /api/v1/dashboard/venues/:venueId/plan/downgrade
 */
export async function downgradeVenueToFree(
  req: Request<{ venueId: string }, any, { keepStaffVenueIds?: string[]; purpose?: 'BASIC_PLAN' } & CancellationInput>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const { venueId } = req.params
    const keepStaffVenueIds = req.body.keepStaffVenueIds ?? []
    const { reason, comment, purpose } = req.body
    const planState = await seatReconciliationService.scheduleDowngradeToFree(venueId, keepStaffVenueIds, {
      reason,
      comment,
      purpose,
      staffId: (req as any).authContext?.userId,
    })
    res.status(200).json({ success: true, data: planState })
  } catch (error) {
    logger.error('Error scheduling venue downgrade to Free', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Free-plan seat cap status for a venue (used by the dashboard to gate the "Invite" CTA
 * proactively). Returns the cap (null = unlimited), the current active-seat count, whether
 * another seat may be added, and whether the venue is grandfathered/exempt.
 * GET /api/v1/dashboard/venues/:venueId/plan/seat-status
 */
export async function getVenueSeatStatus(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const status = await seatReconciliationService.getVenueSeatStatus(venueId)
    res.status(200).json({ success: true, data: status })
  } catch (error) {
    logger.error('Error getting venue seat status', {
      error: error instanceof Error ? error.message : 'Unknown error',
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Create a Stripe Checkout session so the venue can self-serve subscribe to a
 * base plan (Pro o Premium) via Stripe's hosted checkout.
 * POST /api/v1/dashboard/venues/:venueId/plan/checkout
 */
export async function createVenuePlanCheckoutSession(
  req: Request<
    { venueId: string },
    any,
    {
      interval?: 'monthly' | 'annual'
      tier?: 'PRO' | 'PREMIUM'
      primerCobroAnunciado?: string
      quoteToken?: unknown
      acceptanceId?: unknown
    }
  >,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      return next(new Error('Contexto del negocio no encontrado'))
    }

    const venueId: string = req.params.venueId
    const interval = req.body.interval ?? 'monthly'
    const tier = req.body.tier ?? 'PRO'

    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)
    const checkoutUrl = await venueDashboardService.createVenuePlanCheckoutSession(orgId, venueId, interval, tier, {
      skipOrgCheck,
      primerCobroAnunciado: req.body.primerCobroAnunciado,
      quoteToken: req.body.quoteToken,
      acceptanceId: req.body.acceptanceId,
    })

    res.status(200).json({
      success: true,
      url: checkoutUrl,
    })
  } catch (error) {
    // A refusal on purpose («ya tiene un plan», «compra en curso») is a warn, not an error in Better Stack (D7, 5-nov).
    if (error instanceof AppError && error.statusCode < 500)
      logger.warn('Plan checkout refused', { message: error.message, statusCode: error.statusCode, venueId: req.params?.venueId })
    else
      logger.error('Error creating plan checkout session', {
        error: error instanceof Error ? error.message : 'Unknown error',
        orgId: req.authContext?.orgId,
        venueId: req.params?.venueId,
      })
    next(error)
  }
}

/**
 * Set default payment method for a venue
 */
export async function setVenueDefaultPaymentMethod(
  req: Request<{ venueId: string }, any, { paymentMethodId: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      return next(new Error('Organization context not found'))
    }

    const venueId: string = req.params.venueId
    const { paymentMethodId } = req.body
    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)

    await venueDashboardService.setVenueDefaultPaymentMethod(orgId, venueId, paymentMethodId, {
      skipOrgCheck,
      staffId: req.authContext?.userId,
    })

    res.status(200).json({
      success: true,
      message: 'Default payment method set successfully',
    })
  } catch (error) {
    logger.error('Error setting default payment method', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Create SetupIntent for collecting payment method
 */
export async function createVenueSetupIntent(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      return next(new Error('Organization context not found'))
    }

    const venueId: string = req.params.venueId
    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)

    const clientSecret = await venueDashboardService.createVenueSetupIntent(orgId, venueId, { skipOrgCheck })

    res.status(200).json({
      success: true,
      data: { clientSecret },
    })
  } catch (error) {
    logger.error('Error creating SetupIntent', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

// ============================================
// VENUE STATUS MANAGEMENT ENDPOINTS
// ============================================

/**
 * Suspend a venue (voluntary suspension by owner/admin)
 * Transitions venue from ACTIVE to SUSPENDED status
 */
export async function suspendVenue(
  req: Request<{ venueId: string }, any, { reason: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    const userId = req.authContext?.userId
    if (!orgId || !userId) {
      return next(new Error('Contexto de autenticación no encontrado'))
    }

    const venueId: string = req.params.venueId
    const { reason } = req.body

    if (!reason || reason.trim().length === 0) {
      return next(new Error('Se requiere una razón para suspender la sucursal'))
    }

    logger.info('Suspending venue', { orgId, venueId, userId, reason })

    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)
    const updatedVenue = await venueDashboardService.suspendVenue(orgId, venueId, userId, reason, { skipOrgCheck })

    res.status(200).json({
      success: true,
      data: updatedVenue,
      message: 'Venue suspendido exitosamente',
    })
  } catch (error) {
    logger.error('Error suspending venue', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Close a venue permanently (data retained for audit)
 * Transitions venue from SUSPENDED/ADMIN_SUSPENDED to CLOSED status
 * This is a terminal state - venue cannot be reactivated after closing
 */
export async function closeVenue(
  req: Request<{ venueId: string }, any, { reason: string }>,
  res: Response,
  next: NextFunction,
): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    const userId = req.authContext?.userId
    if (!orgId || !userId) {
      return next(new Error('Contexto de autenticación no encontrado'))
    }

    const venueId: string = req.params.venueId
    const { reason } = req.body

    if (!reason || reason.trim().length === 0) {
      return next(new Error('Se requiere una razón para cerrar la sucursal'))
    }

    logger.info('Closing venue permanently', { orgId, venueId, userId, reason })

    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId)
    const esSuperadmin = await esSuperadminDeLaSesion(req.authContext)
    const updatedVenue = await venueDashboardService.closeVenue(orgId, venueId, userId, reason, { skipOrgCheck, esSuperadmin })

    res.status(200).json({
      success: true,
      data: updatedVenue,
      message: 'Sucursal cerrada permanentemente. Los datos se conservarán para auditoría.',
    })
  } catch (error) {
    logger.error('Error closing venue', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Reactivate a suspended venue
 * Transitions venue from SUSPENDED back to ACTIVE status
 * Note: ADMIN_SUSPENDED venues can only be reactivated by superadmin
 */
export async function reactivateVenue(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    const userId = req.authContext?.userId
    if (!orgId || !userId) {
      return next(new Error('Contexto de autenticación no encontrado'))
    }

    const venueId: string = req.params.venueId

    logger.info('Reactivating venue', { orgId, venueId, userId })

    const skipOrgCheck = await sinFiltroParaEscribir(req.authContext, venueId, { oSuspendida: true })
    // «Sin filtro» no es «superadmin»: una suspensión de Avoqado sólo la levanta el superadmin (Codex r1 #1 de hz:82a72277:D2).
    const esSuperadmin = await esSuperadminDeLaSesion(req.authContext)
    const updatedVenue = await venueDashboardService.reactivateVenue(orgId, venueId, userId, { skipOrgCheck, esSuperadmin })

    res.status(200).json({
      success: true,
      data: updatedVenue,
      message: 'Venue reactivado exitosamente',
    })
  } catch (error) {
    logger.error('Error reactivating venue', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      venueId: req.params?.venueId,
    })
    next(error)
  }
}

/**
 * Get venue status history (for audit purposes)
 */
export async function getVenueStatusHistory(req: Request<{ venueId: string }>, res: Response, next: NextFunction): Promise<void> {
  try {
    const orgId = req.authContext?.orgId
    if (!orgId) {
      return next(new Error('Contexto del negocio no encontrado'))
    }

    const venueId: string = req.params.venueId

    const venue = await venueDashboardService.getVenueById(orgId, venueId, { skipOrgCheck: await sinFiltroDeOrganizacion(req.authContext) })

    // Return current status info (history would require a separate audit log table)
    res.status(200).json({
      success: true,
      data: {
        venueId: venue.id,
        venueName: venue.name,
        currentStatus: venue.status,
        statusChangedAt: venue.statusChangedAt,
        statusChangedBy: venue.statusChangedBy,
        suspensionReason: venue.suspensionReason,
      },
    })
  } catch (error) {
    logger.error('Error getting venue status history', {
      error: error instanceof Error ? error.message : 'Unknown error',
      orgId: req.authContext?.orgId,
      venueId: req.params?.venueId,
    })
    next(error)
  }
}
