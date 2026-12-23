/**
 * Mercado Pago OAuth dashboard controller.
 *
 * Three endpoints:
 *   - GET   /dashboard/integrations/mercadopago/oauth/connect     — Authenticated
 *   - GET   /integrations/mercadopago/oauth/callback              — Public (MP redirects browser)
 *   - DELETE /dashboard/venues/:venueId/ecommerce-merchants/:merchantId/mercadopago/oauth — Authenticated
 *
 * Every endpoint that mutates state goes through `getMercadoPagoMerchant`
 * (tenant guard) to prevent cross-venue credential overwrites.
 *
 * Why the callback is GLOBAL (not venue-scoped):
 *   MP doesn't accept dynamic placeholders like `:venueId` in registered
 *   redirect URIs. Instead, venueId + merchantId travel inside the JWT state,
 *   and we extract them server-side. Defense-in-depth: we re-run the tenant
 *   guard against the state's payload before persisting tokens.
 */
import { Request, Response } from 'express'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import * as guardService from '@/services/mercado-pago/merchant-guard.service'
import * as oauthService from '@/services/mercado-pago/oauth.service'
import * as connectionService from '@/services/mercado-pago/connection.service'
import { userHasVenueAccess } from '@/services/staffOrganization.service'
import { puedeAdministrarCobros } from '@/services/access/permisoDeCobros'
import { emisionDelToken, motivoDeConcesionInvalidada } from '@/utils/passwordChangeGuard'
import { initiateQuerySchema, callbackQuerySchema, disconnectParamsSchema } from '@/schemas/dashboard/mercadoPagoOAuth.schema'
import type { MercadoPagoOAuthState } from '@/services/mercado-pago/types'

/**
 * Build the post-callback redirect URL. If the OAuth initiation was triggered
 * from the V2 setup wizard, return to the wizard at step 8 (hash #step-7,
 * since the hash is 0-indexed). Otherwise use the legacy integrations page
 * (venue-scoped if we know the slug, else the global integrations page).
 */
function buildCallbackRedirect(
  dashboardUrl: string,
  state: Pick<MercadoPagoOAuthState, 'returnTo'>,
  legacyPath: string,
  params: Record<string, string>,
): string {
  const search = new URLSearchParams(params).toString()
  if (state.returnTo === 'wizard') {
    return `${dashboardUrl}/setup?${search}#step-7`
  }
  return `${dashboardUrl}${legacyPath}?${search}`
}

/**
 * GET /api/v1/dashboard/integrations/mercadopago/oauth/connect?venueId=...&ecommerceMerchantId=...
 *
 * Authenticated. Redirects the browser to MP's authorization page.
 */
export async function initiate(req: Request, res: Response) {
  const parsed = initiateQuerySchema.safeParse(req.query)
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: parsed.error.errors[0].message })
  }

  const { venueId, ecommerceMerchantId } = parsed.data
  const { userId: staffId } = (req as any).authContext ?? {}
  if (!staffId) {
    return res.status(401).json({ success: false, error: 'No autenticado' })
  }
  // Authorize against REAL venue access, not a fragile token comparison.
  // Handles multi-venue OWNER, multi-org and SUPERADMIN correctly, and blocks
  // users who genuinely lack access to this venue.
  if (!(await userHasVenueAccess(staffId, venueId))) {
    return res.status(403).json({ success: false, error: 'No tienes acceso a esta sucursal' })
  }
  // Pertenecer no basta: conectar la cuenta de cobro exige `venues:manage` (ver permisoDeCobros).
  if (!(await puedeAdministrarCobros(staffId, venueId))) {
    return res.status(403).json({ success: false, error: 'Necesitas permiso para administrar los cobros de este negocio.' })
  }

  try {
    await guardService.getMercadoPagoMerchant(venueId, ecommerceMerchantId)
  } catch (err: any) {
    return res.status(err.statusCode || 401).json({ success: false, error: err.message })
  }

  // When the dashboard's V2 setup wizard kicks off this flow, it appends
  // `?from=wizard` so the callback can redirect back to #step-7 instead of
  // the legacy `/integrations/mercadopago` page. Absence = legacy behavior.
  const fromWizard = (req.query.from as string | undefined) === 'wizard'
  const state = oauthService.signState({
    intent: 'connect_merchant',
    ecommerceMerchantId,
    venueId,
    staffId,
    ...(fromWizard ? { returnTo: 'wizard' as const } : {}),
  })
  logger.info('[MP OAuth] initiate', { venueId, ecommerceMerchantId, staffId, fromWizard })
  return res.redirect(oauthService.buildAuthUrl(state))
}

/**
 * GET /api/v1/integrations/mercadopago/oauth/callback?code=...&state=...
 *
 * PUBLIC endpoint — MP redirects the browser here after the seller authorizes.
 * The browser carries the staff's dashboard session cookie if they came from
 * the dashboard (which they did — the initiate endpoint required auth).
 *
 * We don't authenticate this directly because MP doesn't pass cookies on the
 * redirect (it's a 302 to a third-party URL → browser navigates). State JWT
 * + tenant guard provide the security.
 */
export async function callback(req: Request, res: Response) {
  const parsed = callbackQuerySchema.safeParse(req.query)
  if (!parsed.success) {
    return res.status(400).send('Parámetros OAuth inválidos')
  }

  const dashboardUrl = process.env.PUBLIC_DASHBOARD_URL || process.env.DASHBOARD_URL || process.env.FRONTEND_URL || 'http://localhost:5173'

  // 1. Did MP itself return an error? (User clicked "Cancelar", or scope rejected, etc.)
  if (parsed.data.error) {
    logger.warn('[MP OAuth] callback returned error', {
      err: parsed.data.error,
      description: parsed.data.error_description,
    })
    const params = new URLSearchParams({
      mp_status: 'error',
      reason: parsed.data.error,
      ...(parsed.data.error_description ? { description: parsed.data.error_description } : {}),
    })
    return res.redirect(`${dashboardUrl}/integrations/mercadopago?${params.toString()}`)
  }
  if (!parsed.data.code) {
    return res.redirect(`${dashboardUrl}/integrations/mercadopago?mp_status=error&reason=missing_code`)
  }

  // 2. Verify state JWT (signed by us at initiate time, 10-min TTL).
  let statePayload: MercadoPagoOAuthState
  try {
    statePayload = oauthService.verifyState(parsed.data.state)
  } catch (err) {
    logger.warn('[MP OAuth] state verification failed', { err: String(err) })
    return res.redirect(`${dashboardUrl}/integrations/mercadopago?mp_status=error&reason=invalid_state`)
  }

  // Once we have a venueId from state, every subsequent redirect should land
  // on the venue's integrations page (the OWNER/ADMIN-accessible page that
  // hosts EcommercePaymentsSection). `/venues/:slug/ecommerce-merchants` is
  // SUPERADMIN-only, so redirecting there bounces non-superadmins to home.
  const venue = await prisma.venue.findUnique({
    where: { id: statePayload.venueId },
    select: { slug: true },
  })
  const merchantPath = venue?.slug ? `/venues/${venue.slug}/edit/integrations` : '/integrations/mercadopago'

  // 3. Tenant re-check: the venue + merchant in the state must still be a
  //    valid MERCADO_PAGO merchant (defense-in-depth — someone could have
  //    tampered with their dashboard session in between).
  try {
    await guardService.getMercadoPagoMerchant(statePayload.venueId, statePayload.ecommerceMerchantId)
  } catch (err: any) {
    logger.warn('[MP OAuth] tenant guard rejected callback', {
      err: err.message,
      venueId: statePayload.venueId,
      merchantId: statePayload.ecommerceMerchantId,
    })
    return res.redirect(
      buildCallbackRedirect(dashboardUrl, statePayload, merchantPath, {
        mp_status: 'error',
        reason: 'tenant_check_failed',
      }),
    )
  }

  // 3b. El permiso se revalida AL VOLVER, no sólo al iniciar: el state vive 10 min y en ese rato
  //     pueden haberle quitado `venues:manage` o dado de baja (Codex H5, 24-sep).
  if (!(await puedeAdministrarCobros(statePayload.staffId, statePayload.venueId))) {
    logger.warn('[MP OAuth] callback rechazado: permiso revocado tras iniciar', {
      venueId: statePayload.venueId,
      staffId: statePayload.staffId,
    })
    return res.redirect(
      buildCallbackRedirect(dashboardUrl, statePayload, merchantPath, {
        mp_status: 'error',
        reason: 'permission_revoked',
      }),
    )
  }

  // 3c. Codex S5: si la persona cambió su contraseña o cerró todas sus sesiones DESPUÉS de iniciar,
  //     el state muere con ellas — quien robó la sesión no termina de ligar una cuenta de cobro.
  if (await motivoDeConcesionInvalidada(statePayload.staffId, emisionDelToken(statePayload as { iat?: number; emitidoMs?: number }))) {
    logger.warn('[MP OAuth] callback rechazado: la sesión se cortó tras iniciar', {
      venueId: statePayload.venueId,
      staffId: statePayload.staffId,
    })
    return res.redirect(
      buildCallbackRedirect(dashboardUrl, statePayload, merchantPath, {
        mp_status: 'error',
        reason: 'session_revoked',
      }),
    )
  }

  // 4. Exchange code → tokens, persist (encrypted).
  try {
    const tokens = await oauthService.exchangeCodeForTokens(parsed.data.code)
    await connectionService.persistTokens(statePayload.ecommerceMerchantId, tokens)

    logger.info('[MP OAuth] connected', {
      venueId: statePayload.venueId,
      ecommerceMerchantId: statePayload.ecommerceMerchantId,
      mpUserId: tokens.user_id,
    })

    return res.redirect(
      buildCallbackRedirect(dashboardUrl, statePayload, merchantPath, {
        mp_status: 'connected',
        ecommerceMerchantId: statePayload.ecommerceMerchantId,
      }),
    )
  } catch (err: any) {
    logger.error('[MP OAuth] token exchange failed', {
      err: err.message,
      venueId: statePayload.venueId,
      ecommerceMerchantId: statePayload.ecommerceMerchantId,
    })
    return res.redirect(
      buildCallbackRedirect(dashboardUrl, statePayload, merchantPath, {
        mp_status: 'error',
        reason: 'token_exchange_failed',
        ecommerceMerchantId: statePayload.ecommerceMerchantId,
        ...(err.message ? { description: err.message } : {}),
      }),
    )
  }
}

/**
 * DELETE /api/v1/dashboard/venues/:venueId/ecommerce-merchants/:merchantId/mercadopago/oauth
 *
 * Authenticated. Removes the MP credentials from the merchant. Does NOT revoke
 * the token on MP's side — the seller can do that from their own MP account.
 * If revocation matters, we can add a call to MP's /users/{user_id}/applications/{app_id}
 * DELETE endpoint in a follow-up.
 */
export async function disconnect(req: Request, res: Response) {
  const parsed = disconnectParamsSchema.safeParse(req.params)
  if (!parsed.success) {
    return res.status(400).json({ success: false, error: parsed.error.errors[0].message })
  }

  const { venueId, merchantId } = parsed.data
  const { userId: staffId } = (req as any).authContext ?? {}
  if (!staffId) {
    return res.status(401).json({ success: false, error: 'No autenticado' })
  }
  // Authorize against real venue access before mutating credentials.
  if (!(await userHasVenueAccess(staffId, venueId))) {
    return res.status(403).json({ success: false, error: 'No tienes acceso a esta sucursal' })
  }
  // Pertenecer no basta: desconectar la cuenta de cobro exige `venues:manage` (ver permisoDeCobros).
  if (!(await puedeAdministrarCobros(staffId, venueId))) {
    return res.status(403).json({ success: false, error: 'Necesitas permiso para administrar los cobros de este negocio.' })
  }

  try {
    await guardService.getMercadoPagoMerchant(venueId, merchantId)
  } catch (err: any) {
    return res.status(err.statusCode || 401).json({ success: false, error: err.message })
  }

  await connectionService.clearCredentials(merchantId)
  logger.info('[MP OAuth] disconnected', { venueId, merchantId })
  return res.json({ success: true })
}
