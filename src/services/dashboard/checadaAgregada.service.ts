/**
 * «Agregar checada» (hz:47a60776:D3): el gerente registra desde Asistencia la jornada que la persona no marcó (se le olvidó, se
 * descompuso la terminal). Entra cerrada, con quién la agregó y por qué, y cuenta igual que cualquiera en Puntualidad y Nómina.
 * No reemplaza al reloj: la persona sigue marcando en el aparato, donde la foto y la ubicación significan algo.
 *
 * La que se agregó por error se quita; las que marcó la persona, no (de ésas sólo se corrige la «Salida olvidada»).
 */
import { Prisma, TimeEntryStatus, TimeEntryValidation } from '@prisma/client'
import { DateTime } from 'luxon'

import { BadRequestError, ConflictError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { DEFAULT_TIMEZONE } from '../../utils/datetime'
import { limiteDelTurno, limiteYSalidaDeSuHorario } from '../shared/salidaOlvidada'
import { tomarCandadoDeEntrada } from '../tpv/candadoDeEntrada'

export interface ChecadaAgregada {
  timeEntryId: string
  clockInTime: string
  clockOutTime: string
  totalHours: number
  /** true = ya estaba agregada igual (doble toque, o se había perdido la respuesta): no se hizo otra. */
  repetida: boolean
}

/** Los dos candados de las checadas de una persona, en el orden de siempre (celular y corrección; TPV, POS y kiosco). */
export async function candadosDeSusChecadas(tx: Prisma.TransactionClient, staffId: string): Promise<void> {
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`checada:${staffId}`}))::text`
  await tomarCandadoDeEntrada(tx, staffId)
}

const DATOS = {
  id: true,
  venueId: true,
  clockInTime: true,
  clockOutTime: true,
  salidaOlvidada: true,
  limiteOlvidada: true,
  agregadaAMano: true,
  venue: { select: { timezone: true } },
} as const satisfies Prisma.TimeEntrySelect
type Checada = Prisma.TimeEntryGetPayload<{ select: typeof DATOS }>

/** «Salida olvidada» en 0 h: nadie sabe hasta dónde llegó, así que ocupa todo lo que el gerente podría corregirle. */
const enCero = (e: Checada) => e.salidaOlvidada && e.clockOutTime?.getTime() === e.clockInTime.getTime()
const hastaDondeSeCorrige = (e: Checada) =>
  new Date(Math.max(limiteDelTurno(e.clockInTime, e.venue.timezone).getTime(), e.limiteOlvidada?.getTime() ?? 0))

/** La primera checada vigente que no puede contar junto con [entrada, salida]. Con los candados de la persona ya tomados. */
async function laQueSeEncima(
  tx: Prisma.TransactionClient,
  entrada: Date,
  salida: Date,
  cuales: Prisma.TimeEntryWhereInput,
): Promise<Checada | null> {
  const vigentes = { ...cuales, validationStatus: { not: TimeEntryValidation.REJECTED } }
  // Un turno no dura días: su límite nunca llega a las 48 h.
  const olvidadas = await tx.timeEntry.findMany({
    where: { ...vigentes, salidaOlvidada: true, clockInTime: { gte: new Date(entrada.getTime() - 48 * 3_600_000), lte: entrada } },
    orderBy: { clockInTime: 'desc' },
    take: 10,
    select: DATOS,
  })
  return (
    olvidadas.find(o => enCero(o) && entrada < hastaDondeSeCorrige(o)) ??
    tx.timeEntry.findFirst({
      where: {
        ...vigentes,
        clockInTime: { lt: salida },
        // Empieza dentro de ésta (también una «Salida olvidada» en 0 h), sigue abierta o termina después de que ésta empieza.
        OR: [{ clockInTime: { gte: entrada } }, { clockOutTime: null }, { clockOutTime: { gt: entrada } }],
      },
      orderBy: { clockInTime: 'asc' },
      select: DATOS,
    })
  )
}

/** Lo que se sabe sin mirar la base: al guardar va antes de abrir la transacción. */
function exigirAjenaYPasada(c: { staffId: string; entrada: Date; salida: Date; actorStaffId: string; ahora: Date }): void {
  const { staffId, entrada, salida, actorStaffId, ahora } = c
  if (staffId === actorStaffId) {
    throw new ForbiddenError('No puedes agregar tu propia checada: tiene que hacerlo otra persona.', 'SELF_VALIDATION_FORBIDDEN')
  }
  if (salida <= entrada) throw new BadRequestError('La salida tiene que ser después de la entrada.', 'SALIDA_ANTES_DE_ENTRADA')
  if (salida > ahora) throw new BadRequestError('La salida no puede estar en el futuro.', 'SALIDA_EN_EL_FUTURO')
}

/**
 * Todo lo que impide agregar esa checada, sin escribir nada. La vista previa del asistente la corre sin candados (hz:3d4be3d8:D1); al
 * guardar va con los de la persona. `misma`: ya estaba agregada igual.
 */
export async function revisarChecadaAgregada(
  tx: Prisma.TransactionClient,
  c: { venueId: string; staffId: string; entrada: Date; salida: Date; actorStaffId: string; ahora: Date },
  conCandado = false,
) {
  const { venueId, staffId, entrada, salida } = c
  exigirAjenaYPasada(c)

  const persona = await tx.staffVenue.findUnique({
    where: { staffId_venueId: { staffId, venueId } },
    select: {
      startDate: true,
      endDate: true,
      staff: { select: { firstName: true } },
      venue: { select: { timezone: true, settings: { select: { rotatingShiftsEnabled: true } } } },
    },
  })
  if (!persona) throw new NotFoundError('Esa persona no es de tu equipo.', 'PERSONA_NO_ENCONTRADA')
  const zone = persona.venue.timezone || DEFAULT_TIMEZONE
  const local = (d: Date) => DateTime.fromJSDate(d, { zone })

  // El reporte sólo cuenta los días en que la persona fue del equipo: una checada fuera de ellos no saldría en ningún lado.
  const dia = local(entrada).toISODate()!
  if (dia < local(persona.startDate).toISODate()! || (persona.endDate && dia > local(persona.endDate).toISODate()!)) {
    const cuando = persona.endDate && dia > local(persona.endDate).toISODate()! ? ['dejó', persona.endDate] : ['entró a', persona.startDate]
    throw new BadRequestError(
      `${persona.staff.firstName} ${cuando[0]} tu equipo el ${local(cuando[1] as Date).toFormat('dd/MM/yyyy')}: ese día no puede tener checadas.`,
      'FUERA_DEL_EQUIPO',
    )
  }
  // Hasta el límite de fábrica de un turno, como la corrección de «Salida olvidada» (sin la hora de corte propia de la sucursal).
  const { limite } = await limiteYSalidaDeSuHorario(tx, {
    staffId,
    venueId,
    clockInTime: entrada,
    timezone: zone,
    rotativos: persona.venue.settings?.rotatingShiftsEnabled === true,
    corte: null,
  })
  if (salida > limite) {
    throw new BadRequestError(
      `Con esa entrada, la salida no puede pasar de las ${local(limite).toFormat("HH:mm 'del' dd/MM")}: un turno no dura días.`,
      'SALIDA_DESPUES_DEL_DIA',
    )
  }

  if (conCandado) await candadosDeSusChecadas(tx, staffId)
  // La misma, otra vez: doble toque o reintento tras perder la respuesta. Las horas exactas son su llave.
  const misma = await tx.timeEntry.findFirst({
    where: {
      staffId,
      venueId,
      clockInTime: entrada,
      clockOutTime: salida,
      agregadaAMano: true,
      validationStatus: { not: TimeEntryValidation.REJECTED },
    },
    select: { id: true, totalHours: true },
  })
  if (misma) return { misma, local }

  const encimada = await laQueSeEncima(tx, entrada, salida, { staffId })
  if (encimada) {
    const h = (d: Date) => local(d).toFormat('HH:mm')
    const elDia = local(encimada.clockInTime).toFormat('dd/MM')
    const mensaje =
      encimada.venueId !== venueId
        ? `${persona.staff.firstName} ya tiene una checada a esa hora en otra sucursal.`
        : encimada.salidaOlvidada
          ? `${persona.staff.firstName} ya tiene una «Salida olvidada» de las ${h(encimada.clockInTime)} del ${elDia}: corrige ésa en vez de agregar otra.`
          : encimada.clockOutTime
            ? `${persona.staff.firstName} ya tiene una checada de ${h(encimada.clockInTime)} a ${h(encimada.clockOutTime)} del ${elDia}: agrega sólo las horas que faltan.`
            : `${persona.staff.firstName} ya tiene una checada que sigue abierta desde las ${h(encimada.clockInTime)} del ${elDia}.`
    throw new ConflictError(mensaje, 'CHECADA_SE_ENCIMA', encimada.venueId === venueId ? { timeEntryId: encimada.id } : undefined)
  }
  return { misma: null, local }
}

export async function agregarChecada(params: {
  venueId: string
  staffId: string
  clockInTime: Date
  clockOutTime: Date
  motivo: string
  actorStaffId: string
  /** De dónde vino, si no fue el panel (la IA conectada). */
  source?: string
  ahora?: Date
}): Promise<ChecadaAgregada> {
  const { venueId, staffId, clockInTime: entrada, clockOutTime: salida, actorStaffId } = params
  const ahora = params.ahora ?? new Date()
  const motivo = params.motivo.replace(/\s+/g, ' ').trim()

  const checada = { venueId, staffId, entrada, salida, actorStaffId, ahora }
  exigirAjenaYPasada(checada)
  return prisma.$transaction(async tx => {
    const { misma, local } = await revisarChecadaAgregada(tx, checada, true)
    const respuesta = (timeEntryId: string, totalHours: number, repetida: boolean) => ({
      timeEntryId,
      clockInTime: entrada.toISOString(),
      clockOutTime: salida.toISOString(),
      totalHours,
      repetida,
    })
    if (misma) return respuesta(misma.id, Number(misma.totalHours), true)

    const actor = await tx.staff.findUnique({ where: { id: actorStaffId }, select: { firstName: true, lastName: true } })
    const quien = `${actor?.firstName ?? ''} ${actor?.lastName ?? ''}`.trim() || 'el gerente'
    const totalHours = Number(((salida.getTime() - entrada.getTime()) / 3_600_000).toFixed(2))
    const creada = await tx.timeEntry.create({
      data: {
        staffId,
        venueId,
        clockInTime: entrada,
        clockOutTime: salida,
        status: TimeEntryStatus.CLOCKED_OUT,
        totalHours,
        breakMinutes: 0,
        agregadaAMano: true,
        editedBy: actorStaffId,
        notes: `Agregada a mano por ${quien} el ${local(ahora).toFormat('dd/MM/yyyy')}: ${motivo}`,
      },
      select: { id: true },
    })
    // Dentro de la transacción: el historial atribuible es parte de la checada, no un aviso.
    await tx.activityLog.create({
      data: {
        staffId: actorStaffId,
        venueId,
        action: 'TIME_ENTRY_ADDED_BY_MANAGER',
        entity: 'TimeEntry',
        entityId: creada.id,
        data: {
          staffId,
          clockInTime: entrada.toISOString(),
          clockOutTime: salida.toISOString(),
          totalHours,
          motivo,
          ...(params.source ? { source: params.source } : {}),
        },
      },
    })
    return respuesta(creada.id, totalHours, false)
  })
}

/**
 * Antes de regresar a pendiente una checada RECHAZADA: si mientras tanto quedó otra vigente en su lugar (la agregada a mano que
 * la reemplazó o, si ésta es la agregada, cualquiera), revivirla contaría las mismas horas dos veces. Va dentro de la
 * transacción de quien la regresa y toma los candados de la persona (un alta o una corrección en curso esperan).
 */
export async function asegurarQueNoSeReemplazo(
  tx: Prisma.TransactionClient,
  { id, staffId }: { id: string; staffId: string },
): Promise<void> {
  await candadosDeSusChecadas(tx, staffId)
  const e = await tx.timeEntry.findUnique({ where: { id }, select: DATOS })
  if (!e) return
  const otra = await laQueSeEncima(tx, e.clockInTime, enCero(e) ? hastaDondeSeCorrige(e) : (e.clockOutTime ?? new Date()), {
    staffId,
    id: { not: id },
    // Dos que marcó la persona se encimaban ya antes de «Agregar checada»: eso no lo decide esta regla.
    ...(e.agregadaAMano ? {} : { agregadaAMano: true }),
  })
  if (!otra) return
  const h = (d: Date, f: string) => DateTime.fromJSDate(d, { zone: otra.venue.timezone || DEFAULT_TIMEZONE }).toFormat(f)
  const cual =
    otra.venueId === e.venueId
      ? `de ${h(otra.clockInTime, 'HH:mm')} a ${otra.clockOutTime ? h(otra.clockOutTime, 'HH:mm') : 'ahora'} del ${h(otra.clockInTime, 'dd/MM')}`
      : 'en otra sucursal'
  throw new ConflictError(
    otra.agregadaAMano
      ? `Ya se agregó a mano otra checada ${cual}: quítala antes de regresar ésta a pendiente.`
      : `Ya tiene otra checada ${cual}: recházala antes de regresar ésta a pendiente.`,
    'CHECADA_SE_ENCIMA',
  )
}

const yaAprobada = () => new ConflictError('Esa checada ya está aprobada: regrésala a pendiente antes de quitarla.', 'CHECADA_APROBADA')

function exigirAjenaParaQuitar(staffId: string, actorStaffId: string): void {
  if (staffId !== actorStaffId) return
  throw new ForbiddenError('No puedes quitar tu propia checada: tiene que hacerlo otra persona.', 'SELF_VALIDATION_FORBIDDEN')
}

export function exigirQueSePuedaQuitar(
  e: { staffId: string; agregadaAMano: boolean; validationStatus: TimeEntryValidation },
  actorStaffId: string,
): void {
  exigirAjenaParaQuitar(e.staffId, actorStaffId)
  if (!e.agregadaAMano) throw new ConflictError('Sólo se pueden quitar las checadas que se agregaron a mano.', 'NO_ES_AGREGADA')
  if (e.validationStatus === TimeEntryValidation.APPROVED) throw yaAprobada()
}

/**
 * Quita una checada que se agregó a mano. Su contenido queda en la bitácora. `vista`: la revisión que tenía cuando la persona
 * confirmó; si ya cambió (alguien deshizo el rechazo), quitarla borraría horas que ahora sí cuentan.
 */
export async function quitarChecadaAgregada(params: {
  venueId: string
  timeEntryId: string
  actorStaffId: string
  vista?: TimeEntryValidation
  source?: string
}): Promise<void> {
  const { venueId, timeEntryId, actorStaffId } = params
  await prisma.$transaction(async tx => {
    const noEsta = () => new NotFoundError('Esa checada ya no está.', 'ENTRADA_NO_ENCONTRADA')
    const duena = await tx.timeEntry.findFirst({ where: { id: timeEntryId, venueId }, select: { staffId: true } })
    if (!duena) throw noEsta()
    exigirAjenaParaQuitar(duena.staffId, actorStaffId)
    await candadosDeSusChecadas(tx, duena.staffId)
    const e = await tx.timeEntry.findFirst({
      where: { id: timeEntryId, venueId },
      select: {
        staffId: true,
        clockInTime: true,
        clockOutTime: true,
        totalHours: true,
        notes: true,
        agregadaAMano: true,
        validationStatus: true,
      },
    })
    if (!e) throw noEsta()
    exigirQueSePuedaQuitar(e, actorStaffId)
    // Aprobada en la bitácora de la organización: puede traer un depósito. Condición del borrado, no una lectura de antes: quien
    // aprueba no toma los candados de la persona.
    const { count } = await tx.timeEntry.deleteMany({
      where: {
        id: timeEntryId,
        AND: [{ validationStatus: { not: TimeEntryValidation.APPROVED } }, ...(params.vista ? [{ validationStatus: params.vista }] : [])],
      },
    })
    if (count === 0) {
      const quedo = await tx.timeEntry.findUnique({ where: { id: timeEntryId }, select: { validationStatus: true } })
      if (quedo && quedo.validationStatus !== TimeEntryValidation.APPROVED) {
        throw new ConflictError(
          `Esa checada cambió mientras la veías: ahora está ${quedo.validationStatus === TimeEntryValidation.REJECTED ? 'rechazada y sus horas ya no cuentan' : 'pendiente y sus horas sí cuentan'}. Revísala otra vez antes de quitarla.`,
          'CHECADA_CAMBIO',
        )
      }
      throw yaAprobada()
    }
    await tx.activityLog.create({
      data: {
        staffId: actorStaffId,
        venueId,
        action: 'TIME_ENTRY_ADDED_REMOVED',
        entity: 'TimeEntry',
        entityId: timeEntryId,
        data: {
          staffId: e.staffId,
          clockInTime: e.clockInTime.toISOString(),
          clockOutTime: e.clockOutTime?.toISOString() ?? null,
          totalHours: Number(e.totalHours ?? 0),
          notes: e.notes,
          ...(params.source ? { source: params.source } : {}),
        },
      },
    })
  })
}
