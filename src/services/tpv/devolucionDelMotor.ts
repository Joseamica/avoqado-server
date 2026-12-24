/**
 * Devoluciones con tarjeta del MOTOR (SDK propio) que no quedaron registradas, en la vuelta de 30 s de sus avisos (hz:4583764e:D4, D-8).
 *
 * La terminal registra cada devolución que Blumon le confirma (su cola la manda aunque la app muera). Quedan dos huecos, y ninguno se
 * registra solo: Blumon avisó que la tarjeta recibió el dinero y a los 30 min no hay reembolso, o la terminal se quedó sin respuesta y no
 * supo. Cada uno abre UN caso en «Casos de dinero», que una persona coteja en el portal de Blumon.
 *
 * Todo va por el folio de la DEVOLUCIÓN (32 hex): es el que manda la terminal, el que repite el aviso y el `referenceNumber` del reembolso. Otro
 * reembolso de la misma venta con otra referencia (el gerente la devolvió en el panel) NO lo explica: el dinero pudo salir dos veces, y el
 * caso lo dice.
 */
import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { getVenueName } from '../../observability/venueNames'
import { utcTs } from '../../utils/sqlDates'
import { retry, shouldRetryDbConnectionError } from '../../utils/retry'
import { CATEGORIA_DEVOLUCION_SIN_REGISTRAR } from '../exchanges/exchangeTerminalRefund'
import { abrirCasos } from '../moneyCases/abrirCasos'
import { montoDelAviso } from '../moneyCases/casosDelVigilante'

const MIN = 60_000
const VENTANA_MS = 30 * 24 * 60 * MIN
const ESPERA_DEL_CASO_MS = 30 * MIN

/** Prefijo de la llave del caso; le sigue el folio de la devolución. */
const LLAVE = 'devolucion-del-motor:'

const reembolsoDelFolioSql = (folio: Prisma.Sql): Prisma.Sql => Prisma.sql`(SELECT r."id" FROM "Payment" r
  WHERE r."referenceNumber" = ${folio} AND r."type" = 'REFUND' AND r."status" = 'COMPLETED' ORDER BY r."createdAt" LIMIT 1)`

type DevolucionSinRegistro = {
  folio: string
  venueId: string | null
  /** El aviso de Blumon, si llegó; sin él, sólo consta que la terminal no supo. */
  aviso: Prisma.JsonValue
  folioOriginal: string | null
}

/** Abre UN caso por cada devolución del motor que a los 30 min no tiene su reembolso. */
export async function abrirCasosDeDevolucion(ahora: Date): Promise<number> {
  const sinRegistro =
    (await retry(
      () => prisma.$queryRaw<DevolucionSinRegistro[]>`
        SELECT d.folio, COALESCE(max(d.reporta), max(d."venueId")) AS "venueId", max(d."folioOriginal") AS "folioOriginal",
          (array_agg(d."payload" ORDER BY d."createdAt") FILTER (WHERE d."type" = 'CANCELACION'))[1] AS aviso
        FROM (
          SELECT e."type", e."createdAt", e."venueId", e."payload", NULL::text AS reporta, NULL::text AS "folioOriginal",
            e."payload"->>'reference' AS folio
          FROM "ProviderEventLog" e
          WHERE e."provider" = 'PAYMENT_PROCESSOR' AND e."type" = 'CANCELACION' AND e."createdAt" >= ${utcTs(new Date(ahora.getTime() - VENTANA_MS))}
            AND (e."payload"->>'reference') ~ '^[0-9a-f]{32}$' AND e."payload"->>'codeResponse' = '00'
          UNION ALL
          SELECT e."type", e."createdAt", NULL, NULL, e."venueId", e."payload"->>'folioOriginal', e."attemptId"
          FROM "ProviderEventLog" e
          WHERE e."provider" = 'PAYMENT_PROCESSOR' AND e."type" = 'CANCELACION_TERMINAL'
            AND e."createdAt" >= ${utcTs(new Date(ahora.getTime() - VENTANA_MS))} AND e."payload"->>'estado' = 'reverse_unconfirmed'
        ) d
        WHERE NOT EXISTS ${reembolsoDelFolioSql(Prisma.sql`d.folio`)}
          AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."category" = ${CATEGORIA_DEVOLUCION_SIN_REGISTRAR}
            AND (m."stripeEventId" = ${LLAVE}::text || d.folio OR m."observedState"->>'referenceNumber' = d.folio))
        GROUP BY d.folio
        HAVING min(d."createdAt") <= ${utcTs(new Date(ahora.getTime() - ESPERA_DEL_CASO_MS))}
        ORDER BY min(d."createdAt"), d.folio LIMIT 50`,
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'motor.devoluciones.abrir' },
    )) ?? []
  let abiertos = 0
  for (const d of sinRegistro) {
    try {
      if (await abrirCaso(d)) abiertos++
    } catch (err) {
      logger.error('❌ [Motor] no se pudo abrir el caso de una devolución', {
        reference: '…' + d.folio.slice(-4),
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return abiertos
}

async function abrirCaso(d: DevolucionSinRegistro): Promise<boolean> {
  const aviso = (d.aviso ?? null) as Record<string, unknown> | null
  const texto = (campo: string) => (typeof aviso?.[campo] === 'string' || typeof aviso?.[campo] === 'number' ? aviso[campo] : null)
  // La venta: la que dijo la terminal o, sin su reporte, la única del motor en ese negocio con la autorización que Blumon repite en la cancelación.
  const autorizacion = texto('authorizationCode')
  const candidatas =
    d.venueId && (d.folioOriginal || autorizacion)
      ? await prisma.payment.findMany({
          where: {
            venueId: d.venueId,
            type: { not: 'REFUND' },
            ...(d.folioOriginal ? { referenceNumber: d.folioOriginal } : { authorizationNumber: String(autorizacion) }),
          },
          select: { id: true, orderId: true, amount: true, tipAmount: true, processorData: true },
          take: 2,
        })
      : []
  const venta = candidatas.length === 1 ? candidatas[0] : null
  const yaDevuelto = Number((venta?.processorData as Record<string, unknown> | null)?.refundedAmountCents ?? 0) > 0

  let motivo = aviso
    ? 'Blumon avisó que la tarjeta sí recibió esta devolución y en Avoqado no está registrada'
    : 'La terminal no supo si Blumon devolvió este dinero a la tarjeta, y en Avoqado no está registrado'
  if (yaDevuelto) motivo += '; esta venta ya tiene otra devolución registrada: el dinero pudo salir dos veces'
  const nacio = await abrirCasos(prisma, [
    {
      category: CATEGORIA_DEVOLUCION_SIN_REGISTRAR,
      key: LLAVE + d.folio,
      venueId: d.venueId,
      amount: montoDelAviso(aviso?.amount) ?? (venta ? venta.amount.plus(venta.tipAmount) : null),
      expectedState: {
        motivo: motivo + '. Confirma en el portal de Blumon antes de hablar con el negocio.',
        orderId: venta?.orderId ?? null,
      },
      observedState: {
        originalPaymentId: venta?.id ?? null,
        folioOriginal: d.folioOriginal,
        referenceNumber: d.folio,
        authorizationNumber: autorizacion,
        operationNumber: texto('operationNumber'),
        amount: texto('amount'),
        dateTransaction: texto('dateTransaction'),
        serial: texto('serialNumber'),
      } as Prisma.InputJsonValue,
    },
  ])
  if (nacio === 0) return false // otra vuelta lo abrió en ese instante
  logger.error('🚨 [Motor] devolución sin registrar, caso abierto en «Casos de dinero»', {
    reference: '…' + d.folio.slice(-4),
    venueId: d.venueId,
    venueName: getVenueName(d.venueId),
    avisoDeBlumon: aviso !== null,
    yaDevuelto,
  })
  return true
}

/** Cierra el caso cuya devolución ya quedó registrada, aunque pasen días; nunca sobre lo que ya cerró una persona. */
export async function cerrarCasosDeDevolucion(ahora: Date): Promise<number> {
  const cerrados =
    (await retry(
      () => prisma.$queryRaw<{ id: string }[]>`
        UPDATE "MoneyAnomaly" m
        SET "resolvedAt" = ${utcTs(ahora)}, "resolvedBy" = 'SYSTEM', "resolutionKind" = 'EXPLICADO',
          "resolution" = 'La devolución ya quedó registrada en Avoqado (' || ${reembolsoDelFolioSql(Prisma.sql`m."observedState"->>'referenceNumber'`)} || ').'
        WHERE m."category" = ${CATEGORIA_DEVOLUCION_SIN_REGISTRAR} AND m."resolvedAt" IS NULL AND m."stripeEventId" LIKE ${LLAVE + '%'}
          AND EXISTS ${reembolsoDelFolioSql(Prisma.sql`m."observedState"->>'referenceNumber'`)}
        RETURNING m."id"`,
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'motor.devoluciones.cerrar' },
    )) ?? []
  return cerrados.length
}
