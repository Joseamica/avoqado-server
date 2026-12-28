/**
 * Los avisos de Blumon de las ventas del MOTOR (SDK propio, folio de 32 hex), en la vuelta de 30 s del job de conciliación
 * (`blumon-webhook-reconciliation.job.ts`). Cinco pasos sobre los avisos de venta aprobados de los últimos 30 días:
 *
 * 0. REGISTRAR, a los 90 s, el de un cobro de la tablet (su folio está ligado a una solicitud) si nadie lo registró ni consta su reverso:
 *    la terminal se apagó o se quedó sin red con el cobro ya aprobado.
 *    Y DESHACER el que se registró así si su reverso confirmado llega después: se devuelve completo y se le avisa al dueño.
 * 1. LIGAR cada aviso con el `Payment` de su folio. Sólo se liga aquí: el emparejador del SDK también busca por autorización, importe
 *    y marca, y con eso el aviso de un cobro se llevaba el pago de otro folio (r3-3).
 * 2. ABRIR, a los 30 min, UN caso en «Casos de dinero» por cada aviso que nada explica, con su alarma `🚨 [Motor]`. Al negocio no se
 *    le avisa: el caso lo atiende Avoqado. Los de una DEVOLUCIÓN del motor sin registrar, en `devolucionDelMotor.ts`.
 * 3. CERRAR ese caso cuando llega un pago que cuadra o consta el reverso, aunque pasen días; nunca sobre lo que ya cerró una persona.
 *
 * Las definiciones viven sólo en `avisosDelMotorSql` (la del reverso, en `avisoDelMotorSql.ts`, que también usa el cobro remoto). Pago acreditado: exactamente UN `Payment` COMPLETED, no reembolso, con ese
 * folio y sin otra operación (un `10`, aprobado en parte, nunca lo tiene); con él se liga. La operación del aviso es la que guarda
 * el cobro (medido el 14-dic). Pago que cuadra: el acreditado cuyo importe + propina es, al centavo, lo que cobró Blumon; al abrir
 * y al cerrar sólo ése explica el cobro. Con otro importe, el aviso se liga y su caso queda abierto diciendo los dos. Con su reverso
 * confirmado y el pago todavía sin devolver (`cancelado`), el pago no explica nada: Avoqado cuenta un dinero que el cliente no pagó. Reverso
 * acreditado: el que la terminal reportó confirmado, o un `REVERSO` aprobado de Blumon con ese folio; se busca sólo por folio,
 * porque trae un número de operación propio (medido el 22-dic). Una `DEVOLUCION` o una `CANCELACION` no cuentan: pueden ser de una
 * parte, y ninguna de las vistas en producción trae el folio de un cobro registrado; ese caso lo cierra Avoqado.
 *
 * El segundo aviso de un folio (Blumon aprobó dos veces) siempre abre caso y sólo lo cierra una persona: un pago o un reverso no
 * dice cuál de las dos operaciones explica (r3-6).
 *
 * Del folio, en las líneas `[Motor]` del log sólo sus 4 últimos. Sin tool del MCP: es plomería; la bandeja vive en SUPERADMIN.
 */
import { EventStatus, Prisma, TerminalType } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import { getVenueName } from '../../observability/venueNames'
import { conNegocio } from '../demo/candadoDemo'
import { utcTs } from '../../utils/sqlDates'
import { normalizeTerminalSerialNumber, PATRON_SQL_TRIM_COMO_JS } from '../../utils/terminalSerial'
import { retry, shouldRetryDbConnectionError } from '../../utils/retry'
import { AVISO_DEL_MOTOR_SQL, folioReversadoSql } from './avisoDelMotorSql'
import { SOLICITUD_PARA_REGISTRAR, datosDelCobroDeLaSolicitud, ligaDelRecibo } from './cobroDeLaSolicitud'
import { hayDineroConLaLlaveSql } from './evidenciaPositivaSql'
import { sqlPasoPorElBanco } from '../exchanges/exchangeTerminalRefund'
import { getVisibleMerchants } from './merchantRouting.service'
import { BLUMON_WEBHOOK_ERROR_REASONS, escribirEnlaceDelAviso, type BlumonWebhookPayload } from './blumon-webhook.service'
import { abrirCasosDeDevolucion, cerrarCasosDeDevolucion } from './devolucionDelMotor'
import { abrirCasos, type CasoNuevo } from '../moneyCases/abrirCasos'
import { CATEGORIA_BLUMON_HUERFANO, llaveDeBlumonHuerfano, montoDelAviso } from '../moneyCases/casosDelVigilante'

const MIN = 60_000

const cola = (folio: string) => '…' + folio.slice(-4)

const DIA_MS = 24 * 60 * MIN
const VENTANA_MS = 30 * DIA_MS
/** Lo que se le da al pago o al reverso para llegar antes de abrir el caso. */
const ESPERA_DEL_CASO_MS = 30 * MIN
/** Lo que se le da al reverso antes de registrar un aprobado cuya terminal no volvió: el motor deja de mandarlo a los 45 s y Blumon lo hace
 *  solo a los ~60 (medido). */
const ESPERA_DEL_REVERSO_MS = 90_000

/** ÚNICA definición de «pago acreditado» (`pagoId`; `registrado` = su importe + propina), «pago que cuadra» (`cuadra`) y «reverso
 *  acreditado» (`reversado`); la usan los tres pasos. El importe del aviso es texto: se convierte sólo si es un número limpio, con la
 *  regla de `montoDelAviso`, y si no lo es no cuadra (un «1,234.50» sin ese `CASE` tumbaría la consulta entera, en cada vuelta).
 *  Adentro lee un día más, para reconocer al segundo aviso de un folio al abrir su caso; desde ahí lo recuerda el caso
 *  (`observedState.repetido`). */
const avisosDelMotorSql = (ahora: Date): Prisma.Sql => Prisma.sql`avisos AS (
  SELECT a0.*, CASE WHEN p.n = 1 THEN p.id END AS "pagoId", COALESCE(p.n, 0) AS pagos, CASE WHEN p.n = 1 THEN p.total END AS registrado,
    p."venueId" AS "pagoVenueId", v.reversado, p."porDevolver", v.reversado AND COALESCE(p."porDevolver", 0) > 0 AS cancelado,
    COALESCE(CASE WHEN p.n = 1 AND a0.importe ~ '^[0-9]{1,10}([.][0-9]{1,2})?$' THEN a0.importe::numeric = p.total END, false) AS cuadra,
    r."venueId" AS "reporteVenueId", COALESCE(NULLIF(btrim(r."payload"->>'codigo'), ''), r."payload"->>'descripcion') AS reporte
  FROM (
    SELECT e."id", e."createdAt", e."venueId" AS estampada, e."paymentId", e."payload",
      e."payload"->>'reference' AS folio, e."payload"->>'operationNumber' AS operacion,
      COALESCE(e."payload"->>'codeResponse', '') AS codigo,
      regexp_replace(COALESCE(e."payload"->>'amount', ''), ${PATRON_SQL_TRIM_COMO_JS}, '', 'g') AS importe,
      row_number() OVER w > 1 AS repetido, lag(e."payload"->>'operationNumber') OVER w AS "operacionAnterior"
    FROM "ProviderEventLog" e
    WHERE ${Prisma.raw(AVISO_DEL_MOTOR_SQL)} AND e."createdAt" >= ${utcTs(new Date(ahora.getTime() - VENTANA_MS - DIA_MS))}
      AND COALESCE(e."payload"->>'codeResponse', '') IN ('', '00', '10')
    WINDOW w AS (PARTITION BY e."payload"->>'reference' ORDER BY e."createdAt", e."id")
  ) a0
  CROSS JOIN LATERAL (SELECT ${folioReversadoSql(Prisma.sql`a0.folio`)} AS reversado) v
  LEFT JOIN "ProviderEventLog" r ON r."provider" = 'PAYMENT_PROCESSOR' AND r."eventId" = 'motor-reverso-' || a0.folio
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS n, min(c."id") AS id, min(c."venueId") AS "venueId", sum(c."amount" + c."tipAmount") AS total,
      max(CASE WHEN v.reversado THEN c."amount" + c."tipAmount" - (
        SELECT COALESCE(SUM(ABS(r."amount") + ABS(r."tipAmount")), 0) FROM "Payment" r
        WHERE r."venueId" = c."venueId" AND r."createdAt" >= c."createdAt" AND r."type" = 'REFUND' AND r."status" = 'COMPLETED'
          AND r."processorData"->>'originalPaymentId' = c."id" AND ${sqlPasoPorElBanco()}) END) AS "porDevolver"
    FROM "Payment" c
    WHERE c."referenceNumber" = a0.folio AND c."status" = 'COMPLETED' AND c."type" IS DISTINCT FROM 'REFUND'
      AND (a0.operacion IS NULL OR c."processorData"->>'blumonOperationNumber' IS NULL
        OR c."processorData"->>'blumonOperationNumber' = a0.operacion)
  ) p ON a0.codigo <> '10'
  WHERE a0."createdAt" >= ${utcTs(new Date(ahora.getTime() - VENTANA_MS))}
)`

/** Todo motivo termina con lo que sigue. */
const LO_QUE_SIGUE = '; confirma en el portal de Blumon y revisa que siga abierto antes de hablar con el negocio.'
/** Sin pago, el aprobado no deja volver a cobrar su cuenta (D-5) y «Explicado» no la suelta. Pero si la terminal dijo que no se cobró ANTES del
 *  aviso, ya se podía cobrar otra vez; si lo dijo después, sigue apartada. */
const SU_CUENTA =
  ' Si fue de la tablet y su cuenta sigue apartada, se suelta al registrarse o al cerrar esto como «Devuelto». Si ya no está apartada, revisa que no se haya cobrado otra vez.'
/** El pago de su folio está por otro importe: los dos, el de Blumon tal como vino. */
const porOtroImporte = (deBlumon: unknown, registrado: Prisma.Decimal) =>
  `Blumon cobró $${deBlumon ?? '?'} y en Avoqado quedó registrado por $${registrado.toFixed(2)}`

const CANCELADO_Y_REGISTRADO = 'Blumon canceló este cobro y en Avoqado sigue registrado: falta registrar su devolución'

type AprobadoDeUnaSolicitud = {
  id: string
  folio: string
  payload: Prisma.JsonValue
  requestId: string
  venueId: string
  terminalId: string
}

/** Registra el aprobado de un cobro de la tablet cuya terminal no volvió (D-5): por la misma puerta que el aviso de AngelPay, con lo que
 *  dice la SOLICITUD. Sólo si no hay NINGÚN pago con ese folio, el importe es el de la solicitud y la terminal no dijo ya que no se
 *  cobró (cerró la solicitud o, si el aviso llegó primero, quedó en `terminalResult`: los dos se contradicen y lo ve una persona); si algo
 *  no cuadra, no crea nada y su caso nace a los 30 min. El método es provisional: tipo de tarjeta, país y meses los acredita la terminal
 *  cuando registra el suyo. */
async function registrarAprobadosDelMotor(ahora: Date): Promise<number> {
  const porRegistrar =
    (await retry(
      () => prisma.$queryRaw<AprobadoDeUnaSolicitud[]>`
        WITH ${avisosDelMotorSql(ahora)}
        SELECT a."id", a.folio, a."payload", l."requestId", l."venueId", l."terminalId" FROM avisos a
        JOIN "TerminalPaymentAttemptLink" l ON l."attemptId" = a.folio
        JOIN "TerminalPaymentRequest" s ON s."requestId" = l."requestId" AND s."venueId" = l."venueId"
        WHERE a.codigo = '00' AND NOT a.repetido AND NOT a.reversado
          AND (s."status" = 'FAILED' AND s."failureCode" = 'TPV_CONFIRMED_NO_CHARGE') IS NOT TRUE
          AND (s."status" = 'CANCELLED' AND s."cancelDisposition" = 'ACCEPTED') IS NOT TRUE
          AND (s."resultJson"->'terminalResult'->>'outcomeEvidence' IN ('PRE_AUTHORIZATION', 'PROCESSOR_DECLINED')
            OR s."resultJson"->'terminalResult'->>'status' = 'cancelled') IS NOT TRUE
          AND a."createdAt" <= ${utcTs(new Date(ahora.getTime() - ESPERA_DEL_REVERSO_MS))}
          AND CASE WHEN a.importe ~ '^[0-9]{1,10}([.][0-9]{1,2})?$' THEN a.importe::numeric * 100 = s."amountCents" + COALESCE(s."tipCents", 0) END
          AND NOT EXISTS (SELECT 1 FROM "Payment" c WHERE c."referenceNumber" = a.folio)
          AND NOT ${hayDineroConLaLlaveSql(Prisma.sql`a.folio`)}
          AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m
            WHERE m."stripeEventId" = ${llaveDeBlumonHuerfano('')}::text || a."id" AND m."category" = ${CATEGORIA_BLUMON_HUERFANO})
        ORDER BY a."createdAt", a."id" LIMIT 50`,
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'motor.registrar' },
    )) ?? []
  let registrados = 0
  for (const a of porRegistrar) {
    try {
      if (await conNegocio(a.venueId, () => registrarAprobado(a))) registrados++
    } catch (err) {
      logger.error('❌ [Motor] no se pudo registrar un aprobado sin su terminal: la siguiente vuelta lo intenta otra vez', {
        eventLogId: a.id,
        reference: cola(a.folio),
        requestId: a.requestId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return registrados
}

async function registrarAprobado(a: AprobadoDeUnaSolicitud): Promise<boolean> {
  const aviso = a.payload as unknown as BlumonWebhookPayload
  // La cuenta que cobró es la única activa con el serial del aviso, y tiene que ser de las que ESA terminal puede usar: hay terminales con
  // su cuenta de Blumon asignada sólo a ellas, fuera de la configuración de la sucursal (medido el 23-dic).
  const serial = String(aviso.serialNumber ?? '')
    .trim()
    .replace(/^AVQD-/, '')
  const cuentas = serial
    ? await prisma.merchantAccount.findMany({
        where: { blumonSerialNumber: serial, active: true, provider: { code: 'BLUMON' } },
        select: { id: true },
        take: 2,
      })
    : []
  const visibles = await getVisibleMerchants(a.venueId, normalizeTerminalSerialNumber(a.terminalId, TerminalType.TPV_ANDROID) ?? undefined)
  const [cuenta] = cuentas
  if (cuentas.length !== 1 || !visibles.some(v => v.id === cuenta.id)) {
    logger.warn('⚠️ [Motor] aprobado sin su terminal: la cuenta de Blumon del aviso no es una sola de esa terminal, no se registra', {
      eventLogId: a.id,
      reference: cola(a.folio),
      requestId: a.requestId,
      cuentas: cuentas.length,
    })
    return false
  }
  const request = await prisma.terminalPaymentRequest.findUniqueOrThrow({
    where: { requestId: a.requestId },
    select: SOLICITUD_PARA_REGISTRAR,
  })
  const datos = await datosDelCobroDeLaSolicitud(a, request, {
    attemptId: a.folio,
    merchantAccountId: cuenta.id,
    referenceNumber: a.folio,
    authorizationNumber: aviso.authorizationCode?.trim() || undefined,
    ...(/^DEB/i.test(aviso.cardType ?? '') ? { method: 'DEBIT_CARD' as const } : {}),
  })
  const registrador = await import('./payment.tpv.service')
  const pago = (
    request.orderId
      ? await registrador.recordOrderPayment(a.venueId, request.orderId, datos as any, datos.staffId)
      : await registrador.recordFastPayment(a.venueId, datos as any, datos.staffId)
  ) as { id: string; status?: string; digitalReceipt?: unknown }
  logger.warn('🧾 [Motor] aprobado registrado con el aviso de Blumon: su terminal no volvió', {
    estado: pago.status, // PENDING = quedó como evidencia por conciliar, no como venta
    eventLogId: a.id,
    reference: cola(a.folio),
    requestId: a.requestId,
    paymentId: pago.id,
    venueId: a.venueId,
    venueName: getVenueName(a.venueId),
  })
  // Sólo quien cerró la solicitud despierta a la tablet y avisa a la terminal, como con AngelPay.
  const fila = await prisma.terminalPaymentRequest.findUnique({
    where: { requestId: a.requestId },
    select: { paymentId: true, closedVia: true },
  })
  if (fila?.paymentId === pago.id && fila.closedVia === 'webhook') {
    const { terminalPaymentService } = await import('../terminal-payment.service')
    await terminalPaymentService
      .confirmFromWebhook({
        requestId: a.requestId,
        venueId: a.venueId,
        paymentId: pago.id,
        attemptId: a.folio,
        amountCents: request.amountCents,
        tipCents: request.tipCents ?? 0,
        receipt: ligaDelRecibo(pago.digitalReceipt),
      })
      .catch(err =>
        logger.error('⚠️ [Motor] no se pudo avisar a la tablet ni a la terminal (el resultado ya está en la solicitud)', {
          requestId: a.requestId,
          error: err instanceof Error ? err.message : String(err),
        }),
      )
  }
  return true
}

/** El reverso confirmado que llega después de registrar gana (contrato del 25-nov): lo que registró el aviso se devuelve completo, sin
 *  regresar mercancía que el cliente ya se llevó, y se le dice al dueño. Si el banco ya había regresado una parte, sólo lo que falta; lo que
 *  se pasó a saldo a favor o usó un Cambio no salió del banco: el cliente se quedó con las dos cosas, y `recordRefund` congela ese saldo o
 *  manda el Cambio a revisar. Sólo si la terminal no lo ha acreditado (ella no reversa lo que aprobó) y Blumon no aprobó dos veces ese folio
 *  (el reverso no dice cuál): esos, y el que no se pudo devolver, quedan en su caso. La tablet no se corrige: ya cerró esa venta. */
async function deshacerReversadosDelMotor(ahora: Date): Promise<number> {
  const porDeshacer =
    (await retry(
      () => prisma.$queryRaw<CobroReversado[]>`
        WITH ${avisosDelMotorSql(ahora)}
        SELECT a."id", a.folio, a."pagoId", a."porDevolver", c."venueId" FROM avisos a JOIN "Payment" c ON c."id" = a."pagoId"
        WHERE a.cancelado AND c."processorData"->>'registradoVia' = 'webhook' AND c."processorData"->>'methodProvisional' = 'true'
          AND NOT EXISTS (SELECT 1 FROM avisos otro WHERE otro.folio = a.folio AND otro.repetido)
        ORDER BY a."createdAt", a."id" LIMIT 50`,
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'motor.deshacer' },
    )) ?? []
  let deshechos = 0
  for (const a of porDeshacer) {
    try {
      await conNegocio(a.venueId, () => deshacerReversado(a))
      deshechos++
    } catch (err) {
      logger.error('❌ [Motor] no se pudo devolver un cobro que Blumon canceló: queda en su caso', {
        eventLogId: a.id,
        reference: cola(a.folio),
        paymentId: a.pagoId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return deshechos
}

type CobroReversado = { id: string; folio: string; pagoId: string; porDevolver: Prisma.Decimal; venueId: string }

async function deshacerReversado(a: CobroReversado): Promise<void> {
  const pago = await prisma.payment.findUniqueOrThrow({
    where: { id: a.pagoId },
    select: {
      orderId: true,
      amount: true,
      tipAmount: true,
      authorizationNumber: true,
      processedById: true,
      order: { select: { orderNumber: true } },
    },
  })
  const { avisarCobroCancelado, duenosYGerentes } = await import('./avisoDeCobroTardio')
  const aNombreDe = pago.processedById ?? (await duenosYGerentes(a.venueId))[0]?.staffId
  if (!aNombreDe) throw new Error('la sucursal no tiene a nombre de quién registrar la devolución')
  const total = pago.amount.add(pago.tipAmount)
  const { recordRefund } = await import('./refund.tpv.service')
  await recordRefund(
    a.venueId,
    {
      venueId: a.venueId,
      originalPaymentId: a.pagoId,
      amount: a.porDevolver.mul(100).toNumber(),
      reason: 'Blumon canceló el cobro', // el dueño lo lee tal cual en el pago
      noRegresaAlInventario: true,
      authorizationNumber: pago.authorizationNumber ?? '',
      referenceNumber: a.folio,
      isPartialRefund: a.porDevolver.lt(total),
      currency: 'MXN',
      idempotencyKey: `motor-reverso-${a.folio}`,
    },
    aNombreDe,
  )
  logger.warn('↩️ [Motor] cobro devuelto: su reverso llegó después de registrarlo con el aviso de Blumon', {
    eventLogId: a.id,
    reference: cola(a.folio),
    paymentId: a.pagoId,
    venueId: a.venueId,
    venueName: getVenueName(a.venueId),
  })
  await avisarCobroCancelado({
    venueId: a.venueId,
    orderId: pago.orderId,
    orderNumber: pago.order?.orderNumber,
    paymentId: a.pagoId,
    montoPesos: total.toNumber(),
  })
}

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
  /** Consta su reverso y el pago de su folio sigue sin devolverse. */
  cancelado: boolean
  pagoVenueId: string | null
  registrado: Prisma.Decimal | null
  reporteVenueId: string | null
  /** Lo que la terminal reportó de su reverso: el código o, si no trae, la descripción. */
  reporte: string | null
  posibles: string | null
}

/** El caso de un aviso que nada explica. Su negocio es SÓLO el que reportó la terminal o, si Blumon canceló un cobro registrado, el del pago. En `detalle`, la mejor pista: lo que ella dijo
 *  de su reverso o, sin reporte, las sucursales `posibles`. Nunca lleva datos de la tarjeta, ni una llave `venueId`: la base la copiaría
 *  como negocio del caso. */
export function casoDelAviso(a: AvisoSinCaso): CasoNuevo {
  const p = (a.payload ?? {}) as Record<string, unknown>
  const texto = (campo: string) => (typeof p[campo] === 'string' || typeof p[campo] === 'number' ? p[campo] : null)
  let motivo = 'Blumon aprobó este cobro y no está en Avoqado ni consta su reverso'
  if (a.repetido) {
    const operaciones = `${a.operacionAnterior ?? 'sin número'} y ${a.operacion ?? 'sin número'}`
    motivo = `Blumon aprobó dos veces el mismo folio: revisa las dos (operaciones ${operaciones})`
  } else if (a.cancelado) motivo = CANCELADO_Y_REGISTRADO
  else if (a.pagos >= 2) motivo = `Hay ${a.pagos} pagos registrados con este folio`
  else if (a.codigo === '10') motivo = `Blumon aprobó sólo una parte (Blumon dijo $${texto('amount') ?? '?'}) y no consta su reverso`
  else if (a.registrado) motivo = porOtroImporte(texto('amount'), a.registrado)
  return {
    category: CATEGORIA_BLUMON_HUERFANO,
    key: llaveDeBlumonHuerfano(a.id),
    venueId: a.reporteVenueId ?? (a.cancelado ? a.pagoVenueId : null),
    amount: a.codigo === '10' ? null : montoDelAviso(p.amount),
    expectedState: { motivo: motivo + LO_QUE_SIGUE + (a.pagos === 0 ? SU_CUENTA : '') },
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

/** Abre UN caso por cada aviso aprobado que a los 30 min nada explica (sin pago que cuadre ni reverso, con su reverso y su pago sin
 *  devolver, o el segundo del mismo folio). */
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
            AND (a.repetido OR a.cancelado OR (NOT a.cuadra AND NOT a.reversado))
            AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m
              WHERE m."stripeEventId" = ${llaveDeBlumonHuerfano('')}::text || a."id" AND m."category" = ${CATEGORIA_BLUMON_HUERFANO})
          ORDER BY a."createdAt", a."id" LIMIT 50
        )
        SELECT x."id", x."createdAt", x."payload", x.folio, x.operacion, x.codigo, x.repetido, x."operacionAnterior", x.pagos,
          x.cancelado, x."pagoVenueId", x.registrado, x."reporteVenueId", x.reporte,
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

/** Cierra el caso cuyo aviso ya tiene un pago que cuadra o su reverso; si constan los dos, sólo cuando el pago ya se devolvió. El del
 *  segundo aviso de un folio, nunca. Va en UNA sentencia: si una persona lo está cerrando, espera su fila y Postgres vuelve a evaluar `resolvedAt IS NULL`. */
async function cerrarCasosDelMotor(ahora: Date): Promise<number> {
  const cerrados =
    (await retry(
      () => prisma.$queryRaw<{ id: string }[]>`
        WITH ${avisosDelMotorSql(ahora)}
        UPDATE "MoneyAnomaly" m
        SET "resolvedAt" = ${utcTs(ahora)}, "resolvedBy" = 'SYSTEM',
          "resolutionKind" = CASE WHEN a.reversado THEN 'DEVUELTO' ELSE 'EXPLICADO' END,
          "resolution" = CASE WHEN NOT a.reversado THEN 'El pago ya quedó registrado en Avoqado.'
            ELSE 'Consta el reverso: el cargo se le devolvió al cliente.' END
        FROM avisos a
        WHERE m."category" = ${CATEGORIA_BLUMON_HUERFANO} AND m."resolvedAt" IS NULL
          AND m."stripeEventId" = ${llaveDeBlumonHuerfano('')}::text || a."id"
          AND m."observedState"->>'repetido' IS DISTINCT FROM 'true' AND (a.cuadra OR a.reversado) AND NOT a.cancelado
        RETURNING m."id"`,
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'motor.cerrar' },
    )) ?? []
  return cerrados.length
}

/** Una vuelta de los avisos de venta del motor. Cada paso va en su `try`: uno que truena no detiene a los demás. */
export async function conciliarAvisosDelMotor(
  ahora = new Date(),
): Promise<{ registrados: number; deshechos: number; ligados: number; abiertos: number; cerrados: number }> {
  const resultado = { registrados: 0, deshechos: 0, ligados: 0, abiertos: 0, cerrados: 0 }
  try {
    resultado.registrados = await registrarAprobadosDelMotor(ahora)
  } catch (err) {
    logger.error('❌ [Motor] falló el paso de registrar', { error: err instanceof Error ? err.message : String(err) })
  }
  try {
    resultado.deshechos = await deshacerReversadosDelMotor(ahora)
  } catch (err) {
    logger.error('❌ [Motor] falló el paso de deshacer', { error: err instanceof Error ? err.message : String(err) })
  }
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
  try {
    resultado.abiertos += await abrirCasosDeDevolucion(ahora)
    resultado.cerrados += await cerrarCasosDeDevolucion(ahora)
  } catch (err) {
    logger.error('❌ [Motor] falló el paso de las devoluciones', { error: err instanceof Error ? err.message : String(err) })
  }
  return resultado
}
