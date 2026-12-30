import { Prisma, type PrismaClient } from '@prisma/client'
import { FULL_PAYMENT_TOLERANCE, impuestoQueSeCobraAparte } from './orderBalance'
import { reciboCanonicoDelPago } from './reciboCanonico'

/** Un importe en PESOS como llega de Prisma (Decimal), de un JSON congelado (number) o de un texto. */
type Monto = Prisma.Decimal | number | string | null | undefined

const CERO_DEC = new Prisma.Decimal(0)
const aDecimal = (v: Monto): Prisma.Decimal =>
  v === null || v === undefined || v === '' ? CERO_DEC : v instanceof Prisma.Decimal ? v : new Prisma.Decimal(String(v))

/**
 * Lo que muestra el comprobante de UN cobro, en pesos y en magnitud. Siempre:
 * subtotal − descuento + cargos de la app + cargo + IVA agregado + propina = total.
 */
export interface TicketTotals {
  /**
   * COBRO o DEVOLUCION: una devolución se pinta en positivo y marcada como tal («DEVOLUCIÓN» en el papel, «Total reembolsado»
   * en visor, HTML, correo y AirPrint).
   */
  kind: 'COBRO' | 'DEVOLUCION'
  /** true ⇒ subtotal, cargo e IVA agregado son los de la venta entera (este cobro la pagó completa). false ⇒ sólo total. */
  desglosado: boolean
  /**
   * Desglosado: la mercancía BRUTA (antes del descuento), como el papel del cobro de las apps (ronda 1, A7-R6). Sin desglose: lo
   * cobrado sin propina.
   */
  subtotal: number
  /**
   * Ronda 1 (A7-R6), aditivo: el descuento en pesos, sólo desglosado y > 0 (si no, la llave no existe). Misma definición que el
   * papel del cobro (Android `TotalesDelTicket.desdeLoCobrado`, iOS su espejo): lo que falta del bruto + cargo + IVA agregado
   * para llegar a lo cobrado. Así el comprobante emitido y su reimpresión dicen las mismas cifras que el papel del cobro.
   */
  discount?: number
  /**
   * hz:a029cb6b:D28, aditivo: con qué nombre se pinta cada descuento o premio. Sólo existe si sus importes suman EXACTO `discount`
   * (`conNombresDelDescuento`); sin él, el comprobante dice «Descuento» como siempre.
   */
  discounts?: DescuentoConNombre[]
  /**
   * hz:fe3173c2:D2, aditivo: los cargos que un pedido de app (Uber) cobró aparte de la comida (bolsa, envío propio), con el mismo nombre
   * que la factura («Cargos del pedido a domicilio»). Sólo existe desglosado y > 0; un recibo de antes no la trae.
   */
  deliveryFee?: number
  /** Cargo por servicio (ingreso del negocio, no propina). 0 sin desglose. */
  serviceCharge: number
  /** El IVA que la venta cobró APARTE, encima del precio. 0 = el precio ya lo traía (la norma) o no hay desglose. */
  addedTax: number
  tip: number
  total: number
  /**
   * D41 «C» (16-nov), aditivo: sólo existe (y es > 0) cuando el desglose sumó al subtotal y al descuento la cortesía que la venta guardó
   * en $0 (Mesas). Dice que los renglones de esa cortesía se pintan a su bruto para cuadrar con el subtotal; un recibo de antes no la
   * trae y sus renglones siguen como se congelaron.
   */
  cortesia?: number
  /**
   * D15 (28-oct), aditivo: sólo existe (y vale `true`) cuando este cobro es UNA PARTE de una venta dividida: un cobro de venta
   * (COMPLETED, > 0) de una orden que tiene más de un cobro de venta, o que paga menos de lo que la orden debe por más del centavo de
   * tolerancia. La reimpresión, el recibo digital y el correo pintan entonces un renglón «Pago parcial», como el papel del cobro.
   */
  parcial?: true
}

export interface DescuentoConNombre {
  name: string
  amount: number
}

export interface EntradaDelTicket {
  /** `status` del cobro CONSULTADO: sólo un COMPLETED puede ser el «único cobro de venta» que cuenta `cobrosDeVenta` (r2 R2-8). */
  payment: { amount: Monto; tipAmount: Monto; type?: string | null; status?: string | null }
  /** null = cobro sin orden (cobro rápido). */
  order: {
    subtotal: Monto
    discountAmount: Monto
    serviceChargeAmount: Monto
    /**
     * hz:fe3173c2:D2: los cargos del pedido de app tal como se COBRARON (la factura los timbra así; un retiro posterior de la app no
     * los toca). Sólo los escribe la entrada de pedidos de app. Ausente = 0.
     */
    deliveryFeeAmount?: Monto
    /**
     * hz:fe3173c2:D2 (Codex r1 #3 y #4): SÓLO para un pedido con cargos de app, comprobar que la orden sigue como la cobró la app
     * (un retiro reescribe subtotal y total pero no `deliveryFeeAmount`). Esos pedidos no se cobran en caja, así que su total nunca
     * trae la propina. Para cualquier otra venta no se lee.
     */
    total?: Monto
    /**
     * hz:fe3173c2:D2 (Codex r2 #2): cuántos renglones retiró la app después del cobro (`OrderItem.removedAt`). Con uno, la orden de
     * hoy ya no es la que se cobró aunque su total coincida: sin desglose. Sólo cuenta con cargos de app.
     */
    renglonesRetirados?: number
    taxAmount: Monto
    contratoDePrecio: string | null | undefined
    status: string | null | undefined
    /**
     * D41 «C»: Σ de lo regalado en los renglones de cortesía guardados en $0 ([cortesiaEnCeroDe]). No está en `subtotal` ni en
     * `discountAmount`. Ausente (llamador o recibo de antes) = 0, como hoy.
     */
    cortesiaEnCero?: Monto
  } | null
  /** Cuántos cobros de VENTA tiene la orden (`COBROS_DE_VENTA`), incluido éste. */
  cobrosDeVenta: number
}

/**
 * Los cobros que cuentan como venta: la versión Prisma de `COBRO_QUE_CUBRE` (`pagadaPeroAbierta.ts`) con importe > 0.
 * 🔴 `Payment.type` es NULL en filas viejas: `{ type: { not: 'REFUND' } }` solo se traduce a `type <> 'REFUND'` y en SQL eso
 * EXCLUYE los NULL (memoria `predicado-not-en-sql-con-columnas-null-excluye-en-silencio`). Por eso el OR explícito.
 */
export const COBROS_DE_VENTA: Prisma.PaymentWhereInput = {
  status: 'COMPLETED',
  amount: { gt: 0 },
  OR: [{ type: null }, { type: { not: 'REFUND' } }],
}

/**
 * El papel de ANDROID guarda los importes en centavos `Int` (`ReceiptData`): $21,474,836.47 como mucho. Encargo 27fd34 (Codex r7 #2): la
 * cortesía en $0 sólo se suma al ticket si el subtotal y el descuento siguen cabiendo ahí.
 */
export const TOPE_DEL_PAPEL_CENTAVOS = 2_147_483_647

const sinDesglose = (kind: TicketTotals['kind'], amount: Prisma.Decimal, tip: Prisma.Decimal): TicketTotals => ({
  kind,
  desglosado: false,
  subtotal: amount.toNumber(),
  serviceCharge: 0,
  addedTax: 0,
  tip: tip.toNumber(),
  total: amount.plus(tip).toNumber(),
})

/**
 * IVA por producto, plan 7 (D3, regla de cuadre; plan 7 r1 #1 y #2). El comprobante NO calcula IVA: sólo pinta el que la venta
 * cobró APARTE (`impuestoQueSeCobraAparte`: nunca con contrato IVA_INCLUIDO ni en una cancelada; un negativo no cuenta), y sólo
 * cuando ESTE cobro es el único cobro de venta y paga EXACTAMENTE lo que la cuenta debe sin propina —la misma suma que
 * `computeStoredOrderTotal` y `COBRO_QUE_CUBRE`—. Cualquier otra cosa (parcial, varios cobros, una propina que «completa» el
 * total, sin orden) va sin desglose: nunca se prorratea ni se estima. No se lee `Order.total`: trae o no la propina según quién
 * tocó la orden al final (memoria `order-total-propina-semantica-doble`). Una devolución (`type` REFUND, importe negativo, o
 * importe 0 con propina negativa: devolución de sólo propina) va en magnitudes y sin desglose: qué parte del impuesto se
 * devolvió lo dice la nota de crédito, no el ticket.
 */
export function ticketTotals(e: EntradaDelTicket): TicketTotals {
  const amount = aDecimal(e.payment.amount)
  const tip = aDecimal(e.payment.tipAmount)
  // Devolución: por su tipo, por importe negativo, o por propina negativa con importe 0 (devolución de sólo propina, r2 R2-6).
  const esDevolucion = e.payment.type === 'REFUND' || amount.isNegative() || (amount.isZero() && tip.isNegative())
  if (esDevolucion) return sinDesglose('DEVOLUCION', amount.abs(), tip.abs())
  const o = e.order
  // Sólo un cobro de VENTA (COMPLETED, > 0) puede desglosarse o ser una parte: un intento fallido o un registro de sólo propina no.
  // Encargo 27fd34 (Codex r6 #3 de D41): la excepción es la cuenta que no debe nada (toda de cortesía) cerrada con UN cobro de $0 y sin
  // otro cobro de venta: se desglosa como en Mostrador ($20 − $20 = $0). `cobrosDeVenta` no la cuenta (sólo importes > 0). Sin propina
  // (Codex r1 #1): un registro de $0 con propina es sólo propina y su comprobante no repite la venta, aunque ésta se haya cerrado en $0.
  const cierraEnCero = amount.isZero() && tip.isZero() && e.cobrosDeVenta === 0
  if (!o || e.payment.status !== 'COMPLETED' || !(amount.gt(0) || cierraEnCero)) return sinDesglose('COBRO', amount, tip)
  const bruto = aDecimal(o.subtotal)
  const mercanciaBruta = bruto.minus(aDecimal(o.discountAmount))
  const mercancia = mercanciaBruta.isNegative() ? CERO_DEC : mercanciaBruta
  const cargo = aDecimal(o.serviceChargeAmount)
  // hz:fe3173c2:D2: lo que cobró la app encima de la comida. Si un retiro posterior cambió la cuenta, el cobro ya no es lo que la
  // cuenta debe y no se desglosa (abajo): nunca se pinta un cargo que no cuadra con lo cobrado.
  const cargoDeApp = aDecimal(o.deliveryFeeAmount).isNegative() ? CERO_DEC : aDecimal(o.deliveryFeeAmount)
  const impuesto = impuestoQueSeCobraAparte({ contratoDePrecio: o.contratoDePrecio, taxAmount: o.taxAmount, status: o.status })
  // Con cargos de app el desglose exige la orden tal como la cobró la app: ni retiro posterior (Codex r1 #3) ni una promoción que se
  // coma parte de los cargos (r1 #4). Si no, sin desglose y nunca «Pago parcial»: la app cobra todo en un solo pago.
  if (
    cargoDeApp.gt(0) &&
    (mercanciaBruta.isNegative() ||
      (o.renglonesRetirados ?? 0) > 0 ||
      o.total == null ||
      !aDecimal(o.total).eq(mercanciaBruta.plus(cargoDeApp).plus(cargo).plus(impuesto)))
  ) {
    return sinDesglose('COBRO', amount, tip)
  }
  const loQueDebe = mercancia.plus(cargoDeApp).plus(cargo).plus(impuesto)
  // D15: una PARTE de una venta dividida. Una cuenta de $2.01 saldada con $2.00 es venta completa (la tolerancia de `orderBalance`).
  if (e.cobrosDeVenta >= 1 && (e.cobrosDeVenta > 1 || loQueDebe.minus(amount).gt(FULL_PAYMENT_TOLERANCE))) {
    return { ...sinDesglose('COBRO', amount, tip), parcial: true }
  }
  // El cobro consultado tiene que SER el único cobro de venta que se contó (r2 R2-8).
  if (e.cobrosDeVenta !== (cierraEnCero ? 0 : 1) || cargo.isNegative() || !amount.eq(loQueDebe)) return sinDesglose('COBRO', amount, tip)
  // Ronda 1 (A7-R6): la MISMA definición que el papel del cobro (`TotalesDelTicket.desdeLoCobrado`, Android e iOS): el
  // descuento es lo que falta del bruto + cargo + IVA agregado para llegar a lo cobrado; si saliera negativo (subtotal guardado
  // negativo), el subtotal pasa a ser lo cobrado sin cargo ni IVA y no hay descuento. Aquí lo cobrado ES lo que la cuenta debe,
  // así que el descuento es `min(subtotal, descuento guardado)`: una cortesía mayor que el subtotal no descuenta de más.
  const descuento = bruto.plus(cargoDeApp).plus(cargo).plus(impuesto).minus(amount)
  const subtotalBase = descuento.isNegative() ? amount.minus(cargoDeApp).minus(cargo).minus(impuesto) : bruto
  const descuentoBase = descuento.isNegative() ? CERO_DEC : descuento
  // D41 «C» (founder, 16-nov; Codex r1 #1): la cortesía que Mesas guardó en $0 vuelve al bruto y al descuento, como la de Mostrador
  // (a precio lleno + su descuento) y como Square («Discounts & Comps» restan del bruto). Se suma DESPUÉS de decidir el desglose: lo
  // que la cuenta debe y el parcial salen de los importes guardados. Suma lo mismo a los dos lados: el total no cambia.
  const cortesiaGuardada = aDecimal(o.cortesiaEnCero)
  // Encargo 27fd34 (Codex r7 #2): si con la cortesía el subtotal o el descuento ya no caben en el papel de ANDROID (centavos en Int), no se
  // suma en ningún lado: el recibo digital y la reimpresión dicen lo mismo, como antes de D41. Caso de más de $21 millones.
  const cabeEnElPapel = (v: Prisma.Decimal) => v.mul(100).lte(TOPE_DEL_PAPEL_CENTAVOS)
  const cortesia =
    cortesiaGuardada.isNegative() ||
    !cabeEnElPapel(subtotalBase.plus(cortesiaGuardada)) ||
    !cabeEnElPapel(descuentoBase.plus(cortesiaGuardada))
      ? CERO_DEC
      : cortesiaGuardada
  const subtotal = subtotalBase.plus(cortesia)
  const discount = descuentoBase.plus(cortesia).toNumber()
  // Encargo 27fd34 (Codex r2 #6): el desglose NUEVO del cobro de $0 sólo si cabe en el papel de ANDROID; si no, como antes (sin desglose).
  if (cierraEnCero && (!cabeEnElPapel(subtotal) || !cabeEnElPapel(new Prisma.Decimal(discount)))) return sinDesglose('COBRO', amount, tip)
  return {
    kind: 'COBRO',
    desglosado: true,
    subtotal: subtotal.toNumber(),
    ...(discount > 0 ? { discount } : {}),
    ...(cortesia.gt(0) ? { cortesia: cortesia.toNumber() } : {}),
    ...(cargoDeApp.gt(0) ? { deliveryFee: cargoDeApp.toNumber() } : {}),
    serviceCharge: cargo.toNumber(),
    addedTax: impuesto.toNumber(),
    tip: tip.toNumber(),
    total: amount.plus(tip).toNumber(),
  }
}

/**
 * hz:c17d3715:D7: los cargos VIGENTES de un pedido de app (bolsa, envío), para el detalle de «Pedidos»: lo que el total trae encima de la
 * comida, como el DASHBOARD (`pedidoDeApp.ts`). `deliveryFeeAmount` a secas mentiría tras un retiro de la app, que reescribe el total y no
 * esa columna (la factura la necesita así). Con la columna en 0, un sobrante igual a la propina ES la propina (Rappi en efectivo ya cobrado),
 * salvo en Uber: entra pagado y su total nunca la lleva.
 */
export function cargosDeAppVigentes(o: {
  originSystem?: string | null
  source?: string | null
  subtotal: Monto
  discountAmount?: Monto
  serviceChargeAmount?: Monto
  deliveryFeeAmount?: Monto
  tipAmount?: Monto
  total: Monto
  taxAmount: Monto
  contratoDePrecio: string | null | undefined
  status: string | null | undefined
}): number {
  if (o.originSystem !== 'DELIVERY_PLATFORM') return 0
  const encimaDeLaComida = aDecimal(o.total)
    .minus(aDecimal(o.subtotal))
    .plus(aDecimal(o.discountAmount))
    .minus(aDecimal(o.serviceChargeAmount))
    .minus(impuestoQueSeCobraAparte(o))
  const esLaPropina = o.source !== 'UBER_EATS' && aDecimal(o.deliveryFeeAmount).isZero() && encimaDeLaComida.eq(aDecimal(o.tipAmount))
  return encimaDeLaComida.gt(0) && !esLaPropina ? encimaDeLaComida.toNumber() : 0
}

/**
 * D41 «C»: un renglón de cortesía guardado en $0 (`isCortesia` y `total` 0: Mesas con «Dar de cortesía», la ronda de la terminal y el
 * `ADD_ITEMS` sin red). Su regalo vive sólo en su `discountAmount`. La cortesía de Mostrador/«Cobrar» queda a precio lleno con su fila
 * de descuento y ya está en `Order.subtotal`/`discountAmount`: no entra. El predicado del reporte de ventas
 * (`HIDDEN_COMP_LINE_WHERE`, `dashboard/salesGiveaways.ts`), sin las piezas de combo.
 */
export const RENGLON_DE_CORTESIA_EN_CERO = { isCortesia: true, total: 0, orderPromotionId: null } as const

type RenglonConCortesia = { isCortesia?: boolean | null; total: Monto; discountAmount: Monto; orderPromotionId?: string | null }

/**
 * Codex r4 #1: una pieza de COMBO dada de cortesía (`orderPromotionId`) no entra: las promociones quedan fuera de este arreglo y su
 * ticket sigue como hoy.
 */
export function esCortesiaEnCero(r: RenglonConCortesia): boolean {
  return r.isCortesia === true && aDecimal(r.total).isZero() && !r.orderPromotionId
}

/** Σ `discountAmount` (lo regalado, nunca negativo) de los renglones de cortesía guardados en $0. */
export function cortesiaEnCeroDe(renglones: readonly RenglonConCortesia[]): Prisma.Decimal {
  return renglones.filter(esCortesiaEnCero).reduce((s, r) => {
    const regalo = aDecimal(r.discountAmount)
    return regalo.isNegative() ? s : s.plus(regalo)
  }, CERO_DEC)
}

/**
 * Lo que pinta el renglón en un comprobante con estos totales: la cortesía en $0, a su bruto sólo si el desglose la sumó al subtotal
 * (`totales.cortesia`); todo lo demás, su `total`. Así los renglones cuadran con el subtotal, como en Mostrador. Sólo es lo que se
 * PINTA: `OrderItem.total` no cambia (lo leen las devoluciones).
 */
export function totalDelRenglonEnElTicket(r: RenglonConCortesia, totales: Pick<TicketTotals, 'cortesia'> | null | undefined): number {
  return totales?.cortesia && esCortesiaEnCero(r) ? Math.max(0, aDecimal(r.discountAmount).toNumber()) : aDecimal(r.total).toNumber()
}

/** Los nombres sin la cortesía en $0 que [totalesSinLaCortesia] quita; la app nueva la vuelve a sumar con su nombre. */
function sinCortesia(discounts: DescuentoConNombre[] | undefined, cortesia: Prisma.Decimal): { discounts?: DescuentoConNombre[] } {
  if (!discounts) return {}
  return {
    discounts: discounts
      .map(d => (d.name === 'Cortesía' ? { ...d, amount: new Prisma.Decimal(String(d.amount)).minus(cortesia).toNumber() } : d))
      .filter(d => d.amount > 0),
  }
}

/**
 * D41 «C» (Codex r2 #1): los totales como los leen las apps que no conocen la cortesía en $0 (iOS publicado, ANDROID viejo): sin ella
 * en subtotal ni en descuento, porque sus renglones la pintan en $0 (`total`). Devuelve aparte cuánto era, para la app nueva. Sin
 * `cortesia`, los mismos totales. Lo usa la reimpresión (`getTransactionDetail`); el recibo digital congela los totales con ella.
 */
export function totalesSinLaCortesia(t: TicketTotals | null): { totales: TicketTotals | null; cortesia: number } {
  if (!t?.cortesia || t.cortesia <= 0) return { totales: t, cortesia: 0 }
  const { cortesia, discount, discounts, ...resto } = t
  const c = new Prisma.Decimal(String(cortesia))
  const descuento = aDecimal(discount).minus(c)
  return {
    totales: {
      ...resto,
      subtotal: aDecimal(t.subtotal).minus(c).toNumber(),
      ...(descuento.gt(0) ? { discount: descuento.toNumber() } : {}),
      ...(descuento.gt(0) ? sinCortesia(discounts, c) : {}),
    },
    cortesia,
  }
}

/**
 * hz:a029cb6b:D28: los mismos totales, con el nombre de cada descuento de la venta (`OrderDiscount.name`; el mismo nombre en varios
 * renglones se junta). La cortesía que Mesas guardó en $0 no tiene fila: entra como «Cortesía». Si no suman EXACTO el descuento del
 * comprobante (una venta vieja, un tope, una fila que no bajó la cuenta), los totales regresan sin nombres: nunca se inventa uno.
 */
export function conNombresDelDescuento(t: TicketTotals, filas: readonly { name: string; amount: Monto }[]): TicketTotals {
  if (!t.desglosado || !t.discount) return t
  const suma = new Map<string, Prisma.Decimal>()
  const sumar = (nombre: string, monto: Prisma.Decimal) => {
    if (!monto.isZero()) suma.set(nombre, (suma.get(nombre) ?? CERO_DEC).plus(monto))
  }
  for (const f of filas) sumar(f.name.trim(), aDecimal(f.amount))
  if (t.cortesia) sumar('Cortesía', new Prisma.Decimal(String(t.cortesia)))
  const renglones = [...suma]
  const cuadra =
    renglones.length > 0 &&
    renglones.every(([nombre, monto]) => /[\p{L}\p{N}]/u.test(nombre) && monto.gt(0)) &&
    renglones.reduce((s, [, monto]) => s.plus(monto), CERO_DEC).equals(new Prisma.Decimal(String(t.discount)))
  return cuadra ? { ...t, discounts: renglones.map(([name, monto]) => ({ name, amount: monto.toNumber() })) } : t
}

/** Lo que [nombreParaElCliente] necesita de cada fila. */
export const NOMBRE_DEL_DESCUENTO_SELECT = {
  name: true,
  nameMayBeInternal: true,
  isManual: true,
  isComp: true,
  discountId: true,
  couponCodeId: true,
  loyaltyTransactionId: true,
} satisfies Prisma.OrderDiscountSelect

/**
 * 🔴 El nombre de un descuento para lo que LEE EL CLIENTE (ticket, recibo, seguimiento de su pedido). Antes de D28 la terminal guardaba en
 * `name` la «Razón» interna del personal: en esas filas, lo puesto a mano sin catálogo, cupón ni puntos dice «Descuento», como decía
 * siempre. En las nuevas ese texto va en `reason`.
 */
export function nombreParaElCliente(f: Prisma.OrderDiscountGetPayload<{ select: typeof NOMBRE_DEL_DESCUENTO_SELECT }>): string {
  const interno = f.nameMayBeInternal && f.isManual && !f.discountId && !f.couponCodeId && !f.loyaltyTransactionId
  return interno ? (f.isComp ? 'Cortesía' : 'Descuento') : f.name
}

/** Las filas de [conNombresDelDescuento], en el orden en que se aplicaron. Sólo consulta si hay un descuento que nombrar. */
export async function nombrarDescuentos(
  db: Prisma.TransactionClient | PrismaClient,
  orderId: string | null | undefined,
  t: TicketTotals,
): Promise<TicketTotals> {
  if (!orderId || !t.desglosado || !t.discount) return t
  const filas = await db.orderDiscount.findMany({
    where: { orderId },
    select: { ...NOMBRE_DEL_DESCUENTO_SELECT, amount: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 2_000, // lo mismo que caben renglones en una orden: el que se pone solo deja una fila por renglón
  })
  return conNombresDelDescuento(
    t,
    filas.map(f => ({ ...f, name: nombreParaElCliente(f) })),
  )
}

/**
 * hz:fe3173c2:D2: las apps publicadas (POS y terminal) no conocen `deliveryFee`: con un desglose que lo trae, su papel diría «Subtotal
 * $194 · Total $199» sin el renglón. Para ellas el comprobante sale como antes de D2: sin desglose (sólo lo cobrado, la propina y el total).
 */
export function sinCargosDeApp(t: TicketTotals | null): TicketTotals | null {
  if (!t?.deliveryFee) return t
  const tip = aDecimal(t.tip)
  return { ...sinDesglose(t.kind, aDecimal(t.total).minus(tip), tip), ...(t.parcial ? { parcial: t.parcial } : {}) }
}

/**
 * hz:eee2741e:D3: lo que congeló el recibo y la TERMINAL no sabe al imprimir un cobro que pagó la cuenta completa: los nombres del
 * descuento y el cargo por servicio (sin él su papel no cuadra y se calla el descuento). Sin la cortesía en $0 ([totalesSinLaCortesia]):
 * la terminal pinta esos renglones en $0. Cada llave sólo existe si hay algo que decir; una terminal vieja las ignora.
 */
export function desgloseParaLaTerminal(snapshot: unknown): { discounts?: DescuentoConNombre[]; serviceCharge?: number } {
  const t = sinCargosDeApp(totalesSinLaCortesia(ticketTotalsDelSnapshot(snapshot)).totales)
  return {
    ...(t?.discounts?.length ? { discounts: t.discounts } : {}),
    ...(t?.kind === 'COBRO' && t.serviceCharge > 0 ? { serviceCharge: t.serviceCharge } : {}),
  }
}

/** Sólo el total de un cobro (o devolución), sin desglose: la salida segura cuando no se sabe más. */
export function ticketTotalsSinDesglose(p: EntradaDelTicket['payment']): TicketTotals {
  return ticketTotals({ payment: p, order: null, cobrosDeVenta: 0 })
}

/**
 * Los totales de un `DigitalReceipt.dataSnapshot`: los congelados al crear el recibo (Tarea 3) o, en un recibo de antes de este
 * plan, el total del cobro sin desglose. 🔴 Nunca se reconstruyen desde `snapshot.order`: un cobro parcial mostraría el total de
 * toda la orden (Codex r1 #4 y #8). `null` si el snapshot no trae el cobro.
 */
export function ticketTotalsDelSnapshot(snapshot: unknown): TicketTotals | null {
  const s = snapshot as { ticketTotals?: TicketTotals | null; payment?: { amount?: Monto; tipAmount?: Monto; type?: string | null } } | null
  if (s?.ticketTotals && typeof s.ticketTotals.total === 'number') return s.ticketTotals
  if (!s?.payment || s.payment.amount === undefined || s.payment.amount === null) return null
  return ticketTotalsSinDesglose({ amount: s.payment.amount, tipAmount: s.payment.tipAmount, type: s.payment.type })
}

/** Cuántos cobros de venta tiene una orden, con el MISMO predicado del desglose. Sin orden: 0. */
export async function contarCobrosDeVenta(db: Prisma.TransactionClient | PrismaClient, orderId: string | null): Promise<number> {
  return orderId ? db.payment.count({ where: { orderId, ...COBROS_DE_VENTA } }) : 0
}

/**
 * Una consulta acotada por id: el cobro, los importes de su orden y cuántos cobros de venta tiene. D41 «C»: más, si el cobro puede
 * desglosarse, la suma (en la base) de su cortesía en $0.
 */
export async function cargarTotalesDelTicket(db: Prisma.TransactionClient | PrismaClient, paymentId: string): Promise<TicketTotals | null> {
  const p = await db.payment.findUnique({
    where: { id: paymentId },
    select: {
      amount: true,
      tipAmount: true,
      type: true,
      status: true,
      order: {
        select: {
          subtotal: true,
          discountAmount: true,
          serviceChargeAmount: true,
          deliveryFeeAmount: true,
          total: true,
          taxAmount: true,
          contratoDePrecio: true,
          status: true,
          _count: { select: { payments: { where: COBROS_DE_VENTA }, items: { where: { removedAt: { not: null } } } } },
        },
      },
      orderId: true,
    },
  })
  if (!p) return null
  const entrada: EntradaDelTicket = {
    payment: { amount: p.amount, tipAmount: p.tipAmount, type: p.type, status: p.status },
    order: p.order && { ...p.order, renglonesRetirados: p.order._count.items },
    cobrosDeVenta: p.order?._count.payments ?? 0,
  }
  const totales = ticketTotals(entrada)
  // D41 «C» (Codex r2 #3, r3 #2 y r4 #2): la cortesía en $0 de ESTA orden se suma en la base (nunca se cargan sus renglones) y SÓLO si
  // la MISMA regla ya desglosó este cobro; un parcial, una devolución o un intento fallido no consultan nada. `discountAmount > 0`, como
  // `cortesiaEnCeroDe`, que ignora negativos.
  if (!totales.desglosado || !p.order || !p.orderId) return totales
  const suma = await db.orderItem.aggregate({
    where: { orderId: p.orderId, ...RENGLON_DE_CORTESIA_EN_CERO, discountAmount: { gt: 0 } },
    _sum: { discountAmount: true },
  })
  const cortesiaEnCero = suma?._sum?.discountAmount
  return nombrarDescuentos(
    db,
    p.orderId,
    cortesiaEnCero && aDecimal(cortesiaEnCero).gt(0) ? ticketTotals({ ...entrada, order: { ...p.order, cortesiaEnCero } }) : totales,
  )
}

/**
 * 🔴 La política ÚNICA para reimprimir un cobro (r2 R2-9): si ya se emitió su recibo digital, manda lo que ese recibo dice —el
 * mismo comprobante que vio el cliente, aunque la orden se haya movido después (una sincronización de SoftRestaurant puede
 * reescribir sus importes)—; si no tiene recibo, se calcula con la orden. Una consulta acotada por `paymentId` (el recibo canónico,
 * `reciboCanonicoDelPago`: el más viejo por (createdAt, id), como `generateDigitalReceipt`).
 */
export async function totalesDelComprobante(db: Prisma.TransactionClient | PrismaClient, paymentId: string): Promise<TicketTotals | null> {
  return (await comprobanteDelPago(db, paymentId)).totales
}

/**
 * Lo mismo que `totalesDelComprobante` y, si hay recibo, la orden para la que se emitió (`dataSnapshot.order.id`). La reimpresión lo
 * usa para no mezclar el recibo de una orden con los renglones de otra (un cobro que Soporte movió de orden; Codex r5 y r6 #1 de D41).
 */
export async function comprobanteDelPago(
  db: Prisma.TransactionClient | PrismaClient,
  paymentId: string,
): Promise<{ totales: TicketTotals | null; ordenDelRecibo: string | null | undefined; snapshotDelRecibo?: unknown }> {
  const recibo = await reciboCanonicoDelPago(db, paymentId, { select: { dataSnapshot: true } })
  if (!recibo) return { totales: await cargarTotalesDelTicket(db, paymentId), ordenDelRecibo: undefined }
  const orden = (recibo.dataSnapshot as { order?: { id?: unknown } } | null)?.order?.id
  return {
    totales: ticketTotalsDelSnapshot(recibo.dataSnapshot),
    ordenDelRecibo: typeof orden === 'string' ? orden : null,
    // Encargo 27fd34: la reimpresión de un cobro movido a otra cuenta pinta la fotocopia de este recibo (`fotocopiaDelRecibo`).
    snapshotDelRecibo: recibo.dataSnapshot,
  }
}
