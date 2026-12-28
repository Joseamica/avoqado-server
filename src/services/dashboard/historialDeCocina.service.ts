/**
 * Historial de comandas de cocina (hz:nube0000:na45839e): a qué hora entró cada comanda, a qué hora quedó listo cada producto y los números
 * del periodo. Lo leen el DASHBOARD y el MCP. Aquí no se deduce ninguna hora: las guarda quien arma la comanda y quien la marca
 * (`KdsOrder.sentAt`, `KdsOrderItem.releasedTimes` y `readyTimes`), y lo cancelado sale de `KdsCancelledOrder`. Lo que no se sabe va en
 * `null`, nunca en 0.
 */
import { Prisma } from '@prisma/client'
import { BadRequestError, NotFoundError } from '@/errors/AppError'
import { PREFIJO_RETIRADO } from '@/services/delivery-channels/core/lineRemoval.service'
import { PREFIJO_ANULADO } from '@/services/kds/kitchenTicketAuthoring.service'
import { parseKdsModifiers } from '@/services/mobile/kds.mobile.service'
import { escaparLike, plegarTexto, TABLA_DE_PLEGADO_SQL } from '@/services/shared/customerSearch'
import { parseDbDateRange } from '@/utils/datetime'
import { HORA_DE_CORTE, hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { etiquetaDeCuenta } from '@/utils/etiquetaDeCuenta'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'

const PAGINA_POR_DEFECTO = 50
const PAGINA_MAXIMA = 100
const DIAS_MAXIMOS = 92
/** Con menos comandas medidas no se da «Tiempo típico». */
const MEDIDAS_MINIMAS = 5

export interface FiltrosDeHistorialDeCocina {
  from?: string
  to?: string
  diaDeNegocio?: boolean
  page?: number
  pageSize?: number
  stationId?: string
  q?: string
}
export type EstadoDeComanda = 'LISTA' | 'EN_COCINA' | 'EN_PAPEL' | 'SIN_MARCAR' | 'CANCELADA'
export interface ProductoDelHistorial {
  id: string
  nombre: string
  cantidad: number
  cancelados: number
  modificadores: string[]
  notas: string | null
  /** «Segundo tiempo»; null en lo inmediato. */
  tiempo: string | null
  /** Desde cuándo lo tuvo la cocina, si no fue desde que entró la comanda: cuando se liberó (o se reabrió algo cancelado). */
  empezo: Date | null
  lista: Date | null
  segundos: number | null
}
export interface ComandaDelHistorial {
  id: string
  orderId: string | null
  folio: string
  cuenta: string | null
  /** «Mesa 7» o «Barra 3» si ahí se pidió esta comanda y después cambiaron la cuenta de mesa; si no, null. */
  sePidioEn: string | null
  tipo: string
  estacion: string | null
  entro: Date
  estado: EstadoDeComanda
  lista: Date | null
  segundos: number | null
  deGolpe: boolean
  productos: ProductoDelHistorial[]
}
export interface HistorialDeCocina {
  from: Date
  to: Date
  /** false = el negocio nunca ha prendido una pantalla: no hay nada que contar. */
  conPantalla: boolean
  /** Las estaciones con comandas en el periodo, sin importar el filtro. */
  estaciones: Array<{ id: string; name: string }>
  resumen: {
    comandas: number
    listas: number
    canceladas: number
    enCocina: number
    enPapel: number
    sinMarcar: number
    deGolpe: number
    tiempoTipico: { segundos: number; de: number } | null
  }
  rows: ComandaDelHistorial[]
  pagination: { page: number; pageSize: number; total: number; totalPages: number }
}

/** Lo que devuelve la consulta: JSON de Postgres, con cada `timestamp` en texto y sin zona (es UTC). */
interface Leido {
  conPantalla: boolean
  estaciones: HistorialDeCocina['estaciones'] | null
  resumen: Omit<HistorialDeCocina['resumen'], 'tiempoTipico'> & { medidas: number; tipico: number | null }
  filas: Array<{
    id: string
    orderId: string | null
    orderNumber: string
    orderType: string
    estacion: string | null
    mesa: string | null
    ficha: boolean | null
    sePidioEn: string | null
    cliente: string | null
    entro: string
    estado: EstadoDeComanda
    lista: string | null
    segundos: number | null
    de_golpe: boolean
    productos: Array<{
      id: string
      nombre: string
      cantidad: number
      cancelados: number
      modificadores: string | null
      notas: string | null
      tiempo: { kind: string; label: string } | null
      empezo: string | null
      lista: string | null
    }>
  }> | null
}

const instante = (texto: string | null) => (texto ? new Date(`${texto}Z`) : null)

/** `null` si falta la segunda o quedó antes que la primera (un reloj atrasado). */
const segundosEntre = (desde: Date, hasta: Date | null) =>
  hasta && hasta >= desde ? Math.round((hasta.getTime() - desde.getTime()) / 1000) : null

const plegada = (columna: Prisma.Sql) =>
  Prisma.sql`translate(lower(coalesce(${columna}, '')), ${TABLA_DE_PLEGADO_SQL.de}, ${TABLA_DE_PLEGADO_SQL.a})`

/**
 * «7» es toda mesa cuyo nombre acaba en ese número completo (7, M7, Barra 7; nunca 17 ni M17) y «mesa 7», sólo las que se llaman mesa; «M7» y
 * «mesa M7», esa mesa; con 4 dígitos o más, un folio; lo demás, la mesa, el cliente o el folio que lo contenga.
 */
function buscar(q: string): Prisma.Sql {
  const texto = plegarTexto(q.split('\u0000').join('')).trim().slice(0, 100)
  if (!texto) return Prisma.sql`true`
  // La de `etiquetaDeCuenta`, plegada; sin mesa no hay etiqueta (buscar «mesa» no trae esas comandas).
  const etiquetaDe = (numero: Prisma.Sql) =>
    Prisma.sql`CASE WHEN ${numero} = '' OR ${numero} ~ '[a-z]{2}' THEN ${numero} ELSE 'mesa ' || ${numero} END`
  // La mesa de hoy y la mesa en que se pidió.
  const [etiqueta, alPedir] = [etiquetaDe(plegada(Prisma.sql`t.number`)), etiquetaDe(plegada(Prisma.sql`m."mesaAlPedir"`))]
  const mesa = /^(?:mesa\s+([a-z]?\d+)|([a-z]?\d{1,3}))$/.exec(texto)
  if (mesa) {
    const cual = mesa[1] ?? mesa[2]
    if (/^[a-z]/.test(cual)) return Prisma.sql`${`mesa ${cual}`} IN (${etiqueta}, ${alPedir})`
    const acabaEn = `${mesa[1] ? '^mesa(.*[^0-9])?' : '(^|[^0-9])'}${cual}$` // aquí `cual` sólo trae dígitos
    return Prisma.sql`(${etiqueta} ~ ${acabaEn} OR ${alPedir} ~ ${acabaEn})`
  }
  const patron = `%${escaparLike(texto)}%`
  // Al separar una cuenta sus productos cambian de folio y la comanda no: se busca por los dos. El de la cuenta lo pone el sistema, sin
  // acentos: con `lower` basta, y la tabla cuesta 40 veces más por fila.
  const folio = Prisma.sql`(${plegada(Prisma.sql`m."orderNumber"`)} LIKE ${patron} ESCAPE '!'
    OR m.envio IN (SELECT r.envio FROM renglones r WHERE lower(r."folioHoy") LIKE ${patron} ESCAPE '!'))`
  if (/^\d+$/.test(texto)) return folio
  const cliente = plegada(Prisma.sql`m.cliente`)
  return Prisma.sql`(${etiqueta} LIKE ${patron} ESCAPE '!' OR ${alPedir} LIKE ${patron} ESCAPE '!' OR ${cliente} LIKE ${patron} ESCAPE '!' OR ${folio})`
}

export async function leerHistorialDeCocina(venueId: string, filtros: FiltrosDeHistorialDeCocina = {}): Promise<HistorialDeCocina> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  if (!venue) throw new NotFoundError('No encontramos ese negocio.')
  // Sin fechas: los últimos 7 días, con hoy.
  const { from, to } = parseDbDateRange(filtros.from, filtros.to, venue.timezone, 6, filtros.diaDeNegocio ? HORA_DE_CORTE : undefined)
  if (from > to) throw new BadRequestError('El rango termina antes de empezar')
  if (Math.round((to.getTime() - from.getTime()) / 86_400_000) > DIAS_MAXIMOS) {
    throw new BadRequestError(`El rango máximo es de ${DIAS_MAXIMOS} días`)
  }
  const inicioDeHoy = inicioDelDiaDeNegocio(hoyDeNegocio(venue.timezone), venue.timezone)
  const pageSize = Math.min(PAGINA_MAXIMA, Math.max(1, Math.trunc(filtros.pageSize ?? PAGINA_POR_DEFECTO) || PAGINA_POR_DEFECTO))
  // El tope sólo evita un OFFSET que Postgres no sabe leer.
  const page = Math.min(1_000_000, Math.max(1, Math.trunc(filtros.page ?? 1) || 1))
  const filtroDeEstacion = filtros.stationId ? Prisma.sql`m.est = ${filtros.stationId}` : Prisma.sql`true`
  const filtroDeBusqueda = buscar(filtros.q ?? '')

  // Los números de arriba y la página salen de la misma foto, en una sola consulta.
  const [{ conPantalla, estaciones, resumen, filas }] = await prisma.$queryRaw<Leido[]>`
    WITH leidas AS MATERIALIZED (
      -- Un día y 30 segundos más por cada lado, sólo para contar a las vecinas de «De golpe»: así la misma comanda lleva la misma marca en cualquier periodo.
      SELECT k.id, k."sentAt" AS entro, k."sentAt" BETWEEN ${utcTs(from)} AND ${utcTs(to)} AS dentro, k."archivedAt" IS NULL AND k."sentAt" >= ${utcTs(inicioDeHoy)} AS "enPantalla",
             -- Al separar la cuenta, la parte que se muda sale en otra comanda que nombra a la primera en su folio (\`ponerComandasConSuCuenta\`): siguen siendo un envío.
             COALESCE(NULLIF(split_part(split_part(k."sourceKey", ':de:', 2), ':', 1), ''), k.id) AS envio,
             -- Si borraron «Cocina» y la volvieron a crear, es la misma para el dueño; si no, queda su nombre.
             COALESCE(k."printStationId", CASE WHEN k."stationName" IS NOT NULL THEN (SELECT min(s.id) FROM "PrintStation" s WHERE s."venueId" = k."venueId" AND s.name = k."stationName") END, k."stationName") AS est, k."stationName", k."tableNumber" AS "mesaAlPedir", k."orderId", k."orderNumber", k."orderType", k.v, k.status, k."completedAt", k.items, k."paperAt" IS NOT NULL AS papel,
             o."tableId", COALESCE(o."customerName", k."customerName") AS cliente, k.items IS NOT NULL OR COALESCE(o.status IN ('CANCELLED', 'DELETED'), false) AS cancelada
      FROM (
        SELECT id, "venueId", "orderId", "orderNumber", "orderType", "sourceKey", "sentAt", "printStationId", "stationName", "tableNumber", "hadDisplay", "completedAt",
               "customerName", "archivedAt", "paperAt", "preparationVersion" AS v, status::text AS status, NULL::jsonb AS items FROM "KdsOrder"
        UNION ALL
        SELECT id, "venueId", "orderId", "orderNumber", "orderType", "sourceKey", "sentAt", "printStationId", "stationName", "tableNumber", "hadDisplay", "completedAt", NULL, NULL, NULL, 0, 'COMPLETED', items FROM "KdsCancelledOrder"
      ) k LEFT JOIN "Order" o ON o.id = k."orderId" AND o."venueId" = k."venueId"
      WHERE k."venueId" = ${venueId} -- Sin sello, sólo lo que armó la versión anterior mientras se publicaba ésta.
        AND COALESCE(k."hadDisplay", k."sentAt" >= (SELECT min("kitchenDisplaySince") FROM "PrintStation" WHERE "venueId" = ${venueId}), false)
        AND k."sentAt" >= ${utcTs(from)} - INTERVAL '1 day 30 seconds' AND k."sentAt" <= ${utcTs(to)} + INTERVAL '1 day 30 seconds'
    ), renglones AS MATERIALIZED (
      -- Anulado: se canceló su comanda, se quitó en la caja, o está cancelada la cuenta donde vive hoy (separar y juntar lo mueven). No está vivo ni se debe, aunque ya se hubiera entregado.
      SELECT i.*, CASE WHEN anulado THEN quantity ELSE COALESCE((preparation->>'CANCELLED')::int, 0) END AS cancelados,
             NOT anulado AND COALESCE((preparation->>'CANCELLED')::int < quantity, true) AS viva,
             NOT anulado AND COALESCE((preparation->>'HELD')::int + (preparation->>'PENDING')::int + (preparation->>'PREPARING')::int > 0, status NOT IN ('READY', 'COMPLETED') AND "readyTimes" = '{}') AS debe
      FROM (
        SELECT c.envio, c."enPantalla", c.papel, c.status, i.id, i."productName", i.quantity, i.modifiers, i.notes, i."serviceCourse", i.preparation, i."readyTimes", o2."orderNumber" AS "folioHoy",
               -- La hora de su última pieza sin cancelar; si se canceló todo, la de la última que la tuvo. «Empezó», sólo si no fue al entrar.
               NULLIF(i."releasedTimes"[COALESCE(q.piezas, cardinality(i."releasedTimes"))], c.entro) AS empezo,
               -- Sin tiempos (lo de una plataforma) la cocina marca la comanda entera: ésa es la hora de cada producto, salvo que su «Listo» llegara antes que la venta (\`readyTimes\`). Lo quitado antes no se preparó.
               CASE WHEN c.v > 0 OR i."readyTimes" <> '{}' THEN i."readyTimes"[COALESCE(q.piezas, cardinality(i."readyTimes"))] WHEN i."removedAt" < c."completedAt" THEN NULL
                    WHEN c."completedAt" >= c.entro - INTERVAL '1 minute' THEN GREATEST(c."completedAt", c.entro) END AS lista,
               i."removedAt" IS NOT NULL OR c.items IS NOT NULL OR COALESCE(o2.status IN ('CANCELLED', 'DELETED'), c.cancelada) AS anulado
        FROM leidas c CROSS JOIN LATERAL (
            SELECT * FROM "KdsOrderItem" WHERE "kdsOrderId" = c.id
            UNION ALL SELECT * FROM jsonb_populate_recordset(NULL::"KdsOrderItem", c.items)) i
          CROSS JOIN LATERAL (SELECT NULLIF(i.quantity - COALESCE((i.preparation->>'CANCELLED')::int, 0), 0) AS piezas) q
          LEFT JOIN "OrderItem" oi ON oi.id = i."orderItemId" LEFT JOIN "Order" o2 ON o2.id = oi."orderId" AND o2."venueId" = ${venueId}) i
    ), armadas AS (
      SELECT c.*, r.pausada, CASE WHEN NOT r.viva THEN 'CANCELADA' WHEN NOT r.debe THEN 'LISTA' WHEN r.papel THEN 'EN_PAPEL' WHEN r."enCocina" THEN 'EN_COCINA' ELSE 'SIN_MARCAR' END AS estado,
             CASE WHEN r.viva AND NOT r.debe AND r.completas THEN r.lista END AS lista
      FROM (SELECT DISTINCT ON (envio) * FROM leidas ORDER BY envio, id = envio DESC, id) c JOIN (
        SELECT envio, bool_or(viva) AS viva, bool_or(debe) AS debe, bool_or(debe AND "enPantalla") AS "enCocina", bool_or(papel) AS papel, bool_or(viva AND empezo IS NOT NULL) AS pausada,
               bool_and(lista IS NOT NULL) FILTER (WHERE viva) AS completas, max(lista) FILTER (WHERE viva) AS lista
        FROM renglones GROUP BY envio
      ) r USING (envio)
    ), marcadas AS (
      -- Lo que tardó más de un día (se quedó en la pantalla y alguien la limpió después) no cuenta como marcado de golpe ni en el tiempo típico.
      SELECT a.*, CASE WHEN NOT a.pausada THEN EXTRACT(EPOCH FROM a.lista - a.entro) END AS segundos,
             COALESCE(a."mismoDia", false) AND count(*) FILTER (WHERE a."mismoDia") OVER (PARTITION BY a.est ORDER BY a.lista RANGE BETWEEN INTERVAL '30 seconds' PRECEDING AND INTERVAL '30 seconds' FOLLOWING) >= 5 AS de_golpe
      FROM (SELECT *, lista - entro <= INTERVAL '1 day' AS "mismoDia" FROM armadas) a
    ), filtradas AS (
      SELECT m.*, COALESCE(s.name, m."stationName") AS estacion, COALESCE(t.number, m."mesaAlPedir") AS mesa, t."isTabSlot" AS ficha, CASE WHEN m."mesaAlPedir" <> t.number THEN m."mesaAlPedir" END AS "sePidioEn"
      FROM marcadas m LEFT JOIN "PrintStation" s ON s.id = m.est LEFT JOIN "Table" t ON t.id = m."tableId"
      WHERE m.dentro AND ${filtroDeEstacion} AND ${filtroDeBusqueda}
    ), pagina AS (
      SELECT * FROM filtradas ORDER BY entro DESC, id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
    ), detalle AS (
      SELECT r.envio, json_agg(json_build_object('id', r.id, 'nombre', r."productName", 'cantidad', r.quantity, 'cancelados', r.cancelados, 'modificadores', r.modifiers,
          'notas', r.notes, 'tiempo', r."serviceCourse", 'empezo', r.empezo, 'lista', CASE WHEN NOT r.debe THEN r.lista END)
          ORDER BY (r."serviceCourse"->>'sortOrder')::int NULLS FIRST, r.id) AS productos
      FROM renglones r WHERE r.envio IN (SELECT envio FROM pagina) GROUP BY r.envio
    )
    SELECT EXISTS (SELECT 1 FROM "PrintStation" WHERE "venueId" = ${venueId} AND "kitchenDisplaySince" IS NOT NULL) OR EXISTS (SELECT 1 FROM leidas)
        OR EXISTS (SELECT 1 FROM "KdsOrder" WHERE "venueId" = ${venueId} AND "hadDisplay") -- Borrar la estación borra también desde cuándo tuvo pantalla.
        OR EXISTS (SELECT 1 FROM "KdsCancelledOrder" WHERE "venueId" = ${venueId} AND "hadDisplay") AS "conPantalla",
      (SELECT json_agg(json_build_object('id', e.est, 'name', e.name) ORDER BY e.name) FROM (SELECT DISTINCT m.est, COALESCE(s.name, m."stationName") AS name FROM marcadas m LEFT JOIN "PrintStation" s ON s.id = m.est WHERE m.dentro AND m.est IS NOT NULL) e) AS estaciones,
      (SELECT json_build_object('comandas', count(*), 'listas', count(*) FILTER (WHERE estado = 'LISTA'), 'canceladas', count(*) FILTER (WHERE estado = 'CANCELADA'),
          'enCocina', count(*) FILTER (WHERE estado = 'EN_COCINA'), 'enPapel', count(*) FILTER (WHERE estado = 'EN_PAPEL'), 'sinMarcar', count(*) FILTER (WHERE estado = 'SIN_MARCAR'), 'deGolpe', count(*) FILTER (WHERE de_golpe),
          'medidas', count(segundos) FILTER (WHERE "mismoDia" AND NOT de_golpe), 'tipico', percentile_cont(0.5) WITHIN GROUP (ORDER BY segundos) FILTER (WHERE "mismoDia" AND NOT de_golpe)) FROM filtradas) AS resumen,
      (SELECT json_agg(f ORDER BY f.entro DESC, f.id DESC) FROM (SELECT p.id, p."orderId", p."orderNumber", p."orderType", p.estacion, p.mesa, p.ficha, p."sePidioEn", p.cliente, p.entro, p.estado, p.lista, p.segundos, p.de_golpe, d.productos FROM pagina p JOIN detalle d USING (envio)) f) AS filas
  `

  const { medidas, tipico, ...conteos } = resumen
  return {
    from,
    to,
    conPantalla,
    estaciones: estaciones ?? [],
    resumen: {
      ...conteos,
      tiempoTipico: tipico != null && medidas >= MEDIDAS_MINIMAS ? { segundos: Math.round(tipico), de: medidas } : null,
    },
    rows: (filas ?? []).map(f => {
      const entro = instante(f.entro)!
      return {
        id: f.id,
        orderId: f.orderId,
        folio: f.orderNumber,
        cuenta:
          etiquetaDeCuenta({ table: f.mesa == null ? null : { number: f.mesa, isTabSlot: f.ficha }, customerName: f.cliente }) ??
          (f.cliente || null),
        sePidioEn: f.sePidioEn == null ? null : etiquetaDeCuenta({ table: { number: f.sePidioEn } }),
        tipo: f.orderType,
        estacion: f.estacion,
        entro,
        estado: f.estado,
        lista: instante(f.lista),
        segundos: f.segundos == null ? null : Math.round(f.segundos),
        deGolpe: f.de_golpe,
        productos: f.productos.map(p => {
          const empezo = instante(p.empezo)
          const lista = instante(p.lista)
          return {
            id: p.id,
            nombre: p.nombre.replace(PREFIJO_ANULADO, '').replace(PREFIJO_RETIRADO, ''),
            cantidad: p.cantidad,
            cancelados: p.cancelados,
            modificadores: parseKdsModifiers(p.modificadores),
            notas: p.notas,
            tiempo: p.tiempo && p.tiempo.kind !== 'IMMEDIATE' ? p.tiempo.label : null,
            empezo,
            lista,
            segundos: segundosEntre(empezo ?? entro, lista),
          }
        }),
      }
    }),
    pagination: { page, pageSize, total: resumen.comandas, totalPages: Math.max(1, Math.ceil(resumen.comandas / pageSize)) },
  }
}
