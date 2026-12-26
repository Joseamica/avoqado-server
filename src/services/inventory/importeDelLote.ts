/**
 * El importe de cada lote de insumo, en centavos (hz:77bc0e80:D41, «lotes con importe», F1). Reglas puras: sin base ni Prisma.
 *
 * Por qué centavos y no cantidad × costo: el costo de ventas suma el `costImpact` del periodo y redondea una vez; con importes de 4
 * decimales, partir un lote entre dos meses dejaba escapar hasta medio centavo por mes. Con el importe guardado en el lote (como las
 * capas de Odoo) cada salida se lleva su parte y la que lo vacía se lleva lo que quede: nada se escapa.
 *
 * Todas redondean a centavos con la mitad hacia arriba y multiplican ANTES de dividir. Cuando la cantidad es TODA la que queda, se
 * llevan TODO el valor sin dividir: así las partes siempre suman el total.
 *
 * Con el interruptor APAGADO todo escritor hace exactamente lo de hoy y no toca las columnas nuevas (spec §4, «Apagado = hoy»).
 */
import { Decimal } from '@prisma/client/runtime/library'

const d = (x: Decimal.Value) => new Decimal(x)

/** A centavos: 2 decimales, mitad hacia arriba (como `currency.round` de Odoo). */
export function centavos(x: Decimal.Value): Decimal {
  return d(x).toDecimalPlaces(2, Decimal.ROUND_HALF_UP)
}

/** `parte` de `total` en la proporción `c ÷ n`; toda la cantidad se lleva todo el valor, sin dividir. */
export function proporcion(total: Decimal.Value, n: Decimal.Value, c: Decimal.Value): Decimal {
  return d(c).equals(n) ? d(total) : centavos(d(total).mul(c).div(n))
}

/**
 * El importe con que arranca un lote en la carga del encendido (T11), si está nulo o lo tocó el código apagado. Sin cantidad, 0. Si
 * su único movimiento ligado es su entrada, con `costImpact`, y el lote conserva esa cantidad, el importe con que entró (como Odoo,
 * que conserva el de la capa): `RQ × costPerUnit` no lo reproduce porque el costo por unidad ya pasó por una división. Si no, la
 * regla de hoy redondeada a centavos.
 */
export function importeInicial(
  lote: { remainingQuantity: Decimal.Value; costPerUnit: Decimal.Value },
  movimientos: Array<{ quantity: Decimal.Value; costImpact: Decimal.Value | null }>,
): Decimal {
  const rq = d(lote.remainingQuantity)
  if (rq.isZero()) return d(0)
  const [entrada] = movimientos
  if (movimientos.length === 1 && entrada.costImpact !== null && d(entrada.quantity).equals(rq)) return centavos(entrada.costImpact)
  return centavos(rq.mul(lote.costPerUnit))
}

/**
 * R1 · una salida de `q` de un lote. `costo` es positivo: quien llama le pone el signo al movimiento.
 *
 * Prendido: se lleva `RV × q ÷ RQ` en centavos, o todo `RV` si `q` vacía el lote. Un lote nulo toma antes su importe inicial
 * (`importeInicial` sin movimientos) y desde ahí sólo se mueve; quien escribe guarda el `remainingValue` devuelto.
 * Apagado: la regla de hoy, `q × costPerUnit` sin redondear a centavos, y `remainingValue: null` = «no escribas la columna», aunque
 * el lote ya traiga importe de un encendido anterior.
 */
export function tomarDelLote(
  lote: { remainingQuantity: Decimal.Value; costPerUnit: Decimal.Value; remainingValue: Decimal.Value | null },
  q: Decimal.Value,
  prendido: boolean,
): { costo: Decimal; remainingQuantity: Decimal; remainingValue: Decimal | null } {
  const rq = d(lote.remainingQuantity)
  const restante = rq.sub(q)
  if (!prendido) return { costo: d(q).mul(lote.costPerUnit), remainingQuantity: restante, remainingValue: null }
  // R1 nunca se lleva más de lo que tiene el lote: una salida negativa o mayor que el lote es un error de quien llama (el FIFO ya
  // toma el mínimo), y dejarla pasar inventaría dinero.
  if (d(q).isNegative() || restante.isNegative()) throw new Error(`Salida de ${d(q).toFixed()} de un lote con ${rq.toFixed()}`)
  // Un lote nulo con el interruptor prendido sólo nace de un proceso aparte tras la carga, y aquí no se tiene su entrada: toma la
  // misma regla de la carga sin movimientos (una sola definición del importe inicial).
  const rv = lote.remainingValue === null ? importeInicial(lote, []) : d(lote.remainingValue)
  const costo = proporcion(rv, rq, q)
  return { costo, remainingQuantity: restante, remainingValue: rv.sub(costo) }
}

/**
 * R2 · una entrada de importe `I` y cantidad `Q` que paga `pagado` de deuda (`pagarDeudaAlEntrar`): la parte de la deuda y lo que
 * queda en el lote suman `I` exacto. El movimiento de entrada sigue llevando `+I`.
 *
 * I2 (Codex r1 #4): lo que queda en el lote es lo que se GUARDA, con 3 decimales (`Decimal(12,3)`). Si a 3 decimales es 0, toda la
 * entrada pagó deuda: 0.0283495 kg con −0.028 kg de saldo dejaba un lote de 0.000 kg con $1.23 que ninguna salida podía llevarse.
 */
export function repartirEntrada(
  importe: Decimal.Value,
  cantidad: Decimal.Value,
  pagado: Decimal.Value,
): { valorPagado: Decimal; valorDelLote: Decimal } {
  if (d(cantidad).sub(pagado).toDecimalPlaces(3, Decimal.ROUND_HALF_UP).isZero()) return { valorPagado: d(importe), valorDelLote: d(0) }
  const valorPagado = proporcion(importe, cantidad, pagado)
  return { valorPagado, valorDelLote: d(importe).sub(valorPagado) }
}

/**
 * R3 · traslados: el valor acumulado `V(c)` de los primeros `c` recibidos de una asignación que despachó `n` por `total`.
 * `V(n) = total` exacto; un tramo vale `V(c2) − V(c1)` y los tramos suman el total.
 */
export function valorAcumulado(total: Decimal.Value, n: Decimal.Value, c: Decimal.Value): Decimal {
  return proporcion(total, n, c)
}

/**
 * R3 · compras: lo que vale una entrega `delta` (en la unidad del insumo) de un renglón, a la tarifa de su total guardado. Sola, sin
 * depender de otras entregas. `ordenado` ya viene en la unidad del insumo a 3 decimales.
 */
export function valorDeLaEntrega(renglon: { total: Decimal.Value; ordenado: Decimal.Value }, delta: Decimal.Value): Decimal {
  if (d(delta).isZero() || d(renglon.ordenado).isZero()) return d(0)
  return centavos(d(renglon.total).mul(delta).div(renglon.ordenado))
}

/**
 * La marca del renglón de compra (sólo se pregunta con el interruptor prendido): sigue a la tarifa si ya nació con ella, o si nace
 * ahora (sin marca, sin lotes y sin nada recibido). Un renglón con algo recibido antes, aunque no dejara lote (0.001 lb que redondeó
 * a 0.000 kg), sigue con la regla de hoy hasta cerrarse: así nunca se mezclan dos reglas en un renglón.
 */
export function conTarifa(renglon: { valuedAtLineRate: boolean | null; quantityReceived: Decimal.Value }, tieneLotes: boolean): boolean {
  if (renglon.valuedAtLineRate !== null) return renglon.valuedAtLineRate
  return !tieneLotes && d(renglon.quantityReceived).isZero()
}

/**
 * R1 sobre el fondo de una venta nueva: lo que un regreso de `q` le acredita al costo de ventas y la cantidad que toma,
 * `min(q, lo que queda)`. El fondo está en centavos, así que el importe también.
 */
export function creditoDelRegreso(
  fondo: { cantidad: Decimal.Value; valor: Decimal.Value },
  q: Decimal.Value,
): { importe: Decimal; cantidad: Decimal } {
  const queda = d(fondo.cantidad)
  if (!queda.greaterThan(0)) return { importe: d(0), cantidad: d(0) }
  if (d(q).lessThan(queda)) return { importe: centavos(d(fondo.valor).mul(q).div(queda)), cantidad: d(q) }
  return { importe: d(fondo.valor), cantidad: queda }
}

// El interruptor en memoria: lo único que este proceso SABE de la fila `lotes` de `ValuationSwitch`. «Prendido» no cambia nunca más;
// «apagado» sólo quiere decir «no me ha constado que esté prendido», así que nadie calcula con él: quien toca lotes o su costo pregunta
// con `modoDeLotesEnTx` (`modoDeLotes.ts`). Aparte de él, sólo lo lee `/health`. Lo vigila `escritoresDeLotes.test.ts`.
type Interruptor = { prendido: boolean; loadedAt: Date | null }
let interruptor: Interruptor = { prendido: false, loadedAt: null }

export function fijarInterruptorDeLotes(loadedAt: Date | null): void {
  interruptor = { prendido: loadedAt !== null, loadedAt }
}

export function interruptorDeLotes(): Interruptor {
  return { ...interruptor }
}
