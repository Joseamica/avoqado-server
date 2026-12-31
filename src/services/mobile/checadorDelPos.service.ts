/**
 * El reloj checador del POS y de la terminal de cobro sin internet (hz:45c542ef:D4, hz:47a60776:D2). ANDROID, WINDOWS y la TPV guardan cada
 * checada en el aparato ANTES de mandarla, con su llave (UUID), su hora y la firma de quien se identificó, y la suben aquí: al momento si hay
 * red, o días después. Una sola puerta para todas (entrada, salida, inicio y regreso del descanso). La persona sale de la firma, no de lo que
 * diga la app, y no hace falta sesión.
 *
 * - La hora es la del toque. Si no se puede saber, se rechaza (HORA_FUERA_DE_RANGO): nunca se guarda con la hora en que llegó.
 * - Entrada y salida son las de la App de campo (`checadaDeCampo.service.ts`) con `delPos`; los descansos van aquí, con el mismo candado.
 * - Un rechazo que la caja ya no reintenta queda en la bitácora: la persona trabajó y su gerente tiene que poder verlo.
 *
 * Promesa y mapa de entradas: workspace `docs/audit/2026-12-25-checador-y-relevo-sin-red/promesa.md`.
 */
import { type Prisma, TimeEntryStatus } from '@prisma/client'
import logger from '../../config/logger'
import AppError, { ConflictError, NotFoundError, ValidationError } from '../../errors/AppError'
import { checadaDelPosSchema, type ChecadaDelPosBody, type ChecadasDelPosBody } from '../../schemas/mobile/checadorDelPos.schema'
import type { EntradaDeCampoBody } from '../../schemas/tpv/campo.schema'
import { firmarChecador, leerFirmaDelChecador } from '../../security'
import prisma from '../../utils/prismaClient'
import { logAction } from '../dashboard/activity-log.service'
import { decodificarSelfie, guardarSelfieDeEntrada } from '../dashboard/fotoDeEntrada'
import { deletePrivateFile } from '../privateStorage.service'
import { horaDelToque, horaPorEdad, llegadaDeLaPeticion } from '../shared/horaRealDelAparato'
import {
  anotarCierres,
  cerrarOlvidadasAntesDeChecar,
  cerrarSalidasOlvidadasDe,
  type SalidaOlvidadaCerrada,
  vigenciaDelTurno,
} from '../shared/salidaOlvidada'
import { registrarToque } from '../shared/toquesDeDescanso'
import {
  candadoDeLaChecada,
  type DelPos,
  registrarEntradaDeCampo,
  registrarSalidaDeCampo,
  yaTieneSalida,
} from '../tpv/campo/checadaDeCampo.service'

interface Quien {
  venueId: string
  staffId: string
}

/**
 * Una app de antes que se quedó con la llave de otro intento, y cuyo inicio se registró segundos después de su regreso: no se sabe cuál fue
 * primero. Las nuevas mandan los dos toques con su hora.
 */
const SIN_SABER_CUAL_FUE_PRIMERO_MS = 2 * 60_000

/** Los rechazos que la caja reintenta (otra checada puede venir en camino); los demás van a «Por revisar» y a la bitácora. */
const SE_REINTENTAN = new Set([
  'YA_TIENE_ENTRADA',
  'ENTRADA_NO_ENCONTRADA',
  'ENTRADA_SE_ENCIMA',
  'DESCANSO_NO_ENCONTRADO',
  'CHECADA_EN_PROCESO',
])
/** Definitivo, pero la salida que cerró su turno ya lo dejó en la bitácora. */
const YA_ANOTADA = 'ENTRADA_REPETIDA'

/** La firma con que ESTE aparato subirá las checadas de la persona que se acaba de identificar; sólo si ya está registrado en la sucursal. */
export async function firmaParaLaCaja(venueId: string, staffId: string, deviceUid: string | undefined): Promise<string | undefined> {
  if (!deviceUid) return undefined
  const aparato = await prisma.terminal.findUnique({ where: { venueId_deviceUid: { venueId, deviceUid } }, select: { id: true } })
  return aparato ? firmarChecador({ staffId, venueId, deviceUid }) : undefined
}

/**
 * El turno abierto de la persona aquí, con su descanso abierto, y cuándo se leyó (microsegundos, reloj de la base). Con el candado de la persona:
 * ninguna checada se está guardando a la vez, y de dos respuestas la de número mayor es la más nueva, lleguen como lleguen a la caja. Y con la
 * fila del turno: `break/start` y el cierre automático no toman ese candado, y entraban entre leer el turno y leer su descanso (r14 #2).
 * [vigenteHasta]: cuándo lo cerrará el sistema si nadie marca la salida (`null`: nunca). Es para la hoja sin internet.
 *
 * Todo sale de la misma lectura, o de ninguna: a medias, la caja tendría que adivinar lo que falta (hz:47a60776:D7, código r10). El que ya pasó su
 * hora no está abierto, aunque el sistema todavía no lo cierre: la entrada que olvidó ayer puede subir apenas hoy, y no la dejaría marcar la de
 * hoy (r11 #1). Aquí no se cierra nada: lo que se acaba de contestar de esa checada dejaría de ser cierto (r12).
 *
 * [rechazo]: el renglón de la bitácora de lo que se le va a rechazar. Va en la misma transacción: si no queda, tampoco se contesta.
 */
export async function turnoAbierto(q: Quien, rechazo?: Prisma.ActivityLogUncheckedCreateInput) {
  return prisma.$transaction(async tx => {
    await candadoDeLaChecada(tx, q.staffId)
    await tx.$queryRaw`
      SELECT id FROM "time_entries"
       WHERE "staffId" = ${q.staffId} AND "venueId" = ${q.venueId} AND status IN ('CLOCKED_IN', 'ON_BREAK') FOR SHARE`
    const [{ leidoEn }] = await tx.$queryRaw<[{ leidoEn: number }]>`
      SELECT floor(extract(epoch FROM clock_timestamp()) * 1000000)::float8 AS "leidoEn"`
    const turno = await tx.timeEntry.findFirst({
      where: { ...q, status: { in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK] } },
      include: { breaks: { where: { endTime: null }, orderBy: { startTime: 'desc' }, take: 1 } },
    })
    const vigenteHasta = turno && (await vigenciaDelTurno(tx, { ...q, clockInTime: turno.clockInTime }))
    if (rechazo) await tx.activityLog.create({ data: rechazo })
    const yaPaso = vigenteHasta && +vigenteHasta * 1000 <= leidoEn
    return { turno: yaPaso ? null : turno, leidoEn, vigenteHasta }
  })
}

/** Cómo quedó la persona, para que la caja lo enseñe tal cual en vez de deducirlo de sus toques: otro aparato pudo subir algo. */
async function comoQuedo(q: Quien, rechazo?: Prisma.ActivityLogUncheckedCreateInput) {
  const { turno, leidoEn, vigenteHasta } = await turnoAbierto(q, rechazo)
  const descanso = turno?.breaks[0]
  return {
    turno: turno && {
      timeEntryId: turno.id,
      clockInTime: turno.clockInTime.toISOString(),
      llaveEntrada: turno.llaveEntrada,
      vigenteHasta: vigenteHasta && vigenteHasta.toISOString(),
      descanso: descanso ? (descanso.llaveInicio ?? descanso.id) : null,
    },
    leidoEn,
  }
}

/** POST /mobile/venues/:venueId/time-clock/registrar. */
export async function registrarChecadaDelPos(venueId: string, v: ChecadaDelPosBody) {
  const llegada = llegadaDeLaPeticion()
  const porEdad = horaPorEdad(v.edadMs)
  const hora = porEdad ?? horaDelToque(v.ocurrioAt)
  const de = leerFirmaDelChecador(v.firma, venueId, hora ?? llegada)
  if (!de) {
    logger.warn('⏰ [CHECADOR POS] Checada con una firma que no vale', { venueId, tipo: v.tipo, llave: v.llave, hora: hora?.toISOString() })
    throw new ValidationError('No pudimos comprobar de quién es esta checada.', 'FIRMA_INVALIDA')
  }
  const q: Quien = { venueId, staffId: de.staffId }
  const delPos: DelPos = { nota: v.nota ?? undefined, origen: de.origen, aparato: de.deviceUid }

  try {
    if (!hora) throw new ValidationError('No pudimos saber a qué hora se hizo esta checada.', 'HORA_FUERA_DE_RANGO')
    await exigirQueTrabajabaAqui(q, hora)
    // Con `ahora` = la llegada, la ventana de campo (7 días) mide lo mismo que la de arriba: la hora nunca se cambia por la de llegada.
    const cuando = { ocurrioAt: hora.toISOString(), origenHora: porEdad ? ('RELOJ_ANCLADO' as const) : ('RELOJ_DEL_CELULAR' as const) }
    const deCual = { timeEntryId: v.timeEntryId ?? undefined, llaveEntrada: v.llaveEntrada ?? undefined }
    const donde = { latitude: v.latitude, longitude: v.longitude, accuracy: v.accuracy }
    const guardar = () => {
      switch (v.tipo) {
        case 'ENTRADA':
          return registrarEntrada(q, v, { ...cuando, ...donde }, llegada, delPos)
        case 'SALIDA':
          return registrarSalidaDeCampo(
            q,
            {
              llave: v.llave,
              ...cuando,
              ...deCual,
              ...donde,
              checkOutPhotoUrl: v.checkOutPhotoUrl,
              depositPhotoUrl: v.depositPhotoUrl,
              skipReason: v.skipReason,
            },
            llegada,
            { ...delPos, entradaDeAntes: v.entradaDeAntes ?? undefined, entradasSinConfirmar: v.entradasSinConfirmar ?? undefined },
          )
        case 'INICIO_DESCANSO':
        case 'FIN_DESCANSO':
          return registrarDescanso(q, v, { hora, delAparato: !porEdad }, llegada)
      }
    }
    const quedo = await guardar()
    const ahora = await comoQuedo(q)
    // Para la terminal, que no lee el turno: esa entrada ya no está abierta. Sale de `ahora`: entre guardarla y leerlo pudo salir en otro aparato.
    const yaTerminada = v.tipo === 'ENTRADA' && 'timeEntryId' in quedo && ahora.turno?.timeEntryId !== quedo.timeEntryId
    return { ...quedo, ...(yaTerminada && { yaTerminada }), ahora }
  } catch (error) {
    if (!(error instanceof AppError) || error.statusCode >= 500) throw error
    const definitivo = error.code !== YA_ANOTADA && !SE_REINTENTAN.has(error.code ?? '')
    // Si no se pudo leer o anotar, no se contesta el rechazo: la caja lo repite.
    const ahora = await comoQuedo(
      q,
      definitivo
        ? {
            ...q,
            action: 'TIME_ENTRY_OFFLINE_REJECTED',
            entity: 'TimeEntry',
            entityId: v.timeEntryId,
            data: {
              tipo: v.tipo,
              razon: error.code ?? error.message,
              hora: (hora ?? new Date(v.ocurrioAt)).toISOString(),
              llave: v.llave,
              aparato: de.deviceUid,
            },
          }
        : undefined,
    )
    // `hora`: la del toque, con el reloj de aquí. Con ella la caja lo compara con el turno sin usar el suyo, que puede ir corrido.
    error.details = { ...(error.details as object | undefined), hora: hora?.toISOString(), ahora }
    throw error
  }
}

/**
 * POST …/time-clock/registrar-juntas (hz:47a60776:D7): lo que la caja tiene por subir de una persona, en el orden en que lo tocó. Es lo mismo que
 * mandarlas una por una, cada una con su firma; juntas, la caja sabe cómo quedó la persona con TODO lo que tenía de ella (el `ahora` de la última) y
 * no lo suma por su cuenta. En la primera que no se sabe cómo quedó se detiene, y la caja ve cuáles faltan. La mal formada se rechaza sola.
 */
export async function registrarChecadasDelPos(venueId: string, checadas: ChecadasDelPosBody['checadas']) {
  const dichas: { llave: unknown; status: number; cuerpo: object }[] = []
  for (const checada of checadas) {
    const { llave } = checada
    const leida = checadaDelPosSchema.shape.body.safeParse(checada)
    if (!leida.success) {
      dichas.push({ llave, status: 400, cuerpo: { message: leida.error.issues[0].message } })
      continue
    }
    try {
      const quedo = await registrarChecadaDelPos(venueId, leida.data)
      dichas.push({ llave, status: quedo.repetida ? 200 : 201, cuerpo: quedo })
    } catch (error) {
      if (!(error instanceof AppError) || error.statusCode >= 500 || error.code === 'CHECADA_EN_PROCESO') {
        logger.error('⏰ [CHECADOR POS] No se supo cómo quedó una checada; las que siguen se quedan en la caja', { venueId, llave, error })
        break
      }
      dichas.push({ llave, status: error.statusCode, cuerpo: { message: error.message, code: error.code, details: error.details } })
    }
  }
  return dichas
}

/** Lo que alguien trabajó antes de que lo dieran de baja se guarda aunque suba después (la base sella `endDate` en toda baja). */
async function exigirQueTrabajabaAqui(q: Quien, hora: Date) {
  const puesto = await prisma.staffVenue.findUnique({
    where: { staffId_venueId: q },
    select: { active: true, endDate: true, staff: { select: { active: true } } },
  })
  const trabajaba = puesto && ((puesto.active && puesto.staff.active) || (puesto.endDate !== null && puesto.endDate > hora))
  if (!trabajaba) throw new ConflictError('Esta persona ya no trabajaba aquí a esa hora.', 'PERSONA_DADA_DE_BAJA')
}

/** La entrada y su foto. La foto se sube antes del candado (tarda) y se borra si no quedó ligada a la entrada. */
async function registrarEntrada(
  q: Quien,
  v: ChecadaDelPosBody,
  cuando: Pick<EntradaDeCampoBody, 'ocurrioAt' | 'origenHora' | 'latitude' | 'longitude' | 'accuracy'>,
  llegada: Date,
  delPos: DelPos,
) {
  const foto = v.checkInPhoto ? decodificarSelfie(v.checkInPhoto) : null
  // La salida que olvidó ayer se cierra ya: si no, «sigue adentro» y la foto de hoy se tiraba.
  if (foto) await cerrarOlvidadasAntesDeChecar(q.staffId, 'ENTRADA', llegada)
  // Un reintento, o quien ya está adentro, no la vuelve a subir. Es sólo un atajo: lo que manda es la revisión dentro del candado.
  const sobra =
    foto &&
    (await prisma.timeEntry.findFirst({
      where: {
        staffId: q.staffId,
        OR: [{ llaveEntrada: v.llave }, { venueId: q.venueId, status: { in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK] } }],
      },
      select: { id: true },
    }))
  let ruta = foto && !sobra ? await guardarSelfieDeEntrada({ ...q, foto }) : null
  let ligada = false
  let enDuda: unknown = null
  try {
    const fotos = { checkInPhotoUrl: ruta ?? v.checkInPhotoUrl, facadePhotoUrl: v.facadePhotoUrl }
    const r = await registrarEntradaDeCampo(q, { llave: v.llave, ...cuando, ...fotos }, llegada, delPos)
    ligada = !r.repetida && ruta !== null
    if (!foto) return r
    const yaTiene = async () =>
      !!(await prisma.timeEntry.findUnique({ where: { id: r.timeEntryId }, select: { checkInPhotoUrl: true } }))?.checkInPhotoUrl
    // Se creyó de sobra y a la entrada le falta: el turno abierto se cerró mientras ésta esperaba el candado, o el intento anterior no
    // alcanzó a ligarla (Codex c5 #7, c6 #4).
    if (sobra && !(await yaTiene())) {
      ruta = await guardarSelfieDeEntrada({ ...q, foto })
      const suya = { id: r.timeEntryId, checkInPhotoUrl: null }
      ligada = ruta !== null && (await prisma.timeEntry.updateMany({ where: suya, data: { checkInPhotoUrl: ruta } })).count === 1
    }
    // La caja suelta su copia de la foto cuando sabe que quedó guardada.
    return { ...r, fotoGuardada: ligada || (await yaTiene()) }
  } catch (error) {
    if (!(error instanceof AppError)) enDuda = error
    throw error
  } finally {
    if (ruta && !ligada) {
      const anotar = (error: unknown) =>
        logAction({
          ...q,
          action: 'CLOCK_IN_PHOTO_ORPHANED',
          entity: 'TimeEntry',
          data: { path: ruta, error: error instanceof Error ? error.message : String(error) },
        })
      // Sin respuesta de la base no se sabe si la ligó, ni preguntándole: puede ligarla después (Codex c7 #2 y c8 #2). Ésa no se borra.
      if (enDuda) void anotar(enDuda)
      else void deletePrivateFile(ruta).catch(anotar)
    }
  }
}

/**
 * Iniciar o terminar un descanso, a la hora de su toque. Cada toque se guarda y los descansos se vuelven a calcular (`toquesDeDescanso.ts`): da lo
 * mismo en qué orden suban dos aparatos.
 *
 * Si su entrada todavía no sube, el toque la espera guardado, y la app lo da por hecho con `guardado: true`. Eso sólo lo entiende la que manda
 * `sinEsperar`; a las de antes se les pide reintentar, como siempre.
 */
async function registrarDescanso(
  q: Quien,
  { tipo, llave, descanso, sinEsperar }: ChecadaDelPosBody,
  { hora, delAparato }: { hora: Date; delAparato: boolean },
  llegada: Date,
) {
  let cerradas: SalidaOlvidadaCerrada[] = []
  const resultado = await prisma.$transaction(async tx => {
    await candadoDeLaChecada(tx, q.staffId)
    cerradas = await cerrarSalidasOlvidadasDe(tx, q.staffId, llegada, 'IDENTIFICAR')
    const r = await registrarToque(tx, q, {
      tipo: tipo === 'INICIO_DESCANSO' ? 'INICIO' : 'REGRESO',
      llave,
      hora,
      horaDelAparato: delAparato,
      nombra: tipo === 'FIN_DESCANSO' ? (descanso ?? null) : null,
    })
    // Regresó al día siguiente de un turno que cerró el sistema: sus horas no se estiran. Queda «por revisar» en la caja y en la bitácora. Si no
    // nombra ése, puede ser de hoy y venir antes que su entrada: la app que sabe esperar lo deja guardado.
    const deAyer = tipo === 'FIN_DESCANSO' && !r.turno && r.ultimo?.autoClockOut ? r.renglones.at(-1) : undefined
    if (deAyer?.fin === null && (!sinEsperar || deAyer.llave === r.nombra)) throw yaTieneSalida(r.ultimo!)
    if (r.inicioEnCamino && !sinEsperar && !r.renglones.some(b => b.llaveFin === llave)) {
      const pegado = r.renglones.some(b => !b.fin && b.inicio > hora && +b.inicio - +hora < SIN_SABER_CUAL_FUE_PRIMERO_MS)
      if (pegado) throw new ConflictError('Toca otra vez «Terminar descanso».', 'DESCANSO_POR_REVISAR')
      // El inicio de un descanso puede venir atrás de su propio regreso: la caja lo reintenta en vez de darlo por hecho.
      throw new NotFoundError('No encontramos ese descanso.', 'DESCANSO_NO_ENCONTRADO')
    }
    const timeEntryId = (r.turno ?? (sinEsperar ? null : r.ultimo))?.id
    if (!timeEntryId && !sinEsperar) throw new NotFoundError('No tienes entrada registrada.', 'ENTRADA_NO_ENCONTRADA')
    return { ...(timeEntryId ? { timeEntryId } : { guardado: true }), repetida: r.repetida, hora: r.hora.toISOString() }
  })
  anotarCierres(cerradas)
  return resultado
}
