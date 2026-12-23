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
 * y la sucursal conserva el acceso con la gracia puesta: es un registro, pero no paga (r3 #3).
 */
export type ResultadoDeHoy =
  | 'PAUSA'
  | 'PAGA_PREMIUM'
  | 'PAGA_PRO'
  /** P4 (planes libres): paga un plan v2 (`PAGA_PLAN:<id>`, con su id: el Pro v2 es `PAGA_PLAN:PRO`). */
  | `PAGA_PLAN:${string}`
  | 'PRUEBA'
  | 'COBRO_RECHAZADO'
  | 'ALTA'
  | 'RESTO'
  /** B4: alguna de sus sucursales no se pudo leer con certeza y ninguna otra paga; cuenta como registro, no como «resto». */
  | 'INDETERMINADA'
/** Una fila por (versión, resultado) que devuelve el SQL. */
export interface FilaDeConteo {
  number: number
  resultado: ResultadoDeHoy
  n: number
}
export interface Conteo {
  registros: number
  enPrueba: number
  /** `pro` y `premium` suman el clásico y el v2 del mismo id; `porPlan`, cada plan por su id (P4). */
  pagan: { total: number; pro: number; premium: number; porPlan: Record<string, number> }
  enPausa: number
  cobroRechazado: number
  /** B4: organizaciones cuyo resultado de hoy no se pudo decidir (una sucursal ilegible); suman en `registros`. */
  indeterminadas: number
  seQuedaronEnElAlta: number
  pagaDeCada100: number | null
}

/** Una entrada por cada número pedido (en ceros si no trae filas); las filas de números ajenos se ignoran. */
export function armarConteos(numeros: number[], filas: FilaDeConteo[]): Map<number, Conteo> {
  const out = new Map<number, Conteo>()
  for (const number of numeros) {
    const de = (r: ResultadoDeHoy) => filas.filter(f => f.number === number && f.resultado === r).reduce((a, f) => a + f.n, 0)
    const porPlan: Record<string, number> = {}
    for (const f of filas) {
      if (f.number !== number) continue
      const id =
        f.resultado === 'PAGA_PRO'
          ? 'PRO'
          : f.resultado === 'PAGA_PREMIUM'
            ? 'PREMIUM'
            : f.resultado.startsWith('PAGA_PLAN:')
              ? f.resultado.slice(10)
              : null
      if (id) porPlan[id] = (porPlan[id] ?? 0) + f.n
    }
    const pro = porPlan.PRO ?? 0
    const premium = porPlan.PREMIUM ?? 0
    const total = Object.values(porPlan).reduce((a, n) => a + n, 0)
    const registros = de('PAUSA') + total + de('PRUEBA') + de('COBRO_RECHAZADO') + de('ALTA') + de('RESTO') + de('INDETERMINADA')
    out.set(number, {
      registros,
      enPrueba: de('PRUEBA'),
      pagan: { total, pro, premium, porPlan },
      enPausa: de('PAUSA'),
      cobroRechazado: de('COBRO_RECHAZADO'),
      indeterminadas: de('INDETERMINADA'),
      seQuedaronEnElAlta: de('ALTA'),
      pagaDeCada100: registros === 0 ? null : Math.round((100 * total) / registros),
    })
  }
  return out
}
