/**
 * Base comisionable de una venta — LA ÚNICA aritmética.
 *
 * 🔴 DINERO PAGADO A PERSONAS. Antes de 2026-08-18 había DOS bases distintas y
 * la MISMA venta comisionaba diferente según si alguna configuración filtraba
 * por categoría:
 *
 *   · sin filtro → `payment.amount` (ya neto de descuentos)
 *   · con filtro → `unitPrice × quantity − descuento de RENGLÓN` — precio de
 *     lista: el descuento de ORDEN nunca la bajaba, y un renglón de importe
 *     libre ("Otro importe", sin producto) aportaba CERO.
 *
 * Eso no era una decisión de producto, era una inconsistencia. Aquí vive la base
 * única, con dos modos EXPLÍCITOS:
 *
 * | Modo               | Qué comisiona                                                    |
 * | ------------------ | ---------------------------------------------------------------- |
 * | `LO_COBRADO`       | lo que el negocio cobró: bruto − descuento de renglón − la parte |
 * |  (default)         | prorrateada del descuento de orden                               |
 * | `PRECIO_DE_LISTA`  | `unitPrice × quantity`, sin descuentos                           |
 *
 * **Por qué el default es LO_COBRADO** (decisión del founder, 2026-08-18):
 * Square (`Staff › Settings › Commissions › Calculation`, casilla "Discounts") y
 * Vagaro ("Deduct Discounts") lo dejan configurable en las dos direcciones, así
 * que aquí caben dos respuestas defendibles — una estética con "2x1 los martes"
 * quiere comisionar lo cobrado; una tienda con descuento decidido por la gerencia
 * quiere comisionar lista. Lo que inclina el default es México: el art. 27 de la
 * Ley del Seguro Social integra **las comisiones** al Salario Base de Cotización,
 * así que comisionar sobre un precio que nunca se cobró no sólo paga de más al
 * vendedor — **infla el SBC y con él las cuotas patronales**. El default va
 * conservador; el esquema puede elegir lo contrario a propósito.
 *
 * **La PROPINA nunca entra aquí.** Es dinero POR COBRO, no parte de la venta; el
 * llamador la suma aparte cuando el esquema trae `includeTips`.
 */
import { Prisma } from '@prisma/client'
import { repartirProporcional, splitIvaByRate } from '../../fiscal/ivaMath'
import { aCentavos, leerReparto } from '../../shared/repartoDescuento'
import { redondearRepartido } from './repartoPorCobro'

// ============================================
// Modos
// ============================================

export const COMMISSION_BASE = {
  /** Lo que el negocio cobró de verdad (neto de descuentos). Default. */
  LO_COBRADO: 'LO_COBRADO',
  /** El precio de catálogo, aunque se haya cobrado menos. */
  PRECIO_DE_LISTA: 'PRECIO_DE_LISTA',
} as const

export type CommissionBaseMode = (typeof COMMISSION_BASE)[keyof typeof COMMISSION_BASE]

/**
 * 🔴 EL ÚNICO sitio donde `CommissionConfig.includeDiscount` se traduce a una base.
 *
 * El campo NO se renombra: hay filas en prod y clientes de API que lo mandan
 * (`avoqado-web-dashboard`), y renombrarlo dejaría a esos venues con un toggle
 * que ya no hace nada. Lo que sí queda fijado —y probado— es su semántica:
 *
 *   `includeDiscount = false` (default de la DB) → **LO_COBRADO**
 *   `includeDiscount = true`                     → **PRECIO_DE_LISTA**
 *
 * Es la lectura que YA tenían los dos caminos tras el fix del 2026-08-17
 * (`false` = neto, `true` = valor pre-descuento), así que ningún venue cambia de
 * base al unificarse: sólo deja de depender de si su configuración filtra o no
 * por categoría. El nombre del campo dice lo contrario de lo que hace —
 * "incluir descuentos" es en realidad "comisiona el precio ANTES del descuento"—
 * y por eso la traducción vive en una función con nombre, no en un `if` suelto
 * repetido en cada sitio de cálculo.
 */
export function resolveCommissionBase(config: { includeDiscount: boolean }): CommissionBaseMode {
  return config.includeDiscount ? COMMISSION_BASE.PRECIO_DE_LISTA : COMMISSION_BASE.LO_COBRADO
}

// ============================================
// La base
// ============================================

/** Una línea ya seleccionada para este esquema, con su descuento de orden ya prorrateado. */
export interface CommissionableLine {
  /** Precio de LISTA de la línea: `unitPrice × quantity`, sin descuentos. */
  gross: number
  /** Descuento propio de la línea (cortesía / descuento de renglón). */
  lineDiscount?: number
  /** La parte del descuento de ORDEN que le toca a esta línea. */
  orderDiscountShare?: number
  /** IVA de la línea. «Con IVA» lo suma si se cobró aparte; «sin el IVA registrado» lo resta si el precio ya lo traía. */
  tax?: number
  /** Tasa de la línea como la lee la póliza (`tasaDelRenglon`: sello > tratamiento del producto > 16 %); ausente = 16 % (A1e). */
  taxRate?: number | null
}

function roundPesos(amount: number): number {
  return Math.round(amount * 100) / 100
}

/**
 * Importe comisionable de un conjunto de líneas para un esquema.
 *
 * El IVA (D5, fase 3 de pago por servicio): `includeTax` = «con IVA» = lo que pagó el cliente; sin él, «sin el IVA
 * registrado» = eso menos su IVA. Qué sumar o restar depende de si el precio de la línea YA traía el IVA
 * (`ivaIncluidoEnPrecio`, el contrato de precio de la orden) o si se cobró aparte (ausente = aparte, lo de siempre):
 *
 * | precio       | con IVA     | sin el IVA registrado |
 * | ------------ | ----------- | --------------------- |
 * | IVA aparte   | neto + IVA  | neto                  |
 * | IVA incluido | neto        | neto − IVA            |
 *
 * El clamp a 0 es POR LÍNEA, nunca sobre el total: el descuento se calcula sobre
 * producto + modificadores y este bruto es `unitPrice × quantity` (sin
 * modificadores), así que una cortesía con modificadores caros puede traer un
 * descuento mayor que su propio bruto. Esa línea aporta 0 — jamás le resta a las
 * demás. Restar el IVA tampoco deja una línea en negativo.
 */
export function commissionableAmount(
  lines: CommissionableLine[],
  options: { base: CommissionBaseMode; includeTax?: boolean; ivaIncluidoEnPrecio?: boolean },
): number {
  const listPrice = options.base === COMMISSION_BASE.PRECIO_DE_LISTA

  const total = lines.reduce((sum, line) => {
    const gross = line.gross
    const net = listPrice ? gross : Math.max(0, gross - (line.lineDiscount ?? 0) - (line.orderDiscountShare ?? 0))
    const tax = line.tax ?? 0
    const ajusteIva = options.ivaIncluidoEnPrecio ? (options.includeTax ? 0 : -tax) : options.includeTax ? tax : 0
    return sum + Math.max(0, net + ajusteIva)
  }, 0)

  return roundPesos(total)
}

/** La tasa de una línea sin tasa: 16 %, como la póliza (`grossByRateFromOrder`) y la factura. */
const TASA_POR_DEFECTO = 0.16

/**
 * ¿Los renglones de la orden ya traen el IVA? (A1e, D5 enmendada). `IVA_INCLUIDO`, sí. `DESCONOCIDO`, sólo si no registró IVA:
 * es la regla del saldo (P12, `impuestoQueSeCobraAparte`): un IVA escrito en una venta sin contrato se cobró aparte, y las
 * ventas nativas de antes del contrato nacieron con 0 y con el precio con IVA. `IVA_APARTE`, nunca. La columna nunca es nula;
 * un objeto sin contrato (sólo los dobles de prueba) se lee como aparte, lo de siempre. Lo usan las categorías, el sobrante y
 * la lista del esquema general; «Lo cobrado» toma el IVA de la póliza, que trata cada cobro como un monto con IVA incluido.
 */
export function precioTraeIva(o: { contratoDePrecio?: string | null; taxAmount?: Prisma.Decimal | number | string | null }): boolean {
  if (o.contratoDePrecio === 'IVA_INCLUIDO') return true
  return o.contratoDePrecio === 'DESCONOCIDO' && !new Prisma.Decimal(o.taxAmount ?? 0).gt(0)
}

/**
 * La base SIN IVA de unas líneas con el IVA incluido (A1e, D5 enmendada), con la regla de tasas de la póliza contable: el neto
 * de cada línea —los mismos descuentos, clamp por línea y «precio de lista» que `commissionableAmount`— pasa a centavos
 * CONSERVANDO el total (`redondearRepartido`, A1a), se agrupa por la tasa de su renglón (sin tasa, 16 %) y se separa con
 * `splitIvaByRate`, la división de la póliza. Redondear cada línea (Codex r1-2: tres renglones de $1 al 0 % menos $1 daban
 * $2.01) o cada tasa por su lado (Codex r3-1: $0.01 al 16 % + $0.01 al 8 % menos $0.01 daban $0.02) inventaba centavos.
 */
export function baseSinIvaPorTasa(lines: CommissionableLine[], base: CommissionBaseMode): number {
  const listPrice = base === COMMISSION_BASE.PRECIO_DE_LISTA
  const netos = lines.map(line => {
    const gross = new Prisma.Decimal(line.gross)
    return listPrice ? gross : Prisma.Decimal.max(0, gross.minus(line.lineDiscount ?? 0).minus(line.orderDiscountShare ?? 0))
  })
  // El residuo de centavos va a los mayores restos y, en empate, al primero: las líneas llegan en orden de `id`.
  const enCentavos = redondearRepartido(netos)
  const porTasa = new Map<number, number>()
  lines.forEach((line, i) => {
    const tasa = line.taxRate ?? TASA_POR_DEFECTO
    porTasa.set(tasa, (porTasa.get(tasa) ?? 0) + enCentavos[i].mul(100).toNumber())
  })
  const { netCents } = splitIvaByRate([...porTasa].map(([rate, grossCents]) => ({ rate, grossCents })))
  return netCents / 100
}

// ============================================
// Selección de líneas + prorrateo del descuento de orden
// ============================================

/** Una línea de la orden tal como se lee de la DB, antes de seleccionar y prorratear. */
export interface OrderLineForCommission {
  /** `unitPrice × quantity`. */
  gross: number
  /** `OrderItem.discountAmount`. */
  lineDiscount: number
  /** `OrderItem.taxAmount`. */
  tax: number
  /** Categoría del producto. `null` = renglón de importe libre ("Otro importe"). */
  categoryId: string | null
  /** La tasa del renglón como la lee la póliza (`tasaDelRenglon`, final-fix I1): sello > tratamiento del producto > 16 %. */
  taxRate?: number | null
}

/**
 * Cuánto del descuento de la orden es de ORDEN y no de renglón.
 *
 * 🔴 `Order.discountAmount` guarda el TOTAL —descuentos de renglón MÁS el de
 * orden— (`order.tpv.service.ts`: `discountAmount = itemDiscount + orderDiscount`,
 * y `orderBalance.ts` lo resta contra el `subtotal` bruto). Restar el
 * `Order.discountAmount` completo a unas líneas que ya traen el suyo cobraría el
 * descuento de renglón dos veces.
 *
 * El clamp a 0 protege del caso contrario: un camino que guardara sólo la parte
 * de orden daría negativo aquí, y un descuento negativo SUBIRÍA la comisión.
 */
export function orderLevelDiscountOf(orderDiscountTotal: number, lineDiscounts: number[]): number {
  const lineTotal = lineDiscounts.reduce((sum, d) => sum + d, 0)
  return Math.max(0, roundPesos(orderDiscountTotal - lineTotal))
}

/** Una fila de descuento de la orden (`OrderDiscount`) como la lee la comisión: su importe y su reparto. */
export interface FilaDeDescuentoDeLaOrden {
  amount: Prisma.Decimal | number | string | null
  reparto: unknown
}

/**
 * El descuento de ORDEN de una venta (encargo 04edc5, founder «C»; rediseño tras Codex r1–r4).
 *
 * 🔴 La MISMA cortesía se guarda de dos formas según la pantalla: en Mostrador/«Cobrar» el renglón queda bruto, la cabecera la
 * incluye y una fila ESPEJO la duplica; en Mesas el renglón queda en $0 y ni la cabecera ni ninguna fila la traen. Restarle a la
 * cabecera TODOS los descuentos de renglón (`orderLevelDiscountOf`) borraba el descuento de cuenta en Mesas (5.50 − 20 ⇒ 0) y la
 * comisión por categoría pagaba de más ($55 en vez de $49.50).
 *
 * Desde B2 la cabecera es la suma de sus filas, y cada fila dice si es espejo de un descuento de renglón (`reparto.espejo`). Así
 * que, cuando las filas la explican AL CENTAVO y todas tienen reparto legible, el descuento de orden es la suma de las filas que
 * NO son espejo: no hace falta adivinar qué renglón está en la cabecera. Adivinarlo (por la forma del renglón o por sus espejos)
 * se equivocó en casos raros y restaba dos veces (Codex r1–r4). Si las filas no la explican (orden anterior a B2, «Descuento
 * anterior» sin reparto, delivery, importada, más filas que el tope), la regla de siempre.
 */
export function descuentoDeOrdenDeLaVenta(
  orderDiscountTotal: number,
  lineDiscounts: number[],
  filas: FilaDeDescuentoDeLaOrden[] | null,
): number {
  const deSiempre = orderLevelDiscountOf(orderDiscountTotal, lineDiscounts)
  if (!filas || filas.length === 0) return deSiempre
  let todas = 0
  let deCuenta = 0
  for (const fila of filas) {
    const reparto = leerReparto(fila.reparto)
    if (!reparto) return deSiempre
    const centavos = aCentavos(fila.amount)
    if (centavos < 0) return deSiempre
    todas += centavos
    if (!reparto.espejo) deCuenta += centavos
  }
  if (todas !== aCentavos(orderDiscountTotal)) return deSiempre
  return deCuenta / 100
}

/**
 * 🔴 hz:ab1ad31d:D1 (founder «a», 14-dic): la parte de cada renglón en los descuentos de ORDEN, leída de donde la guardó la venta
 * (`reparto.renglones` de cada fila que no es espejo), como Square: el descuento o el premio de un artículo se queda en él y el de
 * cuenta va por lo que aportó cada renglón. Antes se juntaban y se repartían por neto: un Pan regalado por el premio de sellos y un
 * Café con 10 % daban $45 a cada categoría en vez de $0 y $90.
 *
 * Lo que el reparto no dice —lo que una fila no alcanzó a colocar, o centavos sobre un renglón que ya no los puede tomar (una
 * cortesía que nació después)— se reparte como siempre, en proporción a lo que le queda a cada renglón: así el total de la venta
 * es el de antes. Devuelve null (la regla de siempre, `selectCommissionableLines` por neto) si las filas no explican la cabecera al
 * centavo, alguna no se puede leer, o un reparto nombra un renglón que no está en la venta o pone más que su propia fila. El
 * llamador sólo pasa filas cuando todas caben en la consulta y cada renglón cuadra con su total (`loadOrderCommissionLines`).
 */
export function partesDeOrdenDelReparto(input: {
  lines: Array<{ id: string; gross: number; lineDiscount: number }>
  filas: FilaDeDescuentoDeLaOrden[] | null
  orderDiscountTotal: number
}): number[] | null {
  if (!input.filas || input.filas.length === 0) return null
  const indice = new Map(input.lines.map((line, i) => [line.id, i] as const))
  const constaCents = input.lines.map(() => 0)
  let todasCents = 0
  let sinConstanciaCents = 0
  for (const fila of input.filas) {
    const reparto = leerReparto(fila.reparto)
    if (!reparto) return null
    const centavos = aCentavos(fila.amount)
    if (centavos < 0) return null
    todasCents += centavos
    // La fila espejo duplica un descuento que ya vive en el renglón (`lineDiscount`).
    if (reparto.espejo) continue
    let colocados = 0
    for (const [id, cents] of Object.entries(reparto.renglones)) {
      if (cents === 0) continue
      const i = indice.get(id)
      if (i === undefined) return null
      constaCents[i] += cents
      colocados += cents
    }
    if (colocados > centavos) return null
    sinConstanciaCents += centavos - colocados
  }
  if (todasCents !== aCentavos(input.orderDiscountTotal)) return null

  // En centavos enteros (Codex r1 #2): repartir medio centavo a cada renglón hacía que cada esquema redondeara para arriba y las
  // categorías sumaran $200.00 de una venta de $199.99.
  const netosCents = input.lines.map(line => Math.max(0, aCentavos(line.gross - line.lineDiscount)))
  const aplicadas = constaCents.map((cents, i) => Math.min(cents, netosCents[i]))
  const restoCents = sinConstanciaCents + constaCents.reduce((s, cents, i) => s + cents - aplicadas[i], 0)
  const quedan = netosCents.map((neto, i) => neto - aplicadas[i])
  const delResto = restoCents > 0 && quedan.some(q => q > 0) ? repartirProporcional(restoCents, quedan) : quedan.map(() => 0)
  return aplicadas.map((cents, i) => (cents + delResto[i]) / 100)
}

/**
 * Devuelve las líneas que ESTE esquema comisiona, con el descuento de orden ya
 * repartido entre ellas.
 *
 * Con `partesDeOrden` (D1: el reparto guardado, `partesDeOrdenDelReparto`), cada línea toma la suya. Sin él, la regla de siempre:
 * el prorrateo pesa por el **neto de línea** (bruto − descuento de renglón), no
 * por el bruto: una línea que ya venía descontada absorbe menos del descuento de
 * orden, que es como lo aplica el propio POS (el descuento de orden se calcula
 * sobre `grossSubtotal − itemDiscount`). El denominador es la orden COMPLETA
 * —incluidas las líneas que este esquema no comisiona— para que la suma de las
 * partes sea exactamente el descuento de orden y ningún esquema absorba de más.
 *
 * `cuanto` (hz:4df666f1) toma sólo una fracción de cada línea —lo devuelto, o lo que ya estaba en la cuenta— con su mismo
 * descuento: el prorrateo se hace sobre la orden completa y DESPUÉS se toma la fracción.
 */
export function selectCommissionableLines<L extends OrderLineForCommission>(input: {
  orderLines: L[]
  orderLevelDiscount: number
  /** Alineado con `orderLines`: la parte de cada una en los descuentos de orden. */
  partesDeOrden?: number[] | null
  include: (line: L) => boolean
  /** De 0 a 1; sin él, la línea entera. */
  cuanto?: (line: L) => number
}): CommissionableLine[] {
  const netOf = (line: OrderLineForCommission) => Math.max(0, line.gross - line.lineDiscount)
  const orderNet = input.orderLines.reduce((sum, line) => sum + netOf(line), 0)
  const parteDe = (line: OrderLineForCommission, i: number) =>
    input.partesDeOrden ? input.partesDeOrden[i] : orderNet > 0 ? (input.orderLevelDiscount * netOf(line)) / orderNet : 0

  return input.orderLines.flatMap((line, i) => {
    if (!input.include(line)) return []
    const f = input.cuanto?.(line) ?? 1
    return [
      {
        gross: line.gross * f,
        lineDiscount: line.lineDiscount * f,
        orderDiscountShare: parteDe(line, i) * f,
        tax: line.tax * f,
        taxRate: line.taxRate,
      },
    ]
  })
}
