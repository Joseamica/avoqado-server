import { NOMBRE_DEL_TIPO } from '@/mcp/tools/salesByChannel'
import type { ExportColumnDef } from '@/services/dashboard/export.helpers'
import { taparContacto } from '@/lib/contactoDelCliente'
import { aBooleanoWithVoids, amountFilterFromQuery } from '@/services/dashboard/listSummary.shared'
import {
  buscandoSinContacto,
  countOrdersForExportHasta,
  fetchOrdersExportPage,
  type OrderFilters,
} from '@/services/dashboard/order.dashboard.service'
import { facturaDeLaVenta } from '@/services/fiscal/facturaDeLaVenta'
import { beneficiarioDeLaVenta } from '@/services/shared/beneficiarioDeLaVenta'
import { marcadaAntesDePagarse, queDiceLaMarca } from '@/services/shared/cuentaDeEncargo'
import type { BusinessCategory } from '@/utils/businessCategory'
import { categoryOfVenueType } from '@/utils/venueTypeCategory'
import { fechaEnElArchivo } from '../horaDelNegocio'
import { construirWhereKeyset, fecha, lista, str } from './comun'
import type { Exportador } from './types'

export type FilaOrden = Awaited<ReturnType<typeof fetchOrdersExportPage>>[number]

/** La misma clienta que enseña la columna «Cliente» del panel (`clienteDeLaVenta.ts`); sin clienta, el nombre de la cuenta. */
function nombreParaExportar(r: FilaOrden): string {
  const deLaLista = r.orderCustomers[0]
  const ficha = beneficiarioDeLaVenta(deLaLista?.isPrimary ? deLaLista.customer : null, r.customer) ?? deLaLista?.customer
  if (!ficha) return r.customerName ?? ''
  // El nombre de la cuenta puede ser el de la clienta anterior: el POS lo conserva al cambiarla.
  return (
    [ficha.firstName, ficha.lastName]
      .map(p => p?.trim())
      .filter(Boolean)
      .join(' ') || 'Cliente sin nombre'
  )
}

/** Fuera de los giros de comida «En el local» y «Para llevar» no dicen nada: va la palabra del giro (`order` en `sector-terminology.ts` del panel). */
const PALABRA_DEL_GIRO: Record<Exclude<BusinessCategory, 'FOOD_SERVICE'>, string> = {
  RETAIL: 'Venta',
  SERVICES: 'Cita/Orden',
  HOSPITALITY: 'Reservación',
  ENTERTAINMENT: 'Entrada',
  OTHER: 'Venta',
}

/** El tipo con el nombre que enseña la lista de Pedidos (`useNombreDelTipo` del panel); hz:0dc01bdd:D8. Uno nuevo sale tal cual. */
function nombreDelTipo(r: FilaOrden): string {
  // Un pago rápido se guarda TAKEOUT, pero no es «Para llevar».
  if (r.orderNumber?.startsWith('FAST-')) return 'Venta sin productos'
  // El panel trata al hotel con restaurante como comida (`deriveBusinessCategory`); aquí, igual.
  const giro = r.venue.type === 'HOTEL_RESTAURANT' ? 'FOOD_SERVICE' : categoryOfVenueType(r.venue.type)
  if (giro !== 'FOOD_SERVICE' && (r.type === 'DINE_IN' || r.type === 'TAKEOUT')) return PALABRA_DEL_GIRO[giro]
  return NOMBRE_DEL_TIPO[r.type] ?? r.type ?? ''
}

/** Los de la columna «Estatus» del panel (`statuses` de `locales/es/orders.json`). */
const NOMBRE_DEL_ESTATUS: Record<string, string> = {
  PENDING: 'Pendiente',
  CONFIRMED: 'Confirmado',
  PREPARING: 'En Preparación',
  READY: 'Listo',
  COMPLETED: 'Completado',
  CANCELLED: 'Cancelado',
}

/**
 * La factura que cuenta de la venta (la misma regla de «Ya facturada»), como la enseña Facturas; la global no cuenta. hz:eebc2dd4:D1
 * El encargo que facturó el contador lo dice: vacía, quien factura con este archivo lo facturaría otra vez.
 */
function facturaParaExportar(r: FilaOrden): string {
  const actual = facturaDeLaVenta(r.cfdis)
  if (!actual) return r.invoicedOutsideAt ? queDiceLaMarca(marcadaAntesDePagarse(r), r.quedoCents ?? 0) : ''
  const { serie, folio, uuid } = actual.factura
  const nombre = [serie, folio].filter(Boolean).join('-') || uuid || 'Sí'
  return actual.estado === 'EN_CANCELACION' ? `${nombre} (en cancelación)` : nombre
}

// Mismo registro que el GET viejo (`order.dashboard.controller.ts`, `exportOrdersData`); ahora vive aquí y el controller lo importa.
export const ORDENES_COLUMNAS: ExportColumnDef<FilaOrden>[] = [
  { id: 'createdAt', label: 'Fecha', value: r => fechaEnElArchivo(r.createdAt, r.zona), pdfAncho: 1.5 },
  { id: 'orderId', label: 'ID', value: r => r.id },
  { id: 'orderNumber', label: 'Folio', value: r => r.orderNumber ?? '' },
  { id: 'type', label: 'Tipo', value: nombreDelTipo, pdfAncho: 1.2 },
  { id: 'customerName', label: 'Cliente', value: nombreParaExportar },
  { id: 'tableName', label: 'Mesa', value: r => r.table?.number ?? '' },
  {
    id: 'waiterName',
    label: 'Mesero',
    value: r => {
      const w = r.servedBy || r.createdBy
      return w ? `${w.firstName ?? ''} ${w.lastName ?? ''}`.trim() : ''
    },
  },
  { id: 'status', label: 'Estatus', value: r => NOMBRE_DEL_ESTATUS[r.status] ?? r.status ?? '' },
  { id: 'productsCount', label: 'Productos', value: r => r._count?.items ?? 0 },
  { id: 'tipAmount', label: 'Propina', value: r => Number(r.tipAmount) || 0 },
  { id: 'total', label: 'Total', value: r => Number(r.total) || 0 },
  { id: 'factura', label: 'Factura del cliente', value: facturaParaExportar, factura: true },
]
/** Sin `columns`, el archivo de siempre: «Factura del cliente» sólo sale si se pide. */
export const ORDENES_COLUMNAS_POR_DEFECTO = ORDENES_COLUMNAS.filter(c => !c.factura).map(c => c.id)

/**
 * hz:e255fb63:D1: `sinContacto` lo pone el controlador al pedirlo, según quien pide, y viaja guardado con los demás filtros: el archivo
 * se arma después sin volver a preguntar, y al bajarlo se revisa otra vez a la persona (`autorizar`), como los demás candados.
 */
type FiltrosDelExporte = OrderFilters & { sinContacto?: true }
const buscados = async (venueId: string, f: FiltrosDelExporte) => (f.sinContacto ? buscandoSinContacto(venueId, f) : f)

export const ordenes: Exportador<FiltrosDelExporte, FilaOrden> = {
  kind: 'ordenes',
  titulo: 'Órdenes',
  nombreArchivo: 'orders', // el mismo nombre de archivo que baja hoy
  permiso: 'orders:read',
  parsearFiltros(raw) {
    const r = (raw ?? {}) as Record<string, unknown>
    return {
      statuses: lista(r.statuses),
      types: lista(r.types),
      tableIds: lista(r.tableIds),
      staffIds: lista(r.staffIds),
      search: str(r.search),
      startDate: fecha(r.startDate, 'startDate'),
      endDate: fecha(r.endDate, 'endDate'),
      // «Con productos anulados»: de la petición llega '1'/'true'; el reintento lee lo ya guardado (`true`).
      withVoids: aBooleanoWithVoids(r.withVoids),
      total: amountFilterFromQuery(r, 'total'),
      tip: amountFilterFromQuery(r, 'tip'),
      ...(r.sinContacto === true && { sinContacto: true }),
    }
  },
  async autorizar(ctx, f) {
    if (ctx.veContacto || f.sinContacto) return null // sin función de plan: sólo `orders:read` en la ruta
    return {
      status: 403,
      body: {
        success: false,
        error: 'Forbidden',
        message: 'Este archivo puede traer teléfonos o correos de clientes. Vuelve a exportarlo.',
      },
    }
  },
  columnas: ORDENES_COLUMNAS,
  columnasPorDefecto: ORDENES_COLUMNAS_POR_DEFECTO,
  contar: async (venueId, f, corte) => countOrdersForExportHasta(venueId, await buscados(venueId, f), corte),
  async pagina(venueId, f, corte, despuesDe, limite) {
    const filas = await fetchOrdersExportPage(venueId, await buscados(venueId, f), corte, construirWhereKeyset(despuesDe), limite)
    return f.sinContacto ? taparContacto(filas) : filas
  },
  cursorDe: f => ({ createdAt: f.createdAt.toISOString(), id: f.id }),
}
