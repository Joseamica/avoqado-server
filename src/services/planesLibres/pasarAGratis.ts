/**
 * hz:e5b93316:D6 · «Pasar a Gratis y conservar funciones»: qué puede hacer hoy la dueña y hasta cuándo. Sólo decide lo que se MUESTRA (el
 * panel y el MCP); si la compra procede lo decide su cotización, con las mismas reglas (`hybridSources.ts`, `lasQueDaLaGracia`). Pura: lee
 * lo que «Tu plan» ya leyó.
 *
 * Dos familias. Los planes nuevos (con tarjeta, prueba, cortesía o prepago) conservan todo 3 días después de terminar: en esos días se
 * eligen funciones sin que nada se apague. Los de antes (Pro o Premium clásico, contrato de campaña, cortesía clásica) se apagan en el
 * minuto en que terminan. El Básico de antes no lo ofrece: sus funciones se compraron aparte y no habría qué marcar.
 */
import type { PlanOrigin } from '@/services/dashboard/planState.service'
import type { EstadoDelPlan, PlanQueManda } from './planQueManda'

const DIA_MS = 86_400_000

export interface PasarAGratis {
  /** CAMBIAR: la compra reemplaza hoy su plan. ELEGIR: su plan ya terminó y corren sus 3 días. ESPERAR: hoy no se puede (`motivo`). */
  como: 'CAMBIAR' | 'ELEGIR' | 'ESPERAR'
  /**
   * Por qué se espera. PAGA_PRIMERO: su plan de antes debe un cobro. SE_VA_A_COBRAR: faltan menos de 24 h para el siguiente.
   * SE_ESTA_COBRANDO. QUITA_TU_TARJETA: con ella puesta, su plan se cobraría otra vez. CUANDO_TERMINE: lo que tiene hoy no se reemplaza.
   */
  motivo: 'PAGA_PRIMERO' | 'SE_VA_A_COBRAR' | 'SE_ESTA_COBRANDO' | 'QUITA_TU_TARJETA' | 'CUANDO_TERMINE' | null
  /** El plan del que se habla; null = el de `origin` (Pro o Premium de antes). */
  planName: string | null
  /** Sólo CAMBIAR: la suscripción que la compra reemplaza (`replaceSubscriptionIds`). */
  subscriptionId: string | null
  /** Se va a cobrar otra vez si no hace nada. */
  seRenueva: boolean
  /** Cuándo termina lo que tiene hoy (o cuándo terminó), ISO. */
  termina: string | null
  /** Sólo un plan que conserva 3 días: hasta cuándo elige sin que nada se apague, ISO. Null = a la hora de `termina` se apaga. */
  eligeHasta: string | null
  /** Sólo CAMBIAR un plan de antes con fecha: hasta cuándo puede hacer el cambio (el último día ya no), ISO. */
  cambiaHasta: string | null
}

export interface ParaPasarAGratis {
  ahora: Date
  /** El origen clásico de «Tu plan» (sin contar un plan nuevo). */
  origin: PlanOrigin | null
  /** El plan clásico debe un cobro (`past_due`, o suspendido por no pagar). */
  debe: boolean
  /** El plan clásico se está cobrando ahora (la factura de su renovación sigue en borrador). */
  cobrando?: boolean
  /** El plan nuevo que manda hoy y su estado; sin ninguno, undefined y null. */
  manda?: PlanQueManda
  estado: Pick<EstadoDelPlan, 'alFin' | 'fin' | 'accesoHasta' | 'obligacion'> | null
  /** `suscripcionQueReemplaza`. */
  reemplaza: string | null
  /** ¿La renovación rechazada sigue viva en Stripe? null = no se sabe. */
  renovacionViva: boolean | null
}

const iso = (d: Date | null | undefined) => d?.toISOString() ?? null

export function pasarAGratis(p: ParaPasarAGratis): PasarAGratis | null {
  const { ahora, origin, debe, manda, estado, reemplaza, renovacionViva } = p
  const caso = (como: PasarAGratis['como'], motivo: PasarAGratis['motivo'], mas: Partial<PasarAGratis>): PasarAGratis => ({
    como,
    motivo,
    planName: null,
    subscriptionId: null,
    seRenueva: false,
    termina: null,
    eligeHasta: null,
    cambiaHasta: null,
    ...mas,
  })

  // Una cortesía clásica: sus funciones no se compran mientras la tenga, y no hay suscripción que reemplazar. Sin fecha, nada que ofrecer.
  if (origin?.kind === 'COMP')
    return origin.currentPeriodEnd ? caso('ESPERAR', 'CUANDO_TERMINE', { termina: origin.currentPeriodEnd }) : null

  const deAntes = origin?.kind === 'CLASSIC' || origin?.kind === 'CONTRACT' ? origin : null
  // La prórroga da sus funciones hasta su último minuto, sin 3 días después.
  if (manda?.tipo === 'PRORROGA') return caso('ESPERAR', 'CUANDO_TERMINE', { planName: manda.planName, termina: iso(manda.finDelContrato) })
  // Un plan nuevo encima (cortesía, prueba o prepago) de otro que ella ya paga: las funciones son suyas hasta que ése termine.
  const encima = manda?.fuente === 'LOCAL' && manda.finDeCobertura && manda.finDeCobertura > ahora ? manda : null
  if (encima && (deAntes || reemplaza))
    return caso('ESPERAR', 'CUANDO_TERMINE', { planName: encima.planName, termina: iso(encima.finDelContrato) })

  if (deAntes && manda?.fuente !== 'HIBRIDO') {
    const { currentPeriodEnd: termina, subscriptionId } = deAntes
    const seRenueva = !deAntes.cancelAt
    const suyo = { termina, seRenueva }
    const fin = termina ? new Date(termina) : null
    if (debe || deAntes.unpaidRenewal || (fin && fin <= ahora)) return caso('ESPERAR', 'PAGA_PRIMERO', suyo)
    if (p.cobrando) return caso('ESPERAR', 'SE_ESTA_COBRANDO', suyo)
    const limite = fin && new Date(fin.getTime() - DIA_MS)
    if (limite && limite <= ahora) return caso('ESPERAR', seRenueva ? 'SE_VA_A_COBRAR' : 'CUANDO_TERMINE', suyo)
    return caso('CAMBIAR', null, { ...suyo, subscriptionId, cambiaHasta: iso(limite) })
  }

  const suscripcion = estado?.obligacion?.tipo === 'SUSCRIPCION' ? estado.obligacion : null
  const nuevo = manda ?? (suscripcion && estado ? estado.alFin : null)
  if (!estado || !nuevo) return null
  const planName = nuevo.planName

  if (suscripcion) {
    const suyo = { planName, seRenueva: true, termina: iso(suscripcion.seCobraEl), eligeHasta: iso(suscripcion.hasta) }
    if (suscripcion.estado === 'COBRANDO') return caso('ESPERAR', 'SE_ESTA_COBRANDO', suyo)
    if (suscripcion.estado !== 'AL_DIA')
      return renovacionViva === false ? caso('ELEGIR', null, { ...suyo, seRenueva: false }) : caso('ESPERAR', 'QUITA_TU_TARJETA', suyo)
    // El último día la compra podría quedar por pagar mientras su plan se cobra otra vez: con la tarjeta quitada ya no se cobra.
    if (suscripcion.seCobraEl && suscripcion.seCobraEl.getTime() - ahora.getTime() <= DIA_MS)
      return caso('ESPERAR', 'QUITA_TU_TARJETA', suyo)
    return caso('CAMBIAR', null, { ...suyo, subscriptionId: suscripcion.stripeSubscriptionId ?? null })
  }

  const { fin, accesoHasta, obligacion } = estado
  // La tarjeta guardada que falló no se cobra sola: no estorba para elegir.
  const porCobrarse = obligacion?.estado === 'AL_DIA' || obligacion?.estado === 'COBRANDO'
  const suyo = { planName, seRenueva: porCobrarse, termina: iso(fin), eligeHasta: iso(accesoHasta) }
  // Pagado con tarjeta y con la baja ya puesta: se reemplaza hasta el último minuto. La que Stripe ya canceló no, y se espera a que termine.
  if (fin && fin > ahora && manda?.fuente === 'HIBRIDO' && reemplaza) return caso('CAMBIAR', null, { ...suyo, subscriptionId: reemplaza })
  if (porCobrarse) return caso('ESPERAR', 'QUITA_TU_TARJETA', suyo)
  return fin && fin > ahora ? caso('ESPERAR', 'CUANDO_TERMINE', suyo) : caso('ELEGIR', null, suyo)
}
