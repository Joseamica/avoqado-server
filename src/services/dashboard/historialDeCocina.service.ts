/**
 * Historial de comandas de cocina (hz:nube0000:na45839e): a qué hora entró cada comanda, a qué hora quedó listo cada producto y los números
 * del periodo. Lo leen el DASHBOARD y el MCP. Las horas salen de la bitácora `KITCHEN_*`, unida por el id del renglón de cocina, que no cambia
 * al juntar ni al separar cuentas. Lo que no se sabe va en `null`, nunca en 0.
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
export type EstadoDeComanda = 'LISTA' | 'EN_COCINA' | 'SIN_MARCAR' | 'CANCELADA'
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
  /** «Mesa 7» o «Barra 3» si ahí se abrió la cuenta y después la cambiaron de mesa; si no, null. */
  seAbrioEn: string | null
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
    mesaInicial: string | null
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

/** «7» y «mesa 7» son esa mesa; con 4 dígitos o más, un folio; lo demás, la mesa, el cliente o el folio que lo contenga. */
function buscar(q: string, venueId: string): Prisma.Sql {
  const texto = plegarTexto(q.split('\u0000').join('')).trim().slice(0, 100)
  if (!texto) return Prisma.sql`true`
  // La de `etiquetaDeCuenta`, plegada; sin mesa no hay etiqueta (buscar «mesa» no trae esas comandas).
  const etiquetaDe = (numero: Prisma.Sql) =>
    Prisma.sql`CASE WHEN ${numero} = '' OR ${numero} ~ '[a-z]{2}' THEN ${numero} ELSE 'mesa ' || ${numero} END`
  // La de hoy y la mesa donde se abrió la cuenta.
  const [etiqueta, inicial] = [etiquetaDe(plegada(Prisma.sql`t.number`)), etiquetaDe(plegada(Prisma.sql`t0.number`))]
  const mesa = /^(?:mesa\s+)?(\d{1,3})$|^mesa\s+(\d+)$/.exec(texto)
  if (mesa) return Prisma.sql`${`mesa ${mesa[1] ?? mesa[2]}`} IN (${etiqueta}, ${inicial})`
  const patron = `%${escaparLike(texto)}%`
  // Al separar una cuenta sus productos cambian de folio y la comanda no: se busca por los dos. El de la cuenta lo pone el sistema, sin
  // acentos: con `lower` basta, y la tabla cuesta 40 veces más por fila.
  const folio = Prisma.sql`(${plegada(Prisma.sql`m."orderNumber"`)} LIKE ${patron} ESCAPE '!' OR m.id IN (
    SELECT p.envio FROM productos p JOIN "OrderItem" oi ON oi.id = p."orderItemId" JOIN "Order" o2 ON o2.id = oi."orderId"
    WHERE o2."venueId" = ${venueId} AND lower(o2."orderNumber") LIKE ${patron} ESCAPE '!'))`
  if (/^\d+$/.test(texto)) return folio
  const cliente = plegada(Prisma.sql`m.cliente`)
  return Prisma.sql`(${etiqueta} LIKE ${patron} ESCAPE '!' OR ${inicial} LIKE ${patron} ESCAPE '!' OR ${cliente} LIKE ${patron} ESCAPE '!' OR ${folio})`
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
  const filtroDeBusqueda = buscar(filtros.q ?? '', venueId)

  // Los números de arriba y la página salen de la misma foto, en una sola consulta.
  const [{ conPantalla, estaciones, resumen, filas }] = await prisma.$queryRaw<Leido[]>`
    WITH pantallas AS MATERIALIZED (
      -- Cuándo hubo pantalla: en cada estación, de que se prende a que se apaga o se borra. Lo que entró con todas apagadas nadie lo vio en una pantalla: no cuenta.
      -- \`kitchenDisplaySince\` respalda un renglón de bitácora que no se guardó.
      SELECT prende, desde, COALESCE(lead(desde) OVER (PARTITION BY est ORDER BY desde), 'infinity') AS hasta
      FROM (SELECT a."entityId" AS est, a."createdAt" AS desde, COALESCE(a.data->>'enabled' = 'true', false) AS prende FROM "ActivityLog" a
            WHERE a.entity = 'PrintStation' AND a."venueId" = ${venueId} AND a.action IN ('PRINT_STATION_KITCHEN_DISPLAY_SET', 'PRINT_STATION_DELETED')
            UNION ALL SELECT s.id, s."kitchenDisplaySince", true FROM "PrintStation" s WHERE s."venueId" = ${venueId} AND s."kitchenDisplaySince" IS NOT NULL) e
    ), borradas AS MATERIALIZED (
      -- Al cancelar una cuenta, sus comandas sin tiempos (las de una plataforma) se borran de la pantalla y quedan enteras en la bitácora (\`guardarComandasBorradas\`).
      SELECT b.data->'_comanda' AS comanda, b.data->'_productos' AS productos FROM "ActivityLog" b
      WHERE b."venueId" = ${venueId} AND b.entity = 'KdsOrder' AND b.action = 'KITCHEN_ORDER_CANCEL' AND b."createdAt" >= ${utcTs(from)} - INTERVAL '1 day'
    ), leidas AS (
      -- Un día más por cada lado, sólo para contar a las vecinas de «De golpe»: así la misma comanda lleva la misma marca en cualquier periodo, salvo lo que siguió pendiente más de un día.
      SELECT k.id, e.entro AS "entroEsta", k."createdAt" AS llego, COALESCE(k."sourceKey" LIKE 'order:%:de:%', false) AS "esParte", k."printStationId" AS est, k."preparationVersion" AS v,
             k.status::text AS status, k."completedAt", k."archivedAt", k."updatedAt", k."orderId", k."orderNumber", k."orderType", o."tableId",
             COALESCE(o."customerName", k."customerName") AS cliente, COALESCE(o.status IN ('CANCELLED', 'DELETED'), false) AS "cuentaCerrada", k.borrada
      FROM (SELECT *, false AS borrada FROM "KdsOrder" WHERE "venueId" = ${venueId} UNION ALL
            SELECT r.*, true FROM borradas b CROSS JOIN LATERAL jsonb_populate_record(NULL::"KdsOrder", b.comanda) r) k LEFT JOIN "Order" o ON o.id = k."orderId" AND o."venueId" = ${venueId}
        LEFT JOIN "PosSyncIntent" r ON k."sourceKey" LIKE 'round:%' AND r."venueId" = ${venueId} AND r."idempotencyKey" = split_part(k."sourceKey", ':', 2) AND r.type = 'ADD_ITEMS'
        -- Lo mandado sin internet entró cuando se mandó, no cuando llegó aquí: la ronda trae su hora en la cola y la venta de mostrador, que sale a cocina al pagarse, en el pago que la liquidó.
        CROSS JOIN LATERAL (SELECT LEAST(k."createdAt", (r."resultJson"->>'horaDelAparato')::timestamp, CASE WHEN k."sourceKey" LIKE 'sale:%' THEN
          (SELECT y."clientCreatedAt" FROM "Payment" y WHERE y."orderId" = k."orderId" AND y."createdAt" <= k."createdAt" AND y.status IN ('COMPLETED', 'REFUNDED') ORDER BY y."createdAt" DESC LIMIT 1) END) AS entro) e
      WHERE k."createdAt" >= ${utcTs(from)} - INTERVAL '1 day' AND k."createdAt" <= ${utcTs(to)} + INTERVAL '1 day' AND k."fallbackPrintedAt" IS NULL
        AND EXISTS (SELECT 1 FROM pantallas p WHERE p.prende AND k."createdAt" >= p.desde AND k."createdAt" < p.hasta)
    ), comandas AS MATERIALIZED (
      -- Al juntar o cancelar una cuenta que se había separado, la cocina parte la comanda (\`order:<cuenta>:de:<comanda>:…\`) y la parte copia su llegada: las de una misma
      -- cuenta son un solo envío, y todas entraron cuando entró la original.
      SELECT *, entro BETWEEN ${utcTs(from)} AND ${utcTs(to)} AS dentro
      FROM (SELECT l.*, min(id) OVER (PARTITION BY llego, est, "orderId") AS envio,
                   CASE WHEN "esParte" THEN min("entroEsta") OVER (PARTITION BY llego, est) ELSE "entroEsta" END AS entro FROM leidas l) l
    ), "enCocina" AS (
      SELECT i.* FROM comandas c JOIN "KdsOrderItem" i ON i."kdsOrderId" = c.id
      UNION ALL SELECT r.* FROM borradas b CROSS JOIN LATERAL jsonb_populate_recordset(NULL::"KdsOrderItem", b.productos) r
    ), productos AS MATERIALIZED (
      -- Cómo quedó al final: \`fuera\` = retenido o cancelado; \`listos\` = listo o entregado.
      -- Anulado: se quitó en la caja, o la cuenta donde vive hoy su renglón está cancelada (separar y juntar lo mueven; la que se juntó también queda cancelada).
      SELECT i.*, c.envio, c.entro, c.v, c."completedAt", c.status AS "estadoDeLaComanda",
             c.borrada OR i."removedAt" IS NOT NULL OR (c."cuentaCerrada" AND NOT EXISTS (SELECT 1 FROM "OrderItem" oi JOIN "Order" o2 ON o2.id = oi."orderId"
               WHERE oi.id = i."orderItemId" AND o2.status NOT IN ('CANCELLED', 'DELETED'))) AS anulado, (i.preparation->>'CANCELLED')::int = i.quantity AS cancelado, (i.preparation->>'HELD')::int + (i.preparation->>'CANCELLED')::int AS fuera,
             (i.preparation->>'READY')::int + (i.preparation->>'DELIVERED')::int AS listos
      FROM comandas c JOIN "enCocina" i ON i."kdsOrderId" = c.id
    ), marcas AS MATERIALIZED (
      -- Cada marca de la bitácora, unida por el id del renglón de cocina; la cancelación desde la caja trae un solo renglón, sin lista. La unión va ANTES de
      -- agrupar: agrupando por el texto del JSON, Postgres calcula 200 grupos y compara todo contra todo (medido con 10 veces más comandas: 11 s contra 0.2).
      -- Y con OFFSET 0 los números se sacan del JSON antes de unir: sin él, Postgres une cargando el JSON entero (medido: medio segundo más).
      SELECT i.id AS renglon, x.rev, i.entro, x.llego, x."enTablet", x.aparato, i.fuera, i.listos, i.cancelado, x."fueraAntes", x."fueraDespues", x."listosAntes", x."listosDespues"
      FROM (SELECT x->>'id' AS id, (x->>'revision')::int AS rev, a."createdAt" AS llego, (a.data->>'horaDelAparato')::timestamp AS "enTablet", a.data->>'deviceId' AS aparato,
                   (x#>>'{before,HELD}')::int + (x#>>'{before,CANCELLED}')::int AS "fueraAntes", (x#>>'{after,HELD}')::int + (x#>>'{after,CANCELLED}')::int AS "fueraDespues",
                   (x#>>'{before,READY}')::int + (x#>>'{before,DELIVERED}')::int AS "listosAntes", (x#>>'{after,READY}')::int + (x#>>'{after,DELIVERED}')::int AS "listosDespues"
            FROM "ActivityLog" a CROSS JOIN LATERAL jsonb_array_elements(
              CASE WHEN jsonb_typeof(a.data->'items') = 'array' THEN a.data->'items' ELSE jsonb_build_array(a.data || jsonb_build_object('id', a."entityId")) END) x
            -- Cada marca cambia su comanda en la misma transacción: después del último cambio ya no hay marcas suyas.
            WHERE a."venueId" = ${venueId} AND a.entity = 'KdsOrderItem' AND a."createdAt" >= ${utcTs(from)} - INTERVAL '1 day'
              AND a."createdAt" <= (SELECT max("updatedAt") FROM comandas) + INTERVAL '1 hour' OFFSET 0) x JOIN productos i ON i.id = x.id
    ), relojes AS (
      -- Cuánto va corrido el reloj de cada tablet: lo menos que tardó en llegar una marca suya, de ese día y los de al lado. Menos de un minuto es la red.
      -- Un reloj corrido retrasa lo mismo a todas, lleguen cuando lleguen; tras un corte de internet cada una trae su retraso, o llegan juntas. Por eso sólo es el reloj si 5 o
      -- más, llegadas en minutos distintos, tardaron casi igual. Si no, se le cree a la tablet. Se cruza día por día: con BETWEEN, Postgres compara cada marca con todos los días.
      SELECT d.aparato, d.dia, d.corrido
      FROM (SELECT aparato, llego::date AS dia, min(min(llego - "enTablet")) OVER (PARTITION BY aparato ORDER BY llego::date RANGE BETWEEN '1 day' PRECEDING AND '1 day' FOLLOWING) AS corrido
            FROM marcas WHERE aparato IS NOT NULL GROUP BY 1, 2) d CROSS JOIN generate_series(-1, 1) junto
        JOIN marcas m ON m.aparato = d.aparato AND m.llego::date = d.dia + junto AND m.llego - m."enTablet" < d.corrido + INTERVAL '1 minute'
      WHERE abs(EXTRACT(EPOCH FROM d.corrido)) >= 60 GROUP BY 1, 2, 3 HAVING count(DISTINCT date_trunc('minute', m.llego)) >= 5
    ), pasos AS (
      -- La hora del toque en la tablet, si es creíble (entre que entró la comanda y que llegó la marca); si no, la de llegada. En el orden de su revisión, ninguna queda antes
      -- que la anterior. Se compara con cómo quedó al final, y lo cancelado entero, con cómo estaba justo antes de cancelarse: así conserva la hora de lo que sí se marcó, y lo
      -- que se deshizo antes no deja la suya.
      SELECT m.*, max(hora) OVER suyas AS "aLas", CASE WHEN cancelado THEN last_value("fueraAntes") OVER todas ELSE fuera END AS "fueraFinal",
             CASE WHEN cancelado THEN last_value("listosAntes") OVER todas ELSE listos END AS "listosFinal"
      FROM (SELECT m.*, CASE WHEN "enTablet" + COALESCE(r.corrido, INTERVAL '0') BETWEEN entro - INTERVAL '1 minute' AND llego THEN GREATEST("enTablet" + COALESCE(r.corrido, INTERVAL '0'), entro) ELSE llego END AS hora
            FROM marcas m LEFT JOIN relojes r ON r.aparato = m.aparato AND r.dia = m.llego::date) m WINDOW suyas AS (PARTITION BY renglon ORDER BY rev), todas AS (PARTITION BY renglon ORDER BY rev ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
    ), horas AS (
      -- Sólo cuenta la marca que llevó a ese número.
      SELECT renglon, max("aLas") FILTER (WHERE "fueraAntes" > "fueraFinal" AND "fueraDespues" <= "fueraFinal") AS empezo,
             max("aLas") FILTER (WHERE "listosAntes" < "listosFinal" AND "listosDespues" >= "listosFinal") AS lista
      FROM pasos GROUP BY renglon
    ), renglones AS (
      -- Lo anulado en la caja (\`removedAt\`) no está vivo ni se debe, aunque ya se hubiera entregado; su hora sólo sale en el detalle.
      -- En una comanda sin tiempos (la de una plataforma) la cocina marca todo junto: ésa es la hora de cada producto, si no es de antes de que entrara (un reloj atrasado). Lo quitado antes no se preparó.
      SELECT i.id, i.envio AS comanda, i."productName", i.quantity, i.modifiers, i.notes, i."serviceCourse", h.empezo, CASE WHEN i.v > 0 THEN h.lista WHEN i."removedAt" < i."completedAt" THEN NULL WHEN i."completedAt" >= i.entro - INTERVAL '1 minute' THEN GREATEST(i."completedAt", i.entro) END AS lista,
             CASE WHEN i.anulado THEN i.quantity ELSE COALESCE((i.preparation->>'CANCELLED')::int, 0) END AS cancelados,
             NOT i.anulado AND COALESCE((i.preparation->>'CANCELLED')::int < i.quantity, true) AS viva,
             NOT i.anulado AND COALESCE((i.preparation->>'HELD')::int + (i.preparation->>'PENDING')::int + (i.preparation->>'PREPARING')::int > 0,
                                                i."estadoDeLaComanda" NOT IN ('READY', 'COMPLETED')) AS debe
      FROM productos i LEFT JOIN horas h ON h.renglon = i.id
    ), armadas AS (
      SELECT c.*, r.pausada,
             CASE WHEN NOT r.viva THEN 'CANCELADA' WHEN NOT r.debe THEN 'LISTA'
                  WHEN c."archivedAt" IS NULL AND c.entro >= ${utcTs(inicioDeHoy)} THEN 'EN_COCINA' ELSE 'SIN_MARCAR' END AS estado,
             CASE WHEN r.viva AND NOT r.debe AND r.completas THEN r.lista END AS lista
      FROM comandas c JOIN (
        SELECT comanda, bool_or(viva) AS viva, bool_or(debe) AS debe, bool_or(viva AND empezo IS NOT NULL) AS pausada,
               bool_and(lista IS NOT NULL) FILTER (WHERE viva) AS completas, max(lista) FILTER (WHERE viva) AS lista
        FROM renglones GROUP BY comanda
      ) r ON r.comanda = c.id
    ), marcadas AS (
      SELECT a.*, CASE WHEN a.lista >= a.entro AND NOT a.pausada THEN EXTRACT(EPOCH FROM a.lista - a.entro) END AS segundos,
             a.lista IS NOT NULL AND COUNT(a.lista) OVER (PARTITION BY a.est ORDER BY a.lista RANGE BETWEEN INTERVAL '30 seconds' PRECEDING AND INTERVAL '30 seconds' FOLLOWING) >= 5 AS de_golpe
      FROM armadas a
    ), abiertas AS (
      -- La mesa donde se abrió cada cuenta: si después la cambiaron, se dicen las dos.
      SELECT DISTINCT ON (a.data->>'orderId') a.data->>'orderId' AS cuenta, a."entityId" AS mesa FROM "ActivityLog" a
      WHERE a."venueId" = ${venueId} AND a.entity = 'Table' AND a.action = 'TABLE_OPENED'
        AND a."createdAt" >= ${utcTs(from)} - INTERVAL '1 day' AND a."createdAt" <= ${utcTs(to)} + INTERVAL '1 day' ORDER BY 1, a."createdAt"
    ), filtradas AS (
      SELECT m.*, s.name AS estacion, t.number AS mesa, t."isTabSlot" AS ficha, t0.number AS "mesaInicial"
      FROM marcadas m
      LEFT JOIN "PrintStation" s ON s.id = m.est
      LEFT JOIN abiertas ab ON ab.cuenta = m."orderId"
      LEFT JOIN "Table" t ON t.id = COALESCE(m."tableId", ab.mesa)
      LEFT JOIN "Table" t0 ON t0.id = ab.mesa AND t0.id <> t.id
      WHERE m.dentro AND ${filtroDeEstacion} AND ${filtroDeBusqueda}
    ), pagina AS (
      SELECT * FROM filtradas ORDER BY entro DESC, id DESC LIMIT ${pageSize} OFFSET ${(page - 1) * pageSize}
    ), detalle AS (
      SELECT r.comanda, json_agg(json_build_object('id', r.id, 'nombre', r."productName", 'cantidad', r.quantity, 'cancelados', r.cancelados, 'modificadores', r.modifiers,
          'notas', r.notes, 'tiempo', r."serviceCourse", 'empezo', r.empezo, 'lista', CASE WHEN NOT r.debe THEN r.lista END)
          ORDER BY (r."serviceCourse"->>'sortOrder')::int NULLS FIRST, r.id) AS productos
      FROM renglones r WHERE r.comanda IN (SELECT id FROM pagina) GROUP BY r.comanda
    )
    SELECT EXISTS (SELECT 1 FROM pantallas WHERE prende) AS "conPantalla",
      (SELECT json_agg(json_build_object('id', s.id, 'name', s.name) ORDER BY s.name) FROM "PrintStation" s WHERE s.id IN (SELECT est FROM comandas WHERE dentro)) AS estaciones,
      (SELECT json_build_object('comandas', count(*), 'listas', count(*) FILTER (WHERE estado = 'LISTA'), 'canceladas', count(*) FILTER (WHERE estado = 'CANCELADA'),
          'enCocina', count(*) FILTER (WHERE estado = 'EN_COCINA'), 'sinMarcar', count(*) FILTER (WHERE estado = 'SIN_MARCAR'), 'deGolpe', count(*) FILTER (WHERE de_golpe),
          'medidas', count(segundos) FILTER (WHERE NOT de_golpe), 'tipico', percentile_cont(0.5) WITHIN GROUP (ORDER BY segundos) FILTER (WHERE NOT de_golpe)) FROM filtradas) AS resumen,
      (SELECT json_agg(f ORDER BY f.entro DESC, f.id DESC) FROM (SELECT p.*, d.productos FROM pagina p JOIN detalle d ON d.comanda = p.id) f) AS filas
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
        seAbrioEn: f.mesaInicial == null ? null : etiquetaDeCuenta({ table: { number: f.mesaInicial } }),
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
