/** La lista de encargos de una sucursal: vistas, etapa, búsqueda y páginas, todo en la base. */
import { Prisma, type WorkOrderStatus } from '@prisma/client'
import {
  escaparLike,
  interpretarBusquedaDeClientes,
  plegarTexto,
  sqlDeContactoCompleto,
  TABLA_DE_PLEGADO_SQL,
} from '@/services/shared/customerSearch'
import prisma from '@/utils/prismaClient'
import { addCivilDays } from '@/utils/venueDateKeys'
import { saldosDe } from './cuenta'
import { diaDe, diaDeLaFecha, folioDeEncargo } from './reglas'
import type { CuandoDeEntrega, ListaVista, VistaDeLista } from './tipos'

const TOPE = 100

/**
 * El encargo (`w`), su borrador (`b`) y la versión que se enseña (`v`): la aprobada; antes de aprobar, la mandada, y si nunca se mandó, el
 * borrador. Lista y tablero toman de aquí el título, el total y la entrega.
 */
export const ENCARGOS = Prisma.sql`"WorkOrder" w
  LEFT JOIN "WorkOrderQuote" b ON b."workOrderId" = w.id AND b."sentAt" IS NULL
  JOIN "WorkOrderQuote" v ON v.id = COALESCE(w."acceptedQuoteId", w."currentQuoteId", b.id)`

/** La entrega de un aprobado es la del encargo, que se puede mover sin hacer otra versión. */
export const ENTREGA = Prisma.sql`
  CASE WHEN w."acceptedQuoteId" IS NULL THEN v."promisedOn" ELSE w."promisedOn" END AS "promisedOn",
  CASE WHEN w."acceptedQuoteId" IS NULL THEN v."promisedTime" ELSE w."promisedTime" END AS "promisedTime"`

/** La misma regla que `hayCambioPendiente`. */
export const CAMBIO_PENDIENTE = Prisma.sql`
  w."acceptedQuoteId" IS NOT NULL AND (b.id IS NOT NULL OR w."currentQuoteId" <> w."acceptedQuoteId") AS "changePending"`

/** Una pieza (`i`) de lo acordado que no se ha retirado. */
export const VIVA = Prisma.sql`i."addedAt" IS NOT NULL AND i."removedAt" IS NULL`

const SE_ENTREGA_HOY = (hoy: string) => Prisma.sql`w.status = 'ACCEPTED' AND w."promisedOn" = ${hoy}::date`
const VA_TARDE = (hoy: string, falta: Prisma.Sql) => Prisma.sql`w.status = 'ACCEPTED' AND w."promisedOn" < ${hoy}::date AND ${falta}`

/** «Hoy» y «Atrasado», para las vistas, sus números, cada renglón y cada tarjeta. `falta`: qué está sin terminar. */
export const CUANDO = (hoy: string, falta: Prisma.Sql) =>
  Prisma.sql`CASE WHEN ${SE_ENTREGA_HOY(hoy)} THEN 'today' WHEN ${VA_TARDE(hoy, falta)} THEN 'late' END AS "when"`

/** Al encargo entero le falta algo si le queda una pieza viva sin terminar. */
const FALTA_ALGO = Prisma.sql`EXISTS (SELECT 1 FROM "WorkOrderItem" i WHERE i."workOrderId" = w.id AND i."readyAt" IS NULL AND ${VIVA})`

/**
 * Su cuenta (`o`) sin cerrar, si todavía debe: la misma condición que `SIN_CERRAR`. El saldo guardado es el de `computeOrderBalance`, que lo
 * escribe en cada movimiento; por eso sumarlo aquí da lo mismo que sumar los renglones.
 */
const POR_COBRAR = Prisma.sql`FROM "Order" o WHERE o."workOrderId" = w.id AND o."paymentStatus" NOT IN ('PAID', 'REFUNDED')
  AND o.status <> 'CANCELLED' AND o."remainingBalance" > 0`

/** La tabla cuesta mucho más que `lower`: sólo pasa por ella lo que trae algo fuera de ASCII. */
const plegada = (columna: Prisma.Sql) => Prisma.sql`
  CASE WHEN octet_length(${columna}) = length(${columna}) THEN lower(${columna})
       ELSE translate(lower(${columna}), ${TABLA_DE_PLEGADO_SQL.de}, ${TABLA_DE_PLEGADO_SQL.a}) END`

/**
 * Cada palabra debe salir en el nombre del cliente o en alguna de sus piezas, en el orden que sea; o el texto completo es su folio («142»,
 * «E-0142») o los últimos dígitos del teléfono: el de hoy del cliente o el que tenía al crear el encargo. Con `sinContacto`, el teléfono
 * sólo completo o sus últimos 4, la regla de todas las pantallas (hz:e255fb63:D1): de 5 a 9 dígitos se adivinaría de uno en uno.
 */
function busqueda(q: string, sinContacto: boolean): Prisma.Sql {
  const texto = plegarTexto(q).replace(/\s+/g, ' ').trim()
  if (!texto) return Prisma.sql`true`
  const palabras = [...new Set(texto.split(' '))]
  const folio = /^e?[ -]?0*(\d{1,9})$/.exec(texto)
  // Con lada o sin ella: cuentan los 10 del número.
  const digitos = /^[\d +()-]+$/.test(texto) ? texto.replace(/\D/g, '').slice(-10) : ''
  const exacta = sinContacto ? interpretarBusquedaDeClientes(q, { sinContacto }) : null
  const porTelefono = (telefono: Prisma.Sql) => {
    if (sinContacto) return exacta && sqlDeContactoCompleto(exacta, { telefono })
    return digitos.length >= 4 ? Prisma.sql`regexp_replace(${telefono}, '[^0-9]', '', 'g') LIKE ${`%${digitos}`}` : null
  }
  const [elDeAntes, elDeHoy] = [porTelefono(Prisma.sql`w."customerPhone"`), porTelefono(Prisma.sql`c.phone`)]
  return Prisma.sql`(${Prisma.join(
    [
      ...(folio ? [Prisma.sql`w.number = ${Number(folio[1])}`] : []),
      ...(elDeAntes ? [elDeAntes] : []),
      ...(elDeHoy ? [Prisma.sql`EXISTS (SELECT 1 FROM "Customer" c WHERE c.id = w."customerId" AND ${elDeHoy})`] : []),
      // Nombre y piezas se juntan ya plegados, una vez por encargo: así cuesta casi lo mismo con una palabra que con las 50 que caben.
      Prisma.sql`EXISTS (
        SELECT 1 FROM (
          SELECT string_agg(${plegada(Prisma.sql`x.texto`)}, ' ') AS todo
          FROM (SELECT w."customerName" AS texto UNION ALL SELECT p.title FROM "WorkOrderQuoteItem" p WHERE p."quoteId" = v.id) x
        ) t WHERE ${Prisma.join(
          palabras.map(palabra => Prisma.sql`t.todo LIKE ${`%${escaparLike(palabra)}%`} ESCAPE '!'`),
          ' AND ',
        )})`,
    ],
    ' OR ',
  )})`
}

export async function listarEncargos(
  venueId: string,
  {
    view,
    stageId,
    q = '',
    page,
    pageSize,
    sinContacto,
  }: {
    view: VistaDeLista
    stageId?: string
    q?: string
    page: number
    pageSize: number
    /** Quien busca no ve el teléfono de los clientes (`veElContacto`). */
    sinContacto: boolean
  },
): Promise<ListaVista> {
  const { timezone } = await prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
  const hoy = diaDe(new Date(), timezone)
  const manana = addCivilDays(hoy, 1)
  const porPagina = Math.min(pageSize, TOPE)

  const vista: Record<VistaDeLista, Prisma.Sql> = {
    active: Prisma.sql`w.status IN ('QUOTED', 'ACCEPTED')`,
    today: SE_ENTREGA_HOY(hoy),
    tomorrow: Prisma.sql`w.status = 'ACCEPTED' AND w."promisedOn" = ${manana}::date`,
    overdue: VA_TARDE(hoy, FALTA_ALGO),
    owed: Prisma.sql`w.status = 'DELIVERED' AND EXISTS (SELECT 1 ${POR_COBRAR})`,
    quoted: Prisma.sql`w.status = 'QUOTED'`,
    cancelled: Prisma.sql`w.status = 'CANCELLED'`,
    all: Prisma.sql`true`,
  }
  // «En esa etapa» es lo mismo que en el tablero: una pieza viva que todavía no está lista.
  const etapa = stageId
    ? Prisma.sql`EXISTS (SELECT 1 FROM "WorkOrderItem" i WHERE i."workOrderId" = w.id AND i."stageId" = ${stageId} AND i."readyAt" IS NULL AND ${VIVA})`
    : Prisma.sql`true`
  const filtro = Prisma.sql`w."venueId" = ${venueId} AND ${vista[view]} AND ${etapa} AND ${busqueda(q, sinContacto)}`

  const desde = (page - 1) * porPagina
  const porCobrar = view === 'owed'
  const debe = porCobrar ? Prisma.sql`(SELECT sum(o."remainingBalance") ${POR_COBRAR})` : Prisma.sql`NULL::numeric`
  const orden = porCobrar ? Prisma.sql`e."creditDueOn"` : Prisma.sql`e."promisedOn"`

  const [filas, [counts]] = await Promise.all([
    // El primer renglón viene siempre: trae el total aunque la página pedida esté vacía.
    prisma.$queryRaw<
      {
        lugar: number
        hallados: number
        id: string
        number: number
        status: WorkOrderStatus
        customerName: string
        createdAt: Date
        total: Prisma.Decimal
        promisedOn: Date | null
        promisedTime: string | null
        changePending: boolean
        title: string
        pieces: number
        ready: number
        when: CuandoDeEntrega
        debenTodos: Prisma.Decimal | null
      }[]
    >`
      SELECT n.*, t.* FROM (
        SELECT e.*, row_number() OVER (ORDER BY ${orden} NULLS LAST, e.number DESC, e.id)::int AS lugar, count(*) OVER ()::int AS hallados,
          sum(e.debe) OVER () AS "debenTodos"
        FROM (
          SELECT w.id, w.number, w.status, w."customerName", w."createdAt", v.id AS "quoteId", v.total, ${ENTREGA}, ${CAMBIO_PENDIENTE},
            ${CUANDO(hoy, FALTA_ALGO)}, w."creditDueOn", ${debe} AS debe
          FROM ${ENCARGOS} WHERE ${filtro}
        ) e
      ) n CROSS JOIN LATERAL (
        SELECT (array_agg(p.title ORDER BY p.position))[1] AS title, count(*)::int AS pieces, count(i."readyAt")::int AS ready
        FROM "WorkOrderQuoteItem" p JOIN "WorkOrderItem" i ON i.id = p."itemId" WHERE p."quoteId" = n."quoteId"
      ) t
      WHERE n.lugar = 1 OR (n.lugar > ${desde} AND n.lugar <= ${desde + porPagina}) ORDER BY n.lugar`,
    // Los de toda la sucursal, sin filtros: son los números de los botones.
    prisma.$queryRaw<ListaVista['counts'][]>`
      SELECT count(*) FILTER (WHERE ${vista.today})::int AS today, count(*) FILTER (WHERE ${vista.tomorrow})::int AS tomorrow,
             count(*) FILTER (WHERE ${vista.overdue})::int AS overdue,
             (SELECT count(*)::int FROM "WorkOrder" w WHERE w."venueId" = ${venueId} AND ${vista.owed}) AS owed
      FROM "WorkOrder" w WHERE w."venueId" = ${venueId} AND w.status = 'ACCEPTED' AND w."promisedOn" <= ${manana}::date`,
  ])

  const deLaPagina = filas.filter(f => f.lugar > desde)
  const saldos = await saldosDe(
    prisma,
    venueId,
    deLaPagina.filter(f => f.status !== 'QUOTED').map(f => f.id),
  )

  return {
    items: deLaPagina.map(f => {
      const saldo = saldos.get(f.id)
      return {
        id: f.id,
        folio: folioDeEncargo(f.number),
        status: f.status,
        customerName: f.customerName,
        title: f.title,
        pieces: f.pieces,
        ready: f.ready,
        promisedOn: f.promisedOn && diaDeLaFecha(f.promisedOn),
        promisedTime: f.promisedTime,
        total: f.total.toNumber(),
        changePending: f.changePending,
        createdAt: f.createdAt.toISOString(),
        when: f.when,
        ...(saldo && { remaining: saldo.falta.toNumber(), dueOn: saldo.vence, depositMissing: saldo.anticipoQueFalta.greaterThan(0) }),
      }
    }),
    total: filas[0]?.hallados ?? 0,
    page,
    pageSize: porPagina,
    counts,
    ...(porCobrar && { owedTotal: filas[0]?.debenTodos?.toNumber() ?? 0 }),
  }
}
