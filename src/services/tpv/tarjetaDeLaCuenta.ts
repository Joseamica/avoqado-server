import { Prisma } from '@prisma/client'
import { claseDeEstado, computeOrderBalance, esVentaCerrada, impuestoQueSeCobraAparte, isRefundPayment } from '../shared/orderBalance'
import { esCuentaDeOtroSistema, restanteDeLaMesa, type PagoParaElRestante } from './restanteDeLaMesa'

/**
 * hz:80ad6cb1:D2 (paso B): la tarjeta de la cuenta de una mesa, armada por el SERVIDOR con la MISMA aritmética con la que se cobra
 * (`computeOrderBalance`, `restanteDeLaMesa`). La TPV la pinta tal cual en «Ver cuenta» y en «Cobrar»; con `null` (cuenta de otro
 * sistema o de reparto en efectivo) se queda la tarjeta de antes.
 *
 * Reglas (promesa B v3, `docs/audit/2026-12-12-d2-mesas-tpv/b-promesa.md` del workspace):
 * - Cada descuento rebaja lo que de verdad rebajó: en orden (createdAt, id), topado a la mercancía que queda. Una cortesía de toda
 *   la cuenta encima de un fijo de $20 en $115 dice −$95, no −$115 (r3 #1).
 * - Lo que la cabecera rebaja (o cobra de cargo) y las filas no explican sale en un renglón agrupado sin id. Si las filas pasan de
 *   lo que la cabecera acredita (p. ej. un cargo que se queda en la fila tras anular todo), la tarjeta sale con `desglose: false`
 *   y sin renglones, sólo Total, Ya pagado y Restante: nunca un renglón negativo inventado para cuadrar (b-r2 #3, b-r3 #4).
 * - Siempre Σ renglones = Total, y en una cuenta ABIERTA Restante = max(0, Total − Ya pagado − En curso) = `amount_left`.
 * - El estado sale del cierre guardado (b-r2 #4): ANULADA manda; SALDADA si se cobró o se cerró; si no, ABIERTA.
 *
 * Todo en pesos (2 decimales), como `amount_left`.
 */
export type EstadoDeLaCuenta = 'ABIERTA' | 'SALDADA' | 'ANULADA'

export interface RenglonDeLaTarjeta {
  tipo: 'SUBTOTAL' | 'DESCUENTO' | 'CARGO' | 'IVA' | 'PROPINA'
  /** El `OrderDiscount` / `OrderServiceCharge` del renglón (la TPV ofrece «Quitar» por él); null en los agrupados. */
  id: string | null
  etiqueta: string
  /** Pesos; negativo en los descuentos. */
  importe: number
}

export interface TarjetaDeLaCuenta {
  estado: EstadoDeLaCuenta
  /** false = las filas no explican la cabecera: `renglones` va vacío y la TPV sólo enseña los totales. */
  desglose: boolean
  renglones: RenglonDeLaTarjeta[]
  total: number
  pagado: number
  enCurso: number
  restante: number
  /** hz:80ad6cb1:D2 (Codex c-plan-b #1): las cuentas de las que nació ésta por rondas tardías (la lectura de la TPV lo agrega); `null` = no se pudieron leer. */
  origenes?: string[] | null
  /** El aparato que abrió esta cuenta aparte con su ronda tardía: la TPV sólo usa [origenes] si es ella. `null` si no nació así. */
  aparatoDeOrigen?: string | null
  /** true = no se pudieron leer [origenes] (la cuenta se lee igual): la TPV no cobra esta cuenta con tarjeta. */
  origenesIncompletos?: boolean
}

type DecimalLike = Prisma.Decimal | number | string | null | undefined
interface FilaDeLaCuenta {
  id: string
  name: string | null
  amount: DecimalLike
  createdAt: Date
}
type CuentaDeLaTarjeta = Parameters<typeof restanteDeLaMesa>[0] & {
  status: string | null | undefined
  paymentStatus: string | null | undefined
}

const ZERO = new Prisma.Decimal(0)
const dec = (v: DecimalLike) => new Prisma.Decimal(v == null ? 0 : v.toString())
const pesos = (v: Prisma.Decimal) => v.toDecimalPlaces(2).toNumber()
const enOrden = <T extends FilaDeLaCuenta>(filas: readonly T[]) =>
  [...filas].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

export function estadoDeLaCuenta(o: { status: string | null | undefined; paymentStatus: string | null | undefined }): EstadoDeLaCuenta {
  if (claseDeEstado(o.status) === 'CANCELADA') return 'ANULADA'
  return esVentaCerrada(o.paymentStatus) || o.status === 'COMPLETED' ? 'SALDADA' : 'ABIERTA'
}

export function tarjetaDeLaCuenta(
  orden: CuentaDeLaTarjeta,
  descuentos: readonly FilaDeLaCuenta[],
  cargos: readonly FilaDeLaCuenta[],
  pagos: readonly PagoParaElRestante[],
): TarjetaDeLaCuenta | null {
  if (esCuentaDeOtroSistema(orden) || orden.thirdPartyCashDue != null) return null

  const balance = computeOrderBalance(
    orden,
    pagos.filter(p => p.status === 'COMPLETED'),
  )
  const renglones = renglonesDeLaCuenta(orden, descuentos, cargos, balance)

  const estado = estadoDeLaCuenta(orden)
  const abierta = estado === 'ABIERTA'
  const enCurso = abierta
    ? pagos
        .filter(p => (p.status === 'PENDING' || p.status === 'PROCESSING') && !isRefundPayment(p))
        .reduce((s, p) => s.plus(Prisma.Decimal.max(ZERO, dec(p.amount))), ZERO)
    : ZERO
  const restante = abierta ? restanteDeLaMesa(orden, pagos) : 0
  // El mismo restante que `amount_left`; si algún día dijeran otra cosa, mejor la tarjeta de antes que una que no suma.
  if (abierta && restante !== pesos(Prisma.Decimal.max(ZERO, balance.total.minus(balance.paidAmount).minus(enCurso)))) return null

  return {
    estado,
    desglose: renglones != null,
    renglones: renglones ?? [],
    total: pesos(balance.total),
    pagado: pesos(balance.paidAmount),
    enCurso: pesos(enCurso),
    restante,
  }
}

/** Los renglones que suman el Total, o `null` si las filas no explican la cabecera. */
function renglonesDeLaCuenta(
  orden: CuentaDeLaTarjeta,
  descuentos: readonly FilaDeLaCuenta[],
  cargos: readonly FilaDeLaCuenta[],
  balance: ReturnType<typeof computeOrderBalance>,
): RenglonDeLaTarjeta[] | null {
  const subtotal = dec(orden.subtotal)
  const renglones: RenglonDeLaTarjeta[] = [{ tipo: 'SUBTOTAL', id: null, etiqueta: 'Subtotal', importe: pesos(subtotal) }]

  // Descuentos: lo que rebaja la cabecera (`computeStoredOrderTotal` topa la mercancía en 0), repartido en orden de creación.
  const rebajaDeCabecera = subtotal.minus(Prisma.Decimal.max(ZERO, subtotal.minus(dec(orden.discountAmount))))
  let queda = Prisma.Decimal.max(ZERO, subtotal)
  let rebajado = ZERO
  for (const f of enOrden(descuentos)) {
    const aplicado = Prisma.Decimal.min(queda, Prisma.Decimal.max(ZERO, dec(f.amount)))
    queda = queda.minus(aplicado)
    rebajado = rebajado.plus(aplicado)
    renglones.push({ tipo: 'DESCUENTO', id: f.id, etiqueta: f.name?.trim() || 'Descuento', importe: pesos(aplicado.neg()) })
  }
  const descuentoSinFila = rebajaDeCabecera.minus(rebajado)
  if (descuentoSinFila.isNegative()) return null
  if (descuentoSinFila.greaterThan(0))
    renglones.push({ tipo: 'DESCUENTO', id: null, etiqueta: 'Descuentos', importe: pesos(descuentoSinFila.neg()) })

  // Cargos: la cabecera los suma tal cual; las filas los explican.
  let cargado = ZERO
  for (const f of enOrden(cargos)) {
    cargado = cargado.plus(dec(f.amount))
    renglones.push({ tipo: 'CARGO', id: f.id, etiqueta: f.name?.trim() || 'Cobro por servicio', importe: pesos(dec(f.amount)) })
  }
  const cargoSinFila = dec(orden.serviceChargeAmount).minus(cargado)
  if (cargoSinFila.isNegative()) return null
  if (cargoSinFila.greaterThan(0))
    renglones.push({ tipo: 'CARGO', id: null, etiqueta: 'Cobros por servicio', importe: pesos(cargoSinFila) })

  const iva = impuestoQueSeCobraAparte(orden)
  if (iva.greaterThan(0)) renglones.push({ tipo: 'IVA', id: null, etiqueta: 'IVA', importe: pesos(iva) })
  if (!balance.tipAmount.isZero()) renglones.push({ tipo: 'PROPINA', id: null, etiqueta: 'Propina', importe: pesos(balance.tipAmount) })

  const suma = renglones.reduce((s, r) => s.plus(r.importe), ZERO)
  return suma.equals(balance.total.toDecimalPlaces(2)) ? renglones : null
}
