// src/routes/index.ts
import express from 'express'
import dashboardRoutes from './dashboard.routes'
import organizationRoutes from './organization.routes'
import tpvRoutes from './tpv.routes'
import invitationRoutes from './invitations.routes'
import onboardingRoutes from './onboarding.routes'
import superadminRoutes from './superadmin.routes'
import liveDemoRoutes from './liveDemo.routes'
import demoRoutes from './demo.routes'
import sdkRoutes from './sdk.routes'
import partnerRoutes from './partner.routes'
import mobileRoutes from './mobile.routes'
import meRoutes from './me.routes'
import consumerRoutes from './consumer.routes'
import googleCalendarRoutes from './google-calendar.routes'
import mercadoPagoRoutes from './mercado-pago.routes'
import deliveryChannelsRoutes from './delivery-channels.routes'
import crmRoutes from './crm.routes'
import { ocultarContacto } from '../middlewares/ocultarContacto.middleware'
import { ocultarCostos } from '../middlewares/ocultarCostos.middleware'
import { tpvVersionGate } from '../middlewares/tpv-version-gate.middleware'
import { marcarRutaDeLaTpv } from '../services/shared/importePorPeso'

const router = express.Router({ mergeParams: true })

// Antes que las rutas del personal: tapan el contacto del cliente y los costos a quien no tiene la casilla (hz:e255fb63:D1).
router.use(['/dashboard', '/organizations', '/tpv', '/mobile', '/me'], ocultarContacto, ocultarCostos)
router.use('/dashboard', dashboardRoutes) // All dashboard routes under /api/v1/dashboard
// (removed 2026-08-17) '/analytics' servía UN endpoint, `/overview`, que era un MOCK: cero consultas a
// la DB y `Math.random()` sobre constantes (ARR 1,245,000 · MRR 103,750 · NPS 41 · churn 2.8%). Eran
// métricas de SaaS —de Avoqado como empresa—, no de un venue, y cualquier MANAGER/OWNER/VIEWER las veía
// como suyas en `/venues/:slug/analytics`. La analítica REAL vive en `/dashboard` (generalStats,
// sales-summary, sales-by-item) y `src/services/command-center/`. El precedente interno es
// `generalStats.dashboard.service.ts:244,958`: donde no hay medición se devuelve 0, no se inventa.
router.use('/organizations', organizationRoutes) // Organization-level routes for OWNER dashboard
router.use('/tpv', marcarRutaDeLaTpv, tpvVersionGate, tpvRoutes) // All TPV routes under /api/v1/tpv (with version gate); la marca: cuenta del peso
router.use('/invitations', invitationRoutes) // All invitation routes under /api/v1/invitations
router.use('/onboarding', onboardingRoutes) // All onboarding routes under /api/v1/onboarding
router.use('/superadmin', superadminRoutes) // All superadmin routes under /api/v1/superadmin
router.use('/live-demo', liveDemoRoutes) // Live demo routes for demo.dashboard.avoqado.io
router.use('/demo', demoRoutes) // Legacy demo redirects for obsolete QR codes
router.use('/sdk', sdkRoutes) // Avoqado Payment SDK routes under /api/v1/sdk
router.use('/partner', partnerRoutes) // Partner API (PlayTelecom, etc.) under /api/v1/partner
router.use('/mobile', mobileRoutes) // Mobile app routes (iOS, Android) under /api/v1/mobile
router.use('/consumer', consumerRoutes) // Public consumer app routes under /api/v1/consumer
router.use('/me', meRoutes) // Current user routes under /api/v1/me
router.use('/google-calendar', googleCalendarRoutes) // Google Calendar Sync (Phase 1)
router.use('/integrations/mercadopago', mercadoPagoRoutes) // MP marketplace OAuth (Phase 7 of MP plan v3)
router.use('/delivery-channels', deliveryChannelsRoutes) // Gestión de canales de delivery (Task 10)
// Avoqado's own CRM (spec 2026-10-30): outside `/superadmin` on purpose — its `crm:*` keys open nothing of the superadmin.
router.use('/crm', crmRoutes)

export default router
