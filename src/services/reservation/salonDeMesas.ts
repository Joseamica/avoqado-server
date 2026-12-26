import { Prisma, type VenueType } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { categoryOfVenueType } from '@/utils/venueTypeCategory'
import { cupoDeMesas, type MesaDelSalon, type ReservaDeMesa } from '@/services/reservation/cupoDeMesas'
import { ConflictError } from '@/errors/AppError'
import { isStaffAware, type StaffAwareReservationSettings } from '@/services/reservation/reservationStaffMode'

type Cliente = Prisma.TransactionClient | typeof prisma

const ACTIVAS = ['PENDING', 'CONFIRMED', 'CHECKED_IN'] as const
const UN_DIA = 86_400_000

/** hz:dfe25992:D22 · Los giros que reservan MESA. En los demás (una estética con «estaciones», una clínica) nada de esto aplica. */
export function recibeMesas(tipo: VenueType | null | undefined): boolean {
  return !!tipo && (categoryOfVenueType(tipo) === 'FOOD_SERVICE' || tipo === 'HOTEL_RESTAURANT' || tipo === 'NIGHTCLUB')
}

/** Citas, clases y eventos: lo que se reserva por servicio y no por mesa. */
const POR_SERVICIO = { type: { in: ['APPOINTMENTS_SERVICE', 'EVENT', 'CLASS'] } } satisfies Prisma.ProductWhereInput

/** Con uno activo (los que enseña `getVenueInfo`), su página de reservas ofrece eso y no mesas. */
async function ofreceServicios(client: Cliente, venueId: string): Promise<boolean> {
  return (await client.product.count({ where: { venueId, active: true, ...POR_SERVICIO } })) > 0
}

const productosDe = (r: { productId: string | null; productIds: string[] }): string[] =>
  r.productId ? [r.productId, ...r.productIds] : r.productIds

/** De estos productos, los que se reservan por servicio; con `activo`, sólo los que hoy se ofrecen. */
async function porServicio(client: Cliente, venueId: string, productos: string[], activo?: true): Promise<Set<string>> {
  const ids = [...new Set(productos)]
  if (ids.length === 0) return new Set()
  const suyos = await client.product.findMany({
    where: { venueId, id: { in: ids }, ...(activo && { active: true }), ...POR_SERVICIO },
    select: { id: true },
    take: ids.length,
  })
  return new Set(suyos.map(p => p.id))
}

/**
 * ¿Una reserva con estos productos se guarda y se cambia como MESA? Quien llama ya sabe que el giro recibe mesas.
 * - Si el negocio no ofrece citas, clases ni eventos, siempre. No basta con «sin productos»: el POS obliga a RECEPCIÓN a elegir un
 *   servicio, y ahí sólo puede ser uno de los de antes (`SERVICE`) o una cita que el DUEÑO apagó para ofrecer mesas.
 * - Si ofrece alguno (un hotel con restaurante), las de esos tipos no lo son. Con la suya apagada no se sabe si era un masaje en pausa o la
 *   «Reservación» con que se apuntaban mesas: se cambia como cita, para que no se encime con otra, y en `leerSalon` ocupa una mesa.
 */
export async function esDeMesa(client: Cliente, venueId: string, productos: string[]): Promise<boolean> {
  return (await porServicio(client, venueId, productos)).size === 0 || !(await ofreceServicios(client, venueId))
}

/** Las que se reservan: activas y sin las fichas de barra (cuentas con nombre). Una con 0 personas no dice a quién se le puede dar. */
async function leerMesas(client: Cliente, venueId: string): Promise<{ mesas: MesaDelSalon[]; sinPersonas: number }> {
  const todas = await client.table.findMany({ where: { venueId, active: true, isTabSlot: false }, select: { id: true, capacity: true } })
  const mesas = todas.filter(m => m.capacity > 0)
  return { mesas, sinPersonas: todas.length - mesas.length }
}

export interface Salon {
  mesas: MesaDelSalon[]
  /** Todas las reservas activas de esos días, de cualquier tipo: las que cuentan para «Máximo por horario». */
  activas: Array<Pick<ReservaDeMesa, 'inicio' | 'fin' | 'mesa'>>
  /** ¿Se le puede dar mesa (o ESA mesa) sin quitársela a nadie? */
  seLePuedeDar: (nueva: Nueva) => boolean
}
/** Lo que se pregunta. Sin `id`: la cuenta desempata por él, y la página y el guardado tienen que preguntar lo mismo. */
type Nueva = Omit<ReservaDeMesa, 'id'>

/**
 * La única lectura del salón, para ofrecer, guardar y cambiar de hora: si cada quien leyera su propio rango, la página ofrecería una hora
 * que el guardado rechaza. Es el día LOCAL de `fecha` con un día de margen a cada lado, y no depende de «ahora».
 */
export async function leerSalon(
  client: Cliente,
  args: { venueId: string; timezone: string; fecha: Date | string; /** La reserva que se está moviendo. */ sinContar?: string },
): Promise<Salon> {
  const dia = typeof args.fecha === 'string' ? args.fecha : formatInTimeZone(args.fecha, args.timezone, 'yyyy-MM-dd')
  const medianoche = fromZonedTime(`${dia}T00:00:00`, args.timezone).getTime()
  const { mesas } = await leerMesas(client, args.venueId)
  const reservas = await client.reservation.findMany({
    where: {
      venueId: args.venueId,
      status: { in: [...ACTIVAS] },
      startsAt: { lt: new Date(medianoche + 2 * UN_DIA) },
      blockedEndsAt: { gt: new Date(medianoche - UN_DIA) },
      ...(args.sinContar ? { id: { not: args.sinContar } } : {}),
    },
    select: {
      id: true,
      startsAt: true,
      endsAt: true,
      blockedEndsAt: true,
      tableId: true,
      partySize: true,
      productId: true,
      productIds: true,
      classSessionId: true,
    },
  })
  const ofrecidos = await porServicio(client, args.venueId, reservas.flatMap(productosDe), true)
  const activas = reservas.map(r => ({
    id: r.id,
    inicio: r.startsAt.getTime(),
    fin: (r.blockedEndsAt ?? r.endsAt).getTime(),
    personas: r.partySize,
    mesa: r.tableId,
    // Una sesión de clase, o una cita, clase o evento que hoy se ofrece, sólo ocupa mesa si alguien se la puso; lo demás, siempre.
    ocupaMesa: r.tableId !== null || (!r.classSessionId && !productosDe(r).some(p => ofrecidos.has(p))),
  }))
  const cuenta = cupoDeMesas(
    mesas,
    activas.filter(r => r.ocupaMesa),
  )
  return { mesas, activas, seLePuedeDar: nueva => cuenta({ ...nueva, id: '' }) }
}

/** Sin mesas dadas de alta ni «Máximo por horario» no hay con qué topar. */
const hayTope = (salon: Salon, maximo: number | null | undefined): boolean => salon.mesas.length > 0 || maximo != null

/** ¿Queda lugar para una CLIENTA? La misma pregunta al ofrecer, al guardar y al cambiar de hora. El personal no se topa. */
export function quedaLugar(salon: Salon, maximo: number | null | undefined, nueva: Nueva): boolean {
  if (maximo != null && salon.activas.filter(r => r.inicio < nueva.fin && nueva.inicio < r.fin).length >= maximo) return false
  if (salon.mesas.length === 0) return true
  // Un grupo más grande que toda mesa sólo lo acomoda RECEPCIÓN, juntando mesas.
  return salon.mesas.some(m => m.capacity >= nueva.personas) && salon.seLePuedeDar(nueva)
}

/**
 * ¿Está libre ESA mesa? Lo dice la cuenta. Una que la cuenta no conoce (no dice para cuántas personas es, o ya no está activa) está libre
 * mientras nadie la tenga puesta.
 */
export function mesaLibre(salon: Salon, mesa: string, nueva: Nueva): boolean {
  if (salon.mesas.some(m => m.id === mesa)) return salon.seLePuedeDar({ ...nueva, mesa })
  return !salon.activas.some(r => r.mesa === mesa && r.inicio < nueva.fin && nueva.inicio < r.fin)
}

/**
 * «Cambiar horario» de una reserva de MESA: el salón sin contarla a ella misma. `null` si no es de mesa o el negocio no tiene ningún tope:
 * entonces manda la regla de las citas. No pregunta si el negocio recibe reservas de mesa en línea: la que ya existe se puede mover.
 */
export async function salonAlCambiar(
  client: Cliente,
  args: {
    reserva: { id: string; venueId: string; productId: string | null; productIds: string[] }
    venue: { type: VenueType; timezone: string }
    fecha: Date
    maximo: number | null | undefined
  },
): Promise<Salon | null> {
  const { reserva, venue } = args
  if (!recibeMesas(venue.type) || !(await esDeMesa(client, reserva.venueId, productosDe(reserva)))) return null
  const salon = await leerSalon(client, { venueId: reserva.venueId, timezone: venue.timezone, fecha: args.fecha, sinContar: reserva.id })
  return hayTope(salon, args.maximo) ? salon : null
}

/** El mismo rechazo al guardar, al apartar y al cambiar de hora: su página vuelve a pedir las horas. */
export const sinMesa = () => new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.', 'SIN_MESA')

/**
 * ¿Este negocio recibe reservas de MESA en línea? Lo deciden aquí la ficha pública, las horas y el guardado. `maxPartySize` es su mesa más
 * grande, o `null` si sólo tiene «Máximo por horario». Sin ningún tope no se ofrece: hz:dfe25992:D22 empezó con seis grupos donde caben dos.
 */
export async function mesaEnLinea(
  client: Cliente,
  venue: { id: string; type: VenueType | null | undefined },
  settings: StaffAwareReservationSettings & { scheduling: { pacingMaxPerSlot: number | null } },
): Promise<{ maxPartySize: number | null } | null> {
  if (!recibeMesas(venue.type) || isStaffAware(settings) || (await ofreceServicios(client, venue.id))) return null
  const { mesas } = await leerMesas(client, venue.id)
  if (mesas.length > 0) return { maxPartySize: Math.max(...mesas.map(m => m.capacity)) }
  return settings.scheduling.pacingMaxPerSlot == null ? null : { maxPartySize: null }
}

/** Los datos para los Ajustes del panel; el texto lo decide la pantalla, que sabe lo que el DUEÑO está cambiando. */
export async function resumenDeMesas(client: Cliente, venueId: string) {
  const { mesas, sinPersonas } = await leerMesas(client, venueId)
  return {
    mesas: mesas.length,
    lugares: mesas.reduce((suma, m) => suma + m.capacity, 0),
    sinPersonas,
    ofreceServicios: await ofreceServicios(client, venueId),
  }
}
