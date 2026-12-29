import { Prisma, type VenueType } from '@prisma/client'
import { formatInTimeZone, fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { categoryOfVenueType } from '@/utils/venueTypeCategory'
import { cupoDeMesas, porHora, type MesaDelSalon, type ReservaDeMesa } from '@/services/reservation/cupoDeMesas'
import { ConflictError } from '@/errors/AppError'
import { isStaffAware, type StaffAwareReservationSettings } from '@/services/reservation/reservationStaffMode'
import { CUENTA_VIVA_SIN_PAGAR_SQL } from '@/services/shared/cuentaEnLaMesa'
import { utcTs } from '@/utils/sqlDates'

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

/** De qué cuenta salió `cuenta` (su alias): la que separó el MESERO, la de un puesto o la aparte de una ronda que llegó tarde. */
const deDondeSalio = (cuenta: Prisma.Sql) => Prisma.sql`
  SELECT antes.id
  FROM "Order" antes
  WHERE antes."venueId" = ${cuenta}."venueId" AND antes.id = COALESCE(
    (SELECT s."sourceOrderId" FROM "SeparacionDeCuenta" s WHERE s."newOrderId" = ${cuenta}.id),
    ${cuenta}."divididaDeId",
    -- Con reserva propia es otra comida: el vínculo de la ronda tardía le llegó al juntarle esa cuenta
    CASE WHEN ${cuenta}."reservationId" IS NULL THEN ${cuenta}."rondaTardiaDeId" END
  )`
const DE_DONDE_SALIO = deDondeSalio(Prisma.sql`o`)

/**
 * Las cuentas que hay ahora en cada mesa, ya cambiadas por la comida de la que son. Cuentan, igual que en el plano del POS, la que está viva sin
 * pagar aunque nadie haya marcado la mesa (la que abre «Llegó» sólo se liga a ella) y, si no queda ninguna, la apuntada en una mesa ocupada.
 *
 * UNA comida aunque la hayan partido en varias cuentas: cada cuenta se cambia por aquélla de la que salió, y de ésa salen desde cuándo están,
 * cuántos son y de qué reserva, aunque ya esté pagada o la hayan juntado con otra. Así da lo mismo en qué orden paguen.
 *
 * Juntar cuentas es de dinero, no de sillas: nunca baja cuántos son. La de una reserva que se juntó con otra de su misma mesa sigue contando mientras
 * ésa siga. Y si la que queda trae el número de la otra (se lo pone el servicio por grupo), los suyos son los que reservaron, o más si la otra no
 * tenía reserva: es del mismo grupo y no se cuenta aparte. El de una que salió de ella no vino de otra: es el suyo.
 */
async function leerCuentas(client: Cliente, venueId: string, conLugares: Awaited<ReturnType<typeof leerMesas>>['conLugares']) {
  if (conLugares.length === 0) return []
  const ids = Prisma.join(conLugares.map(m => m.id))
  return client.$queryRaw<
    Array<{
      mesa: string
      comida: string
      desde: Date
      personas: number | null
      reserva: string | null
      /** La mesa de la cuenta que le dio origen, y los que caben ahí. */
      suya?: string | null
      lugares?: number | null
    }>
  >`
    WITH RECURSIVE vivas AS (
      SELECT o."tableId" AS mesa, o.id
      FROM "Order" o
      WHERE o."venueId" = ${venueId} AND o."tableId" IN (${ids}) AND ${CUENTA_VIVA_SIN_PAGAR_SQL}
    ), en_la_mesa AS (
      SELECT mesa, id FROM vivas
      UNION
      SELECT t.id, t."currentOrderId"
      FROM "Table" t
      WHERE t."venueId" = ${venueId} AND t.id IN (${ids}) AND t.status = 'OCCUPIED' AND t."currentOrderId" IS NOT NULL
        -- Al cobrar, el plano puede seguir apuntando a la pagada: si ahí hay otra viva, la pagada ya no dice quién está
        AND t.id NOT IN (SELECT mesa FROM vivas)
    ), suyas AS (
      -- De cada una, la que le dio origen y las que se juntaron con ella, y de ésas lo mismo
      SELECT mesa, id, false AS unida FROM en_la_mesa
      UNION
      SELECT c.mesa, x.id, x.unida
      FROM suyas c
      JOIN "Order" o ON o.id = c.id AND o."venueId" = ${venueId}
      CROSS JOIN LATERAL (
        SELECT antes.id, c.unida FROM (${DE_DONDE_SALIO}) antes
        UNION ALL
        SELECT u.id, true FROM "Order" u WHERE u."mergedIntoOrderId" = o.id AND u."venueId" = o."venueId"
      ) x
    )
    SELECT DISTINCT
      c.mesa, o.id AS comida, COALESCE(o."clientCreatedAt", o."createdAt") AS desde,
      COALESCE(
        (SELECT CASE WHEN bool_or(u."reservationId" IS NOT NULL) THEN r."partySize" ELSE GREATEST(o.covers, r."partySize") END
          FROM "Order" u
          WHERE u."mergedIntoOrderId" = o.id AND u.covers = NULLIF(o.covers, 0) AND o.id NOT IN (${deDondeSalio(Prisma.sql`u`)})
          HAVING count(*) > 0),
        NULLIF(o.covers, 0),
        r."partySize"
      ) AS personas,
      o."reservationId" AS reserva, t.id AS suya, t.capacity AS lugares
    FROM suyas c
    JOIN "Order" o ON o.id = c.id AND o."venueId" = ${venueId}
    LEFT JOIN "Reservation" r ON r.id = o."reservationId"
    LEFT JOIN "Table" t ON t.id = o."tableId"
    WHERE (NOT c.unida OR (o."tableId" = c.mesa AND o."reservationId" IS NOT NULL)) AND NOT EXISTS (${DE_DONDE_SALIO})
    ORDER BY desde, comida DESC`
}

type Cuenta = Awaited<ReturnType<typeof leerCuentas>>[number]

interface Comida {
  id: string
  /** Desde que se abrió su cuenta en el aparato o, si sólo marcaron ocupada la mesa, desde entonces. */
  desde: number
  /** `null` si nadie lo dijo: ni la cuenta (0 es «Sin comensales») ni su reserva. */
  personas: number | null
  reserva: string | null
  /** Los de la mesa de su cuenta: son cuántos se supone que son si nadie lo dijo, y no cambia si pagan los de otra. */
  lugares?: number | null
  suya?: string | null
  /** `visita`: ahí sólo le pasaron parte de la cuenta. */
  mesas: Array<MesaDelSalon & { visita: boolean }>
}

/**
 * Quién está ahora en el salón y en qué mesas; una comida puede tener varias y una mesa a varios. Un grupo está de `visita` donde sólo le pasaron
 * parte de su cuenta, si la que le dio origen sigue en la suya: ahí cuenta mientras siga en su mesa. De los demás de una mesa está el último que
 * llegó, y los de una reserva que a esa hora todavía no acababa (`acaba`; 0 si no se sabe de cuál es): los otros quedaron debiendo.
 */
function quienesEstan(
  conLugares: Awaited<ReturnType<typeof leerMesas>>['conLugares'],
  cuentas: Cuenta[],
  acaba: (cuenta: Cuenta) => number,
): Comida[] {
  const conSuMesa = new Set(cuentas.filter(c => c.mesa === c.suya).map(c => c.comida))
  const salon = conLugares.map(m => {
    const aqui = cuentas.filter(c => c.mesa === m.id)
    const suyos = aqui.filter(c => c.mesa === c.suya || !conSuMesa.has(c.comida))
    const deAqui = suyos.length > 0 ? suyos : aqui
    const siguen = deAqui.filter((c, i) => i === deAqui.length - 1 || acaba(c) > deAqui.at(-1)!.desde.getTime())
    return { ...m, siguen, visitas: aqui.filter(c => !deAqui.includes(c)) }
  })
  const siguenEnLaSuya = new Set(salon.flatMap(m => m.siguen.filter(c => c.suya === m.id).map(c => c.comida)))
  const comidas = new Map<string, Comida>()
  for (const { id, capacity, status, updatedAt, siguen, visitas } of salon) {
    if (siguen.length === 0 && status === 'OCCUPIED') {
      const mesas = [{ id, capacity, visita: false }]
      comidas.set(id, { id, desde: updatedAt.getTime(), personas: null, reserva: null, mesas })
    }
    for (const c of [...siguen, ...visitas.filter(v => siguenEnLaSuya.has(v.comida))]) {
      const suya = comidas.get(c.comida) ?? { ...c, id: c.comida, desde: c.desde.getTime(), mesas: [] }
      suya.mesas.push({ id, capacity, visita: visitas.includes(c) })
      comidas.set(c.comida, suya)
    }
  }
  // Primero la suya; al final, donde sólo está de visita
  const orden = (m: Comida['mesas'][number], suya?: string | null) => (m.visita ? 2 : m.id === suya ? 0 : 1)
  return [...comidas.values()].map(c => ({ ...c, mesas: c.mesas.sort((a, b) => orden(a, c.suya) - orden(b, c.suya)) }))
}

/**
 * Los ratos que el DUEÑO bloqueó en su calendario, ya juntos los que se enciman: son pocos aunque tenga miles de eventos. Con `[]` uno sin
 * duración también cuenta, como en `checkExternalBusyBlock`.
 */
const leerBloqueos = (client: Cliente, venueId: string, desde: Date, hasta: Date) => client.$queryRaw<Array<{ inicio: Date; fin: Date }>>`
  SELECT lower(rato) AS inicio, upper(rato) AS fin
  FROM (
    SELECT unnest(range_agg(tsrange("startsAt", "endsAt", '[]'))) AS rato
    FROM "ExternalBusyBlock"
    WHERE "venueId" = ${venueId} AND "startsAt" <= "endsAt" AND "startsAt" < ${utcTs(hasta)} AND "endsAt" > ${utcTs(desde)}
  ) ratos`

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

/**
 * De quién es cada comida, cuántos son y a qué hora acaba: se decide una vez por comida y vale para todas sus mesas y para «Máximo por
 * horario». Ocupa su mesa lo que suele quedarse un grupo así y, si ya se pasó, media hora más. Si es el grupo de una reserva, cuenta donde está
 * sentado y no otra vez por ella, y sus mesas son suyas hasta que su reserva acaba.
 *
 * Cuál es la suya: la que le dio origen a la cuenta o, si la cuenta no lo dice, una que se le parece (se sentaron alrededor de su hora, o de la
 * hora en que tocaron «Llegó», y no son más de los que reservaron y uno más; menos sí: la tablet abre con 2 y no siempre lo corrigen), primero
 * la que tiene puesta esa mesa. No se le busca en otras a quien ya tuvo su cuenta en una, ni a quien ya llegó y la que le pusieron sigue libre.
 * A quien no han marcado se le esperan 15 minutos: en ese rato suele ser gente sin reserva y el grupo aún no llega. Entre varias, la del tamaño más parecido. Eligen primero los
 * grupos grandes, que tienen menos de dónde, y con el mismo número las mesas chicas. Se busca entre todas, también las que ya acabaron: si no,
 * la misma comida cambiaría de dueño con sólo pasar los minutos. Las reservas que sobran siguen apartando mesa: quizá todavía no les abren la
 * suya.
 */
function sentadosAhora(
  comidas: Comida[],
  reservas: Array<ReservaDeMesa & { llego: number | null; seSento: string | null; finSiSon: (personas: number) => number }>,
  hasta: Salon['hasta'],
  ahora: number,
  suMesaEstaLibre: (r: ReservaDeMesa) => boolean,
) {
  type Reserva = (typeof reservas)[number]
  const porSentarse = new Set(reservas)
  const suya = new Map<Comida, Reserva>()
  const lugares = (c: Comida) => c.lugares || c.mesas[0].capacity
  const enSuMesa = (r: Reserva, c: Comida) => c.mesas.some(m => m.id === r.mesa && !m.visita)
  const seParece = (r: Reserva, c: Comida) =>
    c.reserva === null &&
    r.seSento === null &&
    [r.inicio, r.llego ?? r.inicio].some(hora => c.desde > hora - MEDIA_HORA && c.desde < hora + 1.5 * MEDIA_HORA) &&
    (c.personas ?? 0) <= r.personas + 1
  const pistas: Array<(r: Reserva, c: Comida) => boolean> = [
    (r, c) => r.id === c.reserva,
    (r, c) => enSuMesa(r, c) && seParece(r, c),
    (r, c) => (r.llego === null ? ahora >= r.inicio + MEDIA_HORA / 2 : !suMesaEstaLibre(r)) && seParece(r, c),
  ]
  const grandesPrimero = [...comidas].sort(
    (a, b) =>
      (b.personas ?? 0) - (a.personas ?? 0) || lugares(a) - lugares(b) || a.desde - b.desde || (a.mesas[0].id < b.mesas[0].id ? -1 : 1),
  )
  for (const pista of pistas)
    for (const c of grandesPrimero.filter(x => !suya.has(x))) {
      const lejos = (r: Reserva) => Math.abs(r.personas - (c.personas ?? lugares(c)))
      const [r] = [...porSentarse].filter(x => pista(x, c)).sort((a, b) => lejos(a) - lejos(b) || porHora(a, b))
      if (r && porSentarse.delete(r)) suya.set(c, r)
    }
  return comidas.map(c => {
    const reserva = suya.get(c)
    // Si la cuenta dice de qué reserva es, ya dijo cuántos son: los que reservaron o los que corrigió el MESERO.
    const personas = c.personas !== null && c.reserva ? c.personas : Math.max(c.personas ?? lugares(c), reserva?.personas ?? 0)
    const suele = hasta({ inicio: c.desde, fin: reserva?.finSiSon(personas) ?? 0, personas })
    return { comida: c, reserva, seguras: c.personas ?? reserva?.personas ?? 0, fin: Math.max(suele, ahora + MEDIA_HORA) }
  })
}

/**
 * Las mesas de los que ya están. Cada una es suya hasta que se va el último que tiene ahí una cuenta. Los que comparten mesa se cuentan juntos: si
 * en las suyas no caben (con una silla de más), ocupan otra mientras no quepan. A quien sólo le pasaron parte de su cuenta a la mesa de otro
 * grupo se le cuenta en la suya.
 */
function lugaresDe(sentados: ReturnType<typeof sentadosAhora>, ahora: number): ReservaDeMesa[] {
  const hastaCuando = new Map<string, number>()
  for (const { comida, fin } of sentados) for (const { id } of comida.mesas) hastaCuando.set(id, Math.max(hastaCuando.get(id) ?? 0, fin))
  const ocupadas = [...hastaCuando].map(([mesa, fin]) => ({ id: `en ${mesa}`, mesa, inicio: ahora, fin, personas: 1 }))

  let juntos: Array<Array<(typeof sentados)[number] & { mesas: MesaDelSalon[] }>> = []
  for (const s of sentados) {
    const mesas = s.comida.mesas.filter(m => !m.visita)
    const con = juntos.filter(j => j.some(o => o.mesas.some(m => mesas.some(x => x.id === m.id))))
    juntos = [...juntos.filter(j => !con.includes(j)), [...con.flat(), { ...s, mesas }]]
  }
  const deMas = juntos.flatMap(j => {
    const suyas: string[] = []
    let sinSilla = 0
    // Empezando por quien se queda más: los que no caben son los que se van primero, y su otra mesa se desocupa con ellos
    return j
      .sort((a, b) => b.fin - a.fin)
      .flatMap(({ comida, mesas, seguras, fin }, i, todos) => {
        for (const m of mesas.filter(x => !suyas.includes(x.id))) {
          suyas.push(m.id)
          sinSilla -= m.capacity
        }
        sinSilla += seguras // si nadie dijo cuántos son, no se les busca otra mesa por un número supuesto
        if (sinSilla <= 1 || todos[i + 1]?.fin === fin) return [] // los que se van a la vez se cuentan de una
        const r = { id: `de más ${comida.id}`, inicio: ahora, fin, personas: sinSilla, ademasDe: [...suyas] }
        sinSilla = 0
        return [r]
      })
  })
  return [...ocupadas, ...deMas]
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
  const cuentas = await leerCuentas(client, args.venueId, enLinea ? conLugares : [])
  const bloqueos = enLinea ? await leerBloqueos(client, args.venueId, enEsosDias.endsAt.gt, enEsosDias.startsAt.lt) : []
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
      // Su cuenta, también si ya la juntaron con otra: una sola por reserva (`Order_reservationId_alive_or_merged_key`)
      orders: {
        where: { OR: [{ status: { notIn: ['CANCELLED', 'DELETED'] } }, { mergedIntoOrderId: { not: null } }] },
        select: { covers: true, tableId: true },
        take: 1,
      },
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
    const hastaSuFin = (cambia: Partial<Nueva>) => (deMesa ? hasta({ ...suRato, ...cambia }) : suRato.fin)
    const llego = r.status === 'CHECKED_IN' ? (r.checkedInAt ?? r.startsAt).getTime() : null
    return {
      ...suRato,
      id: r.id,
      // Si llegaron tarde, su rato cuenta desde que llegaron
      fin: hastaSuFin({ inicio: Math.max(suRato.inicio, llego ?? 0) }),
      finSiSon: (cuantos: number) => hastaSuFin({ personas: cuantos }),
      finApuntado: suRato.fin,
      mesa: r.tableId,
      ocupaMesa: deMesa || r.tableId !== null,
      llego,
      /** La mesa de su cuenta, aunque ya la hayan pagado. */
      seSento: r.orders[0]?.tableId ?? null,
    }
  })
  const conMesa = activas.filter(r => r.ocupaMesa)
  const ahora = (enLinea?.ahora ?? new Date()).getTime()
  const acaba = ({ desde, personas, reserva }: Cuenta) => {
    const fin = conMesa.find(r => r.id === reserva)?.finSiSon(personas ?? 0)
    return fin ? hasta({ inicio: desde.getTime(), fin, personas: personas ?? 0 }) : 0
  }
  const comidas = enLinea ? quienesEstan(conLugares, cuentas, acaba) : []
  // La mesa con gente es de esa gente: a quien se la habían puesto y no ha llegado, a su hora se le busca otra
  const conGente = new Set(comidas.flatMap(c => c.mesas.map(m => m.id)))
  const deQuien = sentadosAhora(comidas, conMesa, hasta, ahora, r => mesas.some(m => m.id === r.mesa) && !conGente.has(r.mesa!))
  // Ya sentados, acaban a la misma hora para su mesa que para «Máximo por horario»
  for (const { reserva, fin } of deQuien) if (reserva) reserva.fin = fin
  const yaSentados = new Set(deQuien.map(c => c.reserva?.id))
  // … y si donde se sentaron, o en la que les pusieron desde que llegaron, ya hay otra gente, es que se fueron: no se les busca otra
  const yaSeFue = (r: (typeof conMesa)[number]) =>
    comidas.some(c => c.mesas.some(m => !m.visita && (m.id === r.seSento || (m.id === r.mesa && r.llego !== null && c.desde >= r.llego))))
  const porLlegar = conMesa
    .filter(r => !yaSentados.has(r.id) && !yaSeFue(r))
    .map(r => (r.inicio <= ahora && conGente.has(r.mesa ?? '') ? { ...r, mesa: null } : r))
  // La que se mueve se quita hasta aquí: si su grupo ya está sentado, tampoco cuenta su mesa
  const quedan = <T extends { id: string }>(lista: T[]) => lista.filter(r => r.id !== sinContar)
  const sentados = lugaresDe(
    deQuien.filter(c => !sinContar || c.reserva?.id !== sinContar),
    ahora,
  )
  const cuenta = cupoDeMesas(mesas, [...quedan(porLlegar), ...sentados])
  const bloqueado: Salon['bloqueado'] = r => bloqueos.some(b => b.inicio.getTime() < hasta(r) && r.inicio < b.fin.getTime())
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
