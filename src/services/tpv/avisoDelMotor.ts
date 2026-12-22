/**
 * S-motor-2 (SDK propio, hito 1): el banco aprobó un cobro del MOTOR y Avoqado no lo tiene ⇒ aviso al DUEÑO y a los gerentes.
 *
 * Lo llama cada vuelta del job de conciliación de Blumon (`blumon-webhook-reconciliation.job.ts`, cada 30 s). Un CANDIDATO es un
 * aviso de VENTA de Blumon de las últimas 24 h, aprobado (`'00'`) o aprobado en parte (`'10'`, que hoy se guarda como
 * `ERROR`/`NOT_APPROVED`), con folio del motor (32 hex: una venta del SDK lleva UUID con guiones y no entra), sin `Payment`
 * registrado, sin reverso confirmado y sin marcador. TODO eso se filtra en UN SQL antes del `LIMIT 50`: lo que nunca va a avisar
 * no tapa a lo que sí.
 *
 * Avisa con UNA de tres reglas (`reglaDelAviso`): (a) la terminal reportó un reverso fallido o sin confirmar y el aviso tiene
 * ≥ 90 s; (b) ≥ 10 min y la terminal tuvo latido ≥ aviso + 3 min (estuvo viva y no registró nada); (c) ≥ 30 min, vuelva o no.
 *
 * La sucursal: la del reporte del motor, si no la del aviso, si no la única de la cuenta. Sin una sola, nadie recibe nada: error
 * para BetterStack y marcador `SIN_SUCURSAL`. Con ella, sólo sigue si la cuenta del aviso es una de las que esa sucursal le
 * entrega a la terminal (la del motor); si no, marcador `CUENTA_AJENA`. Sin dueño ni gerente activo, marcador `SIN_DESTINATARIOS`.
 *
 * El marcador (`aviso-motor-<folio>`) y las notificaciones van en UNA transacción; el socket y el push, después del commit. Si la
 * transacción falla no queda nada y la vuelta siguiente lo repite; si falla el socket o el push, el aviso ya está en el buzón.
 * Un pago o un reverso confirmado que llega DESPUÉS manda una sola corrección (`aviso-motor-correccion-<folio>`).
 *
 * Los marcadores no llevan `attemptId`: no son eventos del procesador y no deben entrar a los vetos por intento.
 * Del folio, al log sólo sus 4 últimos. Sin tool del MCP: es un aviso al dueño, no una capacidad nueva que consultar.
 */
import { EventStatus, NotificationPriority, NotificationType, Prisma, ProviderType } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import logger from '../../config/logger'
import socketManager from '../../communication/sockets'
import { sendPushToStaff } from '../mobile/push.mobile.service'
import { utcTs } from '../../utils/sqlDates'
import { PATRON_SQL_TRIM_COMO_JS } from '../../utils/terminalSerial'
import { DEFAULT_TIMEZONE, formatInVenueTimezone } from '../../utils/datetime'
import { isValidIANATimezone } from '../../utils/sanitizeTimezone'
import { retry, shouldRetryDbConnectionError } from '../../utils/retry'
import { comoDevolverlo, duenosYGerentes } from './avisoDeCobroTardio'
import {
  AVISO_DEL_MOTOR_SQL,
  BLUMON_WEBHOOK_ERROR_REASONS,
  escribirEnlaceDelAviso,
  REVERSAL_OPERATION_TYPES,
  resolveBlumonScope,
  type BlumonWebhookPayload,
} from './blumon-webhook.service'
import { afiliacionesQueEntregaConfig } from '../superadmin/sdkPropioDeTerminal.service'
import { abrirCasos, type CasoNuevo } from '../moneyCases/abrirCasos'
import { CATEGORIA_BLUMON_HUERFANO, llaveDeBlumonHuerfano, montoDelAviso } from '../moneyCases/casosDelVigilante'

export type ReglaDelAviso = 'a' | 'b' | 'c'

const MIN = 60_000
const ESPERA_CON_REVERSO_FALLIDO_MS = 90_000
const ESPERA_CON_LATIDO_MS = 10 * MIN
/** Los 3 min se miden en el laboratorio (brief S-motor-2). */
const LATIDO_DESPUES_DEL_AVISO_MS = 3 * MIN
const ESPERA_SIN_TERMINAL_MS = 30 * MIN
const VENTANA_DEL_AVISO_MS = 24 * 60 * MIN
/** Un pago puede registrarse horas tarde (medido: 65 s – 3 h); una semana acota la lectura sin perder ninguno real. */
const VENTANA_DE_LA_CORRECCION_MS = 7 * 24 * 60 * MIN

const cola = (folio: string) => '…' + folio.slice(-4)
const monto = (importe: string | null) => '$' + Number(importe).toFixed(2)

/** Qué regla vence (o ninguna). La misma condición que filtra el SQL, con el mismo `ahora`. */
export function reglaDelAviso(
  e: { avisoEn: Date; estadoDelReporte: string | null; ultimoLatido: Date | null },
  ahora: Date,
): ReglaDelAviso | null {
  if (e.estadoDelReporte === 'reversed') return null
  const edad = ahora.getTime() - e.avisoEn.getTime()
  const reversoSinConfirmar = e.estadoDelReporte === 'reverse_failed' || e.estadoDelReporte === 'reverse_unconfirmed'
  if (reversoSinConfirmar && edad >= ESPERA_CON_REVERSO_FALLIDO_MS) return 'a'
  const vivaDespues = e.ultimoLatido !== null && e.ultimoLatido.getTime() >= e.avisoEn.getTime() + LATIDO_DESPUES_DEL_AVISO_MS
  if (edad >= ESPERA_CON_LATIDO_MS && vivaDespues) return 'b'
  if (edad >= ESPERA_SIN_TERMINAL_MS) return 'c'
  return null
}

/** La del reporte del motor (JWT de la terminal), si no la del aviso, si no la cuenta sólo si trae exactamente una. */
export function sucursalDelAviso(e: {
  reporteVenueId: string | null
  avisoVenueId: string | null
  venueIdsDeLaCuenta: string[]
}): string | null {
  return e.reporteVenueId ?? e.avisoVenueId ?? (e.venueIdsDeLaCuenta.length === 1 ? e.venueIdsDeLaCuenta[0] : null)
}

export function textoDelAviso(e: { regla: ReglaDelAviso; parcial: boolean; monto: string; terminal: string | null; hora: string }): {
  title: string
  message: string
} {
  const donde = e.terminal ? `en la terminal ${e.terminal}` : 'en una terminal'
  const primera = e.parcial
    ? `El banco aprobó una parte (${e.monto}) de un cobro ${donde} a las ${e.hora} y no está registrada en Avoqado.`
    : `El banco aprobó ${e.monto} ${donde} a las ${e.hora} y no está registrado en Avoqado.`
  const portal =
    e.regla === 'a'
      ? ' La terminal intentó devolverlo y no recibió confirmación: antes de devolverle al cliente, revisa en el portal de Blumon si ya aparece la devolución.'
      : ''
  return {
    title: 'El banco aprobó un cobro que no está registrado',
    message: `${primera}${portal} Si la terminal dijo «No se cobró» y el cliente pagó otra vez, devuélvele ${e.monto}. ${comoDevolverlo('BLUMON')}`,
  }
}

export function textoDeLaCorreccion(e: { motivo: 'REVERSO' | 'PAGO'; monto: string; terminal: string | null; hora: string }): {
  title: string
  message: string
} {
  const cobro = `el cobro de ${e.monto} de las ${e.hora} ${e.terminal ? `en la terminal ${e.terminal}` : 'en una terminal'}`
  return e.motivo === 'REVERSO'
    ? {
        title: 'Corrección: ese cobro ya se canceló',
        message: `Corrección: ${cobro} se canceló y el dinero regresó a la tarjeta del cliente. No le devuelvas nada por ese cobro.`,
      }
    : {
        title: 'Actualización: ese cobro ya quedó registrado',
        message: `Actualización: ${cobro} ya quedó registrado en Avoqado. Si el cliente pagó otra vez, verás los dos cobros en tus ventas.`,
      }
}

/** Sólo un cobro registrado calla al aviso: un pendiente o un reembolso, no. */
const COBRO = Prisma.sql`p."status" = 'COMPLETED' AND p."type" IN ('REGULAR', 'FAST') AND p."amount" > 0`
const pagoPorReferencia = (ref: Prisma.Sql) =>
  Prisma.sql`EXISTS (SELECT 1 FROM "Payment" p WHERE p."referenceNumber" = ${ref} AND ${COBRO})`
const pagoPorLlave = (ref: Prisma.Sql) =>
  Prisma.sql`EXISTS (SELECT 1 FROM "Payment" p WHERE p."idempotencyKey" IS NOT NULL
    AND regexp_replace(p."idempotencyKey", ${PATRON_SQL_TRIM_COMO_JS}, '', 'g') = ${ref} AND ${COBRO})`
/** Un reverso de Blumon APROBADO de la misma operación (lleva su `(operationNumber, reference)`); uno rechazado no calla. */
const reversoDeBlumon = (eventIdDeLaVenta: Prisma.Sql, ref: Prisma.Sql, op: Prisma.Sql) =>
  Prisma.sql`EXISTS (SELECT 1 FROM "ProviderEventLog" v WHERE v."provider" = 'PAYMENT_PROCESSOR'
    AND v."eventId" IN (${Prisma.join(
      REVERSAL_OPERATION_TYPES.map(t => Prisma.sql`${`blumon-tpv-reversal-${t.toLowerCase()}-`}::text || substr(${eventIdDeLaVenta}, 12)`),
    )})
    AND v."payload"->>'codeResponse' = '00' AND v."payload"->>'reference' = ${ref}
    AND v."payload"->>'operationNumber' IS NOT DISTINCT FROM ${op})`

const REF_AVISO = Prisma.sql`(e."payload"->>'reference')`

/** Los candidatos de UNA vuelta. Exportado para las pruebas: la unitaria de las ventanas y la del tope de 50 en integración. */
export function candidatosDelAvisoSql(ahora: Date): Prisma.Sql {
  const hace = (ms: number) => new Date(ahora.getTime() - ms)
  return Prisma.sql`
    SELECT e."id", e."eventId", e."venueId" AS "avisoVenueId", e."terminalId" AS "avisoTerminalId", e."createdAt" AS "avisoEn",
      ${REF_AVISO} AS "reference", e."payload"->>'amount' AS "amount", e."payload"->>'codeResponse' AS "codeResponse",
      e."payload"->>'serialNumber' AS "serialNumber", e."payload"->>'operationNumber' AS "operationNumber",
      r."venueId" AS "reporteVenueId", r."terminalId" AS "reporteTerminalId", r."payload"->>'estado' AS "estadoDelReporte",
      COALESCE(tr."name", t."name") AS "terminalNombre", GREATEST(t."lastHeartbeat", tr."lastHeartbeat") AS "ultimoLatido"
    FROM "ProviderEventLog" e
    LEFT JOIN "ProviderEventLog" r ON r."provider" = e."provider" AND r."eventId" = 'motor-reverso-' || ${REF_AVISO}
    LEFT JOIN "Terminal" t ON t."id" = e."terminalId"
    LEFT JOIN "Terminal" tr ON tr."id" = r."terminalId"
    WHERE e."provider" = 'PAYMENT_PROCESSOR'
      AND e."type" IN ('VENTA', 'UNKNOWN')
      AND e."createdAt" >= ${utcTs(hace(VENTANA_DEL_AVISO_MS))}
      AND e."eventId" LIKE 'blumon-tpv-%' AND e."eventId" NOT LIKE 'blumon-tpv-reversal-%'
      AND COALESCE(e."payload"->>'operationType', 'VENTA') = 'VENTA'
      AND e."payload"->>'codeResponse' IN ('00', '10')
      AND ${REF_AVISO} ~ '^[0-9a-f]{32}$'
      AND NOT EXISTS (SELECT 1 FROM "ProviderEventLog" m WHERE m."provider" = e."provider" AND m."eventId" = 'aviso-motor-' || ${REF_AVISO})
      AND NOT ${pagoPorReferencia(REF_AVISO)}
      AND NOT ${pagoPorLlave(REF_AVISO)}
      AND r."payload"->>'estado' IS DISTINCT FROM 'reversed'
      AND NOT ${reversoDeBlumon(Prisma.sql`e."eventId"`, REF_AVISO, Prisma.sql`(e."payload"->>'operationNumber')`)}
      AND ((r."payload"->>'estado' IN ('reverse_failed', 'reverse_unconfirmed') AND e."createdAt" <= ${utcTs(hace(ESPERA_CON_REVERSO_FALLIDO_MS))})
        OR (e."createdAt" <= ${utcTs(hace(ESPERA_CON_LATIDO_MS))}
          AND GREATEST(t."lastHeartbeat", tr."lastHeartbeat") >= e."createdAt" + interval '3 minutes')
        OR e."createdAt" <= ${utcTs(hace(ESPERA_SIN_TERMINAL_MS))})
    ORDER BY e."createdAt", e."id"
    LIMIT 50`
}

const REF_MARCADOR = Prisma.sql`(m."payload"->>'reference')`

/** Los avisos ya EMITIDOS (sin `errorReason`) cuyo folio ya tiene pago o reverso confirmado y todavía no se corrigieron. */
function correccionesSql(ahora: Date): Prisma.Sql {
  const hayReverso = Prisma.sql`(r."id" IS NOT NULL OR ${reversoDeBlumon(
    Prisma.sql`(m."payload"->>'avisoEventId')`,
    REF_MARCADOR,
    Prisma.sql`(m."payload"->>'operationNumber')`,
  )})`
  return Prisma.sql`
    SELECT m."id", m."venueId", m."terminalId", m."payload", ${hayReverso} AS "hayReverso"
    FROM "ProviderEventLog" m
    LEFT JOIN "ProviderEventLog" r ON r."provider" = m."provider" AND r."eventId" = 'motor-reverso-' || ${REF_MARCADOR}
      AND r."payload"->>'estado' = 'reversed'
    WHERE m."provider" = 'PAYMENT_PROCESSOR' AND m."type" = 'AVISO_AL_DUENO' AND m."errorReason" IS NULL
      AND m."createdAt" >= ${utcTs(new Date(ahora.getTime() - VENTANA_DE_LA_CORRECCION_MS))}
      AND NOT EXISTS (SELECT 1 FROM "ProviderEventLog" c WHERE c."provider" = m."provider"
        AND c."eventId" = 'aviso-motor-correccion-' || ${REF_MARCADOR})
      AND (${pagoPorReferencia(REF_MARCADOR)} OR ${pagoPorLlave(REF_MARCADOR)} OR ${hayReverso})
    ORDER BY m."createdAt", m."id"
    LIMIT 50`
}

type Candidato = {
  id: string
  eventId: string
  avisoVenueId: string | null
  avisoTerminalId: string | null
  avisoEn: Date
  reference: string
  amount: string | null
  codeResponse: string
  serialNumber: string | null
  operationNumber: string | null
  reporteVenueId: string | null
  reporteTerminalId: string | null
  estadoDelReporte: string | null
  terminalNombre: string | null
  ultimoLatido: Date | null
}

type Correccion = { id: string; venueId: string; terminalId: string | null; payload: Prisma.JsonValue; hayReverso: boolean }

type Marcador = {
  eventId: string
  type: 'AVISO_AL_DUENO' | 'CORRECCION_AL_DUENO'
  venueId: string | null
  terminalId: string | null
  errorReason?: 'SIN_SUCURSAL' | 'CUENTA_AJENA' | 'SIN_DESTINATARIOS'
  payload: Prisma.InputJsonObject
}

type Aviso = {
  venueId: string
  destinatarios: { staffId: string }[]
  texto: { title: string; message: string }
  metadata: Record<string, string | boolean>
}

/**
 * El marcador y, si hay aviso, una notificación por destinatario en UNA transacción; socket y push DESPUÉS del commit. `false` si
 * otra vuelta ya creó el marcador (P2002): entonces no se emite nada.
 */
async function guardarYAvisar(marcador: Marcador, aviso?: Aviso): Promise<boolean> {
  let creado: { marcadorId: string; notificaciones: { id: string; recipientId: string }[] }
  try {
    creado = await prisma.$transaction(async tx => {
      const fila = await tx.providerEventLog.create({
        data: { provider: ProviderType.PAYMENT_PROCESSOR, status: EventStatus.PROCESSED, processedAt: new Date(), ...marcador },
        select: { id: true },
      })
      const notificaciones: { id: string; recipientId: string }[] = []
      for (const d of aviso?.destinatarios ?? []) {
        notificaciones.push(
          await tx.notification.create({
            data: {
              recipientId: d.staffId,
              venueId: aviso!.venueId,
              type: NotificationType.PAYMENT_RECEIVED,
              priority: NotificationPriority.HIGH,
              title: aviso!.texto.title,
              message: aviso!.texto.message,
              entityType: 'ProviderEventLog',
              entityId: fila.id,
              metadata: aviso!.metadata,
            },
            select: { id: true, recipientId: true },
          }),
        )
      }
      return { marcadorId: fila.id, notificaciones }
    })
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') return false
    throw err
  }
  for (const n of creado.notificaciones) {
    try {
      socketManager.getBroadcastingService()?.broadcastNewNotification({
        notificationId: n.id,
        recipientId: n.recipientId,
        venueId: aviso!.venueId,
        userId: n.recipientId,
        type: NotificationType.PAYMENT_RECEIVED,
        title: aviso!.texto.title,
        message: aviso!.texto.message,
        priority: 'HIGH',
        isRead: false,
        metadata: aviso!.metadata,
      })
    } catch (err) {
      logger.warn('⚠️ [Motor] el socket del aviso falló — ya está en el buzón', { notificationId: n.id, error: String(err) })
    }
    void empujar(n, creado.marcadorId, aviso!.texto)
  }
  return true
}

/** El push nunca detiene la vuelta del job: corre suelto y una falla sólo se anota (el aviso ya está en el buzón). */
async function empujar(n: { id: string; recipientId: string }, marcadorId: string, texto: { title: string; message: string }) {
  try {
    await sendPushToStaff(n.recipientId, {
      title: texto.title,
      body: texto.message,
      data: { type: NotificationType.PAYMENT_RECEIVED, notificationId: n.id, entityType: 'ProviderEventLog', entityId: marcadorId },
    })
  } catch (err) {
    logger.warn('⚠️ [Motor] el push del aviso falló — ya está en el buzón', { notificationId: n.id, error: String(err) })
  }
}

async function horaEnLaSucursal(venueId: string, instante: Date): Promise<string> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  const tz = venue?.timezone && isValidIANATimezone(venue.timezone) ? venue.timezone : DEFAULT_TIMEZONE
  return formatInVenueTimezone(instante, tz, 'HH:mm')
}

async function avisarUno(c: Candidato, ahora: Date): Promise<'AVISADO' | 'SIN_SUCURSAL' | null> {
  const regla = reglaDelAviso(c, ahora)
  if (!regla) return null
  const parcial = c.codeResponse === '10'
  const terminalId = c.reporteTerminalId ?? c.avisoTerminalId
  const base = {
    avisoEventLogId: c.id,
    avisoEventId: c.eventId,
    reference: c.reference,
    operationNumber: c.operationNumber,
    amount: c.amount,
    regla,
    parcial,
  }
  const marcador = (venueId: string | null, extra: Partial<Marcador> = {}): Marcador => ({
    eventId: `aviso-motor-${c.reference}`,
    type: 'AVISO_AL_DUENO',
    venueId,
    terminalId,
    payload: base,
    ...extra,
  })

  const scope = await resolveBlumonScope(c.serialNumber)
  const venueId = sucursalDelAviso({ reporteVenueId: c.reporteVenueId, avisoVenueId: c.avisoVenueId, venueIdsDeLaCuenta: scope.venueIds })
  if (!venueId) {
    logger.error('🚨 [Motor] aviso sin sucursal única', { eventLogId: c.id, reference: cola(c.reference), venueIds: scope.venueIds })
    return (await guardarYAvisar(marcador(null, { errorReason: 'SIN_SUCURSAL' }))) ? 'SIN_SUCURSAL' : null
  }

  // ¿La cuenta del aviso es una de las que esta sucursal le entrega a la terminal (la del motor)? Sin cuenta resuelta, no.
  const terminal = terminalId
    ? await prisma.terminal.findUnique({ where: { id: terminalId }, select: { venueId: true, brand: true, assignedMerchantIds: true } })
    : null
  const delMotor = await afiliacionesQueEntregaConfig(prisma, {
    venueId,
    brand: terminal?.brand ?? null,
    assignedMerchantIds: terminal?.venueId === venueId ? terminal.assignedMerchantIds : [],
  })
  if (!scope.merchantAccountId || !delMotor.some(a => a.id === scope.merchantAccountId)) {
    logger.error('🚨 [Motor] aviso de una cuenta que no es la del motor de la sucursal', {
      eventLogId: c.id,
      reference: cola(c.reference),
      venueId,
    })
    await guardarYAvisar(marcador(venueId, { errorReason: 'CUENTA_AJENA' }))
    return null
  }

  const destinatarios = await duenosYGerentes(venueId)
  if (destinatarios.length === 0) {
    logger.error('🚨 [Motor] cobro sin registrar y nadie a quién avisar en la sucursal', {
      eventLogId: c.id,
      reference: cola(c.reference),
      venueId,
    })
    await guardarYAvisar(marcador(venueId, { errorReason: 'SIN_DESTINATARIOS' }))
    return null
  }

  const hora = await horaEnLaSucursal(venueId, c.avisoEn)
  const texto = textoDelAviso({ regla, parcial, monto: monto(c.amount), terminal: c.terminalNombre, hora })
  const avisado = await guardarYAvisar(marcador(venueId, { payload: { ...base, terminalNombre: c.terminalNombre, hora } }), {
    venueId,
    destinatarios,
    texto,
    metadata: { avisoEventLogId: c.id, motorSinPago: true },
  })
  if (avisado) {
    logger.warn('🧾 [Motor] cobro aprobado sin registrar — avisado al dueño y a los gerentes', {
      eventLogId: c.id,
      reference: cola(c.reference),
      venueId,
      regla,
      destinatarios: destinatarios.length,
    })
  }
  return avisado ? 'AVISADO' : null
}

async function corregirUno(m: Correccion): Promise<boolean> {
  const p = (m.payload ?? {}) as { reference?: string; amount?: string | null; terminalNombre?: string | null; hora?: string }
  const folio = p.reference ?? ''
  const destinatarios = await duenosYGerentes(m.venueId)
  const texto = textoDeLaCorreccion({
    motivo: m.hayReverso ? 'REVERSO' : 'PAGO',
    monto: monto(p.amount ?? null),
    terminal: p.terminalNombre ?? null,
    hora: p.hora ?? '',
  })
  const corregido = await guardarYAvisar(
    {
      eventId: `aviso-motor-correccion-${folio}`,
      type: 'CORRECCION_AL_DUENO',
      venueId: m.venueId,
      terminalId: m.terminalId,
      payload: { avisoMarcadorId: m.id, reference: folio, motivo: m.hayReverso ? 'REVERSO' : 'PAGO' },
    },
    { venueId: m.venueId, destinatarios, texto, metadata: { avisoMarcadorId: m.id, motorSinPago: true, correccion: true } },
  )
  if (corregido) {
    logger.warn('🧾 [Motor] corrección del aviso al dueño', {
      marcadorId: m.id,
      reference: cola(folio),
      motivo: m.hayReverso ? 'REVERSO' : 'PAGO',
    })
  }
  return corregido
}

/** Una vuelta: avisa lo que venció y corrige lo que ya se resolvió. Un candidato que truena no detiene a los demás. */
export async function avisarAprobadosDelMotorSinPago(
  ahora = new Date(),
): Promise<{ avisados: number; corregidos: number; sinSucursal: number }> {
  const resultado = { avisados: 0, corregidos: 0, sinSucursal: 0 }
  const candidatos =
    (await retry(() => prisma.$queryRaw<Candidato[]>(candidatosDelAvisoSql(ahora)), {
      retries: 2,
      initialDelay: 1500,
      shouldRetry: shouldRetryDbConnectionError,
      context: 'aviso-del-motor.candidatos',
    })) ?? []
  for (const c of candidatos) {
    try {
      const r = await avisarUno(c, ahora)
      if (r === 'AVISADO') resultado.avisados++
      if (r === 'SIN_SUCURSAL') resultado.sinSucursal++
    } catch (err) {
      logger.error('🚨 [Motor] no se pudo avisar al dueño de un cobro sin registrar — se reintenta en la siguiente vuelta', {
        eventLogId: c.id,
        reference: cola(c.reference),
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  const correcciones = (await prisma.$queryRaw<Correccion[]>(correccionesSql(ahora))) ?? []
  for (const m of correcciones) {
    try {
      if (await corregirUno(m)) resultado.corregidos++
    } catch (err) {
      logger.error('🚨 [Motor] no se pudo mandar la corrección del aviso — se reintenta en la siguiente vuelta', {
        marcadorId: m.id,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }
  return resultado
}

// ── hz:4583764e:D3 ── La vuelta de 30 s ya sólo llama a `conciliarAvisosDelMotor`; lo de arriba, menos `cola` y `reversoDeBlumon`,
// ya no lo llama nadie y se borra en el último commit de este mismo trabajo.

const DIA_MS = 24 * 60 * MIN
const VENTANA_MS = 30 * DIA_MS
/** Lo que se le da al pago o al reverso para llegar antes de abrir el caso. */
const ESPERA_DEL_CASO_MS = 30 * MIN

/** ÚNICA definición de «pago acreditado» (`pagoId`) y «reverso acreditado» (`reversado`); la usan los tres pasos. Adentro lee un día
 *  más, para reconocer al segundo aviso de un folio al abrir su caso; desde ahí lo recuerda el caso (`observedState.repetido`). */
export const avisosDelMotorSql = (ahora: Date): Prisma.Sql => Prisma.sql`avisos AS (
  SELECT a0.*, CASE WHEN p.n = 1 THEN p.id END AS "pagoId", COALESCE(p.n, 0) AS pagos, r."venueId" AS "reporteVenueId",
    (COALESCE(r."payload"->>'estado' = 'reversed', false)
      OR ${reversoDeBlumon(Prisma.sql`a0."eventId"`, Prisma.sql`a0.folio`, Prisma.sql`a0.operacion`)}) AS reversado
  FROM (
    SELECT e."id", e."eventId", e."createdAt", e."venueId" AS estampada, e."paymentId", e."payload",
      e."payload"->>'reference' AS folio, e."payload"->>'operationNumber' AS operacion,
      COALESCE(e."payload"->>'codeResponse', '') AS codigo,
      row_number() OVER w > 1 AS repetido, lag(e."payload"->>'operationNumber') OVER w AS "operacionAnterior"
    FROM "ProviderEventLog" e
    WHERE ${Prisma.raw(AVISO_DEL_MOTOR_SQL)} AND e."createdAt" >= ${utcTs(new Date(ahora.getTime() - VENTANA_MS - DIA_MS))}
      AND COALESCE(e."payload"->>'codeResponse', '') IN ('', '00', '10')
    WINDOW w AS (PARTITION BY e."payload"->>'reference' ORDER BY e."createdAt", e."id")
  ) a0
  LEFT JOIN "ProviderEventLog" r ON r."provider" = 'PAYMENT_PROCESSOR' AND r."eventId" = 'motor-reverso-' || a0.folio
  LEFT JOIN LATERAL (
    SELECT count(*)::int AS n, min(c."id") AS id FROM "Payment" c
    WHERE c."referenceNumber" = a0.folio AND c."status" = 'COMPLETED' AND c."type" IS DISTINCT FROM 'REFUND'
      AND (a0.operacion IS NULL OR c."processorData"->>'blumonOperationNumber' IS NULL
        OR c."processorData"->>'blumonOperationNumber' = a0.operacion)
  ) p ON a0.codigo <> '10'
  WHERE a0."createdAt" >= ${utcTs(new Date(ahora.getTime() - VENTANA_MS))}
)`

/** Liga cada aviso, en el estado que esté, con el pago de su folio: sello del pago y enlace del aviso, en UNA transacción por aviso. */
async function ligarAvisosDelMotor(ahora: Date): Promise<number> {
  const porLigar =
    (await retry(
      () => prisma.$queryRaw<{ id: string; folio: string; payload: Prisma.JsonValue; pagoId: string }[]>`
        WITH ${avisosDelMotorSql(ahora)}
        SELECT a."id", a.folio, a."payload", a."pagoId" FROM avisos a
        WHERE a."paymentId" IS NULL AND a."pagoId" IS NOT NULL
        ORDER BY a."createdAt", a."id" LIMIT 50`,
      { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'motor.ligar' },
    )) ?? []
  let ligados = 0
  for (const a of porLigar) {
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
        const r = await escribirEnlaceDelAviso(tx, pago, a.payload as unknown as BlumonWebhookPayload, 'motor-' + a.id.slice(-8))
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
  reporteVenueId: string | null
  posibles: string | null
}

/** El caso de un aviso que nada explica. Su negocio es SÓLO el que reportó la terminal; las sucursales `posibles` son una pista y van
 *  en `detalle`. Nunca lleva datos de la tarjeta, ni una llave `venueId`: la base la copiaría como negocio del caso. */
export function casoDelAviso(a: AvisoSinCaso): CasoNuevo {
  const p = (a.payload ?? {}) as Record<string, unknown>
  const texto = (campo: string) => (typeof p[campo] === 'string' || typeof p[campo] === 'number' ? p[campo] : null)
  let motivo = 'Blumon aprobó este cobro y no está en Avoqado ni consta su reverso'
  if (a.repetido) {
    const operaciones = `${a.operacionAnterior ?? 'sin número'} y ${a.operacion ?? 'sin número'}`
    motivo = `Blumon aprobó dos veces el mismo folio: revisa las dos (operaciones ${operaciones})`
  } else if (a.pagos >= 2) motivo = `Hay ${a.pagos} pagos registrados con este folio y no se ligó ninguno`
  else if (a.codigo === '10') motivo = `Blumon aprobó sólo una parte (Blumon dijo $${texto('amount') ?? '?'}) y no consta su reverso`
  return {
    category: CATEGORIA_BLUMON_HUERFANO,
    key: llaveDeBlumonHuerfano(a.id),
    venueId: a.reporteVenueId,
    amount: a.codigo === '10' ? null : montoDelAviso(p.amount),
    expectedState: { motivo: `${motivo}; confirma en el portal de Blumon y revisa que siga abierto antes de hablar con el negocio.` },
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
      ...(a.reporteVenueId ? {} : { detalle: `Sucursales posibles: ${a.posibles ?? 'ninguna conocida'}` }),
    } as Prisma.InputJsonValue,
  }
}

/** Abre UN caso por cada aviso aprobado que a los 30 min nada explica (sin pago ni reverso, o el segundo del mismo folio). */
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
            AND (a.repetido OR (a."pagoId" IS NULL AND NOT a.reversado))
            AND NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m
              WHERE m."stripeEventId" = ${llaveDeBlumonHuerfano('')}::text || a."id" AND m."category" = ${CATEGORIA_BLUMON_HUERFANO})
          ORDER BY a."createdAt", a."id" LIMIT 50
        )
        SELECT x."id", x."createdAt", x."payload", x.folio, x.operacion, x.codigo, x.repetido, x."operacionAnterior", x.pagos,
          x."reporteVenueId",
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

/** Cierra el caso cuyo aviso ya tiene su pago o su reverso (si constan los dos, gana el pago); el del segundo aviso de un folio, nunca.
 *  Va en UNA sentencia: si una persona lo está cerrando, espera su fila y Postgres vuelve a evaluar `resolvedAt IS NULL`. */
async function cerrarCasosDelMotor(ahora: Date): Promise<number> {
  const cerrados =
    (await retry(
      () => prisma.$queryRaw<{ id: string }[]>`
        WITH ${avisosDelMotorSql(ahora)}
        UPDATE "MoneyAnomaly" m
        SET "resolvedAt" = ${utcTs(ahora)}, "resolvedBy" = 'SYSTEM',
          "resolutionKind" = CASE WHEN a."pagoId" IS NOT NULL THEN 'EXPLICADO' ELSE 'DEVUELTO' END,
          "resolution" = CASE WHEN a."pagoId" IS NOT NULL THEN 'El pago ya quedó registrado en Avoqado.'
            ELSE 'Consta el reverso: el cargo se le devolvió al cliente.' END
        FROM avisos a
        WHERE m."category" = ${CATEGORIA_BLUMON_HUERFANO} AND m."resolvedAt" IS NULL
          AND m."stripeEventId" = ${llaveDeBlumonHuerfano('')}::text || a."id"
          AND m."observedState"->>'repetido' IS DISTINCT FROM 'true' AND (a."pagoId" IS NOT NULL OR a.reversado)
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
