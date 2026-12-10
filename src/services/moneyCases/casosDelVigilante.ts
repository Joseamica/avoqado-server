// services/moneyCases/casosDelVigilante.ts
// No es un job: lo llama el vigilante (`jobs/money-integrity-watchdog.job.ts`) después de su lectura con reintento, y sus
// escrituras van en transacciones, que la regla de los crons dice NO envolver en reintento.

import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { abrirCasos, type CasoNuevo } from './abrirCasos'
import { BLUMON_WEBHOOK_ERROR_REASONS, resolveBlumonScope } from '../tpv/blumon-webhook.service'
import {
  ACCION_TARJETA_CONFIRMADA_TARDE,
  casoDeTarjetaTardia,
  llaveDelCasoDeTarjetaTardia,
  type DatosDeTarjetaTardia,
} from '../shared/avisoDeTarjetaTardia'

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

/** Las reglas que el vigilante apaga cuando la orden tiene una devolución (REFUND): SOBREPAGO y PROPINA NO CUADRA. */
const EXCLUYEN_DEVOLUCIONES = new Set([CATEGORIA_SOBREPAGO, 'WATCHDOG_TIP_MISMATCH'])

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
  const alDia = candidatos.filter(c => c.caso_abierto)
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
    // Codex r4 R4-1: la evidencia de la foto debe seguir siendo la vigente. Si entró un cobro después (y otra corrida ya pudo abrir
    // y cerrar su caso), insertar la foto vieja presentaría otra vez dinero ya atendido: se salta y la siguiente corrida decide.
    // Codex r5 #3 / r6: en SOBREPAGO y PROPINA, también si la orden ya tiene una devolución (REFUND): el vigilante las deja fuera
    // en esas dos reglas. Las demás reglas siguen valiendo con una devolución parcial.
    const vigentes = await db.$queryRawUnsafe<Array<{ order_id: string; ultimo_cobro: string; reembolsada: boolean }>>(
      `SELECT o.id AS order_id, ${ultimoCobroSql('o.id')} AS ultimo_cobro,
              EXISTS (SELECT 1 FROM "Payment" r WHERE r."orderId" = o.id AND r.type = 'REFUND') AS reembolsada
       FROM unnest($1::text[]) AS o(id)`,
      [...new Set(nuevos.map(c => c.order_id))],
    )
    const vigente = new Map(vigentes.map(v => [v.order_id, v]))
    nuevos = nuevos.filter(c => {
      const v = vigente.get(c.order_id)
      return !!v && v.ultimo_cobro === c.ultimo_cobro && !(v.reembolsada && EXCLUYEN_DEVOLUCIONES.has(c.category))
    })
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
 * Aprobado tardío de la terminal (hz:cf0cb7d8:D1): el banco aprobó un cobro POS → TPV que ya se había dado por no cobrado. La rama
 * ganadora de `closeRowFromPaymentTx` (terminal-payment.service.ts) deja UNA bitácora por reapertura, dentro de la transacción del
 * cobro, y el dueño recibe su aviso al momento (`avisarAprobadoTardio`). El caso NO se escribe en esa transacción (Codex r2 #1 de la
 * bandeja: si fallara, desharía el registro de un cobro que el banco ya hizo): nace aquí, desde la bitácora guardada.
 */
export const ACCION_APROBADO_TARDIO = 'TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW'
export const CATEGORIA_APROBADO_TARDIO = 'CARD_APPROVED_LATE'
export const llaveDelAprobadoTardio = (paymentId: string) => `aprobado-tardio:${paymentId}`

export async function abrirCasosDeAprobadosTardios(): Promise<number> {
  return enTransaccionCorta(async db => {
    const sinCaso = await db.$queryRawUnsafe<
      Array<{ payment_id: string; venue_id: string | null; monto: string | null; data: Record<string, unknown> }>
    >(
      `SELECT a.data->>'paymentId' AS payment_id, a."venueId" AS venue_id,
              (p.amount + COALESCE(p."tipAmount", 0))::text AS monto, a.data
       FROM "ActivityLog" a
       LEFT JOIN "Payment" p ON p.id = a.data->>'paymentId' AND p."venueId" = a."venueId"
       WHERE a."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => $1::int)
         AND a.action = $2 AND a.data->>'paymentId' IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = $3 || (a.data->>'paymentId') AND m.category = $4)
       ORDER BY a."createdAt", a.id
       LIMIT ${CASOS_POR_CORRIDA}`,
      DIAS_DE_LOS_DETECTORES,
      ACCION_APROBADO_TARDIO,
      llaveDelAprobadoTardio(''),
      CATEGORIA_APROBADO_TARDIO,
    )
    return abrirCasos(
      db,
      sinCaso.map(a => ({
        category: CATEGORIA_APROBADO_TARDIO,
        key: llaveDelAprobadoTardio(a.payment_id),
        venueId: a.venue_id,
        amount: a.monto,
        expectedState: {
          orderId: (a.data.orderId as string | null) ?? null,
          motivo:
            'El banco aprobó tarde un cobro que se había dado por no cobrado: revisar si el cliente pagó otra vez y, si sí, devolverle uno',
        },
        observedState: { ...a.data, monto: a.monto } as Prisma.InputJsonValue,
      })),
    )
  })
}

/**
 * Cobro con tarjeta de Blumon TPV sin el aviso de Blumon (hz:cf0cb7d8:D3). `BlumonPaymentAuditJob.runOnce` lo grita cada 10 min y
 * lo sella para no repetir. Este detector abre el caso de:
 *  - todo cobro que la alarma ya selló (aunque su comercio ya no mande avisos: Codex r1 #3 de D1/D3), y
 *  - todo cobro sin aviso de un comercio que YA mandaba avisos cuando se cobró (desde su primer aviso de los últimos 30 días), sin
 *    esperar el sello: un caso que no nació o que salió de la ventana de 48 h de la alarma nace en la siguiente corrida (Codex r1 #6
 *    y r2 #6 de la bandeja). Lo cobrado ANTES de que el comercio empezara a mandar avisos no es anomalía (Codex r1 #2 de D1/D3).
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
        serial: string
      }>
    >(
      `WITH con_avisos AS (
         SELECT e.payload->>'serialNumber' AS serial, min(e."createdAt") AS desde
         FROM "ProviderEventLog" e
         WHERE e."eventId" LIKE 'blumon-tpv-%' AND e."createdAt" > (now() AT TIME ZONE 'utc') - interval '30 days'
         GROUP BY 1
       )
       SELECT p.id AS payment_id, p."venueId" AS venue_id, (p.amount + COALESCE(p."tipAmount", 0))::text AS monto,
              p."orderId" AS order_id, p."authorizationNumber" AS autorizacion, p."createdAt" AS registrado,
              ma."blumonSerialNumber" AS serial
       FROM "Payment" p
       JOIN "MerchantAccount" ma ON ma.id = p."merchantAccountId"
       LEFT JOIN con_avisos s ON s.serial = ma."blumonSerialNumber"
       WHERE p.method IN ('CREDIT_CARD', 'DEBIT_CARD') AND p.status = 'COMPLETED' AND p.source = 'TPV'
         AND ma."blumonSerialNumber" IS NOT NULL
         AND (p."createdAt" >= s.desde OR (p."processorData"->>'webhookAuditAlertedAt') IS NOT NULL)
         AND (p.type IS NULL OR p.type <> 'REFUND')
         AND p."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => $1::int)
         AND p."createdAt" < (now() AT TIME ZONE 'utc') - interval '30 minutes'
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
          serial: p.serial,
        },
      })),
    )
  })
}

/**
 * Aviso de Blumon TPV de un cargo aprobado sin cobro en Avoqado (hz:cf0cb7d8:D3): la conciliación lo marca `ERROR/ORPHANED` a las
 * 24 h (`markOrphaned`). Monto = el del aviso, en pesos (con propina); si no es un importe que quepa en la columna, sin monto (Codex
 * r1 #5: uno malo no debe tumbar el lote). Si el aviso no trae sucursal (serial virtual: no tiene terminal), se resuelve por la
 * afiliación con `resolveBlumonScope` y se usa sólo si es UNA (Codex r2 #2 de la bandeja); si la afiliación sólo está en la
 * configuración de la ORGANIZACIÓN (la TPV la hereda) y ésta tiene una sola sucursal, ésa (Codex r1 #4). Si no, queda sin negocio.
 * No se guardan los datos de la tarjeta (últimos 4, tarjetahabiente). Todo, lecturas y alta, dentro de la transacción con tope.
 */
export const CATEGORIA_BLUMON_HUERFANO = 'BLUMON_CHARGE_WITHOUT_PAYMENT'
export const llaveDeBlumonHuerfano = (eventLogId: string) => `blumon-huerfano:${eventLogId}`

// ponytail: tope de 100 por corrida (no 1,000) porque cada uno puede leer su sucursal dentro de la transacción de 25 s; hoy hay
// 0 en 90 días (medido el 10-dic). Si algún día se juntan más, salen en las corridas siguientes.
export const HUERFANOS_POR_CORRIDA = 100

/** Importe del aviso en pesos, si cabe en `Decimal(12,2)`; si no (texto raro, lista, notación científica), nulo. */
export function montoDelAviso(valor: unknown): string | null {
  const texto = typeof valor === 'string' ? valor.trim() : typeof valor === 'number' ? String(valor) : ''
  return /^\d{1,10}(\.\d{1,2})?$/.test(texto) ? texto : null
}

async function sucursalDelSerial(db: Prisma.TransactionClient, serial: string): Promise<string | null> {
  const { venueIds, merchantAccountId } = await resolveBlumonScope(serial, db)
  if (venueIds.length > 0 || !merchantAccountId) return venueIds.length === 1 ? venueIds[0] : null
  const deLaOrganizacion = await db.venue.findMany({
    where: {
      organization: {
        organizationPaymentConfig: {
          OR: [
            { primaryAccountId: merchantAccountId },
            { secondaryAccountId: merchantAccountId },
            { tertiaryAccountId: merchantAccountId },
          ],
        },
      },
    },
    select: { id: true },
    take: 2,
  })
  return deLaOrganizacion.length === 1 ? deLaOrganizacion[0].id : null
}

export async function abrirCasosDeAvisosBlumonHuerfanos(): Promise<number> {
  return enTransaccionCorta(async db => {
    const sinCaso = await db.$queryRawUnsafe<
      Array<{ id: string; venue_id: string | null; recibido: Date; payload: Record<string, unknown> | null }>
    >(
      `SELECT e.id, e."venueId" AS venue_id, e."createdAt" AS recibido, e.payload
       FROM "ProviderEventLog" e
       WHERE e.status = 'ERROR' AND e."errorReason" = $2 AND e."eventId" LIKE 'blumon-tpv-%'
         AND e."createdAt" >= (now() AT TIME ZONE 'utc') - make_interval(days => $1::int)
         AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = $3 || e.id AND m.category = $4)
       ORDER BY e."createdAt", e.id
       LIMIT ${HUERFANOS_POR_CORRIDA}`,
      DIAS_DE_LOS_DETECTORES,
      BLUMON_WEBHOOK_ERROR_REASONS.ORPHANED,
      llaveDeBlumonHuerfano(''),
      CATEGORIA_BLUMON_HUERFANO,
    )
    const casos: CasoNuevo[] = []
    // En serie: casi nunca hay más de uno y así no se dispara una ráfaga de lecturas.
    for (const e of sinCaso) {
      const p = e.payload ?? {}
      const serial = typeof p.serialNumber === 'string' ? p.serialNumber : null
      const texto = (campo: string) => (typeof p[campo] === 'string' || typeof p[campo] === 'number' ? p[campo] : null)
      casos.push({
        category: CATEGORIA_BLUMON_HUERFANO,
        key: llaveDeBlumonHuerfano(e.id),
        venueId: e.venue_id ?? (serial ? await sucursalDelSerial(db, serial) : null),
        amount: montoDelAviso(p.amount),
        expectedState: {
          motivo: 'Blumon avisó un cargo aprobado que no tiene cobro en Avoqado: buscar la venta y registrarla, o devolver el cargo',
        },
        observedState: {
          eventLogId: e.id,
          recibido: new Date(e.recibido).toISOString(),
          amount: texto('amount'),
          serialNumber: serial,
          authorizationCode: texto('authorizationCode'),
          reference: texto('reference'),
          operationNumber: texto('operationNumber'),
          dateTransaction: texto('dateTransaction'),
          business: texto('business'),
        } as Prisma.InputJsonValue,
      })
    }
    return abrirCasos(db, casos)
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
 * Los detectores de la corrida de 6 h y el escalado de vencidos, en UNA transacción con el candado de los casos. Si otra
 * corrida lo tiene, ésta no abre ni escala nada (lo está haciendo la otra) y lo dice en una línea; las alertas no dependen de
 * esto. Cada detector va aislado: uno que falla no frena a los demás.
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
  // Las fuentes van DESPUÉS y cada una en su transacción corta: nunca retrasan ni revierten lo de arriba (Codex r5 #3).
  if (conCandado) {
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
