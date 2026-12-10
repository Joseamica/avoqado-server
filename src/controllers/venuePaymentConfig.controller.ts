import { Request, Response } from 'express'
import * as venuePaymentConfigService from '../services/venuePaymentConfig.service'
import { afiliacionPublica, configConAfiliacionesPublicas } from '../utils/afiliacionPublica'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import AppError from '@/errors/AppError'
import { CONFIRMAR_POSICION, POSICION_DESACTUALIZADA, leerConfirmaciones } from '@/services/shared/candadoDePosiciones'

/** El candado de posiciones necesita su código y su detalle para que la pantalla pregunte (los demás errores, como antes). */
function respuestaDelCandado(res: Response, error: unknown): boolean {
  if (!(error instanceof AppError) || (error.code !== CONFIRMAR_POSICION && error.code !== POSICION_DESACTUALIZADA)) return false
  // Respuesta normal (la pantalla pregunta o recarga): aviso, sin stack; no ensucia las alertas de errores.
  logger.warn('Candado de posiciones: pide confirmar o recargar', { code: error.code, message: error.message })
  res
    .status(error.statusCode)
    .json({ success: false, error: error.message, message: error.message, code: error.code, details: error.details })
  return true
}

/**
 * GET /api/v1/dashboard/venues/:venueId/payment-config
 * Get payment configuration for a venue
 */
export async function getVenuePaymentConfig(req: Request, res: Response) {
  try {
    const { venueId } = req.params

    const config = await venuePaymentConfigService.getVenuePaymentConfig(venueId)

    if (!config) {
      return res.status(404).json({
        success: false,
        error: 'Payment config not found for this venue',
      })
    }

    res.json({
      success: true,
      data: configConAfiliacionesPublicas(config), // sin secretos de la afiliación (hz:9ec1f8a5:D5)
    })
  } catch (error: any) {
    logger.error('Error getting venue payment config:', error)
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to get payment config',
    })
  }
}

/**
 * POST /api/v1/dashboard/venues/:venueId/payment-config
 * Create payment configuration for a venue
 */
export async function createVenuePaymentConfig(req: Request, res: Response) {
  try {
    const { venueId } = req.params
    const { primaryAccountId, secondaryAccountId, tertiaryAccountId, routingRules, preferredProcessor } = req.body

    if (!primaryAccountId) {
      return res.status(400).json({
        success: false,
        error: 'Primary account ID is required',
      })
    }

    const config = await venuePaymentConfigService.createVenuePaymentConfig({
      venueId,
      primaryAccountId,
      secondaryAccountId,
      tertiaryAccountId,
      routingRules,
      preferredProcessor,
      positionConfirmations: leerConfirmaciones(req.body.positionConfirmations),
    })

    res.status(201).json({
      success: true,
      data: configConAfiliacionesPublicas(config), // sin secretos de la afiliación (hz:9ec1f8a5:D5)
    })
  } catch (error: any) {
    if (respuestaDelCandado(res, error)) return
    logger.error('Error creating venue payment config:', error)
    res.status(400).json({
      success: false,
      error: error.message || 'Failed to create payment config',
    })
  }
}

/**
 * PUT /api/v1/dashboard/venues/:venueId/payment-config/:configId
 * Update payment configuration for a venue
 */
export async function updateVenuePaymentConfig(req: Request, res: Response) {
  try {
    const { configId } = req.params
    const { primaryAccountId, secondaryAccountId, tertiaryAccountId, routingRules, preferredProcessor } = req.body

    const config = await venuePaymentConfigService.updateVenuePaymentConfig(configId, {
      primaryAccountId,
      secondaryAccountId,
      tertiaryAccountId,
      routingRules,
      preferredProcessor,
      positionConfirmations: leerConfirmaciones(req.body.positionConfirmations),
    })

    res.json({
      success: true,
      data: configConAfiliacionesPublicas(config), // sin secretos de la afiliación (hz:9ec1f8a5:D5)
    })
  } catch (error: any) {
    if (respuestaDelCandado(res, error)) return
    logger.error('Error updating venue payment config:', error)
    res.status(400).json({
      success: false,
      error: error.message || 'Failed to update payment config',
    })
  }
}

/**
 * DELETE /api/v1/dashboard/venues/:venueId/payment-config/:configId
 * Delete payment configuration for a venue
 */
export async function deleteVenuePaymentConfig(req: Request, res: Response) {
  try {
    const { configId } = req.params

    await venuePaymentConfigService.deleteVenuePaymentConfig(configId, leerConfirmaciones(req.body?.positionConfirmations))

    res.json({
      success: true,
      message: 'Payment config deleted successfully',
    })
  } catch (error: any) {
    if (respuestaDelCandado(res, error)) return
    logger.error('Error deleting venue payment config:', error)
    res.status(400).json({
      success: false,
      error: error.message || 'Failed to delete payment config',
    })
  }
}

/**
 * GET /api/v1/dashboard/venues/:venueId/merchant-accounts
 * Get merchant accounts for a venue (based on payment config)
 */
export async function getVenueMerchantAccounts(req: Request, res: Response) {
  try {
    const { venueId } = req.params

    const accounts = await venuePaymentConfigService.getVenueMerchantAccounts(venueId)

    // This endpoint is readable by ADMIN/OWNER/MANAGER (settlements:read) for the
    // Sales Summary report, so strip secret fields before responding: provider
    // credentials and the AngelPay webhook signing secret must never go over the
    // wire to the dashboard. The internal callers (e.g. getVenueCostStructures)
    // keep using the unredacted service result.
    // hz:9ec1f8a5:D5: además, la CLABE del negocio sale como ****1234 (la GERENTE no la necesita completa).
    const sanitized = accounts.map((cuenta: unknown) => afiliacionPublica(cuenta))

    res.json({
      success: true,
      data: sanitized,
    })
  } catch (error: any) {
    logger.error('Error getting venue merchant accounts:', error)
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to get merchant accounts',
    })
  }
}

/**
 * GET /api/v1/dashboard/venues/:venueId/pricing-structures
 * Get venue pricing structures for a venue
 */
export async function getVenuePricingStructures(req: Request, res: Response) {
  try {
    const { venueId } = req.params

    const pricingStructures = await venuePaymentConfigService.getVenuePricingByVenue(venueId)

    res.json({
      success: true,
      data: pricingStructures,
    })
  } catch (error: any) {
    logger.error('Error getting venue pricing structures:', error)
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to get pricing structures',
    })
  }
}

/**
 * GET /api/v1/dashboard/venues/:venueId/payment-config/settlement-info
 * Get settlement days per card type for the venue's merchant accounts
 */
export async function getVenueSettlementInfo(req: Request, res: Response) {
  try {
    const { venueId } = req.params

    const config = await venuePaymentConfigService.getVenuePaymentConfig(venueId)
    if (!config) {
      return res.json({ success: true, data: [] })
    }

    const merchantAccountIds = [config.primaryAccountId, config.secondaryAccountId, config.tertiaryAccountId].filter(Boolean) as string[]

    if (merchantAccountIds.length === 0) {
      return res.json({ success: true, data: [] })
    }

    const settlements = await prisma.settlementConfiguration.findMany({
      where: {
        merchantAccountId: { in: merchantAccountIds },
        effectiveTo: null,
      },
      select: {
        merchantAccountId: true,
        cardType: true,
        settlementDays: true,
        settlementDayType: true,
      },
      orderBy: { cardType: 'asc' },
    })

    res.json({ success: true, data: settlements })
  } catch (error: any) {
    logger.error('Error getting venue settlement info:', error)
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to get settlement info',
    })
  }
}

/**
 * GET /api/v1/dashboard/venues/:venueId/cost-structures
 * Get cost structures for venue's merchant accounts
 */
export async function getVenueCostStructures(req: Request, res: Response) {
  try {
    const { venueId } = req.params

    const costStructures = await venuePaymentConfigService.getVenueCostStructures(venueId)

    res.json({
      success: true,
      data: costStructures,
    })
  } catch (error: any) {
    logger.error('Error getting venue cost structures:', error)
    res.status(500).json({
      success: false,
      error: error.message || 'Failed to get cost structures',
    })
  }
}
