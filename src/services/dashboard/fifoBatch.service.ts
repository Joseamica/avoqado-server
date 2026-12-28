import { Prisma, BatchStatus, RawMaterialMovementType, Unit } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import AppError from '../../errors/AppError'
import { Decimal } from '@prisma/client/runtime/library'
import { logAction } from './activity-log.service'
import { areUnitsCompatible, convertUnit } from '../../utils/unitConversion'
import { withDeadlockRetry, withSerializableRetry } from '../../utils/serializableRetry'
import { retry, shouldRetryDbConnectionError } from '../../utils/retry'
import { assertPostingFence, PostingFence } from '../inventory/postingFence'
import { COSTO_POR_UNIDAD_MAXIMO, DECIMALES_DEL_COSTO_POR_UNIDAD } from '../inventory/decimalesDelCosto'
import { corregirAlPagarDeudaEnTx, entraSinPrecio, leFaltaPrecio, sumarFaltanteEnTx, valerLoAnotadoEnTx } from '../inventory/deudaConValor'
import { centavos, importeInicial, proporcion, repartirEntrada, tomarDelLote } from '../inventory/importeDelLote'
import { modoDeLotesEnTx } from '../inventory/modoDeLotes'
import { TOPE_DEL_IMPORTE_A_CENTAVOS } from '../inventory/precisionDelInventario'
import { formatMoney } from '../shared/receiptLayout/format'
import logger from '../../config/logger'
import type { Revisar } from '../../utils/ensayar'

/** Un insumo que ya no está en el negocio (borrado, archivado o de otra sucursal). Se lee en el panel y en el POS. */
export const INSUMO_NO_ENCONTRADO = 'No se encontró este insumo: pudo borrarse o archivarse. Actualiza la pantalla.'

/**
 * 🔴 INSUMO EN NEGATIVO (D14, hz:ddfcd1d0:D14; founder, 2-dic: «Sí, que reste»).
 *
 * Una venta por receta (línea de receta, sustitución o extra ADDITION) resta sus gramos SIEMPRE, aunque el sistema no tenga
 * lotes que alcancen: lo que los lotes cubren sale de ellos y lo que falta sale con UN movimiento sin lote, y el saldo
 * (`currentStock`) queda en negativo. Mismo criterio que el 12-ago para productos por pieza (`deductSimpleStock`, Square-parity):
 * una venta cobrada es un hecho y el negativo es la señal de descuadre. Sólo la venta lo prende (`faltanteEnNegativo`), y
 * «Deshacer producción» (founder, 7-dic: quita lo producido aunque ya se haya vendido); merma, ajuste manual y conteo siguen sin
 * poder crear negativos.
 *
 * El negativo es una DEUDA de insumo: lo que entra después (compra, ajuste, conteo, traslado, re-recepción, lote liberado de
 * cuarentena, reversa de una venta) la paga primero, y sólo lo que sobra queda disponible en el lote. Así el invariante es:
 *
 *     max(currentStock, 0) === Σ remainingQuantity de los lotes ACTIVE
 *
 * (con saldo negativo no hay ningún lote con existencia, y la siguiente venta toma del lote correcto). La salida ya quedó
 * registrada en la venta, así que pagar la deuda NO escribe otro movimiento: el lote nace (o crece) con menos `remainingQuantity`
 * que lo que entró, con `initialQuantity` intacto, y el saldo lo sube quien llama, como siempre.
 */
export function pagarDeudaAlEntrar(
  saldoAntes: Prisma.Decimal | number,
  entrante: Prisma.Decimal | number,
): { pagado: Decimal; quedaEnLote: Decimal; agotado: boolean } {
  const saldo = new Decimal(saldoAntes)
  const entra = Decimal.max(new Decimal(entrante), 0)
  const deuda = saldo.lessThan(0) ? saldo.neg() : new Decimal(0)
  const pagado = Decimal.min(deuda, entra)
  const quedaEnLote = entra.sub(pagado)
  return { pagado, quedaEnLote, agotado: quedaEnLote.lessThanOrEqualTo(0) }
}

/**
 * El costo del insumo después de una ENTRADA con costo (compra o traslado): una sola regla para las dos (hz:a66e7173:D10). Es el
 * promedio ponderado de lo que hay (el AVCO de Odoo): lo que había, a su costo, más `valorQueQueda` (lo que entró y no se fue a
 * pagar una deuda, a su costo), entre el saldo nuevo. Un saldo negativo antes de entrar no tiene valor: lo que lo cubrió ya salió
 * en una venta (sin esto, −2 a $10 + 3 a $4 daba −$8). Sin saldo positivo después: con deuda, se queda el de antes; sin deuda
 * (todo entró a un lote retenido, D2), `costoDeLoQueLlega`, para no valuar en $0 lo retenido al liberarlo (Codex r1 y r2 de D2).
 */
export function costoPromedioAlEntrar(
  saldoAntes: Prisma.Decimal | number,
  costoAntes: Prisma.Decimal | number,
  valorQueQueda: Prisma.Decimal | number,
  saldoDespues: Prisma.Decimal | number,
  costoDeLoQueLlega: Prisma.Decimal | number,
): Decimal {
  const antes = new Decimal(saldoAntes)
  const despues = new Decimal(saldoDespues)
  const habia = Decimal.max(antes, 0)
  // Lo que había sin costo ($0: regalo o costo nunca capturado) no entra al promedio, igual que una compra a $0: el costo sale
  // sólo de lo que llegó (decisión del founder, 5-dic).
  const sinCosto = costoAntes == null || !new Decimal(costoAntes).greaterThan(0)
  if (despues.greaterThan(0)) {
    if (!sinCosto) return habia.mul(costoAntes).add(valorQueQueda).div(despues)
    const llego = despues.sub(habia)
    return llego.greaterThan(0) ? new Decimal(valorQueQueda).div(llego) : new Decimal(costoDeLoQueLlega)
  }
  return antes.lessThan(0) && !sinCosto ? new Decimal(costoAntes) : new Decimal(costoDeLoQueLlega)
}

/**
 * El precio de un renglón de compra por unidad del insumo (hz:a66e7173:D10): con presentación, precio ÷ factor (el factor ya está
 * en la unidad del insumo); en otra unidad, precio ÷ cuánto insumo trae una unidad de compra. Es una conversión del PRECIO, sin
 * pasar por cantidades redondeadas, así que los dos caminos de recepción dan el mismo número (Codex r1 #2 y r2 #2).
 * `null` si la conversión no da un factor positivo (°F → °C): un costo así no se escribe (Codex r2 #6).
 */
export function costoDeCompraPorUnidadDelInsumo(
  renglon: { unit: Unit; unitPrice: Prisma.Decimal; presentationFactor: Prisma.Decimal | null },
  unidadDelInsumo: Unit,
): Decimal | null {
  const precio = new Decimal(renglon.unitPrice)
  // Sólo una conversión que multiplica tiene costo por unidad: °C → °F suma 32 y el factor de 1 °C no sirve para 100 (Codex D1 código r13 #2).
  if (!renglon.presentationFactor && renglon.unit !== unidadDelInsumo && !convertUnit(0, renglon.unit, unidadDelInsumo).isZero())
    return null
  const factor = renglon.presentationFactor
    ? new Decimal(renglon.presentationFactor)
    : renglon.unit === unidadDelInsumo
      ? new Decimal(1)
      : new Decimal(convertUnit(1, renglon.unit, unidadDelInsumo))
  return factor.isFinite() && factor.greaterThan(0) ? precio.div(factor) : null
}

/**
 * Los tres costos que escribe una entrada de compra (hz:b269897f:D1, r3 #6 y #7): el del lote (`StockBatch.costPerUnit`), el del
 * movimiento (`costImpact`) y el de compra por unidad del insumo (`costoDeCompra`, que mueve el costo del insumo). Una sola cuenta
 * para el escritor (`applyItemReceiveStatusInTx`) y para «Revisar» de la factura XML: lo que pasa la revisión no truena al confirmar.
 * `entraEnUnidadDeCompra` y `entraEnUnidadDelInsumo` son lo que entra ahora, en cada unidad (el delta del escritor).
 */
export function costosDeLaEntrada(
  renglon: { unit: Unit; unitPrice: Prisma.Decimal; presentationFactor: Prisma.Decimal | null },
  unidadDelInsumo: Unit,
  entraEnUnidadDeCompra: Prisma.Decimal,
  entraEnUnidadDelInsumo: Prisma.Decimal,
): { costoDelLote: Decimal; costImpact: Decimal; costoDeCompra: Decimal | null } {
  // Precio por unidad de compra → por unidad del insumo. Con presentación el precio es POR CAJA y `unit` ya es la del insumo, así
  // que la comparación de unidades sola no basta: una caja de $360 quedaría a $360 el kilo en vez de $30.
  const costoDelLote =
    renglon.presentationFactor || renglon.unit !== unidadDelInsumo
      ? new Decimal(renglon.unitPrice).mul(entraEnUnidadDeCompra).div(entraEnUnidadDelInsumo)
      : new Decimal(renglon.unitPrice)
  return {
    costoDelLote,
    costImpact: costoDelLote.mul(entraEnUnidadDelInsumo),
    costoDeCompra: costoDeCompraPorUnidadDelInsumo(renglon, unidadDelInsumo),
  }
}

/**
 * Lo que una compra recibida le hace al costo del insumo (hz:a66e7173:D10), para que quien la recibe lo escriba en el MISMO
 * `update` que sube el saldo. Se llama ANTES de subir el saldo y con el insumo bloqueado (lo relee aquí `FOR UPDATE`).
 *  - El costo nuevo es `costoPromedioAlEntrar` sobre el costo VIGENTE (`costPerUnit`, el que leen recetas, valuación y
 *    DASHBOARD), la misma regla del traslado, y se escribe en `costPerUnit` y en `avgCostPerUnit`. Nunca parte del
 *    `avgCostPerUnit` guardado: en producción hay insumos con ese campo descompuesto (medido el 5-dic), y así se corrige solo.
 *  - El último precio de compra no se pierde: queda en el renglón de la orden y en el lote.
 *  - Una compra a $0 (regalo del proveedor o precio sin capturar) sube la existencia pero no cambia el costo.
 *  - Un insumo «Lo hacemos aquí» (hz:ddfcd1d0:D4) tampoco cambia: su costo va en la receta del producto que lo vende.
 * Bajar lo recibido (Dañado, No recibido, recibir menos) NO lo llama: como en Odoo, una devolución al proveedor no recalcula el
 * costo.
 */
export async function costoAlRecibirCompraEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  rawMaterialId: string,
  entranteEnUnidadDelInsumo: Prisma.Decimal,
  costoPorUnidadDelInsumo: Prisma.Decimal,
): Promise<{ costPerUnit?: Decimal; avgCostPerUnit?: Decimal }> {
  const costoReal = new Decimal(costoPorUnidadDelInsumo)
  if (!costoReal.greaterThan(0)) return {}
  const filas = await tx.$queryRaw<Array<{ currentStock: Prisma.Decimal; costPerUnit: Prisma.Decimal; producedInHouse?: boolean }>>`
    SELECT "currentStock", "costPerUnit", "producedInHouse"
    FROM "RawMaterial"
    WHERE id = ${rawMaterialId} AND "venueId" = ${venueId}
    FOR UPDATE
  `
  const fila = filas?.[0]
  // «Lo hacemos aquí» (hz:ddfcd1d0:D4, Codex r4 #2): su costo lo pone el dueño; la compra se queda con el suyo en su lote.
  if (!fila || fila.producedInHouse) return {}
  // Lo que entra, con los 3 decimales del saldo: así queda en la base (Codex r1 #3). Si ahí es 0, no entró nada (r2 #5).
  const entrante = new Decimal(entranteEnUnidadDelInsumo).toDecimalPlaces(3)
  if (!entrante.greaterThan(0)) return {}
  const saldo = new Decimal(fila.currentStock)
  const { quedaEnLote } = pagarDeudaAlEntrar(saldo, entrante)
  // Se redondea UNA vez, al final, a los decimales de la columna (8 desde hz:ca369b5a:D1).
  const costo = costoPromedioAlEntrar(saldo, fila.costPerUnit, quedaEnLote.mul(costoReal), saldo.add(entrante), costoReal).toDecimalPlaces(
    DECIMALES_DEL_COSTO_POR_UNIDAD,
  )
  // Un costo que en la columna es 0 no se puede guardar, y una compra PAGADA no es un regalo: no se toca (Codex r1 #4).
  if (!costo.greaterThan(0)) return {}
  return { costPerUnit: costo, avgCostPerUnit: costo }
}

/**
 * El saldo del insumo bajo candado de fila (`SELECT … FOR UPDATE`) dentro de la transacción de quien llama, para decidir
 * cuánto paga una entrada (`pagarDeudaAlEntrar`) con el saldo de verdad y ANTES de que quien llama lo suba. Sólo toma el
 * candado del insumo: quien entra no bloquea lotes existentes, así que no arma un ciclo con la venta (que bloquea lotes
 * con NOWAIT y luego actualiza el insumo). Además serializa dos entradas del mismo insumo, que antes podían calcular el
 * mismo número de lote y chocar en el UNIQUE.
 */
export async function leerSaldoConCandado(tx: Prisma.TransactionClient, venueId: string, rawMaterialId: string): Promise<Decimal | null> {
  const filas = await tx.$queryRaw<Array<{ currentStock: Prisma.Decimal | string | number }>>`
    SELECT "currentStock"
    FROM "RawMaterial"
    WHERE id = ${rawMaterialId} AND "venueId" = ${venueId}
    FOR UPDATE
  `
  return filas.length > 0 ? new Decimal(filas[0].currentStock) : null
}

/** El candado de `bloquearLotesSinEsperar`, con el 55P03 tal cual: para una transacción que se repite sola ante un lote ocupado. */
export async function tomarLotesSinEsperar(tx: Prisma.TransactionClient, venueId: string, batchIds: string[]): Promise<void> {
  if (batchIds.length === 0) return
  await tx.$queryRaw`
    SELECT id FROM "StockBatch"
    WHERE id IN (${Prisma.join([...batchIds].sort())}) AND "venueId" = ${venueId}
    ORDER BY id
    FOR NO KEY UPDATE NOWAIT
  `
}

/**
 * Regla de candados del inventario para quien toca lotes YA EXISTENTES fuera de la venta (Codex D14 r4 #1): primero el insumo
 * (`leerSaldoConCandado`, que puede esperar porque todavía no tiene nada tomado) y DESPUÉS los lotes, sin esperar. La venta va
 * al revés (lotes NOWAIT → insumo); quien espera un lote con el insumo ya tomado arma el ciclo (40P01). Con NOWAIT, un lote
 * ocupado contesta 409 «intenta de nuevo» al instante y la transacción suelta el insumo. `FOR NO KEY UPDATE` y no `FOR UPDATE`:
 * no choca con la llave foránea del movimiento de una reversa (el `FOR KEY SHARE` de Codex D14 r3 #1).
 */
export async function bloquearLotesSinEsperar(tx: Prisma.TransactionClient, venueId: string, batchIds: string[]): Promise<void> {
  try {
    await tomarLotesSinEsperar(tx, venueId, batchIds)
  } catch (error) {
    const texto = error instanceof Error ? error.message : String(error)
    const codigo = (error as { meta?: { code?: unknown } } | null)?.meta?.code
    if (codigo === '55P03' || /55P03|could not obtain lock/i.test(texto)) {
      throw new AppError('Ese lote se está usando en este momento (por ejemplo, en una venta). Intenta de nuevo.', 409)
    }
    throw error
  }
}

/** Lo que valía en venta, lo que vale ahora, y si algo conservó su precio (comprado con orden, traído de otra sucursal o retenido). */
export type CorreccionDeLoQueHay = { before: number; after: number; keptOwnPrice: boolean }

/**
 * Al corregir el costo de un insumo, lo que ya tiene pasa a valer el costo nuevo (hz:bda06625:D1; founder, 22-dic: «que se corrija
 * solo»): sin esto las ventas siguen sacando de los lotes el costo mal capturado. Conservan su importe lo que entró con orden de compra
 * o por traslado (trae su propio precio) y lo retenido o caducado (fuera de venta). `StockBatch.costPerUnit` no cambia: es el costo con
 * que entró y lo leen los reportes de lo ya vendido.
 *
 * Quien llama ya tiene la fila del insumo tomada: nadie agrega lotes mientras tanto, y los lotes se toman después, sin esperar. Va al
 * final de su transacción, para soltarlos cuanto antes. Cada importe que cambia deja un movimiento de cantidad 0 con la diferencia: el
 * importe de un lote en venta es la suma de sus movimientos (I1). Apagados los lotes con importe, no hace nada.
 */
export async function corregirLoQueHayEnTx(
  tx: Prisma.TransactionClient,
  insumo: { id: string; venueId: string; costPerUnit: Decimal; currentStock: Decimal; unit: Unit },
  staffId?: string,
): Promise<CorreccionDeLoQueHay | undefined> {
  if (!(await modoDeLotesEnTx(tx)).prendido) return undefined
  type Lote = {
    id: string
    remainingQuantity: Decimal
    costPerUnit: Decimal
    remainingValue: Decimal | null
    priceMissing: boolean | null
    /**
     * Lo que salió en ventas sin cancelar, con lo que de verdad valía: si se cancelan, vuelve a este lote (`reverseSalePosting`).
     * ponytail: una devolución parcial ya repuesta se cuenta de más; sólo estorba cerca del millón. Restarla si llega a pasar.
     */
    puedeRegresar: Decimal
    conservaSuPrecio: boolean
    enVenta: boolean
  }
  const leer = () => tx.$queryRaw<Lote[]>`
    SELECT b.id, b."remainingQuantity", b."costPerUnit", b."remainingValue", b."priceMissing",
           COALESCE((SELECT -SUM(m."costImpact") FROM "RawMaterialMovement" m
             JOIN "InventoryPostingLine" l ON l.id = m."postingLineId" JOIN "InventoryPosting" v ON v.id = l."postingId"
             WHERE m."batchId" = b.id AND m.quantity < 0 AND NOT EXISTS (SELECT 1 FROM "InventoryPosting" c
               WHERE c."venueId" = v."venueId" AND c."sourceKind" = 'ORDER' AND c."sourceId" = v."orderId"
                 AND c."effectKind" = 'CANCELLATION')), 0) AS "puedeRegresar",
           b.status = 'ACTIVE' AS "enVenta",
           (b.status <> 'ACTIVE' OR b."purchaseOrderItemId" IS NOT NULL
             OR EXISTS (SELECT 1 FROM "InterVenueTransferAllocation" a WHERE a."destinationBatchId" = b.id)) AS "conservaSuPrecio"
    FROM "StockBatch" b
    WHERE b."rawMaterialId" = ${insumo.id} AND b."venueId" = ${insumo.venueId}
      AND b.status IN ('ACTIVE', 'QUARANTINED') AND b."remainingQuantity" > 0
    ORDER BY b."receivedDate" ASC, b.id ASC
  `
  const candidatos = (await leer()).filter(l => !l.conservaSuPrecio)
  await bloquearLotesSinEsperar(
    tx,
    insumo.venueId,
    candidatos.map(l => l.id),
  )
  const lotes = await leer()
  if (lotes.length === 0) return undefined

  let before = new Decimal(0)
  let after = new Decimal(0)
  for (const lote of lotes) {
    const valia = lote.remainingValue ?? importeInicial(lote, [])
    if (lote.enVenta) before = before.add(valia)
    if (lote.conservaSuPrecio) {
      if (lote.enVenta) after = after.add(valia)
      continue
    }
    const vale = centavos(new Decimal(lote.remainingQuantity).mul(insumo.costPerUnit))
    // Con lo que puede regresarle: si esas ventas se cancelan, el lote entero tiene que poder salir después.
    if (vale.add(lote.puedeRegresar).greaterThanOrEqualTo(TOPE_DEL_IMPORTE_A_CENTAVOS)) {
      throw new AppError(
        'Con ese costo, lo que tienes de este ingrediente pasa de $999,999.99. Revisa el costo: puede tener ceros de más.',
        400,
      )
    }
    after = after.add(vale)
    // Con costo ya trae precio, aunque el redondeo lo deje en $0.00. Borrar el costo se lo quita a lo que lo traía; lo que ya valía $0 se
    // queda como estaba: lo que regresó de una venta en $0 vale eso (`leFaltaPrecio`; código r6 #1).
    const priceMissing = insumo.costPerUnit.isZero() ? (valia.isZero() ? lote.priceMissing : true) : false
    if (vale.equals(valia) && lote.remainingValue !== null && lote.priceMissing === priceMissing) continue
    await tx.stockBatch.update({ where: { id: lote.id }, data: { remainingValue: vale, priceMissing } })
    if (vale.equals(valia)) continue
    await tx.rawMaterialMovement.create({
      data: {
        rawMaterialId: insumo.id,
        venueId: insumo.venueId,
        batchId: lote.id,
        type: RawMaterialMovementType.ADJUSTMENT,
        quantity: 0,
        unit: insumo.unit,
        previousStock: insumo.currentStock,
        newStock: insumo.currentStock,
        costImpact: vale.sub(valia),
        // El DASHBOARD traduce esta razón por su forma (`movementReason.ts`): si cambia aquí, cambia allá.
        reason: `Corrección de costo: lo que había valía ${enPesos(valia)} y ahora vale ${enPesos(vale)}`,
        createdBy: staffId,
      },
    })
  }
  return { before: before.toNumber(), after: after.toNumber(), keptOwnPrice: lotes.some(l => l.conservaSuPrecio) }
}

const enPesos = (importe: Decimal) => formatMoney(importe.mul(100).toNumber())

/** `RawMaterialMovement.costImpact` es numeric(10,4): un costo que no cabe ahí tumbaría la venta entera al escribirlo. */
const COSTO_MAXIMO_DE_UN_MOVIMIENTO = new Decimal('999999.9999')

/**
 * El costo de un movimiento sin lote: con los lotes con importe prendidos va en centavos, como todo lo que sale de un lote (R1), para
 * que el costo de ventas sume centavos exactos; apagado, a 4 decimales como la columna, igual que hoy (hz:77bc0e80:D41).
 */
function redondearCosto(x: Decimal, prendido: boolean): Decimal {
  return prendido ? centavos(x) : x.toDecimalPlaces(4)
}

/**
 * Costo del faltante de una venta (lo que se restó sin lote): al costo vigente del insumo, redondeado a 4 decimales como la
 * columna. `null` (costo desconocido) cuando el insumo no tiene costo válido: un 0 diría «se consumió gratis» y bajaría el
 * costo de la venta en el reporte de margen; `null` es lo mismo que ya escribe la merma «sin lotes». También `null` si no
 * cabe en la columna: el costo nunca puede impedir que la venta reste.
 */
function costoDelFaltante(faltante: Decimal, costPerUnit: Prisma.Decimal | null | undefined, prendido: boolean): Decimal | null {
  const costo = new Decimal(costPerUnit ?? 0)
  if (!costo.isFinite() || costo.lessThanOrEqualTo(0)) return null
  const impacto = redondearCosto(faltante.mul(costo), prendido)
  if (impacto.greaterThan(COSTO_MAXIMO_DE_UN_MOVIMIENTO)) {
    // No cabe en la columna y no puede tumbar la venta (con lote, el mismo monto ya truena hoy). Queda a la vista aquí: ese
    // costo no llega al costo de ventas (`cogs.service`) hasta que alguien lo concilie.
    logger.error('🚨 [Inventario] Costo del faltante fuera de rango: el movimiento sin lote se guarda sin costo', {
      faltante: faltante.toString(),
      costoUnitario: costo.toString(),
      costo: impacto.toString(),
    })
    return null
  }
  return impacto.neg()
}

/**
 * D14: el movimiento SIN lote de lo que una venta restó sin existencia (el faltante), encadenado a `previousStock`
 * (`newStock = previousStock − faltante`). Lo escriben el FIFO de la venta y la liquidación de los vales por área, para que
 * el faltante salga igual por cualquier camino. Quien llama sube/baja `currentStock`.
 */
export async function escribirFaltanteSinLote(
  tx: Prisma.TransactionClient,
  args: {
    venueId: string
    rawMaterialId: string
    unit: Unit
    costPerUnit: Prisma.Decimal | null | undefined
    /** Si viene, es el costo del movimiento tal cual (lo calcula quien llama); si no, el faltante al costo de hoy. */
    costoExacto?: Decimal
    /** El interruptor de los lotes con importe, leído UNA vez por quien abrió la operación: prendido, el costo va en centavos. */
    prendido: boolean
    faltante: Decimal
    previousStock: Prisma.Decimal
    type: RawMaterialMovementType
    reason?: string
    reference?: string
    createdBy?: string
    postingLineId?: string
    wasteReportId?: string
    createdAt?: Date
  },
) {
  const costImpact = args.costoExacto ?? costoDelFaltante(args.faltante, args.costPerUnit, args.prendido)
  // hz:77bc0e80:D41: lo que se debe guarda su costo provisional, para corregirlo cuando se reponga.
  if (args.prendido) {
    await sumarFaltanteEnTx(tx, {
      rawMaterialId: args.rawMaterialId,
      saldoAntes: args.previousStock,
      faltante: args.faltante,
      costo: costImpact?.neg() ?? null,
    })
  }
  return tx.rawMaterialMovement.create({
    data: {
      rawMaterialId: args.rawMaterialId,
      venueId: args.venueId,
      batchId: null,
      type: args.type,
      quantity: args.faltante.neg(),
      unit: args.unit,
      previousStock: args.previousStock,
      newStock: new Decimal(args.previousStock).sub(args.faltante),
      costImpact,
      reason: args.reason,
      reference: args.reference,
      createdBy: args.createdBy,
      postingLineId: args.postingLineId ?? null,
      wasteReportId: args.wasteReportId,
      createdAt: args.createdAt,
    },
    include: { batch: { select: { batchNumber: true } } },
  })
}

/**
 * Generate unique batch number for a raw material
 * Format: BATCH-YYYYMMDD-XXX
 */
async function generateBatchNumber(venueId: string, rawMaterialId: string, client: Prisma.TransactionClient = prisma): Promise<string> {
  const today = new Date()
  const datePrefix = `BATCH-${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`

  const lastBatch = await client.stockBatch.findFirst({
    where: {
      venueId,
      rawMaterialId,
      batchNumber: {
        startsWith: datePrefix,
      },
    },
    orderBy: {
      batchNumber: 'desc',
    },
  })

  if (!lastBatch) {
    return `${datePrefix}-001`
  }

  const batchNumberParts = lastBatch.batchNumber.split('-')
  const lastSequence = Number.parseInt(batchNumberParts[batchNumberParts.length - 1] ?? '0', 10)
  const nextSequence = String(lastSequence + 1).padStart(3, '0')
  return `${datePrefix}-${nextSequence}`
}

type DatosDeLote = {
  purchaseOrderItemId?: string
  quantity: number
  unit: Unit
  costPerUnit: number
  receivedDate: Date
  expirationDate?: Date
  /**
   * Lotes con importe (hz:77bc0e80:D41, R2): lo que vale TODO lo que entra, en centavos. Obligatorio con el interruptor prendido
   * (quien llama lo lee una vez y sólo entonces lo pasa); apagado no se lee y el lote nace nulo, como hoy.
   */
  importe?: Decimal
  /** Lo que entra es el regreso de una venta: si salió en $0, vale $0 y también corrige lo que se debía (hz:77bc0e80:D41). */
  esRegreso?: boolean
  /**
   * El interruptor que leyó quien llama al EMPEZAR la operación (UNA lectura, como T3), también `false`. Obligatorio: si
   * `crearLoteEnTx` volviera a leerlo, una operación que empezó apagada y ve el interruptor recién prendido pediría un importe
   * que nunca calculó y se desharía entera.
   */
  prendido: boolean
}

/** `createStockBatch` puede ser donde EMPIEZA la operación (sin `prendido`): ahí se lee el interruptor una vez. */
type DatosDeEntrada = Omit<DatosDeLote, 'prendido'> & { prendido?: boolean }

/**
 * Prendido: el importe de un lote que nace (R2) y el costo por unidad que MUESTRA. `pagado` es lo que `pagarDeudaAlEntrar` mandó a la
 * deuda: se lleva su parte del importe (`valorPagado`) y el lote guarda el resto. El costo mostrado es `I ÷ Q` a los decimales de
 * D1; si no cabe en la columna, el costo vigente del insumo: el importe manda y un regreso o una reversa nunca dan 400 por lo que
 * sólo se muestra (Codex plan r1 #11). Ninguna salida de un lote con importe usa ese costo.
 */
export function importeAlNacer(importe: Decimal | undefined, cantidad: Decimal, pagado: Decimal, costoVigente: Prisma.Decimal) {
  // Error de quien llama, no del usuario: prendido, todo escritor que crea un lote sabe cuánto vale lo que entra.
  if (importe === undefined) throw new Error('Lotes con importe: crear un lote prendido exige su importe')
  if (!importe.isFinite() || importe.isNegative()) throw new Error(`Lotes con importe: importe inválido (${importe.toString()})`)
  // El 400 de una cantidad 0 con importe va antes, en el borde (T6); aquí sólo se evita dividir entre cero.
  if (cantidad.isZero() && importe.greaterThan(0)) throw new Error(`Lotes con importe: cantidad 0 con importe ${importe.toFixed(2)}`)
  const { valorPagado, valorDelLote } = repartirEntrada(importe, cantidad, pagado)
  const porUnidad = cantidad.isZero() ? null : importe.div(cantidad).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD, Decimal.ROUND_HALF_UP)
  const costPerUnit = porUnidad === null || porUnidad.greaterThan(COSTO_POR_UNIDAD_MAXIMO) ? new Decimal(costoVigente) : porUnidad
  return { importe, valorPagado, remainingValue: valorDelLote, costPerUnit }
}

/**
 * Create a new stock batch (typically when receiving a purchase order)
 */
export async function createStockBatch(
  venueId: string,
  rawMaterialId: string,
  data: DatosDeEntrada,
  staffId?: string,
  // Optional transaction client so callers can create the batch atomically with
  // the currentStock update + movement (see rawMaterial.service adjustStock).
  // Defaults to the module prisma client, so existing non-transactional callers
  // (createRawMaterial, purchaseOrder receiving) are unaffected.
  client: Prisma.TransactionClient = prisma,
  // When running inside an external transaction, skip the internal fire-and-forget
  // audit so a rolled-back batch never leaves a phantom STOCK_BATCH_CREATED log;
  // the caller logs it after commit instead.
  opts?: { skipAudit?: boolean },
): Promise<any> {
  // Quien ya leyó el interruptor lo pasa; si no (una carga o una prueba que empieza aquí), ésta es la única lectura.
  const prendido = data.prendido ?? (await modoDeLotesEnTx(client)).prendido
  const batch = await crearLoteEnTx(venueId, rawMaterialId, { ...data, prendido }, client)

  if (!opts?.skipAudit) {
    void logAction({
      staffId,
      venueId,
      action: 'STOCK_BATCH_CREATED',
      entity: 'StockBatch',
      entityId: batch.id,
      data: { batchNumber: batch.batchNumber, rawMaterialId, quantity: data.quantity, costPerUnit: data.costPerUnit },
    })
  }

  return batch
}

/** El mismo aviso en toda recepción de compra a un insumo borrado (el botón del panel se llama «No se tramitará»). */
export const insumoBorradoNoSeRecibe = (nombre: string) =>
  new AppError(`No se puede recibir: «${nombre}» se borró del inventario. Márcalo «No se tramitará» o quítalo de la orden.`, 409)

/**
 * El lote, sin bitácora: para un cuerpo que repite el bloqueo mutuo (`withDeadlockRetry`), que no puede llamar a la bitácora
 * (hz:a66e7173:D1). Quien llama escribe su registro tras confirmar, si lo necesita.
 */
export async function crearLoteEnTx(venueId: string, rawMaterialId: string, data: DatosDeLote, client: Prisma.TransactionClient) {
  // Verify raw material exists
  const rawMaterial = await client.rawMaterial.findFirst({
    where: {
      id: rawMaterialId,
      venueId,
    },
  })

  if (!rawMaterial) {
    throw new AppError(INSUMO_NO_ENCONTRADO, 404)
  }

  // INVARIANT: every batch is stored in the raw material's unit. Callers may
  // pass the inbound delivery in any compatible unit (a 1 KG bag for a raw
  // material kept in GRAM), but the batch row — and therefore costPerUnit —
  // is always normalized. This guarantees deductStockFIFO and
  // RawMaterial.currentStock stay consistent. Incompatible units (mass vs
  // volume) are rejected loudly rather than silently corrupting stock.
  if (data.unit !== rawMaterial.unit && !areUnitsCompatible(data.unit, rawMaterial.unit)) {
    throw new AppError(
      `Cannot create batch: unit ${data.unit} is incompatible with raw material "${rawMaterial.name}" stored in ${rawMaterial.unit}`,
      400,
    )
  }
  const normalizedQuantity = convertUnit(data.quantity, data.unit, rawMaterial.unit)
  // costPerUnit must be expressed per-rawMaterial-unit too, otherwise FIFO
  // cost tracking inverts. If the caller said "$10 per KG" but RM is GRAM,
  // we convert to "$0.01 per GRAM".
  const normalizedCostPerUnit =
    data.unit === rawMaterial.unit
      ? new Decimal(data.costPerUnit)
      : new Decimal(data.costPerUnit).mul(new Decimal(data.quantity)).div(normalizedQuantity)

  // D14: con el saldo en negativo (ventas que restaron sin lote), lo que entra paga primero esa deuda. El saldo se lee bajo
  // candado y ANTES de que quien llama lo suba (todos suben `currentStock` después de crear el lote); ver `pagarDeudaAlEntrar`.
  const saldoAntes = (await leerSaldoConCandado(client, venueId, rawMaterialId)) ?? rawMaterial.currentStock
  // hz:e178c47d:D1 (Codex r1 #1): una COMPRA no entra a un insumo borrado (el saldo y su costo quedarían donde ya no se ve). Se relee
  // con el insumo ya bloqueado: un borrado en curso ya terminó o espera. Lo que no es compra (conteo, producción, regreso) no cambia.
  if (data.purchaseOrderItemId) {
    const vigente = await client.rawMaterial.findFirst({ where: { id: rawMaterialId, venueId }, select: { deletedAt: true } })
    if (vigente?.deletedAt) throw insumoBorradoNoSeRecibe(rawMaterial.name)
  }
  const { pagado, quedaEnLote, agotado } = pagarDeudaAlEntrar(saldoAntes, normalizedQuantity)
  // Lotes con importe (hz:77bc0e80:D41): el MISMO interruptor con que quien llama decidió su importe y su movimiento; aquí no
  // se vuelve a leer. Apagado, nada de esto: el `data` de abajo es el de hoy.
  const { prendido } = data
  const conImporte = prendido ? importeAlNacer(data.importe, new Decimal(normalizedQuantity), pagado, rawMaterial.costPerUnit) : null

  // Generate unique batch number
  const batchNumber = await generateBatchNumber(venueId, rawMaterialId, client)

  // Create batch
  const batch = await client.stockBatch.create({
    data: {
      venueId,
      rawMaterialId,
      purchaseOrderItemId: data.purchaseOrderItemId,
      batchNumber,
      initialQuantity: normalizedQuantity,
      remainingQuantity: quedaEnLote,
      unit: rawMaterial.unit,
      costPerUnit: conImporte ? conImporte.costPerUnit : normalizedCostPerUnit,
      ...(conImporte
        ? { remainingValue: conImporte.remainingValue, priceMissing: entraSinPrecio(conImporte.importe, data.esRegreso) }
        : {}),
      receivedDate: data.receivedDate,
      expirationDate: data.expirationDate,
      // Si todo lo que entró se fue a pagar la deuda, el lote nace agotado (sigue siendo el registro de lo que entró).
      status: agotado ? BatchStatus.DEPLETED : BatchStatus.ACTIVE,
      depletedAt: agotado ? new Date() : undefined,
    },
    include: {
      rawMaterial: {
        select: {
          id: true,
          name: true,
          sku: true,
          unit: true,
        },
      },
      purchaseOrderItem: {
        select: {
          id: true,
          purchaseOrder: {
            select: {
              orderNumber: true,
            },
          },
        },
      },
    },
  })

  // hz:77bc0e80:D41: lo que se llevó la deuda, a lo que de verdad costó.
  if (conImporte) {
    await corregirAlPagarDeudaEnTx(client, {
      venueId,
      rawMaterialId,
      unit: rawMaterial.unit,
      saldoAntes,
      pagado,
      importe: conImporte.importe,
      valorPagado: conImporte.valorPagado,
      traePrecio: data.esRegreso,
      lote: batch.id,
      reference: batchNumber,
    })
  }
  return conImporte ? { ...batch, valorPagado: conImporte.valorPagado } : batch
}

/**
 * Type for locked stock batch (row-level locking)
 * Used with PostgreSQL FOR UPDATE to prevent race conditions
 */
export type LockedStockBatch = {
  id: string
  remainingQuantity: Prisma.Decimal
  costPerUnit: Prisma.Decimal
  receivedDate: Date
  batchNumber: string
  unit: string
  /** Sólo con los lotes con importe prendidos (el candado la pide); apagado no se lee. */
  remainingValue?: Prisma.Decimal | null
  priceMissing?: boolean | null
}

/**
 * El importe del lote en el candado, sólo con el interruptor prendido. Va pegado a `unit` en el texto: apagado (`Prisma.empty`) el
 * SQL que sale es, letra por letra, el de hoy (hz:77bc0e80:D41, «Apagado = hoy»).
 */
const importeEnElCandado = (prendido: boolean) => (prendido ? Prisma.sql`, "remainingValue", "priceMissing"` : Prisma.empty)

/**
 * Lock stock batches for FIFO allocation using PostgreSQL row-level locking
 *
 * ⚠️ CRITICAL: This prevents race conditions in concurrent order processing
 *
 * Uses FOR UPDATE NOWAIT to:
 * - Acquire exclusive lock on batch rows
 * - Fail fast if another transaction holds the lock
 * - Prevent double-allocation of same stock
 *
 * Pattern used by: Shopify, Stripe, GitHub for inventory/resource allocation
 *
 * @throws Error if batches are already locked (code 55P03 - lock_not_available)
 */
async function lockBatchesForAllocation(
  tx: Prisma.TransactionClient,
  rawMaterialId: string,
  venueId: string,
  prendido: boolean,
): Promise<LockedStockBatch[]> {
  // venueId en el WHERE: aislamiento multi-tenant a nivel de la función, no
  // solo del caller HTTP — un rawMaterialId ajeno no debe bloquear ni deducir
  // lotes de otro venue.
  return await tx.$queryRaw<LockedStockBatch[]>`
    SELECT
      id,
      "remainingQuantity",
      "costPerUnit",
      "receivedDate",
      "batchNumber",
      unit${importeEnElCandado(prendido)}
    FROM "StockBatch"
    WHERE "rawMaterialId" = ${rawMaterialId}
      AND "venueId" = ${venueId}
      AND status = 'ACTIVE'
      AND "remainingQuantity" > 0
    ORDER BY "receivedDate" ASC, id ASC
    FOR UPDATE NOWAIT
  `
}

export type BatchAllocationOrder = 'FIFO' | 'FEFO'
type DeductedBatchMovement = Prisma.RawMaterialMovementGetPayload<{
  include: { batch: { select: { batchNumber: true } } }
}>

/**
 * Hermana de lockBatchesForAllocation con orden FEFO (primero el lote que vence antes).
 *
 * La merma por caducidad debe consumir el lote que vence primero: si consumiera el más
 * antiguo, el job nocturno de caducidad volvería a descontar el lote que de verdad venció.
 * Los lotes sin fecha de caducidad van al final; el desempate es el mismo de FIFO.
 */
export async function lockBatchesForFEFOAllocation(
  tx: Prisma.TransactionClient,
  rawMaterialId: string,
  venueId: string,
  prendido: boolean,
): Promise<LockedStockBatch[]> {
  return tx.$queryRaw<LockedStockBatch[]>`
    SELECT id, "remainingQuantity", "costPerUnit", "receivedDate", "batchNumber", unit${importeEnElCandado(prendido)}
    FROM "StockBatch"
    WHERE "rawMaterialId" = ${rawMaterialId}
      AND "venueId" = ${venueId}
      AND status = 'ACTIVE'
      AND "remainingQuantity" > 0
    ORDER BY "expirationDate" ASC NULLS LAST, "receivedDate" ASC, id ASC
    FOR UPDATE NOWAIT
  `
}

export function lockWasteBatchesInTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  rawMaterialId: string,
  order: BatchAllocationOrder,
  // Sólo agrega el importe a las columnas del MISMO candado: no cambia qué filas bloquea ni en qué orden.
  prendido: boolean,
): Promise<LockedStockBatch[]> {
  return order === 'FEFO'
    ? lockBatchesForFEFOAllocation(tx, rawMaterialId, venueId, prendido)
    : lockBatchesForAllocation(tx, rawMaterialId, venueId, prendido)
}

/** Lo que sale de un lote: cantidad, su costo (positivo) y lo que le queda (cantidad e importe; el importe, nulo si está apagado). */
export type AsignacionDeLote = {
  batchId: string
  batchNumber: string
  quantityToDeduct: Decimal
  costImpact: Decimal
  remainingAfter: Decimal
  remainingValue: Decimal | null
}

/**
 * Calculate FIFO allocations from a list of batches (pure function)
 *
 * This is a pure calculation function - receives batches, returns allocations.
 * Used internally by both locked and non-locked allocation functions.
 * Reparte en el orden en que recibe los lotes, así que sirve igual para FIFO y FEFO.
 *
 * Cada lote sale con R1 (`tomarDelLote`, hz:77bc0e80:D41): `costImpact` es lo que se lleva (positivo) y `remainingValue` el importe
 * que le queda al lote, que quien escribe guarda. Apagado: `costImpact = q × costo` sin redondear y `remainingValue` nulo (no se
 * escribe la columna), lo de hoy. `prendido` lo lee quien abrió la operación, una sola vez, y lo pasa: nunca se lee aquí.
 */
export function calculateFIFOAllocations(
  batches: Array<{
    id: string
    batchNumber: string
    remainingQuantity: Prisma.Decimal
    costPerUnit: Prisma.Decimal
    remainingValue?: Prisma.Decimal | null
  }>,
  quantityNeeded: number | Prisma.Decimal,
  prendido: boolean,
): {
  allocations: AsignacionDeLote[]
  remainingToAllocate: Decimal
  totalAvailable: Decimal
} {
  const allocations: AsignacionDeLote[] = []

  let remainingToAllocate = new Decimal(quantityNeeded)
  const totalAvailable = batches.reduce((sum, b) => sum.add(b.remainingQuantity), new Decimal(0))

  for (const batch of batches) {
    if (remainingToAllocate.lessThanOrEqualTo(0)) {
      break
    }

    const quantityFromThisBatch = Decimal.min(batch.remainingQuantity, remainingToAllocate)
    const tomado = tomarDelLote(
      { remainingQuantity: batch.remainingQuantity, costPerUnit: batch.costPerUnit, remainingValue: batch.remainingValue ?? null },
      quantityFromThisBatch,
      prendido,
    )

    allocations.push({
      batchId: batch.id,
      batchNumber: batch.batchNumber,
      quantityToDeduct: quantityFromThisBatch,
      costImpact: tomado.costo,
      remainingAfter: tomado.remainingQuantity,
      remainingValue: tomado.remainingValue,
    })

    remainingToAllocate = remainingToAllocate.sub(quantityFromThisBatch)
  }

  return {
    allocations,
    remainingToAllocate,
    totalAvailable,
  }
}

/**
 * Deduct stock from batches using FIFO with row-level locking
 *
 * ✅ WORLD-CLASS PATTERN: Prevents race conditions using PostgreSQL row-level locks
 *
 * How it works:
 * 1. Start transaction with Serializable isolation
 * 2. Lock batch rows with FOR UPDATE NOWAIT (prevents concurrent access)
 * 3. Calculate FIFO allocations from locked batches
 * 4. Update batches and create movement records
 * 5. Commit (or rollback on error) - locks released automatically
 *
 * If another transaction holds locks:
 * - Throws immediately (NOWAIT) with error code 55P03
 * - Retried here via `withSerializableRetry` (see below)
 * - No waiting/blocking = better performance
 *
 * Used by: Shopify, Stripe, GitHub for inventory/resource allocation
 *
 * 🔴 EL REINTENTO VIVE EN QUIEN POSEE LA TRANSACCIÓN — nunca fuera de ella.
 *
 * Bug real (Mindform, 17-18 jul 2026): un cajero tocó "Cobrar" 3 veces en 8s;
 * cada toque corrió su propia pasada de deducción sobre los mismos insumos.
 * Postgres abortó las colisiones con P2034 ("write conflict or a deadlock.
 * Please retry your transaction") y el clasificador de payment.tpv.service las
 * clasificó 'UNKNOWN' → tumbó la orden. Una venta cancelada por un tropiezo de
 * milisegundos.
 *
 * Reintentar sólo es seguro en el nivel que es ATÓMICO: si el intento chocó,
 * Postgres deshizo TODO lo de esa transacción, así que el reintento rehace
 * exactamente lo que no pasó. Hay dos poseedores legítimos:
 *
 *   - deductStockFIFO (aquí): un solo insumo en su propia tx Serializable.
 *   - deductStockForRecipe: la receta COMPLETA en UNA tx Serializable, llamando
 *     a deductStockFIFOInTx por línea. Ahí el reintento de la receta entera es
 *     seguro porque ninguna línea commitea por separado (fase 3, 2026-08-13).
 *
 * Lo que sigue PROHIBIDO es reintentar un nivel que agrupa transacciones YA
 * commiteadas (p. ej. deductInventoryForProduct reintentando producto+modifiers):
 * eso descuenta doble.
 *
 * Sólo se reintentan conflictos TRANSITORIOS (P2034 / 40001 / 55P03). Falta de
 * stock real, insumo de otro venue y "sin lotes activos" siguen fallando en el
 * primer intento — el candado de inventario no se relaja.
 * Cubierto por tests/unit/services/dashboard/fifoBatch.deductRetry.test.ts
 *
 * @throws AppError(400) if insufficient stock
 * @throws ConflictError if the conflict persists after the bounded retries
 */
export async function deductStockFIFO(
  venueId: string,
  rawMaterialId: string,
  quantityToDeduct: number,
  movementType: RawMaterialMovementType,
  metadata: {
    reason?: string
    reference?: string
    createdBy?: string
    postingLineId?: string
    fence?: PostingFence
    /** Sólo la venta (extras ADDITION): lo que los lotes no cubren se resta igual y el saldo queda en negativo (D14). */
    faltanteEnNegativo?: boolean
    /** Lotes con importe: el interruptor que quien llama ya leyó para su operación (T10); sin él, se lee aquí como hoy. */
    prendido?: boolean
    /** El modo con que quien llama revisó lo capturado antes de abrir esta transacción: si ya es otro, no se escribe nada. */
    alRevisar?: boolean
    /** Lo que se revisa antes de escribir, en la misma transacción («¿Es otro?», `esOtroAjuste.ts`): si lanza, no sale nada. */
    antes?: (tx: Prisma.TransactionClient) => Promise<void>
    /** Con todo escrito, en la misma transacción: si lanza, no sale nada. */
    despues?: (tx: Prisma.TransactionClient, movimientos: any[]) => Promise<void>
  },
): Promise<any[]> {
  return await withSerializableRetry(
    async tx => {
      await metadata.antes?.(tx)
      const movimientos = await deductStockFIFOInTx(tx, venueId, rawMaterialId, quantityToDeduct, movementType, metadata)
      await metadata.despues?.(tx, movimientos)
      return movimientos
    },
    {
      // Serializable lo fija withSerializableRetry — no se pasa aquí.
      timeoutMs: 10_000, // 10s max (evita transacciones largas)
      // 3 intentos con backoff 40ms → 80ms = ~120ms extra en el PEOR caso.
      // Presupuesto deliberadamente corto: esto vive en la ruta del cobro, y si
      // la terminal se cansa de esperar el cajero vuelve a picar "Cobrar" — que
      // es justo lo que genera la colisión que estamos resolviendo.
      maxRetries: 3,
      baseDelayMs: 40,
      // Un cruce con otra transacción del mismo insumo (40P01) también se repite, con este mismo lazo (hz:a66e7173:D1).
      reintentarInterbloqueo: true,
      etiqueta: 'deductStockFIFO',
    },
  )
}

/**
 * Core FIFO deduction running against a CALLER-OWNED transaction client.
 *
 * Extraída de deductStockFIFO (fase 3, 2026-08-13) para que deductStockForRecipe
 * pueda deducir TODAS las líneas de una receta dentro de UNA sola transacción
 * Serializable (todo-o-nada). Quien llama es dueño de la transacción y del
 * reintento; esta función no abre ni una ni otro.
 *
 * Reglas para usarla:
 *   - `tx` DEBE ser una transacción Serializable (withSerializableRetry) — el
 *     FOR UPDATE NOWAIT de lockWasteBatchesInTx (el candado de TODA deducción:
 *     ventas, conteos y merma, no sólo merma) lanza 55P03 bajo contención
 *     y el poseedor de la tx debe reintentarla completa.
 *   - No escribas nada ANTES en la misma tx que no pueda reintentarse junto.
 *
 * `metadata.faltanteEnNegativo` (D14, sólo la VENTA: línea de receta, sustitución y extra ADDITION): sin lotes no lanza; lo
 * que los lotes cubren se reparte como siempre y lo que falta se resta con UN movimiento del mismo tipo SIN lote, con
 * `previousStock`/`newStock` encadenados, y el saldo queda en negativo. Ver `pagarDeudaAlEntrar` arriba. Sin la opción
 * (merma, ajuste manual, conteo) todo igual que siempre.
 *
 * @throws AppError(404) raw material not found in this venue
 * @throws AppError(400) no active batches / insufficient stock (sólo sin `faltanteEnNegativo`)
 */
export async function deductStockFIFOInTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  rawMaterialId: string,
  quantityToDeduct: number | Prisma.Decimal,
  movementType: RawMaterialMovementType,
  metadata: {
    reason?: string
    reference?: string
    createdBy?: string
    postingLineId?: string
    wasteReportId?: string
    createdAt?: Date
    /** La cerca del vale (`postingFence.ts`): se revisa aquí, dentro de la tx y en cada reintento de quien la posee. */
    fence?: PostingFence
    /** Sólo la venta y «Deshacer producción»: lo que los lotes no cubren se resta igual, sin lote, y el saldo queda en negativo (D14). */
    faltanteEnNegativo?: boolean
    /** «Deshacer producción» (hz:ddfcd1d0:D4): sale primero de este lote (el que creó la corrida) y luego en el orden de siempre. */
    primeroElLote?: string
    /**
     * «Deshacer producción»: de lo que sale, lo que ya se había usado de la corrida y a cuánto salió. Vuelve a deberse a ESE costo, no al
     * de hoy; exacto, también en $0 (un cero histórico no se vuelve «costo desconocido» que otro lector leería al precio de hoy; Codex
     * r5 #6). Lo que cubre otro lote también sale a ESE costo, y la diferencia queda como ajuste de ese lote: el costo de ventas no se
     * mueve (D41, dirección Z).
     */
    loUsado?: { cantidad: Prisma.Decimal; valor: Prisma.Decimal }
    /**
     * El interruptor de los lotes con importe, si quien llama ya lo leyó para la misma operación (la merma valúa su reporte con el
     * mismo reparto antes de llamar aquí): así el reporte y sus movimientos nunca salen con reglas distintas. Si no viene, se lee aquí.
     */
    prendido?: boolean
    alRevisar?: boolean
  },
  // Con el default, todo llamador que no lo pase conserva el orden FIFO de siempre.
  allocationOrder: BatchAllocationOrder = 'FIFO',
): Promise<DeductedBatchMovement[]> {
  // Cerca del vale PRIMERO: todo RawMaterialMovement con postingLineId (receta y extras) pasa por aquí.
  await assertPostingFence(tx, metadata.fence)

  // 0. El rawMaterial debe pertenecer al venue que deduce — venueId no es
  // decorativo. Sin esto, cualquier caller interno con un rawMaterialId
  // ajeno cruzaba tenants.
  const rawMaterial = await tx.rawMaterial.findFirst({
    where: { id: rawMaterialId, venueId },
  })

  if (!rawMaterial) {
    throw new AppError(`Raw material not found`, 404)
  }

  // 1. Lock batches FIRST (inside transaction) - prevents race conditions. Se bloquean en el orden de siempre (el mismo de la venta)
  // y sólo el reparto pone primero `primeroElLote`.
  // El interruptor de los lotes con importe se lee UNA vez por operación (hz:77bc0e80:D41): candado, reparto, lotes y faltante usan
  // el mismo valor. Un reintento de la tx vuelve a entrar aquí y lo relee, junto con los lotes.
  const prendido = metadata.prendido ?? (await modoDeLotesEnTx(tx, metadata.alRevisar)).prendido
  const bloqueados = await lockWasteBatchesInTx(tx, venueId, rawMaterialId, allocationOrder, prendido)
  const primero = metadata.primeroElLote
  const lockedBatches = primero ? [...bloqueados.filter(b => b.id === primero), ...bloqueados.filter(b => b.id !== primero)] : bloqueados
  const faltanteEnNegativo = metadata.faltanteEnNegativo === true

  if (lockedBatches.length === 0 && !faltanteEnNegativo) {
    throw new AppError(`No active batches available for raw material ${rawMaterialId}`, 400)
  }

  // 2. Calculate FIFO allocations from locked batches
  const result = calculateFIFOAllocations(lockedBatches, quantityToDeduct, prendido)

  if (result.remainingToAllocate.greaterThan(0) && !faltanteEnNegativo) {
    throw new AppError(`Insufficient stock. Needed: ${quantityToDeduct}, Available: ${result.totalAvailable.toNumber()}`, 400)
  }

  const movements: DeductedBatchMovement[] = []
  let cumulativeStock = rawMaterial.currentStock
  let usado = metadata.loUsado

  // 4. Process each allocation (update batches + create movements)
  for (const allocation of result.allocations) {
    const previousStock = cumulativeStock
    const newStock = previousStock.sub(allocation.quantityToDeduct)
    cumulativeStock = newStock

    // Update batch remaining quantity
    await tx.stockBatch.update({
      where: { id: allocation.batchId },
      data: {
        remainingQuantity: allocation.remainingAfter,
        status: allocation.remainingAfter.equals(0) ? BatchStatus.DEPLETED : BatchStatus.ACTIVE,
        depletedAt: allocation.remainingAfter.equals(0) ? new Date() : undefined,
        // R1: el importe que le queda al lote. Apagado no se escribe (el `data` es el de hoy).
        ...(prendido ? { remainingValue: allocation.remainingValue } : {}),
      },
    })

    let costo = allocation.costImpact
    if (usado && allocation.batchId !== primero) {
      const q = allocation.quantityToDeduct
      const anotado = prendido ? proporcion(usado.valor, usado.cantidad, q) : usado.valor.mul(q).div(usado.cantidad)
      usado = { cantidad: usado.cantidad.sub(q), valor: usado.valor.sub(anotado) }
      if (prendido) {
        costo = anotado
        await valerLoAnotadoEnTx(tx, {
          venueId,
          rawMaterialId,
          unit: rawMaterial.unit,
          lote: allocation.batchId,
          saldo: previousStock,
          valia: allocation.costImpact,
          valor: anotado,
          deshacer: metadata.reference,
          createdBy: metadata.createdBy,
        })
      }
    }

    // Create movement record for this batch allocation
    const movement = await tx.rawMaterialMovement.create({
      data: {
        rawMaterialId,
        venueId,
        batchId: allocation.batchId,
        type: movementType,
        quantity: allocation.quantityToDeduct.neg(), // Negative for deductions
        unit: rawMaterial.unit,
        previousStock,
        newStock,
        costImpact: costo.neg(), // Negative cost impact for deductions
        reason: metadata.reason,
        reference: metadata.reference,
        createdBy: metadata.createdBy,
        postingLineId: metadata.postingLineId ?? null,
        wasteReportId: metadata.wasteReportId,
        createdAt: metadata.createdAt,
      },
      include: {
        batch: {
          select: {
            batchNumber: true,
          },
        },
      },
    })

    movements.push(movement)
  }

  // 4b. D14 — lo que los lotes no cubrieron (sólo la venta llega aquí con faltante): UN movimiento sin lote, encadenado al
  // último de los lotes, y el saldo cruza a negativo. Las entradas siguientes pagan esta deuda (`pagarDeudaAlEntrar`).
  if (result.remainingToAllocate.greaterThan(0)) {
    const faltante = result.remainingToAllocate
    const movement = await escribirFaltanteSinLote(tx, {
      venueId,
      rawMaterialId,
      unit: rawMaterial.unit,
      costPerUnit: rawMaterial.costPerUnit,
      costoExacto: usado ? redondearCosto(usado.valor, prendido).neg() : undefined,
      prendido,
      faltante,
      previousStock: cumulativeStock,
      type: movementType,
      reason: metadata.reason,
      reference: metadata.reference,
      createdBy: metadata.createdBy,
      postingLineId: metadata.postingLineId,
      wasteReportId: metadata.wasteReportId,
      createdAt: metadata.createdAt,
    })
    cumulativeStock = cumulativeStock.sub(faltante)
    movements.push(movement)
  }

  // 5. Update raw material total stock
  await tx.rawMaterial.update({
    where: { id: rawMaterialId },
    data: {
      currentStock: cumulativeStock,
      // «Último conteo»: el que baja sale por aquí; el que sube o sale igual lo pone `adjustStock` (hz:19f33a0b:D1).
      lastCountAt: movementType === RawMaterialMovementType.COUNT ? new Date() : undefined,
    },
  })

  return movements
}

/**
 * Get batch details with remaining quantity
 */
export async function getBatch(venueId: string, batchId: string): Promise<any> {
  const batch = await prisma.stockBatch.findFirst({
    where: {
      id: batchId,
      venueId,
    },
    include: {
      rawMaterial: true,
      purchaseOrderItem: {
        include: {
          purchaseOrder: {
            select: {
              orderNumber: true,
              supplier: {
                select: {
                  name: true,
                },
              },
            },
          },
        },
      },
      movements: {
        orderBy: {
          createdAt: 'desc',
        },
        take: 10,
      },
    },
  })

  if (!batch) {
    throw new AppError(`Batch not found`, 404)
  }

  return batch
}

/**
 * Get all batches for a raw material
 */
export async function getBatchesForRawMaterial(
  venueId: string,
  rawMaterialId: string,
  filters?: {
    status?: BatchStatus
    includeExpired?: boolean
  },
): Promise<any[]> {
  const where: Prisma.StockBatchWhereInput = {
    venueId,
    rawMaterialId,
    ...(filters?.status && { status: filters.status }),
  }

  const batches = await prisma.stockBatch.findMany({
    where,
    orderBy: [
      { receivedDate: 'asc' },
      // Tiebreak by id: two batches received at the very same instant would come back in
      // arbitrary order, and a list whose order shifts between queries is indefensible in
      // front of an auditor (and starts dropping rows the moment someone paginates it).
      { id: 'asc' },
    ],
    // Lo que vale hoy el lote (`remainingValue`) está escondido por el `omit` global; quien lista lotes lo necesita desde que corregir
    // el costo lo cambia sin tocar `costPerUnit` (hz:bda06625:D1).
    omit: { remainingValue: false },
    include: {
      rawMaterial: {
        select: {
          id: true,
          name: true,
          sku: true,
          unit: true,
        },
      },
      purchaseOrderItem: {
        select: {
          id: true,
          purchaseOrder: {
            select: {
              orderNumber: true,
            },
          },
        },
      },
    },
  })

  return batches
}

/**
 * Mark expired batches as EXPIRED status — and take their remaining quantity
 * OUT of RawMaterial.currentStock.
 *
 * INVARIANT: currentStock === Σ remainingQuantity de lotes ACTIVE. Un lote
 * EXPIRED ya no participa en deductStockFIFO, así que su remanente debe
 * descontarse del agregado (con movimiento SPOILAGE) o el dashboard mostrará
 * stock que no se puede vender. El remainingQuantity del lote se conserva
 * como registro de cuánto se perdió.
 *
 * Ejecutado por el cron diario `batch-expiration.job.ts`.
 *
 * Lotes con importe prendidos (hz:77bc0e80:D41, E5): la merma lleva TODO el importe en venta del lote, releído bajo el candado del
 * claim, y el lote conserva cantidad e importe como registro (fuera de la venta cuenta 0 en I1). Apagado, lo de hoy.
 *
 * `recepcion` (hz:nube0000:na8087e3): la llama la recepción de un traslado para que lo que caducó en camino no espere a la madrugada.
 * Sólo mira los lotes a los que entró algo en ESA recepción, y sólo lo vencido antes de `antesDe`.
 */
export async function markExpiredBatches(venueId?: string, recepcion?: { receiptId: string; antesDe: Date }): Promise<number> {
  const now = new Date()

  // Entry read of the batch-expiration cron — retried on transient connection
  // errors per .claude/rules/cron-jobs.md.
  const expiredBatches = await retry(
    () =>
      prisma.stockBatch.findMany({
        where: {
          ...(venueId && { venueId }),
          ...(recepcion && { transferAllocationsIn: { some: { receiptLines: { some: { receiptId: recepcion.receiptId } } } } }),
          status: BatchStatus.ACTIVE,
          expirationDate: recepcion ? { lt: recepcion.antesDe } : { lte: now },
        },
        select: {
          id: true,
          venueId: true,
          rawMaterialId: true,
          batchNumber: true,
          unit: true,
          costPerUnit: true,
        },
      }),
    { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'batch-expiration.findExpiredBatches' },
  )

  let expiredCount = 0

  for (const batch of expiredBatches) {
    // Un cruce con otra transacción del mismo insumo (40P01) la repite completa (hz:a66e7173:D1, «A»): sólo escribe en la base.
    const didExpire = await withDeadlockRetry(
      async tx => {
        const { prendido } = await modoDeLotesEnTx(tx)
        // Claim condicional: si otro proceso ya lo expiró (o lo agotó una venta
        // concurrente), no tocamos el stock dos veces.
        const claimed = await tx.stockBatch.updateMany({
          where: { id: batch.id, status: BatchStatus.ACTIVE },
          data: { status: BatchStatus.EXPIRED },
        })
        if (claimed.count === 0) return false

        // Releer el remanente DENTRO de la tx: una deducción concurrente pudo
        // consumir parte del lote después del findMany inicial. Prendido, la misma relectura trae también el importe y el costo
        // del lote (el costo de la lectura de entrada no tiene candado). `conImporte` guarda su tipo completo: en un ternario con la
        // lectura de hoy, TypeScript lo reduce al de la lectura de hoy (subtipo) y pierde las dos columnas.
        const conImporte = prendido
          ? await tx.stockBatch.findUnique({
              where: { id: batch.id },
              select: { remainingQuantity: true, remainingValue: true, costPerUnit: true },
            })
          : null
        const fresh = prendido
          ? conImporte
          : await tx.stockBatch.findUnique({
              where: { id: batch.id },
              select: { remainingQuantity: true },
            })
        const remaining = fresh?.remainingQuantity ?? new Decimal(0)
        if (remaining.lessThanOrEqualTo(0)) return true

        const rawMaterial = await tx.rawMaterial.findUnique({ where: { id: batch.rawMaterialId } })
        if (!rawMaterial) return true

        // Prendido: sale TODO el importe en venta. Un lote nulo (lo tocó el código apagado) toma su importe inicial y lo guarda,
        // en la fila que el claim ya bloqueó: el lote conserva su importe como registro, no se pone en cero.
        let importe: Decimal | null = null
        if (conImporte) {
          const valor = conImporte.remainingValue ?? importeInicial(conImporte, [])
          importe = valor
          if (conImporte.remainingValue === null) await tx.stockBatch.update({ where: { id: batch.id }, data: { remainingValue: valor } })
        }

        // Decremento en la base, con el insumo ya bloqueado por el `update` (lote → insumo, como la venta): escribir el saldo
        // leído arriba sin candado borraba una venta del mismo insumo que entrara en medio (hz:a66e7173:D1).
        const actualizado = await tx.rawMaterial.update({
          where: { id: batch.rawMaterialId },
          data: { currentStock: { decrement: remaining } },
        })
        const newStock = actualizado.currentStock
        const previousStock = newStock.add(remaining)

        await tx.rawMaterialMovement.create({
          data: {
            rawMaterialId: batch.rawMaterialId,
            venueId: batch.venueId,
            batchId: batch.id,
            type: RawMaterialMovementType.SPOILAGE,
            quantity: remaining.neg(),
            unit: batch.unit,
            previousStock,
            newStock,
            costImpact: importe !== null ? importe.neg() : batch.costPerUnit.mul(remaining).neg(),
            reason: `Lote ${batch.batchNumber} caducado`,
            reference: batch.id,
          },
        })

        return true
      },
      { etiqueta: 'markExpiredBatches' },
    )

    if (didExpire) {
      expiredCount++
      logAction({
        venueId: batch.venueId,
        action: 'STOCK_BATCH_EXPIRED',
        entity: 'StockBatch',
        entityId: batch.id,
        data: { batchNumber: batch.batchNumber, rawMaterialId: batch.rawMaterialId },
      })
    }
  }

  return expiredCount
}

/** hz:39ee10e9:D9 · Lo que hace retener o liberar un lote, para enseñarlo antes de confirmar y compararlo al guardar. */
export interface LoQueHaceConElLote {
  estado: BatchStatus
  /** Lo que entra (+) o sale (−) de existencias. */
  mueve: number
  habia: number
  costo: number
  /** De lo que regresa, lo que se fue a cubrir ventas que lo dejaron en negativo. */
  cubre: number
  /** Lo que tiene el lote, aunque no se mueva. */
  leQueda: number
  caduca: Date | null
}

/**
 * Quarantine a batch (quality issue, damage, etc.)
 *
 * INVARIANT: currentStock === Σ remainingQuantity de lotes ACTIVE. Un lote
 * QUARANTINED sale de circulación FIFO, así que su remanente se descuenta del
 * agregado con un movimiento SPOILAGE por la cantidad real. El
 * remainingQuantity del lote se conserva como registro de cuánto quedó
 * retenido.
 */
export async function quarantineBatch(
  venueId: string,
  batchId: string,
  reason: string,
  staffId?: string,
  revisar?: Revisar<LoQueHaceConElLote>,
): Promise<any> {
  // The reason is the line whoever audits this hold will read months from now; without it
  // the record explains nothing and the goods sit frozen "just because".
  const trimmedReason = reason?.trim()
  if (!trimmedReason) {
    throw new AppError('Escribe por qué se retiene el lote: es lo que un auditor va a leer.', 400)
  }

  const batch = await prisma.stockBatch.findFirst({
    where: {
      id: batchId,
      venueId,
    },
  })

  if (!batch) {
    throw new AppError('No encontramos ese lote en esta sucursal.', 404)
  }

  // Quarantining twice does not deduct twice (`wasActive` below guards that), but it would
  // leave a second audit-trail line, with a different reason, for a hold that already
  // existed — and whoever audits it would believe two separate events happened.
  if (batch.status === BatchStatus.QUARANTINED) {
    throw new AppError('Ese lote ya está retenido.', 409)
  }

  // Un cruce residual (40P01) repite la transacción completa (hz:a66e7173:D1, «A»): sólo escribe en la base; el registro va después.
  const updatedBatch = await withDeadlockRetry(
    async tx => {
      const { prendido } = await modoDeLotesEnTx(tx)
      // Insumo primero y el lote después, sin esperar (`bloquearLotesSinEsperar`, Codex D14 r4 #1). Antes tomaba el lote y luego
      // el insumo, al revés que liberar: con una lectura vieja («activo») retener y liberar el mismo lote se esperaban entre sí.
      // El saldo bajo candado es el de verdad: una venta de otro lote en medio no se borra (Codex D14 r2 #1).
      const previousStock = await leerSaldoConCandado(tx, venueId, batch.rawMaterialId)
      if (previousStock === null) throw new AppError('No encontramos el insumo de ese lote.', 404)
      await bloquearLotesSinEsperar(tx, venueId, [batchId])

      // Releer bajo candado: otra retención, una liberación o una venta pudieron moverlo después de la lectura de arriba. Prendido,
      // la misma relectura trae el importe y el costo del lote (la lectura de arriba no tiene candado). `conImporte` guarda su tipo
      // completo (en un ternario con la lectura de hoy, TypeScript lo reduce al de la lectura de hoy).
      const conImporte = prendido
        ? await tx.stockBatch.findUnique({
            where: { id: batchId },
            select: { remainingQuantity: true, status: true, remainingValue: true, costPerUnit: true },
          })
        : null
      const fresh = prendido
        ? conImporte
        : await tx.stockBatch.findUnique({
            where: { id: batchId },
            select: { remainingQuantity: true, status: true },
          })
      if (!fresh || fresh.status === BatchStatus.QUARANTINED) {
        throw new AppError('Ese lote ya está retenido.', 409)
      }
      const wasActive = fresh.status === BatchStatus.ACTIVE
      const remaining = fresh.remainingQuantity ?? new Decimal(0)

      // Prendido (hz:77bc0e80:D41, E6): un lote en venta sale con TODO su importe y lo conserva como registro (retenido cuenta 0
      // en I1). Si no lo tenía guardado, se guarda aquí mismo, para que liberarlo regrese ese importe.
      let importe: Decimal | null = null
      let guardarImporte: { remainingValue?: Decimal } = {}
      if (conImporte && wasActive && remaining.greaterThan(0)) {
        const valor = conImporte.remainingValue ?? importeInicial(conImporte, [])
        importe = valor
        if (conImporte.remainingValue === null) guardarImporte = { remainingValue: valor }
      }

      const updated = await tx.stockBatch.update({
        where: { id: batchId },
        data: {
          status: BatchStatus.QUARANTINED,
          ...guardarImporte,
        },
        include: {
          rawMaterial: true,
        },
      })

      // Solo los lotes que estaban ACTIVE con remanente afectan el stock: un
      // lote DEPLETED/EXPIRED ya no contaba en currentStock.
      const hizo = {
        estado: updated.status,
        habia: Number(previousStock),
        leQueda: Number(remaining),
        caduca: updated.expirationDate,
        cubre: 0,
      }
      if (!wasActive || remaining.lessThanOrEqualTo(0)) {
        revisar?.({ ...hizo, mueve: 0, costo: 0 })
        return updated
      }

      const newStock = previousStock.sub(remaining)

      await tx.rawMaterial.update({
        where: { id: batch.rawMaterialId },
        data: { currentStock: newStock },
      })

      await tx.rawMaterialMovement.create({
        data: {
          rawMaterialId: batch.rawMaterialId,
          venueId,
          batchId,
          type: RawMaterialMovementType.SPOILAGE,
          quantity: remaining.neg(),
          unit: batch.unit,
          previousStock,
          newStock,
          costImpact: importe !== null ? importe.neg() : batch.costPerUnit.mul(remaining).neg(),
          reason: `Lote retenido: ${trimmedReason}`,
          reference: batchId,
        },
      })
      revisar?.({ ...hizo, mueve: -Number(remaining), costo: Number(importe ?? batch.costPerUnit.mul(remaining)) })

      return updated
    },
    { etiqueta: 'quarantineBatch' },
  )

  void logAction({
    staffId,
    venueId,
    action: 'STOCK_BATCH_QUARANTINED',
    entity: 'StockBatch',
    entityId: batchId,
    data: { reason: trimmedReason, batchNumber: batch.batchNumber },
  })

  return updatedBatch
}

/**
 * Release a batch that was being held in quarantine.
 *
 * Without this, quarantining was a one-way trip: the batch stayed out of circulation
 * forever and the only way out was editing the database by hand. A quality hold is by
 * definition temporary — you hold it, someone inspects it, and it either gets released or
 * written off.
 *
 * INVARIANT: `currentStock === Σ remainingQuantity of ACTIVE batches`. Since the held batch
 * was NOT ACTIVE it contributed 0; turning it ACTIVE makes it contribute its remainder, so
 * the aggregate has to go up by exactly that remainder. That holds regardless of which
 * status it had before the quarantine — the status is derived from today's reality, not
 * from a history we don't keep:
 *   - already expired → EXPIRED, and it does NOT rejoin the aggregate (letting expired
 *                       goods back into circulation would be the worst possible ending for
 *                       this function)
 *   - no remainder    → DEPLETED, contributes 0
 *   - otherwise       → ACTIVE, its remainder comes back with a positive movement
 */
export async function releaseBatchFromQuarantine(
  venueId: string,
  batchId: string,
  reason: string,
  staffId?: string,
  revisar?: Revisar<LoQueHaceConElLote>,
): Promise<any> {
  const trimmedReason = reason?.trim()
  if (!trimmedReason) {
    throw new AppError('Escribe por qué se libera el lote: es lo que un auditor va a leer.', 400)
  }

  const batch = await prisma.stockBatch.findFirst({ where: { id: batchId, venueId } })

  if (!batch) {
    throw new AppError('No encontramos ese lote en esta sucursal.', 404)
  }

  if (batch.status !== BatchStatus.QUARANTINED) {
    throw new AppError('Ese lote no está retenido, así que no hay nada que liberar.', 400)
  }

  // Un cruce residual (40P01) repite la transacción completa (hz:a66e7173:D1, «A»): sólo escribe en la base; el registro va después.
  const { updated, estadoResultante, regresoAlInventario } = await withDeadlockRetry(
    async tx => {
      const { prendido } = await modoDeLotesEnTx(tx)
      // Candado del INSUMO primero (Codex D14 r2 #1 y r3 #1). Ojo: quienes le suman a un lote retenido van al revés, lote → insumo
      // (la reversa de una venta, `reverseSalePosting.service.ts`, y la recepción de un traslado, `interVenueTransfer.service.ts`);
      // si se cruzan con esto, Postgres corta a uno (40P01) y `withDeadlockRetry` lo repite completo. La venta normal no toca un
      // lote retenido, así que no se cruza con ella. Con el candado:
      //   - el saldo es el de verdad: una venta sin lote que entró antes ya está en él y ninguna entra hasta que esto termine;
      //   - dos liberaciones del mismo lote esperan una a la otra y la segunda lo ve ya liberado (409), sin sumar dos veces.
      // No se bloquea el lote con FOR UPDATE: chocaba con la llave foránea del movimiento de una reversa (40P01, Codex D14 r3 #1).
      const saldoBajoCandado = await leerSaldoConCandado(tx, venueId, batch.rawMaterialId)
      if (saldoBajoCandado === null) throw new AppError('No encontramos el insumo de ese lote.', 404)
      // Re-read inside the tx: anything could have happened between the read above and here. Prendido, la misma relectura trae
      // el importe guardado y el costo del lote. Esta lectura NO bloquea el lote, así que puede ser vieja: la salva que liberar
      // SIEMPRE escribe el lote (`update` de abajo) y que todo escritor que le suma a un lote retenido toma también este insumo en
      // la MISMA transacción, en cualquier orden (hoy lote → insumo). Si ya tomó el lote, nuestro `update` lo espera, él espera
      // nuestro insumo, Postgres corta a uno (40P01) y `withDeadlockRetry` repite completo al que perdió: si somos nosotros, se
      // relee; si es él, se deshace y lo leído es lo de verdad. Un escritor que sume a un lote retenido SIN tomar el insumo
      // rompería esto: nuestro `update` esperaría a que confirme y la entrada llevaría el importe viejo. `conImporte` guarda su tipo
      // completo (en un ternario con la lectura de hoy, TypeScript lo reduce al de la lectura de hoy).
      const conImporte = prendido
        ? await tx.stockBatch.findUnique({
            where: { id: batchId },
            select: {
              remainingQuantity: true,
              expirationDate: true,
              status: true,
              remainingValue: true,
              costPerUnit: true,
              priceMissing: true,
            },
          })
        : null
      const fresh = prendido
        ? conImporte
        : await tx.stockBatch.findUnique({
            where: { id: batchId },
            select: { remainingQuantity: true, expirationDate: true, status: true },
          })

      if (!fresh || fresh.status !== BatchStatus.QUARANTINED) {
        throw new AppError('Ese lote ya no está retenido; alguien más lo movió.', 409)
      }

      const remaining = fresh.remainingQuantity ?? new Decimal(0)
      const hasExpired = Boolean(fresh.expirationDate && fresh.expirationDate <= new Date())
      const newStatus = hasExpired ? BatchStatus.EXPIRED : remaining.lessThanOrEqualTo(0) ? BatchStatus.DEPLETED : BatchStatus.ACTIVE

      // Prendido (hz:77bc0e80:D41, E7): lo que regresa a la venta entra con TODO el importe guardado (lo que sacó la retención
      // más lo que le sumaron mientras estaba retenido). Un lote nulo toma su importe inicial y lo guarda en este mismo update.
      let importe: Decimal | null = null
      let guardarImporte: { remainingValue?: Decimal } = {}
      if (conImporte && newStatus === BatchStatus.ACTIVE && remaining.greaterThan(0)) {
        const valor = conImporte.remainingValue ?? importeInicial(conImporte, [])
        importe = valor
        if (conImporte.remainingValue === null) guardarImporte = { remainingValue: valor }
      }

      let updated = await tx.stockBatch.update({
        where: { id: batchId },
        data: { status: newStatus, ...guardarImporte },
        include: { rawMaterial: true },
      })
      let estadoResultante: BatchStatus = newStatus

      // Only a batch coming back as ACTIVE with a remainder rejoins the aggregate.
      if (newStatus === BatchStatus.ACTIVE && remaining.greaterThan(0)) {
        // El saldo leído bajo candado al empezar, no el del `include` (sin candado): una venta sin lote en medio quedaba borrada.
        const previousStock = saldoBajoCandado
        const newStock = previousStock.add(remaining)

        // D14: si el saldo estaba en negativo (ventas que restaron sin lote), lo liberado paga primero esa deuda y sólo lo que
        // sobra vuelve a estar disponible en el lote.
        const { pagado, quedaEnLote, agotado } = pagarDeudaAlEntrar(previousStock, remaining)
        if (pagado.greaterThan(0)) {
          estadoResultante = agotado ? BatchStatus.DEPLETED : BatchStatus.ACTIVE
          // Prendido, R2: la parte de la deuda y lo que queda en el lote suman el importe exacto; el lote guarda su parte.
          const partes = importe !== null ? repartirEntrada(importe, remaining, pagado) : null
          const importeDelLote = partes ? { remainingValue: partes.valorDelLote } : {}
          if (partes) {
            await corregirAlPagarDeudaEnTx(tx, {
              venueId,
              rawMaterialId: batch.rawMaterialId,
              unit: batch.unit,
              saldoAntes: previousStock,
              pagado,
              importe: partes.valorPagado.add(partes.valorDelLote),
              valorPagado: partes.valorPagado,
              traePrecio: !leFaltaPrecio({ ...conImporte!, remainingValue: importe }),
              lote: batchId,
              reference: batch.batchNumber,
            })
          }
          updated = await tx.stockBatch.update({
            where: { id: batchId },
            data: {
              remainingQuantity: quedaEnLote,
              status: estadoResultante,
              depletedAt: agotado ? new Date() : null,
              ...importeDelLote,
            },
            include: { rawMaterial: true },
          })
        }

        // El costo del insumo NO se toca a propósito (founder, 5-dic: hz:a66e7173:D10; hz:nube0000:na8087e3): retener el lote no lo
        // movió, así que liberarlo tampoco. Promediar aquí con lo que vale el lote lo movería sin que nada haya cambiado.
        await tx.rawMaterial.update({
          where: { id: batch.rawMaterialId },
          data: { currentStock: newStock },
        })

        await tx.rawMaterialMovement.create({
          data: {
            rawMaterialId: batch.rawMaterialId,
            venueId,
            batchId,
            type: RawMaterialMovementType.ADJUSTMENT,
            quantity: remaining,
            unit: batch.unit,
            previousStock,
            newStock,
            costImpact: importe ?? batch.costPerUnit.mul(remaining),
            reason: `Lote liberado de cuarentena: ${trimmedReason}`,
            reference: batchId,
          },
        })
      }

      const regresoAlInventario = newStatus === BatchStatus.ACTIVE && remaining.greaterThan(0)
      revisar?.({
        ...{ estado: estadoResultante, habia: Number(saldoBajoCandado), leQueda: Number(remaining), caduca: updated.expirationDate },
        ...(regresoAlInventario
          ? {
              ...{ mueve: Number(remaining), costo: Number(importe ?? batch.costPerUnit.mul(remaining)) },
              cubre: remaining.sub(updated.remainingQuantity).toNumber(),
            }
          : { mueve: 0, costo: 0, cubre: 0 }),
      })
      return { updated, estadoResultante, regresoAlInventario }
    },
    { etiqueta: 'releaseBatchFromQuarantine' },
  )

  void logAction({
    staffId,
    venueId,
    action: 'STOCK_BATCH_RELEASED',
    entity: 'StockBatch',
    entityId: batchId,
    data: {
      reason: trimmedReason,
      batchNumber: batch.batchNumber,
      // These two keys stay in Spanish on purpose: they are the payload an operator reads
      // in the audit screen, and a test outside this file already asserts on them.
      estadoResultante,
      regresoAlInventario,
    },
  })

  return updated
}

/**
 * Get batch statistics for reporting
 */
export async function getBatchStatistics(venueId: string, rawMaterialId?: string) {
  const where: Prisma.StockBatchWhereInput = {
    venueId,
    ...(rawMaterialId && { rawMaterialId }),
  }

  const [totalBatches, activeBatches, depletedBatches, expiredBatches, quarantinedBatches] = await Promise.all([
    prisma.stockBatch.count({ where }),
    prisma.stockBatch.count({ where: { ...where, status: BatchStatus.ACTIVE } }),
    prisma.stockBatch.count({ where: { ...where, status: BatchStatus.DEPLETED } }),
    prisma.stockBatch.count({ where: { ...where, status: BatchStatus.EXPIRED } }),
    prisma.stockBatch.count({ where: { ...where, status: BatchStatus.QUARANTINED } }),
  ])

  const totalValue = await prisma.stockBatch.aggregate({
    where: { ...where, status: BatchStatus.ACTIVE },
    _sum: {
      remainingQuantity: true,
    },
  })

  return {
    totalBatches,
    statusBreakdown: {
      active: activeBatches,
      depleted: depletedBatches,
      expired: expiredBatches,
      quarantined: quarantinedBatches,
    },
    totalRemainingQuantity: totalValue._sum.remainingQuantity?.toNumber() || 0,
  }
}
