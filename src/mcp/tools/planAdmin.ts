import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { formatInTimeZone } from 'date-fns-tz'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { text } from '../respond'
import { getPlanState } from '@/services/dashboard/planState.service'
import { vigenteV2ParaMostrar } from '@/services/billing/nombresDeLosPlanes'
import { conElPlanDeLaV2 } from '@/services/billing/planOfferV2'
import prisma from '@/utils/prismaClient'
import { zonaValida } from '@/utils/datetime'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'

/**
 * MCP tools for the venue base-plan (tier) lifecycle — READ-ONLY for now.
 *  - get_venue_plan_status (read) — planTier / grandfathered / trialEndsAt / state, plus WHERE the plan comes from
 *    (origin: classic subscription, campaign contract or courtesy)
 *
 * The WRITE actions (set grandfathered, comp plan, extend trial) stay dashboard-superadmin-only
 * for now and are intentionally NOT exposed here. Kept in lockstep with the dashboard plan portal
 * + planState.service / superadmin plan-admin endpoints.
 */
/**
 * E9: lo que la tool agrega de planes libres. Codex b1e r1 #5: con el interruptor apagado la descripción es la de antes, byte por byte (el
 * catálogo lo lee todo cliente conectado).
 */
const FRASES_DE_PLANES_LIBRES =
  'Un plan pagado con tarjeta trae origin CONTRACT con su planId, su precio con IVA (gross) y sin IVA (base) del último periodo y su intervalo (month o year); su tier es el nivel para las apps viejas y puede ser null. ' +
  'Con planes libres, pagadoHasta dice hasta cuándo está cubierto (fecha y hora del negocio) y cobroAlVencer la tarjeta guardada para cobrarse al terminar el plan: su estado (PENDIENTE, COBRANDO, FALLO o REVISAR), el plan, el intervalo (MONTHLY o YEARLY), la marca y los últimos 4 dígitos de la tarjeta, cuándo se cobra (seCobraEl, fecha y hora del negocio) y el importe en pesos con IVA; null si no hay un cobro así programado, que no dice si el negocio tiene o no una tarjeta. ' +
  'pagadoHasta, contratoLocal.hasta, contratoLocal.finDeGracia, obligacion.hasta y obligacion.sigueHasta dicen el último momento de cada tramo (lo cubierto, el contrato y su gracia), en la hora del negocio (lo que acaba a las 0:00 del día 23 sale como 22 a las 23:59). ' +
  'modoDelPlan dice cómo se ve «Tu plan» en el panel: LIBRES (la página de planes libres), CLASICO (la de siempre) o DESCONOCIDO (no se pudo leer la oferta de planes; vuelve a intentarlo). ' +
  'pasaAGratisEl dice el día en que el negocio pasa a Gratis si nada lo renueva (fecha y hora del negocio); null si una tarjeta o suscripción lo renueva o si no aplica. ' +
  'pasarAGratis dice si el negocio puede pasar a Gratis y conservar sólo algunas funciones, pagándolas aparte (en «Tu plan», «Pasar a Gratis y conservar funciones»): como CAMBIAR (hoy mismo: al confirmarse el pago su plan termina y se le descuenta lo que no usó), ELEGIR (su plan ya terminó y corren sus 3 días) o ESPERAR, con su motivo (PAGA_PRIMERO, SE_VA_A_COBRAR, SE_ESTA_COBRANDO, QUITA_TU_TARJETA o CUANDO_TERMINE), hasta cuándo dura su plan (termina), si se renueva solo (seRenueva) y hasta cuándo puede elegir sin que nada se apague (eligeHasta; null = no tiene esos 3 días y se apagan a la hora de termina); cambiaHasta es hasta cuándo puede hacerlo quien lo cambia hoy sin esos 3 días (en su último día ya no se puede; null si no aplica); termina, eligeHasta y cambiaHasta también son el último momento, en la hora del negocio; null si no aplica. Qué pagaría y qué se le descuenta lo dice quote_hybrid_purchase. ' +
  'pagaDoce dice por dónde se pagaría el plan por 12 meses: APUNTE (la tarjeta guardada pasa al anual, con su importe en pesos con IVA), COMPRA (se compra el anual de su plan), GUARDAR (se guarda la tarjeta para el anual) o PAGAR_HOY (se compra hoy el anual); null si no aplica. ' +
  'obligacion dice lo que el negocio autorizó pagar, aparte del plan que usa hoy (una cortesía nunca lo es): tipo SUSCRIPCION (su tarjeta se renueva sola) o APUNTE (la tarjeta guardada), su id y su revision, el plan (planId, planName), el intervalo (MONTHLY o YEARLY), el importe en pesos con IVA (importe; null si no se sabe), su estado (AL_DIA, COBRANDO, FALLO o REVISAR), cuándo se cobra o cuándo no se pudo cobrar (seCobraEl), hasta cuándo puede pagarlo (hasta) y hasta cuándo llega lo que ya pagó (o su prueba) de ese plan (sigueHasta; null si ya terminó o si la cobertura termina en otro plan), fecha y hora del negocio; null si no tiene un cobro automático de un plan nuevo. ' +
  'En los dos, seCobraEl es null si no se sabe o si la sucursal está suspendida, porque no se cobra mientras siga así; FALLO quiere decir que el banco rechazó la tarjeta, y REVISAR que el cobro no se intentó porque ya no era el que el negocio autorizó. '

export function registerPlanAdminTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  server.tool(
    'get_venue_plan_status',
    `Estado del plan de un negocio al que tienes acceso. El plan puede venir de una suscripción clásica, de un contrato de campaña o de una cortesía (prueba o plan regalado): origin dice cuál (kind CLASSIC, CONTRACT, COMP o NONE si no hay plan), con su nivel (tier PRO o PREMIUM), su precio en pesos con IVA (gross) y sin IVA (base) por cada periodo, el periodo (interval: month = al mes, year = al año), hasta cuándo está pagado (currentPeriodEnd), cuándo deja de renovarse si ya se programó (cancelAt) y el contrato (contractId) cuando viene de uno. Si paga con un cupón, discount trae lo que de verdad paga en pesos con IVA (gross), el porcentaje (percentOff), si es de una vez, por meses o sin fin (duration) y hasta cuándo dura (endsAt); price sigue siendo el precio sin descuento. Lee origin primero: planTier y state no cuentan los contratos, así que un negocio que paga Premium por contrato trae planTier null y state none, pero origin CONTRACT con tier PREMIUM. También dice si el negocio es GRANDFATHERED (exento del tope de usuarios de Gratis y de todos los muros de pago), cuándo termina una prueba (trialEndsAt) y, con más planes que Gratis, Pro y Premium, el plan por su id y su nombre (planId, planName). Si un plan local manda (una prueba gratis sin tarjeta, un prepago, una cortesía o una prórroga), contratoLocal trae su tipo (PRUEBA, PREPAGO, CORTESIA o PRORROGA), el plan (planId, planName), hasta cuándo dura (hasta) y hasta cuándo sigue con acceso por la gracia de 3 días (finDeGracia); cuando viene, contratoLocal gana a origin y a planTier: ése es el plan que el negocio usa hoy. ${PLANES_LIBRES_LISTOS ? FRASES_DE_PLANES_LIBRES : ''}Responde «¿en qué plan está este negocio? ¿cuánto paga y hasta cuándo? ¿está grandfathered? ¿cuándo termina su prueba?». Pasa venueId. Sólo lectura: no cambia el plan, la exención ni la prueba.`,
    {
      venueId: z.string().describe('Venue whose plan status to read (must be in your scope)'),
    },
    async ({ venueId }) => {
      guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
      // A7: con una v2 vigente, el plan por su id y su nombre en la vigente (leerla nunca lanza: sin ella, la respuesta de hoy).
      // Sólo se muestra: el contrato nuevo se lee degradando (planes libres, ola 12).
      const state = conElPlanDeLaV2(await getPlanState(venueId, { degradar: true, conBotones: true }), await vigenteV2ParaMostrar())
      // E9: las fechas de la tarjeta guardada y de «pagado hasta», en la hora del negocio; el importe, en pesos.
      // Revisión de la ola r1, M3: «pagado hasta» es de planes libres: con el interruptor apagado, la respuesta de develop (sin la llave).
      const pagadoHasta = PLANES_LIBRES_LISTOS ? state.pagadoHasta : undefined
      const obligacion = PLANES_LIBRES_LISTOS ? state.obligacion : undefined
      const planLocal = state.planLocal
      const { pasarAGratis } = state
      const conFechas =
        !!pasarAGratis ||
        state.cobroAlVencer !== undefined ||
        pagadoHasta !== undefined ||
        obligacion !== undefined ||
        (PLANES_LIBRES_LISTOS && !!planLocal)
      const zona = conFechas
        ? zonaValida((await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone)
        : ''
      const local = (iso: string | null | undefined) => (iso ? formatInTimeZone(new Date(iso), zona, 'yyyy-MM-dd HH:mm') : null)
      // Un fin guardado es el primer instante SIN acceso: lo que se dice como «hasta» es el último momento con él.
      const ultimo = (iso: string | null | undefined) => (iso ? local(new Date(new Date(iso).getTime() - 1).toISOString()) : null)
      const cobro = state.cobroAlVencer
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
              // Coherencia B1 r1 #4: el plan v2 pagado con tarjeta (sólo con el interruptor prendido; sin él, la llave no viene).
              ...(state.origin.planId ? { planId: state.origin.planId } : {}),
            }
          : null,
        pauseOfferEligible: state.pauseOfferEligible ?? false,
        // C9 (Codex b1b r1 #9): con un plan local que manda, su bloque (gana a origin). Sin él, la llave no viene (la respuesta de hoy).
        ...(planLocal
          ? {
              contratoLocal: {
                tipo: planLocal.tipo,
                planId: planLocal.planId,
                planName: planLocal.planName,
                // Con el interruptor apagado, como hoy (UTC).
                hasta: PLANES_LIBRES_LISTOS ? ultimo(planLocal.hasta) : planLocal.hasta,
                // R7: la gracia de ESTE contrato, no la de toda la cadena.
                finDeGracia: PLANES_LIBRES_LISTOS ? ultimo(planLocal.finDeGracia) : (planLocal.finDeGracia ?? null),
              },
            }
          : {}),
        ...(pagadoHasta !== undefined ? { pagadoHasta: ultimo(pagadoHasta) } : {}),
        ...(PLANES_LIBRES_LISTOS && state.pasaAGratisEl !== undefined ? { pasaAGratisEl: local(state.pasaAGratisEl) } : {}),
        ...(cobro !== undefined
          ? {
              cobroAlVencer: cobro && {
                estado: cobro.estado,
                planName: cobro.planName,
                intervalo: cobro.intervalo,
                marca: cobro.marca,
                ultimos4: cobro.ultimos4,
                seCobraEl: local(cobro.seCobraEl),
                importe: cobro.importeCents / 100,
              },
            }
          : {}),
        // Ola E r4: lo que autorizó pagar (del estado común), con fechas en la hora del negocio. Apagado, la llave no viene.
        ...(obligacion !== undefined
          ? {
              obligacion: obligacion && {
                tipo: obligacion.tipo,
                // Codex b2-s2 r1 #8: la misma identidad y revisión que GET /plan.
                id: obligacion.id,
                revision: obligacion.revision,
                planId: obligacion.planId,
                planName: obligacion.planName,
                intervalo: obligacion.intervalo,
                importe: typeof obligacion.importeCents === 'number' ? obligacion.importeCents / 100 : null,
                estado: obligacion.estado,
                seCobraEl: local(obligacion.seCobraEl),
                hasta: ultimo(obligacion.hasta),
                sigueHasta: ultimo(obligacion.sigueHasta),
              },
            }
          : {}),
        // hz:e5b93316:D6: ¿puede pasar a Gratis y conservar funciones? (sólo con «Tu plan» de planes libres).
        ...(pasarAGratis !== undefined
          ? {
              pasarAGratis: pasarAGratis && {
                como: pasarAGratis.como,
                motivo: pasarAGratis.motivo,
                planName: pasarAGratis.planName,
                seRenueva: pasarAGratis.seRenueva,
                termina: ultimo(pasarAGratis.termina),
                eligeHasta: ultimo(pasarAGratis.eligeHasta),
                cambiaHasta: ultimo(pasarAGratis.cambiaHasta),
              },
            }
          : {}),
        // B2-S2: si «Tu plan» es el de planes libres, el clásico o no se pudo leer la oferta (sólo con el interruptor prendido).
        ...(state.modoDelPlan !== undefined ? { modoDelPlan: state.modoDelPlan } : {}),
        // B2-S2: por dónde se pagan 12 meses (sólo con «Tu plan» de planes libres; sin la llave, como develop).
        ...(state.pagaDoce !== undefined
          ? {
              pagaDoce: state.pagaDoce && {
                via: state.pagaDoce.via,
                planId: state.pagaDoce.planId,
                planName: state.pagaDoce.planName,
                importe: typeof state.pagaDoce.importeCents === 'number' ? state.pagaDoce.importeCents / 100 : null,
              },
            }
          : {}),
      })
    },
  )
}
