/**
 * «Corregir descanso» (hz:47a60776:D8): la persona olvidó terminar su descanso, o lo marcó por error, y el gerente lo arregla
 * desde Asistencia: cambia sus horas o lo quita, también con la persona en turno. Las horas trabajadas salen de los descansos,
 * con la misma cuenta que la salida (`cerrarEntrada`). El original, quién, cuándo y por qué quedan en la bitácora.
 *
 * «Agregar descanso» (hz:47a60776:D7) es lo mismo con uno que nadie marcó: mismas reglas, sin descanso anterior.
 */
import { type Prisma, TimeEntryStatus } from '@prisma/client'
import { DateTime } from 'luxon'

import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { DEFAULT_TIMEZONE } from '../../utils/datetime'
import { antesDeCorregir } from '../shared/toquesDeDescanso'
import { candadosDeSusChecadas } from './checadaAgregada.service'

const MINUTO = 60_000
const alMinuto = (d: Date) => new Date(Math.floor(+d / MINUTO) * MINUTO)
/** `TimeEntry.totalHours` es Decimal(5,2). */
const MAX_HORAS = 999.99

interface Tramo {
  startTime: Date
  endTime: Date | null
}

/** El que quitó el gerente sigue en la base en cero minutos (`TimeEntryBreak.corregidoAt`): no se enseña. */
export const descansoQuitado = (b: Tramo & { corregidoAt: Date | null }) => !!b.corregidoAt && +b.startTime === +(b.endTime ?? 0)

export interface DescansoCorregido {
  timeEntryId: string
  /** null = sigue en turno: sus horas se calculan al salir. */
  totalHours: number | null
  breakMinutes: number | null
  /** true = la checada está rechazada: sus horas no cuentan en Nómina ni en las horas extra. */
  rechazada: boolean
  /** true = ya estaba así (doble toque, o se había perdido la respuesta): no se escribió otra vez. */
  repetida: boolean
}

/** Todo lo que impide corregir, quitar o agregar (sin `breakId`) ese descanso, sin escribir nada. La vista previa del asistente la corre sin candados (hz:3d4be3d8:D1). */
export async function revisarDescanso(
  tx: Prisma.TransactionClient,
  p: {
    venueId: string
    timeEntryId: string
    actorStaffId: string
    ahora: Date
  } & (
    | { breakId: string; visto: Date; despues: { startTime: Date; endTime: Date } | null; llave?: undefined }
    | { breakId?: undefined; visto?: undefined; despues: { startTime: Date; endTime: Date }; llave?: string }
  ),
  conCandado = false,
) {
  const { venueId, timeEntryId, breakId, visto, despues, llave, actorStaffId, ahora } = p
  const duena = await tx.timeEntry.findFirst({ where: { id: timeEntryId, venueId }, select: { staffId: true } })
  if (!duena) throw new NotFoundError('No encontramos esa checada.', 'ENTRADA_NO_ENCONTRADA')
  if (duena.staffId === actorStaffId) {
    throw new ForbiddenError(
      `No puedes ${breakId ? 'corregir' : 'agregar'} tu propio descanso: tiene que hacerlo otra persona.`,
      'SELF_VALIDATION_FORBIDDEN',
    )
  }
  // Los mismos candados de las checadas y los descansos de los aparatos: se lee y se escribe en fila.
  if (conCandado) await candadosDeSusChecadas(tx, duena.staffId)
  const e = await tx.timeEntry.findFirstOrThrow({
    where: { id: timeEntryId, venueId },
    select: {
      clockInTime: true,
      clockOutTime: true,
      status: true,
      totalHours: true,
      breakMinutes: true,
      notes: true,
      salidaOlvidada: true,
      validationStatus: true,
      breaks: { select: { id: true, startTime: true, endTime: true, corregidoAt: true, updatedAt: true, llaveInicio: true } },
      venue: { select: { timezone: true } },
    },
  })
  const horas = e.totalHours === null ? null : Number(e.totalHours)
  const actual = breakId ? e.breaks.find(b => b.id === breakId) : null
  if (actual === undefined) throw new NotFoundError('Ese descanso ya no está en la checada.', 'DESCANSO_NO_ENCONTRADO')

  const rechazada = e.validationStatus === 'REJECTED'
  const hasta = e.clockOutTime ?? ahora
  const zone = e.venue.timezone || DEFAULT_TIMEZONE
  const local = (d: Date, f = 'HH:mm') => DateTime.fromJSDate(d, { zone }).toFormat(f)
  const texto = (t: Tramo) => `${local(t.startTime)}${t.endTime ? ` a ${local(t.endTime)}` : ', sin terminar'}`
  // La pantalla no enseña los segundos, así que se guarda al minuto lo que el gerente ve: de 11:00 a 11:30 son 30. Si por eso pisa
  // menos de un minuto la entrada o la orilla de otro descanso, empieza o termina ahí. Nunca se guardan dos encimados: Nómina
  // restaría ese pedazo dos veces.
  const escrito = despues && { startTime: alMinuto(despues.startTime), endTime: alMinuto(despues.endTime) }
  const pegadoA = (demas: Tramo[]) => {
    const t = { ...escrito! }
    if (t.startTime < e.clockInTime && +e.clockInTime - +t.startTime < MINUTO) t.startTime = e.clockInTime
    for (const b of demas) {
      const fin = b.endTime ?? hasta
      if (b.startTime <= t.startTime && fin > t.startTime && +fin - +t.startTime < MINUTO) t.startTime = fin
      if (fin >= t.endTime && b.startTime < t.endTime && +t.endTime - +b.startTime < MINUTO) t.endTime = b.startTime
    }
    return t
  }
  // Al agregar, «ya está» = en la lista se lee lo mismo que él escribió, tal cual o ya pegado a los demás: ese guardado ya había entrado
  // (con esta ventana o con otra), o la persona sí lo había marcado. Se compara lo que se LEE en la hora del negocio: la noche en que se
  // atrasa el reloj, la 1:10 de una vuelta y la de la otra son el mismo renglón para quien lo escribe.
  const alLeer = 'yyyy-MM-dd HH:mm'
  const seLee = (t: Tramo) => `${local(t.startTime, alLeer)} a ${t.endTime && local(t.endTime, alLeer)}`
  const esElMismo = (b: (typeof e.breaks)[number]) =>
    !descansoQuitado(b) && [escrito!, pegadoA(e.breaks.filter(x => x.id !== b.id))].some(t => seLee(t) === seLee(b))
  // Manda el de su llave, aunque haya otro con esas horas: si su guardado sí había entrado y ya no dice eso (escribió otras horas antes de
  // repetirlo, u otra persona lo movió), ni se agrega otro ni se le dice que quedaron las que está viendo.
  // Se busca en todos sus turnos: si su segunda entrada subió después de ese guardado, se fue con ella (`toquesDeDescanso.ts`).
  const guardado = llave
    ? await tx.timeEntryBreak.findFirst({
        where: { llaveInicio: llave, timeEntry: { venueId, staffId: duena.staffId } },
        select: { id: true, startTime: true, endTime: true, corregidoAt: true, updatedAt: true, llaveInicio: true },
      })
    : null
  const yaAgregado = !actual && (guardado ? esElMismo(guardado) : e.breaks.some(esElMismo))
  if (guardado && !yaAgregado) {
    throw new ConflictError(
      `Ese descanso ya se había guardado${descansoQuitado(guardado) ? ' y otra persona lo quitó' : `: ahora va de ${texto(guardado)}`}. Revísalo en la lista.`,
      'DESCANSO_YA_GUARDADO',
    )
  }
  const otros = e.breaks.filter(b => b.id !== breakId)
  const nuevo = escrito && pegadoA(otros)
  const yaCorregido =
    !!actual && (nuevo ? +actual.startTime === +nuevo.startTime && +(actual.endTime ?? 0) === +nuevo.endTime : descansoQuitado(actual))
  if (yaAgregado || yaCorregido) {
    return { yaEsta: { timeEntryId, totalHours: horas, breakMinutes: e.clockOutTime && e.breakMinutes, rechazada, repetida: true } }
  }
  if (actual && +actual.updatedAt !== +visto!) {
    throw new ConflictError('Ese descanso cambió mientras lo veías. Revísalo otra vez antes de corregirlo.', 'DESCANSO_CAMBIO')
  }
  if (e.salidaOlvidada) {
    throw new ConflictError('Primero corrige la salida de esta checada: su descanso depende de ella.', 'PRIMERO_LA_SALIDA')
  }

  if (nuevo) {
    if (nuevo.endTime <= nuevo.startTime) {
      throw new BadRequestError('El fin del descanso tiene que ser después de su inicio.', 'FIN_ANTES_DEL_INICIO')
    }
    if (nuevo.startTime < e.clockInTime || nuevo.endTime > hasta) {
      throw new BadRequestError(
        `El descanso tiene que quedar entre la entrada (${local(e.clockInTime)}) y ${e.clockOutTime ? `la salida (${local(hasta)})` : `la hora de ahora (${local(hasta)})`}.`,
        'DESCANSO_FUERA_DEL_TURNO',
      )
    }
    const encima = otros.find(b => Math.min(+nuevo.endTime, +(b.endTime ?? hasta)) > Math.max(+nuevo.startTime, +b.startTime))
    if (encima) throw new ConflictError(`Se encima con otro descanso, de ${texto(encima)}.`, 'DESCANSO_SE_ENCIMA')
  }
  // Con el turno cerrado, la cuenta de `cerrarEntrada`: cada descanso cuenta sólo lo que cae dentro del turno. Abierto, la hace
  // su salida.
  const minutos = [...otros, ...(nuevo ? [nuevo] : [])].reduce(
    (t, b) => t + Math.max(0, Math.min(+(b.endTime ?? hasta), +hasta) - Math.max(+b.startTime, +e.clockInTime)) / MINUTO,
    0,
  )
  const cerrada = e.clockOutTime && {
    breakMinutes: Math.round(minutos),
    totalHours: Math.min(Math.max(0, Number((((+hasta - +e.clockInTime) / MINUTO - minutos) / 60).toFixed(2))), MAX_HORAS),
  }
  return { staffId: duena.staffId, e, horas, actual, nuevo, cerrada, rechazada, local, texto }
}

interface Guardado {
  venueId: string
  timeEntryId: string
  motivo: string
  actorStaffId: string
  /** De dónde vino, si no fue el panel (la IA conectada). */
  source?: string
  ahora?: Date
}
interface Correccion extends Guardado {
  breakId: string
  /** La versión (`updatedAt`) que el gerente tenía enfrente: si el descanso ya cambió, no se pisa. */
  visto: Date
  /** null = quitarlo. */
  despues: { startTime: Date; endTime: Date } | null
}
interface Alta extends Guardado {
  breakId?: undefined
  /** La de ESTE guardado (UUID, nace al abrir la ventana): repetido, no agrega otro. La IA conectada no la manda: su confirmación ya corre una vez. */
  llave?: string
  despues: { startTime: Date; endTime: Date }
}

export const corregirDescanso = (params: Correccion) => guardarDescanso(params)
export const agregarDescanso = (params: Alta) => guardarDescanso(params)

async function guardarDescanso(params: Correccion | Alta): Promise<DescansoCorregido> {
  const { venueId, timeEntryId, actorStaffId } = params
  const ahora = params.ahora ?? new Date()
  const motivo = params.motivo.replace(/\s+/g, ' ').trim()

  return prisma.$transaction(async tx => {
    const r = await revisarDescanso(tx, { ...params, ahora }, true)
    if (r.yaEsta) return r.yaEsta
    const { staffId, e, horas, actual, nuevo, cerrada, rechazada, local, texto } = r

    const actor = await tx.staff.findUnique({ where: { id: actorStaffId }, select: { firstName: true, lastName: true } })
    const quien = `${actor?.firstName ?? ''} ${actor?.lastName ?? ''}`.trim() || 'el gerente'
    const que = !actual ? 'agregado' : nuevo ? 'corregido' : 'quitado'
    const horario = !actual ? texto(nuevo!) : nuevo ? `${texto(nuevo)} (antes ${texto(actual)})` : texto(actual)
    const nota = `Descanso ${que} por ${quien} el ${local(ahora, 'dd/MM/yyyy')}: ${horario}. ${motivo}`

    await antesDeCorregir(tx, { venueId, staffId }, { id: timeEntryId, clockInTime: e.clockInTime }, actual, ahora)
    // Primero la checada y luego el descanso, como todos los que los escriben. Con lo leído como condición: el cierre automático
    // no toma el candado de la persona.
    const { count } = await tx.timeEntry.updateMany({
      where: { id: timeEntryId, clockOutTime: e.clockOutTime, status: e.status, salidaOlvidada: false, notes: e.notes },
      data: {
        ...cerrada,
        ...(!e.clockOutTime && actual?.endTime === null && { status: TimeEntryStatus.CLOCKED_IN }),
        // Sin `editedBy`: para la salida del celular dice «el gerente corrigió la SALIDA». Quién fue queda en la nota y la bitácora.
        notes: e.notes ? `${e.notes}\n${nota}` : nota,
      },
    })
    if (count !== 1) throw new ConflictError('La checada cambió mientras la corregías. Vuelve a abrirla.', 'CHECADA_EN_PROCESO')
    const { id: breakId } = actual
      ? await tx.timeEntryBreak.update({
          where: { id: actual.id },
          // Sus horas ya son las que puso el gerente, no las del reloj del aparato (hz:45c542ef:D4): Asistencia deja de avisar «sin confirmar».
          data: { ...(nuevo ?? { endTime: actual.startTime }), corregidoAt: ahora, horaDelAparato: false },
        })
      : await tx.timeEntryBreak.create({
          data: { ...nuevo!, timeEntryId, corregidoAt: ahora, llaveInicio: 'llave' in params ? params.llave : undefined },
        })

    const asiento = (t: Tramo) => ({ startTime: t.startTime.toISOString(), endTime: t.endTime?.toISOString() ?? null })
    // Dentro de la transacción: el registro original es parte de la corrección, no un aviso.
    await tx.activityLog.create({
      data: {
        staffId: actorStaffId,
        venueId,
        action: actual ? 'TIME_ENTRY_BREAK_CORRECTED' : 'TIME_ENTRY_BREAK_ADDED',
        entity: 'TimeEntry',
        entityId: timeEntryId,
        data: {
          staffId,
          breakId,
          antes: { ...(actual && asiento(actual)), totalHours: horas },
          despues: { ...(nuevo && asiento(nuevo)), totalHours: cerrada ? cerrada.totalHours : null },
          motivo,
          ...(params.source ? { source: params.source } : {}),
        },
      },
    })
    return {
      timeEntryId,
      totalHours: cerrada ? cerrada.totalHours : null,
      breakMinutes: cerrada ? cerrada.breakMinutes : null,
      rechazada,
      repetida: false,
    }
  })
}
