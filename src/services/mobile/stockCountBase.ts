/**
 * D10 (`hz:ddfcd1d0:D10`, founder 2-dic, «opción A, como Toast»): cada línea de un conteo cuenta desde la hora en
 * que se contó.
 *
 * Antes, confirmar ponía `currentStock = contado`: lo vendido entre contar y confirmar «regresaba» (el ENCARGADO
 * contaba 10, la CAJERA vendía 3 y al confirmar el sistema volvía a decir 10). Ahora el ajuste corrige lo que faltaba
 * o sobraba A LA HORA DE CONTAR y lo de después se queda encima:
 *
 *   baseAlContar = actual − Σ movimientos posteriores a la hora de contar
 *   ajuste       = contado − baseAlContar
 *   nuevo        = actual + ajuste            (= contado + lo de después)
 *
 * Lo de «después» sale del kardex (`InventoryMovement` / `RawMaterialMovement`). Un escritor de existencia que no deja
 * movimiento cuenta como «antes»: en ese caso la línea se comporta como siempre (lo contado manda).
 */
import { Prisma } from '@prisma/client'

import { utcTs } from '../../utils/sqlDates'
import { sqlLlegadaDeLaVenta } from '../online-ordering/alLlegar/visibilidad'

type Tx = Prisma.TransactionClient

/** Lo más atrás que puede contar una línea respecto de su llegada (un reloj que saltó no debe arrastrar días). */
export const EDAD_MAXIMA_DE_UNA_LINEA_MS = 48 * 60 * 60 * 1000

/**
 * La hora de una línea al recibir su cantidad (PUT del conteo), en el reloj del SERVIDOR.
 *
 * - El aparato manda `contadoHaceMs`: cuánto hace que se contó, medido con SU reloj al momento de mandar (una duración,
 *   no una hora: un reloj adelantado o atrasado no la mueve). La hora es `ahora − contadoHaceMs`, acotada a 48 h y, en un
 *   conteo COMPLETO (que nace en el servidor al empezar), a su apertura. El conteo cíclico de ANDROID nace en el servidor
 *   hasta que se confirma: por eso la apertura no acota al cíclico.
 * - Antes que nada: si la línea ya estaba contada con la MISMA cantidad, se conserva la hora que tenía (las apps re-mandan
 *   todas las líneas al confirmar; sin esto, cada línea tomaba la hora del confirm y lo vendido entre contar y confirmar se
 *   volvía a perder). Recontar el mismo número después de una venta no mueve la hora: limitación declarada.
 * - Sin una duración válida (apps viejas) y con otra cantidad: «ahora».
 */
export function horaDeLaLinea(opts: {
  contadoHaceMs: unknown
  previa: Date | null
  cantidadPrevia: Prisma.Decimal.Value | null
  cantidadNueva: number
  /** Sólo para un conteo COMPLETO: no se pudo contar antes de que existiera. */
  aperturaDelCompleto: Date | null
  ahora: Date
}): Date {
  const { contadoHaceMs, previa, cantidadPrevia, cantidadNueva, aperturaDelCompleto, ahora } = opts
  // Primero: la MISMA cantidad (a tres decimales, como la guarda la base) conserva su hora. Una app vieja re-manda todo al
  // confirmar, y otra tablet que retoma el conteo re-manda la hora del SERVIDOR medida con SU reloj (Codex r2-R1).
  if (
    previa &&
    cantidadPrevia !== null &&
    new Prisma.Decimal(cantidadPrevia).toDecimalPlaces(3).equals(new Prisma.Decimal(cantidadNueva).toDecimalPlaces(3))
  ) {
    return previa
  }
  if (typeof contadoHaceMs === 'number' && Number.isFinite(contadoHaceMs)) {
    const edad = Math.min(Math.max(contadoHaceMs, 0), EDAD_MAXIMA_DE_UNA_LINEA_MS)
    const piso = aperturaDelCompleto ? Math.min(aperturaDelCompleto.getTime(), ahora.getTime()) : -Infinity
    return new Date(Math.max(ahora.getTime() - edad, piso))
  }
  return ahora
}

/** Lo que un aparato podría mandar como `contadoHaceMs` y no es número: se ignora (con aviso en el log). */
export function contadoHaceMsInvalido(valor: unknown): boolean {
  return valor !== undefined && valor !== null && !(typeof valor === 'number' && Number.isFinite(valor))
}

/**
 * 🔴 Regla de oro: ante la duda, el movimiento cuenta como ANTES de contar (lo contado manda, como siempre). Contar de
 * más un movimiento «después» resta o suma dos veces; dejar uno fuera sólo repite el comportamiento de antes de D10.
 *
 * La hora en que un movimiento pasó de verdad es la MÁS TEMPRANA de las que se conocen:
 * - su llegada (`createdAt`);
 * - si salió de un vale de inventario (venta, devolución, cancelación), cuándo nació el vale: el trabajador de
 *   inventario puede escribir el movimiento minutos después del hecho;
 * - si es una VENTA de una cuenta: cuándo la abrió el aparato sin red (`Order.clientCreatedAt`), cuándo entró ESE producto a
 *   la cuenta (`OrderItem.createdAt`, por el renglón del vale: lo de una mesa se sirve al pedirse y se descuenta al cobrar;
 *   hz:e9a77248:D7) y su PRIMER pago (`Payment.clientCreatedAt` de un cobro sin red, o su llegada). El primero y no el
 *   último: un reembolso parcial es otro pago de la misma cuenta y no debe mover la venta (Codex r2-R2). Es la hora del
 *   PRODUCTO y no la de la cuenta: una ronda que entra después de contar a una mesa abierta antes sí es «después»;
 * - si esa venta se pagó en línea y se prepara AL LLEGAR (hz:be9ff982:D1), nada sale del anaquel al pedir ni al pagar: en vez de
 *   esas tres, cuenta la hora de «Ya llegó». «Ya se entregó» sin llegada no la tiene y se queda como cualquier venta;
 * - si es una merma, la hora del aparato (`clientOccurredAt`). Un reloj atrasado la saca de la cuenta: eso es lo de antes,
 *   y es mejor que restarla dos veces (Codex r2-B2).
 * Así el filtro por `createdAt` (con índice) no pierde nada: todas son ≤ `createdAt`.
 */
const HORA_EFECTIVA = Prisma.sql`CASE WHEN llegada.t IS NOT NULL THEN LEAST(m."createdAt", p."createdAt", llegada.t) ELSE LEAST(
    m."createdAt",
    COALESCE(p."createdAt", m."createdAt"),
    COALESCE(o."clientCreatedAt", m."createdAt"),
    COALESCE(oi."createdAt", m."createdAt"),
    COALESCE(pago.t, m."createdAt"),
    COALESCE(w."clientOccurredAt", m."createdAt")
  ) END`

/** Lo que dice el kardex que cambió el saldo. `quantity` no sirve: hay renglones informativos (un traspaso interno, la merma de un
 *  vale cancelado) cuyo saldo no cambia, y un ajuste que el saldo redondea a cero. */
const CAMBIO = Prisma.sql`(m."newStock" - m."previousStock")`

/**
 * No cuentan: los ajustes de OTROS conteos (no se sabe a qué hora contó el otro; un ajuste manual de tipo COUNT, aun sin
 * motivo, sí cuenta: Codex r2-B3) y lo que escribió el espejo de Shopify (sus ajustes mezclan apartadas que siguen en el
 * anaquel; una pareja borrada al cambiar de ubicación los deja sin dueño: Codex r2-R3).
 */
const NO_CUENTA = Prisma.sql`NOT (
      (m.type = 'COUNT' AND COALESCE(m.reason, '') LIKE 'Conteo de inventario #%')
      OR COALESCE(m.reason, '') LIKE 'Shopify:%'
    )`

const PAGO_DE_LA_VENTA = Prisma.sql`LEFT JOIN "Order" o ON p."effectKind" = 'SALE' AND o.id = p."orderId"
      LEFT JOIN "OrderItem" oi ON o.id IS NOT NULL AND oi.id = pl."orderItemId" AND oi."orderId" = o.id
      LEFT JOIN LATERAL (
        SELECT MIN(COALESCE(pay."clientCreatedAt", pay."createdAt")) AS t
          FROM "Payment" pay
         WHERE o.id IS NOT NULL AND pay."orderId" = o.id
           AND pay.status IN ('COMPLETED', 'REFUNDED') AND pay.amount > 0
      ) pago ON true
      LEFT JOIN LATERAL (SELECT ${sqlLlegadaDeLaVenta('o.id')} AS t) llegada ON true`

export interface LoDeDespues {
  /** Σ de las cantidades (con signo) de lo que se movió después de contar. */
  despues: Prisma.Decimal
  /** Cuántos movimientos fueron. */
  movimientos: number
  /**
   * Σ de TODO lo que cambió el saldo después de contar, también los ajustes de otros conteos y del espejo de Shopify. El
   * ajuste usa `despues`; `todo` sólo dice lo que había A LA HORA DE CONTAR (`actual − todo`), para el esperado de la línea.
   */
  todo: Prisma.Decimal
}

function leer(rows: Array<{ despues: unknown; movimientos: unknown; todo?: unknown }> | undefined): LoDeDespues {
  const r = rows?.[0]
  const decimal = (v: unknown) => (v === null || v === undefined ? null : new Prisma.Decimal(String(v)))
  const despues = decimal(r?.despues) ?? new Prisma.Decimal(0)
  return { despues, movimientos: Number(r?.movimientos ?? 0) || 0, todo: decimal(r?.todo) ?? despues }
}

/**
 * Lo que se movió en el inventario de un PRODUCTO después de `contadoEn`. Se llama dentro de la tx de la línea, con el
 * `Inventory` ya bloqueado `FOR UPDATE` (nadie puede agregar un movimiento a la vez).
 * Los ajustes de otros conteos NO cuentan: no se sabe a qué hora contó el otro, y dos conteos abiertos del mismo
 * producto se quedan como siempre (gana el último que confirma).
 */
export async function loDeDespuesDelProducto(tx: Tx, inventoryId: string, contadoEn: Date): Promise<LoDeDespues> {
  const rows = await tx.$queryRaw<Array<{ despues: unknown; movimientos: unknown; todo: unknown }>>`
    SELECT COALESCE(SUM(${CAMBIO}) FILTER (WHERE ${NO_CUENTA}), 0)::text AS despues,
           (COUNT(*) FILTER (WHERE ${NO_CUENTA}))::int AS movimientos,
           COALESCE(SUM(${CAMBIO}), 0)::text AS todo
      FROM "InventoryMovement" m
      LEFT JOIN "InventoryPostingLine" pl ON pl.id = m."postingLineId"
      LEFT JOIN "InventoryPosting" p ON p.id = pl."postingId"
      ${PAGO_DE_LA_VENTA}
      LEFT JOIN "InventoryWasteReport" w ON w.id = m."wasteReportId"
     WHERE m."inventoryId" = ${inventoryId}
       AND m."createdAt" > ${utcTs(contadoEn)}
       AND ${HORA_EFECTIVA} > ${utcTs(contadoEn)}`
  return leer(rows)
}

/** Igual que {@link loDeDespuesDelProducto}, para un INSUMO (con el `RawMaterial` ya bloqueado). */
export async function loDeDespuesDelInsumo(tx: Tx, venueId: string, rawMaterialId: string, contadoEn: Date): Promise<LoDeDespues> {
  const rows = await tx.$queryRaw<Array<{ despues: unknown; movimientos: unknown; todo: unknown }>>`
    SELECT COALESCE(SUM(${CAMBIO}) FILTER (WHERE ${NO_CUENTA}), 0)::text AS despues,
           (COUNT(*) FILTER (WHERE ${NO_CUENTA}))::int AS movimientos,
           COALESCE(SUM(${CAMBIO}), 0)::text AS todo
      FROM "RawMaterialMovement" m
      LEFT JOIN "InventoryPostingLine" pl ON pl.id = m."postingLineId"
      LEFT JOIN "InventoryPosting" p ON p.id = pl."postingId"
      ${PAGO_DE_LA_VENTA}
      LEFT JOIN "InventoryWasteReport" w ON w.id = m."wasteReportId"
     WHERE m."rawMaterialId" = ${rawMaterialId}
       AND m."venueId" = ${venueId}
       AND m."createdAt" > ${utcTs(contadoEn)}
       AND ${HORA_EFECTIVA} > ${utcTs(contadoEn)}`
  return leer(rows)
}

/**
 * Cuánto antes de leer la tanda mira cada línea bajo su candado. Un movimiento lleva la hora en que EMPEZÓ su transacción:
 * uno que empezó antes de la tanda y confirmó después no lo vio la tanda. Mientras ninguna transacción del servidor dure más
 * que esta ventana, bajo el candado se ve (lo fija `tests/unit/services/mobile/stockCountVentana.test.ts`; Codex esperado r3 #1).
 */
export const VENTANA_DE_LA_TANDA_MS = 20 * 60 * 1000

/**
 * ¿Hubo algún movimiento de este artículo desde `desde`? Bajo el candado de la línea, para lo que la tanda pudo no ver: lo
 * que llegó (o seguía sin confirmarse) entre su lectura y el candado. `desde` es {@link VENTANA_DE_LA_TANDA_MS} antes de la
 * tanda, así que la consulta mira sólo lo reciente (índice de `createdAt`). Mirar movimientos y no el saldo: una venta y otro conteo que se
 * cancelan dejan el mismo saldo (Codex esperado r2 #1).
 */
export async function hayMovimientoDesde(
  tx: Pick<Tx, '$queryRaw'>,
  tabla: 'InventoryMovement' | 'RawMaterialMovement',
  venueId: string,
  id: string,
  desde: Date,
): Promise<boolean> {
  const rows =
    tabla === 'InventoryMovement'
      ? await tx.$queryRaw<Array<{ hay: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM "InventoryMovement" WHERE "inventoryId" = ${id} AND "createdAt" > ${utcTs(desde)}) AS hay`
      : await tx.$queryRaw<Array<{ hay: boolean }>>`
          SELECT EXISTS (SELECT 1 FROM "RawMaterialMovement"
                          WHERE "rawMaterialId" = ${id} AND "venueId" = ${venueId} AND "createdAt" > ${utcTs(desde)}) AS hay`
  return rows?.[0]?.hay === true
}

/**
 * Para un conteo COMPLETO de miles de líneas (Codex r2-B5): UNA consulta por tanda dice qué artículos tienen algún
 * movimiento después de su hora de contar, y sólo esos pagan la consulta exacta bajo candado. Un movimiento que llega
 * entre esta lectura y el candado de su línea lo ve {@link hayMovimientoDesde}, y la línea también paga la consulta exacta.
 */
export async function conMovimientoDespues(
  tx: Pick<Tx, '$queryRaw'>,
  tabla: 'InventoryMovement' | 'RawMaterialMovement',
  venueId: string,
  lineas: Array<{ id: string; desde: Date }>,
): Promise<Set<string>> {
  const con = new Set<string>()
  const TANDA = 1000
  for (let i = 0; i < lineas.length; i += TANDA) {
    const tanda = lineas.slice(i, i + TANDA)
    const ids = tanda.map(l => l.id)
    const desde = tanda.map(l => l.desde.toISOString())
    const rows =
      tabla === 'InventoryMovement'
        ? await tx.$queryRaw<Array<{ id: string }>>`
            SELECT DISTINCT v.id
              FROM unnest(${ids}::text[], ${desde}::text[]) AS v(id, desde)
              JOIN "InventoryMovement" m
                ON m."inventoryId" = v.id AND m."createdAt" > ((v.desde)::timestamptz AT TIME ZONE 'UTC')`
        : await tx.$queryRaw<Array<{ id: string }>>`
            SELECT DISTINCT v.id
              FROM unnest(${ids}::text[], ${desde}::text[]) AS v(id, desde)
              JOIN "RawMaterialMovement" m
                ON m."rawMaterialId" = v.id AND m."venueId" = ${venueId}
               AND m."createdAt" > ((v.desde)::timestamptz AT TIME ZONE 'UTC')`
    for (const r of rows ?? []) if (r && typeof r.id === 'string') con.add(r.id)
  }
  return con
}
