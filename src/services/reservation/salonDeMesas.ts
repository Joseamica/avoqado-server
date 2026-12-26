import { Prisma, type VenueType } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { categoryOfVenueType } from '@/utils/venueTypeCategory'
import { cupoDeMesas, porHora, type MesaDelSalon, type ReservaDeMesa } from '@/services/reservation/cupoDeMesas'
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

/** De estos productos, los que se reservan por servicio, y si hoy se ofrecen. */
async function porServicio(client: Cliente, venueId: string, productos: string[]): Promise<{ id: string; active: boolean }[]> {
  const ids = [...new Set(productos)]
  if (ids.length === 0) return []
  return client.product.findMany({
    where: { venueId, id: { in: ids }, ...POR_SERVICIO },
    select: { id: true, active: true },
    take: ids.length,
  })
}

/**
 * ¿Una reserva con estos productos es de MESA o es una cita? Quien llama ya sabe que el giro recibe mesas.
 * - Si el negocio no ofrece citas, clases ni eventos, de mesa. No basta con «sin productos»: el POS obliga a RECEPCIÓN a elegir un servicio,
 *   y ahí sólo puede ser uno de los de antes (`SERVICE`) o una cita que el DUEÑO apagó para ofrecer mesas.
 * - Si ofrece alguno (un hotel con restaurante), las de esos tipos son citas.
 * - `duda`: ofrece alguno, y el de la reserva está apagado. Pudo ser un masaje en pausa o la «Reservación» con que se apuntaban mesas. Al
 *   cambiarla tiene que caber como las dos cosas, y en `leerSalon` ocupa una mesa.
 */
export async function comoSeReserva(client: Cliente, venueId: string, productos: string[]): Promise<'mesa' | 'cita' | 'duda'> {
  const suyos = await porServicio(client, venueId, productos)
  if (suyos.length === 0 || !(await ofreceServicios(client, venueId))) return 'mesa'
  return suyos.some(p => p.active) ? 'cita' : 'duda'
}

/** Las que se reservan: activas y sin las fichas de barra (cuentas con nombre). Una con 0 personas no dice a quién se le puede dar. */
async function leerMesas(client: Cliente, venueId: string) {
  const todas = await client.table.findMany({
    where: { venueId, active: true, isTabSlot: false },
    select: {
      id: true,
      capacity: true,
      status: true,
      updatedAt: true,
      currentOrder: { select: { createdAt: true, clientCreatedAt: true, covers: true, reservationId: true } },
    },
  })
  const conLugares = todas.filter(m => m.capacity > 0)
  return {
    mesas: conLugares.map(({ id, capacity }): MesaDelSalon => ({ id, capacity })),
    /** Con gente: desde que se abrió su cuenta en el aparato o, si sólo la marcaron ocupada, desde entonces. */
    ocupadas: conLugares
      .filter(m => m.status === 'OCCUPIED')
      .map(({ id, capacity, updatedAt, currentOrder: cuenta }) => ({
        mesa: id,
        desde: (cuenta?.clientCreatedAt ?? cuenta?.createdAt ?? updatedAt).getTime(),
        /** 0 es «Sin comensales»: tampoco dice cuántos son. */
        personas: cuenta?.covers || null,
        capacity,
        reserva: cuenta?.reservationId ?? null,
      })),
    sinPersonas: todas.length - conLugares.length,
  }
}

const MEDIA_HORA = 30 * 60_000

/**
 * Cuánto suele quedarse un grupo en su mesa: lo que puso el DUEÑO en Ajustes o, si lo dejó en automático, según cuántos son. Es la tabla que
 * sugiere Tablein (docs/audit/2026-12-25-cupo-de-mesas/mercado-2a.md, en el workspace).
 */
export function minutosDeMesa(fijos: number | null | undefined, personas: number): number {
  return fijos ?? (personas <= 4 ? 120 : personas <= 6 ? 150 : 180)
}

/** La única definición de cuánto ocupa su mesa una reserva: lo que se apuntó, y nunca menos de lo que suele quedarse un grupo así. */
export const duraSuMesa = (apuntados: number, fijos: number | null | undefined, personas: number): number =>
  Math.max(apuntados, minutosDeMesa(fijos, personas))

/** Al último grupo se le recibe una hora antes de cerrar aunque su mesa dure más, no a la hora en que ya se habría ido. */
export const minutosAntesDeCerrar = (dura: number): number => Math.min(60, dura)

/** ¿La falta la puso el trabajo automático porque nadie tocó «Llegó»? Que no vinieron sólo lo sabe una persona. */
const faltaDelSistema = (statusLog: Prisma.JsonValue): boolean =>
  Array.isArray(statusLog) && (statusLog[statusLog.length - 1] as { by?: string | null } | undefined)?.by === 'SYSTEM'

export interface Salon {
  mesas: MesaDelSalon[]
  /** Todas las reservas activas de esos días, de cualquier tipo: las que cuentan para «Máximo por horario». */
  activas: Array<Pick<ReservaDeMesa, 'inicio' | 'fin' | 'mesa'>>
  /** Hasta cuándo ocupa su mesa. */
  hasta: (r: Nueva) => number
  /** ¿Se le puede dar mesa (o ESA mesa) sin quitársela a nadie? */
  seLePuedeDar: (nueva: Nueva) => boolean
}
/** Lo que se pregunta. Sin `id`: la cuenta desempata por él, y la página y el guardado tienen que preguntar lo mismo. */
type Nueva = Omit<ReservaDeMesa, 'id'>

type Ocupada = Awaited<ReturnType<typeof leerMesas>>['ocupadas'][number]

/**
 * Quien tiene una mesa ahora la ocupa lo que suele quedarse un grupo así y, si ya se pasó, media hora más. Si es el grupo de una reserva,
 * cuenta donde está sentado y no otra vez por su reserva (`suyas`), y esa mesa es suya hasta que su reserva acaba. Cuál es la suya: la que le
 * dio origen a la cuenta, la que tiene puesta esa mesa o, si no, una que se le parece: se sentaron alrededor de su hora y no son más de los que
 * reservaron y uno más (menos sí: la tablet abre con 2 y no siempre lo corrigen). Con esa última pista se esperan 15 minutos, que en ese rato
 * suele ser gente sin reserva y el grupo aún no llega. Las reservas que sobran siguen apartando mesa: quizá todavía no les abren la suya.
 */
function sentadosAhora(ocupadas: Ocupada[], empezadas: Array<ReservaDeMesa & { llego: boolean }>, hasta: Salon['hasta'], ahora: number) {
  type Empezada = (typeof empezadas)[number]
  const porSentarse = new Set([...empezadas].sort(porHora))
  const suya = new Map<Ocupada, Empezada>()
  const pistas: Array<(r: Empezada, o: Ocupada) => boolean> = [
    (r, o) => r.id === o.reserva,
    (r, o) => r.mesa === o.mesa,
    (r, o) =>
      (r.llego || ahora >= r.inicio + MEDIA_HORA / 2) &&
      o.desde > r.inicio - MEDIA_HORA &&
      o.desde < r.inicio + 1.5 * MEDIA_HORA &&
      (o.personas === null || o.personas <= r.personas + 1),
  ]
  const porLlegada = [...ocupadas].sort((a, b) => a.desde - b.desde)
  for (const pista of pistas)
    for (const o of porLlegada) {
      const r = suya.has(o) ? undefined : [...porSentarse].find(x => pista(x, o))
      if (r && porSentarse.delete(r)) suya.set(o, r)
    }
  const sentados = porLlegada.map((o): ReservaDeMesa => {
    const r = suya.get(o)
    const personas = Math.max(o.personas ?? o.capacity, r?.personas ?? 0)
    const fin = Math.max(hasta({ inicio: o.desde, fin: r?.fin ?? 0, personas }), ahora + MEDIA_HORA)
    return { id: `sentados ${o.mesa}`, inicio: ahora, fin, personas, mesa: o.mesa }
  })
  return { sentados, suyas: new Set([...suya.values()].map(r => r.id)) }
}

/**
 * La única lectura del salón, para ofrecer, guardar y cambiar de hora: si cada quien leyera su propio rango, la página ofrecería una hora
 * que el guardado rechaza. Es el día LOCAL de `fecha` con un día de margen a cada lado.
 *
 * `enLinea`: el negocio recibe reservas de mesa en línea. Nadie suelta su mesa antes de lo que suele quedarse (`minutos`, los de Ajustes)
 * aunque RECEPCIÓN lo haya apuntado por menos: si a ella se le contestara otra cosa, daría una mesa que la página cuenta ocupada. La CLIENTA
 * no ve el salón: con ella cuenta además quien está sentado ahora y a quien el sistema le puso falta. Al `personal`, no.
 */
export async function leerSalon(
  client: Cliente,
  args: {
    venueId: string
    timezone: string
    fecha: Date | string
    /** La reserva que se está moviendo. */
    sinContar?: string
    enLinea?: { minutos: number | null | undefined; ahora?: Date; personal?: boolean }
  },
): Promise<Salon> {
  const { enLinea } = args
  const clienta = !!enLinea && !enLinea.personal
  const dia = typeof args.fecha === 'string' ? args.fecha : formatInTimeZone(args.fecha, args.timezone, 'yyyy-MM-dd')
  const medianoche = fromZonedTime(`${dia}T00:00:00`, args.timezone).getTime()
  const { mesas, ocupadas } = await leerMesas(client, args.venueId)
  const leidas = await client.reservation.findMany({
    where: {
      venueId: args.venueId,
      status: { in: clienta ? [...ACTIVAS, 'NO_SHOW'] : [...ACTIVAS] },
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
      status: true,
      statusLog: true,
    },
  })
  const reservas = leidas.filter(r => r.status !== 'NO_SHOW' || faltaDelSistema(r.statusLog))
  const deServicio = await porServicio(client, args.venueId, reservas.flatMap(productosDe))
  const ofrecidos = new Set(deServicio.filter(p => p.active).map(p => p.id))
  const hasta: Salon['hasta'] = r =>
    enLinea ? r.inicio + duraSuMesa((r.fin - r.inicio) / 60_000, enLinea.minutos, r.personas) * 60_000 : r.fin
  const activas = reservas.map(r => {
    // Una sesión de clase, o una cita, clase o evento que hoy se ofrece, sólo ocupa mesa si alguien se la puso; lo demás, siempre.
    const deMesa = !r.classSessionId && !productosDe(r).some(p => ofrecidos.has(p))
    const suRato = { inicio: r.startsAt.getTime(), fin: (r.blockedEndsAt ?? r.endsAt).getTime(), personas: r.partySize }
    return {
      ...suRato,
      id: r.id,
      fin: deMesa ? hasta(suRato) : suRato.fin,
      mesa: r.tableId,
      ocupaMesa: deMesa || r.tableId !== null,
      llego: r.status === 'CHECKED_IN',
    }
  })
  const conMesa = activas.filter(r => r.ocupaMesa)
  const ahora = (enLinea?.ahora ?? new Date()).getTime()
  const empezadas = conMesa.filter(r => (r.llego || r.inicio <= ahora) && r.fin > ahora)
  const { sentados, suyas } = sentadosAhora(clienta ? ocupadas : [], empezadas, hasta, ahora)
  const cuenta = cupoDeMesas(mesas, [...conMesa.filter(r => !suyas.has(r.id)), ...sentados])
  return { mesas, activas, hasta, seLePuedeDar: nueva => cuenta({ ...nueva, id: '' }) }
}

/** Sin mesas dadas de alta ni «Máximo por horario» no hay con qué topar. */
const hayTope = (salon: Salon, maximo: number | null | undefined): boolean => salon.mesas.length > 0 || maximo != null

/** ¿Queda lugar para una CLIENTA? La misma pregunta al ofrecer, al guardar y al cambiar de hora. El personal no se topa. */
export function quedaLugar(salon: Salon, maximo: number | null | undefined, pedida: Nueva): boolean {
  const nueva = { ...pedida, fin: salon.hasta(pedida) }
  if (maximo != null && salon.activas.filter(r => r.inicio < nueva.fin && nueva.inicio < r.fin).length >= maximo) return false
  if (salon.mesas.length === 0) return true
  // Un grupo más grande que toda mesa sólo lo acomoda RECEPCIÓN, juntando mesas.
  return salon.mesas.some(m => m.capacity >= nueva.personas) && salon.seLePuedeDar(nueva)
}

/**
 * ¿Está libre ESA mesa? Lo dice la cuenta. Una que la cuenta no conoce (no dice para cuántas personas es, o ya no está activa) está libre
 * mientras nadie la tenga puesta.
 */
export function mesaLibre(salon: Salon, mesa: string, pedida: Nueva): boolean {
  const nueva = { ...pedida, fin: salon.hasta(pedida) }
  if (salon.mesas.some(m => m.id === mesa)) return salon.seLePuedeDar({ ...nueva, mesa })
  return !salon.activas.some(r => r.mesa === mesa && r.inicio < nueva.fin && nueva.inicio < r.fin)
}

/**
 * «Cambiar horario» de una reserva de MESA, que sólo lo hace la CLIENTA: el salón sin contarla a ella misma. `null` si es una cita o el
 * negocio no tiene ningún tope: entonces manda la regla de las citas (en la `duda`, las dos). No pregunta si recibe reservas de mesa en
 * línea: la que ya existe se puede mover.
 */
export async function salonAlCambiar(
  client: Cliente,
  args: {
    reserva: { id: string; venueId: string; productId: string | null; productIds: string[] }
    venue: { type: VenueType; timezone: string }
    fecha: Date
    scheduling: { pacingMaxPerSlot: number | null; tableDurationMin?: number | null }
  },
): Promise<Salon | null> {
  const { reserva, venue, fecha, scheduling } = args
  if (!recibeMesas(venue.type) || (await comoSeReserva(client, reserva.venueId, productosDe(reserva))) === 'cita') return null
  const salon = await leerSalon(client, {
    venueId: reserva.venueId,
    timezone: venue.timezone,
    fecha,
    sinContar: reserva.id,
    enLinea: { minutos: scheduling.tableDurationMin },
  })
  return hayTope(salon, scheduling.pacingMaxPerSlot) ? salon : null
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
