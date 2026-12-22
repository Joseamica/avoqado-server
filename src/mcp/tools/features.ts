import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { daAcceso } from '@/services/access/ventanaDeAcceso'
import { z } from 'zod'
import prisma from '@/utils/prismaClient'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { featureCatalogQuery, listFeatureCatalogVigente } from '@/services/launchCampaigns/featureCatalog.service'
import { getVenuePlanInfo } from '@/services/access/basePlan.service'

const round2 = (n: number): number => Math.round(n * 100) / 100

export function registerFeatureTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'venue_entitlements',
    'Plan y códigos de funciones contratadas vigentes del negocio. Si viene planName, ése es su plan; tier es para versiones anteriores de las apps y puede no coincidir. Sin planName, su plan es tier. Incluye compras individuales y paquetes sin cambiar el nivel del plan. No contiene precios; los módulos, ajustes y permisos de cada persona se comprueban por separado.',
    { venueId: z.string().describe('Negocio dentro de tu acceso') },
    async ({ venueId }) => {
      guard.venueFilter(venueId)
      return text({ venueId, ...(await getVenuePlanInfo(venueId)) })
    },
  )

  server.tool(
    'feature_catalog',
    'Catálogo público completo de capacidades de Avoqado, con búsqueda, categorías y paginación. Describe planes, funciones base y módulos asistidos. No es una cotización ni confirma acceso o disponibilidad de compra; no contiene precios. Para lo contratado usa venue_features y subscription_status.',
    featureCatalogQuery.shape,
    async input => text(await listFeatureCatalogVigente(input)),
  )

  server.tool(
    'venue_features',
    'What a venue you can access has turned ON: its active modules (included capabilities like serialized inventory, attendance) and its active paid features/add-ons (with category, monthly price, and whether each is paid, on trial, past due within its grace period, suspended for non-payment, or an expired trial), plus the recurring monthly cost of those add-ons. Answers "¿qué tengo activado / contratado? ¿qué módulos y features tengo? ¿cuánto pago al mes en add-ons?". Pass venueId. (For the base plan itself use subscription_status.)',
    {
      venueId: z.string().describe('Venue whose modules & features to read (must be in your scope)'),
    },
    async ({ venueId }) => {
      const where = guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      const [modules, features] = await Promise.all([
        prisma.venueModule.findMany({
          where: { ...where, enabled: true },
          select: { enabledAt: true, module: { select: { code: true, name: true } } },
          orderBy: { enabledAt: 'asc' },
        }),
        prisma.venueFeature.findMany({
          where: { ...where, active: true },
          select: {
            monthlyPrice: true,
            startDate: true,
            endDate: true, // not-null = trial period (per schema), null = paid subscription
            suspendedAt: true,
            gracePeriodEndsAt: true,
            active: true,
            feature: { select: { code: true, name: true, category: true } },
          },
          orderBy: { startDate: 'asc' },
        }),
      ])

      const featureRows = features.map(f => {
        // D4 + D6 (5-nov-2026): el estado sale de la regla única del portero (ventanaDeAcceso.ts), no sólo de `endDate`.
        const ahora = new Date()
        const conAcceso = daAcceso(f, ahora)
        const state = f.suspendedAt
          ? 'suspended'
          : conAcceso
            ? f.gracePeriodEndsAt
              ? 'past_due'
              : f.endDate
                ? 'trial'
                : 'active'
            : f.gracePeriodEndsAt
              ? 'suspended'
              : 'expired'
        return {
          code: f.feature.code,
          name: f.feature.name,
          category: f.feature.category,
          monthlyPrice: round2(Number(f.monthlyPrice)),
          state, // 'active' (paid) | 'trial' | 'past_due' (payment failed, still in its grace) | 'suspended' (no access for non-payment) | 'expired' (trial ended)
          since: f.startDate.toISOString(),
          ...(f.endDate ? { trialEndsAt: f.endDate.toISOString() } : {}),
          ...(f.suspendedAt ? { suspendedAt: f.suspendedAt.toISOString() } : {}),
          ...(f.gracePeriodEndsAt ? { gracePeriodEndsAt: f.gracePeriodEndsAt.toISOString() } : {}),
        }
      })
      // Only paid add-ons count toward what's billed each month: active ones and those whose charge is being retried (past_due).
      const monthlyFeatureCost = round2(
        featureRows.filter(f => f.state === 'active' || f.state === 'past_due').reduce((s, f) => s + f.monthlyPrice, 0),
      )

      return text({
        venueId,
        moduleCount: modules.length,
        featureCount: featureRows.length,
        monthlyFeatureCost,
        modules: modules.map(m => ({ code: m.module.code, name: m.module.name, since: m.enabledAt.toISOString() })),
        features: featureRows,
      })
    },
  )
}
