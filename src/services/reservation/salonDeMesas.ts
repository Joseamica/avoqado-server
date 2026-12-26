import { Prisma, type VenueType } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { categoryOfVenueType } from '@/utils/venueTypeCategory'
import { cupoDeMesas, porHora, type MesaDelSalon, type ReservaDeMesa } from '@/services/reservation/cupoDeMesas'
import { ConflictError } from '@/errors/AppError'
import { isStaffAware, type StaffAwareReservationSettings } from '@/services/reservation/reservationStaffMode'
import { CUENTA_VIVA_SIN_PAGAR_SQL } from '@/services/shared/cuentaEnLaMesa'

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
 * ¿Una reserva con estos productos es de MESA, o es una cita? Quien llama ya sabe que el giro recibe mesas. Ofrecer, apartar y guardar una
 * hora preguntan aquí, para que las tres sigan la misma regla.
 * - Si el negocio no ofrece citas, clases ni eventos, de mesa. No basta con «sin productos»: el POS obliga a RECEPCIÓN a elegir un servicio,
 *   y ahí sólo puede ser uno de los de antes (`SERVICE`) o una cita que el DUEÑO apagó para ofrecer mesas.
 * - Si ofrece alguno (un hotel con restaurante), las de esos tipos son citas, también la del que está en pausa. Ésa además ocupa una mesa en
 *   `leerSalon`: pudo ser la «Reservación» con que se apuntaban mesas.
 */
export async function esDeMesa(client: Cliente, venueId: string, productos: string[]): Promise<boolean> {
  const suyos = await porServicio(client, venueId, productos)
  return suyos.length === 0 || !(await ofreceServicios(client, venueId))
}

/** Las que se reservan: activas y sin las fichas de barra (cuentas con nombre). Una con 0 personas no dice a quién se le puede dar. */
async function leerMesas(client: Cliente, venueId: string) {
  const todas = await client.table.findMany({
    where: { venueId, active: true, isTabSlot: false },
    select: { id: true, capacity: true, status: true, updatedAt: true },
    orderBy: { id: 'asc' },
  })
  const conLugares = todas.filter(m => m.capacity > 0)
  return {
    mesas: conLugares.map(({ id, capacity }): MesaDelSalon => ({ id, capacity })),
    conLugares,
    sinPersonas: todas.length - conLugares.length,
  }
}

/**
 * Las mesas con gente, con el mismo criterio que el plano del POS: la marcada ocupada y la que tiene una cuenta viva sin pagar aunque nadie la
 * haya marcado (la que abre «Llegó» sólo se liga a la mesa).
 *
 * UNA comida por mesa, aunque la hayan partido en varias cuentas: cada cuenta se cambia por aquélla de la que salió (la que separó el MESERO, la
 * aparte de una ronda que llegó tarde), y de ésa salen desde cuándo están, cuántos son y de qué reserva, aunque ya esté pagada. Así da lo mismo
 * en qué orden paguen. De varias comidas manda la última que llegó, entre la que el plano tiene apuntada, las que dicen de qué reserva son y las
 * que se abrieron sin internet (ésas pueden ser una visita nueva junto a otra que quedó debiendo). Las demás salieron de «Dividir por puesto»,
 * que no guarda de cuál: cada una dice «1» y, si se abrió sin internet, hereda la hora de la original; el empate es de la que se creó primero.
 */
async function leerOcupadas(client: Cliente, venueId: string, conLugares: Awaited<ReturnType<typeof leerMesas>>['conLugares']) {
  if (conLugares.length === 0) return []
  const ids = Prisma.join(conLugares.map(m => m.id))
  const comidas = await client.$queryRaw<
    Array<{ mesa: string; comida: string; desde: Date; personas: number | null; reserva: string | null }>
  >`
    WITH RECURSIVE en_la_mesa AS (
      SELECT o."tableId" AS mesa, o.id, FALSE AS apuntada
      FROM "Order" o
      WHERE o."venueId" = ${venueId} AND o."tableId" IN (${ids}) AND ${CUENTA_VIVA_SIN_PAGAR_SQL}
      UNION ALL
      SELECT t.id, t."currentOrderId", TRUE
      FROM "Table" t
      WHERE t."venueId" = ${venueId} AND t.id IN (${ids}) AND t.status = 'OCCUPIED' AND t."currentOrderId" IS NOT NULL
    ), de_donde AS (
      SELECT mesa, apuntada, id AS cuenta, id AS origen, 0 AS salto FROM en_la_mesa
      UNION ALL
      SELECT d.mesa, d.apuntada, d.cuenta, antes.id, d.salto + 1
      FROM de_donde d
      JOIN "Order" o ON o.id = d.origen
      LEFT JOIN "SeparacionDeCuenta" s ON s."newOrderId" = o.id
      -- Con reserva propia es otra comida: el vínculo de la ronda tardía le llegó al juntarle esa cuenta
      JOIN "Order" antes ON antes."venueId" = ${venueId}
        AND antes.id = COALESCE(s."sourceOrderId", CASE WHEN o."reservationId" IS NULL THEN o."rondaTardiaDeId" END)
      WHERE d.salto < 20
    ), origenes AS (
      SELECT DISTINCT ON (mesa, apuntada, cuenta) mesa, apuntada, origen FROM de_donde ORDER BY mesa, apuntada, cuenta, salto DESC
    )
    SELECT DISTINCT ON (c.mesa)
      c.mesa, o.id AS comida, COALESCE(o."clientCreatedAt", o."createdAt") AS desde,
      COALESCE(NULLIF(o.covers, 0), r."partySize") AS personas, o."reservationId" AS reserva
    FROM origenes c
    JOIN "Order" o ON o.id = c.origen
    LEFT JOIN "Reservation" r ON r.id = o."reservationId"
    ORDER BY c.mesa, (c.apuntada OR o."reservationId" IS NOT NULL OR o."clientCreatedAt" IS NOT NULL) DESC,
      COALESCE(o."clientCreatedAt", o."createdAt") DESC, o."createdAt", o.id`
  const suya = new Map(comidas.map(c => [c.mesa, c]))
  return conLugares.flatMap(({ id, capacity, status, updatedAt }) => {
    const comida = suya.get(id)
    if (status !== 'OCCUPIED' && !comida) return []
    return {
      mesa: id,
      capacity,
      /** La misma en dos mesas si a una le pasaron parte de la cuenta. */
      comida: comida?.comida ?? id,
      /** Desde que se abrió su cuenta en el aparato o, si sólo la marcaron ocupada, desde entonces. */
      desde: (comida?.desde ?? updatedAt).getTime(),
      /** `null` si nadie lo dijo: ni la cuenta (0 es «Sin comensales») ni su reserva. */
      personas: comida?.personas ?? null,
      reserva: comida?.reserva ?? null,
    }
  })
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
  activas: Array<Pick<ReservaDeMesa, 'inicio' | 'fin' | 'mesa'> & { finApuntado: number }>
  /** Hasta cuándo ocupa su mesa. */
  hasta: (r: Nueva) => number
  /** ¿Se cruza con un rato que el DUEÑO bloqueó en su calendario conectado, contando lo que dura su mesa? */
  bloqueado: (r: Nueva) => boolean
  /** ¿Se le puede dar mesa (o ESA mesa) sin quitársela a nadie? */
  seLePuedeDar: (nueva: Nueva) => boolean
}
/** Lo que se pregunta. Sin `id`: la cuenta desempata por él, y la página y el guardado tienen que preguntar lo mismo. */
type Nueva = Omit<ReservaDeMesa, 'id'>

type Ocupada = Awaited<ReturnType<typeof leerOcupadas>>[number]

/**
 * Quien tiene una mesa ahora la ocupa lo que suele quedarse un grupo así y, si ya se pasó, media hora más. Si es el grupo de una reserva, lleva
 * su `id`, cuenta donde está sentado y no otra vez por su reserva, y esa mesa es suya hasta que su reserva acaba.
 *
 * Cuál es la suya: la que le dio origen a la cuenta (si ésa ya acabó, no se les busca otra) o, si la cuenta no lo dice, una que se le parece
 * (se sentaron alrededor de su hora, o de la hora en que tocaron «Llegó», y no son más de los que reservaron y uno más; menos sí: la tablet
 * abre con 2 y no siempre lo corrigen), primero la que tiene puesta esa mesa. Sin mesa puesta se esperan 15 minutos: en ese rato suele ser
 * gente sin reserva y el grupo aún no llega. Entre varias, la del tamaño más parecido. Eligen primero los grupos grandes, que tienen menos de
 * dónde, y con el mismo número las mesas chicas. Las reservas que sobran siguen apartando mesa: quizá todavía no les abren la suya.
 */
function sentadosAhora(
  ocupadas: Ocupada[],
  reservas: Array<ReservaDeMesa & { llego: number | null; finReservado: number }>,
  hasta: Salon['hasta'],
  ahora: number,
) {
  type Reserva = (typeof reservas)[number]
  const porSentarse = new Set(reservas)
  const suya = new Map<Ocupada, Reserva>()
  const seParece = (r: Reserva, o: Ocupada) =>
    o.reserva === null &&
    [r.inicio, r.llego ?? r.inicio].some(hora => o.desde > hora - MEDIA_HORA && o.desde < hora + 1.5 * MEDIA_HORA) &&
    (o.personas ?? 0) <= r.personas + 1
  const pistas: Array<(r: Reserva, o: Ocupada) => boolean> = [
    (r, o) => r.id === o.reserva,
    (r, o) => r.mesa === o.mesa && seParece(r, o),
    (r, o) => (r.llego !== null || ahora >= r.inicio + MEDIA_HORA / 2) && seParece(r, o),
  ]
  const grandesPrimero = [...ocupadas].sort(
    (a, b) => (b.personas ?? 0) - (a.personas ?? 0) || a.capacity - b.capacity || a.desde - b.desde || (a.mesa < b.mesa ? -1 : 1),
  )
  for (const pista of pistas)
    for (const o of grandesPrimero.filter(x => !suya.has(x))) {
      const lejos = (r: Reserva) => Math.abs(r.personas - (o.personas ?? o.capacity))
      const [r] = [...porSentarse].filter(x => pista(x, o)).sort((a, b) => lejos(a) - lejos(b) || porHora(a, b))
      if (r && porSentarse.delete(r)) suya.set(o, r)
    }
  const faltan = new Map<string, number>()
  return ocupadas.map((o, i): ReservaDeMesa => {
    const r = suya.get(o)
    // Si la cuenta dice de qué reserva es, ya dijo cuántos son: los que reservaron o los que corrigió el MESERO.
    const personas = o.personas !== null && o.reserva ? o.personas : Math.max(o.personas ?? o.capacity, r?.personas ?? 0)
    const fin = Math.max(hasta({ inicio: o.desde, fin: r?.finReservado ?? 0, personas }), ahora + MEDIA_HORA)
    // Si están en dos mesas se cuentan una vez: en cada una los que caben y en la última los que falten
    const porContar = faltan.get(o.comida) ?? personas
    const aqui = ocupadas.some((x, j) => j > i && x.comida === o.comida) ? Math.min(o.capacity, porContar) : porContar
    faltan.set(o.comida, porContar - aqui)
    return { id: r?.id ?? `sentados ${o.mesa}`, inicio: ahora, fin, personas: Math.max(1, aqui), mesa: o.mesa }
  })
}

/**
 * La única lectura del salón, para ofrecer, guardar y cambiar de hora: si cada quien leyera su propio rango, la página ofrecería una hora
 * que el guardado rechaza. Es el día LOCAL de `fecha` con un día de margen a cada lado.
 *
 * `enLinea`: el negocio recibe reservas de mesa en línea. Cuenta quien está sentado ahora, y nadie suelta su mesa antes de lo que suele
 * quedarse (`minutos`, los de Ajustes) aunque RECEPCIÓN lo haya apuntado por menos. Al `personal` se le contesta igual: si no, daría una mesa
 * que la página cuenta ocupada, o al revés. Lo único que no cuenta para él es a quien el sistema le puso falta: él sí ve si esa mesa está vacía.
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
  const { enLinea, sinContar } = args
  const clienta = !!enLinea && !enLinea.personal
  const dia = typeof args.fecha === 'string' ? args.fecha : formatInTimeZone(args.fecha, args.timezone, 'yyyy-MM-dd')
  const medianoche = fromZonedTime(`${dia}T00:00:00`, args.timezone).getTime()
  const enEsosDias = { startsAt: { lt: new Date(medianoche + 2 * UN_DIA) }, endsAt: { gt: new Date(medianoche - UN_DIA) } }
  const { mesas, conLugares } = await leerMesas(client, args.venueId)
  const ocupadas = enLinea ? await leerOcupadas(client, args.venueId, conLugares) : []
  const bloqueos = enLinea
    ? await client.externalBusyBlock.findMany({
        where: { venueId: args.venueId, ...enEsosDias },
        select: { startsAt: true, endsAt: true },
        orderBy: { startsAt: 'asc' },
        take: 5_000, // uno cada 52 segundos en los tres días: no se alcanza
      })
    : []
  const leidas = await client.reservation.findMany({
    where: {
      venueId: args.venueId,
      status: { in: clienta ? [...ACTIVAS, 'NO_SHOW'] : [...ACTIVAS] },
      startsAt: enEsosDias.startsAt,
      blockedEndsAt: enEsosDias.endsAt,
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
      checkedInAt: true,
      orders: { where: { status: { notIn: ['CANCELLED', 'DELETED'] } }, select: { covers: true }, take: 1 },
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
    // Los que dijo el MESERO en su cuenta, como si hubieran reservado ese número: de ahí sale cuánto se quedan
    const personas = r.orders[0]?.covers || r.partySize
    const suRato = { inicio: r.startsAt.getTime(), fin: (r.blockedEndsAt ?? r.endsAt).getTime(), personas }
    const llego = r.status === 'CHECKED_IN' ? (r.checkedInAt ?? r.startsAt).getTime() : null
    return {
      ...suRato,
      id: r.id,
      // Si llegaron tarde, su rato cuenta desde que llegaron
      fin: deMesa ? hasta({ ...suRato, inicio: Math.max(suRato.inicio, llego ?? 0) }) : suRato.fin,
      finReservado: deMesa ? hasta(suRato) : suRato.fin,
      finApuntado: suRato.fin,
      mesa: r.tableId,
      ocupaMesa: deMesa || r.tableId !== null,
      llego,
    }
  })
  const conMesa = activas.filter(r => r.ocupaMesa)
  const ahora = (enLinea?.ahora ?? new Date()).getTime()
  const sinAcabar = conMesa.filter(r => r.fin > ahora)
  const sentados = sentadosAhora(ocupadas, sinAcabar, hasta, ahora)
  const yaSentados = new Set(sentados.map(r => r.id))
  // La mesa con gente es de esa gente: a quien se la habían puesto y no ha llegado, a su hora se le busca otra
  const conGente = new Set(sentados.map(r => r.mesa))
  const porLlegar = conMesa
    .filter(r => !yaSentados.has(r.id))
    .map(r => (r.inicio <= ahora && conGente.has(r.mesa) ? { ...r, mesa: null } : r))
  // La que se mueve se quita hasta aquí: si su grupo ya está sentado, tampoco cuenta su mesa
  const quedan = <T extends { id: string }>(lista: T[]) => lista.filter(r => r.id !== sinContar)
  const cuenta = cupoDeMesas(mesas, quedan([...porLlegar, ...sentados]))
  const bloqueado: Salon['bloqueado'] = r => bloqueos.some(b => b.startsAt.getTime() < hasta(r) && r.inicio < b.endsAt.getTime())
  return { mesas, activas: quedan(activas), hasta, bloqueado, seLePuedeDar: nueva => cuenta({ ...nueva, id: '' }) }
}

/** Sin mesas dadas de alta ni «Máximo por horario» no hay con qué topar. */
const hayTope = (salon: Salon, maximo: number | null | undefined): boolean => salon.mesas.length > 0 || maximo != null

/** ¿Ya llegó a su «Máximo por horario»? Cuenta con lo que dura cada mesa: si el panel usara lo apuntado, ofrecería horas que la página niega. */
export const alMaximo = (salon: Salon, maximo: number | null | undefined, pedida: Nueva): boolean =>
  maximo != null && salon.activas.filter(r => r.inicio < salon.hasta(pedida) && pedida.inicio < r.fin).length >= maximo

/** ¿Queda lugar para una CLIENTA? La misma pregunta al ofrecer, al guardar y al cambiar de hora. El personal no se topa. */
export function quedaLugar(salon: Salon, maximo: number | null | undefined, pedida: Nueva): boolean {
  if (alMaximo(salon, maximo, pedida) || salon.bloqueado(pedida)) return false
  if (salon.mesas.length === 0) return true
  // Un grupo más grande que toda mesa sólo lo acomoda RECEPCIÓN, juntando mesas.
  return salon.mesas.some(m => m.capacity >= pedida.personas) && salon.seLePuedeDar({ ...pedida, fin: salon.hasta(pedida) })
}

/**
 * ¿Está libre ESA mesa? Lo dice la cuenta, y que no haya otra apuntada en ella a esas horas: guardarla ahí daría «ya está reservado para esta
 * mesa». Una que la cuenta no conoce (no dice para cuántas personas es, o ya no está activa) está libre mientras nadie la tenga puesta.
 */
export function mesaLibre(salon: Salon, mesa: string, pedida: Nueva): boolean {
  if (salon.bloqueado(pedida)) return false
  const nueva = { ...pedida, fin: salon.hasta(pedida) }
  const suyas = salon.activas.filter(r => r.mesa === mesa)
  if (!salon.mesas.some(m => m.id === mesa)) return !suyas.some(r => r.inicio < nueva.fin && nueva.inicio < r.fin)
  return !suyas.some(r => r.inicio < pedida.fin && pedida.inicio < r.finApuntado) && salon.seLePuedeDar({ ...nueva, mesa })
}

/**
 * «Cambiar horario» de una reserva de MESA, que sólo lo hace la CLIENTA: el salón sin contarla a ella misma. `null` si es una cita o el
 * negocio no tiene ningún tope: entonces manda la regla de las citas. No pregunta si recibe reservas de mesa en línea: la que ya existe se
 * puede mover.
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
  if (!recibeMesas(venue.type) || !(await esDeMesa(client, reserva.venueId, productosDe(reserva)))) return null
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
