/**
 * Gestión de canales de delivery (DeliveryChannelLink CRUD + pause, Task 10).
 * Controller delgado: extrae `authContext` (JAMÁS `req.user`) y delega al service.
 */
import { NextFunction, Request, Response } from 'express'
import { env } from '../../config/env'
import AppError from '../../errors/AppError'
import * as deliveryChannelLinkService from '../../services/delivery-channels/core/deliveryChannelLink.service'
import * as activationService from '../../services/delivery-channels/core/deliveryActivation.service'
import * as deliverySummaryService from '../../services/delivery-channels/core/deliverySummary.service'
import * as connectIntentService from '../../services/delivery-channels/core/deliveryConnectIntent.service'
import { ponerProductoEnCanales } from '../../services/delivery-channels/core/productoEnCanales.service'
import { desconectarTiendaRappi } from '../../services/delivery-channels/providers/rappi/rappi.desconectar'
import { assertVenueSalesEnabled } from '../../services/venueSalesGuard'

/** GET /venues/:venueId/channels */
export async function listChannels(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const result = await deliveryChannelLinkService.listChannelLinks(venueId)
    res.status(200).json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/** POST /venues/:venueId/channels */
export async function createChannel(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId } = req.params
    const { userId } = (req as any).authContext
    // hz:ddfcd1d0:D5 (Codex r3 #2): un almacén o una sucursal con las ventas apagadas no conecta canales de delivery.
    await assertVenueSalesEnabled(venueId)
    const result = await deliveryChannelLinkService.createChannelLink(venueId, req.body, userId)
    res.status(201).json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/** PATCH /venues/:venueId/channels/:linkId */
export async function updateChannel(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, linkId } = req.params
    const { userId } = (req as any).authContext
    const result = await deliveryChannelLinkService.updateChannelLink(venueId, linkId, req.body, userId)
    res.status(200).json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/** PUT /venues/:venueId/products/:productId/channels — pone o quita UN producto en varios canales (D1, «Vender en»). */
export async function setProductChannels(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, productId } = req.params
    const { userId } = (req as any).authContext
    const data = await ponerProductoEnCanales(venueId, productId, req.body.canales, userId)
    res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/** POST /venues/:venueId/channels/:linkId/pause */
export async function pauseChannel(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, linkId } = req.params
    const { userId } = (req as any).authContext
    const result = await deliveryChannelLinkService.pauseChannelLink(venueId, linkId, req.body.paused, userId)
    res.status(200).json({ success: true, data: result })
  } catch (error) {
    next(error)
  }
}

/** POST /venues/:venueId/channels/:linkId/disconnect — Rappi fase 3 (`desconectarTiendaRappi`). */
export async function disconnectChannel(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { venueId, linkId } = req.params
    const { userId } = (req as any).authContext
    const r = await desconectarTiendaRappi({
      venueId,
      linkId,
      conexionId: req.body.conexionId,
      forzar: req.body.forzar,
      performedBy: userId,
      origen: 'DASHBOARD',
    })
    res.status(200).json({ success: true, data: r.link, yaEstaba: r.yaEstaba, forzada: r.forzada })
  } catch (error) {
    next(error)
  }
}

/**
 * POST /venues/:venueId/activation-request — el dueño solicita activar delivery (self-serve,
 * idempotente: el service devuelve la solicitud viva existente en vez de duplicarla).
 *
 * `venueId` viene de `req.params` (el venue de la URL), NO de `authContext`: checkFeatureAccess/
 * checkPermission autorizan vía `resolveRequestVenueId` que prioriza `params > x-venue-id > token`
 * (el JWT queda stale tras switchVenue), así que leer del token abriría un hueco cross-tenant
 * (autorizar venue B, escribir venue A). `userId` (requestedById) SÍ sale de authContext — es el
 * actor autenticado. Mismo patrón que los handlers hermanos createChannel/listChannels.
 *
 * Sin try/catch propio (patrón de deliverect.webhook.controller.ts en este mismo dominio):
 * `express-async-errors` (montado en app.ts) propaga cualquier throw al error handler global.
 */
export const requestActivation = async (req: Request, res: Response): Promise<void> => {
  const { venueId } = req.params
  const { userId } = (req as any).authContext
  const request = await activationService.createActivationRequest(venueId, userId, req.body)
  res.json({ success: true, data: request })
}

/**
 * GET /venues/:venueId/activation-request — la solicitud viva (PENDING|CONTACTED) del venue, o null.
 * `venueId` de `req.params` (el autorizado por el middleware), NO de authContext — ver requestActivation.
 */
export const getActivation = async (req: Request, res: Response): Promise<void> => {
  const { venueId } = req.params
  const request = await activationService.getActivationRequest(venueId)
  res.json({ success: true, data: request })
}

/**
 * GET /venues/:venueId/delivery/summary — pedidos e ingreso de HOY (venue-local) por canal de
 * delivery (Task 5 del plan delivery-activation-backend). Mismo servicio compartido que usa el
 * MCP tool `delivery_channels` (`todayByChannel`) — DRY, ver deliverySummary.service.ts.
 * `venueId` de `req.params` (el autorizado por el middleware), NO de authContext — ver
 * requestActivation arriba.
 */
export const getSummary = async (req: Request, res: Response): Promise<void> => {
  const { venueId } = req.params
  const summary = await deliverySummaryService.getDeliveryDailySummary(venueId)
  res.json({ success: true, data: summary })
}

/**
 * Devuelve el enlace que el comercio abre para autorizar a Avoqado en su cuenta de Uber Eats.
 *
 * El `venueId` se sella dentro del `state` firmado del OAuth, así que cuando Uber nos regrese
 * al comercio ya sabemos a qué negocio pertenecen las tiendas que autorice — y el canal se
 * crea solo. Sin esto, cada alta había que rematarla a mano.
 */
export const getUberConnectUrl = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { userId } = (req as any).authContext
    await assertVenueSalesEnabled(venueId) // hz:ddfcd1d0:D5: ni el enlace para conectar Uber
    const base = env.UBER_OAUTH_REDIRECT_BASE || `${req.protocol}://${req.get('host')}`
    // 🔴 El enlace lleva una INTENCIÓN firmada (spec §4.1), nunca el `venueId` suelto: con el
    // venue en la URL pública cualquiera podía conectar tiendas a un negocio ajeno.
    const { firmado } = await connectIntentService.crearIntent({ venueId, staffId: userId })
    // Se devuelve el enlace en vez de redirigir: quien llama es el dashboard, y necesita
    // poder mostrarlo, copiarlo o mandárselo al dueño por correo — no saltar de inmediato.
    return res.json({
      ok: true,
      url: `${base}/api/v1/delivery/uber/oauth/start?intent=${encodeURIComponent(firmado)}`,
      instrucciones:
        'Abre este enlace con la cuenta de Uber Eats Manager del negocio (vence en 10 minutos). Al autorizar, eliges qué tiendas conectar a Avoqado.',
    })
  } catch (e) {
    return next(e)
  }
}

/**
 * El mismo enlace para el self-onboarding de Rappi (spec 2026-09-29): una intención firmada con la
 * llave de Rappi, nunca el `venueId` suelto. Import perezoso: la cadena de Rappi lee el env al usarse.
 */
export const getRappiConnectUrl = async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { venueId } = req.params
    const { userId } = (req as any).authContext
    await assertVenueSalesEnabled(venueId) // hz:ddfcd1d0:D5: ni el enlace para conectar Rappi
    // Primero la configuración ENTERA (retorno, host y webhooks): sin ella el enlace truena en `/start`, o
    // peor, Rappi aprovisiona la tienda y ésta no recibe pedidos. Nada se crea si falta algo.
    const { preflightSelfOnboardingRappi } = await import('../../services/delivery-channels/providers/rappi/rappi.client')
    let base: string
    try {
      base = preflightSelfOnboardingRappi()
    } catch {
      throw new AppError('La conexión con Rappi no está configurada en el servidor.', 500, true, 'RAPPI_CONNECT_NOT_CONFIGURED')
    }
    const { depsDesdeEnv, crearIntentRappi } = await import('../../services/delivery-channels/providers/rappi/rappi.connect')
    const { urlDeInicio } = await import('../../services/delivery-channels/providers/rappi/rappi.selfOnboarding')
    const { firmado } = await crearIntentRappi(await depsDesdeEnv(), { venueId, staffId: userId })
    return res.json({
      ok: true,
      url: urlDeInicio(base, firmado),
      instrucciones:
        'Abre este enlace con la cuenta del Portal Partners de Rappi del negocio (vence en 10 minutos). Al autorizar, eliges qué tiendas conectar a Avoqado.',
    })
  } catch (e) {
    return next(e)
  }
}
