/**
 * Planes libres C4: la dueña paga su plan por transferencia.
 *
 * - «Pagar por transferencia» (`instruirTransferencia`) congela la cotización de C3 en un intento INSTRUIDO con su folio y le da la
 *   cuenta. Sólo con el camino nuevo abierto, la cuenta configurada y sin un plan que Stripe cobre (C1). Nunca cierra otro intento (R9).
 * - «Ya te pagué» (`avisarPago`) guarda el comprobante en el almacenamiento privado y deja AVISADO su intento, o uno SIN_INSTRUCCION si
 *   no trae intento o el suyo ya se resolvió o se ligó: un comprobante nunca reabre un aviso resuelto. Sólo pide el estreno del
 *   registro (R3): ni el interruptor, ni la cuenta, ni una tarjeta viva lo frenan. Lo ve el founder en «Avisos de pago» (C5) y lo
 *   confirma C6, con su CAS sobre la misma `revision` que sube aquí.
 * - La pista «pagas tu plan con tarjeta» la decide Stripe (`stripeCobraUnPlan`, r8 #10), fuera de toda transacción y sin candados;
 *   en el aviso se lee después del commit y nunca lo frena. Nunca decide una confirmación: eso lo hace C6 con la revisión completa.
 * - `misIntentos`: lo de los últimos 90 días, sin Stripe (fallo #6).
 */
import { randomInt } from 'node:crypto'
import { formatInTimeZone } from 'date-fns-tz'
import { Prisma, StaffRole, type IntentoDePago } from '@prisma/client'
import logger from '@/config/logger'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { ofertaVigente } from '@/services/billing/planOffer'
import { fechaCorta, registroEstrenado } from '@/services/depositos/depositos.service'
import emailService from '@/services/email.service'
import { buildPrivateFilePath, savePrivateFileAtPath } from '@/services/privateStorage.service'
import { getDestinatariosDelAlta } from '@/services/superadmin/platformSettings.service'
import prisma from '@/utils/prismaClient'
import { errorDeSeleccion } from '../contratoLocal.service'
import { planesLibresAbiertos } from '../pruebaLocal.service'
import { stripeCobraUnPlan } from '../sinPlanQueStripeCobre'
import { cotizar, finPagado, motivoDeLaTransferencia, type Cotizacion, type Opcion } from './cotizacion'

export const NOTA_DE_TRANSFERENCIA = 'Haz una transferencia para el plan y otra para la terminal'
export const MENSAJE_AVISO_SIN_TARJETA = 'Recibimos tu aviso. Te escribimos en cuanto lo confirmemos'
export const MENSAJE_AVISO_CON_TARJETA =
  'Recibimos tu aviso. Como pagas tu plan con tarjeta, no podemos aplicar tu transferencia mientras tu tarjeta siga activa; te escribimos para resolverlo'
/** Fallo #8: el texto de tarjeta viva para el founder. C6 lo exporta desde `confirmar.service.ts` reexportando éste; C5 lo reutiliza. */
export const MENSAJE_CONFIRMAR_CON_TARJETA =
  'Este negocio paga su plan con tarjeta. Espera a que termine su plan para confirmar esta transferencia, o devuélvela.'
/** Fallo #7: la ruta de la dueña sin el camino nuevo; un texto propio que no habla de «empezar». */
export const MENSAJE_TRANSFERENCIA_APAGADA = 'El pago por transferencia todavía no está disponible. Escríbenos.'
const MENSAJE_SIN_CUENTA = 'Por ahora no podemos recibir transferencias. Escríbenos.'
const MENSAJE_CON_TARJETA =
  'Pagas tu plan con tarjeta. Para pagar por transferencia, quita la tarjeta en «Tu plan»: cuando termine el mes que ya pagaste, podrás pagar por transferencia'
/** E9: en los 3 días tras un rechazo ya no hay mes pagado que esperar: quitarla anula el cobro y la transferencia funciona al momento. */
const MENSAJE_CON_TARJETA_EN_LA_GRACIA =
  'Pagas tu plan con tarjeta. Para pagar por transferencia, quita la tarjeta en «Tu plan»: no volveremos a intentar el cobro'

const MENSAJE_POR_ESTADO: Record<string, string> = {
  NO_LLEGO: 'No encontramos tu depósito. Si ya transferiste, escríbenos',
  EN_DEVOLUCION: 'Importe en revisión',
  DEVUELTO: 'Te devolvimos tu transferencia. Si tienes dudas, escríbenos',
}

const CLIENT_KEY = /^[A-Za-z0-9_-]{8,64}$/
const MAX_BYTES = 10 * 1024 * 1024
const EXTENSION: Record<string, string> = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }
/** Sin 0/O ni 1/I: se dicta y se teclea en el concepto de la transferencia (R27). */
const LETRAS_DEL_FOLIO = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const INTENTOS_DE_FOLIO = 5
const DIA_MS = 86_400_000
const DIAS_QUE_VE_LA_DUENA = 90
const DIAS_DE_UN_INSTRUIDO = 30
const TOPE_DE_LA_LISTA = 100

const esP2002 = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002'
/** Un folio nuevo «AVQ-XXXXXX»; C6 lo usa para el aviso que recibe los comprobantes sobrantes. */
export const folioNuevo = () => `AVQ-${Array.from({ length: 6 }, () => LETRAS_DEL_FOLIO[randomInt(LETRAS_DEL_FOLIO.length)]).join('')}`

/** La cuenta del founder (la misma del pedido de terminales por SPEI); `null` si falta un dato. D4: los correos del plan la usan para el botón. */
export function cuentaParaTransferir(): { beneficiario: string; clabe: string; rfc: string; banco: string } | null {
  const cuenta = {
    beneficiario: process.env.SPEI_RECIPIENT_BENEFICIARY ?? '',
    clabe: process.env.SPEI_RECIPIENT_CLABE ?? '',
    rfc: process.env.SPEI_RECIPIENT_RFC ?? '',
    banco: process.env.SPEI_RECIPIENT_BANK ?? '',
  }
  return Object.values(cuenta).every(v => v.trim()) ? cuenta : null
}

/** Un folio repetido (P2002) se reintenta con otro; cualquier otro error sale tal cual. */
async function conFolio<T>(crear: (folio: string) => Promise<T>): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await crear(folioNuevo())
    } catch (e) {
      if (!esP2002(e) || i >= INTENTOS_DE_FOLIO) throw e
    }
  }
}

export async function instruirTransferencia(
  venueId: string,
  staffId: string,
  /** `motivo` se ignora (B2-S2): lo decide `motivoDeLaTransferencia`. Se acepta para no romper a quien todavía lo manda. */
  i: { motivo?: 'NUEVO' | 'RENOVAR' | 'CAMBIO'; planId: string; opcion?: Opcion; ligaToken?: string; keepStaffVenueIds?: string[] },
): Promise<{ intento: IntentoDePago; cuenta: { beneficiario: string; clabe: string; rfc: string; banco: string }; nota: string }> {
  if (!planesLibresAbiertos(await ofertaVigente())) throw new ConflictError(MENSAJE_TRANSFERENCIA_APAGADA, 'PLANES_LIBRES_APAGADO')
  // B (founder, 20-dic): sin el registro de depósitos estrenado no hay transferencia (el aviso de abajo lo exige igual).
  if (!(await registroEstrenado())) throw new ConflictError(MENSAJE_TRANSFERENCIA_APAGADA, 'PLANES_LIBRES_APAGADO')
  const cuenta = cuentaParaTransferir()
  if (!cuenta) throw new ConflictError(MENSAJE_SIN_CUENTA, 'TRANSFERENCIA_NO_DISPONIBLE')

  const ahora = new Date()
  const motivo = await motivoDeLaTransferencia(prisma, venueId, i.planId, ahora)
  const cotizacion = await cotizar(
    prisma,
    venueId,
    { motivo, planId: i.planId, ...(i.opcion ? { opcion: i.opcion } : {}), ...(i.ligaToken ? { ligaToken: i.ligaToken } : {}) },
    ahora,
  )
  // Fuera de toda transacción y sin candados. `PLAN_ABSORBE_SUELTA` y el 503 salen tal cual (fallo #2).
  if (await stripeCobraUnPlan(venueId, prisma, cotizacion.featureCodes)) {
    // En la gracia (lo pagado ya terminó) el texto no promete un mes que ya pasó.
    const fin = await finPagado(prisma, venueId)
    throw new ConflictError(fin && fin <= new Date() ? MENSAJE_CON_TARJETA_EN_LA_GRACIA : MENSAJE_CON_TARJETA, 'PLAN_CLASICO_CON_TARJETA')
  }

  const keep = [...new Set(i.keepStaffVenueIds ?? [])]
  if (keep.length) {
    const [validos, duena] = await Promise.all([
      prisma.staffVenue.findMany({
        where: { venueId, active: true, role: { not: StaffRole.SUPERADMIN }, id: { in: keep } },
        select: { id: true },
        take: keep.length,
      }),
      prisma.staffVenue.findFirst({
        where: { venueId, active: true, role: StaffRole.OWNER },
        select: { id: true },
        orderBy: { startDate: 'asc' },
      }),
    ])
    // Ola r7 (ronda 1, M2): el destino es un plan de pago; con su tope en 2, «tu nuevo plan», nunca «Gratis».
    const error = await errorDeSeleccion(keep, cotizacion.seatCap ?? Infinity, new Set(validos.map(v => v.id)), duena?.id ?? null, false)
    if (error) throw new BadRequestError(error, 'SELECCION_INVALIDA')
  }

  const intento = await conFolio(folio =>
    prisma.$transaction(async tx => {
      const creado = await tx.intentoDePago.create({
        data: {
          venueId,
          folio,
          motivo,
          cotizacion: cotizacion as unknown as Prisma.InputJsonObject,
          importeCents: cotizacion.importeCents,
          origenContratoId: cotizacion.cambio?.origenContratoId ?? null,
          keepStaffVenueIds: keep,
          creadoPorId: staffId,
        },
      })
      await writeLegacyActivityAuditTx(tx, {
        staffId,
        venueId,
        action: 'PLAN_TRANSFERENCIA_INSTRUIDA',
        entity: 'IntentoDePago',
        entityId: creado.id,
        data: { folio, motivo, planId: cotizacion.planId, opcion: cotizacion.opcion, importeCents: cotizacion.importeCents },
      })
      return creado
    }),
  )
  return { intento, cuenta, nota: NOTA_DE_TRANSFERENCIA }
}

export interface AvisoDeLaDuena {
  clientKey: string
  intentoId: string | null
  montoCents: number
  banco: string
  cuentaOrigen: string
  /** `YYYY-MM-DD`, el día de la operación en su banco. */
  fechaOperacion: string
  /**
   * B2-S2 (Codex d3 plan r2 H2): opcional sólo para recuperar. Al recargar, «Tu plan» repite la misma llave sin el archivo (el navegador no
   * lo conserva): si ya hay aviso, se devuelve; si no, 400 `COMPROBANTE_REQUERIDO` y la pantalla pide sólo el archivo.
   */
  archivo?: { buffer: Buffer; mimeType: string }
}

export async function avisarPago(
  venueId: string,
  staffId: string,
  i: AvisoDeLaDuena,
): Promise<{ intento: IntentoDePago; conTarjetaViva: boolean; mensaje: string }> {
  if (!(await registroEstrenado())) throw new ConflictError(MENSAJE_TRANSFERENCIA_APAGADA, 'PLANES_LIBRES_APAGADO')
  if (!CLIENT_KEY.test(i.clientKey))
    throw new BadRequestError('El aviso no trae una llave válida. Vuelve a abrir «Ya te pagué».', 'AVISO_INVALIDO')

  // Reenvío: lo que ya guardó, sin archivo ni correo nuevos.
  const previo = await comprobanteGuardado(venueId, i.clientKey)
  if (previo) return respuesta(previo, venueId)
  const { archivo } = i
  if (!archivo) throw new BadRequestError('Sube tu comprobante.', 'COMPROBANTE_REQUERIDO')

  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { name: true, timezone: true } })
  if (i.fechaOperacion > formatInTimeZone(new Date(), venue?.timezone || 'America/Mexico_City', 'yyyy-MM-dd'))
    throw new BadRequestError('La fecha de la transferencia no puede ser posterior a hoy.', 'AVISO_INVALIDO')
  const ext = EXTENSION[archivo.mimeType]
  if (!ext) throw new BadRequestError('El comprobante va en PDF, PNG, JPG o WEBP.', 'COMPROBANTE_INVALIDO')
  if (archivo.buffer.length > MAX_BYTES) throw new BadRequestError('El comprobante pesa más de 10 MB.', 'COMPROBANTE_INVALIDO')
  if (i.intentoId && !(await prisma.intentoDePago.findFirst({ where: { id: i.intentoId, venueId }, select: { id: true } })))
    throw new NotFoundError('No encontramos ese pago en tu negocio.', 'INTENTO_NO_ENCONTRADO')

  // La ruta sale de la clientKey: dos envíos a la vez escriben la misma; el segundo toma «ya existe» (412) como guardado.
  const archivoPath = buildPrivateFilePath(`planes-libres/${venueId}`, `${i.clientKey}.${ext}`)
  try {
    await savePrivateFileAtPath(archivoPath, archivo.buffer, archivo.mimeType)
  } catch (e) {
    if ((e as { code?: number }).code !== 412) throw e
  }

  let nuevo: Awaited<ReturnType<typeof registrarAviso>>
  for (let vez = 1; ; vez++) {
    try {
      nuevo = await registrarAviso(venueId, staffId, i, { path: archivoPath, mimeType: archivo.mimeType }, folioNuevo())
      break
    } catch (e) {
      if (!esP2002(e)) throw e
      // La misma clientKey llegó dos veces a la vez: el P2002 del segundo devuelve lo del primero. Si no, chocó el folio: otro.
      const primero = await comprobanteGuardado(venueId, i.clientKey)
      if (primero) return respuesta(primero, venueId)
      if (vez >= INTENTOS_DE_FOLIO) throw e
    }
  }

  const r = await respuesta({ intentoId: nuevo.intento.id }, venueId, nuevo.intento)
  await avisarAlEquipo(venueId, venue?.name ?? venueId, { ...nuevo, montoCents: i.montoCents, conTarjetaViva: r.conTarjetaViva })
  return r
}

/** En una transacción: a qué intento va (r7 #9), el comprobante y su `ActivityLog`. */
function registrarAviso(venueId: string, staffId: string, i: AvisoDeLaDuena, guardado: { path: string; mimeType: string }, folio: string) {
  return prisma.$transaction(async tx => {
    // Se ordena con el CAS de C6 en la fila del intento; uno resuelto o ligado no se reabre.
    const tocados = i.intentoId
      ? await tx.intentoDePago.updateMany({
          where: { id: i.intentoId, venueId, estado: { in: ['INSTRUIDO', 'AVISADO'] } },
          data: { estado: 'AVISADO', revision: { increment: 1 } },
        })
      : { count: 0 }
    const sinInstruccion = tocados.count === 0
    const intento = sinInstruccion
      ? await tx.intentoDePago.create({ data: { venueId, folio, motivo: 'SIN_INSTRUCCION', estado: 'AVISADO', creadoPorId: staffId } })
      : await tx.intentoDePago.findUniqueOrThrow({ where: { id: i.intentoId! } })
    const comprobante = await tx.comprobanteDePago.create({
      data: {
        venueId,
        intentoId: intento.id,
        clientKey: i.clientKey,
        archivoPath: guardado.path,
        mimeType: guardado.mimeType,
        montoCents: i.montoCents,
        banco: i.banco,
        cuentaOrigen: i.cuentaOrigen,
        fechaOperacion: new Date(`${i.fechaOperacion}T00:00:00.000Z`),
        creadoPorId: staffId,
      },
    })
    await writeLegacyActivityAuditTx(tx, {
      staffId,
      venueId,
      action: 'PLAN_PAGO_AVISADO',
      entity: 'IntentoDePago',
      entityId: intento.id,
      data: { folio: intento.folio, comprobanteId: comprobante.id, montoCents: i.montoCents, sinInstruccion },
    })
    return { intento, comprobanteId: comprobante.id, sinInstruccion }
  })
}

const comprobanteGuardado = (venueId: string, clientKey: string) =>
  prisma.comprobanteDePago.findUnique({ where: { venueId_clientKey: { venueId, clientKey } }, select: { intentoId: true } })

/** Su intento y su mensaje. La pista de tarjeta la decide Stripe y nunca frena el aviso (R3): si no responde, sin tarjeta. */
async function respuesta(c: { intentoId: string }, venueId: string, leido?: IntentoDePago) {
  const intento = leido ?? (await prisma.intentoDePago.findFirst({ where: { id: c.intentoId, venueId } }))
  if (!intento) throw new NotFoundError('No encontramos ese pago en tu negocio.', 'INTENTO_NO_ENCONTRADO')
  const conTarjetaViva = await stripeCobraUnPlan(venueId).catch(e => {
    logger.warn('planes libres: no se pudo leer si paga con tarjeta; el aviso sigue como sin tarjeta', {
      venueId,
      intentoId: intento.id,
      error: e instanceof Error ? e.message : String(e),
    })
    return false
  })
  return { intento, conTarjetaViva, mensaje: conTarjetaViva ? MENSAJE_AVISO_CON_TARJETA : MENSAJE_AVISO_SIN_TARJETA }
}

/** Después del commit. Si falla, sólo el log: el aviso ya está en «Avisos de pago» (residuo aceptado de r6). */
async function avisarAlEquipo(
  venueId: string,
  venueName: string,
  a: { intento: IntentoDePago; comprobanteId: string; sinInstruccion: boolean; montoCents: number; conTarjetaViva: boolean },
): Promise<void> {
  try {
    const destinatarios = await getDestinatariosDelAlta()
    if (!destinatarios.length) {
      logger.warn('planes libres: aviso de pago sin destinatarios de avisos internos', { venueId, intentoId: a.intento.id })
      return
    }
    const base = (process.env.SUPERADMIN_URL || 'https://superadmin.avoqado.io').replace(/\/$/, '')
    for (const to of destinatarios) {
      const salio = await emailService.sendAvisoDePagoEmail(to, {
        venueName,
        folio: a.intento.folio,
        montoCents: a.montoCents,
        importeEsperadoCents: a.intento.importeCents,
        sinInstruccion: a.sinInstruccion,
        avisoDeTarjeta: a.conTarjetaViva ? MENSAJE_CONFIRMAR_CON_TARJETA : null,
        url: `${base}/planes-libres/avisos-de-pago/${a.intento.id}`,
        // Resend no acepta la misma llave con otro destinatario: una por persona.
        idempotencyKey: `aviso-de-pago-${a.comprobanteId}:${to}`,
      })
      // `sendEmail` no lanza: devuelve false y su log no trae el folio.
      if (!salio)
        logger.warn('planes libres: no salió el correo del aviso de pago (el aviso ya quedó)', {
          venueId,
          intentoId: a.intento.id,
          folio: a.intento.folio,
          to,
        })
    }
  } catch (e) {
    logger.error('planes libres: no salió el correo del aviso de pago (el aviso ya quedó)', {
      venueId,
      intentoId: a.intento.id,
      error: e instanceof Error ? e.message : String(e),
    })
  }
}

export interface IntentoParaLaDuena {
  id: string
  folio: string
  motivo: string
  estado: string
  planName: string | null
  importeCents: number | null
  createdAt: Date
  /** El texto para la dueña; `null` en un INSTRUIDO (la pantalla enseña su importe y su folio). */
  mensaje: string | null
  /** B2-S2 (Codex d3 plan r3 H10): 1, 3 o 12 meses de su cotización; null en un CAMBIO (ése lleva `dias`) o sin cotización. */
  opcion: Opcion | null
  /** Los días que cubre un CAMBIO; null en lo demás. */
  dias: number | null
  /**
   * Un INSTRUIDO deja de listarse a los 30 días (R9): ésta es esa fecha. No caduca el dinero: un aviso tardío o sin instrucción se recibe
   * y se concilia igual. Null en los demás estados.
   */
  seMuestraHasta: Date | null
}

/** Los de los últimos 90 días, sin los LIGADO ni los INSTRUIDO de más de 30 días (R9, R16). Sin Stripe (fallo #6). */
export async function misIntentos(venueId: string): Promise<{ intentos: IntentoParaLaDuena[]; total: number }> {
  const ahora = Date.now()
  const where: Prisma.IntentoDePagoWhereInput = {
    venueId,
    OR: [
      // Un aviso sin resolver nunca se cae de la lista (revisión #3).
      { estado: 'AVISADO' },
      { estado: { notIn: ['INSTRUIDO', 'LIGADO'] }, createdAt: { gte: new Date(ahora - DIAS_QUE_VE_LA_DUENA * DIA_MS) } },
      { estado: 'INSTRUIDO', createdAt: { gte: new Date(ahora - DIAS_DE_UN_INSTRUIDO * DIA_MS) } },
    ],
  }
  const [filas, total] = await Promise.all([
    prisma.intentoDePago.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: TOPE_DE_LA_LISTA,
      select: { id: true, folio: true, motivo: true, estado: true, cotizacion: true, importeCents: true, createdAt: true },
    }),
    prisma.intentoDePago.count({ where }),
  ])
  const ultimo = filas.some(f => f.estado === 'CONFIRMADO') ? await ultimoConfirmado(venueId) : null
  return {
    total,
    intentos: filas.map(f => {
      const cotizacion = f.cotizacion as unknown as Cotizacion | null
      const planName = cotizacion?.planName ?? null
      const mensaje =
        f.estado === 'AVISADO'
          ? MENSAJE_AVISO_SIN_TARJETA
          : f.estado === 'CONFIRMADO'
            ? f.id === ultimo?.id && ultimo.pagadoHasta
              ? `Confirmamos tu pago. Tu plan ${planName ? `${planName} ` : ''}está pagado hasta el ${ultimo.pagadoHasta}`
              : 'Confirmamos tu pago'
            : (MENSAJE_POR_ESTADO[f.estado] ?? null)
      return {
        id: f.id,
        folio: f.folio,
        motivo: f.motivo,
        estado: f.estado,
        planName,
        importeCents: f.importeCents,
        createdAt: f.createdAt,
        mensaje,
        opcion: cotizacion?.opcion ?? null,
        dias: cotizacion?.cambio?.dias ?? null,
        seMuestraHasta: f.estado === 'INSTRUIDO' ? new Date(f.createdAt.getTime() + DIAS_DE_UN_INSTRUIDO * DIA_MS) : null,
      }
    }),
  }
}

/**
 * «Pagado hasta» = `finPagado` (fallo #4), en la zona del negocio. Es del negocio entero, así que sólo lo lleva el último CONFIRMADO
 * (por confirmación): tras un CAMBIO, el del plan anterior no dice la fecha del nuevo (revisión #13).
 */
async function ultimoConfirmado(venueId: string): Promise<{ id: string; pagadoHasta: string | null } | null> {
  const [ultimo, fin, venue] = await Promise.all([
    prisma.intentoDePago.findFirst({
      where: { venueId, estado: 'CONFIRMADO' },
      orderBy: [{ cerradoEn: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    }),
    finPagado(prisma, venueId),
    prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }),
  ])
  return ultimo && { id: ultimo.id, pagadoHasta: fin ? fechaCorta(fin, venue?.timezone) : null }
}
