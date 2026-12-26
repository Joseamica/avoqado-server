import { NOMBRE_DEL_TIPO } from '@/mcp/tools/salesByChannel'
import type { ExportColumnDef } from '@/services/dashboard/export.helpers'
import { aBooleanoWithVoids, amountFilterFromQuery } from '@/services/dashboard/listSummary.shared'
import { countOrdersForExportHasta, fetchOrdersExportPage, type OrderFilters } from '@/services/dashboard/order.dashboard.service'
import { beneficiarioDeLaVenta } from '@/services/shared/beneficiarioDeLaVenta'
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
]

export const ordenes: Exportador<OrderFilters, FilaOrden> = {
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
    }
  },
  async autorizar() {
    return null // hoy: sólo `orders:read` en la ruta, sin función de plan
  },
  columnas: ORDENES_COLUMNAS,
  contar: (venueId, f, corte) => countOrdersForExportHasta(venueId, f, corte),
  pagina: (venueId, f, corte, despuesDe, limite) => fetchOrdersExportPage(venueId, f, corte, construirWhereKeyset(despuesDe), limite),
  cursorDe: f => ({ createdAt: f.createdAt.toISOString(), id: f.id }),
}
