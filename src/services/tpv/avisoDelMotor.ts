/**
 * Los avisos de Blumon de las ventas del MOTOR (SDK propio, folio de 32 hex), en la vuelta de 30 s del job de conciliación
 * (`blumon-webhook-reconciliation.job.ts`). Tres pasos sobre los avisos de venta aprobados de los últimos 30 días:
 *
 * 1. LIGAR cada aviso con el `Payment` de su folio. Sólo se liga aquí: el emparejador del SDK también busca por autorización, importe
 *    y marca, y con eso el aviso de un cobro se llevaba el pago de otro folio (r3-3).
 * 2. ABRIR, a los 30 min, UN caso en «Casos de dinero» por cada aviso que nada explica, con su alarma `🚨 [Motor]`. Al negocio no se
 *    le avisa: el caso lo atiende Avoqado.
 * 3. CERRAR ese caso cuando llega un pago que cuadra o consta el reverso, aunque pasen días; nunca sobre lo que ya cerró una persona.
 *
 * Las definiciones viven sólo en `avisosDelMotorSql`. Pago acreditado: exactamente UN `Payment` COMPLETED, no reembolso, con ese
 * folio y sin otra operación (un `10`, aprobado en parte, nunca lo tiene); con él se liga. Pago que cuadra: el acreditado cuyo
 * importe + propina es, al centavo, lo que cobró Blumon; al abrir y al cerrar sólo ése explica el cobro. Con otro importe, el aviso
 * se liga y su caso queda abierto diciendo los dos. Reverso acreditado: el que la terminal reportó confirmado, o uno de Blumon
 * aprobado de esa misma operación.
 *
 * El segundo aviso de un folio (Blumon aprobó dos veces) siempre abre caso y sólo lo cierra una persona: un pago o un reverso no
 * dice cuál de las dos operaciones explica (r3-6).
 *
 * Del folio, en las líneas `[Motor]` del log sólo sus 4 últimos. Sin tool del MCP: es plomería; la bandeja vive en SUPERADMIN.
 */
import { EventStatus, Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { getVenueName } from '../../observability/venueNames'
import { utcTs } from '../../utils/sqlDates'
import { PATRON_SQL_TRIM_COMO_JS } from '../../utils/terminalSerial'
import { retry, shouldRetryDbConnectionError } from '../../utils/retry'
import {
  AVISO_DEL_MOTOR_SQL,
  BLUMON_WEBHOOK_ERROR_REASONS,
  escribirEnlaceDelAviso,
  REVERSAL_OPERATION_TYPES,
  type BlumonWebhookPayload,
} from './blumon-webhook.service'
import { abrirCasos, type CasoNuevo } from '../moneyCases/abrirCasos'
import { CATEGORIA_BLUMON_HUERFANO, llaveDeBlumonHuerfano, montoDelAviso } from '../moneyCases/casosDelVigilante'

const MIN = 60_000

const cola = (folio: string) => '…' + folio.slice(-4)

/** Un reverso de Blumon APROBADO de la misma operación (lleva su `(operationNumber, reference)`); uno rechazado no cuenta. */
const reversoDeBlumon = (eventIdDeLaVenta: Prisma.Sql, ref: Prisma.Sql, op: Prisma.Sql) =>
  Prisma.sql`EXISTS (SELECT 1 FROM "ProviderEventLog" v WHERE v."provider" = 'PAYMENT_PROCESSOR'
    AND v."eventId" IN (${Prisma.join(
      REVERSAL_OPERATION_TYPES.map(t => Prisma.sql`${`blumon-tpv-reversal-${t.toLowerCase()}-`}::text || substr(${eventIdDeLaVenta}, 12)`),
    )})
    AND v."payload"->>'codeResponse' = '00' AND v."payload"->>'reference' = ${ref}
    AND v."payload"->>'operationNumber' IS NOT DISTINCT FROM ${op})`

const DIA_MS = 24 * 60 * MIN
const VENTANA_MS = 30 * DIA_MS
/** Lo que se le da al pago o al reverso para llegar antes de abrir el caso. */
const ESPERA_DEL_CASO_MS = 30 * MIN

/** ÚNICA definición de «pago acreditado» (`pagoId`; `registrado` = su importe + propina), «pago que cuadra» (`cuadra`) y «reverso
 *  acreditado» (`reversado`); la usan los tres pasos. El importe del aviso es texto: se convierte sólo si es un número limpio, con la
 *  regla de `montoDelAviso`, y si no lo es no cuadra (un «1,234.50» sin ese `CASE` tumbaría la consulta entera, en cada vuelta).
 *  Adentro lee un día más, para reconocer al segundo aviso de un folio al abrir su caso; desde ahí lo recuerda el caso
 *  (`observedState.repetido`). */
const avisosDelMotorSql = (ahora: Date): Prisma.Sql => Prisma.sql`avisos AS (
  SELECT a0.*, CASE WHEN p.n = 1 THEN p.id END AS "pagoId", COALESCE(p.n, 0) AS pagos, CASE WHEN p.n = 1 THEN p.total END AS registrado,
    COALESCE(CASE WHEN p.n = 1 AND a0.importe ~ '^[0-9]{1,10}([.][0-9]{1,2})?$' THEN a0.importe::numeric = p.total END, false) AS cuadra,
    r."venueId" AS "reporteVenueId", COALESCE(NULLIF(btrim(r."payload"->>'codigo'), ''), r."payload"->>'descripcion') AS reporte,
    (COALESCE(r."payload"->>'estado' = 'reversed', false)
      OR ${reversoDeBlumon(Prisma.sql`a0."eventId"`, Prisma.sql`a0.folio`, Prisma.sql`a0.operacion`)}) AS reversado
  FROM (
    SELECT e."id", e."eventId", e."createdAt", e."venueId" AS estampada, e."paymentId", e."payload",
      e."payload"->>'reference' AS folio, e."payload"->>'operationNumber' AS operacion,
      COALESCE(e."payload"->>'codeResponse', '') AS codigo,
      regexp_replace(COALESCE(e."payload"->>'amount', ''), ${PATRON_SQL_TRIM_COMO_JS}, '', 'g') AS importe,
      row_number() OVER w > 1 AS repetido, lag(e."payload"->>'operationNumber') OVER w AS "operacionAnterior"
    FROM "ProviderEventLog" e
    WHERE ${Prisma.raw(AVISO_DEL_MOTOR_SQL)} AND e."createdAt" >= ${utcTs(new Date(ahora.getTime() - VENTANA_MS - DIA_MS))}
      AND COALESCE(e."payload"->>'codeResponse', '') IN ('', '00', '10')
    WINDOW w AS (PARTITION BY e."payload"->>'reference' ORDER BY e."createdAt", e."id")
  ) a0
  LEFT JOIN "ProviderEventLog" r ON r."provider" = 'PAYMENT_PROCESSOR' AND r."eventId" = 'motor-reverso-' || a0.folio
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS n, min(c."id") AS id, sum(c."amount" + c."tipAmount") AS total FROM "Payment" c
    WHERE c."referenceNumber" = a0.folio AND c."status" = 'COMPLETED' AND c."type" IS DISTINCT FROM 'REFUND'
      AND (a0.operacion IS NULL OR c."processorData"->>'blumonOperationNumber' IS NULL
        OR c."processorData"->>'blumonOperationNumber' = a0.operacion)
  ) p ON a0.codigo <> '10'
  WHERE a0."createdAt" >= ${utcTs(new Date(ahora.getTime() - VENTANA_MS))}
)`

/** Todo motivo termina con lo que sigue. */
const LO_QUE_SIGUE = '; confirma en el portal de Blumon y revisa que siga abierto antes de hablar con el negocio.'
/** El pago de su folio está por otro importe: los dos, el de Blumon tal como vino. */
const porOtroImporte = (deBlumon: unknown, registrado: Prisma.Decimal) =>
  `Blumon cobró $${deBlumon ?? '?'} y en Avoqado quedó registrado por $${registrado.toFixed(2)}`

/** Liga cada aviso, en el estado que esté, con el pago de su folio: sello del pago y enlace del aviso, en UNA transacción por aviso.
 *  Si el pago no cuadra, ahí mismo corrige el motivo de su caso. */
async function ligarAvisosDelMotor(ahora: Date): Promise<number> {
  const porLigar =
    (await retry(
      () => prisma.$queryRaw<
        { id: string; folio: string; payload: Prisma.JsonValue; cuadra: boolean; registrado: Prisma.Decimal; pagoId: string }[]
      >`
        WITH ${avisosDelMotorSql(ahora)}
        SELECT a."id", a.folio, a."payload", a.cuadra, a.registrado, a."pagoId" FROM avisos a
        WHERE a."paymentId" IS NULL AND a."pagoId" IS NOT NULL
        ORDER BY a."createdAt", a."id" LIMIT 50`,
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'motor.ligar' },
    )) ?? []
  let ligados = 0
  for (const a of porLigar) {
    const payload = a.payload as unknown as BlumonWebhookPayload
    try {
      ligados += await prisma.$transaction(async tx => {
        const pago = await tx.payment.findUniqueOrThrow({
          where: { id: a.pagoId },
          select: {
            id: true,
            amount: true,
            tipAmount: true,
            order: { select: { venueId: true, venue: { select: { name: true, status: true } } } },
          },
        })
        const r = await escribirEnlaceDelAviso(tx, pago, payload, 'motor-' + a.id.slice(-8))
        if (r.action === 'NOT_FOUND') return 0 // el pago tomó otra operación en ese instante: ya no es el de este aviso
        const cuadra = r.action === 'MATCHED'
        const { count } = await tx.providerEventLog.updateMany({
          where: { id: a.id, paymentId: null },
          data: {
            paymentId: pago.id,
            processedAt: new Date(),
            status: cuadra ? EventStatus.PROCESSED : EventStatus.ERROR,
            errorReason: cuadra ? null : BLUMON_WEBHOOK_ERROR_REASONS.AMOUNT_MISMATCH,
          },
        })
        // Un caso que ya estaba abierto dice «no está en Avoqado», y ya no es cierto. El de un folio repetido conserva su motivo.
        if (count > 0 && !a.cuadra) {
          const expectedState = JSON.stringify({ motivo: porOtroImporte(payload.amount, a.registrado) + LO_QUE_SIGUE })
          await tx.$executeRaw`
            UPDATE "MoneyAnomaly" SET "expectedState" = ${expectedState}::jsonb
            WHERE "category" = ${CATEGORIA_BLUMON_HUERFANO} AND "stripeEventId" = ${llaveDeBlumonHuerfano(a.id)}
              AND "resolvedAt" IS NULL AND "observedState"->>'repetido' IS DISTINCT FROM 'true'`
        }
        return count
      })
    } catch (err) {
      logger.error('❌ [Motor] no se pudo ligar un aviso', {
        eventLogId: a.id,
        reference: cola(a.folio),
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return ligados
}

export type AvisoSinCaso = {
  id: string
  createdAt: Date
  payload: Prisma.JsonValue
  folio: string
  operacion: string | null
  codigo: string
  repetido: boolean
  operacionAnterior: string | null
  pagos: number
  registrado: Prisma.Decimal | null
  reporteVenueId: string | null
  /** Lo que la terminal reportó de su reverso: el código o, si no trae, la descripción. */
  reporte: string | null
  posibles: string | null
}

/** El caso de un aviso que nada explica. Su negocio es SÓLO el que reportó la terminal. En `detalle`, la mejor pista: lo que ella dijo
 *  de su reverso o, sin reporte, las sucursales `posibles`. Nunca lleva datos de la tarjeta, ni una llave `venueId`: la base la copiaría
 *  como negocio del caso. */
export function casoDelAviso(a: AvisoSinCaso): CasoNuevo {
  const p = (a.payload ?? {}) as Record<string, unknown>
  const texto = (campo: string) => (typeof p[campo] === 'string' || typeof p[campo] === 'number' ? p[campo] : null)
  let motivo = 'Blumon aprobó este cobro y no está en Avoqado ni consta su reverso'
  if (a.repetido) {
    const operaciones = `${a.operacionAnterior ?? 'sin número'} y ${a.operacion ?? 'sin número'}`
    motivo = `Blumon aprobó dos veces el mismo folio: revisa las dos (operaciones ${operaciones})`
  } else if (a.pagos >= 2) motivo = `Hay ${a.pagos} pagos registrados con este folio`
  else if (a.codigo === '10') motivo = `Blumon aprobó sólo una parte (Blumon dijo $${texto('amount') ?? '?'}) y no consta su reverso`
  else if (a.registrado) motivo = porOtroImporte(texto('amount'), a.registrado)
  return {
    category: CATEGORIA_BLUMON_HUERFANO,
    key: llaveDeBlumonHuerfano(a.id),
    venueId: a.reporteVenueId,
    amount: a.codigo === '10' ? null : montoDelAviso(p.amount),
    expectedState: { motivo: motivo + LO_QUE_SIGUE },
    observedState: {
      eventLogId: a.id,
      recibido: a.createdAt.toISOString(),
      amount: texto('amount'),
      serialNumber: texto('serialNumber'),
      authorizationCode: texto('authorizationCode'),
      reference: texto('reference'),
      operationNumber: texto('operationNumber'),
      dateTransaction: texto('dateTransaction'),
      business: texto('business'),
      codeResponse: texto('codeResponse'),
      // El segundo aviso de un folio es de una persona: con esta marca el sistema nunca cierra su caso.
      ...(a.repetido ? { repetido: true } : {}),
      detalle: a.reporte ? `Reverso de la terminal: ${a.reporte}` : `Sucursales posibles: ${a.posibles ?? 'ninguna conocida'}`,
    } as Prisma.InputJsonValue,
  }
}

/** Abre UN caso por cada aviso aprobado que a los 30 min nada explica (sin pago que cuadre ni reverso, o el segundo del mismo folio). */
async function abrirCasosDelMotor(ahora: Date): Promise<number> {
  const sinCaso =
    (await retry(
      () => prisma.$queryRaw<AvisoSinCaso[]>`
        WITH ${avisosDelMotorSql(ahora)},
        vencidos AS (
          SELECT a.*,
            regexp_replace(regexp_replace(COALESCE(a."payload"->>'serialNumber', ''), ${PATRON_SQL_TRIM_COMO_JS}, '', 'g'), '^AVQD-', '') AS serial
          FROM avisos a
          WHERE a."createdAt" <= ${utcTs(new Date(ahora.getTime() - ESPERA_DEL_CASO_MS))}
            AND (a.repetido OR (NOT a.cuadra AND NOT a.reversado))
            AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m
              WHERE m."stripeEventId" = ${llaveDeBlumonHuerfano('')}::text || a."id" AND m."category" = ${CATEGORIA_BLUMON_HUERFANO})
          ORDER BY a."createdAt", a."id" LIMIT 50
        )
        SELECT x."id", x."createdAt", x."payload", x.folio, x.operacion, x.codigo, x.repetido, x."operacionAnterior", x.pagos,
          x.registrado, x."reporteVenueId", x.reporte,
          (SELECT string_agg(s."name" || ' (' || s."id" || ')', ', ' ORDER BY s."name", s."id") FROM "Venue" s
           WHERE s."id" IN (
             SELECT x.estampada
             UNION ALL
             SELECT c."venueId" FROM "MerchantAccount" ma
             JOIN "VenuePaymentConfig" c ON ma."id" IN (c."primaryAccountId", c."secondaryAccountId", c."tertiaryAccountId")
             WHERE x.serial <> '' AND ma."blumonSerialNumber" = x.serial
             UNION ALL
             SELECT t."venueId" FROM "MerchantAccount" ma JOIN "Terminal" t ON ma."id" = ANY(t."assignedMerchantIds")
             WHERE x.serial <> '' AND ma."blumonSerialNumber" = x.serial)) AS posibles
        FROM vencidos x ORDER BY x."createdAt", x."id"`,
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'motor.abrir' },
    )) ?? []
  let abiertos = 0
  for (const a of sinCaso) {
    try {
      if ((await abrirCasos(prisma, [casoDelAviso(a)])) === 0) continue // otra vuelta lo abrió en ese instante
      abiertos++
      logger.error('🚨 [Motor] caso abierto en «Casos de dinero»: confirmar en el portal de Blumon', {
        eventLogId: a.id,
        reference: cola(a.folio),
        operationNumber: a.operacion,
        codeResponse: a.codigo,
        amount: (a.payload as { amount?: unknown }).amount,
        venueId: a.reporteVenueId,
        venueName: getVenueName(a.reporteVenueId),
        repetido: a.repetido,
      })
    } catch (err) {
      logger.error('❌ [Motor] no se pudo abrir un caso', {
        eventLogId: a.id,
        reference: cola(a.folio),
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return abiertos
}

/** Cierra el caso cuyo aviso ya tiene un pago que cuadra o su reverso (si constan los dos, gana el pago); el del segundo aviso de un
 *  folio, nunca. Va en UNA sentencia: si una persona lo está cerrando, espera su fila y Postgres vuelve a evaluar `resolvedAt IS NULL`. */
async function cerrarCasosDelMotor(ahora: Date): Promise<number> {
  const cerrados =
    (await retry(
      () => prisma.$queryRaw<{ id: string }[]>`
        WITH ${avisosDelMotorSql(ahora)}
        UPDATE "MoneyAnomaly" m
        SET "resolvedAt" = ${utcTs(ahora)}, "resolvedBy" = 'SYSTEM',
          "resolutionKind" = CASE WHEN a.cuadra THEN 'EXPLICADO' ELSE 'DEVUELTO' END,
          "resolution" = CASE WHEN a.cuadra THEN 'El pago ya quedó registrado en Avoqado.'
            ELSE 'Consta el reverso: el cargo se le devolvió al cliente.' END
        FROM avisos a
        WHERE m."category" = ${CATEGORIA_BLUMON_HUERFANO} AND m."resolvedAt" IS NULL
          AND m."stripeEventId" = ${llaveDeBlumonHuerfano('')}::text || a."id"
          AND m."observedState"->>'repetido' IS DISTINCT FROM 'true' AND (a.cuadra OR a.reversado)
        RETURNING m."id"`,
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'motor.cerrar' },
    )) ?? []
  return cerrados.length
}

/** Una vuelta de los avisos de venta del motor. Cada paso va en su `try`: uno que truena no detiene a los demás. */
export async function conciliarAvisosDelMotor(ahora = new Date()): Promise<{ ligados: number; abiertos: number; cerrados: number }> {
  const resultado = { ligados: 0, abiertos: 0, cerrados: 0 }
  try {
    resultado.ligados = await ligarAvisosDelMotor(ahora)
  } catch (err) {
    logger.error('❌ [Motor] falló el paso de ligar', { error: err instanceof Error ? err.message : String(err) })
  }
  try {
    resultado.abiertos = await abrirCasosDelMotor(ahora)
  } catch (err) {
    logger.error('❌ [Motor] falló el paso de abrir', { error: err instanceof Error ? err.message : String(err) })
  }
  try {
    resultado.cerrados = await cerrarCasosDelMotor(ahora)
  } catch (err) {
    logger.error('❌ [Motor] falló el paso de cerrar', { error: err instanceof Error ? err.message : String(err) })
  }
  return resultado
}
