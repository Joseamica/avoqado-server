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

/**
 * Dónde está hoy un registro; lo decide el SQL (dirección C) y aquí sólo se cuenta. `COBRO_RECHAZADO` = un cobro de su plan falló
 * y no se ha pagado (en la gracia o con ella ya vencida): es un registro, pero no paga (r3 #3).
 */
export type ResultadoDeHoy = 'PAUSA' | 'PAGA_PREMIUM' | 'PAGA_PRO' | 'PRUEBA' | 'COBRO_RECHAZADO' | 'ALTA' | 'RESTO'
/** Una fila por (versión, resultado) que devuelve el SQL. */
export interface FilaDeConteo {
  number: number
  resultado: ResultadoDeHoy
  n: number
}
export interface Conteo {
  registros: number
  enPrueba: number
  pagan: { total: number; pro: number; premium: number }
  enPausa: number
  cobroRechazado: number
  seQuedaronEnElAlta: number
  pagaDeCada100: number | null
}

/** Una entrada por cada número pedido (en ceros si no trae filas); las filas de números ajenos se ignoran. */
export function armarConteos(numeros: number[], filas: FilaDeConteo[]): Map<number, Conteo> {
  const out = new Map<number, Conteo>()
  for (const number of numeros) {
    const de = (r: ResultadoDeHoy) => filas.filter(f => f.number === number && f.resultado === r).reduce((a, f) => a + f.n, 0)
    const pro = de('PAGA_PRO')
    const premium = de('PAGA_PREMIUM')
    const total = pro + premium
    const registros = de('PAUSA') + total + de('PRUEBA') + de('COBRO_RECHAZADO') + de('ALTA') + de('RESTO')
    out.set(number, {
      registros,
      enPrueba: de('PRUEBA'),
      pagan: { total, pro, premium },
      enPausa: de('PAUSA'),
      cobroRechazado: de('COBRO_RECHAZADO'),
      seQuedaronEnElAlta: de('ALTA'),
      pagaDeCada100: registros === 0 ? null : Math.round((100 * total) / registros),
    })
  }
  return out
}
