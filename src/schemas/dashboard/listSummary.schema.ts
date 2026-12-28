/**
 * Zod de los listados y resúmenes de /payments y /orders del dashboard (2026-09-01).
 *
 * `paginated-v1` es opt-in: aplica el tope moderno de 100. Sin ese modo se conserva
 * temporalmente el pageSize de los bundles ya publicados (hasta el techo legacy de
 * 10,000) para que sus tarjetas no sumen un subconjunto como si fuera el total.
 */
import { z } from 'zod'
import {
  AMOUNT_OPERATORS,
  LEGACY_LIST_PAGE_SIZE_MAX,
  LIST_PAGE_SIZE_DEFAULT,
  PESTANAS_DE_PAGOS,
} from '../../services/dashboard/listSummary.shared'

/** CSV, o el mismo parámetro repetido (`?methods=CASH&methods=CARD`, que Express entrega como arreglo). */
const csv = z.union([z.string(), z.array(z.string())]).optional()
const page = z.coerce.number().int().min(1).catch(1)
const pageSize = z.coerce
  .number()
  .int()
  .min(1)
  .catch(LIST_PAGE_SIZE_DEFAULT)
  .transform(n => Math.min(n, LEGACY_LIST_PAGE_SIZE_MAX))
const responseMode = z.enum(['paginated-v1']).optional()

const amountOp = z
  .enum(AMOUNT_OPERATORS as unknown as [string, ...string[]], {
    errorMap: () => ({ message: 'Operador de monto inválido (gt, lt, eq, between)' }),
  })
  .optional()
const amountValue = z.coerce.number({ invalid_type_error: 'El monto debe ser un número' }).optional()
const yesNoCsv = csv.refine(
  v => (v === undefined ? true : (Array.isArray(v) ? v.join(',') : v).split(',').every(x => ['yes', 'no', ''].includes(x.trim()))),
  {
    message: "international sólo acepta 'yes' y/o 'no'",
  },
)

/** Filtros del listado de pagos (los mismos de siempre, incluidos los de UN valor). */
const paymentListFilters = {
  merchantAccountIds: csv,
  methods: csv,
  sources: csv,
  staffIds: csv,
  deviceIds: csv, // filtro «Aparato»: ids de Terminal y/o 'none'
  merchantAccountId: z.string().optional(),
  method: z.string().optional(),
  source: z.string().optional(),
  staffId: z.string().optional(),
  search: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
}

/** Importe, internacional y marca: en el resumen desde el 1-sep; en la lista (y su archivo) desde hz:fe08a09c:D1. */
const paymentClientFilters = {
  subtotalOp: amountOp,
  subtotalValue: amountValue,
  subtotalValue2: amountValue,
  tipOp: amountOp,
  tipValue: amountValue,
  tipValue2: amountValue,
  totalOp: amountOp,
  totalValue: amountValue,
  totalValue2: amountValue,
  /** CSV de 'yes' | 'no' */
  international: yesNoCsv,
  /** CSV de marcas (VISA, MASTERCARD, …) */
  cardBrands: csv,
}

/** Filtros del listado de órdenes. */
const orderListFilters = {
  statuses: csv,
  types: csv,
  tableIds: csv,
  staffIds: csv,
  search: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  // «Con productos anulados» (hz:e9a77248:A): las cuentas con al menos un producto anulado. Otro valor se ignora.
  withVoids: z.enum(['1', 'true']).optional().catch(undefined),
}

/** Importe y propina de las órdenes: en el resumen desde el 1-sep; en la lista (y su archivo) desde hz:0dc01bdd:D7. */
const orderAmountFilters = {
  totalOp: amountOp,
  totalValue: amountValue,
  totalValue2: amountValue,
  tipOp: amountOp,
  tipValue: amountValue,
  tipValue2: amountValue,
}

export const PaymentsListQuerySchema = z.object({
  query: z.object({
    page,
    pageSize,
    responseMode,
    ...paymentListFilters,
    ...paymentClientFilters,
    // La pestaña no va en el resumen: el número de cada una se cuenta sin ella.
    statusTab: z.enum(PESTANAS_DE_PAGOS, { errorMap: () => ({ message: 'Pestaña inválida (completed, pending, refunded)' }) }).optional(),
  }),
})

export const OrdersListQuerySchema = z.object({
  // `conFactura=1` («Nueva factura», 28-oct-2026): cada fila dice si la venta ya está facturada. Otro valor se ignora.
  query: z.object({
    page,
    pageSize,
    responseMode,
    ...orderListFilters,
    ...orderAmountFilters,
    conFactura: z.enum(['1']).optional().catch(undefined),
    // `creacion`: por la fecha que enseña la lista, con `nextCursor`. Sin él, por última modificación, como lo leen los paneles ya abiertos
    // y «Facturar una venta».
    orden: z.enum(['creacion']).optional().catch(undefined),
    // El `nextCursor` de la página anterior, tal cual: `<fecha ISO>_<id>` (hz:15ec4b14:D2).
    despuesDe: z
      .string()
      .refine(v => /^[^_]+Z_.+$/.test(v) && !isNaN(Date.parse(v.split('_')[0])), 'No se pudo leer desde qué venta seguir')
      .optional(),
  }),
})

export const PaymentsSummaryQuerySchema = z.object({
  query: z.object({ ...paymentListFilters, ...paymentClientFilters }),
})

export const OrdersSummaryQuerySchema = z.object({
  query: z.object({ ...orderListFilters, ...orderAmountFilters }),
})
