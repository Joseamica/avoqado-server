// src/services/dashboard/cashRoundingPreview.dashboard.service.ts

/**
 * Vista previa del «Redondeo de efectivo» (Configuración del negocio › Pagos): qué habría pasado con los cobros en efectivo de los
 * últimos 30 días en cada modo. Aproximada a propósito (y la pantalla lo dice): cuenta TODOS los cobros en efectivo, también los de la
 * terminal (que no redondea) y los abonos (que no se redondean), porque el historial no puede probar su procedencia.
 *
 * Sólo lectura y acotada: UNA consulta en Postgres sobre 30 días que devuelve un renglón por resto de 50¢ (a lo más 100), nunca los
 * cobros; con a lo más 3 importes de cada grupo con centavos, para los ejemplos de cada modo. La regla la aplica `redondearEfectivo`, la MISMA función que valida el
 * cobro: la vista previa no puede contradecirlo.
 */

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'
import { redondearEfectivo, type CashRoundingModeTS } from '@/services/shared/redondeoDeEfectivo'

export const DIAS_DE_LA_VISTA_PREVIA = 30
/** Ejemplos que se enseñan: también el tope de grupos y de importes que la consulta junta. */
const MAX_EJEMPLOS = 3
const MODOS = ['DOWN', 'NEAREST', 'UP'] as const satisfies readonly CashRoundingModeTS[]
type Modo = (typeof MODOS)[number]

export interface CashRoundingPreview {
  days: number
  /** Cobros en efectivo (con importe) de los últimos 30 días. */
  cashPayments: number
  /** De ellos, los que traen centavos que no son .00 ni .50. */
  withOddCents: number
  /**
   * Por modo: `sum`, lo que habría entrado de más (+) o de menos (−) al cajón, en PESOS con signo. Codex final #3 (aditivos):
   * `changed`, cuántos cobros cambiarían con ESE modo (ajuste ≠ 0), y `examples`, hasta 3 importes reales de los grupos más comunes
   * que ESE modo sí cambia, con su ajuste `r` en centavos con signo (como `redondearEfectivo`).
   */
  byMode: Record<Modo, { sum: number; changed: number; examples: Array<{ dueCents: number; r: number }> }>
  /**
   * Hasta 3 cobros reales de los 3 grupos con centavos más comunes, con el AJUSTE de cada modo. Se queda para los DASHBOARD que no leen
   * `byMode[x].examples`: puede traer ejemplos que un modo no cambia («nunca a $0»).
   */
  examples: Array<{ dueCents: number } & Record<Modo, number>>
}

interface Grupo {
  /** Lo debido (venta + propina, centavos) módulo 50. */
  resto: number
  /** ¿Lo debido es menor que 50¢? Con eso basta para la regla «nunca a $0». */
  chico: boolean
  cobros: number
  /**
   * Hasta 3 importes reales del grupo, los más nuevos; null en el grupo sin centavos (resto 0). En centavos `bigint` (Postgres los
   * devuelve como BigInt): se pasan a número al enseñarlos.
   */
  ejemplos: Array<number | bigint> | null
}

export async function getCashRoundingPreview(venueId: string, ahora: Date = new Date()): Promise<CashRoundingPreview> {
  const desde = new Date(ahora.getTime() - DIAS_DE_LA_VISTA_PREVIA * 24 * 60 * 60 * 1000)
  // Venta + propina en centavos, como lo calcula el POS. Sólo cobros con importe (un reembolso es negativo y no se cobra).
  // En bigint (Codex código r3 #4): $21,474,836.48 ya no cabe en int4 y un solo cobro así tumbaba la vista previa entera.
  // Codex código r1 #8: nunca se juntan TODOS los importes de un grupo; cada grupo con centavos trae a lo más 3 (los más nuevos, por
  // `ROW_NUMBER`). Codex final #3: de todos los grupos con centavos (a lo más 98 × 3 importes), no sólo de los 3 más comunes: el más
  // común puede ser uno que un modo no cambia ($0.10 «Hacia abajo» se queda en $0.10) y cada modo elige los suyos.
  const grupos = await prisma.$queryRaw<Grupo[]>(Prisma.sql`
    WITH x AS (
      SELECT p.id, p."createdAt", ROUND((p.amount + p."tipAmount") * 100)::bigint AS due
      FROM "Payment" p
      WHERE p."venueId" = ${venueId}
        AND p.method = 'CASH'
        AND p.status = 'COMPLETED'
        AND p.type IS DISTINCT FROM 'REFUND'
        AND p."createdAt" >= ${utcTs(desde)}
        AND p."createdAt" <= ${utcTs(ahora)}
    ),
    r AS (
      SELECT (x.due % 50)::int AS resto, (x.due < 50) AS chico, x.due,
        ROW_NUMBER() OVER (PARTITION BY (x.due % 50), (x.due < 50) ORDER BY x."createdAt" DESC, x.id DESC) AS n
      FROM x
      WHERE x.due > 0
    )
    SELECT r.resto, r.chico, COUNT(*)::int AS cobros,
      array_agg(r.due ORDER BY r.n) FILTER (WHERE r.resto <> 0 AND r.n <= ${MAX_EJEMPLOS}) AS ejemplos
    FROM r
    GROUP BY 1, 2
    ORDER BY 3 DESC, 1, 2
  `)

  // Un importe que representa al grupo: mismo resto y mismo lado de los 50¢ dan el mismo ajuste en todos los modos.
  const ajuste = (g: Grupo, modo: Modo) => redondearEfectivo(g.chico ? g.resto : 50 + g.resto, modo)
  // Los grupos con centavos, de los más comunes a los menos (la consulta ya los ordena; el `sort` estable lo garantiza igual).
  const conCentavos = grupos.filter(g => g.resto !== 0).sort((a, b) => b.cobros - a.cobros)
  const cashPayments = grupos.reduce((acc, g) => acc + g.cobros, 0)
  const withOddCents = conCentavos.reduce((acc, g) => acc + g.cobros, 0)

  /** Hasta 3 importes, sin repetir, de los grupos en orden. */
  const importes = (gs: Grupo[]) => {
    const fuera: number[] = []
    for (const dueCents of gs.flatMap(g => (g.ejemplos ?? []).map(Number))) {
      if (fuera.length >= MAX_EJEMPLOS) break
      if (!fuera.includes(dueCents)) fuera.push(dueCents)
    }
    return fuera
  }

  const byMode = {} as CashRoundingPreview['byMode']
  for (const modo of MODOS) {
    const cambian = conCentavos.filter(g => ajuste(g, modo) !== 0)
    byMode[modo] = {
      sum: cambian.reduce((acc, g) => acc + ajuste(g, modo) * g.cobros, 0) / 100,
      changed: cambian.reduce((acc, g) => acc + g.cobros, 0),
      examples: importes(cambian).map(dueCents => ({ dueCents, r: redondearEfectivo(dueCents, modo) })),
    }
  }

  // Los de siempre: de los 3 grupos con centavos más comunes, con el ajuste de cada modo.
  const examples = importes(conCentavos.slice(0, MAX_EJEMPLOS)).map(dueCents => ({
    dueCents,
    DOWN: redondearEfectivo(dueCents, 'DOWN'),
    NEAREST: redondearEfectivo(dueCents, 'NEAREST'),
    UP: redondearEfectivo(dueCents, 'UP'),
  }))

  return { days: DIAS_DE_LA_VISTA_PREVIA, cashPayments, withOddCents, byMode, examples }
}
