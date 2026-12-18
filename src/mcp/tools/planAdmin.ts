import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { getPlanState } from '@/services/dashboard/planState.service'
import { vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { conElPlanDeLaV2 } from '@/services/billing/planOfferV2'

/**
 * MCP tools for the venue base-plan (tier) lifecycle — READ-ONLY for now.
 *  - get_venue_plan_status (read) — planTier / grandfathered / trialEndsAt / state, plus WHERE the plan comes from
 *    (origin: classic subscription, campaign contract or courtesy) and whether the pause offer applies
 *
 * The WRITE actions (set grandfathered, comp plan, extend trial) stay dashboard-superadmin-only
 * for now and are intentionally NOT exposed here. Kept in lockstep with the dashboard plan portal
 * + planState.service / superadmin plan-admin endpoints.
 */
export function registerPlanAdminTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'get_venue_plan_status',
    'Estado del plan de un negocio al que tienes acceso. El plan puede venir de una suscripción clásica, de un contrato de campaña o de una cortesía (prueba o plan regalado): origin dice cuál (kind CLASSIC, CONTRACT, COMP o NONE si no hay plan), con su nivel (tier PRO o PREMIUM), su precio mensual en pesos con IVA (gross) y sin IVA (base), su intervalo, hasta cuándo está pagado (currentPeriodEnd), cuándo deja de renovarse si ya se programó (cancelAt) y el contrato (contractId) cuando viene de uno. Si paga con un cupón, discount trae lo que de verdad paga en pesos con IVA (gross), el porcentaje (percentOff), si es de una vez, por meses o sin fin (duration) y hasta cuándo dura (endsAt); price sigue siendo el precio sin descuento. Lee origin primero: planTier y state no cuentan los contratos, así que un negocio que paga Premium por contrato trae planTier null y state none, pero origin CONTRACT con tier PREMIUM. También dice si el negocio es GRANDFATHERED (exento del tope de usuarios de Gratis y de todos los muros de pago), cuándo termina una prueba (trialEndsAt), con más planes que Gratis, Pro y Premium el plan por su id y su nombre (planId, planName), y si hoy se le puede ofrecer pausar el plan en vez de cancelarlo (pauseOfferEligible). Si un plan local manda (una prueba gratis sin tarjeta, un prepago, una cortesía o una prórroga), contratoLocal trae su tipo (PRUEBA, PREPAGO, CORTESIA o PRORROGA), el plan (planId, planName), hasta cuándo dura (hasta) y hasta cuándo sigue con acceso por la gracia de 3 días (finDeGracia); cuando viene, contratoLocal gana a origin y a planTier: ése es el plan que el negocio usa hoy. Responde «¿en qué plan está este negocio? ¿cuánto paga y hasta cuándo? ¿está grandfathered? ¿cuándo termina su prueba?». Pasa venueId. Sólo lectura: no cambia el plan, la exención ni la prueba.',
    {
      venueId: z.string().describe('Venue whose plan status to read (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // A7: con una v2 vigente, el plan por su id y su nombre en la vigente (leerla nunca lanza: sin ella, la respuesta de hoy).
      // Sólo se muestra: el contrato nuevo se lee degradando (planes libres, ola 12).
      const state = conElPlanDeLaV2(await getPlanState(venueId, { degradar: true }), await vigenteV2ParaMostrar())
      return text({
        venueId,
        planTier: state.planTier, // 'GRATIS' | 'PRO' | 'PREMIUM' | 'ENTERPRISE' | null
        // A7: sólo con una oferta de planes libres vigente: el plan por su id y su nombre en la vigente.
        ...(state.planId !== undefined ? { planId: state.planId, planName: state.planName } : {}),
        grandfathered: state.grandfathered, // exempt from seat cap + every feature paywall
        trialEndsAt: state.trialEndsAt, // ISO string or null
        state: state.state, // none | trial | active | canceling | past_due | suspended | canceled
        // Where the plan comes from: a contract-paid Premium has planTier null / state 'none' but origin CONTRACT PREMIUM.
        // Only the customer-facing fields; price is already in pesos.
        origin: state.origin
          ? {
              kind: state.origin.kind,
              tier: state.origin.tier,
              price: state.origin.price,
              interval: state.origin.interval,
              currentPeriodEnd: state.origin.currentPeriodEnd,
              cancelAt: state.origin.cancelAt,
              contractId: state.origin.contractId,
              // D5: con un cupón vigente, lo que de verdad paga (pesos con IVA) y hasta cuándo; null = paga el precio.
              discount: state.origin.discount ?? null,
            }
          : null,
        pauseOfferEligible: state.pauseOfferEligible ?? false,
        // C9 (Codex b1b r1 #9): con un plan local que manda, su bloque (gana a origin). Sin él, la llave no viene (la respuesta de hoy).
        ...(state.planLocal
          ? {
              contratoLocal: {
                tipo: state.planLocal.tipo,
                planId: state.planLocal.planId,
                planName: state.planLocal.planName,
                hasta: state.planLocal.hasta,
                // R7: la gracia de ESTE contrato, no la de toda la cadena.
                finDeGracia: state.planLocal.finDeGracia ?? null,
              },
            }
          : {}),
      })
    },
  )
}
