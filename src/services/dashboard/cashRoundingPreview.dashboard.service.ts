// src/services/dashboard/cashRoundingPreview.dashboard.service.ts

/**
 * Vista previa del «Redondeo de efectivo» (Configuración del negocio › Pagos): qué habría pasado con los cobros en efectivo de los
 * últimos 30 días en cada modo. Aproximada a propósito (y la pantalla lo dice): cuenta TODOS los cobros en efectivo, también los de la
 * terminal (que no redondea) y los abonos (que no se redondean), porque el historial no puede probar su procedencia.
 *
 * Sólo lectura y acotada: UNA agregación en Postgres sobre 30 días que devuelve un renglón por resto de 50¢ (a lo más 100), nunca los
 * cobros. La regla la aplica `redondearEfectivo`, la MISMA función que valida el cobro: la vista previa no puede contradecirlo.
 */

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'
import { redondearEfectivo, type CashRoundingModeTS } from '@/services/shared/redondeoDeEfectivo'

export const DIAS_DE_LA_VISTA_PREVIA = 30
/** Debe coincidir con el `[1:3]` de la consulta. */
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
  /** Hasta 3 importes reales del grupo, los más nuevos. */
  ejemplos: number[] | null
}

export async function getCashRoundingPreview(venueId: string, ahora: Date = new Date()): Promise<CashRoundingPreview> {
  const desde = new Date(ahora.getTime() - DIAS_DE_LA_VISTA_PREVIA * 24 * 60 * 60 * 1000)
  // Venta + propina en centavos, como lo calcula el POS. Sólo cobros con importe (un reembolso es negativo y no se cobra).
  const grupos = await prisma.$queryRaw<Grupo[]>(Prisma.sql`
    SELECT (x.due % 50)::int AS resto,
           (x.due < 50) AS chico,
           COUNT(*)::int AS cobros,
           (array_agg(x.due ORDER BY x."createdAt" DESC, x.id DESC))[1:3] AS ejemplos
    FROM (
      SELECT p.id, p."createdAt", ROUND((p.amount + p."tipAmount") * 100)::int AS due
      FROM "Payment" p
      WHERE p."venueId" = ${venueId}
        AND p.method = 'CASH'
        AND p.status = 'COMPLETED'
        AND p.type IS DISTINCT FROM 'REFUND'
        AND p."createdAt" >= ${utcTs(desde)}
        AND p."createdAt" <= ${utcTs(ahora)}
    ) x
    WHERE x.due > 0
    GROUP BY 1, 2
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
    for (const dueCents of g.ejemplos ?? []) {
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
