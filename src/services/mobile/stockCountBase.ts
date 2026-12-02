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
 * - Sin una duración válida (apps viejas): si la línea ya estaba contada con la MISMA cantidad, se conserva la hora que
 *   tenía. Las apps re-mandan todas las líneas al confirmar; sin esto, cada línea tomaba la hora del confirm y lo vendido
 *   entre contar y confirmar se volvía a perder.
 * - Si no, «ahora».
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
  if (typeof contadoHaceMs === 'number' && Number.isFinite(contadoHaceMs)) {
    const edad = Math.min(Math.max(contadoHaceMs, 0), EDAD_MAXIMA_DE_UNA_LINEA_MS)
    const piso = aperturaDelCompleto ? Math.min(aperturaDelCompleto.getTime(), ahora.getTime()) : -Infinity
    return new Date(Math.max(ahora.getTime() - edad, piso))
  }
  if (previa && cantidadPrevia !== null && new Prisma.Decimal(cantidadPrevia).equals(new Prisma.Decimal(cantidadNueva))) {
    return previa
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
 * - si es una VENTA de una cuenta, cuándo quedó pagada en el aparato (`Payment.clientCreatedAt` de un cobro sin red, ya
 *   acotado a 24 h; si no, la llegada del pago);
 * - si es una merma hecha sin red (su hora del aparato es más de 60 s anterior a la llegada), esa hora, acotada a 24 h.
 *   Con menos de 60 s se toma la llegada: un reloj atrasado unos segundos no debe sacar de la cuenta una merma en línea.
 * Así el filtro por `createdAt` (con índice) no pierde nada: todas son ≤ `createdAt`.
 */
const HORA_EFECTIVA = Prisma.sql`LEAST(
    m."createdAt",
    COALESCE(p."createdAt", m."createdAt"),
    COALESCE(pago.t, m."createdAt"),
    CASE WHEN w."clientOccurredAt" IS NOT NULL AND w."clientOccurredAt" < m."createdAt" - interval '60 seconds'
         THEN GREATEST(w."clientOccurredAt", m."createdAt" - interval '24 hours')
         ELSE m."createdAt" END
  )`

/** Lo que dice el kardex que cambió el saldo. `quantity` no sirve: hay renglones informativos (un traspaso interno, la merma de un
 *  vale cancelado) cuyo saldo no cambia, y un ajuste que el saldo redondea a cero. */
const CAMBIO = Prisma.sql`(m."newStock" - m."previousStock")`

/** Los ajustes de OTROS conteos no cuentan (no se sabe a qué hora contó el otro); un ajuste manual de tipo COUNT, sí. */
const NO_ES_OTRO_CONTEO = Prisma.sql`NOT (m.type = 'COUNT' AND m.reason LIKE 'Conteo de inventario #%')`

const PAGO_DE_LA_VENTA = Prisma.sql`LEFT JOIN LATERAL (
        SELECT MAX(COALESCE(pay."clientCreatedAt", pay."createdAt")) AS t
          FROM "Payment" pay
         WHERE p."effectKind" = 'SALE' AND p."orderId" IS NOT NULL
           AND pay."orderId" = p."orderId" AND pay.status IN ('COMPLETED', 'REFUNDED')
      ) pago ON true`

export interface LoDeDespues {
  /** Σ de las cantidades (con signo) de lo que se movió después de contar. */
  despues: Prisma.Decimal
  /** Cuántos movimientos fueron. */
  movimientos: number
}

function leer(rows: Array<{ despues: unknown; movimientos: unknown }> | undefined): LoDeDespues {
  const r = rows?.[0]
  const despues = r?.despues
  return {
    despues: new Prisma.Decimal(despues === null || despues === undefined ? 0 : String(despues)),
    movimientos: Number(r?.movimientos ?? 0) || 0,
  }
}

/**
 * Lo que se movió en el inventario de un PRODUCTO después de `contadoEn`. Se llama dentro de la tx de la línea, con el
 * `Inventory` ya bloqueado `FOR UPDATE` (nadie puede agregar un movimiento a la vez).
 * Los ajustes de otros conteos NO cuentan: no se sabe a qué hora contó el otro, y dos conteos abiertos del mismo
 * producto se quedan como siempre (gana el último que confirma).
 */
export async function loDeDespuesDelProducto(tx: Tx, inventoryId: string, contadoEn: Date): Promise<LoDeDespues> {
  const rows = await tx.$queryRaw<Array<{ despues: unknown; movimientos: unknown }>>`
    SELECT COALESCE(SUM(${CAMBIO}), 0)::text AS despues, COUNT(*)::int AS movimientos
      FROM "InventoryMovement" m
      LEFT JOIN "InventoryPostingLine" pl ON pl.id = m."postingLineId"
      LEFT JOIN "InventoryPosting" p ON p.id = pl."postingId"
      ${PAGO_DE_LA_VENTA}
      LEFT JOIN "InventoryWasteReport" w ON w.id = m."wasteReportId"
     WHERE m."inventoryId" = ${inventoryId}
       AND ${NO_ES_OTRO_CONTEO}
       AND m."createdAt" > ${utcTs(contadoEn)}
       AND ${HORA_EFECTIVA} > ${utcTs(contadoEn)}`
  return leer(rows)
}

/** Igual que {@link loDeDespuesDelProducto}, para un INSUMO (con el `RawMaterial` ya bloqueado). */
export async function loDeDespuesDelInsumo(tx: Tx, venueId: string, rawMaterialId: string, contadoEn: Date): Promise<LoDeDespues> {
  const rows = await tx.$queryRaw<Array<{ despues: unknown; movimientos: unknown }>>`
    SELECT COALESCE(SUM(${CAMBIO}), 0)::text AS despues, COUNT(*)::int AS movimientos
      FROM "RawMaterialMovement" m
      LEFT JOIN "InventoryPostingLine" pl ON pl.id = m."postingLineId"
      LEFT JOIN "InventoryPosting" p ON p.id = pl."postingId"
      ${PAGO_DE_LA_VENTA}
      LEFT JOIN "InventoryWasteReport" w ON w.id = m."wasteReportId"
     WHERE m."rawMaterialId" = ${rawMaterialId}
       AND m."venueId" = ${venueId}
       AND ${NO_ES_OTRO_CONTEO}
       AND m."createdAt" > ${utcTs(contadoEn)}
       AND ${HORA_EFECTIVA} > ${utcTs(contadoEn)}`
  return leer(rows)
}
