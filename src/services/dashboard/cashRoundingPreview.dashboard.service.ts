// src/services/dashboard/cashRoundingPreview.dashboard.service.ts

/**
 * Vista previa del «Redondeo de efectivo» (Configuración del negocio › Pagos): qué habría pasado con los cobros en efectivo de los
 * últimos 30 días en cada modo. Aproximada a propósito (y la pantalla lo dice): cuenta TODOS los cobros en efectivo, también los de la
 * terminal (que no redondea) y los abonos (que no se redondean), porque el historial no puede probar su procedencia.
 *
 * Sólo lectura y acotada: UNA consulta en Postgres sobre 30 días que devuelve un renglón por resto de 50¢ (a lo más 100), nunca los
 * cobros; los ejemplos, a lo más 3 importes de 3 grupos. La regla la aplica `redondearEfectivo`, la MISMA función que valida el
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
  /** Lo que habría entrado de más (+) o de menos (−) al cajón en cada modo, en PESOS con signo. */
  byMode: Record<Modo, { sum: number }>
  /** Hasta 3 cobros reales: lo debido (centavos) y el AJUSTE de cada modo en centavos con signo (como `redondearEfectivo`). */
  examples: Array<{ dueCents: number } & Record<Modo, number>>
}

interface Grupo {
  /** Lo debido (venta + propina, centavos) módulo 50. */
  resto: number
  /** ¿Lo debido es menor que 50¢? Con eso basta para la regla «nunca a $0». */
  chico: boolean
  cobros: number
  /**
   * Hasta 3 importes reales del grupo, los más nuevos; sólo en los 3 grupos con más cobros y resto ≠ 0 (los demás, null). En centavos
   * `bigint` (Postgres los devuelve como BigInt): se pasan a número al enseñarlos.
   */
  ejemplos: Array<number | bigint> | null
}

export async function getCashRoundingPreview(venueId: string, ahora: Date = new Date()): Promise<CashRoundingPreview> {
  const desde = new Date(ahora.getTime() - DIAS_DE_LA_VISTA_PREVIA * 24 * 60 * 60 * 1000)
  // Venta + propina en centavos, como lo calcula el POS. Sólo cobros con importe (un reembolso es negativo y no se cobra).
  // En bigint (Codex código r3 #4): $21,474,836.48 ya no cabe en int4 y un solo cobro así tumbaba la vista previa entera.
  // Los conteos con agregados (sin juntar importes); los ejemplos, sólo de los 3 grupos con más cobros y resto ≠ 0, cada uno con
  // `LIMIT 3` (Codex código r1 #8: antes `array_agg` ordenaba y juntaba TODOS los importes de cada grupo, también los exactos).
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
    g AS (
      SELECT (x.due % 50)::int AS resto, (x.due < 50) AS chico, COUNT(*)::int AS cobros
      FROM x
      WHERE x.due > 0
      GROUP BY 1, 2
    ),
    top AS (
      SELECT g.resto, g.chico FROM g WHERE g.resto <> 0 ORDER BY g.cobros DESC, g.resto, g.chico LIMIT ${MAX_EJEMPLOS}
    )
    SELECT g.resto, g.chico, g.cobros, e.ejemplos
    FROM g
    LEFT JOIN LATERAL (
      SELECT array_agg(y.due ORDER BY y."createdAt" DESC, y.id DESC) AS ejemplos
      FROM (
        SELECT x.due, x."createdAt", x.id
        FROM x
        WHERE x.due > 0 AND (x.due % 50) = g.resto AND (x.due < 50) = g.chico
        ORDER BY x."createdAt" DESC, x.id DESC
        LIMIT ${MAX_EJEMPLOS}
      ) y
    ) e ON EXISTS (SELECT 1 FROM top WHERE top.resto = g.resto AND top.chico = g.chico)
    ORDER BY 3 DESC, 1, 2
  `)

  // Un importe que representa al grupo: mismo resto y mismo lado de los 50¢ dan el mismo ajuste en todos los modos.
  const ajuste = (g: Grupo, modo: Modo) => redondearEfectivo(g.chico ? g.resto : 50 + g.resto, modo)
  const sumaCents: Record<Modo, number> = { DOWN: 0, NEAREST: 0, UP: 0 }
  let cashPayments = 0
  let withOddCents = 0
  for (const g of grupos) {
    cashPayments += g.cobros
    if (g.resto === 0) continue
    withOddCents += g.cobros
    for (const modo of MODOS) sumaCents[modo] += ajuste(g, modo) * g.cobros
  }

  // Los ejemplos salen de los grupos con más cobros (lo más común en ese negocio), sin repetir importe.
  const examples: CashRoundingPreview['examples'] = []
  // (La consulta ya los ordena por cobros; el `sort` estable lo garantiza también si cambia el orden de la consulta.)
  for (const g of [...grupos].filter(x => x.resto !== 0).sort((a, b) => b.cobros - a.cobros)) {
    for (const dueCents of (g.ejemplos ?? []).map(Number)) {
      if (examples.length >= MAX_EJEMPLOS) break
      if (examples.some(e => e.dueCents === dueCents)) continue
      examples.push({
        dueCents,
        DOWN: redondearEfectivo(dueCents, 'DOWN'),
        NEAREST: redondearEfectivo(dueCents, 'NEAREST'),
        UP: redondearEfectivo(dueCents, 'UP'),
      })
    }
  }

  return {
    days: DIAS_DE_LA_VISTA_PREVIA,
    cashPayments,
    withOddCents,
    byMode: { DOWN: { sum: sumaCents.DOWN / 100 }, NEAREST: { sum: sumaCents.NEAREST / 100 }, UP: { sum: sumaCents.UP / 100 } },
    examples,
  }
}
