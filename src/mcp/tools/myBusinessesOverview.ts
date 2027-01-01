import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { DateTime } from 'luxon'
import { z } from 'zod'

import AppError from '@/errors/AppError'
import { enLista } from '@/services/credits/coberturaDelSaldo'
import { cambioDe } from '@/services/dashboard/salesSummaryComparar'
import { AVISOS, type PanelAlert } from '@/services/negocios/avisosDelPanel'
import { armarPanel, type Cifras, type RenglonDeSucursal } from '@/services/negocios/panelDeNegocios.service'
import type { PeriodoPedido } from '@/services/negocios/periodoDelPanel'
import type { PorRevisar } from '@/services/negocios/porRevisar'
import { frasePorRevisar } from '@/services/negocios/porRevisar/frases'
import { sucursalesDeLaOrganizacion } from '@/services/negocios/sucursalesDelDueno'
import { fechaConHora } from '@/utils/datetime'
import { DIA_DE_NEGOCIO_EN_LA_SALIDA } from '@/utils/diaDeNegocio'
import { DIA } from '../dia'
import { createGuard } from '../guard'
import { text } from '../respond'
import type { McpScope } from '../scope'

/** De cada lista viajan éstos y se dice cuántos hay: 500 renglones no caben en una plática. */
const TOPE = 50
/** Cuántas sucursales caben por nombre en la frase de un aviso o en una cuenta. */
const TOPE_EN_LA_FRASE = 20

/** El nombre de cada cifra como la ve el dueño en su panel. */
const NOMBRES: Record<keyof Cifras, string> = {
  netSales: 'Ventas netas',
  grossSales: 'Ventas brutas',
  discounts: 'Descuentos',
  refunds: 'Reembolsos',
  unpaid: 'Sin cobrar',
  transactions: 'Transacciones',
  salesCount: 'Ventas (cuántas)',
  averageSale: 'Venta media',
  collected: 'Cobrado sin propina',
  salesAmount: 'Importe con el que se calcula la Venta media',
}

/** El mismo instante en el reloj de esa zona, con su desfase. */
const enSuHora = (iso: string, zone: string) => DateTime.fromISO(iso, { zone }).toISO({ suppressMilliseconds: true })

function ultimaVenta({ lastSaleAt, timezone }: RenglonDeSucursal): string | null {
  if (lastSaleAt === undefined) return 'No se pudo saber'
  return lastSaleAt === null ? 'Nunca ha vendido' : enSuHora(lastSaleAt, timezone)
}

function frase(aviso: PanelAlert, sucursal: (id: string) => RenglonDeSucursal | undefined): string {
  const deQuien = ({ venueId, since }: { venueId: string; since: string }) => {
    const { name, timezone } = sucursal(venueId) ?? { name: 'Una sucursal', timezone: null }
    return { name, desde: fechaConHora(new Date(since), timezone) }
  }
  if (aviso.type === 'MANY_NO_SALES') {
    const cuales = aviso.venues
      .slice(0, TOPE_EN_LA_FRASE)
      .map(deQuien)
      .map(({ name, desde }) => `${name} (desde el ${desde})`)
    const mas = aviso.venues.length - cuales.length
    return `${aviso.count} de las ${aviso.of} sucursales que en las dos semanas anteriores ya vendían a esta hora llevan ${AVISOS.horasSinVender} horas o más sin vender: ${cuales.join(', ')}${mas > 0 ? ` y ${mas} más` : ''}. Puede ser un día feriado.`
  }
  const { name, desde } = deQuien(aviso)
  return aviso.type === 'NO_SALES'
    ? `${name}: no nos ha llegado ninguna venta hecha después del ${desde}; la semana pasada, en ese rato, llevaba ${aviso.expected}. Puede estar vendiendo sin internet.`
    : `${name}: la terminal «${aviso.terminalName}» no se conecta desde el ${desde}, y la sucursal siguió cobrando.`
}

const SIN_REVISAR: Record<PorRevisar['unread'][number], string> = {
  sales: 'las ventas canceladas y los reembolsos',
  cash: 'la caja',
  stock: 'lo agotado',
}
const enSucursales = (n: number) => `${n} ${n === 1 ? 'sucursal' : 'sucursales'}`

/** El panel de varias sucursales («Todas mis sucursales»), en todos los planes. Sólo en el catálogo libre. */
export function registerMyBusinessesOverviewTool(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)
  server.tool(
    'my_businesses_overview',
    'Todas las sucursales del negocio juntas, con las cifras que el dueño ve en su panel: Ventas netas, Reembolsos, Sin cobrar, Transacciones y Venta media, contra el periodo anterior (un día suelto, contra el mismo día de la semana pasada); las sucursales, de la que más vendió a la que menos; los 5 productos y servicios más vendidos; a qué cuenta se cobró y, sólo con «hoy», los avisos (una sucursal que dejó de vender, una terminal sin conexión) y lo que conviene revisar (cancelaciones y reembolsos de ayer fuera de lo normal, cajas que no cuadraron o se cerraron sin conteo, productos e insumos agotados). Úsala para «¿cómo van mis sucursales?», «¿cómo van mis negocios hoy?», «¿cuánto llevamos entre todas?», «¿cuál vende más?», «¿a qué cuenta entró?» o «¿algo necesita mi atención?». Para UNA sola sucursal usa daily_sales, today_overview o compare_sales_periods con su venueId. daily_sales suma lo cobrado, que no es lo mismo que las Ventas netas: no tienen por qué coincidir. Sólo incluye el negocio de esta conexión y, de él, las sucursales donde esta persona puede ver reportes. Lee `notes` antes de contestar y dile a la persona lo que falta: lo que llega en null no se pudo leer (no es cero), y si `coverage.complete` es falso el total no es el de todas.',
    {
      period: z.enum(['today', 'yesterday', 'custom']).optional().describe('Por default, hoy; con fechas, custom'),
      fromDate: DIA.optional().describe('Sólo con custom: primer día AAAA-MM-DD, incluido'),
      toDate: DIA.optional().describe(
        'Sólo con custom: último día AAAA-MM-DD, incluido (hasta 366 días). Para esta semana o este mes pide el periodo completo, hasta el domingo o el último día del mes: se corta a este momento y se compara hasta la misma hora',
      ),
    },
    async ({ period, fromDate, toDate }) => {
      const kind = period ?? (fromDate || toDate ? 'custom' : 'today')
      if (kind === 'custom' ? !(fromDate && toDate) : fromDate || toDate) {
        return text({
          ok: false,
          error: 'Un periodo con fechas lleva period "custom" y las dos: fromDate y toDate. Hoy y ayer van sin fechas.',
        })
      }
      const pedido: PeriodoPedido = kind === 'custom' ? { period: kind, from: fromDate!, to: toDate! } : { period: kind }

      // De la organización activa y no de todo el alcance: el de un SUPERADMIN son todos los negocios. La lista ya viene sin almacenes.
      const alcance = new Set(scope.allowedVenueIds)
      const todas = await sucursalesDeLaOrganizacion(scope.activeOrg)
      const accesibles = todas.filter(s => alcance.has(s.id))
      const sucursales = accesibles.filter(s => guard.tienePermiso('reports:read', s.id))
      if (sucursales.length === 0) {
        return text({ ok: false, permissionDenied: true, error: 'No puedes ver reportes en ninguna sucursal de esta conexión.' })
      }

      let p: Awaited<ReturnType<typeof armarPanel>>
      try {
        p = await armarPanel(sucursales, pedido, undefined, { puede: guard.tienePermiso })
      } catch (error) {
        if (!(error instanceof AppError) || !error.isOperational) throw error
        return text({ ok: false, error: error.message })
      }

      const porId = new Map(p.venues.map(v => [v.venueId, v]))
      const sinLeer = p.incomplete.map(id => porId.get(id)?.name ?? id)
      const sinPermiso = accesibles.length - sucursales.length
      // De las que esta conexión no alcanza se dice que existen, pero no cuáles ni cuántas.
      const hayOtras = todas.length > accesibles.length
      const leidas = p.venues.length - sinLeer.length
      // Sin una de sus sucursales, el cambio de esa moneda sería contra otra cosa: las dos cifras van, el cambio no (como en el panel).
      const incompletas = new Set(p.venues.filter(v => !v.current).map(v => v.currency))
      const totals = p.totals.map(t => ({
        ...t,
        netSalesChange: incompletas.has(t.currency) ? null : cambioDe(t.current?.netSales, t.compare?.netSales),
      }))
      const sinComparar = totals.filter(t => !t.compare).map(t => t.currency)
      const venues = [...p.venues].sort((a, b) => (b.current?.netSales ?? -Infinity) - (a.current?.netSales ?? -Infinity)).slice(0, TOPE)

      // De la lista completa y no de `p.venues`: una cerrada sin ventas puede traer dinero en una cuenta.
      const suya = new Map(sucursales.map(s => [s.id, s]))
      const cuentas = p.accounts?.accounts ?? []

      // Los productos agotados vienen en el mismo plan que las cancelaciones.
      const { sales = [], cash = [] } = p.review?.withoutPlan ?? {}
      const agotados = sales.some(id => guard.tienePermiso('inventory:read', id))
      const sinPlan = [
        sales.length > 0 &&
          `las ventas canceladas${agotados ? ', los reembolsos y los productos agotados' : ' y los reembolsos'} de ${enSucursales(sales.length)}`,
        cash.length > 0 && `la caja de ${sales.length > 0 ? cash.length : enSucursales(cash.length)}`,
      ].filter(Boolean)
      const nombres = sinLeer.slice(0, TOPE).join(', ') + (sinLeer.length > TOPE ? ` y ${sinLeer.length - TOPE} más` : '')
      const notes = [
        `Sólo incluye el negocio de esta conexión (${sucursales[0].organizationName}) y las sucursales donde puedes ver reportes. Si tienes otro negocio, se consulta con su propia conexión.`,
        sinPermiso > 0 && `No incluye ${sinPermiso} ${sinPermiso === 1 ? 'sucursal' : 'sucursales'} donde no puedes ver reportes.`,
        hayOtras && 'El negocio tiene otras sucursales a las que esta conexión no llega: este total no es el de todo el negocio.',
        sinLeer.length > 0 &&
          `Los totales no están completos y no llevan cambio: no se pudieron leer las ventas de ${nombres}. No es que no hayan vendido.`,
        p.truncated && `Los totales no son de todas: sólo se leyeron ${p.venues.length} de ${p.venuesTotal} sucursales.`,
        sinComparar.length > 0 && `No hay comparación para las cifras en ${sinComparar.join(', ')}: no la calcules.`,
        totals.length > 1 && 'Cada moneda va aparte: no se suman ni se convierten.',
        venues.length < p.venues.length &&
          `Se listan ${venues.length} de ${p.venues.length} sucursales, las que más vendieron; los totales son de todas las leídas. Para ver otra, búscala con list_my_venues y usa daily_sales o compare_sales_periods con su venueId.`,
        p.topProducts === null && 'No se pudieron leer los productos más vendidos: no digas que no hubo.',
        p.alerts === null && 'No se pudieron leer los avisos: no digas que todo está en orden.',
        p.review &&
          '`alerts` y `review` sólo traen lo que esta persona puede ver, y `review` sólo lo que revisa el plan de cada sucursal: que algo no salga no quiere decir que no pasó.',
        !!p.review?.items.length &&
          'En `review`, las ventas canceladas y los reembolsos son de ayer y lo agotado es de este momento: no los mezcles con las cifras de hoy. «Con la sesión de» alguien no quiere decir que lo hizo esa persona.',
        !!p.review?.unread.length &&
          `No se pudo revisar en todas las sucursales: ${enLista(p.review.unread.map(g => SIN_REVISAR[g]))}. No digas que todo está en orden.`,
        sinPlan.length > 0 && `No se revisa, porque su plan no lo trae: ${sinPlan.join(', y ')}.`,
        p.accounts &&
          'Lo de `accounts` lleva propina, ya tiene restados los reembolsos y va antes de comisiones: no coincide con Ventas netas ni con lo que deposita el banco. No incluye depósitos de reservas ni paquetes comprados en línea; `other` trae también tarjetas cobradas en otra terminal. `cash` ya trae el redondeo (`cashRounding`). Una cuenta sin `legalName` puede no tener razón social, tener varias o ser una que no puedes ver: no digas que no tiene.',
        !!p.accounts?.foreign.length && 'Lo de `foreign` no está en `total`: no lo sumes ni lo conviertas.',
        cuentas.length > TOPE && `Se listan ${TOPE} de ${cuentas.length} cuentas, las que más cobraron.`,
        p.accounts === null && 'No se pudo leer a qué cuenta entró: no digas que no hubo.',
      ].filter(Boolean)

      return text({
        business: sucursales[0].organizationName,
        notes,
        coverage: {
          complete: leidas === p.venuesTotal && sinPermiso === 0 && !hayOtras,
          venuesTotal: p.venuesTotal,
          venuesRead: leidas,
          venuesShown: venues.length,
          withoutPermission: sinPermiso,
        },
        asOf: enSuHora(p.asOf, p.period.timezone),
        period: p.period,
        diaDeNegocio: DIA_DE_NEGOCIO_EN_LA_SALIDA,
        labels: NOMBRES,
        totals,
        venues: venues.map(v => ({
          venueId: v.venueId,
          name: v.name,
          state: v.state,
          currency: v.currency,
          current: v.current,
          compareNetSales: v.compare?.netSales ?? null,
          netSalesChange: cambioDe(v.current?.netSales, v.compare?.netSales),
          lastSaleAt: ultimaVenta(v),
        })),
        ...(p.alerts !== undefined && {
          alerts: p.alerts && { total: p.alerts.total, items: p.alerts.items.slice(0, TOPE).map(a => frase(a, id => porId.get(id))) },
        }),
        ...(p.review && {
          review: {
            total: p.review.total,
            items: p.review.items.slice(0, TOPE).map(a => {
              const { currency, name } = suya.get(a.venueId)!
              return frasePorRevisar(a, currency, name)
            }),
          },
        }),
        topProducts: p.topProducts && p.topProducts.map(({ organizationId: _, ...producto }) => producto),
        ...(p.accounts !== undefined && {
          accounts: p.accounts && {
            ...p.accounts,
            accountsTotal: cuentas.length,
            // Sin afiliación o sin razón social el campo no viaja: en null diría que no se pudo leer.
            accounts: cuentas.slice(0, TOPE).map(({ id: _, affiliation, legalName, venueIds, ...cuenta }) => ({
              ...cuenta,
              ...(affiliation && { affiliation }),
              ...(legalName && { legalName }),
              venues: venueIds.slice(0, TOPE_EN_LA_FRASE).map(id => suya.get(id)?.name),
              venuesTotal: venueIds.length,
            })),
          },
        }),
      })
    },
  )
}
