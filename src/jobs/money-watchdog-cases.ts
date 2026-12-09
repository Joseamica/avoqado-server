// jobs/money-watchdog-cases.ts

import { Prisma } from '@prisma/client'
import prisma from '../utils/prismaClient'
import logger from '../config/logger'
import { abrirCasos } from '../services/moneyCases/abrirCasos'

/**
 * Bandeja de casos de dinero (hz:38974bf4:D2): lo que el vigilante de dinero encuentra, además de gritar, queda como UN caso por
 * orden y regla, con negocio, monto, responsable y plazo, hasta que una persona lo cierra («Devuelto» o «Explicado»).
 *
 * - Un caso ABIERTO de la misma orden y regla se pone al día (monto y evidencia) en vez de nacer otro.
 * - La llave es `vigilante:<orden>:<último cobro>`: la misma evidencia nunca reabre un caso cerrado, y un cobro NUEVO sobre una
 *   orden ya explicada abre otro.
 * - Lo viejo también entra (sin la ventana de 24 h de la alarma): justo lo que nadie cierra.
 *
 * La consulta corre en la MISMA transacción (y foto de la base) que las alertas; las escrituras van después, fuera de ella.
 */

/** Regla del vigilante → categoría del caso. El `CASE` del SQL sale de aquí: una regla sin categoría no abre caso. */
export const CATEGORIA_DEL_VIGILANTE: Record<string, string> = {
  'TOTAL NEGATIVO': 'WATCHDOG_NEGATIVE_TOTAL',
  'DESCUENTO EXCEDE EL CONSUMO': 'WATCHDOG_DISCOUNT_EXCEEDS',
  'PROPINA NO CUADRA': 'WATCHDOG_TIP_MISMATCH',
  SOBREPAGO: 'WATCHDOG_OVERPAYMENT',
  'ORDEN PAGADA SIN COBRO': 'WATCHDOG_PAID_WITHOUT_PAYMENT',
  'PAGADA PERO ABIERTA': 'WATCHDOG_PAID_BUT_OPEN',
  'ORDEN SIN VALE DE INVENTARIO': 'WATCHDOG_MISSING_INVENTORY_POSTING',
}

/** Tope por corrida (regla global del plan). Lo que no cabe entra en la siguiente: lo ya escrito sale de la consulta. */
export const CASOS_POR_CORRIDA = 1000

/** Vencidos que se avisan por corrida; el resto, en la siguiente (cada 6 h). */
export const VENCIDOS_POR_CORRIDA = 30

/** Una fila de la consulta de casos. `caso_abierto` = el caso que se pone al día; nulo = caso nuevo. */
export interface CandidatoDelVigilante {
  check: string
  category: string
  venue: string
  venue_id: string
  order_id: string
  order_number: string | null
  detalle: string
  monto: Prisma.Decimal | string | null
  ultimo_cobro: string
  llave: string
  caso_abierto: string | null
}

const literal = (s: string) => `'${s.replace(/'/g, "''")}'`

/**
 * La consulta de casos sobre el CTE del vigilante (`v` + `w`, de `buildWatchdogSql`). Las órdenes triadas se pasan desde el
 * vigilante (no se importan) para no crear un ciclo entre los dos módulos.
 *
 * Devuelve sólo lo que hay que ESCRIBIR, para que el tope avance: lo nuevo cuya llave no existe, y lo abierto cuya evidencia
 * cambió. Los casos abiertos se cruzan por hash (`abiertos`), no con una subconsulta por fila.
 */
export function buildAbrirCasosSql(cteDelVigilante: string, ordenesTriadas: string[]): string {
  const reglas = Object.entries(CATEGORIA_DEL_VIGILANTE)
  const categoria = `CASE w."check" ${reglas.map(([check, cat]) => `WHEN ${literal(check)} THEN ${literal(cat)}`).join(' ')} END`
  const sinTriadas = ordenesTriadas.length > 0 ? `AND w.order_id NOT IN (${ordenesTriadas.map(literal).join(', ')})` : ''
  return `${cteDelVigilante},
    c AS (
      SELECT w."check", ${categoria} AS category, w.venue, w.venue_id, w.order_id, w.detalle,
             ROUND(w.monto::numeric, 2) AS monto, o."orderNumber" AS order_number,
             COALESCE((SELECT p.id FROM "Payment" p WHERE p."orderId" = w.order_id
                       ORDER BY p."createdAt" DESC, p.id DESC LIMIT 1), 'sin-cobro') AS ultimo_cobro
      FROM w LEFT JOIN "Order" o ON o.id = w.order_id
      WHERE w."check" IN (${reglas.map(([check]) => literal(check)).join(', ')}) ${sinTriadas}
    ),
    abiertos AS (
      SELECT DISTINCT ON (m.category, m."expectedState"->>'orderId')
             m.id, m.category, m."expectedState"->>'orderId' AS order_id, m.amount,
             m."observedState"->>'detalle' AS detalle, m."observedState"->>'ultimoCobro' AS ultimo_cobro
      FROM "MoneyAnomaly" m
      WHERE m."resolvedAt" IS NULL AND m.category IN (${reglas.map(([, cat]) => literal(cat)).join(', ')})
      ORDER BY m.category, m."expectedState"->>'orderId', m."detectedAt", m.id
    ),
    k AS (
      SELECT c.*, 'vigilante:' || c.order_id || ':' || c.ultimo_cobro AS llave, a.id AS caso_abierto,
             a.amount AS monto_abierto, a.detalle AS detalle_abierto, a.ultimo_cobro AS cobro_abierto
      FROM c LEFT JOIN abiertos a ON a.category = c.category AND a.order_id = c.order_id
    )
    SELECT "check", category, venue, venue_id, order_id, order_number, detalle, monto, ultimo_cobro, llave, caso_abierto
    FROM k
    WHERE (caso_abierto IS NULL
           AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = k.llave AND m.category = k.category))
       OR (caso_abierto IS NOT NULL
           AND (monto_abierto IS DISTINCT FROM monto OR detalle_abierto IS DISTINCT FROM detalle
                OR cobro_abierto IS DISTINCT FROM ultimo_cobro))
    ORDER BY order_id, "check"
    LIMIT ${CASOS_POR_CORRIDA}`
}

/**
 * Pone al día los casos abiertos con su evidencia nueva: monto, detalle, último cobro y la llave (así, cerrado, la MISMA
 * evidencia no lo reabre). Si esa llave ya es de otro caso de la regla, conserva la suya. Un caso que alguien cerró
 * entre la lectura y aquí no se toca (`resolvedAt IS NULL`).
 */
const PONER_AL_DIA_SQL = `
  UPDATE "MoneyAnomaly" m
  SET amount = x.monto,
      "observedState" = jsonb_build_object('detalle', x.detalle, 'ultimoCobro', x.ultimo_cobro),
      "stripeEventId" = CASE
        WHEN EXISTS (SELECT 1 FROM "MoneyAnomaly" o WHERE o."stripeEventId" = x.llave AND o.category = m.category AND o.id <> m.id)
        THEN m."stripeEventId" ELSE x.llave END
  FROM jsonb_to_recordset($1::jsonb) AS x(id text, monto numeric, detalle text, ultimo_cobro text, llave text)
  WHERE m.id = x.id AND m."resolvedAt" IS NULL`

/**
 * Escribe lo que encontró el vigilante. Lanza si la base falla (lo atrapa `abrirCasosPorDetectores`).
 * ponytail: dos corridas a la vez con un cobro nuevo entre sus fotos pueden dejar dos casos abiertos de la misma orden y regla
 * (hoy corre una instancia, cada 6 h); si algún día corren varias, un `pg_advisory_xact_lock` alrededor de lectura y escritura.
 */
export async function abrirCasosDelVigilante(candidatos: CandidatoDelVigilante[]): Promise<{ abiertos: number; actualizados: number }> {
  const alDia = candidatos.filter(c => c.caso_abierto)
  const actualizados =
    alDia.length === 0
      ? 0
      : await prisma.$executeRawUnsafe(
          PONER_AL_DIA_SQL,
          JSON.stringify(
            alDia.map(c => ({
              id: c.caso_abierto,
              monto: c.monto === null ? null : String(c.monto),
              detalle: c.detalle,
              ultimo_cobro: c.ultimo_cobro,
              llave: c.llave,
            })),
          ),
        )
  if (actualizados > 0) logger.info(`💰 [Casos de dinero] ${actualizados} caso(s) abierto(s) del vigilante puesto(s) al día`)

  const abiertos = await abrirCasos(
    prisma,
    candidatos
      .filter(c => !c.caso_abierto)
      .map(c => ({
        category: c.category,
        key: c.llave,
        venueId: c.venue_id,
        amount: c.monto,
        expectedState: { orderId: c.order_id, ...(c.order_number ? { orderNumber: c.order_number } : {}), venueName: c.venue },
        observedState: { detalle: c.detalle, ultimoCobro: c.ultimo_cobro },
      })),
  )
  return { abiertos, actualizados }
}

/**
 * Los casos vencidos (abiertos, sin aviso, con el plazo pasado) se avisan UNA vez: se toman con `FOR UPDATE SKIP LOCKED`, se
 * grita la línea 🚨 y se marcan, todo en una transacción. Dos corridas a la vez nunca toman el mismo caso, y uno que se cierra
 * mientras tanto queda fuera (el candado de quien lo cierra, o la relectura de READ COMMITTED). Si el proceso muere antes de
 * confirmar, la siguiente corrida vuelve a avisar: en dinero la duda alerta.
 */
export async function escalarCasosVencidos(): Promise<number> {
  return prisma.$transaction(async tx => {
    const casos = await tx.$queryRawUnsafe<
      Array<{ id: string; category: string; venueId: string | null; venueName: string | null; amount: Prisma.Decimal | null; dueAt: Date }>
    >(
      `SELECT m.id, m.category, m."venueId", v.name AS "venueName", m.amount, m."dueAt"
       FROM "MoneyAnomaly" m LEFT JOIN "Venue" v ON v.id = m."venueId"
       WHERE m."resolvedAt" IS NULL AND m."escalatedAt" IS NULL AND m."dueAt" < (now() AT TIME ZONE 'utc')
       ORDER BY m."dueAt", m.id
       LIMIT ${VENCIDOS_POR_CORRIDA}
       FOR UPDATE OF m SKIP LOCKED`,
    )
    if (casos.length === 0) return 0
    // BetterStack alerta sobre '🚨 [Money watchdog]'.
    logger.error('🚨 [Money watchdog] Casos de dinero vencidos', {
      casos: casos.map(c => ({ ...c, amount: c.amount === null ? null : c.amount.toFixed(2) })),
    })
    await tx.$executeRawUnsafe(
      `UPDATE "MoneyAnomaly" SET "escalatedAt" = (now() AT TIME ZONE 'utc') WHERE id = ANY($1::text[])`,
      casos.map(c => c.id),
    )
    return casos.length
  })
}

const mensaje = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Los detectores de la corrida de 6 h, cada uno aislado: uno que falla se reporta (`❌ [Casos de dinero] <detector>`) y no frena
 * a los demás. Recibe lo que ya leyó el vigilante (o su error; `undefined` si la revisión entera falló y ya se reportó).
 * Devuelve cuántos casos abrió cada detector.
 */
export async function abrirCasosPorDetectores(vigilante: CandidatoDelVigilante[] | Error | undefined): Promise<Record<string, number>> {
  const porDetector: Record<string, number> = {}
  if (vigilante instanceof Error) logger.error('❌ [Casos de dinero] vigilante', { error: vigilante.message })
  else if (vigilante) {
    try {
      porDetector.vigilante = (await abrirCasosDelVigilante(vigilante)).abiertos
    } catch (err) {
      logger.error('❌ [Casos de dinero] vigilante', { error: mensaje(err) })
    }
  }
  try {
    await escalarCasosVencidos()
  } catch (err) {
    logger.error('❌ [Casos de dinero] vencidos', { error: mensaje(err) })
  }
  return porDetector
}
