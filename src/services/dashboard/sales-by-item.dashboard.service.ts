/**
 * Sales by Item Dashboard Service
 *
 * Calculates item-level sales metrics for venues.
 * Used by the Sales by Item report in the dashboard.
 *
 * Metrics per item:
 * - itemsSold: Count of OrderItem records (transactions)
 * - unitsSold: Sum of OrderItem.quantity
 * - grossSales: list value sold before discounts (price x units sold, plus
 *   paid modifiers) via the shared lineGrossSql()
 * - discounts: Sum of discountAmount + la parte de cada renglón en los descuentos de cuenta (lineOrderDiscountSql)
 * - netSales: grossSales - discounts
 * - refunds: From refunded orders (tracked separately)
 * - unitsInsidePackages / totalUnits: unidades vendidas como extra ligado al platillo (founder «B», 20-nov; sólo por producto)
 */

import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { BadRequestError } from '@/errors/AppError'
import { sqlOrdenSinTarjetasTexto } from '@/services/giftCards/giftCardMarks'
import { areaDeLaCategoria, areasParaReporte, etiquetaDeSinCategoria } from '@/services/menus/areaDeReportes'
import { claveDeMarca, formaMasUsada, limpiarMarca, SIN_MARCA } from '@/services/menus/marcaDelProducto'
import prisma from '@/utils/prismaClient'
import { sanitizeTimezone } from '@/utils/sanitizeTimezone'
import { localInstantRaw, localWallClockRaw, utcTsParam } from '@/utils/sqlDates'
import { HORA_DE_CORTE, horasDesdeElCorte } from '@/utils/diaDeNegocio'
import { truncarAlNegocioSqlRaw } from '@/utils/diaDeNegocioSql'
import { sqlYaEsVenta } from '@/services/shared/cuentaDeEncargo'
import { sqlHoraReal, sqlRangoHoraReal } from '@/services/shared/horaRealDelAparato'
import { COBRO_QUE_CUBRE } from '@/services/shared/pagadaPeroAbierta'
import { lineGrossSql, lineOrderDiscountSql, lineRevenueSql } from './lineRevenue'
import { NOMBRE_DEL_CANAL, sqlCanalDeLaCuenta, type SalesChannel } from './salesSummaryCanales'
import { sqlColumnasDelCosto, sqlJoinsDelCosto } from './costoDeLoVendido'
import { DIAS_DE_LA_SEMANA } from './sales-summary.dashboard.service'

// ============================================================
// Types
// ============================================================

export type ReportType = 'summary' | 'hours' | 'days' | 'weeks' | 'months' | 'hourlySum' | 'dailySum'

export type GroupByOption =
  | 'none'
  | 'category'
  | 'channel'
  | 'paymentMethod'
  | 'device'
  | 'source'
  | 'serviceOption'
  | 'itemType'
  /** Marca del producto (hz:5fad4f26:D18): un renglón por marca y uno «Sin marca». Ver `juntarPorMarca`. */
  | 'brand'

export interface SalesByItemFilters {
  startDate: string
  endDate: string
  reportType?: ReportType
  groupBy?: GroupByOption
  timezone?: string
  // Hour range filter (optional) - Format: "HH:mm"
  startHour?: string // e.g. "09:00"
  endHour?: string // e.g. "17:00"
  // Optional filters
  categoryId?: string
  productId?: string
  channel?: string
  paymentMethod?: string
  /**
   * «Dentro de paquete» (founder «B», 20-nov). Por omisión sí (con `groupBy = 'none'`). `/mobile` lo apaga: las apps de hoy reciben
   * exactamente lo de siempre, sin renglones ni campos nuevos y sin el candado de plan de los reportes avanzados (Codex r1 #5).
   */
  incluirDentroDePaquete?: boolean
  /**
   * Área de reportes de cada categoría (hz:5fad4f26:D1). Por omisión NO: sólo la pide «Ventas por categoría» del DASHBOARD
   * (`includeReportAreas=true`), y sólo cuenta con `groupBy = 'category'`. «Ventas por artículo → Categoría» y `/mobile` no la
   * usan, así que no pagan su lectura ni reciben el campo.
   */
  incluirAreaDeReportes?: boolean
  /**
   * Día de negocio (hz:117e7d39:D6): las barras por día, semana, mes y día de la semana cortan a las 4:00 a. m. Lo pasa el panel con la
   * marca `diaDeNegocio=1`; `/mobile` no. El filtro de horas no cambia.
   */
  diaDeNegocio?: boolean
  /**
   * Costo de lo vendido, ganancia y margen (hz:5fad4f26:D19, «Ventas por categoría»). Por omisión NO: el costo es un dato sensible
   * y sólo lo recibe quien puede ver el inventario (lo decide el controlador). Funciona con cualquier `groupBy` MENOS `paymentMethod`
   * (Codex D19 #7: entonces una cuenta pagada con dos métodos repetía su costo en cada uno); ahí se ignora. Ver
   * `costoDeLoVendido.ts` para de dónde sale cada costo.
   */
  incluirCosto?: boolean
}

/**
 * Costo de lo vendido de un renglón o de los totales (hz:5fad4f26:D19). Sólo viene si se pidió y se permitió el costo.
 *   · `cost`: real + estimado; `null` si ningún artículo del grupo tiene costo (la pantalla enseña «sin costo», no $0).
 *   · `estimatedCost`: la parte de `cost` que es estimada (costo de HOY de la receta o del producto), para decir «estimado».
 *   · `itemsWithoutCost`: artículos vendidos sin ningún costo; si es mayor que 0 la ganancia del grupo sale de más.
 *   · `netSalesWithCost`: la venta neta de los artículos que SÍ tienen costo.
 *   · `grossProfit`: `netSalesWithCost − cost` (`null` sin costo): lo vendido sin costo no cuenta como ganancia. El margen es
 *     `grossProfit / netSalesWithCost` y lo calcula quien lo enseña (Codex D19 #9: la misma regla en renglón, subtotal y total).
 */
export interface CostoDeLoVendido {
  cost?: number | null
  estimatedCost?: number
  itemsWithoutCost?: number
  /** Venta neta de los artículos CON costo: la base de la ganancia y del margen (`grossProfit / netSalesWithCost`). */
  netSalesWithCost?: number
  grossProfit?: number | null
}

export interface ItemSalesMetrics extends CostoDeLoVendido {
  productId: string | null
  productName: string
  productSku: string | null
  categoryName: string | null
  /**
   * Agrupando por canal (hz:5fad4f26:D21): la clave del canal (`COUNTER`, `TABLES`, `RAPPI`…), la misma del Resumen de ventas, para
   * que el panel la traduzca. `productName` trae el nombre en español como respaldo. Sólo viene con `groupBy = 'channel'`.
   */
  channelKey?: SalesChannel
  unit: string // 'c/u' (cada uno) or 'ea' (each)
  itemsSold: number // COUNT of OrderItems
  unitsSold: number // SUM of quantity
  grossSales: number // list value before discounts (see lineGrossSql)
  discounts: number // SUM of discountAmount
  netSales: number // grossSales - discounts
  /**
   * Qué parte de este renglón se vendió DENTRO de una promoción, con el nombre
   * del combo tal como se cobró (snapshot). Aditivo: sólo viene cuando
   * `groupBy = 'none'` y el producto salió en al menos una promoción.
   *
   * Este reporte sigue el modelo SQUARE — desglosa los COMPONENTES, no el combo
   * ("The Item Sales report shows the individual items from combos sold") — y el
   * reporte de promociones sigue el modelo FUDO/TOAST, el combo como renglón.
   * La decisión del founder (2026-08-18) fue dar las dos vistas SIN switch; esta
   * marca es lo que evita que las dos se lean como contabilidad doble: aquí se
   * ve, en el renglón del refresco, que 12 de sus 30 unidades salieron dentro de
   * «Combo Café + 2 Medialunas».
   */
  promotions?: Array<{ name: string; unitsSold: number; netSales: number }>
  /**
   * Atajo para pintar "dentro de «Combo X»" sin recorrer el arreglo: el nombre
   * cuando TODA la parte promocionada del renglón vino de UNA sola promoción.
   * `null` si vino de varias (ahí la UI dice "en N promociones" y el detalle
   * está en `promotions`) o si el producto nunca se vendió en promoción.
   */
  promotionName?: string | null
  /**
   * Familia (padre) ACTUAL de la variante: los reportes usan el nombre de hoy (spec de variantes §9); el renglón sigue
   * siendo por variante con el nombre de la venta. `null` en un producto suelto o con `groupBy` distinto de `'none'`.
   */
  productGroupId?: string | null
  productGroupName?: string | null
  /**
   * «Dentro de paquete» (founder «B», 20-nov-2026, Flautas): unidades de este platillo que se vendieron como EXTRA ligado a él
   * (`Modifier.linkedProductId`, p. ej. la flauta de papa dentro del paquete) = Σ renglón.quantity × extra.quantity. Aparte de
   * `unitsSold` (que no cambia) y sin dinero: el precio del extra va en el producto principal. Lee la liga ACTUAL del extra
   * (retroactiva). Sólo con `groupBy = 'none'`; ahí viene en todos los renglones (0 si no hay).
   */
  unitsInsidePackages?: number
  /** `unitsSold + unitsInsidePackages`. Sólo con `groupBy = 'none'`. */
  totalUnits?: number
  /**
   * Área de reportes de la categoría del renglón (hz:5fad4f26:D1; `MenuCategory.reportArea`), para que quien lo lee junte varias
   * categorías en un total. Sólo con `groupBy = 'category'` y sólo si ALGUNA categoría del negocio tiene área: ahí viene en todos
   * los renglones (`null` = sin área). Un negocio sin áreas no recibe el campo: su reporte es el de siempre. Se liga por el nombre
   * EXACTO con el que se vendió, que es por lo que agrupa este reporte (una categoría renombrada conserva su nombre viejo en sus
   * ventas de antes, y ese renglón queda sin área); no cambia renglones ni totales.
   */
  reportArea?: string | null
  /**
   * «Mostrar por: Marca» (Codex D18 #9): `true` sólo en el renglón de lo que NO tiene marca (productos sin marca, renglones sin
   * producto o con un producto de otra sucursal). Su `productName` es «Sin marca», pero el panel lo traduce por esta bandera, y una
   * marca real que se llame así es otro renglón, sin la bandera.
   */
  noBrand?: true
}

export interface TimePeriodItemMetrics {
  period: string
  periodLabel?: string
  /**
   * List price: SUM(unitPrice * quantity). Deliberately GROSS — the chart that
   * plots it labels the bar "Ventas brutas", and the table's headline is gross
   * too (Square parity: gross sales and the giveaway shown as separate lines,
   * see `salesGiveaways.ts`).
   */
  grossSales: number
  itemsSold: number
  /**
   * SUM(OrderItem.discountAmount) and grossSales - discounts, per period.
   *
   * The chart used to carry ONLY the gross figure, so there was no way to
   * reconcile a bar against the table's `netSales` column — a period with a
   * combo showed 806 in the bar with nothing explaining the missing 25.
   * Additive: existing consumers keep reading `grossSales` unchanged.
   */
  discounts: number
  netSales: number
}

export interface SalesByItemResponse {
  dateRange: {
    startDate: Date
    endDate: Date
  }
  reportType: ReportType
  items: ItemSalesMetrics[]
  byPeriod?: TimePeriodItemMetrics[]
  totals: CostoDeLoVendido & {
    itemsSold: number
    unitsSold: number
    grossSales: number
    discounts: number
    netSales: number
    /** Sólo con `groupBy = 'none'` (ver `ItemSalesMetrics.unitsInsidePackages`). */
    unitsInsidePackages?: number
    totalUnits?: number
  }
  /** `true` si renglones y totales traen el costo (hz:5fad4f26:D19): se pidió y la persona puede ver el inventario. */
  costIncluded?: true
  /**
   * Sólo viene (en `true`) si se pidieron las áreas de reportes y su lectura falló: las ventas son las de siempre, pero SIN
   * áreas. Así la pantalla lo avisa en vez de enseñar una tabla sin agrupar como si el negocio no tuviera áreas.
   */
  reportAreasUnavailable?: true
}

/**
 * Cómo ENSEÑA este reporte las ventas sin categoría. El SQL de siempre la pone él mismo; cuando el negocio usa áreas de reportes
 * agrupa por el DATO de la categoría (con su `null`) y esta etiqueta se pone después: ver `buildGroupByClause`.
 */
export const SIN_CATEGORIZAR = 'Sin categorizar'

/** Un renglón del query principal (`buildGroupByClause`). */
interface FilaDelReporte {
  productId: string | null
  /** Agrupando por categoría es el DATO de la categoría: `null` en las ventas sin categoría. Por marca, la marca EXACTA o `null`. */
  product_name: string | null
  product_sku: string | null
  category_name: string | null
  channel: string | null
  payment_method: string | null
  source: string | null
  terminal_id: string | null
  product_group_id: string | null
  product_group_name: string | null
  items_sold: number
  units_sold: number
  gross_sales: number | Prisma.Decimal
  discounts: number | Prisma.Decimal
  /** Sólo de `juntarPorMarca`: el renglón de lo que no tiene marca. */
  sin_marca?: boolean
  /** Sólo con el costo pedido (hz:5fad4f26:D19, `sqlColumnasDelCosto`). */
  costo_real?: number | Prisma.Decimal
  costo_estimado?: number | Prisma.Decimal
  sin_costo?: number
  ventas_con_costo?: number | Prisma.Decimal
}

/**
 * «Mostrar por: Marca» (hz:5fad4f26:D18). El SQL agrupa por la marca EXACTA de cada producto (la de HOY: cambiarla mueve también sus
 * ventas de antes, como el área de una categoría); aquí se juntan en un renglón las formas de la MISMA marca, comparadas sin
 * mayúsculas, sin acentos y sin espacios de sobra (`claveDeMarca`). El renglón se enseña con la forma que más artículos vendió (al
 * empate, la primera en orden alfabético). Van juntos en el renglón «Sin marca» (con `sin_marca`) los productos sin marca, los
 * renglones sin producto (un POS externo) y los de un producto de otra sucursal; una marca REAL escrita «Sin marca» es otro renglón
 * (Codex D18 #9). El dinero se suma con precisión decimal; el orden es por mayor venta bruta.
 */
export function juntarPorMarca(filas: readonly FilaDelReporte[]): FilaDelReporte[] {
  const grupos = new Map<
    string,
    {
      formas: Map<string, number>
      items: number
      units: number
      brutas: Prisma.Decimal
      descuentos: Prisma.Decimal
      costoReal: Prisma.Decimal
      costoEstimado: Prisma.Decimal
      ventasConCosto: Prisma.Decimal
      sinCosto: number
      conCosto: boolean
    }
  >()
  for (const fila of filas) {
    const marca = limpiarMarca(fila.product_name)
    const clave = marca === null ? '' : claveDeMarca(marca)
    const grupo = grupos.get(clave) ?? {
      formas: new Map<string, number>(),
      items: 0,
      units: 0,
      brutas: new Prisma.Decimal(0),
      descuentos: new Prisma.Decimal(0),
      costoReal: new Prisma.Decimal(0),
      costoEstimado: new Prisma.Decimal(0),
      ventasConCosto: new Prisma.Decimal(0),
      sinCosto: 0,
      conCosto: false,
    }
    if (clave !== '' && marca !== null) grupo.formas.set(marca, (grupo.formas.get(marca) ?? 0) + Number(fila.items_sold ?? 0))
    grupo.items += Number(fila.items_sold ?? 0)
    grupo.units += Number(fila.units_sold ?? 0)
    grupo.brutas = grupo.brutas.plus(fila.gross_sales ?? 0)
    grupo.descuentos = grupo.descuentos.plus(fila.discounts ?? 0)
    // Con el costo pedido (hz:5fad4f26:D19) cada fila trae sus tres columnas; se suman igual que el dinero.
    if (fila.sin_costo !== undefined) {
      grupo.conCosto = true
      grupo.costoReal = grupo.costoReal.plus(fila.costo_real ?? 0)
      grupo.costoEstimado = grupo.costoEstimado.plus(fila.costo_estimado ?? 0)
      grupo.ventasConCosto = grupo.ventasConCosto.plus(fila.ventas_con_costo ?? 0)
      grupo.sinCosto += Number(fila.sin_costo ?? 0)
    }
    grupos.set(clave, grupo)
  }
  return [...grupos]
    .map(([clave, g]) => ({ nombre: clave === '' ? SIN_MARCA : formaMasUsada(g.formas), sinMarca: clave === '', g }))
    .sort((a, b) => b.g.brutas.comparedTo(a.g.brutas) || a.nombre.localeCompare(b.nombre))
    .map(({ nombre, sinMarca, g }) => ({
      productId: null,
      product_name: nombre,
      product_sku: null,
      category_name: null,
      channel: null,
      payment_method: null,
      source: null,
      terminal_id: null,
      product_group_id: null,
      product_group_name: null,
      items_sold: g.items,
      units_sold: g.units,
      gross_sales: g.brutas.toNumber(),
      discounts: g.descuentos.toNumber(),
      ...(sinMarca ? { sin_marca: true } : {}),
      ...(g.conCosto
        ? {
            costo_real: g.costoReal.toNumber(),
            costo_estimado: g.costoEstimado.toNumber(),
            sin_costo: g.sinCosto,
            ventas_con_costo: g.ventasConCosto.toNumber(),
          }
        : {}),
    }))
}

/** «HH:mm» de inicio y fin → minutos del día. `null` si falta una o no se entiende: el reporte sale sin filtro. */
function minutosDelHorario(startHour?: string, endHour?: string): [desde: number, hasta: number] | null {
  if (!startHour || !endHour) return null
  const [desde, hasta] = [startHour, endHour].map(hhmm => {
    const [hora, minuto = 0] = hhmm.split(':').map(Number)
    return hora * 60 + minuto
  })
  return [desde, hasta].every(m => m >= 0 && m < 1440) ? [desde, hasta] : null
}

/**
 * «Horas de los informes diarios», al MINUTO y con los dos extremos completos: de 06:00 a 14:18 llega hasta las 14:18:59, y de 00:00 a
 * 23:59 es el día entero. Antes comparaba sólo la hora: «hasta las 14:18» contaba hasta las 14:59 y no cuadraba con el corte de caja.
 * Si pasa de medianoche (20:00 a 02:00) son dos tramos. Los paréntesis son obligatorios: sin ellos el OR soltaría los demás filtros
 * (negocio, rango, canceladas). `reloj` es la hora de la venta en la zona del negocio. Sólo números llegan al SQL.
 */
function sqlFiltroDeHoras(reloj: string, startHour?: string, endHour?: string): string {
  const horario = minutosDelHorario(startHour, endHour)
  if (!horario) return ''
  const [desde, hasta] = horario
  const minuto = `EXTRACT(HOUR FROM ${reloj}) * 60 + EXTRACT(MINUTE FROM ${reloj})`
  if (desde > hasta) return `AND (${minuto} >= ${desde} OR ${minuto} <= ${hasta})`
  return `AND ${minuto} BETWEEN ${desde} AND ${hasta}`
}

/**
 * Minutos que se recorre el rango para que un horario quede entero en una sola fecha. Con el corte a las 4:00:
 * - Si pasa de medianoche, en la fecha en que EMPIEZA (como Square), sin tomar la madrugada de la noche anterior: de 22:00 a 06:00 el
 *   día empieza 121 minutos después; de 03:00 a 02:59, 60 antes; de 20:00 a 02:00 ya cabe y es 0.
 * - Si no pasa pero el corte le cae dentro (hz:08222a89:D3), donde cae su mayor parte; al empate, en su propia fecha: de 03:00 a 11:00,
 *   60 antes (su mañana); de 01:00 a 05:00, 61 después (la noche anterior de un bar). «Desde las 00:00» es el inicio que trae la
 *   pantalla, «desde que empieza el día», y no se mueve: de 00:00 a 23:59 suma lo mismo que «Todo el día».
 * El panel hace la MISMA cuenta para decir qué día se lee (`AvisoDeHoras.tsx` de avoqado-web-dashboard): si cambia aquí, cambia allá.
 */
export function recorridoDelHorario(startHour?: string, endHour?: string, diaDeNegocio = false): number {
  const horario = minutosDelHorario(startHour, endHour)
  if (!horario) return 0
  const [desde, hasta] = horario
  const corte = diaDeNegocio ? HORA_DE_CORTE * 60 : 0
  const atras = desde - corte
  const adelante = hasta + 1 - corte
  if (desde > hasta) return Math.min(atras, Math.max(0, adelante))
  if (desde === 0 || desde >= corte || hasta < corte) return 0
  return -atras <= adelante ? atras : adelante
}

/**
 * Las órdenes y renglones que cuentan en este reporte: UNA definición para artículos, promociones, «Dentro de paquete» y barras,
 * para que ninguna consulta cuente órdenes distintas. Usa `o` (Order) y `oi` (OrderItem), y los parámetros $1 venue, $2/$3 rango.
 */
function ordenesDelReporte(hourFilterClause: string): string {
  return `o."venueId" = $1
      AND ${sqlRangoHoraReal('o', utcTsParam(2), utcTsParam(3))}
      AND o.status NOT IN ('CANCELLED')
      AND o."paymentStatus" NOT IN ('REFUNDED')
      AND oi."removedAt" IS NULL
      AND ${sqlOrdenSinTarjetasTexto('o.id')}
      AND ${sqlYaEsVenta('o')}
      ${hourFilterClause}`
}

// ============================================================
// Main Service Function
// ============================================================

/**
 * Get sales by item for a venue within a date range
 */
export async function getSalesByItem(venueId: string, filters: SalesByItemFilters): Promise<SalesByItemResponse> {
  const {
    startDate,
    endDate,
    reportType = 'summary',
    groupBy = 'none',
    timezone: rawTimezone = 'America/Mexico_City',
    startHour,
    endHour,
    incluirDentroDePaquete = true,
    incluirAreaDeReportes = false,
    incluirCosto: pidioCosto = false,
  } = filters
  const incluirCosto = pidioCosto && groupBy !== 'paymentMethod'

  // SECURITY: Sanitize timezone to prevent SQL injection
  const timezone = sanitizeTimezone(rawTimezone)

  // Validate dates
  const parsedStartDate = new Date(startDate)
  const parsedEndDate = new Date(endDate)

  if (isNaN(parsedStartDate.getTime())) {
    throw new BadRequestError(`Invalid startDate: ${startDate}`)
  }
  if (isNaN(parsedEndDate.getTime())) {
    throw new BadRequestError(`Invalid endDate: ${endDate}`)
  }

  // El rango que se lee; el que se contesta (`dateRange`) sigue siendo el que se pidió.
  const recorrido = recorridoDelHorario(startHour, endHour, filters.diaDeNegocio) * 60_000
  const desde = new Date(parsedStartDate.getTime() + recorrido)
  const hasta = new Date(parsedEndDate.getTime() + recorrido)

  logger.info('Calculating sales by item', { venueId, startDate, endDate, reportType, groupBy, startHour, endHour })

  // ============================================================
  // Query Item Sales Aggregation
  // ============================================================

  // Área de reportes (hz:5fad4f26:D1): sólo si se pide (lo hace «Ventas por categoría») y sólo agrupando por categoría. Se lee
  // ANTES del query porque decide cómo se agrupa: con áreas, por el DATO de la categoría. Si la lectura falla (`null`) las ventas
  // salen como siempre y la respuesta lo dice.
  const areas = groupBy === 'category' && incluirAreaDeReportes ? await areasParaReporte(venueId, 'ventas por categoría') : undefined

  // Build query based on groupBy option
  const { selectFields, groupByFields, orderByField } = buildGroupByClause(groupBy, !!areas?.size)

  // Forma de pago (hz:dffff673:D5): UNA por cuenta, nunca un JOIN directo a `Payment`, que repetía cada renglón por cada cobro.
  const paymentJoin = groupBy === 'paymentMethod' ? `CROSS JOIN LATERAL (${sqlFormaDePagoDeLaCuenta()}) fdp` : ''

  // Add Terminal JOIN only when grouping by device
  const terminalJoin = groupBy === 'device' ? 'LEFT JOIN "Terminal" t ON t.id = o."terminalId"' : ''

  // Canal (hz:5fad4f26:D21): la cuenta no guarda su canal; se deduce con la regla del Resumen de ventas (fuente, mesa, pedido en
  // línea). Antes leía `o.channel`, una columna que no existe, y el reporte contestaba 500.
  const channelJoin = groupBy === 'channel' ? `CROSS JOIN LATERAL (SELECT ${sqlCanalDeLaCuenta('o')} AS canal) cnl` : ''
  // Marca (Codex D18 #1): sólo la de un producto DE ESTA sucursal. La base permite que un renglón apunte al producto de otra (una
  // cotización copia el id), y su marca no le pertenece a este reporte: ese renglón queda en «Sin marca». Join propio, sólo por marca,
  // para que las demás vistas lean exactamente lo de siempre.
  const brandJoin = groupBy === 'brand' ? 'LEFT JOIN "Product" pb ON pb.id = oi."productId" AND pb."venueId" = o."venueId"' : ''

  const hourFilterClause = sqlFiltroDeHoras(localWallClockRaw(timezone, sqlHoraReal('o')), startHour, endHour)

  // Main query: aggregate sales by product or grouped dimension
  // Uses denormalized fields (productName, productSku, categoryName) for reliability
  // Some POS-synced orders may not have Product records linked
  const itemSalesQuery = `
    SELECT
      ${selectFields}
      COUNT(oi.id)::integer as items_sold,
      SUM(oi.quantity)::integer as units_sold,
      COALESCE(SUM(${lineGrossSql()}), 0) as gross_sales,
      COALESCE(SUM(oi."discountAmount" + ${lineOrderDiscountSql()}), 0) as discounts
      ${incluirCosto ? sqlColumnasDelCosto(`${lineGrossSql()} - (oi."discountAmount" + ${lineOrderDiscountSql()})`) : ''}
    FROM "OrderItem" oi
    INNER JOIN "Order" o ON o.id = oi."orderId"
    LEFT JOIN "Product" p ON p.id = oi."productId"
    LEFT JOIN "MenuCategory" mc ON mc.id = p."categoryId"
    LEFT JOIN "ProductGroup" pg ON pg.id = p."productGroupId" AND pg."venueId" = o."venueId"
    ${paymentJoin}
    ${terminalJoin}
    ${channelJoin}
    ${brandJoin}
    ${incluirCosto ? sqlJoinsDelCosto() : ''}
    WHERE ${ordenesDelReporte(hourFilterClause)}
    GROUP BY ${groupByFields}
    ORDER BY ${orderByField} DESC
  `

  const filasDelSql = await prisma.$queryRawUnsafe<FilaDelReporte[]>(itemSalesQuery, venueId, desde, hasta)
  // Por marca (hz:5fad4f26:D18) el SQL agrupa por la marca EXACTA y aquí se juntan las formas de la misma marca («Coca-Cola» y
  // «coca-cola») y los productos sin marca en «Sin marca». Los demás agrupados reciben las filas del SQL tal cual.
  const itemSalesResults = groupBy === 'brand' ? juntarPorMarca(filasDelSql) : filasDelSql

  // ============================================================
  // Promotion attribution (Square parity: components, marked)
  // ============================================================
  // Sólo tiene sentido en el desglose por PRODUCTO: en un agrupado por canal o
  // método de pago, "dentro de «Combo X»" no le pertenece a ningún renglón.
  // «Dentro de paquete» (founder «B», 20-nov): igual que la promoción, sólo le pertenece a un renglón de PRODUCTO.
  const [promotionAttribution, insidePackages] =
    groupBy === 'none'
      ? await Promise.all([
          getPromotionAttribution(venueId, desde, hasta, hourFilterClause),
          incluirDentroDePaquete ? getUnitsInsidePackages(venueId, desde, hasta, hourFilterClause) : null,
        ])
      : [new Map<string, Array<{ name: string; unitsSold: number; netSales: number }>>(), null]

  // Con áreas se agrupa por el dato de la categoría, así que una categoría real llamada «Sin categorizar» y las ventas sin
  // categoría son dos renglones: sólo en ese caso el segundo se enseña con otro nombre, para que no salgan dos iguales.
  const sinCategoria = areas?.size
    ? etiquetaDeSinCategoria(
        SIN_CATEGORIZAR,
        itemSalesResults.map(row => row.category_name),
      )
    : SIN_CATEGORIZAR

  // Transform results based on groupBy
  const items: ItemSalesMetrics[] = itemSalesResults.map(row => {
    const grossSales = Number(row.gross_sales)
    const discounts = Number(row.discounts)

    // Determine display name based on groupBy
    let displayName = row.product_name ?? ''
    if (groupBy === 'category') {
      displayName = row.category_name || sinCategoria
    } else if (groupBy === 'channel') {
      displayName = NOMBRE_DEL_CANAL[row.channel as SalesChannel] ?? NOMBRE_DEL_CANAL.OTHER
    } else if (groupBy === 'paymentMethod') {
      displayName = formatPaymentMethodName(row.payment_method)
    } else if (groupBy === 'source') {
      displayName = formatSourceName(row.source)
    } else if (groupBy === 'device') {
      // Device uses Terminal name directly from the query result
      displayName = row.product_name ?? '' // Already set to t.name or 'Sin terminal asignado'
    }

    const fromPromotions: Array<{ name: string; unitsSold: number; netSales: number }> | undefined =
      groupBy === 'none' ? promotionAttribution.get(attributionKey(row.productId, displayName)) : undefined

    return {
      productId: groupBy === 'none' ? row.productId : null,
      productName: displayName,
      productSku: groupBy === 'none' ? row.product_sku : null,
      categoryName: groupBy === 'none' ? row.category_name : null,
      ...(groupBy === 'channel'
        ? { channelKey: (row.channel as SalesChannel) in NOMBRE_DEL_CANAL ? (row.channel as SalesChannel) : 'OTHER' }
        : {}),
      productGroupId: row.product_group_id ?? null,
      productGroupName: row.product_group_name ?? null,
      unit: 'c/u',
      itemsSold: Number(row.items_sold),
      unitsSold: Number(row.units_sold),
      grossSales,
      discounts,
      netSales: grossSales - discounts,
      ...(groupBy === 'brand' && row.sin_marca ? { noBrand: true as const } : {}),
      ...(incluirCosto ? costoDelGrupo(row, Number(row.items_sold)) : {}),
      ...(fromPromotions && fromPromotions.length > 0
        ? {
            promotions: fromPromotions,
            promotionName: fromPromotions.length === 1 ? fromPromotions[0].name : null,
          }
        : {}),
    }
  })

  if (insidePackages) {
    // Cada platillo recibe lo de paquete UNA vez, en un renglón ELEGIDO sin depender del orden del SQL (Codex r1 #12): si lo
    // renombraron tiene varios renglones; gana el que lleva su nombre de HOY, si no el de más unidades, y al empate el nombre.
    const destino = new Map<string, ItemSalesMetrics>()
    for (const item of items) {
      const dentro = item.productId ? insidePackages.get(item.productId) : undefined
      if (!dentro) continue
      const actual = destino.get(item.productId!)
      if (!actual || renglonPreferido(item, actual, dentro.productName)) destino.set(item.productId!, item)
    }
    for (const item of items) {
      const dentro = item.productId && destino.get(item.productId) === item ? insidePackages.get(item.productId) : undefined
      item.unitsInsidePackages = dentro?.units ?? 0
      item.totalUnits = item.unitsSold + item.unitsInsidePackages
    }
    // Un platillo que sólo se vendió dentro de paquetes entra como renglón nuevo, con 0 sueltas y $0.
    for (const [productId, d] of insidePackages) {
      if (destino.has(productId)) continue
      items.push({
        productId,
        productName: d.productName,
        productSku: d.productSku,
        categoryName: d.categoryName,
        productGroupId: d.productGroupId,
        productGroupName: d.productGroupName,
        unit: 'c/u',
        itemsSold: 0,
        unitsSold: 0,
        grossSales: 0,
        discounts: 0,
        netSales: 0,
        unitsInsidePackages: d.units,
        totalUnits: d.units,
      })
    }
  }

  // El área de cada renglón, por el DATO de su categoría (agrupando por categoría, `items` va en el mismo orden que el SQL): las
  // ventas SIN categoría llegan en `null` y no reciben área, y una categoría real que se llame «Sin categorizar» conserva la suya.
  // No toca renglones ni totales.
  if (areas?.size) {
    items.forEach((item, i) => {
      item.reportArea = areaDeLaCategoria(areas, itemSalesResults[i].category_name)
    })
  }

  // ============================================================
  // Calculate Totals
  // ============================================================

  const totals: SalesByItemResponse['totals'] = items.reduce(
    (acc, item) => ({
      itemsSold: acc.itemsSold + item.itemsSold,
      unitsSold: acc.unitsSold + item.unitsSold,
      grossSales: acc.grossSales + item.grossSales,
      discounts: acc.discounts + item.discounts,
      netSales: acc.netSales + item.netSales,
    }),
    { itemsSold: 0, unitsSold: 0, grossSales: 0, discounts: 0, netSales: 0 },
  )
  // El dinero de los totales se suma con precisión decimal sobre lo que devolvió el SQL y se convierte a número una sola vez, en
  // TODAS las vistas (Codex D18 #2). Como flotantes, $63.05 + 100 g a $10.05/kg (1.005) dan 64.05499999999999 ($64.05), mientras
  // que juntando (por marca, o con áreas) daba 64.055 ($64.06): el mismo periodo cambiaba de total al cambiar «Mostrar por». Los
  // renglones agregados por «Dentro de paquete» no llevan dinero, así que no cambian la suma.
  const sumaExacta = (campo: 'gross_sales' | 'discounts') =>
    filasDelSql.reduce((acc, row) => acc.plus(row[campo] ?? 0), new Prisma.Decimal(0))
  const brutasExactas = sumaExacta('gross_sales')
  const descuentosExactos = sumaExacta('discounts')
  totals.grossSales = brutasExactas.toNumber()
  totals.discounts = descuentosExactos.toNumber()
  totals.netSales = brutasExactas.minus(descuentosExactos).toNumber()
  if (incluirCosto) {
    // Los totales del costo, igual que los del dinero: sumados en decimal sobre lo que devolvió el SQL (hz:5fad4f26:D19).
    Object.assign(
      totals,
      costoDelGrupo(
        {
          costo_real: filasDelSql.reduce((acc, row) => acc.plus(row.costo_real ?? 0), new Prisma.Decimal(0)),
          costo_estimado: filasDelSql.reduce((acc, row) => acc.plus(row.costo_estimado ?? 0), new Prisma.Decimal(0)),
          sin_costo: filasDelSql.reduce((acc, row) => acc + Number(row.sin_costo ?? 0), 0),
          ventas_con_costo: filasDelSql.reduce((acc, row) => acc.plus(row.ventas_con_costo ?? 0), new Prisma.Decimal(0)),
        },
        totals.itemsSold,
      ),
    )
  }
  if (insidePackages) {
    totals.unitsInsidePackages = items.reduce((acc, item) => acc + (item.unitsInsidePackages ?? 0), 0)
    totals.totalUnits = totals.unitsSold + totals.unitsInsidePackages
  }

  // ============================================================
  // Time-Period Breakdown (for charts)
  // ============================================================

  let byPeriod: TimePeriodItemMetrics[] | undefined

  if (reportType !== 'summary') {
    byPeriod = await calculateTimePeriodItemMetrics(venueId, desde, hasta, reportType, timezone, startHour, endHour, filters.diaDeNegocio)
  }

  logger.info('Sales by item calculated', {
    venueId,
    itemCount: items.length,
    totalGrossSales: totals.grossSales,
    reportType,
    periodsCount: byPeriod?.length,
  })

  return {
    dateRange: {
      startDate: parsedStartDate,
      endDate: parsedEndDate,
    },
    reportType,
    items,
    byPeriod,
    totals,
    ...(areas === null ? { reportAreasUnavailable: true as const } : {}),
    ...(incluirCosto ? { costIncluded: true as const } : {}),
  }
}

/**
 * El costo de un grupo (renglón o totales) a partir de sus columnas del SQL (hz:5fad4f26:D19), en decimal: costo = real + estimado,
 * ganancia = (brutas − descuentos) − costo. Si NINGÚN artículo del grupo tiene costo, costo y ganancia son `null` («sin costo»), no
 * $0 con 100 % de margen.
 */
export function costoDelGrupo(
  fila: Pick<FilaDelReporte, 'costo_real' | 'costo_estimado' | 'sin_costo' | 'ventas_con_costo'>,
  articulos: number,
): Required<CostoDeLoVendido> {
  const real = new Prisma.Decimal(fila.costo_real ?? 0)
  const estimado = new Prisma.Decimal(fila.costo_estimado ?? 0)
  const sinCosto = Number(fila.sin_costo ?? 0)
  const costo = real.plus(estimado)
  const nadaConCosto = articulos > 0 && sinCosto >= articulos
  const ventasConCosto = new Prisma.Decimal(fila.ventas_con_costo ?? 0)
  return {
    cost: nadaConCosto ? null : costo.toNumber(),
    estimatedCost: estimado.toNumber(),
    itemsWithoutCost: sinCosto,
    netSalesWithCost: ventasConCosto.toNumber(),
    grossProfit: nadaConCosto ? null : ventasConCosto.minus(costo).toNumber(),
  }
}

// ============================================================
// Helper: Promotion attribution ("dentro de «Combo X»")
// ============================================================

/**
 * Llave de merge con el renglón del reporte. El query principal agrupa por
 * `oi."productId"` + el nombre denormalizado, y `productId` puede ser NULL
 * (líneas de POS externo que nunca tuvieron `Product`), así que la llave usa
 * AMBOS y nunca sólo el id.
 */
function attributionKey(productId: string | null, productName: string): string {
  return `${productId ?? ''}|${productName}`
}

/**
 * Cuánto de cada producto se vendió DENTRO de una promoción, por nombre de
 * promoción tal como se cobró.
 *
 * 🔑 El nombre sale de `OrderPromotion.snapshotJson`, no de `Promotion.name`:
 * renombrar un combo no puede reescribir lo que el cliente vio en un período ya
 * cerrado (Square documenta esa misma trampa en sus reportes de descuentos).
 *
 * NO cambia ningún total: las líneas ya estaban contadas en el query principal
 * — esto sólo dice de dónde vinieron.
 */
async function getPromotionAttribution(
  venueId: string,
  startDate: Date,
  endDate: Date,
  hourFilterClause: string,
): Promise<Map<string, Array<{ name: string; unitsSold: number; netSales: number }>>> {
  const query = `
    SELECT
      oi."productId" as "productId",
      COALESCE(oi."productName", p.name, 'Sin descripción') as product_name,
      COALESCE(NULLIF(op."snapshotJson"->>'name', ''), pr.name, 'Promoción') as promotion_name,
      SUM(oi.quantity)::integer as units_sold,
      COALESCE(SUM(${lineRevenueSql()}), 0) as net_sales
    FROM "OrderItem" oi
    INNER JOIN "Order" o ON o.id = oi."orderId"
    INNER JOIN "OrderPromotion" op ON op.id = oi."orderPromotionId"
    LEFT JOIN "Promotion" pr ON pr.id = op."promotionId"
    LEFT JOIN "Product" p ON p.id = oi."productId"
    WHERE ${ordenesDelReporte(hourFilterClause)}
    GROUP BY oi."productId", COALESCE(oi."productName", p.name, 'Sin descripción'),
             COALESCE(NULLIF(op."snapshotJson"->>'name', ''), pr.name, 'Promoción')
    ORDER BY net_sales DESC
  `

  const rows = await prisma.$queryRawUnsafe<
    Array<{
      productId: string | null
      product_name: string
      promotion_name: string
      units_sold: number
      net_sales: number | bigint | { toNumber?: () => number }
    }>
  >(query, venueId, startDate, endDate)

  const byProduct = new Map<string, Array<{ name: string; unitsSold: number; netSales: number }>>()
  for (const row of rows) {
    const key = attributionKey(row.productId, row.product_name)
    const list = byProduct.get(key) ?? []
    const raw = row.net_sales
    const netSales =
      raw === null || raw === undefined
        ? 0
        : typeof raw === 'object' && typeof (raw as { toNumber?: () => number }).toNumber === 'function'
          ? (raw as { toNumber: () => number }).toNumber()
          : Number(raw)
    list.push({ name: row.promotion_name, unitsSold: Number(row.units_sold ?? 0), netSales })
    byProduct.set(key, list)
  }
  return byProduct
}

// ============================================================
// Helper: «Dentro de paquete» (founder «B», 20-nov-2026)
// ============================================================

/**
 * ¿`a` es mejor renglón que `b` para llevar lo de paquete de su platillo? Su nombre de hoy, luego más unidades, y al empate un orden
 * fijo por nombre, SKU y categoría vendidos: lo que separa dos renglones del mismo platillo en la consulta principal (Codex r2 #4: un
 * SKU cambiado deja dos renglones con el mismo nombre y las mismas unidades).
 */
function renglonPreferido(a: ItemSalesMetrics, b: ItemSalesMetrics, nombreDeHoy: string): boolean {
  const aHoy = a.productName === nombreDeHoy
  const bHoy = b.productName === nombreDeHoy
  if (aHoy !== bHoy) return aHoy
  if (a.unitsSold !== b.unitsSold) return a.unitsSold > b.unitsSold
  const llave = (r: ItemSalesMetrics) => [r.productName, r.productSku ?? '', r.categoryName ?? '']
  const [la, lb] = [llave(a), llave(b)]
  for (let i = 0; i < la.length; i++) if (la[i] !== lb[i]) return la[i] < lb[i]
  // Mismo nombre, SKU y categoría a la vista (p. ej. una venta de delivery sin categoría guardada junto a una de la TPV, Codex r3 #4):
  // decide lo que sí se ve distinto en la fila. Si hasta eso empata, las dos filas se ven idénticas y da igual cuál lo lleve.
  if (a.grossSales !== b.grossSales) return a.grossSales > b.grossSales
  if (a.discounts !== b.discounts) return a.discounts < b.discounts
  return a.itemsSold > b.itemsSold
}

/**
 * Unidades de cada platillo vendidas como EXTRA ligado a él (`Modifier.linkedProductId`): Σ renglón.quantity × extra.quantity, con
 * los MISMOS filtros de órdenes que las unidades sueltas (`ordenesDelReporte`). Sólo unidades: no lee ni un precio. La liga que
 * cuenta es la ACTUAL del extra (el renglón vendido no la copia), así que ligar o desligar hoy mueve el pasado: aceptado.
 * El platillo ligado tiene que ser del mismo negocio. Una consulta agregada: a lo más un renglón por platillo del negocio, igual que la
 * consulta principal del reporte, y SIN `LIMIT` (un tope recortaría renglones y totales sin salida para el usuario, Codex r1 #6).
 * La lee también la herramienta MCP `package_component_sales`, para que el asistente y la pantalla den el mismo número.
 */
export async function getUnitsInsidePackages(
  venueId: string,
  startDate: Date,
  endDate: Date,
  hourFilterClause: string,
): Promise<
  Map<
    string,
    {
      units: number
      productName: string
      productSku: string | null
      categoryName: string | null
      productGroupId: string | null
      productGroupName: string | null
    }
  >
> {
  const query = `
    SELECT
      lp.id as "productId",
      lp.name as product_name,
      lp.sku as product_sku,
      COALESCE(mc.name, 'Sin categorizar') as category_name,
      lp."productGroupId" as product_group_id,
      pg.name as product_group_name,
      SUM(oi.quantity * oim.quantity)::integer as units_inside
    FROM "OrderItemModifier" oim
    INNER JOIN "OrderItem" oi ON oi.id = oim."orderItemId"
    INNER JOIN "Order" o ON o.id = oi."orderId"
    INNER JOIN "Modifier" m ON m.id = oim."modifierId"
    INNER JOIN "Product" lp ON lp.id = m."linkedProductId" AND lp."venueId" = o."venueId"
    LEFT JOIN "MenuCategory" mc ON mc.id = lp."categoryId"
    LEFT JOIN "ProductGroup" pg ON pg.id = lp."productGroupId" AND pg."venueId" = o."venueId"
    WHERE ${ordenesDelReporte(hourFilterClause)}
      AND m."linkedProductId" IS NOT NULL
    GROUP BY lp.id, lp.name, lp.sku, mc.name, lp."productGroupId", pg.name
    ORDER BY units_inside DESC, lp.id
  `
  const rows = await prisma.$queryRawUnsafe<
    Array<{
      productId: string
      product_name: string
      product_sku: string | null
      category_name: string | null
      product_group_id: string | null
      product_group_name: string | null
      units_inside: number
    }>
  >(query, venueId, startDate, endDate)
  return new Map(
    rows.map(r => [
      r.productId,
      {
        units: Number(r.units_inside ?? 0),
        productName: r.product_name,
        productSku: r.product_sku ?? null,
        categoryName: r.category_name ?? null,
        productGroupId: r.product_group_id ?? null,
        productGroupName: r.product_group_name ?? null,
      },
    ]),
  )
}

// ============================================================
// Helper: Calculate Time-Period Item Metrics
// ============================================================

/**
 * Calculate item sales metrics grouped by time period (for chart display)
 */
async function calculateTimePeriodItemMetrics(
  venueId: string,
  startDate: Date,
  endDate: Date,
  reportType: ReportType,
  timezone: string,
  startHour?: string,
  endHour?: string,
  diaDeNegocio = false,
): Promise<TimePeriodItemMetrics[]> {
  // SECURITY: Sanitize timezone to prevent SQL injection
  const safeTz = sanitizeTimezone(timezone)

  // Determine SQL grouping based on reportType
  let groupByExpression: string
  let orderByExpression: string

  // Venue wall clock of the UTC column. A single `AT TIME ZONE tz` read the stored UTC value
  // as if it were local time: a 20:00 sale was bucketed on the next day, at hour 02.
  // D1 (tras D93 «B»): la hora REAL de la venta (la del aparato si se hizo sin internet; si no, la llegada), igual que el Resumen.
  const wall = localWallClockRaw(safeTz, sqlHoraReal('o'))
  // Para saber de qué DÍA es: con un horario que el corte partiría, el de su fecha (`recorridoDelHorario`).
  const recorrido = recorridoDelHorario(startHour, endHour, diaDeNegocio)
  const horaDelDia = recorrido ? `(${sqlHoraReal('o')} - INTERVAL '${recorrido} minutes')` : sqlHoraReal('o')
  const wallDelDia = localWallClockRaw(safeTz, horaDelDia)

  // Time-based periods are returned as the INSTANT the bucket starts (midnight / hour on the
  // venue clock): formatPeriod/formatPeriodLabel and the dashboard format them in the venue zone.
  switch (reportType) {
    case 'hours':
      groupByExpression = localInstantRaw(safeTz, `DATE_TRUNC('hour', ${wall})`)
      orderByExpression = 'period'
      break
    case 'days':
      groupByExpression = diaDeNegocio
        ? truncarAlNegocioSqlRaw(safeTz, horaDelDia, 'day')
        : localInstantRaw(safeTz, `DATE_TRUNC('day', ${wallDelDia})`)
      orderByExpression = 'period'
      break
    case 'weeks':
      groupByExpression = diaDeNegocio
        ? truncarAlNegocioSqlRaw(safeTz, horaDelDia, 'week')
        : localInstantRaw(safeTz, `DATE_TRUNC('week', ${wallDelDia})`)
      orderByExpression = 'period'
      break
    case 'months':
      groupByExpression = diaDeNegocio
        ? truncarAlNegocioSqlRaw(safeTz, horaDelDia, 'month')
        : localInstantRaw(safeTz, `DATE_TRUNC('month', ${wallDelDia})`)
      orderByExpression = 'period'
      break
    case 'hourlySum':
      // Group by hour of day (0-23)
      groupByExpression = `EXTRACT(HOUR FROM ${wall})`
      orderByExpression = 'period'
      break
    case 'dailySum':
      // Group by day of week (0=Sunday, 6=Saturday); con el día de negocio, la 1:30 del sábado es viernes (hz:117e7d39:D6)
      groupByExpression = `EXTRACT(DOW FROM ${wallDelDia}${diaDeNegocio ? ` - INTERVAL '${HORA_DE_CORTE} hours'` : ''})`
      orderByExpression = 'period'
      break
    default:
      return []
  }

  const hourFilterClause = sqlFiltroDeHoras(wall, startHour, endHour)

  // Query item sales grouped by period
  const periodMetricsQuery = `
    SELECT
      ${groupByExpression} as period,
      COALESCE(SUM(${lineGrossSql()}), 0) as gross_sales,
      COALESCE(SUM(oi."discountAmount" + ${lineOrderDiscountSql()}), 0) as discounts,
      COALESCE(SUM(${lineRevenueSql()}), 0) as net_sales,
      COUNT(oi.id)::integer as items_sold
    FROM "OrderItem" oi
    INNER JOIN "Order" o ON o.id = oi."orderId"
    WHERE ${ordenesDelReporte(hourFilterClause)}
    GROUP BY ${groupByExpression}
    ORDER BY ${orderByExpression}
  `

  const periodMetrics = await prisma.$queryRawUnsafe<
    Array<{
      period: Date | number
      gross_sales: number | bigint | { toNumber?: () => number }
      discounts: number | bigint | { toNumber?: () => number }
      net_sales: number | bigint | { toNumber?: () => number }
      items_sold: number
    }>
  >(periodMetricsQuery, venueId, startDate, endDate)

  // Helper to convert gross_sales to number (handles Decimal/BigInt from Prisma)
  const toNumber = (value: number | bigint | { toNumber?: () => number } | null | undefined): number => {
    if (value === null || value === undefined) return 0
    if (typeof value === 'object' && value.toNumber) return value.toNumber()
    if (typeof value === 'bigint') return Number(value)
    return Number(value)
  }

  // For summary report types (hourlySum, dailySum), fill in missing periods with zeros
  // Las horas van desde el corte; con un horario que pasa de medianoche o al que el corte le cae dentro, desde la suya: 22, 23, 0… o
  // 3, 4, 5…, y no el final antes que el principio.
  const horario = minutosDelHorario(startHour, endHour)
  const desdeLaSuya = horario !== null && (horario[0] > horario[1] || recorrido !== 0)
  const allPeriods = generateAllPeriods(reportType, desdeLaSuya ? Math.floor(horario[0] / 60) : diaDeNegocio ? HORA_DE_CORTE : 0)

  if (allPeriods.length > 0) {
    // Create map for quick lookup
    const metricsMap = new Map(periodMetrics.map(p => [Number(p.period), p]))

    // Generate result with all periods (filling zeros for missing)
    const result: TimePeriodItemMetrics[] = allPeriods.map(periodValue => {
      const metrics = metricsMap.get(periodValue)
      return {
        period: formatPeriod(periodValue, reportType, timezone),
        periodLabel: formatPeriodLabel(periodValue, reportType, timezone),
        grossSales: toNumber(metrics?.gross_sales),
        discounts: toNumber(metrics?.discounts),
        netSales: toNumber(metrics?.net_sales),
        itemsSold: Number(metrics?.items_sold || 0),
      }
    })

    logger.info('Period metrics (summary mode)', {
      count: result.length,
      totalGrossSales: result.reduce((acc, r) => acc + r.grossSales, 0),
    })

    return result
  }

  // For regular report types (hours, days, weeks, months), return data directly from query
  const result: TimePeriodItemMetrics[] = periodMetrics.map(p => ({
    period: formatPeriod(p.period, reportType, timezone),
    periodLabel: formatPeriodLabel(p.period, reportType, timezone),
    grossSales: toNumber(p.gross_sales),
    discounts: toNumber(p.discounts),
    netSales: toNumber(p.net_sales),
    itemsSold: Number(p.items_sold),
  }))

  logger.info('Period metrics (regular mode)', {
    count: result.length,
    sample: result.slice(0, 3),
    totalGrossSales: result.reduce((acc, r) => acc + r.grossSales, 0),
  })

  return result
}

/**
 * Generate all periods for summary report types (to show $0 for missing periods)
 */
function generateAllPeriods(reportType: ReportType, primeraHora: number): number[] {
  switch (reportType) {
    case 'hourlySum':
      // All 24 hours: 0-23; con el día de negocio (hz:117e7d39:D6), desde el corte: 4…23, 0…3
      return horasDesdeElCorte(primeraHora)
    case 'dailySum':
      // All 7 days: 0=Sunday to 6=Saturday
      return Array.from({ length: 7 }, (_, i) => i)
    default:
      // For other report types, return empty (use actual data)
      return []
  }
}

/**
 * Format period value for API response
 */
function formatPeriod(period: Date | number, reportType: ReportType, _timezone: string): string {
  if (reportType === 'hourlySum') {
    // Hour of day (0-23)
    return String(period).padStart(2, '0') + ':00'
  }
  if (reportType === 'dailySum') {
    // Day of week (0=Sunday)
    const days = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday']
    return days[Number(period)] || String(period)
  }
  // ISO date string for time-based periods
  if (period instanceof Date) {
    return period.toISOString()
  }
  return String(period)
}

/**
 * Format human-readable period label
 */
function formatPeriodLabel(period: Date | number, reportType: ReportType, timezone: string): string {
  if (reportType === 'hourlySum') {
    const hour = Number(period)
    const suffix = hour >= 12 ? 'PM' : 'AM'
    const displayHour = hour === 0 ? 12 : hour > 12 ? hour - 12 : hour
    return `${displayHour}:00 ${suffix}`
  }
  if (reportType === 'dailySum') {
    const dia = formatPeriod(period, reportType, timezone)
    return DIAS_DE_LA_SEMANA[dia] ?? dia
  }
  if (period instanceof Date) {
    // Format based on report type
    const options: Intl.DateTimeFormatOptions = { timeZone: timezone }
    switch (reportType) {
      case 'hours':
        options.hour = '2-digit'
        options.minute = '2-digit'
        options.day = 'numeric'
        options.month = 'short'
        break
      case 'days':
        options.weekday = 'short'
        options.day = 'numeric'
        options.month = 'short'
        break
      case 'weeks':
        options.day = 'numeric'
        options.month = 'short'
        break
      case 'months':
        options.month = 'long'
        options.year = 'numeric'
        break
    }
    return period.toLocaleDateString('es-MX', options)
  }
  return String(period)
}

// ============================================================
// Helper: Build GroupBy SQL Clause
// ============================================================

interface GroupByClause {
  selectFields: string
  groupByFields: string
  orderByField: string
}

/**
 * Con qué se pagó la cuenta `o`, UNA respuesta por cuenta (hz:dffff673:D5). Pagada con dos formas distintas es `SPLIT`, un renglón
 * propio, como Square («Dividir forma de pago», visto el 27-dic-2026): repartirla dejaría piezas en fracciones.
 *   · Cuenta el cobro que cubre la cuenta (`COBRO_QUE_CUBRE`: ni rechazado, ni en proceso, ni devolución), sin lo que su devolución
 *     volvió a deber (`reopenedAmount`: un abono devuelto ya no paga nada). Uno de $0 sólo dice la forma si no hay otro.
 *   · Las formas que crea el negocio se guardan todas como `OTHER`: cada tipo de pago es una distinta.
 *   · Sin cobros, una cuenta que todavía debe es `UNPAID`; una pagada que no guardó su cobro sigue en `OTHER`.
 */
function sqlFormaDePagoDeLaCuenta(): string {
  return `SELECT CASE
        WHEN COUNT(DISTINCT (c.method, c.tipo)) FILTER (WHERE c.vigente > 0) > 1 THEN 'SPLIT'
        ELSE COALESCE(
          MIN(c.method) FILTER (WHERE c.vigente > 0),
          MIN(c.method) FILTER (WHERE c.amount <= 0),
          CASE WHEN o."paymentStatus" = 'PAID' THEN 'OTHER' ELSE 'UNPAID' END
        )
      END AS forma
      FROM (
        SELECT p.method::text AS method, p.amount, CASE WHEN p.method = 'OTHER' THEN COALESCE(p."tenderTypeId", '') END AS tipo,
          p.amount - COALESCE((
            SELECT SUM(r."reopenedAmount") FROM "Payment" r
            WHERE r."orderId" = o.id AND r.status = 'COMPLETED' AND r.type = 'REFUND' AND r."processorData"->>'originalPaymentId' = p.id
          ), 0) AS vigente
        FROM "Payment" p WHERE p."orderId" = o.id AND ${COBRO_QUE_CUBRE}
      ) c`
}

/**
 * Build SQL SELECT, GROUP BY, and ORDER BY clauses based on groupBy option
 *
 * `categoriaPorDato` (hz:5fad4f26:D1, sólo con `groupBy = 'category'`): el negocio usa áreas de reportes, así que se agrupa por el
 * DATO de la categoría, con su `null`, y la etiqueta «Sin categorizar» se pone al armar el renglón. Así una categoría real con ese
 * nombre es un renglón (con su área) y las ventas sin categoría son otro (sin área). Sin áreas el SQL es el de siempre, letra por
 * letra: quien no las usa (un negocio sin áreas, «Ventas por artículo», las apps) recibe exactamente lo mismo que antes.
 */
function buildGroupByClause(groupBy: GroupByOption, categoriaPorDato = false): GroupByClause {
  switch (groupBy) {
    case 'category': {
      const categoria = categoriaPorDato
        ? 'COALESCE(oi."categoryName", mc.name)'
        : `COALESCE(oi."categoryName", mc.name, 'Sin categorizar')`
      return {
        selectFields: `
          NULL as "productId",
          ${categoria} as product_name,
          NULL as product_sku,
          ${categoria} as category_name,
          NULL as channel,
          NULL as payment_method,
          NULL as source,
          NULL as terminal_id,
          NULL as product_group_id,
          NULL as product_group_name,
        `,
        groupByFields: categoria,
        orderByField: 'gross_sales',
      }
    }

    case 'channel':
      return {
        selectFields: `
          NULL as "productId",
          cnl.canal as product_name,
          NULL as product_sku,
          NULL as category_name,
          cnl.canal as channel,
          NULL as payment_method,
          NULL as source,
          NULL as terminal_id,
          NULL as product_group_id,
          NULL as product_group_name,
        `,
        groupByFields: 'cnl.canal',
        orderByField: 'gross_sales',
      }

    case 'paymentMethod':
      return {
        selectFields: `
          NULL as "productId",
          fdp.forma as product_name,
          NULL as product_sku,
          NULL as category_name,
          NULL as channel,
          fdp.forma as payment_method,
          NULL as source,
          NULL as terminal_id,
          NULL as product_group_id,
          NULL as product_group_name,
        `,
        groupByFields: 'fdp.forma',
        orderByField: 'gross_sales',
      }

    case 'source':
      // source is an OrderSource enum (TPV, QR, WEB, APP, PHONE, POS)
      // Cast to text to allow grouping
      return {
        selectFields: `
          NULL as "productId",
          COALESCE(o.source::text, 'TPV') as product_name,
          NULL as product_sku,
          NULL as category_name,
          NULL as channel,
          NULL as payment_method,
          COALESCE(o.source::text, 'TPV') as source,
          NULL as terminal_id,
          NULL as product_group_id,
          NULL as product_group_name,
        `,
        groupByFields: "COALESCE(o.source::text, 'TPV')",
        orderByField: 'gross_sales',
      }

    case 'device':
      // Device groupBy uses the actual Terminal table
      // Groups by terminal ID and shows terminal name for each device
      // Orders without terminalId are grouped as "Sin terminal asignado"
      return {
        selectFields: `
          NULL as "productId",
          COALESCE(t.name, 'Sin terminal asignado') as product_name,
          NULL as product_sku,
          NULL as category_name,
          NULL as channel,
          NULL as payment_method,
          NULL as source,
          o."terminalId" as terminal_id,
          NULL as product_group_id,
          NULL as product_group_name,
        `,
        groupByFields: 'o."terminalId", t.name',
        orderByField: 'gross_sales',
      }

    case 'brand':
      // Marca del producto (hz:5fad4f26:D18): la de HOY, del producto (no se copia a la venta). `juntarPorMarca` junta después las
      // formas de una misma marca y los renglones sin marca o sin producto.
      return {
        selectFields: `
          NULL as "productId",
          pb.brand as product_name,
          NULL as product_sku,
          NULL as category_name,
          NULL as channel,
          NULL as payment_method,
          NULL as source,
          NULL as terminal_id,
          NULL as product_group_id,
          NULL as product_group_name,
        `,
        groupByFields: 'pb.brand',
        orderByField: 'gross_sales',
      }

    case 'none':
    default:
      // Default: group by product (original behavior)
      return {
        selectFields: `
          oi."productId",
          COALESCE(oi."productName", p.name, 'Sin descripción') as product_name,
          oi."productSku" as product_sku,
          COALESCE(oi."categoryName", mc.name, 'Sin categorizar') as category_name,
          NULL as channel,
          NULL as payment_method,
          NULL as source,
          NULL as terminal_id,
          p."productGroupId" as product_group_id,
          pg.name as product_group_name,
        `,
        // p."productGroupId" and pg.name follow from oi."productId" (one Product, one ProductGroup), so they never split a row.
        groupByFields: 'oi."productId", oi."productName", oi."productSku", oi."categoryName", p.name, mc.name, p."productGroupId", pg.name',
        orderByField: 'gross_sales',
      }
  }
}

// ============================================================
// Helper: Format Display Names
// ============================================================

/**
 * Format payment method name for display
 */
function formatPaymentMethodName(paymentMethod: string | null): string {
  const methodMap: Record<string, string> = {
    SPLIT: 'Varias formas de pago',
    UNPAID: 'Sin cobrar',
    CASH: 'Efectivo',
    BANK_TRANSFER: 'Transferencia',
    DIGITAL_WALLET: 'Cartera digital',
    CRYPTOCURRENCY: 'Cripto',
    OTHER: 'Otro',
    CREDIT_CARD: 'Tarjeta de Crédito',
    DEBIT_CARD: 'Tarjeta de Débito',
  }
  return methodMap[paymentMethod || 'OTHER'] || paymentMethod || 'Otro'
}

/**
 * Format source/device name for display
 * OrderSource enum: TPV, QR, WEB, APP, PHONE, POS
 */
function formatSourceName(source: string | null): string {
  const sourceMap: Record<string, string> = {
    TPV: 'Terminal (TPV)',
    QR: 'Código QR',
    WEB: 'Sitio Web',
    APP: 'Aplicación Móvil',
    PHONE: 'Pedido Telefónico',
    POS: 'Punto de Venta (POS)',
  }
  return sourceMap[source || 'TPV'] || source || 'Terminal (TPV)'
}
