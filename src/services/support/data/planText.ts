import type { NombresDeLosPlanes } from '@/services/billing/nombresDeLosPlanes'
import type { PlanOrigin, PlanState } from '@/services/dashboard/planState.service'
import { fraseDelCobroSinHacer } from '@/services/planesLibres/cobroQueNoSeHizo'
import type { DataScope } from './catalog'
import { checkRendered, template, type Rendered } from './check'

/**
 * El texto de «Tu plan» del bot, en un módulo PURO (sin base, sin config): lo importan la capacidad `plan_status` y el editor de
 * la oferta (`problemasDeLaOferta`), que así rechaza lo mismo que el bot no podría decir (B4, Task 4).
 */

/**
 * El estado del plan más el nombre de cada plan (el de la versión vigente del editor). `planesLibres` lo pone `plan_status` sólo con el
 * interruptor prendido: entonces un plan local que manda (`planLocal`) se dice por su nombre (coherencia B1 r1 #4).
 * `pruebaSinTarjeta`: la suscripción empezó como prueba sin tarjeta (sigue así aunque después la ponga).
 */
export type PlanData = PlanState & { nombres?: NombresDeLosPlanes; planesLibres?: true; pruebaSinTarjeta?: true }

/** Coherencia #4: hasta cuándo, según el tipo del plan local que manda (las mismas palabras que el panel: prueba, cortesía, pagado). */
const HASTA_DEL_LOCAL: Record<string, (plan: Nombre, dia: Nombre) => string> = {
  PRUEBA: (_, dia) => `Tu prueba termina el ${dia()}.`,
  CORTESIA: (plan, dia) => `Tu plan ${plan()} es de cortesía hasta el ${dia()}.`,
  PREPAGO: (plan, dia) => `Tu plan ${plan()} está pagado hasta el ${dia()}.`,
  PRORROGA: (plan, dia) => `Tu plan ${plan()} sigue hasta el ${dia()}.`,
}

/** `instante` es el primero SIN acceso: «hasta el X» dice el último día CON él. */
const ultimoDia = (instante: string | Date) => new Date(new Date(instante).getTime() - 1)

/** Lo de hoy, byte por byte, cuando no hay una versión del editor (sin base: este módulo es puro). */
const NOMBRES_DE_HOY: NombresDeLosPlanes = { FREE: 'Gratis', PRO: 'Pro', PREMIUM: 'Premium' }
/** El nombre de un plan donde el texto lo dice: un hueco de texto, para que checkRendered lo cotee como cualquier dato de la base. */
type Nombre = () => string

/**
 * La frase de «Tu plan», en el orden del panel: lo que frena el plan (sólo el clásico: pausado o con el cobro fallido; un contrato con
 * un problema de pago) antes que sus fechas. null cuando el panel no dice nada (p. ej. Stripe no contestó: no hay fecha).
 */
function planSentence(
  t: ReturnType<typeof template>,
  state: PlanData,
  origin: PlanOrigin,
  tier: Nombre,
  free: Nombre,
  now: Date,
): string | null {
  const until = origin.cancelAt ?? origin.currentPeriodEnd
  // Canceló debiendo: ya no se le cobra y lo conserva hasta su gracia; pedirle la tarjeta la contradice (hz:126035cb:D22, como el panel)
  if (origin.kind === 'CLASSIC' && origin.cancelAt && (state.state === 'suspended' || state.state === 'past_due'))
    return state.state === 'past_due' && state.gracePeriodEndsAt
      ? `Cancelaste tu plan ${tier()} y ya no intentaremos cobrarlo. Lo conservas hasta el ${t.date(state.gracePeriodEndsAt)}; después pasas a ${free()}.`
      : `Cancelaste tu plan ${tier()} y ya no intentaremos cobrarlo.`
  if (origin.kind === 'CLASSIC' && state.state === 'suspended')
    return 'Tu pago está pendiente y el acceso de pago está en pausa. Actualiza tu método de pago para recuperarlo.'
  if (origin.kind === 'CLASSIC' && state.state === 'past_due')
    // La gracia (D4 y D6: 4 días tras una prueba, 7 para quien ya pagaba) la fija la cobranza; aquí sólo se dice hasta qué día
    return state.gracePeriodEndsAt
      ? `No pudimos cobrar tu plan. Actualiza tu método de pago antes del ${t.date(state.gracePeriodEndsAt)} para no perderlo.`
      : 'No pudimos cobrar tu plan. Actualiza tu método de pago para no perderlo.'
  if (origin.kind === 'CONTRACT' && origin.paymentIssue)
    return 'Un reembolso o una disputa afectó el pago de esta compra. Estamos revisando su acceso. Las funciones pagadas por otras compras se conservan.'
  // T-F16 (`TRIAL_ENDS_FREE` del panel): la prueba termina sin cobrar y hay un Básico publicado; un contrato del Básico le gana
  if (state.trialModality === 'ENDS_FREE' && state.basicOffer && !state.basicPlan) {
    const ends = state.trialEndsAt ?? origin.cancelAt ?? origin.currentPeriodEnd
    return ends
      ? `Tu prueba termina el ${t.date(ends)}. Ese día podrás contratar el Básico.`
      : 'Cuando termine tu prueba podrás contratar el Básico.'
  }
  if (origin.kind === 'COMP')
    return until ? `Tu plan ${tier()} es de cortesía hasta el ${t.date(until)}.` : `Tu plan ${tier()} es de cortesía.`
  if (origin.cancelAt)
    return origin.kind === 'CONTRACT'
      ? `Tu plan ${tier()} deja de renovarse el ${t.date(origin.cancelAt)}.`
      : `Tu plan ${tier()} sigue activo hasta el ${t.date(origin.cancelAt)}; después pasas a ${free()}.`
  // En una prueba con tarjeta esa fecha es el PRIMER cobro, no una renovación (D3). Ola r5 (revisión r4 Important 1) y hz:e5b93316:D3
  // (también apagado, en un plan clásico o un contrato v1): nunca con una fecha que ya pasó (una renovación que no se cobró, o Stripe
  // que no contestó): mejor nada que decir que se renueva.
  if (!until || new Date(until) <= now) return null
  // hz:627e2d60:D8: suspender detiene la renovación (founder, 22-dic): lo mismo que lee el dueño en el panel (`SuspendedPlanNote`).
  if (state.sucursalSuspendida)
    return state.state === 'trial'
      ? `Tu prueba termina el ${t.date(until)}. Si para entonces la sucursal sigue suspendida, no se te cobrará y el plan terminará.`
      : `Está pagado hasta el ${t.date(until)} y no se renovará mientras la sucursal esté suspendida.`
  if (state.state !== 'trial') return `Se renueva el ${t.date(until)}.`
  // Sin tarjeta no hay cobro: la frase es verdad la haya guardado ya o no, en «Tu plan» o en «Métodos de pago».
  return state.pruebaSinTarjeta
    ? `Tu prueba termina el ${t.date(until)}. Ese día sólo se cobra si ya guardaste una tarjeta.`
    : `Tu primer cobro será el ${t.date(until)}.`
}

/**
 * T-F19 (Codex 1): la B no da precios. Lo que pone el plan no puede traer un signo de moneda ni una palabra de dinero: checkRendered deja
 * pasar un texto de la base («Básico $499 + IVA» pasaba como hueco de texto). Si los trae, render lanza y la B no lo manda
 * (`SUPPORT_DATA_CHECK_FAILED`). Hoy todo lo del plan es texto fijo («Básico», «Pro»…): es la red para un campo de plan nuevo.
 * T-F19b: el nombre de la sucursal no se revisa; «Tacos a 10 pesos» es un negocio, no un precio.
 */
const MONEY = /[$¢£€¥]|\b(?:MXN|USD|IVA|pesos?)\b/i
export function withoutPrice(rendered: Rendered, venueName: string): Rendered {
  const plan = rendered.figures
    .filter(f => f.kind === 'text' && f.value === venueName)
    .reduce((text, venue) => text.split(venue.shown).join(' '), rendered.text)
  if (MONEY.test(plan.normalize('NFKC').replace(/\p{Cf}/gu, ''))) throw new Error('El texto del plan trae un precio')
  return rendered
}

/** El texto de «Tu plan», sin precios (withoutPrice). */
export const renderPlan = (scope: DataScope, state: PlanData): Rendered => withoutPrice(planText(scope, state), scope.venueName)

/** Las fechas son días de la sucursal (`t.date`); los huecos se anotan en el orden en que salen. */
function planText(scope: DataScope, state: PlanData): Rendered {
  const t = template(scope.timezone)
  const nombres = state.nombres ?? NOMBRES_DE_HOY
  const origin = state.origin
  // Coherencia #4: un plan local de planes libres que manda (el fundador va antes): su nombre y hasta cuándo, como «Tu plan» y el MCP.
  const local = state.planesLibres && !state.grandfathered ? state.planLocal : null
  const hasta = local ? HASTA_DEL_LOCAL[local.tipo] : undefined
  // Ola r3 #8: un cobro de su plan que no se hizo se dice como «Tu plan» (sus mismas fechas y su misma frase), antes que sus fechas de fin.
  const fallo = state.planesLibres && !state.grandfathered ? state.cobroFallido : null
  const noSeHizo = (f: { el: string; hasta: string }) =>
    `${fraseDelCobroSinHacer(state.obligacion?.estado === 'REVISAR' ? 'REVISAR' : 'FALLO', t.date(f.el), t.date(ultimoDia(f.hasta)))}.`
  // Ola r5 (D): lo que ella paga y cuándo (sin precio: el bot no los dice), aparte de lo que usa hoy (una cortesía o una prueba).
  // Ola r6 (E): cada frase anota sus huecos cuando se escribe, en el orden del texto (checkRendered los coteja en ese orden).
  const ob = state.planesLibres && !state.grandfathered && !fallo ? state.obligacion : null
  const paga = () => {
    if (ob?.estado === 'COBRANDO') return `Estamos cobrando tu plan ${t.text(ob.planName)} con tu tarjeta.`
    return ob?.estado === 'AL_DIA' && ob.seCobraEl && new Date(ob.seCobraEl) > scope.now
      ? `Tu tarjeta paga tu plan ${t.text(ob.planName)} el ${t.date(ob.seCobraEl)}.`
      : null
  }
  const listo = (...frases: Array<string | null>) => t.done(frases.filter(Boolean).join(' '))
  if (local && hasta) {
    const plan = () => t.text(local.planName)
    const line = `Plan de ${t.text(scope.venueName)} (corte ${t.time(scope.now)}): ${plan()}.`
    const cuando = fallo ? noSeHizo(fallo) : hasta(plan, () => t.date(ultimoDia(local.hasta)))
    return listo(line, cuando, paga())
  }
  // Un plan v2 pagado con tarjeta (CONTRACT con su `planId`, sólo con el interruptor prendido): su nombre, aunque no tenga tier clásico.
  const v2 = origin?.kind === 'CONTRACT' && origin.planId ? origin.planId : null
  // Fundador y Gratis empiezan con la sucursal. Sin nivel no hay plan que nombrar: el panel marca «Gratis» como el actual.
  if (state.grandfathered || !origin || origin.kind === 'NONE' || (!origin.tier && !v2)) {
    // T-F16: con un contrato del Básico, la píldora de «Tu plan actual» es el Básico (el fundador va antes). T-F19: con la etiqueta
    // fija, nunca `basic.name`, que puede traer el precio
    const basic = state.grandfathered ? null : state.basicPlan
    if (basic) {
      const line = `Plan de ${t.text(scope.venueName)} (corte ${t.time(scope.now)}): Básico.`
      // «más abajo» del panel es su lista de contrataciones; por aquí, el panel
      return t.done(basic.active ? line : `${line} Tu Básico no da acceso hoy: revisa tus contrataciones en el panel.`)
    }
    const where = `${t.text(scope.venueName)} (corte ${t.time(scope.now)}):`
    if (state.grandfathered) return listo(where, 'Tu negocio es fundador: tienes todas las funciones sin costo.')
    // B4 P6: en Gratis, si su suscripción sigue viva (se le devolvió el último cobro), también lo que ella paga.
    return listo(where, `Tu negocio está en el plan ${t.text(nombres.FREE)}.`, fallo ? noSeHizo(fallo) : paga())
  }
  const tier: Nombre = () => t.text(v2 ? (state.planName ?? v2) : nombres[origin.tier as 'PRO' | 'PREMIUM'])
  const free: Nombre = () => t.text(nombres.FREE)
  const line = `Plan de ${t.text(scope.venueName)} (corte ${t.time(scope.now)}): ${tier()}.`
  // Ola r5 (A): su plan con tarjeta ya no se renueva (lo canceló en sus 3 días) pero sigue con acceso: hasta cuándo, como «Tu plan».
  // Ola r6 (M): un reembolso o una disputa de esa compra se dice antes (la frase de `planSentence`).
  const sinRenovar = () =>
    v2 &&
    state.planesLibres &&
    !state.grandfathered &&
    !origin.paymentIssue &&
    state.obligacion === null &&
    !origin.cancelAt &&
    state.finDeGracia
      ? `Tu plan ${tier()} sigue hasta el ${t.date(ultimoDia(state.finDeGracia))}.`
      : null
  return listo(line, fallo ? noSeHizo(fallo) : (sinRenovar() ?? planSentence(t, state, origin, tier, free, scope.now) ?? paga()))
}

/**
 * ¿El asistente de WhatsApp podría decir un plan con este nombre? Por el MISMO camino que el bot: arma el texto de «Tu plan» con ese
 * nombre en cada frase donde sale (la línea del plan, el plan Gratis, la cortesía, el plan que deja de renovarse) y exige que pase
 * `withoutPrice` y `checkRendered`, y que el nombre salga tal cual (si el filtro de texto lo cambia o lo omite, el bot no lo diría).
 * Nunca lanza.
 */
export function nombreQueElBotPuedeDecir(nombre: string): boolean {
  try {
    const scope = { venueName: 'Negocio', timezone: 'America/Mexico_City', now: new Date('2026-11-12T20:32:00Z') } as DataScope
    const dia = new Date('2026-12-03T18:00:00Z')
    const origin = (kind: PlanOrigin['kind'], cancelAt: Date | null) =>
      ({
        kind,
        tier: 'PRO',
        price: null,
        interval: null,
        currentPeriodEnd: null,
        cancelAt,
        contractId: null,
        paymentIssue: null,
      }) as unknown as PlanOrigin
    const estado = (o: PlanOrigin | null, extra: Partial<PlanState> = {}): PlanData =>
      ({
        state: 'active',
        grandfathered: false,
        origin: o,
        nombres: { FREE: nombre, PRO: nombre, PREMIUM: nombre },
        ...extra,
      }) as unknown as PlanData
    const casos = [
      estado(origin('CLASSIC', null)),
      estado(origin('COMP', dia)),
      estado(origin('CLASSIC', dia)),
      estado(origin('NONE', null), { state: 'none' } as Partial<PlanState>),
    ]
    return casos.every(caso => {
      const rendered = renderPlan(scope, caso)
      return rendered.text.includes(nombre) && checkRendered(rendered, scope.timezone)
    })
  } catch {
    return false
  }
}
