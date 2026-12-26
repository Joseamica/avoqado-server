/**
 * El reloj checador del POS sin internet (hz:45c542ef:D4). ANDROID y WINDOWS guardan cada checada en el aparato ANTES de mandarla, con su
 * llave (UUID), su hora y la firma de quien se identificó, y la suben aquí: al momento si hay red, o días después. Una sola puerta para las
 * cuatro (entrada, salida, inicio y fin de descanso). La persona sale de la firma, no de lo que diga la app, y no hace falta sesión.
 *
 * - La hora es la del toque. Si no se puede saber, se rechaza (HORA_FUERA_DE_RANGO): nunca se guarda con la hora en que llegó.
 * - Entrada y salida son las de la App de campo (`checadaDeCampo.service.ts`) con `delPos`; los descansos van aquí, con el mismo candado.
 * - Un rechazo que la caja ya no reintenta queda en la bitácora: la persona trabajó y su gerente tiene que poder verlo.
 *
 * Promesa y mapa de entradas: workspace `docs/audit/2026-12-25-checador-y-relevo-sin-red/promesa.md`.
 */
import { Prisma, TimeEntryStatus } from '@prisma/client'
import logger from '../../config/logger'
import AppError, { ConflictError, NotFoundError, ValidationError } from '../../errors/AppError'
import type { ChecadaDelPosBody } from '../../schemas/mobile/checadorDelPos.schema'
import { firmarChecador, leerFirmaDelChecador } from '../../security'
import prisma from '../../utils/prismaClient'
import { logAction } from '../dashboard/activity-log.service'
import { decodificarSelfie, guardarSelfieDeEntrada } from '../dashboard/fotoDeEntrada'
import { deletePrivateFile } from '../privateStorage.service'
import { horaDelToque, horaPorEdad, llegadaDeLaPeticion, marcaCreible } from '../shared/horaRealDelAparato'
import {
  anotarCierres,
  cerrarOlvidadasAntesDeChecar,
  cerrarSalidasOlvidadasDe,
  limiteDeUnCierre,
  type SalidaOlvidadaCerrada,
} from '../shared/salidaOlvidada'
import {
  candadoDeLaChecada,
  entradaDelTurno,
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

/** Los rechazos que la caja reintenta (otra checada puede venir en camino); los demás van a «Por revisar» y a la bitácora. */
const SE_REINTENTAN = new Set(['YA_TIENE_ENTRADA', 'ENTRADA_NO_ENCONTRADA', 'ENTRADA_SE_ENCIMA', 'SIN_DESCANSO', 'CHECADA_EN_PROCESO'])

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

  try {
    if (!hora) throw new ValidationError('No pudimos saber a qué hora se hizo esta checada.', 'HORA_FUERA_DE_RANGO')
    await exigirQueTrabajabaAqui(q, hora)
    // Con `ahora` = la llegada, la ventana de campo (7 días) mide lo mismo que la de arriba: la hora nunca se cambia por la de llegada.
    const cuando = { ocurrioAt: hora.toISOString(), origenHora: porEdad ? ('RELOJ_ANCLADO' as const) : ('RELOJ_DEL_CELULAR' as const) }
    const deCual = { timeEntryId: v.timeEntryId ?? undefined, llaveEntrada: v.llaveEntrada ?? undefined }
    switch (v.tipo) {
      case 'ENTRADA':
        return await registrarEntrada(q, v, cuando, llegada)
      case 'SALIDA':
        return await registrarSalidaDeCampo(q, { llave: v.llave, ...cuando, ...deCual }, llegada, { nota: v.nota ?? undefined })
      default:
        return await registrarDescanso(q, v, deCual, { tocada: hora, delAparato: !porEdad }, llegada)
    }
  } catch (error) {
    if (error instanceof AppError && error.statusCode < 500 && !SE_REINTENTAN.has(error.code ?? '')) {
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

/** La entrada y su foto. La foto se sube antes del candado (tarda) y se borra si la entrada no nació de esta petición. */
async function registrarEntrada(
  q: Quien,
  v: ChecadaDelPosBody,
  cuando: { ocurrioAt: string; origenHora: 'RELOJ_ANCLADO' | 'RELOJ_DEL_CELULAR' },
  llegada: Date,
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
  const ruta = foto && !sobra ? await guardarSelfieDeEntrada({ ...q, foto }) : null
  let nacio = false
  try {
    const r = await registrarEntradaDeCampo(q, { llave: v.llave, ...cuando, checkInPhotoUrl: ruta ?? undefined }, llegada, {
      nota: v.nota ?? undefined,
    })
    nacio = !r.repetida
    if (!foto) return r
    // La caja suelta su copia de la foto cuando sabe que quedó guardada.
    const guardada = nacio
      ? ruta
      : (await prisma.timeEntry.findUnique({ where: { id: r.timeEntryId }, select: { checkInPhotoUrl: true } }))?.checkInPhotoUrl
    return { ...r, fotoGuardada: !!guardada }
  } finally {
    if (ruta && !nacio) {
      void deletePrivateFile(ruta).catch(error =>
        logAction({
          ...q,
          action: 'CLOCK_IN_PHOTO_ORPHANED',
          entity: 'TimeEntry',
          data: { path: ruta, error: error instanceof Error ? error.message : String(error) },
        }),
      )
    }
  }
}

/**
 * Inicio y fin de un descanso, a su hora. Sirven también en un turno que ya cerró el sistema (la caja se quedó sin internet y a las 4:00 el
 * turno se dio por olvidado): ahí el descanso queda como lo dejaría ese cierre, para que el fin y la salida de verdad lo encuentren, y las
 * horas del turno se recalculan. Un turno que cerró una persona no se toca.
 *
 * Son una línea de tiempo de «me fui» y «regresé», no parejas: la misma persona marca en dos tablets sin internet, en la PAX o dos veces, y
 * suben en cualquier orden. Por eso (Codex c1 a c3):
 * - «me fui» corta al que siga sin regreso; dentro de uno que ya tiene su regreso, no cambia nada;
 * - «regresé» termina el último que empezó antes de esa hora; si ya tenía regreso, vale el primero de los dos;
 * - ninguno se rechaza por lo que haya subido antes: da los mismos minutos suba quien suba primero.
 */
async function registrarDescanso(
  q: Quien,
  { tipo, llave, descanso }: Pick<ChecadaDelPosBody, 'tipo' | 'llave' | 'descanso'>,
  deCual: { timeEntryId?: string; llaveEntrada?: string },
  { tocada, delAparato }: { tocada: Date; delAparato: boolean },
  llegada: Date,
) {
  const esInicio = tipo === 'INICIO_DESCANSO'
  let cerradas: SalidaOlvidadaCerrada[] = []
  const resultado = await prisma.$transaction(async tx => {
    await candadoDeLaChecada(tx, q.staffId)

    const mismo = await tx.timeEntryBreak.findFirst({
      where: esInicio ? { llaveInicio: llave } : { llaveFin: llave },
      select: { startTime: true, endTime: true, timeEntry: { select: { id: true, staffId: true, venueId: true, llaveEntrada: true } } },
    })
    if (mismo) {
      const { timeEntry: e } = mismo
      const esLaNombrada = deCual.timeEntryId ? e.id === deCual.timeEntryId : !deCual.llaveEntrada || e.llaveEntrada === deCual.llaveEntrada
      if (e.staffId !== q.staffId || e.venueId !== q.venueId || !esLaNombrada) throw llaveReusada()
      return { timeEntryId: e.id, repetida: true, hora: (esInicio ? mismo.startTime : mismo.endTime!).toISOString() }
    }

    cerradas = await cerrarSalidasOlvidadasDe(tx, q.staffId, llegada, 'IDENTIFICAR')

    const sinNombre = !deCual.timeEntryId && !deCual.llaveEntrada
    const cual = sinNombre
      ? { id: (await entradaDelTurno(tx, q, tocada)) ?? '' }
      : { id: deCual.timeEntryId, llaveEntrada: deCual.llaveEntrada }
    const suya = await tx.timeEntry.findFirst({ where: { ...q, ...cual }, select: { id: true } })
    if (!suya) throw new NotFoundError('No tienes entrada registrada.', 'ENTRADA_NO_ENCONTRADA')
    // La checada primero y el descanso después, como todos los que cierran un turno. Con su fila tomada, la PAX y el cierre automático
    // (que no usan el candado de la persona) esperan, y lo que se lee aquí ya no cambia.
    await tx.$queryRaw`SELECT id FROM "time_entries" WHERE id = ${suya.id} FOR UPDATE`
    const e = await tx.timeEntry.findUniqueOrThrow({
      where: { id: suya.id },
      select: {
        id: true,
        clockInTime: true,
        clockOutTime: true,
        autoClockOut: true,
        limiteOlvidada: true,
        venue: { select: { timezone: true } },
        breaks: { select: { id: true, startTime: true, endTime: true, llaveInicio: true, llaveFin: true }, orderBy: { startTime: 'asc' } },
      },
    })
    const cierre = e.clockOutTime
    if (cierre && (!e.autoClockOut || tocada > limiteDeUnCierre(e.clockInTime, e.venue.timezone, cierre, e.limiteOlvidada))) {
      throw yaTieneSalida(cierre)
    }
    // Sin regreso: nadie lo terminó, lo terminó el sistema al cerrar el turno, o sólo lo cortó el que empezó después.
    const abierto = (b: Descanso) => b.endTime === null || (cierre !== null && terminadoPorElSistema(b, cierre))
    const cortado = (b: Descanso) => !b.llaveFin && e.breaks.some(o => o.startTime.getTime() === b.endTime?.getTime())
    /** El último que empezó a esa hora o antes. */
    const enEl = (hora: Date) => e.breaks.filter(b => b.startTime <= hora).pop()
    const cambia = (b: Descanso, endTime: Date) => e.breaks.map(o => (o === b ? { ...b, endTime } : o))
    let hora: Date

    if (tipo === 'INICIO_DESCANSO') {
      const creible = marcaCreible(tocada, e.clockInTime)
      if (!creible) throw new ValidationError('El descanso es antes que la entrada.', 'DESCANSO_ANTES_DE_ENTRADA')
      hora = creible
      const antes = enEl(hora)
      const sinRegreso = !!antes && (abierto(antes) || cortado(antes))
      if (antes && !sinRegreso && antes.endTime! > hora) {
        return { timeEntryId: e.id, repetida: true, hora: antes.startTime.toISOString() }
      }
      const siguiente = e.breaks.find(b => b.startTime > hora)?.startTime
      const nuevo = { startTime: hora, endTime: siguiente ?? (cierre && (cierre > hora ? cierre : hora)) }
      const loCorta = sinRegreso && (antes.endTime === null || antes.endTime > hora)
      await guardarEnLaChecada(tx, e, [...(loCorta ? cambia(antes, hora) : e.breaks), nuevo])
      if (loCorta) await tx.timeEntryBreak.update({ where: { id: antes.id }, data: { endTime: hora } })
      await tx.timeEntryBreak.create({ data: { timeEntryId: e.id, llaveInicio: llave, horaDelAparato: delAparato, ...nuevo } })
    } else {
      // Con la red lenta, el fin de un descanso de segundos se calcula antes que su propio inicio: no termina el de antes.
      const suInicio = e.breaks.find(b => b.id === descanso || (descanso && b.llaveInicio === descanso))?.startTime
      hora = suInicio && suInicio > tocada ? suInicio : tocada
      const suyo = enEl(hora)
      if (!suyo) throw new ConflictError('No estabas en descanso a esa hora.', 'SIN_DESCANSO')
      if (!abierto(suyo) && suyo.endTime! <= hora) return { timeEntryId: e.id, repetida: true, hora: suyo.endTime!.toISOString() }
      await guardarEnLaChecada(tx, e, cambia(suyo, hora))
      await tx.timeEntryBreak.update({
        where: { id: suyo.id },
        data: { endTime: hora, llaveFin: llave, ...(delAparato && { horaDelAparato: true }) },
      })
    }
    return { timeEntryId: e.id, repetida: false, hora: hora.toISOString() }
  })
  anotarCierres(cerradas)
  return resultado
}

interface Descanso {
  id: string
  startTime: Date
  endTime: Date | null
  llaveInicio: string | null
  llaveFin: string | null
}

/** El turno abierto dice si está en descanso; el que cerró el sistema recalcula sus horas (cada descanso, hasta la salida). */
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
