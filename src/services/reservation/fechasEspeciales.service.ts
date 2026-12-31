import { createHash } from 'crypto'
import { Prisma } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import { getReservationSettings, type DaySchedule, type OperatingHours } from '@/services/dashboard/reservationSettings.service'
import { HORA_DE_CORTE } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { withSerializableRetry } from '@/utils/serializableRetry'
import { utcTs } from '@/utils/sqlDates'
import { SE_RESERVA_EN_LINEA } from './publicReservationCapabilities'
import { enLetra, exigirNochesSinEncimar, laSacaUnaFecha, otroDia, ratosDelDia, soloLaSemana, type Rato } from './ratoAbierto'
import { recibeMesas } from './salonDeMesas'

/**
 * El horario de una sola fecha (hz:nube0000:na2e9b25): cerrar el 1 de enero, abrir un domingo o cerrar más temprano, sin tocar la semana.
 * Aquí se pone y se quita; quien lee el horario no se entera de dónde salió (`ratoAbierto`).
 */
export interface FechaEspecial extends DaySchedule {
  date: string
}

const DIAS_POR_GUARDADO = 92
const FECHAS_POR_SUCURSAL = 366
/** Cuántas se enseñan por nombre; el total siempre es el exacto. ponytail: de una vez y sin páginas; si un negocio lo rebasa, paginar. */
const RESERVAS_A_LA_VISTA = 500

export interface ReservaFuera {
  id: string
  confirmationCode: string
  startsAt: Date
  partySize: number
  /** Quién reservó: su ficha o el nombre que dejó. */
  name: string | null
  service: string | null
}

interface Fuera {
  total: number
  reservations: ReservaFuera[]
  /** Quiénes son, a qué hora y (los de la lista) a nombre de quién: cambia si alguien reserva, cancela, se mueve o ya es de otra persona. */
  version: string
}

export interface FechasGuardadas {
  specialDates: FechaEspecial[]
  /** Las reservas activas que no caben en el horario que resulta. No se cancelan ni se mueven: alguien les tiene que avisar. */
  outside: Fuera
}

/** Para las apps: `operatingHours` sigue siendo la semana y las fechas van aparte. */
export const fechasDe = (hours: OperatingHours | null | undefined, desde = ''): FechaEspecial[] =>
  Object.entries(hours?.fechas ?? {})
    .filter(([date]) => date >= desde)
    .map(([date, dia]) => ({ date, ...dia }))
    .sort((a, b) => a.date.localeCompare(b.date))

async function zonaYGiro(client: Prisma.TransactionClient | typeof prisma, venueId: string) {
  const venue = await client.venue.findUnique({ where: { id: venueId }, select: { timezone: true, type: true } })
  if (!venue) throw new NotFoundError('Negocio no encontrado')
  return venue
}

const hoyEn = (timezone: string) => formatInTimeZone(new Date(), timezone, 'yyyy-MM-dd')

export async function verFechasEspeciales(venueId: string): Promise<{ specialDates: FechaEspecial[] }> {
  const { timezone } = await zonaYGiro(prisma, venueId)
  const { operatingHours } = await getReservationSettings(venueId)
  return { specialDates: fechasDe(operatingHours, hoyEn(timezone)) }
}

/**
 * Pone (`horario`) o quita (`horario: null`) el horario de cada fecha de `from` a `to`. Con `soloVer` no guarda nada: contesta lo mismo que
 * contestaría al guardar. Repetir el mismo guardado deja lo mismo y contesta el mismo número.
 *
 * `version` es la `outside.version` que vio quien confirma: si desde entonces cambió quién queda fuera, no se guarda y lo tiene que ver otra vez.
 * Así nadie se queda con su cita en un día cerrado sin que el dueño lo haya visto, y no depende de que le llegue la respuesta de guardar.
 */
export async function ponerFechasEspeciales(a: {
  venueId: string
  from: string
  to?: string
  horario: DaySchedule | null
  soloVer?: boolean
  version?: string
  staffId?: string
}): Promise<FechasGuardadas> {
  const { venueId, from, horario, soloVer = false, version, staffId } = a
  const to = a.to ?? from
  if (to < from) throw new BadRequestError('La fecha final debe ser igual o posterior a la inicial')
  const fechas: string[] = []
  for (let dia = from; dia <= to; dia = otroDia(dia, 1)) {
    if (fechas.length === DIAS_POR_GUARDADO) throw new BadRequestError(`Son demasiados días de una vez: el máximo es ${DIAS_POR_GUARDADO}.`)
    fechas.push(dia)
  }
  // Un día cerrado no guarda las horas que traía el formulario.
  const nuevo = horario && (horario.enabled ? horario : { enabled: false, ranges: [] })
  if (nuevo?.enabled && nuevo.ranges.length === 0)
    throw new BadRequestError('Pon a qué hora abre y cierra ese día, o márcalo como cerrado.')

  const resultado = await withSerializableRetry(async tx => {
    const { timezone, type } = await zonaYGiro(tx, venueId)
    const hoy = hoyEn(timezone)
    if (from < hoy) throw new BadRequestError('Elige una fecha de hoy en adelante.')
    const { operatingHours: antes, scheduling } = await getReservationSettings(venueId, tx)
    const quedan = { ...antes.fechas }
    for (const fecha of fechas) {
      if (nuevo) quedan[fecha] = nuevo
      else delete quedan[fecha]
    }
    const despues: OperatingHours = { ...antes, fechas: quedan }
    exigirNochesSinEncimar(despues, fechas, timezone)
    const specialDates = fechasDe(despues, hoy)
    if (nuevo && specialDates.length > FECHAS_POR_SUCURSAL) {
      throw new BadRequestError(`Ya tienes ${FECHAS_POR_SUCURSAL} fechas con horario propio. Quita alguna antes de agregar otra.`)
    }

    if (!soloVer) {
      if (nuevo) {
        const datos = { enabled: nuevo.enabled, ranges: nuevo.ranges as unknown as Prisma.InputJsonValue }
        for (const date of fechas) {
          await tx.reservationDateOverride.upsert({
            where: { venueId_date: { venueId, date } },
            create: { venueId, date, createdById: staffId ?? null, ...datos },
            update: datos,
          })
        }
      } else {
        await tx.reservationDateOverride.deleteMany({ where: { venueId, date: { gte: from, lte: to } } })
      }
    }
    const outside = await reservasFuera(tx, { venueId, from, to, antes, despues, timezone, conMesas: recibeMesas(type), scheduling })
    if (!soloVer && version && version !== outside.version) {
      throw new ConflictError(
        'Mientras lo revisabas cambió una reserva de esos días. Mira quién queda fuera y confírmalo otra vez.',
        'OUTSIDE_CHANGED',
      )
    }
    return { specialDates, outside }
  })

  if (!soloVer) {
    logAction({
      staffId,
      venueId,
      action: nuevo ? 'RESERVATION_SPECIAL_DATES_SET' : 'RESERVATION_SPECIAL_DATES_REMOVED',
      entity: 'ReservationDateOverride',
      entityId: venueId,
      data: { from, to, ...(nuevo && { enabled: nuevo.enabled, ranges: nuevo.ranges }), reservationsOutside: resultado.outside.total },
    })
  }
  return resultado
}

/**
 * Las reservas activas que EMPIEZAN de las 0:00 de `from` a las 4:00 del día que sigue a `to` (o hasta donde cierre esa noche, si cierra
 * después) y no caben en el horario que queda. El número habla de cómo queda esa noche, no de qué cambio la dejó así.
 */
async function reservasFuera(
  tx: Prisma.TransactionClient,
  a: {
    venueId: string
    from: string
    to: string
    antes: OperatingHours
    despues: OperatingHours
    timezone: string
    conMesas: boolean
    scheduling: { tableDurationMin: number | null }
  },
): Promise<Fuera> {
  const { venueId, from, to, antes, despues, timezone } = a
  const desde = fromZonedTime(`${from}T00:00:00`, timezone)
  const corte = fromZonedTime(`${otroDia(to, 1)}T0${HORA_DE_CORTE}:00:00`, timezone)
  const deEsaNoche = [antes, despues, soloLaSemana(antes)].flatMap(hours => ratosDelDia(hours, to, timezone))
  const hasta = new Date(Math.max(corte.getTime(), ...deEsaNoche.map(rato => rato.endsAt.getTime())))

  const abiertos: Rato[] = []
  for (let dia = otroDia(from, -1); dia <= otroDia(to, 1); dia = otroDia(dia, 1)) abiertos.push(...ratosDelDia(despues, dia, timezone))
  const cabe =
    abiertos.length === 0
      ? Prisma.sql`FALSE`
      : Prisma.join(
          abiertos.map(rato => Prisma.sql`(r."startsAt" >= ${utcTs(rato.startsAt)} AND f.fin <= ${utcTs(rato.endsAt)})`),
          ' OR ',
        )
  const fin = a.conMesas ? finDeMesa(venueId, a.scheduling.tableDurationMin) : Prisma.sql`r."endsAt"`
  // `todas`: también las que no caben en la lista. Una suma, para que no importe el orden.
  const filas = await tx.$queryRaw<{ id: string; total: bigint; todas: string }[]>`
    SELECT r.id, COUNT(*) OVER () AS total, SUM(hashtextextended(r.id || r."startsAt"::text, 0)) OVER ()::text AS todas
    FROM "Reservation" r CROSS JOIN LATERAL (SELECT ${fin} AS fin) f
    WHERE r."venueId" = ${venueId}
      AND r.status IN ('PENDING', 'CONFIRMED', 'CHECKED_IN')
      AND r."startsAt" >= ${utcTs(desde)} AND r."startsAt" <= ${utcTs(hasta)}
      AND r."endsAt" > ${utcTs(new Date())}
      AND NOT (${cabe})
    ORDER BY r."startsAt", r.id
    LIMIT ${RESERVAS_A_LA_VISTA}`
  if (filas.length === 0) return { total: 0, reservations: [], version: 'nadie' }

  const reservas = await tx.reservation.findMany({
    where: { venueId, id: { in: filas.map(fila => fila.id) } },
    select: {
      id: true,
      confirmationCode: true,
      startsAt: true,
      partySize: true,
      guestName: true,
      customer: { select: { firstName: true, lastName: true } },
      product: { select: { name: true } },
    },
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    take: RESERVAS_A_LA_VISTA,
  })
  const reservations = reservas.map(({ guestName, customer, product, ...r }) => ({
    ...r,
    name: [customer?.firstName, customer?.lastName].filter(Boolean).join(' ') || guestName || null,
    service: product?.name ?? null,
  }))
  const version = createHash('sha256')
    .update(JSON.stringify([filas[0].todas, reservations]))
    .digest('hex')
    .slice(0, 16)
  return { total: Number(filas[0].total), reservations, version }
}

/**
 * Hasta qué hora tiene que estar abierto para esa reserva. Una cita o una clase, hasta que termina; a una MESA se le recibe hasta una hora
 * antes de cerrar aunque dure más. Lo mismo que `esDeMesa`, `duraSuMesa` y `minutosAntesDeCerrar` (`salonDeMesas`), en SQL.
 */
function finDeMesa(venueId: string, minutos: number | null): Prisma.Sql {
  const suyos = Prisma.sql`FROM "Product" p WHERE p."venueId" = ${venueId} AND (p.id = r."productId" OR p.id = ANY(r."productIds"))`
  const enLinea = Prisma.join(SE_RESERVA_EN_LINEA.map(tipo => Prisma.sql`${tipo}::"ProductType"`))
  return Prisma.sql`CASE
    WHEN r."classSessionId" IS NOT NULL
      OR EXISTS (SELECT 1 ${suyos} AND p.type = 'EVENT' AND p.active)
      OR (EXISTS (SELECT 1 ${suyos} AND p.type IN (${enLinea}))
        AND EXISTS (SELECT 1 FROM "Product" o WHERE o."venueId" = ${venueId} AND o.active AND o.type IN (${enLinea})))
    THEN r."endsAt"
    ELSE r."startsAt" + LEAST(60, GREATEST(r.duration, ${minutos ?? 120}::int)) * INTERVAL '1 minute'
  END`
}

/** ¿El horario de una fecha deja fuera esta clase? Se pregunta con la clase ya bloqueada y dentro de la transacción que aparta el lugar. */
export async function claseCerradaPorSuFecha(
  tx: Prisma.TransactionClient,
  venueId: string,
  clase: { startsAt: Date; endsAt: Date },
): Promise<boolean> {
  const { operatingHours } = await getReservationSettings(venueId, tx)
  if (!operatingHours.fechas) return false
  const { timezone } = await zonaYGiro(tx, venueId)
  return laSacaUnaFecha(operatingHours, clase.startsAt, clase.endsAt, timezone)
}

/** Para la clienta: recepción sí la puede apuntar ese día. */
export async function exigirClaseAbierta(tx: Prisma.TransactionClient, venueId: string, clase: { startsAt: Date; endsAt: Date }) {
  if (await claseCerradaPorSuFecha(tx, venueId, clase)) {
    throw new ConflictError('Ese día el negocio cambió su horario. Elige otra clase.', 'CLASS_DATE_CLOSED')
  }
}

/** «N reservas quedan fuera del horario del viernes 1 de enero y su madrugada. Siguen en pie.» */
export const avisoDeFuera = (total: number, from: string, to = from): string | null =>
  total === 0
    ? null
    : `${total === 1 ? '1 reserva queda' : `${total} reservas quedan`} fuera del horario ${
        from === to ? `del ${enLetra(from)}` : `del ${enLetra(from)} al ${enLetra(to)}`
      } y su madrugada. ${total === 1 ? 'Sigue' : 'Siguen'} en pie.`
