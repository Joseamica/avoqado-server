/**
 * La checada del celular del promotor (App de campo, bloque 0, Tarea 6).
 *
 * El celular guarda la checada con una llave (UUID) y su hora, y la sube cuando hay señal. La persona sale del token: no
 * hay PIN. La salida NOMBRA su entrada (`timeEntryId` o `llaveEntrada`), nunca busca «la abierta». Entrada y salida van
 * en una transacción con el candado de la persona (`pg_advisory_xact_lock`), así que dos subidas de la misma persona se
 * forman en fila. Si el cierre automático ya cerró la entrada, la salida real lo reemplaza y queda en la bitácora; si la
 * cerró una persona, se rechaza. Plan: docs/superpowers/plans/2026-11-08-app-de-campo-bloque-0-tuberia.md.
 *
 * El reloj checador del POS (`checadorDelPos.service.ts`, hz:45c542ef:D4) usa estas mismas dos funciones con `delPos`. Sin él, todo es
 * exactamente lo de la App de campo.
 */
import { Prisma, TimeEntryStatus } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import logger from '@/config/logger'
import { BadRequestError, ConflictError, NotFoundError, ValidationError } from '@/errors/AppError'
import type { EntradaDeCampoBody, SalidaDeCampoBody } from '@/schemas/tpv/campo.schema'
import type { OrigenDelChecador } from '@/security'
import { logAction } from '@/services/dashboard/activity-log.service'
import { assertAttendanceEnabled } from '@/services/dashboard/attendanceGate'
import prisma from '@/utils/prismaClient'
import {
  anotarCierres,
  cerrarSalidasOlvidadasDe,
  limiteDeUnCierre,
  QUIEN_MANDO,
  SIN_AGREGADAS_RECHAZADAS,
  type SalidaOlvidadaCerrada,
} from '@/services/shared/salidaOlvidada'
import { marcaCreible } from '@/services/shared/horaRealDelAparato'
import { resolverHoraDelCelular } from './horaDelCelular'

/** La sucursal de la dirección y la persona del token. */
interface Quien {
  venueId: string
  staffId: string
}

/**
 * La checada viene del reloj del POS: como hoy ahí, sólo mira SU sucursal (en el celular, una persona no está en dos lados a la vez), lleva
 * nota y la salida puede no nombrar su entrada (la caja no la conoce: la marcó en otro aparato).
 */
export interface DelPos {
  nota?: string
  /** De dónde la mandó: la terminal de cobro (PAX) o la caja. */
  origen: OrigenDelChecador
  /** El `deviceUid` de su firma. */
  aparato: string
  /**
   * La llave de la entrada que la persona tocó en ese aparato justo antes de esta salida, aunque la pantalla le enseñara otro turno
   * (`timeEntryId`). El aparato sabe qué tocó; si esa entrada valió, lo sabe el SERVIDOR (hz:47a60776:D2, dirección r4).
   */
  entradaDeAntes?: string
  /** Las llaves de las demás entradas que tocó ahí antes de esta salida y que ese aparato todavía no da por registradas. */
  entradasSinConfirmar?: string[]
}

export const MAX_HORAS = 999.99 // Decimal(5,2), igual que `time-entry.tpv.service.ts`
const INTENTOS = 3 // la escritura condicional sólo pierde contra otro escritor que no toma el candado (PAX o el cierre automático)

export const candadoDeLaChecada = (tx: Prisma.TransactionClient, staffId: string) =>
  tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`checada:${staffId}`}))::text`

const horaDe = (v: { ocurrioAt?: string; origenHora?: 'RELOJ_ANCLADO' | 'RELOJ_DEL_CELULAR' }, ahora: Date) =>
  resolverHoraDelCelular({ ocurrioAt: v.ocurrioAt ? new Date(v.ocurrioAt) : undefined, origen: v.origenHora }, ahora)

const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']
/** «03:00 del 4-nov» en la zona; `null` si la zona no existe. */
function horaLocal(d: Date, zona: string): string | null {
  try {
    const [hhmm, dia, mes] = formatInTimeZone(d, zona, 'HH:mm|d|M').split('|')
    return `${hhmm} del ${dia}-${MESES[Number(mes) - 1]}`
  } catch {
    return null
  }
}
/** «03:00 del 4-nov (America/Mexico_City)»; con una zona que no existe, la hora en ISO (la salida no se pierde por la nota). */
function enLaZona(d: Date, zona: string) {
  const h = horaLocal(d, zona)
  return h ? `${h} (${zona})` : d.toISOString()
}

/** Codex C5: la misma llave sólo devuelve lo hecho si es la MISMA checada (sucursal y, en la salida, la entrada nombrada). */
export const llaveReusada = () => new ConflictError('Esta llave ya se usó en otra checada.', 'LLAVE_REUSADA')

/** Esa entrada era repetida: una salida que tocó después en el mismo aparato ya cerró el turno que seguía abierto. */
const eraRepetida = (q: Quien) => ({
  staffId: q.staffId,
  venueId: q.venueId,
  action: 'TIME_ENTRY_OFFLINE_REJECTED',
  entity: 'TimeEntry',
})

/** Dice de qué turno habla: una salida puede traer sólo la llave de su entrada (hz:47a60776:D2). */
export const yaTieneSalida = (e: { id: string; clockOutTime: Date | null }) =>
  new ConflictError('Esta entrada ya tiene salida.', 'YA_TIENE_SALIDA', { timeEntryId: e.id, clockOutTime: e.clockOutTime?.toISOString() })

const noHayEsaEntrada = () => new NotFoundError('No encontramos esa entrada.', 'ENTRADA_NO_ENCONTRADA')

/**
 * La entrada de la que habla una salida del POS que no la nombra: la última de la persona en ESA sucursal que ya había empezado
 * a esa hora, si sigue abierta o si la cerró el sistema y la hora todavía es del mismo turno. Si no, ninguna: puede venir en camino desde
 * otra caja, y adivinar estiraría el turno de otro día o cerraría el que empezó segundos después (Codex c5 #2, c6 #2).
 */
async function entradaDelTurno(tx: Prisma.TransactionClient, q: Quien, hora: Date): Promise<string | null> {
  const e = await tx.timeEntry.findFirst({
    where: { staffId: q.staffId, venueId: q.venueId, clockInTime: { lte: hora }, ...SIN_AGREGADAS_RECHAZADAS },
    orderBy: { clockInTime: 'desc' },
    select: {
      id: true,
      clockInTime: true,
      clockOutTime: true,
      autoClockOut: true,
      limiteOlvidada: true,
      venue: { select: { timezone: true } },
    },
  })
  if (!e) return null
  if (!e.clockOutTime) return e.id
  return e.autoClockOut && hora <= limiteDeUnCierre(e.clockInTime, e.venue.timezone, e.clockOutTime, e.limiteOlvidada) ? e.id : null
}

/**
 * ¿Este descanso lo terminó el sistema al cerrar el turno (y no la persona)? Usó la hora del cierre o, si empezó después, su propio inicio.
 * Con `llaveFin` lo terminó la persona en el POS, y con `corregidoAt` lo dejó así el gerente, aunque las horas coincidan.
 */
export const terminadoPorElSistema = (
  b: { startTime: Date; endTime: Date | null; llaveFin: string | null; corregidoAt: Date | null },
  cierreAutomatico: Date,
) =>
  b.endTime !== null &&
  !b.llaveFin &&
  !b.corregidoAt &&
  (b.endTime.getTime() === cierreAutomatico.getTime() || (b.endTime.getTime() === b.startTime.getTime() && b.startTime > cierreAutomatico))

/**
 * El POS sólo mira su sucursal, como con internet, y además las horas que el gerente agregó en cualquiera (hz:47a60776:D3): mientras estén,
 * lo que sube tarde no se le encima, espera a que él decida. El celular mira todas.
 */
const lasQueEstorban = (q: Quien, delPos?: DelPos) => (delPos ? { OR: [{ venueId: q.venueId }, { agregadaAMano: true }] } : {})

const deUnTurno = {
  id: true,
  venueId: true,
  clockInTime: true,
  clockOutTime: true,
  salidaOlvidada: true,
  limiteOlvidada: true,
  clockOutAparato: true,
} as const

/** POST …/checadas/entrada. */
export async function registrarEntradaDeCampo(q: Quien, v: EntradaDeCampoBody, ahora = new Date(), delPos?: DelPos) {
  const { hora: tocada, origen } = horaDe(v, ahora)
  let hora = tocada
  const soloAqui = delPos ? { venueId: q.venueId } : {}
  let cerradas: SalidaOlvidadaCerrada[] = []
  const resultado = await prisma.$transaction(async tx => {
    await candadoDeLaChecada(tx, q.staffId)

    const misma = await tx.timeEntry.findUnique({
      where: { staffId_llaveEntrada: { staffId: q.staffId, llaveEntrada: v.llave } },
      select: { id: true, venueId: true, clockInTime: true, clockOutTime: true },
    })
    if (misma) {
      if (misma.venueId !== q.venueId) throw llaveReusada()
      return {
        timeEntryId: misma.id,
        repetida: true,
        hora: misma.clockInTime.toISOString(),
        // Entre la primera vez y ésta se pudo cerrar en otro aparato: sin saberlo, la terminal lo daría por abierto (hz:47a60776:D2).
        ...(misma.clockOutTime ? { yaTerminada: true } : {}),
      }
    }

    // Una salida que tocó después en ese aparato ya la dejó anotada como repetida: no abre otro turno, llegue con la hora que llegue y aunque
    // mientras tanto haya trabajado otro. Salvo que sea de antes del turno que cerró esa salida: entonces no era de ése.
    if (delPos) {
      const repetida = await tx.activityLog.findFirst({
        where: {
          ...eraRepetida(q),
          AND: [{ data: { path: ['llave'], equals: v.llave } }, { data: { path: ['razon'], equals: 'YA_TIENE_ENTRADA' } }],
        },
        orderBy: { createdAt: 'asc' },
        select: { entityId: true },
      })
      const suyo =
        repetida?.entityId &&
        (await tx.timeEntry.findFirst({ where: { id: repetida.entityId, clockInTime: { lte: hora } }, select: { id: true } }))
      if (suyo) throw new ConflictError('Ya tenías una entrada abierta.', 'ENTRADA_REPETIDA', { timeEntryId: suyo.id })
    }

    // «Salida olvidada» (hz:f0a89d19:D3): un turno de un día ya terminado se cierra aquí, sin esperar al job, y la entrada
    // nueva se crea. Sólo un turno del MISMO día sigue contestando YA_TIENE_ENTRADA.
    cerradas = await cerrarSalidasOlvidadasDe(tx, q.staffId, ahora, 'ENTRADA')

    // De cualquier escritor (PAX, POS, celular) y en cualquier sucursal: una persona no está en dos lados a la vez.
    const abierta = await tx.timeEntry.findFirst({
      where: { staffId: q.staffId, ...soloAqui, status: { in: [TimeEntryStatus.CLOCKED_IN, TimeEntryStatus.ON_BREAK] } },
      select: { id: true, venueId: true, clockInTime: true },
      orderBy: { clockInTime: 'desc' },
    })
    if (abierta) {
      throw new ConflictError('Ya tienes una entrada abierta. Primero marca la salida.', 'YA_TIENE_ENTRADA', {
        timeEntryId: abierta.id,
        venueId: abierta.venueId,
        clockInTime: abierta.clockInTime.toISOString(),
      })
    }

    // Un turno ya cerrado que termina después de esta hora: la entrada caería dentro de él (horas contadas dos veces).
    const encimada = await tx.timeEntry.findFirst({
      where: { staffId: q.staffId, ...lasQueEstorban(q, delPos), clockOutTime: { gt: hora }, ...SIN_AGREGADAS_RECHAZADAS },
      select: deUnTurno,
      orderBy: { clockOutTime: 'desc' },
    })
    // El que el sistema cerró en 0 horas no termina después de nada, así que no sale arriba: la misma jornada, marcada en la tablet y en la
    // terminal sin internet, entraba dos veces (hz:47a60776:D2). Sólo si es su último turno aquí antes de esta hora.
    const anterior =
      encimada ??
      (await tx.timeEntry.findFirst({
        where: { staffId: q.staffId, venueId: q.venueId, clockInTime: { lte: hora }, ...SIN_AGREGADAS_RECHAZADAS },
        select: deUnTurno,
        orderBy: { clockInTime: 'desc' },
      }))
    const suTurno = encimada || (anterior?.clockOutTime && anterior.clockOutTime <= anterior.clockInTime) ? anterior : null
    // Codex r2 #2: la entrada cae DENTRO de un turno que el sistema cerró por salida olvidada (el celular no sabía de la entrada
    // de la PAX): es el mismo turno. Se contesta como «ya tienes una entrada» con su id, para que el celular ofrezca «Usar esa
    // entrada» y su salida real (del mismo día) reemplace el cierre.
    if (suTurno?.salidaOlvidada && suTurno.venueId === q.venueId && hora >= suTurno.clockInTime) {
      const tz = (await tx.venue.findUnique({ where: { id: suTurno.venueId }, select: { timezone: true } }))?.timezone
      if (hora < limiteDeUnCierre(suTurno.clockInTime, tz, suTurno.clockOutTime!, suTurno.limiteOlvidada)) {
        throw new ConflictError('Ya tienes una entrada de este turno. Usa esa entrada.', 'YA_TIENE_ENTRADA', {
          timeEntryId: suTurno.id,
          venueId: suTurno.venueId,
          clockInTime: suTurno.clockInTime.toISOString(),
        })
      }
    }
    // En el POS, una Salida por error y su Entrada segundos después: si la petición de la Salida tardó más, quedó más tarde que ésta (Opus c4
    // #2). La entrada empieza donde acabó ese turno. Si ese turno empezó después de este toque, es la misma jornada marcada en otra caja (c5 #3).
    // Sólo en el MISMO aparato, que las manda en el orden en que se tocaron: en otro, la entrada de segundos antes es de más (Codex r18 #1).
    const enElMismo = delPos && encimada && encimada.clockInTime <= hora && encimada.clockOutAparato === delPos.aparato
    const pegada = enElMismo ? marcaCreible(hora, encimada.clockOutTime!) : null
    if (pegada) hora = pegada
    else if (encimada) {
      // Conservador: también cuenta un turno que empieza DESPUÉS de esta hora (O5), así que el mensaje dice sólo lo cierto.
      const sucursal = await tx.venue.findUnique({ where: { id: encimada.venueId }, select: { name: true, timezone: true } })
      const zona = sucursal?.timezone ?? 'America/Mexico_City'
      const hora = (d: Date) => horaLocal(d, zona) ?? d.toISOString()
      const turno = `de ${hora(encimada.clockInTime)} a ${hora(encimada.clockOutTime!)}, ${sucursal?.name ?? 'otra sucursal'}`
      throw new ConflictError(
        `Ya hay un turno registrado después de esta hora (${turno}). Revísalo con tu supervisor.`,
        'ENTRADA_SE_ENCIMA',
        {
          timeEntryId: encimada.id,
          venueId: encimada.venueId,
          clockInTime: encimada.clockInTime.toISOString(),
          clockOutTime: encimada.clockOutTime!.toISOString(),
        },
      )
    }

    await assertAttendanceEnabled(q.venueId)

    const creada = await tx.timeEntry.create({
      data: {
        staffId: q.staffId,
        venueId: q.venueId,
        clockInTime: hora,
        status: TimeEntryStatus.CLOCKED_IN,
        breakMinutes: 0,
        llaveEntrada: v.llave,
        clockInOrigenHora: origen,
        clockInUbicacionFalsa: v.ubicacionFalsa,
        clockInLatitude: v.latitude,
        clockInLongitude: v.longitude,
        clockInAccuracy: v.accuracy,
        checkInPhotoUrl: v.checkInPhotoUrl,
        facadePhotoUrl: v.facadePhotoUrl,
        notes: delPos?.nota,
      },
      select: { id: true },
    })
    return { timeEntryId: creada.id, repetida: false, hora: hora.toISOString() }
  })
  anotarCierres(cerradas)
  return resultado
}

/** POST …/checadas/salida. */
export async function registrarSalidaDeCampo(q: Quien, v: SalidaDeCampoBody, ahora = new Date(), delPos?: DelPos) {
  // Nunca se busca «la de la persona en la sucursal»: sin nombre de entrada, no hay salida (en el POS sí puede no nombrarla).
  const sinNombre = !v.timeEntryId && !v.llaveEntrada
  if (sinNombre ? !delPos : v.timeEntryId && v.llaveEntrada) {
    throw new BadRequestError('La salida nombra su entrada: manda timeEntryId o llaveEntrada, sólo uno.', 'SALIDA_SIN_ENTRADA')
  }
  const { hora: tocada, origen } = horaDe(v, ahora)
  const deDonde = delPos ? QUIEN_MANDO[delPos.origen] : 'del celular'
  const deAntes = delPos?.entradaDeAntes
  const sinConfirmar = [...new Set([...(deAntes ? [deAntes] : []), ...(delPos?.entradasSinConfirmar ?? [])])]
  let cerradas: SalidaOlvidadaCerrada[] = []
  const { resultado, reemplazo } = await prisma.$transaction(async tx => {
    await candadoDeLaChecada(tx, q.staffId)

    const misma = await tx.timeEntry.findUnique({
      where: { staffId_llaveSalida: { staffId: q.staffId, llaveSalida: v.llave } },
      select: {
        id: true,
        venueId: true,
        llaveEntrada: true,
        clockOutTime: true,
        totalHours: true,
        autoClockOut: true,
        editedBy: true,
      },
    })
    if (misma) {
      const esLaNombrada =
        sinNombre ||
        (v.timeEntryId ? misma.id === v.timeEntryId : misma.llaveEntrada === v.llaveEntrada) ||
        (deAntes !== undefined && misma.llaveEntrada === deAntes)
      if (misma.venueId !== q.venueId || !esLaNombrada) throw llaveReusada()
      const resultado = {
        timeEntryId: misma.id,
        repetida: true,
        hora: misma.clockOutTime?.toISOString() ?? null,
        totalHours: Number(misma.totalHours),
        // Una salida que se anotó sin usarse lo sigue diciendo al repetirla (Codex r1 #5): la que se usó quitó el cierre
        // automático, y el gerente nunca edita otra cosa que una «salida olvidada».
        ...(misma.autoClockOut || misma.editedBy ? { salidaNoUsada: true } : {}),
      }
      return { resultado, reemplazo: null }
    }

    // Un turno de un día ya terminado se cierra como «salida olvidada» antes de decidir (abajo, la regla 3).
    cerradas = await cerrarSalidasOlvidadasDe(tx, q.staffId, ahora, 'SALIDA')

    const laDelTurno = sinNombre ? await entradaDelTurno(tx, q, tocada) : null
    if (sinNombre && !laDelTurno) throw new NotFoundError('No tienes entrada registrada.', 'ENTRADA_NO_ENCONTRADA')
    // Nombra dos: el turno que le enseñaba el aparato y la entrada que tocó ahí justo antes. Es del último que empezó.
    const nombradas = deAntes
      ? await tx.timeEntry.findMany({
          where: { staffId: q.staffId, venueId: q.venueId, OR: [{ llaveEntrada: deAntes }, { id: v.timeEntryId ?? '' }] },
          orderBy: { clockInTime: 'desc' },
          select: { id: true, llaveEntrada: true },
          take: 2,
        })
      : []
    // Todavía no llega: si el otro ya terminó, esta salida es de ella y el aparato la reintenta.
    const faltaLaDeAntes = deAntes !== undefined && !nombradas.some(e => e.llaveEntrada === deAntes)
    const id = nombradas[0]?.id ?? v.timeEntryId ?? laDelTurno

    for (let intento = 0; intento < INTENTOS; intento++) {
      const e = await tx.timeEntry.findFirst({
        where: { staffId: q.staffId, venueId: q.venueId, ...(id ? { id } : { llaveEntrada: v.llaveEntrada }) },
        select: {
          id: true,
          clockInTime: true,
          clockOutTime: true,
          autoClockOut: true,
          status: true,
          validationStatus: true,
          totalHours: true,
          notes: true,
          checkOutPhotoUrl: true,
          depositPhotoUrl: true,
          clockOutLatitude: true,
          llaveSalida: true,
          editedBy: true,
          limiteOlvidada: true,
          breaks: { select: { id: true, startTime: true, endTime: true, llaveFin: true, corregidoAt: true } },
        },
      })
      if (!e) throw noHayEsaEntrada()
      const hora = (delPos && marcaCreible(tocada, e.clockInTime)) || tocada
      if (hora < e.clockInTime) throw new ValidationError('La salida es antes que la entrada.', 'SALIDA_ANTES_DE_ENTRADA')
      const cierreAutomatico = e.clockOutTime
      // El gerente ya corrigió esta «salida olvidada» en Asistencia antes de que el celular subiera la suya (Codex r1 #6): la
      // corrección manda, pero la salida real y su evidencia se anotan en vez de rechazarse.
      const corregidaPorElGerente = cierreAutomatico !== null && !e.autoClockOut && e.editedBy != null && e.llaveSalida == null
      // En el POS, igual con el cierre del sistema que ya aprobó: sus horas no se mueven solas (Codex c5 #1).
      const revisadaPorElGerente = corregidaPorElGerente || (!!delPos && e.autoClockOut && e.validationStatus !== 'PENDING')
      if (cierreAutomatico && !e.autoClockOut && !corregidaPorElGerente) {
        throw faltaLaDeAntes ? noHayEsaEntrada() : yaTieneSalida(e)
      }

      // Regla 3 de «salida olvidada»: una salida cuya hora cae DESPUÉS del día de su turno ya no reemplaza un cierre
      // automático (así nacían los turnos de 267 h). Se anota en la checada para el gerente, con su foto, y no se estira.
      // La salida tardía legítima del MISMO día (sin red) sí lo reemplaza, como hoy. El día del turno se mide como el
      // cierre (con la salida de su horario si lo alarga), y en la zona de la sucursal.
      const zonaDelTurno = cierreAutomatico
        ? ((await tx.venue.findUnique({ where: { id: q.venueId }, select: { timezone: true } }))?.timezone ?? 'America/Mexico_City')
        : null
      // Fijo desde el cierre (Codex r2 #3): el base o una hora después de la salida con que se cerró; editar el cuadrante
      // después no convierte una salida tardía en un turno largo.
      const limite =
        cierreAutomatico && zonaDelTurno ? limiteDeUnCierre(e.clockInTime, zonaDelTurno, cierreAutomatico, e.limiteOlvidada) : null
      if (cierreAutomatico && limite && (hora > limite || revisadaPorElGerente)) {
        if (faltaLaDeAntes) throw noHayEsaEntrada()
        // Otra salida tardía ya quedó anotada en este turno: ésta no es la misma (la misma volvió arriba, por su llave).
        if (e.llaveSalida) throw yaTieneSalida(e)
        const anotacion = revisadaPorElGerente
          ? `Salida ${deDonde} de las ${enLaZona(hora, zonaDelTurno!)}: llegó después de que el gerente ${corregidaPorElGerente ? 'corrigió la salida' : 'revisó el turno'} y no se usó.`
          : `Salida ${deDonde} de las ${enLaZona(hora, zonaDelTurno!)}: llegó después del día del turno y no se usó. Revisa la hora real.`
        const { count } = await tx.timeEntry.updateMany({
          // `notes`: una salida tardía de la PAX o del POS pudo escribir en medio (su nota, su GPS); si cambió, se relee y no
          // se pisa (FLAUTAS_C, revisión del delta 21-nov).
          where: { id: e.id, clockOutTime: e.clockOutTime, autoClockOut: e.autoClockOut, llaveSalida: null, notes: e.notes },
          data: {
            llaveSalida: v.llave,
            clockOutRecibidaAt: ahora,
            notes: e.notes ? `${e.notes}\n${anotacion}` : anotacion,
            // La evidencia no se pierde (el voucher del depósito importa): sólo si el turno aún no tiene la suya.
            ...(!e.checkOutPhotoUrl && v.checkOutPhotoUrl ? { checkOutPhotoUrl: v.checkOutPhotoUrl } : {}),
            ...(!e.depositPhotoUrl && v.depositPhotoUrl ? { depositPhotoUrl: v.depositPhotoUrl } : {}),
            ...(v.skipReason ? { checkoutSkipReason: v.skipReason } : {}),
            // FLAUTAS_C (21-nov): el GPS tampoco se tira (en PlayTelecom es la prueba de que estuvo en su punto).
            ...(e.clockOutLatitude == null && v.latitude != null && v.longitude != null
              ? {
                  clockOutLatitude: v.latitude,
                  clockOutLongitude: v.longitude,
                  clockOutAccuracy: v.accuracy,
                  clockOutUbicacionFalsa: v.ubicacionFalsa,
                }
              : {}),
            // Codex r2 #4: la salida real llegó DESPUÉS de la corrección del gerente: vuelve a «Por revisar» con su hora.
            ...(revisadaPorElGerente ? { salidaOlvidada: true } : {}),
          },
        })
        if (count === 0) continue
        // En la misma transacción que la nota (hz:0433f0cb:D4): la bitácora de marca blanca enseña la hora real con este
        // asiento, no con la nota, y un reenvío de esta llave contesta «repetida» sin volver a escribirlo. Si falla, nada se
        // pierde: el celular guarda la salida y sus fotos en su cola y la reintenta con la misma llave (Codex D4 r2 #1). La
        // PAX y el POS no reintentan así: ahí va primero la nota y después el asiento (`anotarSalidaQueNoSeUso`).
        await tx.activityLog.create({
          data: {
            staffId: q.staffId,
            venueId: q.venueId,
            action: 'TIME_ENTRY_LATE_CLOCKOUT_NOT_USED',
            entity: 'TimeEntry',
            entityId: e.id,
            data: {
              cierreAutomatico: cierreAutomatico.toISOString(),
              limiteDelTurno: limite.toISOString(),
              ...(delPos ? { origen: delPos.origen, salidaRecibida: hora.toISOString() } : { salidaDelCelular: hora.toISOString() }),
              origenHora: origen,
              llaveSalida: v.llave,
            },
          },
        })
        return {
          resultado: {
            timeEntryId: e.id,
            repetida: false,
            hora: cierreAutomatico.toISOString(),
            totalHours: Number(e.totalHours),
            salidaNoUsada: true,
          },
          reemplazo: null,
        }
      }
      // Una entrada posterior de la persona que empezó antes de esta salida: el turno se encimaría con ella.
      const siguiente = await tx.timeEntry.findFirst({
        where: {
          staffId: q.staffId,
          ...lasQueEstorban(q, delPos),
          clockInTime: { gt: e.clockInTime, lt: hora },
          ...SIN_AGREGADAS_RECHAZADAS,
        },
        select: { id: true, venueId: true, clockInTime: true },
        orderBy: { clockInTime: 'asc' },
      })
      if (siguiente) {
        throw new ConflictError('Esta salida cae después de una entrada que ya registraste.', 'SALIDA_SE_ENCIMA', {
          timeEntryId: siguiente.id,
          venueId: siguiente.venueId,
          clockInTime: siguiente.clockInTime.toISOString(),
        })
      }

      // Un descanso abierto, que termina después de la salida o que terminó el sistema (el job usa la misma hora para el
      // descanso y para el cierre) termina a la hora de la salida. Los que terminó una persona antes no se tocan.
      const descansos = e.breaks.map(b => {
        // «Salida olvidada» en 0 horas: un descanso que empezó DESPUÉS del cierre lo terminó el sistema en su propio inicio.
        const delSistema = cierreAutomatico !== null && terminadoPorElSistema(b, cierreAutomatico)
        const cambia = b.endTime === null || b.endTime > hora || delSistema
        return { ...b, cambia, endTime: cambia ? new Date(Math.max(b.startTime.getTime(), hora.getTime())) : b.endTime! }
      })
      const minutosDeDescanso = descansos.reduce((t, b) => t + (b.endTime.getTime() - b.startTime.getTime()) / 60_000, 0)
      const minutos = (hora.getTime() - e.clockInTime.getTime()) / 60_000 - minutosDeDescanso
      const totalHours = Math.min(Math.max(0, Number((minutos / 60).toFixed(2))), MAX_HORAS)
      const notas = [
        e.notes,
        delPos?.nota && (e.notes ? `[Clock-out] ${delPos.nota}` : delPos.nota), // como la salida del POS de hoy
        cierreAutomatico &&
          `Salida real ${deDonde}; reemplazó el cierre automático de ${enLaZona(cierreAutomatico, zonaDelTurno ?? 'America/Mexico_City')}`,
      ].filter(Boolean)

      const { count } = await tx.timeEntry.updateMany({
        // Todo lo que se leyó para decidir: si otro escritor lo cambió (la PAX abrió un descanso, el job la cerró, un
        // supervisor la aprobó), 0 filas y se relee.
        where: {
          id: e.id,
          clockOutTime: e.clockOutTime,
          autoClockOut: e.autoClockOut,
          status: e.status,
          validationStatus: e.validationStatus,
        },
        data: {
          clockOutTime: hora,
          status: TimeEntryStatus.CLOCKED_OUT,
          totalHours,
          breakMinutes: Math.round(minutosDeDescanso),
          llaveSalida: v.llave,
          clockOutAparato: delPos?.aparato,
          clockOutRecibidaAt: ahora,
          clockOutOrigenHora: origen,
          clockOutUbicacionFalsa: v.ubicacionFalsa,
          clockOutLatitude: v.latitude,
          clockOutLongitude: v.longitude,
          clockOutAccuracy: v.accuracy,
          checkOutPhotoUrl: v.checkOutPhotoUrl,
          depositPhotoUrl: v.depositPhotoUrl, // como la salida de la PAX (O2)
          checkoutSkipReason: v.skipReason,
          ...(cierreAutomatico && { autoClockOut: false, salidaOlvidada: false }),
          ...((cierreAutomatico || delPos?.nota) && { notes: notas.join('\n') }),
        },
      })
      if (count === 0) continue // otro escritor la cambió entre la lectura y la escritura: se relee y se decide otra vez

      // Las entradas que tocó ahí antes y no existen eran de este turno: quedan anotadas, y si suben después no abren otro.
      if (sinConfirmar.length) {
        const existen = await tx.timeEntry.findMany({
          where: { staffId: q.staffId, llaveEntrada: { in: sinConfirmar } },
          select: { llaveEntrada: true },
          take: sinConfirmar.length,
        })
        await tx.activityLog.createMany({
          data: sinConfirmar
            .filter(llave => !existen.some(x => x.llaveEntrada === llave))
            .map(llave => ({ ...eraRepetida(q), entityId: e.id, data: { tipo: 'ENTRADA', razon: 'YA_TIENE_ENTRADA', llave } })),
        })
      }
      // Después de ganar la escritura condicional: la fila de la entrada queda bloqueada hasta el commit.
      for (const b of descansos) {
        if (b.cambia) await tx.timeEntryBreak.update({ where: { id: b.id }, data: { endTime: b.endTime } })
      }
      return {
        resultado: { timeEntryId: e.id, repetida: false, hora: hora.toISOString(), totalHours },
        reemplazo: cierreAutomatico && {
          cierreAutomatico,
          // La validación no se toca (regresarla a PENDIENTE dejaba vivo el depósito de la aprobación y aprobar otra vez
          // lo duplicaba): la bitácora dice con qué estado estaba y cómo cambiaron las horas, para el supervisor.
          validacionAnterior: e.validationStatus,
          horasAntes: Number(e.totalHours),
        },
      }
    }
    logger.warn('📱 [CHECADA DE CAMPO] La entrada cambió en cada intento; sale CHECADA_EN_PROCESO (reintentable)', {
      venueId: q.venueId,
      staffId: q.staffId,
      llave: v.llave,
      timeEntryId: v.timeEntryId ?? null,
      llaveEntrada: v.llaveEntrada ?? null,
      intentos: INTENTOS,
    })
    throw new ConflictError('La entrada cambió mientras se guardaba la salida. Reintenta.', 'CHECADA_EN_PROCESO')
  })

  anotarCierres(cerradas)
  if (reemplazo) {
    await logAction({
      staffId: q.staffId,
      venueId: q.venueId,
      action: 'TIME_ENTRY_AUTO_CLOCKOUT_REPLACED',
      entity: 'TimeEntry',
      entityId: resultado.timeEntryId,
      data: {
        ...reemplazo,
        cierreAutomatico: reemplazo.cierreAutomatico.toISOString(),
        salidaReal: resultado.hora,
        origenHora: origen,
        llaveSalida: v.llave,
        horasDespues: resultado.totalHours,
      },
    })
  }
  return resultado
}
