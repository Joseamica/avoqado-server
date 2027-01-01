/**
 * Ventas por canal y por tipo de pedido del Resumen de ventas (carril G, hz:fefa11b6:D4, 22-nov-2026).
 *
 * «¿Cuánto vendí en línea, por Rappi, en el mostrador?» (canal, como el «source/channel» de Square) y «¿en el local, para llevar,
 * a domicilio?» (tipo de pedido, como el «dining option» de Toast). Cada tabla SUMA LA CABECERA de `getSalesSummary` al centavo:
 * son las MISMAS poblaciones de sus consultas 1 (cuentas), 3 (devoluciones), 5/8 (propinas y transacciones), 6 (comisión de
 * Avoqado) y 9 (comisión de terceros), repartidas por la cuenta de cada cobro. La regla de qué cuenta es venta y en qué fecha NO
 * vive aquí: es `salesSummaryPoblacion.ts` y `horaRealDelAparato.ts`. Si la cabecera cambia de regla, esto se cambia con ella; la
 * prueba de integración `sales-summary-canales` y el aviso `[canales] no cuadra` lo detectan.
 *
 * En la base y sin traer filas: dos enunciados con `GROUPING SETS` (canal y tipo), un puñado de renglones.
 * Sólo la vista de ventas (sin filtro de método ni de comercio): en la de movimientos no hay cuentas que repartir.
 */
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { utcTsParam } from '@/utils/sqlDates'
import { sqlRangoHoraReal } from '@/services/shared/horaRealDelAparato'
import { sqlImpuestoQueSeCobraAparte } from '@/services/shared/orderBalance'
import { sqlOrdenSinTarjetasTexto } from '@/services/giftCards/giftCardMarks'
import {
  SQL_COMISION_DEL_COBRO,
  sqlAdelantado,
  sqlCargosDeLaCuenta,
  sqlCobroDeCuentaSinCobrar,
  sqlComisionDeTerceros,
  sqlLateralDelAbono,
  sqlLateralDeLaCuenta,
  sqlNoEsAjusteDeLaApp,
} from '@/services/dashboard/salesSummaryPoblacion'
import { sqlDevueltoDeLoCobradoDeMas } from '@/services/dashboard/devueltoDeLoCobradoDeMas'
import { SQL_LATERAL_DEL_ANTICIPO, sqlPaymentIsNotReservationPrepayment } from '@/services/reservation/reservationPrepaymentMarks'

/** Por dónde entró la venta, en nombres de dueño (los textos viven en el panel y en la tool del MCP). */
export type SalesChannel =
  | 'COUNTER'
  | 'TABLES'
  | 'KIOSK'
  | 'QR'
  | 'ONLINE_STORE'
  | 'WEB_CHECKOUT'
  | 'PAYMENT_LINK'
  | 'PHONE'
  | 'DASHBOARD'
  | 'WORK_ORDERS'
  | 'RAPPI'
  | 'UBER_EATS'
  | 'DIDI_FOOD'
  | 'OTHER_DELIVERY'
  | 'QR_LEGACY'
  | 'OTHER'

/**
 * Cómo se entregó: `Order.type`, salvo dos que no son una forma de entrega. El cobro de un monto (TPV · PAGO RÁPIDO, el checkout
 * web, cripto: un cobro `FAST`) se guarda como `TAKEOUT` y no es «para llevar» (Codex r1 #6): va como `QUICK_PAYMENT`. El QR viejo
 * del sistema anterior no tiene cuenta ni tipo.
 */
export type SalesOrderType = 'DINE_IN' | 'TAKEOUT' | 'DELIVERY' | 'PICKUP' | 'MANUAL_ENTRY' | 'QUICK_PAYMENT' | 'QR_LEGACY' | 'OTHER'

export interface SalesBreakdownRow<K extends string = string> {
  key: K
  /** Las mismas unidades que la cabecera: `grossSales − discounts − refunds = netSales`. */
  grossSales: number
  discounts: number
  refunds: number
  netSales: number
  tips: number
  /** Comisión de Avoqado (`platformFees` de la cabecera). */
  platformFees: number
  /** Comisión de terceros: Rappi, Uber Eats, DiDi, tipos de pago propios (`tenderCommissions`). */
  tenderCommissions: number
  /**
   * Neto cobrado (`totalCollected`): ventas netas + propinas − las dos comisiones − lo «Pagado en línea» al reservar (hz:fa9494ad:D14:
   * venta, no dinero nuevo). Puede diferir $0.01 de su renglón por el reparto.
   */
  totalCollected: number
  /** Cuentas que son venta. `null` en el QR del sistema anterior: sus cobros no traen cuenta. */
  orderCount: number | null
  /** Cobros (sin devoluciones), como `transactionCount`. */
  transactionCount: number
  refundCount: number
}

export interface SalesByChannel {
  byChannel: SalesBreakdownRow<SalesChannel>[]
  byOrderType: SalesBreakdownRow<SalesOrderType>[]
  /** `false` si alguna cifra de las tablas no es la de la cabecera más allá del redondeo (se leyeron en momentos distintos). */
  cuadra: boolean
}

/** Lo que el puente de cobros QR del sistema anterior (un solo negocio) sumó a la cabecera: venta, propina y cobros, sin cuenta. */
export interface LegacyQrAggregate {
  amount: number
  tips: number
  count: number
}

/** Las fuentes de caja, terminal o tablet: «Mesas» si la cuenta tenía mesa, «Mostrador» si no. */
const FUENTES_DEL_LOCAL = new Set(['TPV', 'POS', 'AVOQADO_ANDROID', 'AVOQADO_IOS', 'APP'])

const CANAL_DE_FUENTE: Record<string, SalesChannel> = {
  KIOSK: 'KIOSK',
  QR: 'QR',
  PAYMENT_LINK: 'PAYMENT_LINK',
  PHONE: 'PHONE',
  DASHBOARD_MANUAL: 'DASHBOARD',
  RAPPI: 'RAPPI',
  UBER_EATS: 'UBER_EATS',
  DIDI_FOOD: 'DIDI_FOOD',
  DELIVERY_PLATFORM: 'OTHER_DELIVERY',
}

/**
 * `Order.source` (+ ¿tenía mesa? + ¿por dónde llegó su pedido en línea?) ⇒ canal. `WEB` es la tienda en línea sólo si la cuenta tiene
 * su pedido en línea; si no, es el checkout de un monto (Codex r1 #7). El pedido de la tienda híbrida que llegó por el QR del negocio
 * (`OnlineOrder.channel = 'QR'`) va con el QR del cliente (Codex r2 #3). `pedidoEnLinea`: `null` sin pedido en línea; si lo hay, su
 * `channel` (`'QR'`, `'LINK'`) o `'TIENDA'` en los anteriores a la tienda híbrida. Una fuente que no conocemos va a «Otro canal»:
 * nunca sale de la suma. La de un encargo va en «Encargos» aunque se haya registrado o cobrado por cualquiera de los otros.
 */
export function canalDeLaCuenta(
  source: string,
  tieneMesa: boolean,
  pedidoEnLinea: string | null = null,
  deEncargo: boolean | null = false,
): SalesChannel {
  if (deEncargo) return 'WORK_ORDERS'
  if (FUENTES_DEL_LOCAL.has(source)) return tieneMesa ? 'TABLES' : 'COUNTER'
  if (source === 'WEB') return pedidoEnLinea === 'QR' ? 'QR' : pedidoEnLinea ? 'ONLINE_STORE' : 'WEB_CHECKOUT'
  return CANAL_DE_FUENTE[source] ?? 'OTHER'
}

/** El nombre que ve el dueño (Reportes › Resumen de ventas › Ventas por canal). El panel lo traduce; esto es para el MCP y el respaldo. */
export const NOMBRE_DEL_CANAL: Record<SalesChannel, string> = {
  COUNTER: 'Mostrador',
  TABLES: 'Mesas',
  KIOSK: 'Autoservicio',
  QR: 'QR del cliente',
  ONLINE_STORE: 'Tienda en línea',
  WEB_CHECKOUT: 'Pagos en línea',
  PAYMENT_LINK: 'Ligas de pago',
  PHONE: 'Teléfono',
  DASHBOARD: 'Registradas en el panel',
  WORK_ORDERS: 'Encargos',
  RAPPI: 'Rappi',
  UBER_EATS: 'Uber Eats',
  DIDI_FOOD: 'DiDi Food',
  OTHER_DELIVERY: 'Otras apps de delivery',
  QR_LEGACY: 'QR (sistema anterior)',
  OTHER: 'Otro canal',
}

const comoTexto = (valores: Iterable<string>) => [...valores].map(v => `'${v}'`).join(', ')

/**
 * `canalDeLaCuenta` en SQL, para agrupar en la base (hz:5fad4f26:D21: «Ventas por artículo → Mostrar por: Canal»). Se arma con las
 * MISMAS tablas (`FUENTES_DEL_LOCAL`, `CANAL_DE_FUENTE`), así que el reporte por artículo y el Resumen de ventas no pueden reclasificar
 * una cuenta distinto. `o` = el alias de la cuenta. Los valores vienen de constantes del código, nunca del usuario. Un pedido en línea
 * con `channel = ''` cuenta como sin canal, igual que en `canalDeLaCuenta` (`''` es falso; Codex D21 r1 #2); con `null`, tienda.
 */
export function sqlCanalDeLaCuenta(o: string): string {
  const deFuente = Object.entries(CANAL_DE_FUENTE)
    .map(([fuente, canal]) => `WHEN ${o}.source::text = '${fuente}' THEN '${canal}'`)
    .join('\n      ')
  return `CASE
      WHEN ${o}."workOrderId" IS NOT NULL THEN 'WORK_ORDERS'
      WHEN ${o}.source::text IN (${comoTexto(FUENTES_DEL_LOCAL)}) THEN CASE WHEN ${o}."tableId" IS NOT NULL THEN 'TABLES' ELSE 'COUNTER' END
      WHEN ${o}.source::text = 'WEB' THEN COALESCE(
        (SELECT CASE WHEN oo.channel = 'QR' THEN 'QR' WHEN oo.channel = '' THEN 'WEB_CHECKOUT' ELSE 'ONLINE_STORE' END FROM "OnlineOrder" oo WHERE oo."orderId" = ${o}.id),
        'WEB_CHECKOUT'
      )
      ${deFuente}
      ELSE 'OTHER'
    END`
}

const TIPOS: ReadonlySet<string> = new Set(['DINE_IN', 'TAKEOUT', 'DELIVERY', 'PICKUP', 'MANUAL_ENTRY'])
/** `esCobroDeUnMonto`: la cuenta tiene un cobro `FAST` y ningún renglón (pago rápido, checkout, cripto sin cuenta; Codex r2 #4). */
export function tipoDeLaCuenta(type: string, esCobroDeUnMonto = false): SalesOrderType {
  if (esCobroDeUnMonto) return 'QUICK_PAYMENT'
  return TIPOS.has(type) ? (type as SalesOrderType) : 'OTHER'
}

const CAMPOS_DE_DINERO = [
  'grossSales',
  'discounts',
  'refunds',
  'netSales',
  'tips',
  'platformFees',
  'tenderCommissions',
  'totalCollected',
] as const
type CampoDeDinero = (typeof CAMPOS_DE_DINERO)[number]
type Crudo = Record<CampoDeDinero, number> & {
  orderCount: number | null
  transactionCount: number
  refundCount: number
  /** Lo «Pagado en línea» de sus cuentas: sólo se resta del neto cobrado, no sale como columna. */
  anticipo: number
}

/** Lo que dice la cabecera (`summary` de `getSalesSummary`): cada tabla se reparte hasta sus importes y se compara con sus conteos. */
export type CabeceraDeCanales = Partial<Record<CampoDeDinero, number | null>> & { transactionCount?: number; refundCount?: number }

/**
 * ¿La tabla y la cabecera leyeron lo mismo? Se comparan los importes CRUDOS a 4 decimales (la comisión de Avoqado es de 4 por cobro),
 * antes de redondear: así una comisión real de $0.01 que llegó entre las dos lecturas no pasa por redondeo (Codex r3 #1; r2 #1).
 */
const mismoImporte = (a: number, b: number) => Math.round(a * 1e4) === Math.round(b * 1e4)

const vacio = (): Crudo => ({
  grossSales: 0,
  discounts: 0,
  refunds: 0,
  netSales: 0,
  tips: 0,
  platformFees: 0,
  tenderCommissions: 0,
  totalCollected: 0,
  orderCount: 0,
  transactionCount: 0,
  refundCount: 0,
  anticipo: 0,
})

/**
 * Reparte `total` (en centavos) entre los importes crudos por «mayor residuo»: cada renglón queda redondeado y Σ renglones = el total.
 * Sin esto, la comisión de Avoqado (4 decimales por cobro) daba $0.01 de diferencia entre la tabla y la cabecera con dos canales de
 * $0.005. Los importes se llevan a 4 decimales antes (el ruido de `Number` no decide). Empates: por la llave del renglón, no por el
 * orden en que contestó la base (Codex r2 #2). Exportada para probarla sola.
 */
export function repartirCentavos(crudos: number[], totalEnCentavos: number, llaves: string[] = crudos.map((_, i) => String(i))): number[] {
  const escalados = crudos.map(v => Math.round(v * 1e6) / 1e4)
  const pisos = escalados.map(v => Math.floor(v))
  let faltan = totalEnCentavos - pisos.reduce((s, v) => s + v, 0)
  const orden = escalados
    .map((v, i) => ({ i, resto: Math.round((v - pisos[i]) * 1e4) }))
    .sort((a, b) => b.resto - a.resto || (llaves[a.i] < llaves[b.i] ? -1 : llaves[a.i] > llaves[b.i] ? 1 : 0))
  const out = [...pisos]
  // Normalmente 0 ≤ faltan < renglones (sólo redondeo). Más que eso lo detiene `cerrar` antes de llegar aquí.
  // `Math.abs(…) > 0` y no `!== 0`: con un total que no es número, `!== 0` giraba para siempre (hz:89d0c1e8:D2).
  for (let k = 0; Math.abs(faltan) > 0 && orden.length > 0; k = (k + 1) % orden.length) {
    const paso = faltan > 0 ? 1 : -1
    out[orden[k].i] += paso
    faltan -= paso
  }
  return out
}

/**
 * Centavos de un importe COMO LOS ENSEÑA LA PANTALLA, con el mismo `Intl` que su formateador (`toLocaleString`): redondea la forma
 * decimal más corta del número a la mitad hacia afuera. Ni `Math.round(n * 100)` (Codex r1 #4: 5.984999… se ve $5.98 y da 599) ni
 * `toFixed` (Codex r2 #2: 1.005 se ve $1.01 y `toFixed` da 1.00) lo hacen igual.
 */
const DOS_DECIMALES = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: false })
export const centavosComoSeVen = (n: number): number => Math.round(Number(DOS_DECIMALES.format(n)) * 100)
const centavos = centavosComoSeVen

function cerrar<K extends string>(grupos: Map<K, Crudo>, cabecera: CabeceraDeCanales, ctx: { venueId: string; tabla: string }) {
  const llaves = [...grupos.keys()]
  const crudos = llaves.map(k => grupos.get(k)!)
  const redondeados = new Map<CampoDeDinero, number[]>()
  const descuadres: string[] = []
  for (const campo of CAMPOS_DE_DINERO) {
    const valores = crudos.map(c => c[campo])
    const crudo = valores.reduce((s, v) => s + v, 0)
    // El objetivo es la cifra que enseña la cabecera (Codex r1 #4: su resta en `Number` puede redondear $0.01 distinto), pero sólo
    // si las dos leyeron el mismo importe. Si no, NO se esconde repartiéndolo: la cabecera y la tabla leyeron cosas distintas (una
    // venta o un costo que entró entre las dos lecturas, Codex r2 #1 y r3 #1) y cada renglón dice lo suyo.
    const deLaCabecera = cabecera[campo]
    let objetivo = centavos(crudo)
    if (typeof deLaCabecera === 'number') {
      if (mismoImporte(deLaCabecera, crudo)) objetivo = centavos(deLaCabecera)
      else descuadres.push(`${campo}: cabecera ${deLaCabecera}, tabla ${crudo}`)
    }
    redondeados.set(campo, repartirCentavos(valores, objetivo, llaves))
  }
  for (const conteo of ['transactionCount', 'refundCount'] as const) {
    const propio = crudos.reduce((s, c) => s + c[conteo], 0)
    if (typeof cabecera[conteo] === 'number' && cabecera[conteo] !== propio)
      descuadres.push(`${conteo}: cabecera ${cabecera[conteo]}, tabla ${propio}`)
  }
  if (descuadres.length > 0) logger.error('[canales] no cuadra con la cabecera', { ...ctx, descuadres })
  const filas = llaves
    .map((key, i) => {
      const fila = { key } as SalesBreakdownRow<K>
      for (const campo of CAMPOS_DE_DINERO) fila[campo] = redondeados.get(campo)![i] / 100
      fila.orderCount = crudos[i].orderCount
      fila.transactionCount = crudos[i].transactionCount
      fila.refundCount = crudos[i].refundCount
      return fila
    })
    .filter(f => CAMPOS_DE_DINERO.some(c => f[c] !== 0) || (f.orderCount ?? 0) + f.transactionCount + f.refundCount > 0)
    .sort((a, b) => b.netSales - a.netSales || a.key.localeCompare(b.key))
  return { filas, cuadra: descuadres.length === 0 }
}

type Marcas = {
  source: string | null
  mesa: boolean | null
  en_linea: string | null
  encargo: boolean | null
  tipo: string | null
  monto: boolean | null
  por_tipo: number
}
type FilaDeCuentas = Marcas & {
  bruto: string
  descuentos: string
  promo_centavos: string
  cortesias: string
  cuentas: number
  /** `NULL` si ninguna cuenta del grupo trae anticipo. */
  anticipo: string | null
  /** Lo adelantado de sus encargos; `NULL` si no hay. */
  abono: string | null
  abono_comision: string | null
  abono_terceros: string | null
}
type FilaDeCobros = Marcas & {
  propinas: string
  cobros: number
  comision: string
  terceros: string
  devuelto: string
  reabierto: string
  de_mas: string
  devoluciones: number
  devoluciones_sin_venta: number
}

/**
 * Las marcas de una cuenta `o` que deciden su canal y su tipo: la mesa; por dónde llegó su pedido en línea (sólo en `WEB`; `'TIENDA'`
 * en los pedidos anteriores a la tienda híbrida); si es de un encargo; y si es el cobro de un monto: un cobro `FAST` y ningún renglón (un cobro cripto
 * `FAST` sobre una mesa con productos sigue siendo de la mesa, Codex r2 #4).
 */
const marcasDe = (o: string) => `
  CROSS JOIN LATERAL (
    SELECT (${o}."tableId" IS NOT NULL) AS mesa,
           (CASE WHEN ${o}.source = 'WEB' THEN (SELECT COALESCE(oo.channel, 'TIENDA') FROM "OnlineOrder" oo WHERE oo."orderId" = ${o}.id) END) AS en_linea,
           (${o}."workOrderId" IS NOT NULL) AS encargo,
           (EXISTS (SELECT 1 FROM "Payment" pf WHERE pf."orderId" = ${o}.id AND pf.type = 'FAST')
             AND NOT EXISTS (SELECT 1 FROM "OrderItem" oi WHERE oi."orderId" = ${o}.id)) AS monto
  ) marca`
const AGRUPAR = (o: string) => `GROUP BY GROUPING SETS ((${o}.source, marca.mesa, marca.en_linea, marca.encargo), (${o}.type, marca.monto))`
const COLUMNAS_DE_MARCA = (o: string) =>
  `${o}.source::text AS source, marca.mesa, marca.en_linea, marca.encargo, ${o}.type::text AS tipo, marca.monto, GROUPING(${o}.type)::int AS por_tipo`

/**
 * El desglose por canal y por tipo de pedido del rango, en la vista de ventas.
 *
 * @param zona la de la sucursal y la misma de la cabecera: con ella se decide qué se recibió antes de la venta de un encargo.
 * @param cabecera la `summary` ya calculada: cada columna se reparte hasta su cifra (al centavo de lo que enseña la pantalla).
 * @param legacy lo que el puente QR del sistema anterior ya sumó a la cabecera (renglón «QR (sistema anterior)» en las dos tablas).
 * @param db cliente de lectura: la transacción de la foto única del reporte cuando exista (D17/D18), o el de siempre.
 */
export async function computeSalesByChannel(
  venueId: string,
  start: Date,
  end: Date,
  zona: string,
  opts: { cabecera?: CabeceraDeCanales; legacy?: LegacyQrAggregate | null; db?: Pick<typeof prisma, '$queryRawUnsafe'> } = {},
): Promise<SalesByChannel> {
  const db = opts.db ?? prisma
  const [cuentas, cobros] = await Promise.all([
    // La consulta 1 de la cabecera, con la misma población (cuentas que son venta, sin tarjetas de regalo, por su hora real).
    db.$queryRawUnsafe<FilaDeCuentas[]>(
      `
      SELECT ${COLUMNAS_DE_MARCA('"Order"')},
             COALESCE(SUM("Order".subtotal + ${sqlImpuestoQueSeCobraAparte()} + ${sqlCargosDeLaCuenta('"Order"')}), 0)::text AS bruto,
             COALESCE(SUM(LEAST("Order"."discountAmount", "Order".subtotal)), 0)::text AS descuentos,
             COALESCE(SUM(promo.discount_cents), 0)::text AS promo_centavos,
             COALESCE(SUM(comp.given_away), 0)::text AS cortesias,
             COUNT(*)::int AS cuentas,
             -- hz:fa9494ad:D14: lo «Pagado en línea», igual que la cabecera (misma subconsulta, misma población).
             SUM(anticipo.aplicado)::text AS anticipo,
             SUM(abono.aplicado)::text AS abono,
             SUM(abono.comision)::text AS abono_comision,
             SUM(abono.terceros)::text AS abono_terceros
      FROM "Order"
      ${marcasDe('"Order"')}
      ${sqlLateralDeLaCuenta('"Order"')}
      ${SQL_LATERAL_DEL_ANTICIPO}
      ${sqlLateralDelAbono(zona)}
      LEFT JOIN LATERAL (
        SELECT SUM("discountCents") AS discount_cents FROM "OrderPromotion" WHERE "orderId" = "Order".id
      ) promo ON TRUE
      LEFT JOIN LATERAL (
        SELECT SUM("discountAmount") AS given_away FROM "OrderItem" WHERE "orderId" = "Order".id AND "isCortesia" = TRUE AND total = 0
      ) comp ON TRUE
      WHERE "Order"."venueId" = $1
        AND ${sqlRangoHoraReal('"Order"', utcTsParam(2), utcTsParam(3))}
        -- B3 (hz:fefa11b6:D19): la MISMA regla de la cabecera (sqlLateralDeLaCuenta = sqlCuentaQueEsVenta, una vez por fila):
        -- también la mesa PENDING ya cubierta, que antes se tomaba por borrador.
        AND "Order".status NOT IN ('CANCELLED', 'DELETED')
        AND ${sqlOrdenSinTarjetasTexto('"Order".id')}
        AND cuenta.es_venta
      ${AGRUPAR('"Order"')}
      `,
      venueId,
      start,
      end,
    ),
    // TODOS los cobros del rango con su cuenta, cada métrica con la condición de su consulta en la cabecera: propinas y
    // transacciones (5/8), comisión de Avoqado (6, también filas de costo de cobros no completados), de terceros (9) y
    // devoluciones (3, de cualquier día de venta y con lo que sólo regresó un abono).
    db.$queryRawUnsafe<FilaDeCobros[]>(
      `
      SELECT ${COLUMNAS_DE_MARCA('o')},
             COALESCE(SUM(p."tipAmount") FILTER (WHERE p.status = 'COMPLETED' AND NOT ${sqlCobroDeCuentaSinCobrar('p', zona)}), 0)::text AS propinas,
             (COUNT(*) FILTER (WHERE p.status = 'COMPLETED' AND NOT ${sqlCobroDeCuentaSinCobrar('p', zona)}
                AND p.type IS DISTINCT FROM 'REFUND' AND ${sqlOrdenSinTarjetasTexto('p."orderId"')}
                AND ${sqlPaymentIsNotReservationPrepayment('p').sql}))::int AS cobros,
             COALESCE(SUM(${SQL_COMISION_DEL_COBRO}) FILTER (WHERE (tc."id" IS NOT NULL OR p.status = 'COMPLETED')
                AND NOT ${sqlCobroDeCuentaSinCobrar('p', zona)}), 0)::text AS comision,
             COALESCE(SUM(${sqlComisionDeTerceros('p', false, zona)}) FILTER (WHERE p.status = 'COMPLETED'
                AND p."tenderCommissionAmount" IS NOT NULL), 0)::text AS terceros,
             -- hz:nube0000:naa0573a: sólo la venta devuelta, como la cabecera; la propina devuelta ya baja la columna propinas.
             COALESCE(SUM(p.amount) FILTER (WHERE devolucion.cuenta), 0)::text AS devuelto,
             COALESCE(SUM(p."reopenedAmount") FILTER (WHERE devolucion.cuenta), 0)::text AS reabierto,
             COALESCE(SUM(sobrante.de_mas), 0)::text AS de_mas,
             (COUNT(*) FILTER (WHERE devolucion.cuenta))::int AS devoluciones,
             (COUNT(*) FILTER (WHERE devolucion.cuenta AND (p."reopenedAmount" > 0 OR ABS(p.amount) = sobrante.de_mas)))::int AS devoluciones_sin_venta
      FROM "Payment" p
      JOIN "Order" o ON o.id = p."orderId"
      ${marcasDe('o')}
      LEFT JOIN "TransactionCost" tc ON tc."paymentId" = p.id
      CROSS JOIN LATERAL (
        -- hz:fa9494ad:D14 (Codex c2 #5): el reverso de «Deshacer llegada» no devuelve dinero, como en la cabecera.
        -- hz:2949dded:D2: sólo la que de verdad salió (un reembolso anulado queda FAILED con su importe).
        -- hz:2949dded:D1: sin el ajuste de la app de reparto, que ya bajó la cuenta.
        SELECT (p.type = 'REFUND' AND p.status = 'COMPLETED' AND o.status NOT IN ('CANCELLED', 'DELETED') AND ${sqlOrdenSinTarjetasTexto('o.id')}
          AND ${sqlPaymentIsNotReservationPrepayment('p').sql} AND ${sqlNoEsAjusteDeLaApp('p').sql}
          AND NOT ${sqlAdelantado('p', 'o', zona)}) AS cuenta
      ) devolucion
      -- hz:89d0c1e8:D2: lo que sólo regresó lo cobrado de más; la misma regla que la cabecera.
      CROSS JOIN LATERAL (SELECT (CASE WHEN devolucion.cuenta THEN ${sqlDevueltoDeLoCobradoDeMas('p')} ELSE 0 END) AS de_mas OFFSET 0) sobrante
      WHERE p."venueId" = $1
        AND ${sqlRangoHoraReal('p', utcTsParam(2), utcTsParam(3))}
        -- Sólo los cobros que alguna métrica cuenta (Codex r2 #12): así las marcas no se calculan para intentos que no aportan nada.
        AND (p.status = 'COMPLETED' OR tc."id" IS NOT NULL)
      ${AGRUPAR('o')}
      `,
      venueId,
      start,
      end,
    ),
  ])

  const porCanal = new Map<SalesChannel, Crudo>()
  const porTipo = new Map<SalesOrderType, Crudo>()
  const grupo = (f: Marcas): Crudo => {
    // `por_tipo = 1` ⇒ el renglón es del conjunto del canal (el tipo está agregado); 0 ⇒ del conjunto del tipo.
    const m = (Number(f.por_tipo) === 1 ? porCanal : porTipo) as Map<string, Crudo>
    const llave =
      Number(f.por_tipo) === 1
        ? canalDeLaCuenta(f.source ?? '', f.mesa === true, f.en_linea, f.encargo)
        : tipoDeLaCuenta(f.tipo ?? '', f.monto === true)
    let acc = m.get(llave)
    if (!acc) {
      acc = vacio()
      m.set(llave, acc)
    }
    return acc
  }

  for (const f of cuentas) {
    const acc = grupo(f)
    // Las cortesías y promociones ocultas van a los DOS lados, como `foldGiveawaysIntoSummary`: el neto no se mueve.
    const regalado = Number(f.promo_centavos) / 100 + Number(f.cortesias)
    acc.grossSales += Number(f.bruto) + regalado
    acc.discounts += Number(f.descuentos) + regalado
    acc.orderCount = (acc.orderCount ?? 0) + Number(f.cuentas)
    acc.anticipo += Number(f.anticipo ?? 0) + Number(f.abono ?? 0)
    acc.platformFees += Number(f.abono_comision ?? 0)
    acc.tenderCommissions += Number(f.abono_terceros ?? 0)
  }
  for (const f of cobros) {
    const acc = grupo(f)
    acc.tips += Number(f.propinas)
    acc.transactionCount += Number(f.cobros)
    acc.platformFees += Number(f.comision)
    acc.tenderCommissions += Number(f.terceros)
    // La cabecera: |Σ devoluciones| menos lo que sólo regresó un abono (vuelve a deberse en «Sin cobrar»).
    // hz:89d0c1e8:D2: y menos lo que sólo regresó lo cobrado de más.
    acc.refunds += -Number(f.devuelto) - Number(f.reabierto) - Number(f.de_mas)
    acc.refundCount += Number(f.devoluciones) - Number(f.devoluciones_sin_venta)
  }

  const legacy = opts.legacy
  if (legacy && legacy.count > 0) {
    for (const mapa of [porCanal, porTipo] as Array<Map<string, Crudo>>) {
      const acc = vacio()
      acc.grossSales = legacy.amount
      acc.tips = legacy.tips
      acc.transactionCount = legacy.count
      acc.orderCount = null
      mapa.set('QR_LEGACY', acc)
    }
  }

  for (const mapa of [porCanal, porTipo] as Array<Map<string, Crudo>>) {
    for (const acc of mapa.values()) {
      acc.netSales = acc.grossSales - acc.discounts - acc.refunds
      acc.totalCollected = acc.netSales + acc.tips - acc.platformFees - acc.tenderCommissions - acc.anticipo
    }
  }

  const cabecera = opts.cabecera ?? {}
  const canal = cerrar(porCanal, cabecera, { venueId, tabla: 'canal' })
  const tipo = cerrar(porTipo, cabecera, { venueId, tabla: 'tipo' })
  return { byChannel: canal.filas, byOrderType: tipo.filas, cuadra: canal.cuadra && tipo.cuadra }
}
