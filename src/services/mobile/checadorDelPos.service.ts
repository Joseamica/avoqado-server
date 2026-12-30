/**
 * El reloj checador del POS y de la terminal de cobro sin internet (hz:45c542ef:D4, hz:47a60776:D2). ANDROID, WINDOWS y la TPV guardan cada
 * checada en el aparato ANTES de mandarla, con su llave (UUID), su hora y la firma de quien se identificó, y la suben aquí: al momento si hay
 * red, o días después. Una sola puerta para las tres (entrada, salida y regreso del descanso; iniciarlo pide internet y va por `break/start`). La persona sale de la firma, no de lo que diga la app, y no hace falta sesión.
 *
 * - La hora es la del toque. Si no se puede saber, se rechaza (HORA_FUERA_DE_RANGO): nunca se guarda con la hora en que llegó.
 * - Entrada y salida son las de la App de campo (`checadaDeCampo.service.ts`) con `delPos`; el regreso va aquí, con el mismo candado.
 * - Un rechazo que la caja ya no reintenta queda en la bitácora: la persona trabajó y su gerente tiene que poder verlo.
 *
 * Promesa y mapa de entradas: workspace `docs/audit/2026-12-25-checador-y-relevo-sin-red/promesa.md`.
 */
import { Prisma, TimeEntryStatus } from '@prisma/client'
import logger from '../../config/logger'
import AppError, { ConflictError, NotFoundError, ValidationError } from '../../errors/AppError'
import type { ChecadaDelPosBody } from '../../schemas/mobile/checadorDelPos.schema'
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
  limiteDeUnCierre,
  type SalidaOlvidadaCerrada,
} from '../shared/salidaOlvidada'
import {
  candadoDeLaChecada,
  type DelPos,
  llaveReusada,
  MAX_HORAS,
  registrarEntradaDeCampo,
  registrarSalidaDeCampo,
  terminadoPorElSistema,
  yaTieneSalida,
} from '../tpv/campo/checadaDeCampo.service'

interface Quien {
  venueId: string
  staffId: string
}

/**
 * La hora de un toque trae lo que tardó su petición: entre un regreso y un descanso que empezó a menos de esto no se sabe cuál fue primero. Si la
 * caja no dice que es ése, no se adivina: queda por revisar (`docs/audit/2026-12-25-checador-y-relevo-sin-red/direccion.md`, workspace).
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
    switch (v.tipo) {
      case 'ENTRADA':
        return await registrarEntrada(q, v, { ...cuando, ...donde }, llegada, delPos)
      case 'SALIDA':
        return await registrarSalidaDeCampo(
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
      default:
        return await registrarRegreso(q, v, { hora, delAparato: !porEdad }, llegada)
    }
  } catch (error) {
    if (error instanceof AppError && error.statusCode < 500 && error.code !== YA_ANOTADA && !SE_REINTENTAN.has(error.code ?? '')) {
      await logAction({
        staffId: q.staffId,
        venueId,
        action: 'TIME_ENTRY_OFFLINE_REJECTED',
        entity: 'TimeEntry',
        entityId: v.timeEntryId ?? undefined,
        data: {
          tipo: v.tipo,
          razon: error.code ?? error.message,
          hora: (hora ?? new Date(v.ocurrioAt)).toISOString(),
          llave: v.llave,
          aparato: de.deviceUid,
        },
      })
    }
    throw error
  }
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

/** El inicio de un descanso puede venir atrás de su propio regreso: la caja lo reintenta en vez de darlo por hecho. */
const descansoEnCamino = () => new NotFoundError('No encontramos ese descanso.', 'DESCANSO_NO_ENCONTRADO')

/**
 * «Regresé» del descanso, a su hora. Iniciar uno pide internet (founder, 26-dic: workspace `docs/audit/2026-12-25-checador-y-relevo-sin-red/
 * direccion.md`), así que cuando éste sube el SERVIDOR ya conoce todos los que empezaron antes: termina el de esa hora si sigue abierto, si lo
 * terminó el sistema al cerrar el turno o si alguien marcó un regreso más tarde en otro aparato (vale el primero). Si a esa hora no estaba en
 * descanso, contesta bien y no cambia nada. Por eso da lo mismo en qué orden suban dos aparatos.
 */
async function registrarRegreso(
  q: Quien,
  { llave, descanso: conocido }: ChecadaDelPosBody,
  { hora, delAparato }: { hora: Date; delAparato: boolean },
  llegada: Date,
) {
  let cerradas: SalidaOlvidadaCerrada[] = []
  const resultado = await prisma.$transaction(async tx => {
    await candadoDeLaChecada(tx, q.staffId)

    // La misma otra vez. Una petición que se quedó atorada llega con una hora más tarde que la de su toque: no termina el descanso siguiente.
    const mismo = await tx.timeEntryBreak.findUnique({
      where: { llaveFin: llave },
      select: { endTime: true, timeEntry: { select: { id: true, staffId: true, venueId: true } } },
    })
    if (mismo) {
      if (mismo.timeEntry.staffId !== q.staffId || mismo.timeEntry.venueId !== q.venueId) throw llaveReusada()
      return { timeEntryId: mismo.timeEntry.id, repetida: true, hora: mismo.endTime!.toISOString() }
    }

    cerradas = await cerrarSalidasOlvidadasDe(tx, q.staffId, llegada, 'IDENTIFICAR')

    // El último descanso que empezó aquí antes de esa hora, sea del turno que sea: lo que la caja crea del turno puede ser viejo (Codex c6 #1).
    // Sin ninguno no hay nada que terminar; la entrada es sólo para contestar.
    const select = { id: true, startTime: true, timeEntryId: true, corregidoAt: true }
    const nombrado = conocido
      ? await tx.timeEntryBreak.findFirst({ where: { timeEntry: q, OR: [{ id: conocido }, { llaveInicio: conocido }] }, select })
      : null
    const enCamino = !!conocido && !nombrado
    const ultimo = await tx.timeEntryBreak.findFirst({
      where: {
        timeEntry: q,
        // El margen es por lo que tarda en registrarse un inicio; el que movió el gerente empieza a la hora que él puso.
        OR: [
          { startTime: { lte: hora } },
          { corregidoAt: null, startTime: { lte: new Date(hora.getTime() + SIN_SABER_CUAL_FUE_PRIMERO_MS) } },
        ],
      },
      orderBy: { startTime: 'desc' },
      select,
    })
    // El que corrigió el gerente (hz:47a60776:D8) se queda como él lo dejó, y como ya no empieza cuando la caja cree, no se elige por su nombre.
    const descanso = nombrado && !nombrado.corregidoAt && (!ultimo || nombrado.startTime > ultimo.startTime) ? nombrado : ultimo
    if (descanso?.corregidoAt) {
      if (enCamino) throw descansoEnCamino()
      return { timeEntryId: descanso.timeEntryId, repetida: false, hora: hora.toISOString() }
    }
    if (descanso && descanso.id !== nombrado?.id && hora.getTime() - descanso.startTime.getTime() < SIN_SABER_CUAL_FUE_PRIMERO_MS) {
      throw new ConflictError('Toca otra vez «Terminar descanso».', 'DESCANSO_POR_REVISAR')
    }
    const id =
      descanso?.timeEntryId ??
      (
        await tx.timeEntry.findFirst({
          where: { ...q, clockInTime: { lte: hora } },
          orderBy: { clockInTime: 'desc' },
          select: { id: true },
        })
      )?.id
    if (!id) throw new NotFoundError('No tienes entrada registrada.', 'ENTRADA_NO_ENCONTRADA')
    // La checada primero y el descanso después, como todos los que cierran un turno. Con su fila tomada, la PAX y el cierre automático
    // (que no usan el candado de la persona) esperan, y lo que se lee aquí ya no cambia.
    await tx.$queryRaw`SELECT id FROM "time_entries" WHERE id = ${id} FOR UPDATE`
    const e = await tx.timeEntry.findUniqueOrThrow({
      where: { id },
      select: {
        id: true,
        clockInTime: true,
        clockOutTime: true,
        autoClockOut: true,
        limiteOlvidada: true,
        editedBy: true,
        validationStatus: true,
        venue: { select: { timezone: true } },
        breaks: { select: { id: true, startTime: true, endTime: true, llaveFin: true, corregidoAt: true }, orderBy: { startTime: 'asc' } },
      },
    })
    const cierre = e.clockOutTime
    const suyo = e.breaks.find(b => b.id === descanso?.id)
    // Si el SERVIDOR tardó en registrar el inicio, quedó después de su propio regreso: dura cero, no se queda abierto (Codex c9 #2).
    const fin = suyo && suyo.startTime > hora ? suyo.startTime : hora
    // Con uno en camino, el que terminó el sistema no es ése: puede ser de otro turno (Codex junta r3).
    const delSistema = suyo && cierre && e.autoClockOut && !enCamino && terminadoPorElSistema(suyo, cierre)
    if (suyo && (suyo.endTime === null || suyo.endTime > fin || delSistema)) {
      // Las horas que el gerente ya revisó no se mueven solas, ni las de un turno de otro día: queda «por revisar» en la caja y en la bitácora.
      const revisado = e.editedBy !== null || e.validationStatus !== 'PENDING'
      const deOtroDia = e.autoClockOut && cierre && hora > limiteDeUnCierre(e.clockInTime, e.venue.timezone, cierre, e.limiteOlvidada)
      if (cierre && (revisado || deOtroDia)) throw yaTieneSalida(e)
      const corte = { endTime: fin, llaveFin: llave, horaDelAparato: delAparato }
      await guardarEnLaChecada(
        tx,
        e,
        e.breaks.map(b => (b === suyo ? { ...b, ...corte } : b)),
      )
      await tx.timeEntryBreak.update({ where: { id: suyo.id }, data: corte })
    } else if (enCamino) {
      throw descansoEnCamino()
    }
    return { timeEntryId: e.id, repetida: false, hora: hora.toISOString() }
  })
  anotarCierres(cerradas)
  return resultado
}

/** El turno abierto dice si está en descanso; el que ya se cerró recalcula sus horas (cada descanso, hasta la salida). */
async function guardarEnLaChecada(
  tx: Prisma.TransactionClient,
  e: { id: string; clockInTime: Date; clockOutTime: Date | null },
  breaks: { startTime: Date; endTime: Date | null }[],
) {
  const salida = e.clockOutTime
  if (!salida) {
    const status = breaks.some(b => b.endTime === null) ? TimeEntryStatus.ON_BREAK : TimeEntryStatus.CLOCKED_IN
    await tx.timeEntry.update({ where: { id: e.id }, data: { status } })
    return
  }
  const minutos = breaks.reduce((t, b) => {
    const fin = Math.min((b.endTime ?? salida).getTime(), salida.getTime())
    return t + Math.max(0, fin - Math.max(b.startTime.getTime(), e.clockInTime.getTime())) / 60_000
  }, 0)
  const horas = ((salida.getTime() - e.clockInTime.getTime()) / 60_000 - minutos) / 60
  await tx.timeEntry.update({
    where: { id: e.id },
    data: { breakMinutes: Math.round(minutos), totalHours: Math.min(Math.max(0, Number(horas.toFixed(2))), MAX_HORAS) },
  })
}
