/**
 * Planes libres B4 (P5 T1): `FotoDelPlan`, el plan de cada negocio con la marca `conContratosNuevos` como lo leyó la última pasada del
 * conciliador. Existe para lo que no puede preguntarle al lector negocio por negocio: listas, filtros, totales y envíos en SQL. Aquí
 * vive lo que dice cada columna, sin leer ni escribir nada; la escribe SÓLO `conciliarTiers`. Una operación de dinero nunca la lee.
 *
 * Una HOJA: sólo importa tipos, porque la cargan los SQL de «Clientes», que se imprimen sin `.env` ni base.
 */
import type { EstadoDelPlan, ObligacionDeCobro, PlanQueManda } from './planQueManda'

/** El nivel de un plan para clasificarlo: `OTRO` no llega a Pro (Gratis, Básico y los que vengan). */
export type NivelDelPlan = 'PRO' | 'PREMIUM' | 'OTRO'
export const nivelDe = (baseTier: PlanQueManda['baseTier']): NivelDelPlan => (baseTier === 'FREE' ? 'OTRO' : baseTier)

/**
 * Cuánto vale una foto desde su `leidaEn`: tres pasadas del conciliador (cada 5 min). Un negocio con la marca y sin una foto legible de
 * hace MENOS de esto está «por confirmar»: nunca Gratis ni el plan de ayer.
 */
export const VIGENCIA_DE_LA_FOTO_MS = 15 * 60_000

/** «Vigente»: legible y leída hace MENOS de {@link VIGENCIA_DE_LA_FOTO_MS}. En SQL, la misma pregunta es `fotoVigenteSql`. */
export const estaVigente = (foto: { legible: boolean; leidaEn: Date }, ahora: Date): boolean =>
  foto.legible && ahora.getTime() - foto.leidaEn.getTime() < VIGENCIA_DE_LA_FOTO_MS

export type CondicionDelPlan = 'PAGADO' | 'POR_RENOVAR' | 'PRUEBA_CON_TARJETA' | 'PRUEBA_SIN_TARJETA' | 'CORTESIA' | 'PRORROGA'

/** Las columnas de `FotoDelPlan` que decide {@link fotoDe}; las otras dos son el negocio y la hora de la lectura. */
export interface Foto {
  /** ¿Se pudo leer su plan? Si no, lo demás va vacío: el de la pasada anterior ya no se afirma. */
  legible: boolean
  /** Lo que USA hoy; `null` si hoy no manda un plan nuevo (manda su clásico, o nada). */
  nivel: NivelDelPlan | null
  planId: string | null
  /** El que ve la dueña. */
  nombre: string | null
  condicion: CondicionDelPlan | null
  /** Corre un periodo pagado, aunque otro plan mande encima, o su suscripción sigue viva: se le cobra, o está por cortarse. */
  yaPago: boolean
  /** Lo que se le COBRA, tal cual su `ObligacionDeCobro`; el nombre y el nivel, los de la versión que autorizó. */
  cobroTipo: ObligacionDeCobro['tipo'] | null
  cobroPlanId: string | null
  cobroNombre: string | null
  /** En una foto legible, `null` es sólo «no se le cobra nada»: un cobro cuyo nivel no se pudo leer la deja ilegible entera. */
  cobroNivel: NivelDelPlan | null
  cobroIntervalo: ObligacionDeCobro['intervalo']
  /** Con IVA. */
  cobroCents: number | null
  cobroEstado: ObligacionDeCobro['estado'] | null
}

export const FOTO_ILEGIBLE: Foto = {
  legible: false,
  nivel: null,
  planId: null,
  nombre: null,
  condicion: null,
  yaPago: false,
  cobroTipo: null,
  cobroPlanId: null,
  cobroNombre: null,
  cobroNivel: null,
  cobroIntervalo: null,
  cobroCents: null,
  cobroEstado: null,
}

/**
 * Lo que cuenta como mensualidad en «Suscripciones» y en «Clientes»: una suscripción al corriente, o cuya renovación Stripe todavía
 * intenta sin rechazo. La tarjeta guardada para el fin de una prueba no, aunque traiga el mismo importe y estado (Codex r4 H6).
 */
export const esMensualidad = (cobro: Pick<ObligacionDeCobro, 'tipo' | 'estado'>): boolean =>
  cobro.tipo === 'SUSCRIPCION' && (cobro.estado === 'AL_DIA' || cobro.estado === 'COBRANDO')

/**
 * La condición de lo que usa hoy. La FECHA decide antes que el tipo: pasado su fin, el acceso que queda son sus 3 días (`POR_RENOVAR`),
 * sea lo que sea; la prórroga no los tiene. Cada tipo dice la suya: uno que no esté aquí no recibe ninguna.
 */
function condicionDe(manda: PlanQueManda, cobro: ObligacionDeCobro | null, ahora: Date): CondicionDelPlan | null {
  if (manda.tipo === 'PRORROGA') return 'PRORROGA'
  if (manda.finDelContrato && manda.finDelContrato <= ahora) return 'POR_RENOVAR'
  switch (manda.tipo) {
    case 'SUSCRIPCION':
    case 'PREPAGO':
      return 'PAGADO'
    case 'CORTESIA':
      return 'CORTESIA'
    case 'PRUEBA':
      // La tarjeta de ESA prueba: la guardada para cobrar el plan que está probando, no la de otro.
      return cobro?.tipo === 'APUNTE' && cobro.planId === manda.planId ? 'PRUEBA_CON_TARJETA' : 'PRUEBA_SIN_TARJETA'
    default:
      return null
  }
}

/** Pura: del estado común en `ahora`, y del nombre y nivel de lo que se le cobra (`nombresDeLasObligaciones`), su foto. */
export function fotoDe(
  { manda, obligacion: cobro, porCortar, yaPago }: Pick<EstadoDelPlan, 'manda' | 'obligacion' | 'porCortar' | 'yaPago'>,
  delCobro: { nombre: string; nivel: NivelDelPlan | null } | undefined,
  ahora: Date,
): Foto {
  const nuevo = manda.fuente === 'LOCAL' || manda.fuente === 'HIBRIDO'
  const condicion = nuevo ? condicionDe(manda, cobro, ahora) : null
  // Ni un tipo de contrato que aquí no se conoce ni el nivel de un cobro que no se pudo leer se adivinan: por confirmar.
  if ((nuevo && !condicion) || (cobro && !delCobro?.nivel)) return FOTO_ILEGIBLE
  return {
    legible: true,
    nivel: nuevo ? nivelDe(manda.baseTier) : null,
    planId: nuevo ? manda.planId : null,
    nombre: nuevo ? manda.planName : null,
    condicion,
    // Como en lo clásico (`pagaSql`), una suscripción rechazada sigue siendo de quien paga mientras Stripe la cobre (sus 3 días),
    // y vencidos, hasta que se corta (`porCortar`): si su cobro sigue en proceso, el corte se pospone y Stripe todavía puede cobrarla.
    yaPago: yaPago || cobro?.tipo === 'SUSCRIPCION' || !!porCortar,
    cobroTipo: cobro?.tipo ?? null,
    cobroPlanId: cobro?.planId ?? null,
    cobroNombre: (cobro && delCobro?.nombre) ?? null,
    cobroNivel: (cobro && delCobro?.nivel) ?? null,
    cobroIntervalo: cobro?.intervalo ?? null,
    cobroCents: cobro?.importeCents ?? null,
    cobroEstado: cobro?.estado ?? null,
  }
}
