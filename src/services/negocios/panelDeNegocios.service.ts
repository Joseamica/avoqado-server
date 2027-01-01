/**
 * El panel de varios negocios en una sola respuesta: el periodo ya cortado, los totales por moneda, las barras y el renglón de cada
 * sucursal salen de las MISMAS filas, así que no pueden discrepar. Lo que no se pudo leer sale `null` y en `incomplete`, nunca en $0.
 *
 * Quien llama ya decidió qué sucursales le tocan a esa persona; aquí sólo se revisa, con `puede`, lo que además pide su propia casilla.
 */
import { DateTime } from 'luxon'

import logger from '@/config/logger'
import { BadRequestError, ServiceUnavailableError } from '@/errors/AppError'
import { avisosDelPanel, type PanelAlerts } from '@/services/negocios/avisosDelPanel'
import { cuentasPorSucursal, type PanelAccounts } from '@/services/negocios/cuentasPorSucursal'
import {
  barrasDe,
  cubetaDe,
  normalizarPeriodo,
  periodoDelPanel,
  type PeriodoPedido,
  type RangoDeZona,
} from '@/services/negocios/periodoDelPanel'
import { porRevisar, type PorRevisar } from '@/services/negocios/porRevisar'
import { topProductos, type TopProduct } from '@/services/negocios/productosDelPanel'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import {
  sumarFilas,
  ultimaVentaPorSucursal,
  ventasPorSucursal,
  type Cubeta,
  type FilaDeVentas,
} from '@/services/negocios/ventasPorSucursal'
import { forEachLegacyPaymentPage, sumsLegacyQrPayments } from '@/services/legacy/qrPayments.legacy.service'
import { diaDeNegocioDe } from '@/utils/diaDeNegocio'
import { zonaDelCalculo } from '@/utils/sanitizeTimezone'

/** Más de éstas no se leen: se quedan las primeras en el orden recibido (por nombre) y `truncated` lo dice. */
export const TOPE_DE_SUCURSALES = 500

export interface Cifras {
  netSales: number
  grossSales: number
  discounts: number
  refunds: number
  /** «Sin cobrar»: lo que deben las cuentas abiertas. */
  unpaid: number
  transactions: number
  /** Ventas: una pagada en varios cobros cuenta una vez. */
  salesCount: number
  /** `salesAmount` entre `salesCount`, ya redondeada: la de varias sucursales sale de sumar las dos, no de estas medias. */
  averageSale: number
  /** Lo cobrado en pesos, sin propina y sin restar reembolsos. */
  collected: number
  /** Lo de esas ventas: lo cobrado, y de un encargo toda su venta el día en que quedó pagado, no sus abonos (hz:57ef22f9). */
  salesAmount: number
}

export interface RenglonDeSucursal {
  venueId: string
  slug: string
  name: string
  organizationId: string
  currency: string
  timezone: string
  state: 'open' | 'suspended' | 'closed' | 'never_sold'
  /** `null` si no se pudo leer (va en `incomplete`). */
  current: Cifras | null
  compare: Cifras | null
  /** No viaja si no se pudo leer; `null` = nunca ha vendido. */
  lastSaleAt?: string | null
}

export interface PanelDeNegocios {
  asOf: string
  /** Los días de negocio que se leyeron, ya cortados, en la zona con más sucursales. */
  period: {
    kind: 'today' | 'yesterday' | 'custom'
    from: string
    to: string
    untilSameTime: boolean
    compareFrom: string
    compareTo: string
    compareMode: 'same_weekday' | 'previous_period'
    /** La zona de esas fechas. */
    timezone: string
  }
  /** Uno por moneda; `null` si no se leyó ninguna sucursal de esa moneda. */
  totals: { currency: string; current: Cifras | null; compare: Cifras | null }[]
  /** Ventas netas. Una moneda sin ninguna sucursal leída no trae barras. */
  series: { unit: Cubeta; currency: string; points: { key: string; current: number; compare: number | null }[] }[]
  organizations: { id: string; name: string }[]
  venues: RenglonDeSucursal[]
  venuesTotal: number
  truncated: boolean
  /** Las sucursales cuya cifra no se pudo leer: los totales no las traen. */
  incomplete: string[]
  /** No viaja si el periodo no es hoy; `null` si no se pudieron leer. */
  alerts?: PanelAlerts | null
  /** Lo que se salió de lo normal ayer, y lo agotado. No viaja si el periodo no es hoy; lo que no se pudo leer va en su `unread`. */
  review?: PorRevisar
  topProducts: TopProduct[] | null
  /** A qué cuenta se cobró. No viaja si no se pidió; `null` si no se pudo leer. */
  accounts?: PanelAccounts | null
}

/** Las filas de una sucursal en los dos periodos; se leen juntas: con un solo lado, el cambio mentiría. */
type Lectura = Record<'actual' | 'comparado', FilaDeVentas[]>

const centavos = (pesos: number) => Math.round(pesos * 100)

function cifrasDe(filas: FilaDeVentas[]): Cifras {
  const { charged: collected, ...total } = sumarFilas(filas)
  return { ...total, collected, averageSale: total.salesCount > 0 ? Math.round(centavos(total.salesAmount) / total.salesCount) / 100 : 0 }
}

/** Falso si no se pudo leer: no se sabe. */
const enCero = (c: Cifras | null) => !!c && Object.values(c).every(n => n === 0)

function estadoDe(status: SucursalDelPanel['status'], nuncaHaVendido: boolean): RenglonDeSucursal['state'] {
  if (status === 'CLOSED') return 'closed'
  if (status === 'SUSPENDED' || status === 'ADMIN_SUSPENDED') return 'suspended'
  return nuncaHaVendido ? 'never_sold' : 'open'
}

/** `null` si truena: un bloque que falla no tumba a los demás. */
async function sinTumbar<R>(que: string, leer: () => Promise<R>): Promise<R | null> {
  try {
    return await leer()
  } catch (error) {
    logger.error(`[PanelDeNegocios] No se pudo leer: ${que}`, { error: error instanceof Error ? error.message : String(error) })
    return null
  }
}

/**
 * Los cobros del QR anterior, que viven en otra base, con las reglas del Resumen de ventas (`getSalesSummary`): cada uno es una venta por
 * su importe, sin propina. Si el puente no contesta completo, truena: lo leído sería una suma corta.
 */
async function cobrosDelQrAnterior(venueId: string, { zona, ...rango }: RangoDeZona, cubeta: Cubeta): Promise<Lectura> {
  const cubetaDelCobro = (hecho: Date) =>
    cubeta === 'hour'
      ? DateTime.fromJSDate(hecho, { zone: zona }).toFormat('HH')
      : diaDeNegocioDe(hecho, zona).slice(0, cubeta === 'day' ? 10 : 7)
  const leer = async ({ desde, hasta }: RangoDeZona['actual']) => {
    const filas: FilaDeVentas[] = []
    const { unavailable } = await forEachLegacyPaymentPage({ startDate: desde.toISOString(), endDate: hasta.toISOString() }, cobros => {
      for (const c of cobros) {
        if (c.status !== 'COMPLETED' || c.type === 'REFUND') continue
        const importe = Number(c.amount)
        filas.push({
          venueId,
          cubeta: cubetaDelCobro(c.createdAt),
          grossSales: importe,
          discounts: 0,
          refunds: 0,
          netSales: importe,
          unpaid: 0,
          transactions: 1,
          salesCount: 1,
          charged: importe,
          salesAmount: importe,
        })
      }
    })
    if (unavailable) throw new Error('el puente no contestó')
    return filas
  }
  return { actual: await leer(rango.actual), comparado: await leer(rango.comparado) }
}

/** Las sucursales de UNA zona. La que no viene en el resultado no se pudo leer. */
async function leerZona(venueIds: string[], rango: RangoDeZona, cubeta: Cubeta): Promise<Map<string, Lectura>> {
  const lecturas = new Map<string, Lectura>(venueIds.map(id => [id, { actual: [], comparado: [] }]))
  const leer = ({ desde, hasta }: RangoDeZona['actual']) => ventasPorSucursal(venueIds, rango.zona, desde, hasta, cubeta)
  const [actual, comparado] = await Promise.all([leer(rango.actual), leer(rango.comparado)])
  for (const f of actual) lecturas.get(f.venueId)!.actual.push(f)
  for (const f of comparado) lecturas.get(f.venueId)!.comparado.push(f)

  for (const id of venueIds.filter(sumsLegacyQrPayments)) {
    const deAqui = lecturas.get(id)!
    const qr = await sinTumbar('los cobros del QR anterior', () => cobrosDelQrAnterior(id, rango, cubeta))
    if (qr) lecturas.set(id, { actual: [...deAqui.actual, ...qr.actual], comparado: [...deAqui.comparado, ...qr.comparado] })
    else lecturas.delete(id)
  }
  return lecturas
}

/** Zona por zona, y no todas a la vez: son seis consultas por zona. */
async function leerVentas(porZona: Map<string, string[]>, rangos: Map<string, RangoDeZona>, cubeta: Cubeta): Promise<Map<string, Lectura>> {
  const lecturas = new Map<string, Lectura>()
  for (const [zona, rango] of rangos) {
    const deLaZona = await sinTumbar(`las ventas de ${zona}`, () => leerZona(porZona.get(zona) ?? [], rango, cubeta))
    deLaZona?.forEach((lectura, id) => lecturas.set(id, lectura))
  }
  return lecturas
}

/** Ventas netas por barra. */
function netasPorBarra(filas: FilaDeVentas[]): (key: string) => number {
  const suma = new Map<string, number>()
  for (const f of filas) suma.set(f.cubeta, (suma.get(f.cubeta) ?? 0) + centavos(f.netSales))
  return key => (suma.get(key) ?? 0) / 100
}

/** `puede` es `guard.tienePermiso`; sin él, es el dueño y ve todo. `sinCuentas`: `accounts` no se lee ni viaja. */
export async function armarPanel(
  sucursales: SucursalDelPanel[],
  p: PeriodoPedido,
  T: Date = new Date(),
  { puede, sinCuentas }: { puede?: (permiso: string, venueId: string) => boolean; sinCuentas?: boolean } = {},
): Promise<PanelDeNegocios> {
  const leidas = sucursales.slice(0, TOPE_DE_SUCURSALES)
  const porZona = new Map<string, string[]>()
  for (const s of leidas) {
    if (!porZona.has(s.timezone)) porZona.set(s.timezone, [])
    porZona.get(s.timezone)!.push(s.id)
  }
  // Primero la zona con más sucursales: decide si las fechas pedidas son «hoy» y qué fecha es «ayer», y sus fechas son las que se enseñan.
  const zonas = [...porZona].sort((a, b) => b[1].length - a[1].length).map(([zona]) => zona)
  if (zonas.length === 0) zonas.push(zonaDelCalculo(null))

  const periodo = normalizarPeriodo(p, zonas[0], T)
  const rangos = new Map<string, RangoDeZona>()
  for (const zona of zonas) {
    const rango = periodoDelPanel(periodo, zona, T)
    if (rango) rangos.set(zona, rango)
  }
  const [principal] = rangos.values()
  if (!principal) throw new BadRequestError('Ese periodo todavía no empieza.')
  const cubeta = cubetaDe(periodo)

  const deCadaZona = [...rangos].map(([zona, { actual }]) => ({ sucursales: leidas.filter(s => s.timezone === zona), ...actual }))
  const [lecturas, ultimas, alerts, review, topProducts, accounts] = await Promise.all([
    leerVentas(porZona, rangos, cubeta),
    sinTumbar('la última venta', () => ultimaVentaPorSucursal(leidas.map(s => s.id))),
    periodo.period === 'today' ? sinTumbar('los avisos', () => avisosDelPanel(leidas, rangos, T, puede)) : null,
    periodo.period === 'today' ? porRevisar(leidas, T, puede) : undefined,
    sinTumbar('los productos', () => topProductos(leidas, rangos)),
    sinCuentas ? undefined : sinTumbar('las cuentas', () => cuentasPorSucursal(deCadaZona, puede)),
  ])
  if (leidas.length > 0 && lecturas.size === 0) {
    throw new ServiceUnavailableError('No se pudieron leer las ventas. Intenta de nuevo.')
  }

  const venues: RenglonDeSucursal[] = []
  const visibles = new Map<string, Lectura[]>() // por moneda, sólo lo que sí se leyó
  let cerradasSinVentas = 0
  for (const s of leidas) {
    // Donde el periodo todavía no empieza no hay nada que leer: ceros de verdad.
    const lectura = rangos.has(s.timezone) ? lecturas.get(s.id) : { actual: [], comparado: [] }
    const current = lectura ? cifrasDe(lectura.actual) : null
    const compare = lectura ? cifrasDe(lectura.comparado) : null
    const sinMovimientos = enCero(current) && enCero(compare)
    if (s.status === 'CLOSED' && sinMovimientos) {
      cerradasSinVentas++
      continue
    }

    const ultima = ultimas?.get(s.id)
    // La del QR anterior pudo vender por allá: sin cobros en esta base no se afirma que nunca ha vendido.
    const nuncaHaVendido = !!ultimas && !ultima && !sumsLegacyQrPayments(s.id)
    venues.push({
      venueId: s.id,
      slug: s.slug,
      name: s.name,
      organizationId: s.organizationId,
      currency: s.currency,
      timezone: s.timezone,
      state: estadoDe(s.status, nuncaHaVendido && sinMovimientos),
      current,
      compare,
      ...((ultima || nuncaHaVendido) && { lastSaleAt: ultima?.toISOString() ?? null }),
    })
    const deLaMoneda = visibles.get(s.currency) ?? []
    if (lectura) deLaMoneda.push(lectura)
    visibles.set(s.currency, deLaMoneda)
  }

  const barras = barrasDe([...rangos.values()], cubeta)
  const totals: PanelDeNegocios['totals'] = []
  const series: PanelDeNegocios['series'] = []
  for (const [currency, deLaMoneda] of visibles) {
    if (deLaMoneda.length === 0) {
      totals.push({ currency, current: null, compare: null })
      continue
    }
    const actual = deLaMoneda.flatMap(l => l.actual)
    const comparado = deLaMoneda.flatMap(l => l.comparado)
    totals.push({ currency, current: cifrasDe(actual), compare: cifrasDe(comparado) })
    const [netas, netasComparadas] = [netasPorBarra(actual), netasPorBarra(comparado)]
    series.push({
      unit: cubeta,
      currency,
      points: barras.map(({ key, compareKey }) => ({
        key,
        current: netas(key),
        compare: compareKey === null ? null : netasComparadas(compareKey),
      })),
    })
  }

  const dia = (instante: Date) => diaDeNegocioDe(instante, principal.zona)
  const nombres = new Map(leidas.map(s => [s.organizationId, s.organizationName]))
  return {
    asOf: T.toISOString(),
    period: {
      kind: periodo.period,
      from: dia(principal.actual.desde),
      to: dia(principal.actual.hasta),
      untilSameTime: [...rangos.values()].some(r => r.untilSameTime),
      compareFrom: dia(principal.comparado.desde),
      compareTo: dia(principal.comparado.hasta),
      compareMode: periodo.period === 'custom' && periodo.from !== periodo.to ? 'previous_period' : 'same_weekday',
      timezone: principal.zona,
    },
    totals,
    series,
    organizations: [...new Set(venues.map(v => v.organizationId))].map(id => ({ id, name: nombres.get(id)! })),
    venues,
    venuesTotal: sucursales.length - cerradasSinVentas,
    truncated: sucursales.length > TOPE_DE_SUCURSALES,
    incomplete: venues.filter(v => !v.current).map(v => v.venueId),
    ...(periodo.period === 'today' && { alerts, review }),
    topProducts,
    ...(accounts !== undefined && { accounts }),
  }
}
