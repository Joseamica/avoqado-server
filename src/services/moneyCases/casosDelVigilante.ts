// services/moneyCases/casosDelVigilante.ts
// No es un job: lo llama el vigilante (`jobs/money-integrity-watchdog.job.ts`) después de su lectura con reintento, y sus
// escrituras van en transacciones, que la regla de los crons dice NO envolver en reintento.

import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import {
  abrirCasos,
  CATEGORIA_APROBADO_TARDIO,
  CATEGORIA_BLUMON_HUERFANO,
  llaveDeBlumonHuerfano,
  llaveDeCobroTrasLiberar,
} from './abrirCasos'
import { AVISO_DEL_MOTOR_SQL, BLUMON_WEBHOOK_ERROR_REASONS } from '../tpv/blumon-webhook.service'
import {
  ACCION_TARJETA_CONFIRMADA_TARDE,
  casoDeTarjetaTardia,
  llaveDelCasoDeTarjetaTardia,
  type DatosDeTarjetaTardia,
} from '../shared/avisoDeTarjetaTardia'
import { abrirCasosDeDepositosRechazados } from './depositosRechazados'
import { abrirCasosDeCobrosEnSucursalSinVentas } from './cobrosEnSucursalSinVentas'
import { CREDIT_PACK_UNBACKED, recalcularCasoDelPaqueteEnTx } from '../creditPacks/paqueteEnElFolio'
import { ORDER_LOCK_WAIT_BUDGET, lockExistingOrderForPayment } from '../shared/paymentShiftClaim'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { abrirCasosDeAnticiposSinAplicar } from './anticiposSinAplicar'
import { abrirCasosDeAnticiposSinRespuesta } from './anticiposSinRespuesta'
import { abrirCasosDeAbonosSinAplicar } from './abonosSinAplicar'
import { abrirCasosDePagadosSinLlegada } from './pagadosSinLlegada'
import { abrirCasosDeClientesEliminadosConDinero } from './clientesEliminadosConDinero'
import { abrirCasosDeDoblesDevoluciones } from './dobleDevolucion'
import { abrirCasosDeVentasCobradasDosVeces } from './ventaCobradaDosVeces'
import { baseQueDebeCubrirseSql } from '../shared/pagadaPeroAbierta'

/**
 * Bandeja de casos de dinero (hz:38974bf4:D2): lo que el vigilante de dinero encuentra, además de gritar, queda como UN caso por
 * orden y regla, con negocio, monto, responsable y plazo, hasta que una persona lo cierra («Devuelto» o «Explicado»).
 *
 * - Un caso ABIERTO de la misma orden y regla se pone al día (monto y evidencia) en vez de nacer otro.
 * - La llave es `vigilante:<orden>:<último cobro>`: la misma evidencia nunca reabre un caso cerrado, y un cobro NUEVO sobre una
 *   orden ya explicada abre otro.
 * - Lo viejo también entra (sin la ventana de 24 h de la alarma): justo lo que nadie cierra.
 *
 * La consulta corre en la MISMA transacción (y foto de la base) que las alertas; las escrituras van después, en otra
 * transacción que toma el candado de los casos: dos corridas a la vez nunca escriben casos al mismo tiempo.
 */

/** Regla del vigilante → categoría del caso. El `CASE` del SQL sale de aquí: una regla sin categoría no abre caso. */
export const CATEGORIA_DEL_VIGILANTE: Record<string, string> = {
  'TOTAL NEGATIVO': 'WATCHDOG_NEGATIVE_TOTAL',
  'DESCUENTO EXCEDE EL CONSUMO': 'WATCHDOG_DISCOUNT_EXCEEDS',
  'DESCUENTO MAL REPARTIDO': 'WATCHDOG_DISCOUNT_SPLIT',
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

/**
 * Candado consultivo (`pg_try_advisory_xact_lock`) del paso de casos: abrir, poner al día y escalar. Fijo y mayor que 2³¹
 * (0x38974bf4d2, por hz:38974bf4:D2) para no chocar con las llaves que salen de `hashtext`, que son de 32 bits.
 */
export const CANDADO_DE_LOS_CASOS = 243_056_506_066

/** Tope por consulta del paso de casos (`statement_timeout`, debajo del `timeout` de 60 s de su transacción). */
export const LIMITE_DEL_PASO_DE_CASOS_MS = 55_000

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
  /** Llave y monto del caso abierto tal como se leyeron: la puesta al día sólo aplica si la fila sigue así. */
  llave_abierta: string | null
  monto_abierto: Prisma.Decimal | string | null
  /** Sobrepago: la suma de los casos YA cerrados de la orden (texto con 2 decimales), que el monto ya descuenta. */
  ya_atendido: string | null
}

/** La única regla cuyo monto es acumulado: el caso que sigue a uno cerrado lleva sólo lo que falta atender. */
const CATEGORIA_SOBREPAGO = 'WATCHDOG_OVERPAYMENT'

/** La única regla que el vigilante apaga si la orden tiene una devolución (REFUND): la propina de un reembolso descuadra por diseño. */
const CATEGORIA_PROPINA = 'WATCHDOG_TIP_MISMATCH'

const literal = (s: string) => `'${s.replace(/'/g, "''")}'`

/**
 * El último COBRO de una orden, con la MISMA definición que SOBREPAGO y PROPINA (completado y type <> 'REFUND', que deja fuera el
 * tipo nulo): un intento rechazado, pendiente o sin tipo no es evidencia nueva. Lo usan la consulta de casos y la relectura bajo el
 * candado, para que las dos digan lo mismo.
 */
const ultimoCobroSql = (orden: string) =>
  `COALESCE((SELECT p.id FROM "Payment" p
             WHERE p."orderId" = ${orden} AND p.status = 'COMPLETED' AND p.type <> 'REFUND'
             ORDER BY p."createdAt" DESC, p.id DESC LIMIT 1), 'sin-cobro')`

/**
 * Lo que una devolución (REFUND, alias `p`) le resta a lo cobrado de su cuenta en la regla SOBREPAGO (hz:80ad6cb1:D2):
 * - el ajuste de una app de reparto (`processorData.provenance = 'PROVIDER_ADJUSTMENT'`): la plataforma bajó el total de la cuenta
 *   (`reprecio`) y regresó esa parte, así que resta su importe completo (como el libro de la cuenta, `libroDeLaOrden.ts`; Codex c-r12 #1);
 * - la devolución de un abono que volvió a deberse (`reopenedAmount`, D19): resta lo reabierto, como `summarizeRefunds`;
 * - cualquier otra no baja la cuenta (18-ago) y no resta nada.
 */
export const restaDeUnaDevolucionSql = (p: string) =>
  `CASE WHEN ${p}."processorData"->>'provenance' = 'PROVIDER_ADJUSTMENT' THEN ABS(${p}.amount)
        ELSE ABS(COALESCE(${p}."reopenedAmount", 0)) END`

/**
 * La cuenta que compara SOBREPAGO en una orden (alias `o`): lo cobrado sin propina, cuántos cobros, lo que restan sus devoluciones,
 * todo lo devuelto y lo que debe. Hay exceso si cobrado − resta > cuenta; `devuelto` no decide, sólo se le dice a quien revisa.
 * Vive una sola vez porque la leen la regla del vigilante y la relectura bajo el candado: si contaran distinto, la relectura dejaría
 * pasar una foto vieja o frenaría una vigente (Codex c-r12 #3 y c-r13 #3).
 */
export const cuentaDelSobrepagoSql = (o: string) =>
  `(SELECT SUM(p.amount) FILTER (WHERE p.type <> 'REFUND') AS cobrado,
           COUNT(*) FILTER (WHERE p.type <> 'REFUND') AS n,
           COALESCE(SUM(${restaDeUnaDevolucionSql('p')}) FILTER (WHERE p.type = 'REFUND'), 0) AS resta,
           COALESCE(SUM(ABS(p.amount)) FILTER (WHERE p.type = 'REFUND'), 0) AS devuelto,
           (${baseQueDebeCubrirseSql(o)}) AS cuenta
    FROM "Payment" p WHERE p."orderId" = ${o}.id AND p.status = 'COMPLETED')`

/** El detalle de un SOBREPAGO (alias `pg` = `cuentaDelSobrepagoSql`): todos sus números, para quien lo revisa y para la relectura. */
export const detalleDelSobrepagoSql = (pg: string) =>
  `'cobrado=' || ROUND(${pg}.cobrado::numeric, 2) ||
   CASE WHEN ${pg}.resta > 0 THEN ' menos_devuelto=' || ROUND(${pg}.resta::numeric, 2) ELSE '' END ||
   ' cuenta=' || ROUND(${pg}.cuenta::numeric, 2) ||
   ' exceso=' || ROUND((${pg}.cobrado - ${pg}.resta - ${pg}.cuenta)::numeric, 2) || ' cobros=' || ${pg}.n ||
   CASE WHEN ${pg}.devuelto > ${pg}.resta THEN ' otras_devoluciones=' || ROUND((${pg}.devuelto - ${pg}.resta)::numeric, 2) ELSE '' END`

/**
 * La consulta de casos sobre el CTE del vigilante (`v` + `w`, de `buildWatchdogSql`). Las órdenes triadas se pasan desde el
 * vigilante (no se importan) para no crear un ciclo entre los dos módulos.
 *
 * Devuelve sólo lo que hay que ESCRIBIR, para que el tope avance: lo nuevo cuya llave no existe, y lo abierto cuya evidencia
 * cambió. Los casos abiertos se cruzan por hash (`abiertos`), no con una subconsulta por fila.
 *
 * 🔴 SOBREPAGO es acumulado (Codex r3 #3): si la orden ya tiene casos cerrados, el monto es el excedente de hoy MENOS lo que ya
 * se atendió (`ya_atendido`), para que nadie devuelva dos veces la misma parte. Si no queda nada (≤ 0), no nace un caso.
 */
export function buildAbrirCasosSql(cteDelVigilante: string, ordenesTriadas: string[]): string {
  const reglas = Object.entries(CATEGORIA_DEL_VIGILANTE)
  const categoria = `CASE w."check" ${reglas.map(([check, cat]) => `WHEN ${literal(check)} THEN ${literal(cat)}`).join(' ')} END`
  const sinTriadas = ordenesTriadas.length > 0 ? `AND w.order_id NOT IN (${ordenesTriadas.map(literal).join(', ')})` : ''
  return `${cteDelVigilante},
    c AS (
      SELECT w."check", ${categoria} AS category, w.venue, w.venue_id, w.order_id, w.detalle,
             ROUND(w.monto::numeric, 2) AS monto, o."orderNumber" AS order_number,
             ${ultimoCobroSql('w.order_id')} AS ultimo_cobro
      FROM w LEFT JOIN "Order" o ON o.id = w.order_id
      WHERE w."check" IN (${reglas.map(([check]) => literal(check)).join(', ')}) ${sinTriadas}
    ),
    abiertos AS (
      SELECT DISTINCT ON (m.category, m."expectedState"->>'orderId')
             m.id, m.category, m."expectedState"->>'orderId' AS order_id, m.amount, m."stripeEventId" AS llave,
             m."observedState"->>'detalle' AS detalle, m."observedState"->>'ultimoCobro' AS ultimo_cobro
      FROM "MoneyAnomaly" m
      WHERE m."resolvedAt" IS NULL AND m.category IN (${reglas.map(([, cat]) => literal(cat)).join(', ')})
      ORDER BY m.category, m."expectedState"->>'orderId', m."detectedAt", m.id
    ),
    atendidos AS (
      SELECT m."expectedState"->>'orderId' AS order_id, SUM(m.amount) AS ya_atendido
      FROM "MoneyAnomaly" m
      WHERE m."resolvedAt" IS NOT NULL AND m.category = ${literal(CATEGORIA_SOBREPAGO)}
      GROUP BY 1
    ),
    k AS (
      SELECT c."check", c.category, c.venue, c.venue_id, c.order_id, c.order_number, c.detalle, c.ultimo_cobro,
             c.monto - COALESCE(t.ya_atendido, 0) AS monto,
             CASE WHEN t.ya_atendido > 0 THEN ROUND(t.ya_atendido, 2)::text END AS ya_atendido,
             'vigilante:' || c.order_id || ':' || c.ultimo_cobro AS llave, a.id AS caso_abierto, a.llave AS llave_abierta,
             a.amount AS monto_abierto, a.detalle AS detalle_abierto, a.ultimo_cobro AS cobro_abierto
      FROM c
      LEFT JOIN abiertos a ON a.category = c.category AND a.order_id = c.order_id
      LEFT JOIN atendidos t ON c.category = ${literal(CATEGORIA_SOBREPAGO)} AND t.order_id = c.order_id
    )
    SELECT "check", category, venue, venue_id, order_id, order_number, detalle, monto, ultimo_cobro, llave, caso_abierto,
           llave_abierta, monto_abierto, ya_atendido
    FROM k
    WHERE (caso_abierto IS NULL
           AND (ya_atendido IS NULL OR monto > 0)
           AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = k.llave AND m.category = k.category))
       OR (caso_abierto IS NOT NULL
           AND (monto_abierto IS DISTINCT FROM monto OR detalle_abierto IS DISTINCT FROM detalle
                OR cobro_abierto IS DISTINCT FROM ultimo_cobro))
    ORDER BY order_id, "check"
    LIMIT ${CASOS_POR_CORRIDA}`
}

/**
 * Pone al día los casos abiertos con su evidencia nueva: monto, detalle, último cobro (y lo ya atendido) y la llave (así,
 * cerrado, la MISMA evidencia no lo reabre). Si esa llave ya es de otro caso de la regla, conserva la suya.
 * Sólo toca la fila si sigue abierta y COMO SE LEYÓ (su llave y su monto, Codex r3 #5): si alguien la cerró, u otra corrida ya
 * le puso evidencia más nueva, no se pisa; la siguiente corrida la vuelve a evaluar.
 */
const PONER_AL_DIA_SQL = `
  UPDATE "MoneyAnomaly" m
  SET amount = x.monto,
      "observedState" = jsonb_strip_nulls(
        jsonb_build_object('detalle', x.detalle, 'ultimoCobro', x.ultimo_cobro, 'yaAtendido', x.ya_atendido)),
      "stripeEventId" = CASE
        WHEN EXISTS (SELECT 1 FROM "MoneyAnomaly" o WHERE o."stripeEventId" = x.llave AND o.category = m.category AND o.id <> m.id)
        THEN m."stripeEventId" ELSE x.llave END
  FROM jsonb_to_recordset($1::jsonb)
    AS x(id text, monto numeric, detalle text, ultimo_cobro text, llave text, ya_atendido text, llave_leida text, monto_leido numeric)
  WHERE m.id = x.id AND m."resolvedAt" IS NULL
    AND m."stripeEventId" = x.llave_leida AND m.amount IS NOT DISTINCT FROM x.monto_leido`

type Db = Pick<Prisma.TransactionClient, '$executeRawUnsafe' | '$queryRawUnsafe' | 'moneyAnomaly'>

/** Lo de AHORA de una orden, releído bajo el candado para saber si la foto de la corrida todavía vale. */
type Vigente = { order_id: string; ultimo_cobro: string; reembolsada: boolean; sobrepago: string | null }

async function leerVigentes(db: Db, candidatos: CandidatoDelVigilante[]): Promise<Map<string, Vigente>> {
  if (candidatos.length === 0) return new Map()
  const vigentes = await db.$queryRawUnsafe<Vigente[]>(
    `SELECT o.id AS order_id, ${ultimoCobroSql('o.id')} AS ultimo_cobro,
            EXISTS (SELECT 1 FROM "Payment" r WHERE r."orderId" = o.id AND r.type = 'REFUND') AS reembolsada,
            (SELECT ${detalleDelSobrepagoSql('pg')} FROM "Order" ord, LATERAL ${cuentaDelSobrepagoSql('ord')} pg
             WHERE ord.id = o.id) AS sobrepago
     FROM unnest($1::text[]) AS o(id)`,
    [...new Set(candidatos.map(c => c.order_id))],
  )
  return new Map(vigentes.map(v => [v.order_id, v]))
}

/**
 * ¿La evidencia de la foto sigue siendo la vigente? Si no, se salta y la corrida siguiente decide.
 * - Codex r4 R4-1: si entró un cobro después (y otra corrida ya pudo abrir y cerrar su caso), la foto vieja presentaría otra vez
 *   dinero ya atendido.
 * - SOBREPAGO vuelve a sacar su cuenta: si un cobro se movió a otra orden, una devolución reabrió saldo o la app de reparto ajustó el
 *   total, su detalle ya es otro y el monto de la foto no es el de hoy (hz:80ad6cb1:D2).
 * - Codex r5 #3 / r6: PROPINA tampoco vale si la orden ya tiene una devolución (REFUND): el vigilante la deja fuera en esa regla. Las
 *   demás siguen valiendo con una devolución parcial.
 */
function laFotoSigue(c: CandidatoDelVigilante, v: Vigente | undefined): boolean {
  if (!v || v.ultimo_cobro !== c.ultimo_cobro) return false
  if (c.category === CATEGORIA_SOBREPAGO) return v.sobrepago === c.detalle
  return !(v.reembolsada && c.category === CATEGORIA_PROPINA)
}

/**
 * Escribe lo que encontró el vigilante. Lanza si la base falla (lo atrapa `abrirCasosPorDetectores`).
 * Antes de insertar vuelve a mirar, con la base de ahora, si la orden ya tiene un caso abierto de la regla y si su último cobro
 * sigue siendo el de la foto: la consulta vio una foto anterior y otra corrida pudo abrir (o abrir y cerrar) un caso entretanto.
 * Lo que ya no es vigente se salta; la siguiente corrida decide con lo de ahora. Con el candado de los casos tomado, nadie más
 * escribe estas categorías mientras tanto.
 */
export async function abrirCasosDelVigilante(
  candidatos: CandidatoDelVigilante[],
  db: Db = prisma,
): Promise<{ abiertos: number; actualizados: number }> {
  // Un «Cobro de más» abierto tampoco se pone al día con una foto vieja: si su cuenta ya cuadrara, ninguna corrida lo volvería a ver y
  // se quedaría con un monto que no es (Codex c-r14 #2). Las demás reglas, como siempre.
  const abiertosDeSobrepago = candidatos.filter(c => c.caso_abierto && c.category === CATEGORIA_SOBREPAGO)
  const vigentesDeAbiertos = await leerVigentes(db, abiertosDeSobrepago)
  const alDia = candidatos.filter(
    c => c.caso_abierto && (c.category !== CATEGORIA_SOBREPAGO || laFotoSigue(c, vigentesDeAbiertos.get(c.order_id))),
  )
  const actualizados =
    alDia.length === 0
      ? 0
      : await db.$executeRawUnsafe(
          PONER_AL_DIA_SQL,
          JSON.stringify(
            alDia.map(c => ({
              id: c.caso_abierto,
              monto: c.monto === null ? null : String(c.monto),
              detalle: c.detalle,
              ultimo_cobro: c.ultimo_cobro,
              llave: c.llave,
              ya_atendido: c.ya_atendido,
              llave_leida: c.llave_abierta,
              monto_leido: c.monto_abierto === null ? null : String(c.monto_abierto),
            })),
          ),
        )
  if (actualizados > 0) logger.info(`💰 [Casos de dinero] ${actualizados} caso(s) abierto(s) del vigilante puesto(s) al día`)

  let nuevos = candidatos.filter(c => !c.caso_abierto)
  if (nuevos.length > 0) {
    const yaAbiertos = await db.$queryRawUnsafe<Array<{ category: string; order_id: string }>>(
      `SELECT category, "expectedState"->>'orderId' AS order_id FROM "MoneyAnomaly"
       WHERE "resolvedAt" IS NULL AND category = ANY($1::text[]) AND "expectedState"->>'orderId' = ANY($2::text[])`,
      [...new Set(nuevos.map(c => c.category))],
      [...new Set(nuevos.map(c => c.order_id))],
    )
    const abierto = new Set(yaAbiertos.map(a => `${a.category}|${a.order_id}`))
    nuevos = nuevos.filter(c => !abierto.has(`${c.category}|${c.order_id}`))
  }
  if (nuevos.length > 0) {
    const vigentes = await leerVigentes(db, nuevos)
    nuevos = nuevos.filter(c => laFotoSigue(c, vigentes.get(c.order_id)))
  }

  const abiertos = await abrirCasos(
    db,
    nuevos.map(c => ({
      category: c.category,
      key: c.llave,
      venueId: c.venue_id,
      amount: c.monto,
      expectedState: { orderId: c.order_id, ...(c.order_number ? { orderNumber: c.order_number } : {}), venueName: c.venue },
      observedState: { detalle: c.detalle, ultimoCobro: c.ultimo_cobro, ...(c.ya_atendido ? { yaAtendido: c.ya_atendido } : {}) },
    })),
  )
  return { abiertos, actualizados }
}

/**
 * Los casos vencidos (abiertos, sin aviso, con el plazo pasado) se avisan UNA vez: se toman con `FOR UPDATE SKIP LOCKED`, se
 * grita la línea 🚨 y se marcan, todo en una transacción. Dos corridas a la vez nunca toman el mismo caso, y uno que se cierra
 * mientras tanto queda fuera (el candado de quien lo cierra, o la relectura de READ COMMITTED). Si el proceso muere antes de
 * confirmar, la siguiente corrida vuelve a avisar: en dinero la duda alerta.
 * Sin `tx` abre su propia transacción; con `tx` corre dentro de la del paso de casos.
 */
export async function escalarCasosVencidos(tx?: Prisma.TransactionClient): Promise<number> {
  if (!tx) return prisma.$transaction(t => escalarCasosVencidos(t))
  const casos = await tx.$queryRawUnsafe<
    Array<{ id: string; category: string; venueId: string | null; venueName: string | null; amount: Prisma.Decimal | null; dueAt: Date }>
  >(
    `SELECT m.id, m.category, m."venueId", v.name AS "venueName", m.amount, m."dueAt"
     FROM "MoneyAnomaly" m LEFT JOIN "Venue" v ON v.id = m."venueId"
     WHERE m."resolvedAt" IS NULL AND m."escalatedAt" IS NULL AND m."dueAt" < (now() AT TIME ZONE 'utc')
       -- hz:433063d4:D18: «Paquete sin respaldo» se toma con su cuenta primero (revisarCasosVencidosDelPaquete), nunca en este lote.
       AND m.category <> ${literal(CREDIT_PACK_UNBACKED)}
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
}

/**
 * hz:433063d4:D18: los «Paquete sin respaldo» vencidos. Sus candidatos se leen SIN bloquear el caso; después, cada uno en su
 * transacción y en el orden de `recordRefund` (la cuenta → la fila del caso): se recalcula con los números de ahora y, si ya no
 * corresponde (un cobro tardío, el negocio absorbió), se cierra en vez de escalar. Si sigue roto, o la cuenta ya no existe (ahí no hay
 * números que recalcular), se marca y se grita la misma línea 🚨 que en `escalarCasosVencidos`, pero una por caso y DENTRO de su
 * transacción: si el proceso muere antes de confirmar, la siguiente corrida vuelve a avisar (en dinero la duda alerta).
 */
export async function revisarCasosVencidosDelPaquete(): Promise<{ cerrados: number; escalados: number }> {
  const vencidos = await prisma.$queryRawUnsafe<Array<{ id: string; venue_id: string | null; order_id: string | null }>>(
    `SELECT m.id, m."venueId" AS venue_id, m."expectedState"->>'orderId' AS order_id
     FROM "MoneyAnomaly" m
     WHERE m.category = $1 AND m."resolvedAt" IS NULL AND m."escalatedAt" IS NULL AND m."dueAt" < (now() AT TIME ZONE 'utc')
     ORDER BY m."dueAt", m.id
     LIMIT ${VENCIDOS_POR_CORRIDA}`,
    CREDIT_PACK_UNBACKED,
  )
  let cerrados = 0
  let escalados = 0
  for (const c of vencidos) {
    try {
      const r = await withDeadlockRetry(
        async tx => {
          const cuenta = c.venue_id && c.order_id ? { venueId: c.venue_id, orderId: c.order_id } : null
          if (cuenta && (await lockExistingOrderForPayment(tx, cuenta))) {
            const caso = await recalcularCasoDelPaqueteEnTx(tx, { ...cuenta, motivo: 'El vigilante revisó el caso vencido' })
            if (caso === 'CERRADO') return 'CERRADO' as const
          }
          const [fila] = await tx.$queryRawUnsafe<Array<{ id: string; amount: Prisma.Decimal | null }>>(
            `UPDATE "MoneyAnomaly" m SET "escalatedAt" = (now() AT TIME ZONE 'utc')
             WHERE m.id = $1 AND m."resolvedAt" IS NULL AND m."escalatedAt" IS NULL AND m."dueAt" < (now() AT TIME ZONE 'utc')
             RETURNING m.id, m.category, m."venueId", (SELECT v.name FROM "Venue" v WHERE v.id = m."venueId") AS "venueName",
                       m.amount, m."dueAt"`,
            c.id,
          )
          if (!fila) return null
          // BetterStack alerta sobre '🚨 [Money watchdog]'. Antes de confirmar, a propósito.
          logger.error('🚨 [Money watchdog] Casos de dinero vencidos', {
            casos: [{ ...fila, amount: fila.amount === null ? null : fila.amount.toFixed(2) }],
          })
          return 'ESCALADO' as const
        },
        { etiqueta: 'revisarCasosVencidosDelPaquete', ...ORDER_LOCK_WAIT_BUDGET },
      )
      if (r === 'CERRADO') cerrados += 1
      else if (r === 'ESCALADO') escalados += 1
    } catch (err) {
      logger.error('❌ [Casos de dinero] paquete sin respaldo vencido', { caso: c.id, error: mensaje(err) })
    }
  }
  if (cerrados > 0) logger.info(`💰 [Casos de dinero] ${cerrados} «Paquete sin respaldo» ya no correspondía(n): cerrado(s) sin escalar`)
  return { cerrados, escalados }
}

/**
 * Cuántos días atrás miran los detectores que abren un caso desde un dato ya guardado (tarjetas tardías, aprobados tardíos y
 * Blumon). La corrida es cada 6 h: un mes cubre un vigilante caído semanas (Codex r5 #2 de hz:cf0cb7d8:D2) y lo que existía antes
 * de estrenar cada fuente (el único aprobado tardío real es del 27-nov). Cada lectura va por un índice de fecha (~73 mil filas de
 * bitácora en 30 días, medido el 10-dic).
 */
export const DIAS_DE_LOS_DETECTORES = 30

/** Tope de cada consulta: cada detector corre en su propia transacción corta, aparte del paso de casos (Codex r5 #3). */
export const LIMITE_DE_LOS_DETECTORES_MS = 20_000

/** Una transacción corta con tope por consulta: un detector lento nunca alarga ni revierte el paso de casos ni a otro detector. */
export function enTransaccionCorta<T>(paso: (db: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(
    async db => {
      await db.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_DE_LOS_DETECTORES_MS}`)
      return paso(db)
    },
    { timeout: LIMITE_DE_LOS_DETECTORES_MS + 5_000, maxWait: 10_000 },
  )
}

/**
 * Detector de tarjetas tardías (hz:cf0cb7d8:D2, Codex r3-r4): el aviso `LATE_CARD_RECORDED` de Pago rápido intenta abrir su caso al
 * momento, pero si eso falla (o el servidor se reinicia justo ahí) y la TPV ya no reintenta, el aviso queda sin caso. Aquí se abre
 * desde el aviso guardado, con la misma llave: nunca dos. Lee sólo los últimos días (índice por fecha de la bitácora).
 * No toma el candado de los casos: la llave única basta, y así no alarga la transacción del vigilante ni de los vencidos.
 */
export async function abrirCasosDeTarjetasTardias(): Promise<number> {
  return enTransaccionCorta(abrirCasosDeTarjetasTardiasEn)
}

async function abrirCasosDeTarjetasTardiasEn(db: Prisma.TransactionClient): Promise<number> {
  const sinCaso = await db.$queryRawUnsafe<Array<{ payment_id: string; venue_id: string | null; data: DatosDeTarjetaTardia }>>(
    `SELECT a."entityId" AS payment_id, a."venueId" AS venue_id, a.data
     FROM "ActivityLog" a
     WHERE a."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => $1::int)
       AND a.action = $2 AND a."entityId" IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = $3 || a."entityId" AND m.category = $2)
     ORDER BY a."createdAt", a.id
     LIMIT ${CASOS_POR_CORRIDA}`,
    DIAS_DE_LOS_DETECTORES,
    ACCION_TARJETA_CONFIRMADA_TARDE,
    llaveDelCasoDeTarjetaTardia(''),
  )
  return abrirCasos(
    db,
    sinCaso.map(a => casoDeTarjetaTardia(a.payment_id, a.venue_id, { ...a.data, paymentId: a.payment_id })),
  )
}

/**
 * Cobro tardío sobre una venta POS → TPV ya dada por «no cobrada» (hz:cf0cb7d8:D1 y hz:7bebcbb5:D1). Dos fuentes, UN caso por
 * solicitud: la llave es la solicitud (`cobro-tras-liberar:<solicitud>`) y la categoría es la misma, así que la llave única de la
 * base decide sola cuál nace primero, también con dos corridas a la vez (Codex r1 #2 y #3 de hz:7bebcbb5:D1: con dos llaves, cada
 * detector adivinaba lo que había hecho el otro y salían cero o dos casos).
 *  - Registrado: el banco aprobó y el cobro se registró. La rama ganadora de `closeRowFromPaymentTx` deja UNA bitácora por reapertura
 *    (`entityId` = la solicitud) dentro de la transacción del cobro, y el dueño recibe su aviso al momento. Monto = cobro + propina.
 *  - Sin registrar: llegó una señal de cobro que NO se pudo registrar (el banco aprobó otro importe, un cobro sin ligar, una
 *    referencia repetida, la terminal dijo que cobró, o evidencia que no acredita su terminal). Su bitácora va con la solicitud y
 *    se avisa por correo. Monto = el PEDIDO (cobro + propina de la solicitud; el del banco puede diferir).
 * Las dos se leen en la MISMA consulta y, por solicitud, gana el registrado. Si nació el de la señal y el cobro se registra
 * después, el caso sigue siendo uno: el motivo pide revisar en la solicitud. Estos casos no se escriben en
 * la transacción del cobro (Codex r2 #1 de la bandeja): nacen aquí, desde la bitácora guardada. La excepción es la venta de VALES ya
 * cancelada (hz:310453f8:D2, `lockAreaTicketCheckoutForPayment`): su caso nace con el cobro y usa esta MISMA llave, así que queda uno.
 */
export const ACCION_APROBADO_TARDIO = 'TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW'

/** Las señales de cobro sobre una venta ya liberada que NO crean el cobro (re-retención y evidencia sin identidad). */
export const ACCIONES_DE_SENAL_SIN_REGISTRAR = [
  'TERMINAL_PAYMENT_WINDOW_BANK_APPROVED_AWAITING_PAYMENT',
  'TERMINAL_PAYMENT_UNBOUND_PAYMENT_AFTER_RELEASE',
  'TERMINAL_PAYMENT_REFERENCE_COLLISION_AFTER_RELEASE',
  'TERMINAL_PAYMENT_TERMINAL_CLAIM_AFTER_RELEASE',
  'TERMINAL_PAYMENT_EVIDENCE_NOT_ACCREDITED_AFTER_RELEASE',
]

const MOTIVO_DEL_COBRO_TRAS_LIBERAR =
  'Después de dar la venta por no cobrada llegó un cobro (o una señal de cobro): revisar en la solicitud si quedó registrado y en el portal del procesador si hubo cargo; si el cliente pagó otra vez, devolverle uno, y si el cargo no quedó registrado, registrarlo o devolverlo'

export async function abrirCasosDeAprobadosTardios(): Promise<number> {
  return enTransaccionCorta(async db => {
    // UNA sola consulta (una sola foto de la base) para las dos fuentes: por solicitud, la bitácora del cobro registrado si la
    // hay, si no la primera señal sin registrar (Codex r2 #1 de hz:7bebcbb5:D1: con dos lecturas, un cobro registrado entre una y
    // otra abría el caso como «no registrado»). `senales` lista TODAS las de la solicitud, así un segundo cargo de la misma
    // solicitud (reintento de la Nexgo) queda a la vista en el mismo caso (Codex r2 #2).
    const sinCaso = await db.$queryRawUnsafe<
      Array<{
        solicitud: string
        venue_id: string | null
        accion: string
        monto: string | null
        senales: string[] | null
        data: Record<string, unknown>
      }>
    >(
      `SELECT * FROM (
         SELECT DISTINCT ON (a."entityId") a."entityId" AS solicitud, a."venueId" AS venue_id, a.action AS accion, a.data,
                a."createdAt" AS creada, a.id AS bitacora,
                CASE WHEN a.action = $2 THEN (p.amount + COALESCE(p."tipAmount", 0))::text
                     ELSE ((s."amountCents" + COALESCE(s."tipCents", 0))::numeric / 100)::numeric(12, 2)::text END AS monto,
                (SELECT array_agg(l.action ORDER BY l."createdAt", l.id) FROM "ActivityLog" l
                 WHERE l.entity = 'TerminalPaymentRequest' AND l."entityId" = a."entityId"
                   AND (l.action = $2 OR l.action = ANY($3::text[]))) AS senales
         FROM "ActivityLog" a
         LEFT JOIN "Payment" p ON a.action = $2 AND p.id = a.data->>'paymentId' AND p."venueId" = a."venueId"
         LEFT JOIN "TerminalPaymentRequest" s ON s.id = a."entityId" AND s."venueId" = a."venueId"
         WHERE a."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => $1::int)
           AND (a.action = $2 OR a.action = ANY($3::text[])) AND a."entityId" IS NOT NULL
           AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = $4 || a."entityId" AND m.category = $5)
         -- El registrado gana; si no hay, la primera señal.
         ORDER BY a."entityId", (a.action = $2) DESC, a."createdAt", a.id
       ) primera
       ORDER BY primera.creada, primera.bitacora
       LIMIT ${CASOS_POR_CORRIDA}`,
      DIAS_DE_LOS_DETECTORES,
      ACCION_APROBADO_TARDIO,
      ACCIONES_DE_SENAL_SIN_REGISTRAR,
      llaveDeCobroTrasLiberar(''),
      CATEGORIA_APROBADO_TARDIO,
    )
    return abrirCasos(
      db,
      sinCaso.map(a => {
        const registrado = a.accion === ACCION_APROBADO_TARDIO
        return {
          category: CATEGORIA_APROBADO_TARDIO,
          key: llaveDeCobroTrasLiberar(a.solicitud),
          venueId: a.venue_id,
          amount: a.monto,
          expectedState: { orderId: (a.data.orderId as string | null) ?? null, motivo: MOTIVO_DEL_COBRO_TRAS_LIBERAR },
          observedState: {
            ...a.data,
            solicitud: a.solicitud,
            registrado,
            accion: a.accion,
            senales: a.senales ?? [],
            ...(registrado ? { monto: a.monto } : { montoPedido: a.monto }),
          } as Prisma.InputJsonValue,
        }
      }),
    )
  })
}

/**
 * Cobro con tarjeta de Blumon TPV sin el aviso de Blumon (hz:cf0cb7d8:D3). Quien decide si es anomalía es UNA sola autoridad: la
 * alarma de 10 min (`BlumonPaymentAuditJob.runOnce`), que lo grita y lo SELLA (`webhookAuditAlertedAt`). El sello es el dato
 * guardado de donde nace el caso, como la bitácora en las otras fuentes: si el caso no nace (caída, base lenta), nace en la
 * siguiente corrida; si el sello falla, la alarma lo repite cada 10 min hasta sellarlo. Re-adivinar aquí «¿el comercio manda
 * avisos?» abría casos que la alarma nunca daría o perdía los que sí (Codex r1 #2-#3 y r2 #2-#3 de D1/D3). Si después llegó el
 * aviso de Blumon (el cargo quedó confirmado), ya no abre caso.
 */
export const CATEGORIA_BLUMON_SIN_AVISO = 'BLUMON_PAYMENT_WITHOUT_WEBHOOK'
export const llaveDeBlumonSinAviso = (paymentId: string) => `blumon-sin-aviso:${paymentId}`

export async function abrirCasosDeCobrosBlumonSinAviso(): Promise<number> {
  return enTransaccionCorta(async db => {
    const sinCaso = await db.$queryRawUnsafe<
      Array<{
        payment_id: string
        venue_id: string
        monto: string
        order_id: string | null
        autorizacion: string | null
        registrado: Date
        alarma: string
      }>
    >(
      `SELECT p.id AS payment_id, p."venueId" AS venue_id, (p.amount + COALESCE(p."tipAmount", 0))::text AS monto,
              p."orderId" AS order_id, p."authorizationNumber" AS autorizacion, p."createdAt" AS registrado,
              p."processorData"->>'webhookAuditAlertedAt' AS alarma
       FROM "Payment" p
       -- Sólo comercios de Blumon (por proveedor, aunque después le borren el serial: Codex r2 #3), por el índice (comercio, fecha).
       WHERE p."merchantAccountId" IN (
               SELECT ma.id FROM "MerchantAccount" ma JOIN "PaymentProvider" pp ON pp.id = ma."providerId"
               WHERE pp.code = 'BLUMON' OR ma."blumonSerialNumber" IS NOT NULL)
         AND p."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => $1::int)
         AND p.source = 'TPV' AND p.method IN ('CREDIT_CARD', 'DEBIT_CARD')
         AND (p."processorData"->>'webhookAuditAlertedAt') IS NOT NULL
         AND (p."processorData"->>'blumonWebhookReceived') IS NULL
         AND (p."processorData"->>'blumonDiscrepancy') IS NULL
         AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = $2 || p.id AND m.category = $3)
       ORDER BY p."createdAt", p.id
       LIMIT ${CASOS_POR_CORRIDA}`,
      DIAS_DE_LOS_DETECTORES,
      llaveDeBlumonSinAviso(''),
      CATEGORIA_BLUMON_SIN_AVISO,
    )
    return abrirCasos(
      db,
      sinCaso.map(p => ({
        category: CATEGORIA_BLUMON_SIN_AVISO,
        key: llaveDeBlumonSinAviso(p.payment_id),
        venueId: p.venue_id,
        amount: p.monto,
        expectedState: {
          orderId: p.order_id,
          motivo: 'Cobro con tarjeta registrado sin el aviso de Blumon: confirmar en el portal de Blumon que el cargo existe',
        },
        observedState: {
          paymentId: p.payment_id,
          monto: p.monto,
          autorizacion: p.autorizacion,
          registrado: new Date(p.registrado).toISOString(),
          alarma: p.alarma,
        },
      })),
    )
  })
}

/**
 * Aviso de Blumon TPV de un cargo aprobado sin cobro en Avoqado (hz:cf0cb7d8:D3): la conciliación lo marca `ERROR/ORPHANED` a las
 * 24 h (`markOrphaned`). Monto = el del aviso, en pesos (con propina); si no es un importe que quepa en la columna, sin monto (Codex
 * r1 #5: uno malo no debe tumbar el lote).
 * Sucursal: las mismas dos identidades del serial que usa la conciliación (`resolveBlumonScope`, regla de seriales virtuales):
 * la terminal física (la sucursal que el receptor estampó al llegar; sin estampa, la terminal `AVQD-<serial>` de hoy) y las
 * sucursales que configuran la afiliación con ese serial, por match EXACTO. Sólo si dan
 * UNA sola sucursal; si dan varias (afiliación compartida) o ninguna, «sin negocio», con su serial y comercio a la vista: una
 * sucursal adivinada puede ser la equivocada (Codex r2 #4 y r3 #1 de D1/D3). Se calcula en la MISMA consulta, sin un viaje por
 * aviso, así un lote grande no agota la transacción (Codex r3 #5). No se guardan los datos de la tarjeta.
 * Los de una venta del MOTOR no entran (hz:4583764e:D3): su caso lo abre `conciliarAvisosDelMotor` (`avisoDelMotor.ts`) a los
 * 30 min, con la misma llave y categoría.
 */
export { CATEGORIA_BLUMON_HUERFANO, llaveDeBlumonHuerfano }

/** Importe del aviso en pesos, si cabe en `Decimal(12,2)`; si no (texto raro, lista, notación científica), nulo. */
export function montoDelAviso(valor: unknown): string | null {
  const texto = typeof valor === 'string' ? valor.trim() : typeof valor === 'number' ? String(valor) : ''
  return /^\d{1,10}(\.\d{1,2})?$/.test(texto) ? texto : null
}

export async function abrirCasosDeAvisosBlumonHuerfanos(): Promise<number> {
  return enTransaccionCorta(async db => {
    const sinCaso = await db.$queryRawUnsafe<
      Array<{ id: string; venue_id: string | null; recibido: Date; payload: Record<string, unknown> | null }>
    >(
      `WITH huerfanos AS (
         SELECT e.id, e."createdAt" AS recibido, e.payload, e."venueId" AS estampada,
                -- Igual que el receptor (trim() de JS quita también tabuladores y saltos): Codex r4.
                regexp_replace(regexp_replace(COALESCE(e.payload->>'serialNumber', ''), '^\\s+|\\s+$', '', 'g'), '^AVQD-', '') AS serial
         FROM "ProviderEventLog" e
         WHERE e.status = 'ERROR' AND e."errorReason" = $2 AND e."eventId" LIKE 'blumon-tpv-%'
           AND e."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => $1::int)
           AND ${AVISO_DEL_MOTOR_SQL} IS NOT TRUE
           AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = $3 || e.id AND m.category = $4)
         ORDER BY e."createdAt", e.id
         LIMIT ${CASOS_POR_CORRIDA}
       )
       SELECT h.id, h.recibido, h.payload,
              (SELECT CASE WHEN count(DISTINCT s.v) = 1 THEN min(s.v) END
               -- La terminal física: la sucursal que el receptor estampó al llegar el aviso (si después la movieron, ésa sigue
               -- siendo donde se cobró: Codex r4); sin estampa, la de hoy.
               FROM (SELECT COALESCE(h.estampada,
                       (SELECT t."venueId" FROM "Terminal" t WHERE h.serial <> '' AND t."serialNumber" = 'AVQD-' || h.serial)) AS v
                     UNION ALL
                     SELECT c."venueId" FROM "MerchantAccount" ma
                     JOIN "VenuePaymentConfig" c ON ma.id IN (c."primaryAccountId", c."secondaryAccountId", c."tertiaryAccountId")
                     WHERE h.serial <> '' AND ma."blumonSerialNumber" = h.serial) s) AS venue_id
       FROM huerfanos h
       ORDER BY h.recibido, h.id`,
      DIAS_DE_LOS_DETECTORES,
      BLUMON_WEBHOOK_ERROR_REASONS.ORPHANED,
      llaveDeBlumonHuerfano(''),
      CATEGORIA_BLUMON_HUERFANO,
    )
    return abrirCasos(
      db,
      sinCaso.map(e => {
        const p = e.payload ?? {}
        const texto = (campo: string) => (typeof p[campo] === 'string' || typeof p[campo] === 'number' ? p[campo] : null)
        return {
          category: CATEGORIA_BLUMON_HUERFANO,
          key: llaveDeBlumonHuerfano(e.id),
          venueId: e.venue_id,
          amount: montoDelAviso(p.amount),
          expectedState: {
            motivo: 'Blumon avisó un cargo aprobado que no tiene cobro en Avoqado: buscar la venta y registrarla, o devolver el cargo',
          },
          observedState: {
            eventLogId: e.id,
            recibido: new Date(e.recibido).toISOString(),
            amount: texto('amount'),
            serialNumber: texto('serialNumber'),
            authorizationCode: texto('authorizationCode'),
            reference: texto('reference'),
            operationNumber: texto('operationNumber'),
            dateTransaction: texto('dateTransaction'),
            business: texto('business'),
          } as Prisma.InputJsonValue,
        }
      }),
    )
  })
}

/**
 * Los detectores que abren un caso desde un dato ya guardado. Corren DESPUÉS del paso de casos, cada uno en su transacción corta y
 * en su propio try: uno que falla se reporta (`❌ [Casos de dinero] <nombre>`) y los demás siguen.
 */
const DETECTORES_DE_FUENTES: Array<[clave: string, nombre: string, abrir: () => Promise<number>]> = [
  ['tarjetasTardias', 'tarjetas tardías', abrirCasosDeTarjetasTardias],
  ['aprobadosTardios', 'aprobados tardíos', abrirCasosDeAprobadosTardios],
  ['blumonSinAviso', 'cobros de Blumon sin aviso', abrirCasosDeCobrosBlumonSinAviso],
  ['blumonHuerfanos', 'avisos de Blumon sin cobro', abrirCasosDeAvisosBlumonHuerfanos],
  // hz:cf0cb7d8:D5: la devolución de depósito que Stripe rechazó (su propia transacción corta, en depositosRechazados.ts).
  ['depositosRechazados', 'depósitos rechazados', () => abrirCasosDeDepositosRechazados()],
  // hz:cf0cb7d8:D4 (dirección «B»): el cobro en una sucursal con las ventas apagadas, desde su aviso de la bitácora.
  ['cobrosEnSucursalSinVentas', 'cobros en sucursal sin ventas', () => abrirCasosDeCobrosEnSucursalSinVentas()],
  // hz:fa9494ad:D14: la cuenta viva de una reserva con anticipo pagado en línea que no lo trae aplicado (línea 2 de la regla).
  ['anticiposSinAplicar', 'anticipos sin aplicar', () => abrirCasosDeAnticiposSinAplicar()],
  // hz:0e9fdf20:D1: después del anterior, que gana si es el mismo dinero (anticiposSinRespuesta.ts; también cierra los suyos).
  ['anticiposSinRespuesta', 'anticipos sin respuesta', () => abrirCasosDeAnticiposSinRespuesta()],
  // Planes libres C2: el abono SPEI comprobado que lleva más de 24 h sin destino (su transacción corta, en abonosSinAplicar.ts).
  ['abonosSinAplicar', 'abonos SPEI sin aplicar', () => abrirCasosDeAbonosSinAplicar()],
  // hz:575c6f3a:D1: dinero, clases o una cuenta por cobrar que llegó a una ficha ya eliminada (clientesEliminadosConDinero.ts).
  ['clientesEliminadosConDinero', 'clientes eliminados con dinero', () => abrirCasosDeClientesEliminadosConDinero()],
  // hz:be9ff982:D1: el pedido pagado «al llegar» que venció sin llegada y nadie resolvió (su transacción corta, en pagadosSinLlegada.ts).
  ['pagadosSinLlegada', 'pagados sin llegada', () => abrirCasosDePagadosSinLlegada()],
  // hz:dbbb9a75:D5: la terminal registró un reembolso y esa compra ya tenía otro por otro medio (dobleDevolucion.ts).
  ['doblesDevoluciones', 'dobles devoluciones con la terminal', () => abrirCasosDeDoblesDevoluciones()],
  // hz:15ec4b14:D11: la tarjeta que la caja no supo si pasó y el otro cobro de esa venta entraron los dos (ventaCobradaDosVeces.ts).
  ['ventasCobradasDosVeces', 'ventas cobradas dos veces', () => abrirCasosDeVentasCobradasDosVeces()],
]

const mensaje = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * Un detector dentro de la transacción del paso de casos, en su propio punto de guardado: si falla, se deshace sólo lo suyo,
 * se reporta (`❌ [Casos de dinero] <detector>`) y los demás siguen.
 */
async function aislado(tx: Prisma.TransactionClient, detector: string, paso: () => Promise<void>): Promise<void> {
  await tx.$executeRawUnsafe('SAVEPOINT caso_de_dinero')
  try {
    await paso()
    await tx.$executeRawUnsafe('RELEASE SAVEPOINT caso_de_dinero')
  } catch (err) {
    await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT caso_de_dinero')
    logger.error(`❌ [Casos de dinero] ${detector}`, { error: mensaje(err) })
  }
}

/**
 * El paso de casos de la corrida de 6 h: lo que encontró el vigilante y el lote general de vencidos van en UNA transacción con el
 * candado de los casos. Si otra corrida lo tiene, ésta no abre ni escala nada (lo está haciendo la otra) y lo dice en una línea; las
 * alertas no dependen de esto. Después de confirmarla, y sólo si tuvo el candado, siguen los «Paquete sin respaldo» vencidos (una
 * transacción por caso, con su cuenta primero) y los detectores de fuentes (una transacción corta cada uno). Cada paso va aislado:
 * uno que falla no frena a los demás.
 * Recibe lo que ya leyó el vigilante (o su error; `undefined` si la revisión entera falló y ya se reportó). Devuelve cuántos
 * casos abrió cada detector.
 */
export async function abrirCasosPorDetectores(vigilante: CandidatoDelVigilante[] | Error | undefined): Promise<Record<string, number>> {
  if (vigilante instanceof Error) logger.error('❌ [Casos de dinero] vigilante', { error: vigilante.message })
  let conCandado = false
  const porDetector = await prisma.$transaction(
    async tx => {
      const porDetector: Record<string, number> = {}
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${LIMITE_DEL_PASO_DE_CASOS_MS}`)
      const [candado] = await tx.$queryRawUnsafe<Array<{ ok: boolean }>>(`SELECT pg_try_advisory_xact_lock(${CANDADO_DE_LOS_CASOS}) AS ok`)
      if (!candado?.ok) {
        logger.info('💰 [Casos de dinero] otra corrida los está abriendo; ésta no abre ni escala casos')
        return porDetector
      }
      conCandado = true
      if (Array.isArray(vigilante)) {
        await aislado(tx, 'vigilante', async () => {
          porDetector.vigilante = (await abrirCasosDelVigilante(vigilante, tx)).abiertos
        })
      }
      await aislado(tx, 'vencidos', async () => {
        await escalarCasosVencidos(tx)
      })
      return porDetector
    },
    { timeout: 60_000, maxWait: 10_000 },
  )
  if (conCandado) {
    // hz:433063d4:D18: fuera de la transacción de arriba, porque cada caso toma antes su cuenta.
    try {
      await revisarCasosVencidosDelPaquete()
    } catch (err) {
      logger.error('❌ [Casos de dinero] paquetes sin respaldo vencidos', { error: mensaje(err) })
    }
    // Las fuentes van DESPUÉS y cada una en su transacción corta: nunca retrasan ni revierten lo de arriba (Codex r5 #3).
    for (const [clave, nombre, abrir] of DETECTORES_DE_FUENTES) {
      try {
        porDetector[clave] = await abrir()
      } catch (err) {
        logger.error(`❌ [Casos de dinero] ${nombre}`, { error: mensaje(err) })
      }
    }
  }
  return porDetector
}
