// Corazón de la cuenta por versión de la oferta de planes: funciones puras
// (sin Prisma y sin leer el reloj; el "ahora" entra por parámetro).

const TREINTA_DIAS_MS = 30 * 24 * 60 * 60 * 1000

export interface VersionParaVentana {
  number: number
  publishedAt: Date
}
export interface Ventana {
  number: number
  desde: Date
  hasta: Date | null
  recortada: boolean
}

/**
 * Ventana de cada versión: desde su publicación hasta la publicación de la siguiente
 * (de `versiones` o de `siguiente`, la de la página que sigue). La v1 es la semilla y no
 * tiene historia propia: cuenta los 30 días anteriores a su fin (o a `now` si sigue vigente).
 */
export function ventanasDeVersiones(versiones: VersionParaVentana[], siguiente: VersionParaVentana | null, now: Date): Ventana[] {
  return versiones.map((v, i) => {
    const sig = versiones[i + 1] ?? siguiente
    const hasta = sig ? sig.publishedAt : null
    if (v.number === 1) {
      const fin = hasta ?? now
      return { number: 1, desde: new Date(fin.getTime() - TREINTA_DIAS_MS), hasta, recortada: true }
    }
    return { number: v.number, desde: v.publishedAt, hasta, recortada: false }
  })
}

/** La versión cuya ventana contiene la fecha (desde ≤ fecha < hasta; hasta null = sin fin). */
export function versionDeLaFecha(ventanas: Ventana[], fecha: Date): number | null {
  const t = fecha.getTime()
  const v = ventanas.find(w => w.desde.getTime() <= t && (w.hasta === null || t < w.hasta.getTime()))
  return v ? v.number : null
}

export interface DatosDelRegistro {
  plan: { nivel: 'FREE' | 'PRO' | 'PREMIUM'; condicion: string | null; pagoVencido: boolean }
  contratoVivo: boolean
  eligioAlgunaVez: boolean
  ultimaIntencion: 'CANCELAR' | 'REACTIVAR' | null
}
export type Resultado = 'PAGANDO' | 'COBRO_RECHAZADO' | 'EN_PRUEBA' | 'CORTESIA' | 'DEJO_EL_PLAN' | 'NUNCA_ELIGIO'
export interface ResultadoDelRegistro {
  resultado: Resultado
  nivel: 'PRO' | 'PREMIUM' | null
  pidioCancelar: boolean
}

/** Dónde está hoy un registro (spec §12). */
export function resultadoDelRegistro(d: DatosDelRegistro): ResultadoDelRegistro {
  const pidioCancelar = d.ultimaIntencion === 'CANCELAR'
  const { nivel, condicion, pagoVencido } = d.plan
  if (nivel === 'PRO' || nivel === 'PREMIUM') {
    if (pagoVencido) return { resultado: 'COBRO_RECHAZADO', nivel, pidioCancelar }
    if (condicion === 'PRUEBA_CON_TARJETA' || condicion === 'PRUEBA_SIN_TARJETA') return { resultado: 'EN_PRUEBA', nivel, pidioCancelar }
    if (condicion === 'CORTESIA') return { resultado: 'CORTESIA', nivel, pidioCancelar }
    return { resultado: 'PAGANDO', nivel, pidioCancelar }
  }
  if (d.contratoVivo) return { resultado: 'PAGANDO', nivel: null, pidioCancelar }
  if (d.eligioAlgunaVez) return { resultado: 'DEJO_EL_PLAN', nivel: null, pidioCancelar }
  return { resultado: 'NUNCA_ELIGIO', nivel: null, pidioCancelar }
}

export interface Conteo {
  registros: number
  eligieron: number
  enPrueba: { total: number; pidieronCancelar: number }
  pagando: { total: number; pro: number; premium: number; cobroRechazado: number }
  dejaron: { total: number; loCancelaron: number; seLesAcaboLaPrueba: number }
  cortesia: number
  pagaDeCada100: number | null
}

export function contarGrupo(resultados: ResultadoDelRegistro[]): Conteo {
  const de = (r: Resultado) => resultados.filter(x => x.resultado === r)
  const enPrueba = de('EN_PRUEBA')
  const pagando = de('PAGANDO')
  const rechazados = de('COBRO_RECHAZADO')
  const dejaron = de('DEJO_EL_PLAN')
  const loCancelaron = dejaron.filter(x => x.pidioCancelar).length
  // El cobro rechazado se cuenta aparte: no suma al total que paga.
  const pagandoTotal = pagando.length
  const registros = resultados.length
  return {
    registros,
    eligieron: registros - de('NUNCA_ELIGIO').length,
    enPrueba: { total: enPrueba.length, pidieronCancelar: enPrueba.filter(x => x.pidioCancelar).length },
    pagando: {
      total: pagandoTotal,
      pro: pagando.filter(x => x.nivel === 'PRO').length,
      premium: pagando.filter(x => x.nivel === 'PREMIUM').length,
      cobroRechazado: rechazados.length,
    },
    dejaron: { total: dejaron.length, loCancelaron, seLesAcaboLaPrueba: dejaron.length - loCancelaron },
    cortesia: de('CORTESIA').length,
    pagaDeCada100: registros === 0 ? null : Math.round((100 * pagandoTotal) / registros),
  }
}
