import { Prisma, type PaymentMethod, type TransactionStatus } from '@prisma/client'
import type { ExportColumnDef } from '@/services/dashboard/export.helpers'
import { amountFilterFromQuery, pestanaDePagos } from '@/services/dashboard/listSummary.shared'
import { countPaymentsForExportHasta, fetchPaymentsExportPage, type PaymentFilters } from '@/services/dashboard/payment.dashboard.service'
import { neutralizarFormula } from '@/services/dashboard/settlementReport/settlementReport.rows'
import { pestanaDeLaFila } from '@/services/dashboard/paymentSummary.dashboard.service'
import { fechaEnElArchivo } from '../horaDelNegocio'
import { construirWhereKeyset, fecha, lista, str } from './comun'
import type { Exportador } from './types'

export type FilaCobro = Awaited<ReturnType<typeof fetchPaymentsExportPage>>[number]

/** Los de la columna «Forma de pago» del panel (`methods` de `locales/es/payment.json`). */
const NOMBRE_DEL_METODO: Record<PaymentMethod, string> = {
  CASH: 'Efectivo',
  CREDIT_CARD: 'Tarjeta de crédito',
  DEBIT_CARD: 'Tarjeta de débito',
  DIGITAL_WALLET: 'Cartera digital',
  BANK_TRANSFER: 'Transferencia bancaria',
  CRYPTOCURRENCY: 'Criptomoneda',
  OTHER: 'Otro',
}
const NOMBRE_DEL_ESTATUS: Record<TransactionStatus, string> = {
  PENDING: 'Pendiente',
  PROCESSING: 'En proceso',
  COMPLETED: 'Completado',
  FAILED: 'Fallido',
  REFUNDED: 'Reembolsado',
}

// Mismo registro que el GET viejo (`payment.dashboard.controller.ts`, `exportPaymentsData`); ahora vive aquí y el controller lo importa.
// `pdfAncho`: la fecha y «Tarjeta de crédito»/«de débito» no cabían en columnas iguales y se cortaban con «…»; «Últimos 4» cede.
export const COBROS_COLUMNAS: ExportColumnDef<FilaCobro>[] = [
  { id: 'createdAt', label: 'Fecha', value: r => fechaEnElArchivo(r.createdAt, r.zona), pdfAncho: 1.4 },
  { id: 'paymentId', label: 'ID', value: r => r.id },
  {
    id: 'waiterName',
    label: 'Mesero',
    value: r => (r.processedBy ? `${r.processedBy.firstName ?? ''} ${r.processedBy.lastName ?? ''}`.trim() : ''),
  },
  {
    id: 'merchantAccount',
    label: 'Cuenta Comercial',
    value: r => r.merchantAccount?.displayName || r.merchantAccount?.externalMerchantId || r.ecommerceMerchant?.channelName || '',
  },
  // Sin aparato: vacío. Una terminal ya trasladada a otro negocio no enseña su nombre de allá, pero sí la cola de su id para
  // distinguir dos (como la pantalla). El nombre lo escribe el negocio: se neutraliza como fórmula.
  {
    id: 'device',
    label: 'Aparato',
    value: r => (r.device ? neutralizarFormula(r.device.name ?? `Aparato trasladado · ${r.device.id.slice(-4)}`) : ''),
  },
  {
    id: 'method',
    label: 'Método',
    value: r => (r.tenderType?.systemKind === 'STORE_CREDIT' ? 'Saldo a favor' : NOMBRE_DEL_METODO[r.method]),
    pdfAncho: 1.4,
  },
  { id: 'workOrder', label: 'Encargo', value: r => r.encargo, pdfAncho: 1.4, pdfAjustar: true },
  { id: 'source', label: 'Origen', value: r => r.source ?? '' },
  {
    id: 'international',
    label: 'Internacional',
    value: r => {
      const raw = (r.processorData as { isInternational?: unknown } | null)?.isInternational
      return raw === true || raw === 'true' ? 'Sí' : 'No'
    },
  },
  { id: 'cardBrand', label: 'Marca', value: r => r.cardBrand ?? '' },
  { id: 'last4', label: 'Últimos 4', value: r => (r.maskedPan ? r.maskedPan.slice(-4) : ''), pdfAncho: 0.7 },
  { id: 'amount', label: 'Subtotal', value: r => Number(r.amount) || 0 },
  { id: 'tipAmount', label: 'Propina', value: r => Number(r.tipAmount) || 0 },
  { id: 'totalAmount', label: 'Total', value: r => new Prisma.Decimal(r.amount ?? 0).plus(r.tipAmount ?? 0).toNumber() },
  // Un reembolso dice «Reembolsado» sólo si se completó: uno que falló o sigue en proceso no devolvió nada (hz:2949dded:D4).
  {
    id: 'status',
    label: 'Estatus',
    value: r => (r.status === 'COMPLETED' && pestanaDeLaFila(r) === 'refunded' ? 'Reembolsado' : NOMBRE_DEL_ESTATUS[r.status]),
  },
]

/** Sin `columns`, el GET viejo sigue dando sus 13 columnas de siempre: «Aparato» (30-nov) y «Encargo» sólo salen si se piden. */
export const COBROS_POR_DEFECTO = COBROS_COLUMNAS.filter(c => c.id !== 'device' && c.id !== 'workOrder')

export const cobros: Exportador<PaymentFilters, FilaCobro> = {
  kind: 'cobros',
  titulo: 'Pagos',
  nombreArchivo: 'payments', // el mismo nombre de archivo que baja hoy
  permiso: 'payments:read',
  parsearFiltros(raw) {
    const r = (raw ?? {}) as Record<string, unknown>
    return {
      merchantAccountIds: lista(r.merchantAccountIds),
      methods: lista(r.methods),
      sources: lista(r.sources),
      staffIds: lista(r.staffIds),
      deviceIds: lista(r.deviceIds),
      search: str(r.search),
      startDate: fecha(r.startDate, 'startDate'),
      endDate: fecha(r.endDate, 'endDate'),
      subtotal: amountFilterFromQuery(r, 'subtotal'),
      tip: amountFilterFromQuery(r, 'tip'),
      total: amountFilterFromQuery(r, 'total'),
      international: lista(r.international),
      cardBrands: lista(r.cardBrands),
      statusTab: pestanaDePagos(r.statusTab),
    }
  },
  async autorizar() {
    return null // hoy: sólo `payments:read` en la ruta, sin función de plan
  },
  columnas: COBROS_COLUMNAS,
  columnasPorDefecto: COBROS_POR_DEFECTO.map(c => c.id),
  contar: (venueId, f, corte) => countPaymentsForExportHasta(venueId, f, corte),
  pagina: (venueId, f, corte, despuesDe, limite) => fetchPaymentsExportPage(venueId, f, corte, construirWhereKeyset(despuesDe), limite),
  cursorDe: f => ({ createdAt: f.createdAt.toISOString(), id: f.id }),
}
