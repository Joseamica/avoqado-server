import { loadExchangeLinksForOrders } from '../exchanges/exchangeDetail'
import { clientesDelContacto } from '@/services/shared/customerSearch'
import { lockTableOrderScope } from '@/services/shared/tableOrderLock'
import { avisarQueCambioLaCuenta } from '@/services/shared/avisoDeCuentaCambiada'
import { asegurarCambioDeClienteBajoCandado, esVentaYaCobrada, ventaYaCobradaBajoCandado } from '@/services/shared/ligaDeClienteEnVenta'
import { rechazarAccionDeCobroSobreRappiEnEfectivo } from '@/services/shared/rappiEfectivoGuard'
import { assertNotCardOnlineOrderInTx } from '@/services/online-ordering/card/guards'
import type { CustomerAttributionActor } from '../shared/customerAttributionPolicy'
// services/dashboard/order.dashboard.service.ts

import { enqueuePaymentCommissionInTx } from '@/services/tpv/paymentEffects.service'
import { BadRequestError, NotFoundError } from '../../errors/AppError'
import { assertVenueSalesEnabledInTx } from '../../utils/ventasApagadas'
import { PaginatedOrdersResponse } from '../../schemas/dashboard/order.schema'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '../../utils/serializableRetry'
import { STAFF_PUBLIC_SELECT } from '../../utils/staffPublicSelect'
import logger from '../../config/logger'
import { ActionType, Order, OrderStatus, PaymentType, Prisma } from '@prisma/client'
import type { ValesSoltados } from '@/services/mobile/areaTicketV7.mobile.service'
import { conZona } from '../exports/horaDelNegocio'
import { moverLoEnviadoAlClienteEnTx } from '../shared/automaticosDelGrupoTx'
import { logAction } from './activity-log.service'
import { amountWhere, palabrasDeBusqueda, type AmountFilter } from './listSummary.shared'
import { FUERA_LA_CUENTA_UNIDA } from '../shared/cuentaUnida'
import { applySalePosting, createSalePostingInTx } from '../inventory/inventoryPosting.service'
import { alQuedarPagadaEnTx } from '../creditPacks/entregaDelFolio'
import { avisarEfectivoConTarjetaEnDuda } from '../shared/avisoDeEfectivoConTarjetaEnDuda'
import { postCashSaleToDrawer } from '../shared/cashDrawerPosting'
import { paymentCountsAsDrawerCash } from '../shared/tenderSemantics'
import {
  ORDER_LOCK_WAIT_BUDGET,
  claimShiftForCapturedPayment,
  lockExistingOrderForPayment,
  recordPendingPaymentShiftReconciliation,
  resolvePaymentShiftReconciliationEnabled,
  guardarLaCajaDelCobroEnTx,
} from '../shared/paymentShiftClaim'
import { countPriorCompletedPayments } from '../shared/priorCompletedPayments'
import {
  MENSAJE_CUENTA_DE_MESA,
  assertOrderCancellableUnderLock,
  avisarOrdenCancelada,
  devolverCanjesDeVentaAnuladaEnTx,
  rechazarSiNoSePuedeCancelar,
} from '../shared/orderCancelGuard'
// La ÚNICA definición de "qué cuenta como pagado y cuánto se devolvió" — la
// misma que usan los cuatro canales de cobro, para que la pantalla no pueda
// contradecir al saldo persistido.
import { summarizeRefunds } from '../shared/orderBalance'
import { exigirQueNoSeaDeEncargo, marcadaAntesDePagarse, YA_ES_VENTA } from '../shared/cuentaDeEncargo'
import { sinReversoDelAnticipo } from '../reservation/reservationPrepaymentPredicates'
import { ORDEN_RECIBO_CANONICO } from '../shared/reciboCanonico'
import {
  bloquearCuentaParaEditar,
  MENSAJE_CUENTA_JUNTADA,
  notarDineroEnFolioCerradoEnTx,
  rechazarSiCuentaAnuladaEnTx,
  rechazarCobroNuevoSobreCancelada,
} from '../shared/cuentaCancelada'
import {
  apartarActorDeLaAnulacion,
  cuentasDeSusComandas,
  retirarComandasDeVentaAnulada,
  tomarCandadoDeComandas,
} from '../kds/kitchenTicketAuthoring.service'
import { desactivarSobresPendientesDeCuentaEnTx } from '../giftCards/cuentaDeTarjetas'
import { formatoPesos } from '../giftCards/giftCardLimits'
import { CAMPOS_DE_LA_REGLA, estadoDeFacturaDeLaVenta, FACTURAS_QUE_CUENTAN_DE_LA_VENTA } from '../fiscal/facturaDeLaVenta'
import { FICHA_SOLO_SE_ABRE, rechazarSiEsFicha } from '../tpv/fichas.service'
import { getContext } from '@/observability/executionContext'

/**
 * Flatten order modifiers from nested structure to flat array
 * Converts: { modifier: { id, name, price } } → { id, name, price }
 */
function flattenOrderModifiers(order: any): any {
  if (!order) return order

  return {
    ...order,
    ...(order.covers === 0 ? { covers: null } : {}), // «Sin comensales» (`comensalesParaLaApp`)
    items:
      order.items?.map((item: any) => ({
        ...item,
        modifiers:
          item.modifiers?.map((om: any) => ({
            id: om.modifier?.id || om.id,
            name: om.modifier?.name || om.name,
            // Lo COBRADO (guardado en la línea), no el precio vivo del extra: pudo cambiar, o cobrarse el que vio el cliente.
            price: om.price ?? om.modifier?.price,
          })) || [],
      })) || [],
  }
}

/**
 * La clienta de la CABECERA (`Order.customerId`): ahí la guarda la mesa del POS, con la lista `orderCustomers` vacía (hz:77a5490e:D1).
 * Aditivo: quién manda cuando están las dos lo decide `beneficiarioDeLaVenta`, y el panel la espeja en `clienteDeLaVenta.ts`.
 * Sólo su nombre, como en el POS (hz:d8f737a3:D6, 9-dic): la venta la lee quien tiene `orders:read` sin `customers:read`.
 */
const CLIENTA_DE_LA_CABECERA = { select: { id: true, firstName: true, lastName: true } } satisfies Prisma.Order$customerArgs

/** La primaria primero; sin primaria, siempre la misma, para que el listado, el detalle y el exporte digan a la misma persona. */
const ORDEN_DE_CLIENTES = [{ isPrimary: 'desc' }, { id: 'asc' }] satisfies Prisma.OrderCustomerOrderByWithRelationInput[]

/** De quién es la venta en el exporte: lo que `nombreParaExportar` necesita. */
const CLIENTA_DEL_EXPORTE = {
  customer: { select: { firstName: true, lastName: true } },
  orderCustomers: {
    orderBy: ORDEN_DE_CLIENTES,
    take: 1,
    select: { isPrimary: true, customer: { select: { firstName: true, lastName: true } } },
  },
} satisfies Prisma.OrderInclude

/** Una búsqueda por cliente mira la lista de clientes de la venta y su cabecera. Espejado en `ordersSqlScope`. */
const porCliente = (customer: Prisma.CustomerWhereInput) => [{ orderCustomers: { some: { customer } } }, { customer }]

/** Lo que el buscador de «Nueva factura» lee de cada venta. */
function filaConFactura(
  facturas: Array<{ id: string; replacesCfdiId: string | null; status: string; cancelStatus: string | null }> | undefined,
) {
  const estado = estadoDeFacturaDeLaVenta(facturas)
  return { facturada: estado === 'VIGENTE', facturaEnCancelacion: estado === 'EN_CANCELACION' }
}

/** Valor sintético que manda el dashboard para «Venta sin productos»; no existe en `OrderType`. */
export const FAST_TYPE_FILTER = 'FAST'
export const FAST_ORDER_NUMBER_PREFIX = 'FAST-'

export interface OrderFilters {
  statuses?: string[]
  types?: string[]
  tableIds?: string[]
  staffIds?: string[]
  search?: string
  startDate?: string
  endDate?: string
  /** «Con productos anulados» (hz:e9a77248:A): sólo las cuentas con al menos una acción VOID. Espejado en `ordersSqlScope`. */
  withVoids?: boolean
  /**
   * Quien busca no ve teléfonos ni correos (`buscandoSinContacto`, hz:e255fb63:D1). `clientes`: a quiénes lleva lo que escribió si
   * trae un contacto completo o un número; `null`, busca por nombre. Espejado en `ordersSqlScope`.
   */
  sinVerContacto?: { clientes: string[] | null }
  /** Importe y propina (hz:0dc01bdd:D7). El resumen NO los recibe aquí sino aparte, en `OrderClientFilters`: sus `groups` van sin ellos. */
  total?: AmountFilter
  tip?: AmountFilter
}

export interface OrderListOptions {
  /**
   * «Nueva factura» (28-oct-2026): cada fila dice si la venta ya tiene su factura (`facturada`) o si su cancelación está en trámite
   * (`facturaEnCancelacion`). Opt-in: sólo lo pide el buscador de Facturas, y el controlador sólo lo deja pasar con el tope de 100 por
   * página (`paginated-v1`); el listado legado (hasta 10,000) y los demás llamadores no pagan la consulta extra.
   */
  conFactura?: boolean
  /** Por la fecha que enseña la lista, en vez de la última modificación. La pide el panel nuevo: uno que ya estaba abierto al publicar
   *  seguía con la página 2 de OTRO orden, y perdía una venta (hz:15ec4b14:D2, Codex r8 #7). */
  porCreacion?: boolean
  /**
   * Lo que sigue después de la última venta que ya se tiene (`construirWhereKeyset`); con él, `page` no salta filas. Por número de
   * página, una venta que entra mientras el dueño baja recorría a las demás: se repetían o no salían (hz:15ec4b14:D2).
   */
  despuesDe?: Prisma.OrderWhereInput
}

export async function getOrders(
  venueId: string,
  page: number,
  pageSize: number,
  filters?: OrderFilters,
  options: OrderListOptions = {},
): Promise<PaginatedOrdersResponse> {
  if (!venueId) {
    throw new NotFoundError('El ID de la sucursal es requerido')
  }

  const skip = options.despuesDe ? 0 : (page - 1) * pageSize

  // La cláusula 'where' es la MISMA para el listado, el conteo, el export y el resumen
  // (orderSummary.dashboard.service.ts espeja sus predicados en SQL).
  const whereClause = buildOrdersWhereClause(venueId, filters)

  const [orders, total] = await prisma.$transaction([
    prisma.order.findMany({
      where: options.despuesDe ? { AND: [whereClause, options.despuesDe] } : whereClause,
      // Incluimos relaciones para obtener datos como el nombre del mesero y la mesa
      include: {
        createdBy: { select: STAFF_PUBLIC_SELECT }, // Quien creó la orden (equivale al mesero)
        servedBy: { select: STAFF_PUBLIC_SELECT }, // Quien atendió la orden
        table: true, // Para obtener el número de la mesa
        customer: CLIENTA_DE_LA_CABECERA,
        orderCustomers: {
          // Para identificar órdenes pay-later
          orderBy: ORDEN_DE_CLIENTES,
          include: {
            customer: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                phone: true,
              },
            },
          },
        },
        _count: {
          select: { items: true }, // Cheap count for "N productos" cell in /orders list
        },
        // ADITIVO — sólo para el carril del reembolso. Acotado a los COMPLETED y
        // a tres columnas: en una lista paginada, traer el pago entero sería
        // pagar por dato que nadie pinta. El array se descarta al serializar.
        payments: {
          where: { status: 'COMPLETED' },
          select: {
            amount: true,
            tipAmount: true,
            type: true,
            reopenedAmount: true,
            reopenedTipAmount: true,
            // hz:fa9494ad:D14 (c3 #5): el medio distingue el reverso de «Deshacer llegada» de una devolución real.
            tenderType: { select: { systemKind: true } },
          },
        },
        // ADITIVO y opt-in — «Nueva factura»: las facturas que deciden si la venta ya está facturada (la regla del candado de
        // emisión, en `facturaDeLaVenta.ts`). Una consulta más por página (`orderId IN (…)`, índice `Cfdi(orderId)`), no N+1;
        // una venta trae una o dos (con sustitución).
        ...(options.conFactura ? { cfdis: { where: FACTURAS_QUE_CUENTAN_DE_LA_VENTA, select: CAMPOS_DE_LA_REGLA } } : {}),
      },
      // La fecha de creación no cambia, como en Pagos y el archivo: una venta no se mueve de lugar mientras se baja (por última
      // modificación, sí). Desempate por id: con el tope de 100 el cliente pagina de verdad (ver payment.dashboard.service).
      orderBy: [options.porCreacion ? { createdAt: 'desc' } : { updatedAt: 'desc' }, { id: 'desc' }],
      skip,
      take: pageSize + 1, // una de más: dice si hay más sin otra consulta
    }),
    prisma.order.count({
      where: whereClause,
    }),
  ])

  const hayMas = orders.length > pageSize
  if (hayMas) orders.pop()
  const ultima = orders.at(-1)

  return {
    // 🔴 ADITIVO: la fila sale igual que siempre MÁS `refundState`/`refundedAmount` (y, sólo con `conFactura`, `facturada` y
    // `facturaEnCancelacion`).
    // Los pagos y las facturas se quitan a propósito — se leyeron para calcular el resumen, no
    // para engordar la lista con un array que esta pantalla no usa.
    data: orders.map(({ payments, cfdis, ...rest }: any) => {
      const refunds = summarizeRefunds(sinReversoDelAnticipo<any>(payments ?? []))
      return {
        ...rest,
        refundState: refunds.refundState,
        refundedAmount: Number(refunds.refundedAmount),
        ...(options.conFactura ? filaConFactura(cfdis) : {}),
      }
    }),
    meta: {
      total,
      page,
      pageSize,
      pageCount: Math.ceil(total / pageSize),
      ...(options.porCreacion && { nextCursor: hayMas && ultima ? `${ultima.createdAt.toISOString()}_${ultima.id}` : null }),
    },
  }
}
/**
 * The ONE `where` clause of the orders listing — shared by `getOrders`, the export and
 * (mirrored predicate by predicate in SQL) the summary in `orderSummary.dashboard.service.ts`.
 * Add a filter here → add it there → run
 * `tests/integration/dashboard/listSummary-sql-parity.integration.test.ts`.
 */
export function buildOrdersWhereClause(venueId: string, filters?: OrderFilters): any {
  // Exclude PENDING, CANCELLED, DELETED orders - they shouldn't appear in order list
  // (a `statuses` filter overrides this default exclusion).
  // «Con productos anulados»: una cuenta abierta (PENDING) con un producto anulado SÍ cuenta, así que ahí sólo se excluyen
  // CANCELLED y DELETED (hz:e9a77248:A). Espejado en `ordersSqlScope`.
  const whereClause: any = {
    venueId,
    status: {
      notIn: filters?.withVoids
        ? [OrderStatus.CANCELLED, OrderStatus.DELETED]
        : [OrderStatus.PENDING, OrderStatus.CANCELLED, OrderStatus.DELETED],
    },
    // hz:e9a77248:D5: la cuenta unida a otra no es una cancelación — fuera siempre, también con «Cancelados» elegido.
    ...FUERA_LA_CUENTA_UNIDA,
    // Todo filtro que use `AND` se le agrega, nunca lo reasigna. Espejado en `ordersSqlScope`.
    AND: [YA_ES_VENTA],
  }
  if (!filters) return whereClause

  if (filters.statuses && filters.statuses.length > 0) whereClause.status = { in: filters.statuses }
  // Al menos una acción VOID (producto anulado). `actions` no choca con `OR`/`AND` de la búsqueda ni de FAST.
  if (filters.withVoids) whereClause.actions = { some: { actionType: ActionType.VOID } }
  if (filters.types && filters.types.length > 0) {
    // 'FAST' («Venta sin productos») NO es un valor de OrderType: es el prefijo del número de
    // esas órdenes (FAST-…). Pasarlo a Prisma como tipo reventaba el listado (defecto desde el
    // 2026-01-13, cerrado el 2026-09-01). Se traduce a `orderNumber startsWith 'FAST-'`, en OR
    // con los tipos reales que vengan junto a él.
    const realTypes = filters.types.filter(t => t !== FAST_TYPE_FILTER)
    if (realTypes.length === filters.types.length) {
      whereClause.type = { in: filters.types }
      // hz:0dc01bdd:D2: un pago rápido se guarda TAKEOUT, pero la lista le dice «Venta sin productos»: «Para llevar» no lo trae.
      whereClause.orderNumber = { not: { startsWith: FAST_ORDER_NUMBER_PREFIX } }
    } else {
      const orTypes: any[] = [{ orderNumber: { startsWith: FAST_ORDER_NUMBER_PREFIX } }]
      if (realTypes.length > 0) orTypes.push({ type: { in: realTypes } })
      // `AND` en vez de `OR` a secas: la búsqueda (`search`) ya ocupa el OR de primer nivel.
      whereClause.AND.push({ OR: orTypes })
    }
  }
  if (filters.tableIds && filters.tableIds.length > 0) whereClause.tableId = { in: filters.tableIds }
  if (filters.staffIds && filters.staffIds.length > 0) whereClause.servedById = { in: filters.staffIds }
  if (filters.total) whereClause.total = amountWhere(filters.total)
  if (filters.tip) whereClause.tipAmount = amountWhere(filters.tip)
  if (filters.startDate || filters.endDate) {
    whereClause.createdAt = {}
    if (filters.startDate) whereClause.createdAt.gte = new Date(filters.startDate)
    if (filters.endDate) whereClause.createdAt.lte = new Date(filters.endDate)
  }
  if (filters.search) {
    const searchTerm = filters.search.trim()
    const searchNumber = parseFloat(searchTerm)
    const palabras = palabrasDeBusqueda(searchTerm)
    const delContacto = filters.sinVerContacto?.clientes
    whereClause.OR = [
      { orderNumber: { contains: searchTerm, mode: 'insensitive' } },
      // `Decimal`, como en `amountWhere`: con el número suelto, buscar «9.71» no encontraba la venta de $9.71.
      ...(isNaN(searchNumber) ? [] : [{ total: { gte: new Prisma.Decimal(searchNumber), lt: new Prisma.Decimal(searchNumber).plus(1) } }]),
      ...porCliente(
        delContacto
          ? { id: { in: delContacto } }
          : {
              OR: [
                { firstName: { contains: searchTerm, mode: 'insensitive' as const } },
                { lastName: { contains: searchTerm, mode: 'insensitive' as const } },
                ...(filters.sinVerContacto ? [] : [{ phone: { contains: searchTerm, mode: 'insensitive' as const } }]),
              ],
            },
      ),
    ]
    // «Ana López» no cabe entero ni en el nombre ni en el apellido: con dos o más palabras, cada una debe estar en el nombre o en
    // el apellido del MISMO cliente (D2). Espejado en `ordersSqlScope` (orderSummary.dashboard.service.ts).
    if (palabras.length > 1 && !delContacto) {
      whereClause.OR.push(
        ...porCliente({
          AND: palabras.map(p => ({
            OR: [{ firstName: { contains: p, mode: 'insensitive' } }, { lastName: { contains: p, mode: 'insensitive' } }],
          })),
        }),
      )
    }
  }
  return whereClause
}

/** Los filtros de quien no ve teléfonos ni correos (hz:e255fb63:D1): su búsqueda sólo reconoce un contacto completo. */
export async function buscandoSinContacto(venueId: string, filters: OrderFilters): Promise<OrderFilters> {
  if (!filters.search?.trim()) return filters
  return { ...filters, sinVerContacto: { clientes: await clientesDelContacto(venueId, filters.search) } }
}

/**
 * Count rows matching the export filters — pre-flight before pulling into memory.
 */
export async function countOrdersForExport(venueId: string, filters?: OrderFilters): Promise<number> {
  return prisma.order.count({ where: buildOrdersWhereClause(venueId, filters) })
}

/** Las facturas que pueden contar de cada venta (`facturaDeLaVenta`), para la columna «Factura del cliente». */
const FACTURAS_DEL_EXPORTE = {
  where: FACTURAS_QUE_CUENTAN_DE_LA_VENTA,
  orderBy: { createdAt: 'desc' },
  select: { ...CAMPOS_DE_LA_REGLA, serie: true, folio: true, uuid: true },
} satisfies Prisma.Order$cfdisArgs

/** A la que se marcó «Ya la facturó tu contador» antes de pagarse, lo que se cobró menos lo devuelto (`queDiceLaMarca`). A las demás, nada. */
async function conLoQueQuedo<F extends Pick<Order, 'id' | 'createdAt' | 'invoicedOutsideAt'>>(
  filas: Promise<F[]>,
): Promise<Array<F & { quedoCents?: number }>> {
  const lista = await filas
  const marcadas = lista.filter(marcadaAntesDePagarse).map(o => o.id)
  if (!marcadas.length) return lista
  const where = { orderId: { in: marcadas }, status: 'COMPLETED' as const }
  const sumas = await prisma.payment.groupBy({ by: ['orderId'], where, _sum: { amount: true } })
  const quedo = new Map(sumas.map(s => [s.orderId, Math.round(Number(s._sum.amount) * 100)]))
  return lista.map(o => (marcadas.includes(o.id) ? { ...o, quedoCents: quedo.get(o.id) ?? 0 } : o))
}

/**
 * Fetch all matching orders for export (caller caps the result with `limit`).
 */
export async function fetchOrdersForExport(venueId: string, filters: OrderFilters | undefined, limit: number) {
  const filas = prisma.order.findMany({
    where: buildOrdersWhereClause(venueId, filters),
    include: {
      createdBy: { select: { firstName: true, lastName: true } },
      servedBy: { select: { firstName: true, lastName: true } },
      table: { select: { number: true } },
      venue: { select: { type: true } },
      _count: { select: { items: true } },
      cfdis: FACTURAS_DEL_EXPORTE,
      ...CLIENTA_DEL_EXPORTE,
    },
    orderBy: { createdAt: 'desc' },
    take: limit,
  })
  return conZona(venueId, conLoQueQuedo(filas))
}

/** Cuenta lo que el exporte en segundo plano va a recorrer: mismo filtro que el GET viejo, más el corte de la petición. */
export async function countOrdersForExportHasta(venueId: string, filters: OrderFilters | undefined, corte: Date): Promise<number> {
  return prisma.order.count({ where: { AND: [buildOrdersWhereClause(venueId, filters), { createdAt: { lte: corte } }] } })
}

/** Página por keyset (createdAt desc, id desc). `AND` y no spread: el where base ya trae su `createdAt` y su `OR` de búsqueda. */
export async function fetchOrdersExportPage(
  venueId: string,
  filters: OrderFilters | undefined,
  corte: Date,
  keyset: Prisma.OrderWhereInput,
  limit: number,
) {
  const filas = prisma.order.findMany({
    where: { AND: [buildOrdersWhereClause(venueId, filters), { createdAt: { lte: corte } }, keyset] },
    include: {
      createdBy: { select: { firstName: true, lastName: true } },
      servedBy: { select: { firstName: true, lastName: true } },
      table: { select: { number: true } },
      venue: { select: { type: true } },
      _count: { select: { items: true } },
      cfdis: FACTURAS_DEL_EXPORTE,
      ...CLIENTA_DEL_EXPORTE,
    },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit,
  })
  return conZona(venueId, conLoQueQuedo(filas))
}

/**
 * Hoists refund metadata from `processorData` to top-level fields and attaches
 * a `refunds[]` array to each original payment that has been (partially or fully)
 * refunded. Pure read-side transform — no DB side effects.
 *
 * Refund Payments are linked to their original via
 * `processorData.originalPaymentId` (no FK column). See
 * `src/services/dashboard/refund.dashboard.service.ts` for where this is set.
 *
 * Refund-of-refund is not supported by `issueRefund()` (it rejects refunds whose
 * original `type === REFUND`), so we mirror that invariant here: a refund whose
 * `originalPaymentId` points at another refund will be silently skipped from the
 * target's `refunds[]` rather than corrupting the chain.
 */
type MappablePayment = {
  id: string
  type: PaymentType | null
  processorData: any
  amount: Prisma.Decimal | number
  createdAt: Date
}

export function mapOrderPaymentsWithRefunds<T extends MappablePayment>(
  payments: T[],
): Array<
  T & {
    originalPaymentId: string | null
    refundReason: string | null
    refunds: Array<{
      id: string
      amount: Prisma.Decimal | number
      createdAt: Date
      refundReason: string | null
    }>
  }
> {
  // Pass 1: enrich each payment with hoisted refund fields
  const enriched = payments.map(p => {
    const data = (p.processorData ?? {}) as Record<string, any>
    const isRefund = p.type === PaymentType.REFUND
    return {
      ...p,
      originalPaymentId: isRefund ? (data.originalPaymentId ?? null) : null,
      refundReason: isRefund ? (data.refundReason ?? null) : null,
      refunds: [] as Array<{
        id: string
        amount: Prisma.Decimal | number
        createdAt: Date
        refundReason: string | null
      }>,
    }
  })

  // Pass 2: for every original payment, collect refunds that point to it
  const byId = new Map(enriched.map(p => [p.id, p]))
  for (const p of enriched) {
    if (!p.originalPaymentId) continue
    const target = byId.get(p.originalPaymentId)
    // Skip orphan and refund-of-refund — see JSDoc above.
    if (!target || target.type === PaymentType.REFUND) continue
    target.refunds.push({
      id: p.id,
      amount: p.amount,
      createdAt: p.createdAt,
      refundReason: p.refundReason,
    })
  }

  return enriched
}

/**
 * D70: la fecha y el folio que la venta tiene HOY, para saber si quien no es SUPERADMIN sólo los reenvía sin cambiarlos.
 * `null` si la venta no es de este negocio (el PUT seguirá y contestará su 404 de siempre).
 */
export async function fechaYFolioActuales(venueId: string, orderId: string): Promise<{ createdAt: Date; orderNumber: string } | null> {
  return prisma.order.findFirst({ where: { id: orderId, venueId }, select: { createdAt: true, orderNumber: true } })
}

/**
 * Obtener una orden por su ID con todos sus detalles.
 */
export async function getOrderById(venueId: string, orderId: string) {
  const order = await prisma.order.findFirst({
    where: {
      id: orderId,
      venueId,
    },
    include: {
      createdBy: { select: STAFF_PUBLIC_SELECT },
      servedBy: { select: STAFF_PUBLIC_SELECT },
      table: true,
      terminal: true,
      actions: {
        include: {
          performedBy: {
            select: { id: true, firstName: true, lastName: true, photoUrl: true },
          },
        },
        orderBy: { createdAt: 'asc' },
      },
      payments: {
        orderBy: { createdAt: 'asc' },
        // Incluimos los pagos asociados
        include: {
          processedBy: { select: STAFF_PUBLIC_SELECT }, // Y quién procesó cada pago
          // hz:fa9494ad:D14 (c3 #5): el medio distingue el reverso de «Deshacer llegada» de una devolución real (aditivo).
          tenderType: { select: { systemKind: true } },
          saleVerification: true, // 📸 PRE-payment verification photos
          receipts: {
            // Drawer only needs metadata, not the full dataSnapshot JSON. Ordenados: receipts[0] es el canónico (plan 7a, T3b m1).
            orderBy: ORDEN_RECIBO_CANONICO,
            select: {
              id: true,
              accessKey: true,
              status: true,
              recipientEmail: true,
              recipientPhone: true,
              sentAt: true,
              viewedAt: true,
              createdAt: true,
            },
          },
        },
      },
      items: {
        // Incluimos los productos de la orden
        include: {
          product: true,
          modifiers: {
            include: {
              modifier: true,
            },
          },
        },
      },
      // Promociones vendidas en esta orden. El NOMBRE sale del snapshot (lo que
      // se cobró), nunca de la promoción viva, que pudo renombrarse después.
      promotions: {
        select: {
          id: true,
          instanceId: true,
          snapshotJson: true,
          grossCents: true,
          discountCents: true,
          netCents: true,
          needsReview: true,
          reviewReason: true,
          items: { select: { id: true } },
        },
        orderBy: { createdAt: 'asc' },
      },
      customer: CLIENTA_DE_LA_CABECERA,
      orderCustomers: {
        include: {
          customer: {
            include: {
              customerGroup: true,
            },
          },
        },
        orderBy: ORDEN_DE_CLIENTES,
      },
    },
  })

  if (!order) {
    throw new NotFoundError(`Order with ID ${orderId} not found in this venue`)
  }
  const flattened = flattenOrderModifiers(order)
  // ADITIVO — el carril del reembolso (founder, 2026-08-18). `mapOrderPaymentsWithRefunds`
  // ya detalla QUÉ pago se devolvió y por qué; esto contesta lo otro: ¿esta VENTA
  // está devuelta, y por cuánto? Sale del MISMO resumen que usan los cuatro
  // canales de cobro, así que la pantalla no puede contradecir al saldo.
  // 🔴 Sólo los COMPLETED: aquí llegan pagos de todos los estados, y un
  // reembolso PENDING/FAILED todavía no sacó dinero de la caja.
  // hz:fa9494ad:D14 (c3 #5): el reverso de «Deshacer llegada» no es «Reembolsado» (sigue en `payments`, el historial).
  const refunds = summarizeRefunds(sinReversoDelAnticipo<any>((flattened.payments ?? []).filter((p: any) => p.status === 'COMPLETED')))
  return {
    ...flattened,
    exchange: (await loadExchangeLinksForOrders(prisma, venueId, [orderId])).get(orderId),
    payments: mapOrderPaymentsWithRefunds(flattened.payments ?? []),
    promotions: mapOrderPromotions(order.promotions ?? []),
    refundState: refunds.refundState,
    /** Lo devuelto, en PESOS y POSITIVO. 0 cuando no hay reembolsos. */
    refundedAmount: Number(refunds.refundedAmount),
  }
}

/**
 * Las promociones de una orden, listas para pintarse en el detalle.
 *
 * Ningún sistema del mercado deja el nombre del combo fuera del detalle de la
 * venta: Fudo imprime "el nombre del combo y, debajo, cada producto asociado";
 * Square marca en la comanda que el refresco "is part of the Burger Combo";
 * Maitre'D dice que el nombre "will be shown on reports, order screen, guest
 * checks and receipts". Hasta ahora el dato existía (`OrderPromotion`) y NADIE lo
 * leía: el detalle sólo mostraba un descuento anónimo.
 *
 * 🔴 Dinero en PESOS. `OrderPromotion` guarda centavos internamente (como el
 * ledger contable), y la regla de la plataforma es convertir ÷100 antes de
 * cualquier salida de display. `itemIds` ata la promoción a sus líneas para que
 * la UI pueda anidarlas bajo el nombre del combo.
 */
function mapOrderPromotions(
  promotions: Array<{
    id: string
    instanceId: string
    snapshotJson: unknown
    grossCents: number
    discountCents: number
    netCents: number
    needsReview: boolean
    reviewReason: string | null
    items: Array<{ id: string }>
  }>,
) {
  return promotions.map(p => {
    const snapshot = (p.snapshotJson ?? {}) as { name?: string; type?: string; pricingMode?: string }
    return {
      id: p.id,
      instanceId: p.instanceId,
      /** El nombre TAL COMO SE COBRÓ. */
      name: snapshot.name ?? 'Promoción',
      /** BUNDLE | COMBO. */
      type: snapshot.type ?? null,
      /** FIXED_TOTAL | PER_UNIT (2x1). */
      pricingMode: snapshot.pricingMode ?? null,
      gross: p.grossCents / 100,
      discount: p.discountCents / 100,
      net: p.netCents / 100,
      needsReview: p.needsReview,
      reviewReason: p.reviewReason,
      itemIds: p.items.map(i => i.id),
    }
  })
}

export const MENSAJE_MESA_DE_CUENTA_ABIERTA =
  'La mesa sólo se cambia aquí en una cuenta ya cobrada. Para mover una cuenta abierta usa «Mover» en el POS.'

export const MENSAJE_CERRAR_SIN_PAGAR = 'Esta cuenta no está pagada. Ciérrala desde el POS o cancélala.'

export function mensajeCerrarConSaldo(pendiente: Prisma.Decimal): string {
  return `Esta cuenta todavía debe ${formatoPesos(pendiente)}. Cóbrala, dala de cortesía o cancélala antes de cerrarla.`
}

/**
 * La fecha que manda el formulario del DASHBOARD: `toISOString().slice(0, 16)`, o sea UTC SIN zona. `new Date()` la leería en la zona del
 * servidor (en uno con la de México, cada guardado movería la venta 6 h); se lee como UTC. Con zona u otro formato, como siempre.
 */
function fechaDelFormulario(v: unknown): Date {
  return typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(v)
    ? new Date(`${v}Z`)
    : new Date(v as string | Date)
}

/** Lo que devuelve el PUT de una cuenta: sus renglones con producto y modificadores (para descontar su inventario). */
const INCLUIR_EN_LA_RESPUESTA = {
  items: { include: { product: true, modifiers: { include: { modifier: true } } } },
} satisfies Prisma.OrderInclude

/**
 * Actualizar una orden.
 * SUPERADMIN puede actualizar más campos que usuarios normales.
 */
export async function updateOrder(
  venueId: string,
  orderId: string,
  data: Partial<Order>,
  opciones: {
    /**
     * 🔴 R4-2 (ronda 4 post-QA de sellos tardíos): ¿quien edita tiene `payments:create`? Lo resuelve el controller con el
     * resolvedor efectivo. Sin él, en una venta COBRADA no se cambia el cliente (403). Sin decirlo, falla CERRADO.
     */
    puedeCambiarClienteEnVentaCobrada?: boolean
    customerAttribution?: CustomerAttributionActor
    /** Quien edita (`authContext.userId`): firma la bitácora si cancelar suelta los vales de la venta (D2). */
    staffId?: string
  } = {},
) {
  // Extract allowed fields for SUPERADMIN editing.
  //
  // 🔴 DINERO — `total`, `tipAmount` y `subtotal` NO se editan a mano (rebanada 0 de
  // "la propina fuera del total", founder 2026-08-18): se DERIVAN de los renglones y
  // de los pagos (Toast: `totalAmount` no se toca; Square igual; el SAT ampara la
  // devolución con un CFDI de egreso, no editando la venta). Antes este PUT los
  // escribía tal cual con la semántica vieja y sin tocar los pagos → números que
  // ningún reporte podía cuadrar. Se ignoran con aviso; el resto sigue igual.
  const { status, customerId, customerName, tableId, servedById, tipAmount, total, subtotal, createdAt, orderNumber, type } = data as any
  if (tipAmount !== undefined || total !== undefined || subtotal !== undefined) {
    logger.warn(
      '[ORDER.DASHBOARD] updateOrder ignoró campos de dinero editados a mano (total/tipAmount/subtotal se derivan de renglones y pagos)',
      {
        venueId,
        orderId,
        total,
        tipAmount,
        subtotal,
      },
    )
  }

  // El mismo payload normalizado decide si un reenvío de anulación cambia algo y escribe los campos permitidos.
  const camposEditados = {
    ...(status !== undefined && { status }),
    ...(customerId !== undefined && { customerId: customerId || null }),
    ...(customerName !== undefined && { customerName }),
    ...(tableId !== undefined && { tableId: tableId || null }),
    ...(servedById !== undefined && { servedById: servedById || null }),
    ...(createdAt !== undefined && { createdAt: fechaDelFormulario(createdAt) }),
    ...(orderNumber !== undefined && { orderNumber }),
    ...(type !== undefined && { type }),
  }
  const topologyWrite = tableId !== undefined || status !== undefined
  // 🔴 R4-2: tocar el cliente se decide bajo el candado de la venta (como toda escritura de su atribución).
  const tocaCliente = customerId !== undefined
  // hz:1b1ff063:D1: el módulo se carga ANTES de abrir la transacción (como los demás imports dinámicos de aquí).
  const cambioDeClienta = tocaCliente ? await import('@/services/mobile/order.mobile.service') : null
  const update = async (client: TxConReintento) => {
    // Con topología, `lockTableOrderScope` ya toma ESTA venta `FOR UPDATE` (más fuerte que el candado de la liga). Sin ella,
    // toda edición de metadatos toma primero el modo débil de la liga, sin ampliar el conjunto topológico.
    if (!topologyWrite && !(await bloquearCuentaParaEditar(client, { venueId, orderId }, 'ATRIBUCION')))
      throw new NotFoundError(`Order with ID ${orderId} not found in this venue`)
    // hz:e82938e1:D40: si la petición anula, los candados de las comandas de la cuenta (y de sus cuentas ligadas) van ANTES que el de la
    // venta: es el orden del armado (comandas → venta) y el retiro de abajo los vuelve a pedir sin esperar. Se toman ANTES de la foto
    // de la mesa (Codex d40-r2 #1): esperar a la cocina entre la foto y sus candados alargaba la ventana en la que otra cuenta de la
    // mesa cambia y la anulación sale con 503.
    // Codex d40-r3: la cuenta se lee antes, sin candado y ACOTADA a este negocio: una cuenta de otra sucursal no pide el candado
    // de su cocina (#1, 404 de abajo), y una ya anulada tampoco (#2: el reenvío idéntico, o el rechazo, no espera a la cocina). Si
    // cambia entre esta lectura y la de bajo candado, el retiro toma su candado a media transacción (rara vez; lo repite el 40P01).
    const pideAnular = status === 'CANCELLED' || status === 'DELETED'
    // Codex d40-r4 #1: quien anula se aparta primero (antes que la cocina y la cuenta); si ya no existe, se anula sin actor.
    const previa =
      topologyWrite && pideAnular ? await client.order.findFirst({ where: { id: orderId, venueId }, select: { status: true } }) : null
    // Codex d40-r4 #3: una mesa que no existe sale con 404 abajo, sin esperar antes a la cocina.
    const mesaExiste = !tableId || Boolean(await client.table.findFirst({ where: { id: tableId, venueId }, select: { id: true } }))
    const vaARetirar = Boolean(previa && previa.status !== 'CANCELLED' && previa.status !== 'DELETED' && mesaExiste)
    // Codex d40-r4 #1 y r6: quien anula se aparta primero (sucursal → empleado → cocina → cuenta), SÓLO si hay algo que retirar: un
    // reenvío, una cuenta ajena o una mesa inexistente no esperan por eso. Si ya no existe, se anula sin actor.
    const actor = vaARetirar ? await apartarActorDeLaAnulacion(client, venueId, opciones.staffId) : opciones.staffId
    if (vaARetirar) for (const id of (await cuentasDeSusComandas(client, venueId, orderId)).sort()) await tomarCandadoDeComandas(client, id)
    if (topologyWrite)
      await lockTableOrderScope(client, { venueId, orderIds: [orderId], tableIds: tableId ? [tableId] : [] }).catch(error => {
        if (error instanceof NotFoundError) {
          if (error.message === 'Venue not found' || error.message === 'Order not found') {
            throw new NotFoundError(`Order with ID ${orderId} not found in this venue`)
          }
          if (tableId && error.message === 'Table not found or does not belong to this venue') {
            throw new NotFoundError(`Table with ID ${tableId} not found in this venue`)
          }
        }
        throw error
      })
    // Get the current order to check previous status
    const currentOrder = await client.order.findFirst({
      where: {
        id: orderId,
        venueId,
      },
      select: {
        status: true,
        venueId: true,
        paymentStatus: true,
        customerId: true,
        customerName: true,
        tableId: true,
        servedById: true,
        createdAt: true,
        orderNumber: true,
        type: true,
        workOrderId: true,
      },
    })

    if (!currentOrder) {
      throw new NotFoundError(`Order with ID ${orderId} not found in this venue`)
    }
    exigirQueNoSeaDeEncargo(currentOrder.workOrderId)

    // La excepción es sólo volver a pedir la MISMA anulación, sin cambiar ningún campo efectivo del formulario.
    // El scope ya posee la Order: aquí sólo se relee; no se toma COBRO después de haber tomado las mesas.
    const reintentoPuroDeAnulacion =
      (status === 'CANCELLED' || status === 'DELETED') &&
      status === currentOrder.status &&
      Object.entries(camposEditados).every(([campo, valor]) => {
        const actual = currentOrder[campo as keyof typeof currentOrder]
        return valor instanceof Date ? actual instanceof Date && valor.getTime() === actual.getTime() : valor === actual
      })
    if (topologyWrite && !reintentoPuroDeAnulacion) await rechazarSiCuentaAnuladaEnTx(client, { venueId, orderId })

    // Cuentas fuera del plano (23-oct; founder «como Square»): el plano de mesas sólo pinta cuentas vivas CON mesa, así que este
    // PUT no puede esconder una cuenta que todavía debe dinero. El diálogo reenvía `status` y `tableId` siempre: cuenta el CAMBIO.
    // La mesa se cambia sólo en una cuenta que ya no puede revivir: cerrada Y cobrada, antes y después. Una anulada revive con un
    // cobro hecho sin red, y una cerrada sin cobrar con una ronda tardía (Codex r3 #1): las dos necesitan su mesa. Mover una abierta
    // es «Mover» en el POS.
    if (
      tableId !== undefined &&
      (tableId || null) !== currentOrder.tableId &&
      (currentOrder.status !== 'COMPLETED' || !esVentaYaCobrada(currentOrder) || (status !== undefined && status !== 'COMPLETED'))
    )
      throw new BadRequestError(MENSAJE_MESA_DE_CUENTA_ABIERTA, 'ORDER_TABLE_CHANGE_NOT_ALLOWED')
    // Sólo una cuenta que el cobro ya marcó PAGADA (PAID/REFUNDED), como Square: se cierra con el pago, no antes. Todo lo que puede
    // volver a subir el saldo (una ronda, quitar un descuento o una cortesía) ya rechaza una PAGADA; una cerrada aquí sin estarlo
    // volvía a deber y seguía cerrada, fuera del plano (Codex r4: cortesía total; r5: abono + descuento que luego se quita).
    if (status === 'COMPLETED' && currentOrder.status !== 'COMPLETED' && !esVentaYaCobrada(currentOrder)) {
      const venta = await ventaYaCobradaBajoCandado(client, { venueId, orderId })
      throw new BadRequestError(
        venta?.pendiente.greaterThan(0) ? mensajeCerrarConSaldo(venta.pendiente) : MENSAJE_CERRAR_SIN_PAGAR,
        'ORDER_CLOSE_WITH_BALANCE',
      )
    }

    // 🔴 R4-2 (ronda 4 post-QA de sellos tardíos; decisión «A»): `Order.customerId` es el respaldo heredado de la lealtad. En
    // una venta COBRADA, CAMBIAR el cliente sin `payments:create` (`orders:update` lo trae COCINA) ⇒ 403 y no se guarda nada
    // de esta petición. Mismo cliente, venta abierta o con permiso ⇒ como hoy. R11-2: «cobrada» es el predicado compartido
    // (también los cobros capturados que ya la cubren aunque el estado se atrasó), leído bajo este mismo candado.
    if (tocaCliente)
      await asegurarCambioDeClienteBajoCandado(client, {
        venueId,
        orderId,
        clienteNuevo: customerId || null,
        puedeCobrar: opciones.puedeCambiarClienteEnVentaCobrada === true,
        actor: opciones.customerAttribution,
      })

    if (customerId) {
      const customer = await client.customer.findFirst({
        where: {
          id: customerId,
          venueId,
        },
        select: { id: true },
      })

      if (!customer) {
        throw new NotFoundError(`Customer with ID ${customerId} not found in this venue`)
      }
    }

    if (tableId) {
      const table = await client.table.findFirst({
        where: {
          id: tableId,
          venueId,
        },
        select: { id: true },
      })

      if (!table) {
        throw new NotFoundError(`Table with ID ${tableId} not found in this venue`)
      }
      // Una ficha de barra sólo se abre con «Abrir cuenta» o abriendo la mesa: el panel no mete ahí una venta (reenviar la suya, sí).
      if (tableId !== currentOrder.tableId) await rechazarSiEsFicha(client, venueId, tableId, FICHA_SOLO_SE_ABRE)
    }

    if (servedById) {
      const staffVenue = await client.staffVenue.findFirst({
        where: {
          staffId: servedById,
          venueId,
        },
        select: { id: true },
      })

      if (!staffVenue) {
        throw new NotFoundError(`Staff with ID ${servedById} not found in this venue`)
      }
    }

    // 🔴 Diseño §C.6: pasar a CANCELLED / DELETED por este PUT ES cancelar la orden, y va por la MISMA cancelación
    // protegida que el DELETE (candado de la orden → relectura → sin dinero → sin cobro de terminal vivo). Antes escribía
    // cualquier `status` sin revisar nada. Una anulación repetida sólo llega aquí con los mismos datos normalizados.
    const cancelando = (status === 'CANCELLED' || status === 'DELETED') && status !== currentOrder.status
    // D4: quien CORRIGE la fecha decide el día de la ORDEN; su hora del aparato deja de mandar en los reportes (si no, la venta sin red
    // quedaba fuera del día viejo y del nuevo). Sus cobros no se tocan, como antes de D93: la corrección mueve la orden, nunca el dinero
    // (tocar los cobros rompía su guardia de escritores y el barrido de cocina, Codex 4b r1 #1–#3). Se compara por MINUTO: el formulario
    // del DASHBOARD reenvía la fecha recortada a minutos en cada guardado, y eso no es corregirla.
    const corrigeLaFecha =
      camposEditados.createdAt !== undefined &&
      Math.floor(camposEditados.createdAt.getTime() / 60_000) !== Math.floor(currentOrder.createdAt.getTime() / 60_000)
    // El archivo corta en «ahora»: una venta a futuro salía en la lista y no en él (hz:15ec4b14:D2, Codex r7 #7).
    if (corrigeLaFecha && camposEditados.createdAt! > new Date()) throw new BadRequestError('La fecha de la venta no puede ser futura.')
    let valesSoltados: ValesSoltados | null = null
    const escribir = (client: Prisma.TransactionClient) =>
      client.order.update({
        where: { id: orderId },
        data: {
          ...(status !== undefined && { status: camposEditados.status }),
          ...(customerId !== undefined && { customerId: camposEditados.customerId }),
          ...(customerName !== undefined && { customerName: camposEditados.customerName }),
          ...(tableId !== undefined && { tableId: camposEditados.tableId }),
          ...(servedById !== undefined && { servedById: camposEditados.servedById }),
          ...(createdAt !== undefined && { createdAt: camposEditados.createdAt }),
          ...(corrigeLaFecha && { clientCreatedAt: null }),
          ...(orderNumber !== undefined && { orderNumber: camposEditados.orderNumber }),
          ...(type !== undefined && { type: camposEditados.type }),
          ...(status === 'COMPLETED' && { completedAt: new Date() }),
          // Los escritores con CAS de versión se enteran de que la orden se canceló.
          ...(cancelando && { version: { increment: 1 } }),
          // hz:e82938e1:D39 (como D38 en `cancelOrderInTransaction`): la marca de «por mandar a cocina» se va con la anulación. Si se
          // quedaba y el dinero ya capturado reabría la cuenta antes del barrido (cada minuto), el barrido armaba la comanda de una
          // cancelada reabierta (regla S1: no vuelve a la cocina). Sólo al ANULAR: otra edición deja la marca de la ronda como estaba.
          ...(cancelando && { kitchenPendingAt: null }),
        },
        include: INCLUIR_EN_LA_RESPUESTA,
      })
    if (cancelando) {
      // hz:e82938e1:D40: como el DELETE, `cancelOrderInTransaction` y «Regresar saldo y cancelar»: la cocina deja de ver la cuenta anulada.
      // Antes este PUT anulaba la cuenta y su comanda pendiente se quedaba en la pantalla de cocina. Si la revisión de abajo la rechaza (con
      // dinero), la transacción entera se revierte y las comandas vuelven a estar como estaban.
      await retirarComandasDeVentaAnulada(client, venueId, orderId, { staffId: actor })
      await assertOrderCancellableUnderLock(
        client,
        { venueId, orderId },
        {
          mensajeConDinero: MENSAJE_ORDEN_CON_DINERO,
          contarPagosRegistrados: true,
          notFoundMessage: `Order with ID ${orderId} not found in this venue`,
        },
      )
      // 🔴 D2: la venta de vales queda como por la ruta de vales (vales libres, sin esperar por ellos), o se niega si su cobro puede
      // estar en camino.
      const { soltarValesAlCancelarLaVenta } = await import('@/services/mobile/areaTicketV7.mobile.service')
      valesSoltados = await soltarValesAlCancelarLaVenta(client, { venueId, orderId })
      // 🔴 LEALTAD (hz:a8104ac8:D1): el premio de sellos y los puntos canjeados vuelven al cliente, como al quitar el descuento.
      await devolverCanjesDeVentaAnuladaEnTx(client, { venueId, orderId, staffId: actor, camino: 'updateOrder' })
    }
    const updatedOrder = await escribir(client)
    // Spec § 5.1.8: cancelar una cuenta de tarjetas sin cobrar desactiva sus sobres PENDING en la misma transacción.
    if (cancelando) await desactivarSobresPendientesDeCuentaEnTx(client, { venueId, orderId, staffId: null })
    // hz:1b1ff063:D1: la clienta nueva no se queda con lo que sólo era de la anterior (lo mismo que «Cambiar cliente» del POS).
    const descuentosQuitados =
      cambioDeClienta && !cancelando && camposEditados.customerId !== currentOrder.customerId
        ? await cambioDeClienta.quitarDescuentosDeOtraClientaEnTx(
            client,
            venueId,
            orderId,
            currentOrder.customerId ?? null,
            camposEditados.customerId ?? null,
          )
        : []
    const cliente = camposEditados.customerId ?? null
    const movidos =
      cambioDeClienta && !cancelando && cliente !== currentOrder.customerId
        ? await moverLoEnviadoAlClienteEnTx(client, { venueId, orderId, cliente, quien: opciones.staffId ?? null })
        : null
    // Codex D1 r2 #4: si se quitó algo, la respuesta lleva el total ya recalculado, no el de antes del retiro.
    const respuesta =
      descuentosQuitados.length > 0 || movidos?.puestos.length || movidos?.quitados.length
        ? await client.order.findFirstOrThrow({ where: { id: orderId, venueId }, include: INCLUIR_EN_LA_RESPUESTA })
        : updatedOrder
    return { updatedOrder: respuesta, cancelando, valesSoltados, descuentosQuitados }
  }
  // S5b: siempre por withDeadlockRetry, también sin cambio de mesa, estado ni cliente (antes `update(prisma)`, una sola sentencia).
  const { updatedOrder, cancelando, valesSoltados, descuentosQuitados } = await withDeadlockRetry(update, {
    etiqueta: 'updateOrder',
    timeout: 15_000,
    maxWait: 5_000,
  })

  // 🔥 INVENTORY DEDUCTION: Automatically deduct stock when order is completed
  // 🔴 La deducción por CAMBIO DE STATUS se retiró (audit Codex xhigh 2026-08-14).
  // `Order.status` es estado OPERATIVO, no evidencia de pago: deducir aquí
  // contradecía la regla del repo ("el stock se descuenta sólo cuando la orden
  // queda pagada", .claude/rules/payments.md) y lo hacía SIN posting — con
  // movimientos `postingLineId: null` que el UNIQUE del vale no puede ver. Una
  // orden marcada COMPLETED a mano y luego liquidada con `settleOrder` se
  // deducía DOS VECES. La deducción vive donde debe: en los caminos de cobro,
  // vía posting durable.

  logAction({
    staffId: getContext()?.userId,
    venueId: updatedOrder.venueId,
    action: 'ORDER_UPDATED',
    entity: 'Order',
    entityId: updatedOrder.id,
    data: { status: updatedOrder.status },
  })
  if (cambioDeClienta && descuentosQuitados.length > 0) {
    cambioDeClienta.registrarDescuentosQuitadosPorCambioDeClienta(venueId, orderId, descuentosQuitados, opciones.staffId)
  }
  // Las listas abiertas en otras pantallas la enseñan como quedó (hz:15ec4b14:D2, Codex r7 #3). Una anulada avisa abajo con lo suyo.
  if (!cancelando) avisarQueCambioLaCuenta(venueId, orderId)

  // Cancelada por aquí, igual que por el DELETE: los referidos PENDING se anulan. Después del commit (abre su propia
  // transacción con `Order FOR UPDATE`). Nunca lanza.
  if (cancelando) {
    // D2: los vales que la cancelación dejó libres, con quien editó (después del commit, Codex r3 #1).
    const { auditarValesSoltados } = await import('@/services/mobile/areaTicketV7.mobile.service')
    auditarValesSoltados({ venueId, orderId, staffId: opciones.staffId, soltados: valesSoltados })
    const { onOrderCancelled } = await import('@/services/referrals/referralRefund.service')
    await onOrderCancelled({ orderId: updatedOrder.id, venueId: updatedOrder.venueId })
    // Las pantallas abiertas se enteran como con `cancelOrder` (auditoría Fable 11-sep, P3-7).
    await avisarOrdenCancelada(updatedOrder.venueId, updatedOrder.id, updatedOrder.status === 'DELETED' ? 'DELETED' : 'CANCELLED')
  }

  return updatedOrder
}

// D21: sin «Reembolsa primero»; un reembolso no la vuelve eliminable (`orderBalance.ts`).
const MENSAJE_ORDEN_CON_DINERO =
  'Esta orden tiene pagos registrados y no se puede eliminar. Si hay que devolver dinero, alguien con permiso lo hace con Reembolso en el POS o en el panel.'

/**
 * Eliminar una orden.
 */
export async function deleteOrder(venueId: string, orderId: string, performedBy?: string) {
  // 🔴 Diseño §C.6: todo dentro de UNA transacción, bajo el MISMO candado de la orden que toman la admisión de un cobro
  // y el registro del dinero. Antes la revisión de pagos corría fuera de toda transacción y no miraba la terminal: un
  // pago o una admisión podía colarse entre la lectura y el UPDATE.
  //
  // 🔴 Una orden con dinero adentro NO se cancela por aquí (auditoría 2026-08-12): cancelarla la volvía invisible para
  // reportes con el cobro registrado y el stock ya deducido — sin reembolso ni reposición. El camino correcto es
  // reembolsar primero. Se revisan paymentStatus Y los Payments reales porque hay estados inconsistentes históricos
  // (PENDING con pagos COMPLETED); un `Payment.type` nulo (legacy) cuenta como dinero.
  // R65 b: `valesSoltados` nace DENTRO de cada intento y sale en el retorno.
  const { cancelledOrder, valesSoltados } = await withDeadlockRetry(
    async tx => {
      let valesSoltados: ValesSoltados | null = null
      // Primero el candado de comandas (mismo orden que el armado): la cocina deja de ver la cuenta anulada.
      // Quien la borra se aparta antes que la cocina, como en `updateOrder` (hz:e82938e1:D40): así firma también lo que se retira.
      const actor = await apartarActorDeLaAnulacion(tx, venueId, performedBy)
      await retirarComandasDeVentaAnulada(tx, venueId, orderId, { staffId: actor })
      await assertOrderCancellableUnderLock(
        tx,
        { venueId, orderId },
        {
          mensajeConDinero: MENSAJE_ORDEN_CON_DINERO,
          contarPagosRegistrados: true,
          notFoundMessage: `Order with ID ${orderId} not found in this venue`,
        },
      )
      // 🔴 D2: una venta de vales queda como por la ruta de vales: sus vales vuelven a poder cobrarse (sin esperar por ellos).
      const { soltarValesAlCancelarLaVenta } = await import('@/services/mobile/areaTicketV7.mobile.service')
      valesSoltados = await soltarValesAlCancelarLaVenta(tx, { venueId, orderId })
      // 🔴 LEALTAD (hz:a8104ac8:D1): el premio de sellos y los puntos canjeados vuelven al cliente, como al quitar el descuento.
      await devolverCanjesDeVentaAnuladaEnTx(tx, { venueId, orderId, staffId: performedBy, camino: 'deleteOrder' })
      const cancelada = await tx.order.update({
        where: { id: orderId },
        // La versión sube para que los escritores con CAS (anular, descontar) se enteren de la cancelación.
        // hz:e82938e1:D39 (como D38): las comandas ya se retiraron (arriba) y la marca de «por mandar a cocina» se va con la anulación;
        // si se quedaba y el dinero ya capturado reabría la cuenta antes del barrido, el barrido la armaba (regla S1: no vuelve).
        data: { status: 'CANCELLED', kitchenPendingAt: null, version: { increment: 1 } },
      })
      // Spec § 5.1.8: los sobres PENDING de una cuenta de tarjetas sin cobrar quedan DEACTIVATED.
      await desactivarSobresPendientesDeCuentaEnTx(tx, { venueId, orderId, staffId: null })
      return { cancelledOrder: cancelada, valesSoltados }
    },
    { etiqueta: 'deleteOrder', timeout: 15_000, maxWait: 5_000 },
  )

  logAction({
    staffId: getContext()?.userId,
    venueId: cancelledOrder.venueId,
    action: 'ORDER_CANCELLED',
    entity: 'Order',
    entityId: cancelledOrder.id,
    data: { status: cancelledOrder.status },
  })
  // D2: los vales que la cancelación dejó libres, con quien canceló (después del commit, Codex r3 #1).
  {
    const { auditarValesSoltados } = await import('@/services/mobile/areaTicketV7.mobile.service')
    auditarValesSoltados({ venueId, orderId, staffId: performedBy, soltados: valesSoltados })
  }

  // Referidos: anula los PENDING de esta orden y revierte premios (defensa en
  // profundidad). Nunca lanza.
  {
    const { onOrderCancelled } = await import('@/services/referrals/referralRefund.service')
    await onOrderCancelled({ orderId: cancelledOrder.id, venueId: cancelledOrder.venueId })
  }

  // Las pantallas abiertas se enteran como con `cancelOrder` (auditoría Fable 11-sep, P3-7).
  await avisarOrdenCancelada(cancelledOrder.venueId, cancelledOrder.id, 'CANCELLED')

  return cancelledOrder
}

const CANCELAR_SIN_COBRAR = {
  contarPagosRegistrados: true,
  rechazarYaCancelada: true,
  rechazarCuentaDeMesa: true,
  mensajeConDinero:
    'Esta cuenta tiene pagos registrados y no se puede cancelar. Si hay que devolver dinero, alguien con permiso lo hace con Reembolso en el POS o en el panel.',
}

async function exigirQueNoSeaDeMesaNiEnLinea(db: Prisma.TransactionClient, venueId: string, orderId: string) {
  const order = await db.order.findFirst({
    where: { id: orderId, venueId },
    select: {
      ...{ id: true, tableId: true, onlineOrder: { select: { id: true } } },
      ...{ mergedIntoOrderId: true, source: true, posRawData: true, status: true, paymentStatus: true, workOrderId: true },
    },
  })
  if (!order) throw new NotFoundError('Esta cuenta no existe en este negocio.')
  if (order.tableId) throw new BadRequestError(MENSAJE_CUENTA_DE_MESA, 'ORDER_IS_TABLE')
  if (order.onlineOrder) throw new BadRequestError('Es un pedido en línea: cancélalo desde «Pedidos en línea».', 'ORDER_IS_ONLINE')
  return order
}

/** Las reglas de `cancelarCuentaSinCobrar` sin candados ni escrituras: el asistente las corre antes de pedir el «sí» (hz:3d4be3d8:D1). */
export async function exigirCuentaCancelable(venueId: string, orderId: string): Promise<void> {
  const order = await exigirQueNoSeaDeMesaNiEnLinea(prisma, venueId, orderId)
  if (order.mergedIntoOrderId) throw new BadRequestError(MENSAJE_CUENTA_JUNTADA, 'ORDER_CANCELLED_NO_EDIT')
  await rechazarSiNoSePuedeCancelar(prisma, order, { venueId, orderId }, CANCELAR_SIN_COBRAR)
}

/**
 * «Cancelar orden» del panel (Amaena, 30-oct): el negocio quita una cuenta que nunca se va a cobrar, con motivo. Es la MISMA
 * cancelación del POS (`cancelOrderInTransaction`: candados, vales, sobres, comandas y aviso), más lo que el panel exige:
 *   · sólo cuentas que no son de mesa (se anulan en el POS) ni pedidos en línea (tienen su «Cancelar») (Codex plan r1 #2-#4, #7);
 *   · cualquier pago COMPLETED cuenta como dinero, como en `deleteOrder`;
 *   · una ya cancelada responde 409 sin escribir otra vez (r1 #6);
 *   · el motivo va sólo a la bitácora: no pisa las notas de la cuenta (r1 #5).
 */
export async function cancelarCuentaSinCobrar(
  venueId: string,
  orderId: string,
  motivo: string,
  staffId: string,
  /** La procedencia MCP (`mcpProvenance`): la ÚNICA entrada de bitácora dice qué app la hizo (Codex código r2 #2). */
  datosDeBitacora?: Record<string, unknown>,
) {
  const { cancelOrderInTransaction, publishCancelledOrder } = await import('@/services/mobile/order.mobile.service')
  const result = await withDeadlockRetry(
    async tx => {
      // La mesa y el pedido en línea no cambian bajo una cancelación: se leen sin candado, antes del orden de candados del POS.
      // La mesa se vuelve a revisar bajo el candado (`rechazarCuentaDeMesa`): ésta sólo evita tomar candados de más.
      await exigirQueNoSeaDeMesaNiEnLinea(tx, venueId, orderId)
      return cancelOrderInTransaction(tx, venueId, orderId, undefined, staffId, undefined, {
        ...CANCELAR_SIN_COBRAR,
        rechazarJuntada: true,
      })
    },
    { etiqueta: 'cancelarCuentaSinCobrar', ...ORDER_LOCK_WAIT_BUDGET },
  )
  await publishCancelledOrder(venueId, result, staffId, motivo, datosDeBitacora)
}

/**
 * Settle a single order's pending balance (mark pay-later order as paid)
 * Used for cash/deposit payments received outside the system
 *
 * @param venueId - Venue ID (multi-tenant filter)
 * @param orderId - Order ID to settle
 * @param notes - Optional notes about the settlement (e.g., "Paid in cash", "Bank transfer received")
 * @returns Settlement result with amount settled
 */
export async function settleOrder(
  venueId: string,
  orderId: string,
  notes?: string,
  actorStaffId: string | null = null,
): Promise<{
  orderId: string
  orderNumber: string
  settledAmount: number
  message: string
}> {
  // Verify order exists and belongs to this venue
  const order = await prisma.order.findFirst({
    where: {
      id: orderId,
      venueId, // ✅ CRITICAL: Multi-tenant filter
    },
    select: {
      id: true,
      orderNumber: true,
      total: true,
      remainingBalance: true,
      paymentStatus: true,
      workOrderId: true,
      // Respaldo para la lealtad de una orden sin `OrderCustomer`: el cliente que la orden ya trae.
      customer: { select: { id: true, firstName: true, lastName: true } },
    },
  })

  if (!order) {
    throw new NotFoundError(`Order with ID ${orderId} not found`)
  }
  exigirQueNoSeaDeEncargo(order.workOrderId, 'liquidar')

  const remainingBalance = Number(order.remainingBalance)

  // Check if order has pending balance
  if (remainingBalance <= 0 || order.paymentStatus === 'PAID') {
    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      settledAmount: 0,
      message: 'Order has no pending balance to settle',
    }
  }

  // 🔴 Transición CONDICIONAL (auditoría 2026-08-12): el guard de arriba lee
  // fuera de la transacción, así que dos settles concurrentes lo pasaban los
  // dos y creaban DOS pagos CASH por el mismo saldo. Solo quien gana el CAS
  // (PENDING/PARTIAL → PAID) crea el Payment; el perdedor sale sin efecto.
  //
  // 🔴 Y el MONTO se relee DENTRO de la tx amarrado a `version` (auditoría
  // 2026-08-13): el snapshot de arriba podía quedar viejo — un pago parcial
  // concurrente (TPV) dejaba la orden PARTIAL, el CAS de estados seguía
  // pasando, y el Payment se creaba por el saldo VIEJO: $160 de pagos contra
  // una orden de $100, con paidAmount pisado. Con el CAS sobre `version`, un
  // cambio entre la relectura y la transición hace count=0 y no se cobra nada.
  // Base de venta SIN propina para la lealtad, leída DENTRO de la transacción: es la misma base
  // que entregan los demás canales (`Math.max(0, total − propina)`).
  const reconciliationEnabled = await resolvePaymentShiftReconciliationEnabled(prisma, venueId)
  // R11-8: los vales v7 de la venta; se importa ANTES de abrir la transacción (para no cargar módulos dentro de ella).
  const { lockAreaTicketCheckoutHierarchy, cerrarSesionDeValesAlCerrarLaVenta } = await import(
    '@/services/mobile/areaTicketV7.mobile.service'
  )
  // R65 b: lo que el cuerpo deja para después del commit nace DENTRO de cada intento y sale en el retorno.
  const { settledAmount, postingId, settlementPaymentId, baseParaLealtad, sesionDeValesCerrada, tableId } = await withDeadlockRetry(
    async tx => {
      let postingId: string | null = null
      let settlementPaymentId: string | null = null
      let baseParaLealtad = 0
      let sesionDeValesCerrada = false
      let tableId: string | null = null
      const settledAmount = await (async () => {
        // 🔴 R11-8: PRIMERA sentencia, la jerarquía de vales (sesión → vales → venta; `null` sin sesión), antes del candado de la venta:
        // el orden de la finalización y del registrador de la terminal.
        const vales = await lockAreaTicketCheckoutHierarchy(tx, { venueId, orderId })
        sesionDeValesCerrada = false
        await lockExistingOrderForPayment(tx, { venueId, orderId })
        // hz:ddfcd1d0:D5 (Codex r7 #2): una sucursal con las ventas apagadas no cobra una cuenta, tampoco desde el panel (como el efectivo del POS,
        // Codex r3 #1). Bajo el candado de las ventas, después del de la venta: o termina antes del apagado o ya lo lee.
        await assertVenueSalesEnabledInTx(tx, venueId)
        const fresh = await tx.order.findFirst({
          where: { id: orderId, venueId },
          select: {
            total: true,
            remainingBalance: true,
            tipAmount: true,
            paymentStatus: true,
            version: true,
            status: true,
            thirdPartyCashDue: true,
            mergedIntoOrderId: true,
            tableId: true,
          },
        })
        if (!fresh) return null
        // Rappi 2b (T7): liquidar crea un efectivo NUEVO sin propina ni lo de Rappi ⇒ 409 antes de escribir.
        rechazarAccionDeCobroSobreRappiEnEfectivo(fresh)
        // Pedidos en línea fase 2: un pedido pagado con tarjeta en línea no se «liquida» en efectivo.
        await assertNotCardOnlineOrderInTx(tx, { venueId, orderId })
        // 🔴 Founder 3-oct / Codex r13 #3: «liquidar» crea en este momento un efectivo a nombre del negocio: es un cobro NUEVO. Sobre una
        // cancelada o borrada ⇒ 400 con el texto del founder, dentro de la transacción y bajo el candado: nada se escribe. (No hay llave
        // que resolver: la liquidación no la recibe.)
        rechazarCobroNuevoSobreCancelada(fresh.status, fresh.mergedIntoOrderId)
        const freshRemaining = Number(fresh.remainingBalance)
        if (freshRemaining <= 0 || fresh.paymentStatus === 'PAID') return null

        // 🔴 La FUENTE DE VERDAD del saldo son los Payments, no el denormalizado
        // de la orden (audit ronda 3): el escritor legacy del TPV
        // (updateOrderTotalsForStandalonePayment, payment.tpv.service.ts:810)
        // commitea el Payment PRIMERO y escribe los totales de la orden DESPUÉS,
        // a ciegas — un settle en esa ventana veía remainingBalance intacto y
        // cobraba el saldo completo encima del pago recién commiteado. El monto a
        // liquidar es el MÍNIMO entre el saldo denormalizado y (total − Σ pagos
        // COMPLETED): nunca puede exceder lo que los pagos reales dejan pendiente,
        // aunque el escritor legacy no participe de ningún candado.
        const paidAgg = await tx.payment.aggregate({
          where: { orderId, venueId, status: 'COMPLETED' },
          _sum: { amount: true, tipAmount: true },
        })
        const paidSum = Number(paidAgg._sum.amount ?? 0)
        const priorCompletedPaymentCount = await countPriorCompletedPayments(tx, { venueId, orderId })
        // `Order.total` incluye propinas acumuladas (así lo escribe el TPV); se
        // comparan peras con peras restando la propina de ambos lados.
        const orderTotalSansTips = Number(fresh.total) - Number(fresh.tipAmount ?? 0)
        const remainingByPayments = Math.max(0, Number((orderTotalSansTips - paidSum).toFixed(2)))
        const toSettle = Math.min(freshRemaining, remainingByPayments)
        if (toSettle <= 0) return null
        baseParaLealtad = Math.max(0, orderTotalSansTips)

        // El CAS va amarrado a `version` Y a `remainingBalance`: cerca a los
        // escritores que sí incrementan version y a cualquier update ya visible.
        const transition = await tx.order.updateMany({
          where: {
            id: orderId,
            venueId,
            paymentStatus: { in: ['PENDING', 'PARTIAL'] },
            version: fresh.version,
            remainingBalance: fresh.remainingBalance as any,
          },
          data: {
            paymentStatus: 'PAID',
            paidAmount: fresh.total,
            remainingBalance: 0,
            version: { increment: 1 },
            // Queda cerrada, como al cobrarla en la caja (hz:15ec4b14:D2): el barrido de pagadas-abiertas no alcanza una de más de 30 días.
            ...(fresh.status !== 'COMPLETED' && { status: 'COMPLETED' as const, completedAt: new Date() }),
            // 🔴 Liquidar ES el momento en que la orden queda PAGADA: marca la elegibilidad de lealtad
            // igual que la PAX y el efectivo móvil (revisión del 5-sep-2026). Sin esta columna el
            // reconciliador (`loyalty-reconciliation.job`) nunca vería esta orden, y si la acreditación
            // de abajo falla el sello se perdía para siempre — sin un solo error.
            loyaltyEligibleAt: new Date(),
            loyaltyStaffId: actorStaffId,
          },
        })
        if (transition.count === 0) {
          return null
        }

        const shiftAmount = new Prisma.Decimal(toSettle)
        const shiftTip = new Prisma.Decimal(0)
        const shiftClaim = await claimShiftForCapturedPayment(tx, {
          venueId,
          amountPesos: shiftAmount,
          tipPesos: shiftTip,
          incrementTotalOrders: priorCompletedPaymentCount === 0,
          orderId,
        })

        // Create a payment record to track the settlement
        const settlementPayment = await tx.payment.create({
          data: {
            venueId,
            orderId,
            shiftId: shiftClaim.shiftId ? shiftClaim.shiftId : undefined,
            amount: toSettle,
            tipAmount: 0,
            method: 'CASH', // Default to cash for manual settlements
            // 🔴 Decisión del founder (27-ago): el efectivo liquidado desde el dashboard SÍ entró
            // al cajón. Sello explícito para no depender del fallback por método (fase 2).
            fundsFlow: 'CASH_DRAWER',
            status: 'COMPLETED',
            feePercentage: 0,
            feeAmount: 0,
            netAmount: toSettle,
            source: 'OTHER',
            processorData: notes ? { settlementNote: notes, settledViaDashboard: true } : { settledViaDashboard: true },
          },
        })

        await recordPendingPaymentShiftReconciliation(tx, {
          claim: shiftClaim,
          venueId,
          paymentId: settlementPayment.id,
          orderId,
          staffId: actorStaffId,
          channel: 'settleOrder',
          amountPesos: shiftAmount,
          tipPesos: shiftTip,
          reconciliationEnabled,
        })

        // hz:de3ca3e4:D1 (v12.3 B1): la gaveta abierta de su caja se GUARDA en el pago aquí (ayudante común de los escritores de efectivo):
        // si alguien firma antes de que se anote el movimiento, entra NORMAL a ese corte.
        await guardarLaCajaDelCobroEnTx(tx, {
          venueId,
          paymentId: settlementPayment.id,
          caja: { tipo: 'PRINCIPAL' },
          llegada: settlementPayment.createdAt,
          horaDelCobro: null,
          efectivo: paymentCountsAsDrawerCash(settlementPayment),
        })

        // 🔴 S9 v5 (B3): la nota del dinero que entra; «Liquidar» nunca reabre (la cancelada la rechaza arriba).
        await notarDineroEnFolioCerradoEnTx(tx, {
          venueId,
          orderId,
          entra: new Prisma.Decimal(toSettle),
          reabierta: false,
          canal: 'settleOrder',
          paymentId: settlementPayment.id,
          staffId: actorStaffId,
        })

        // 🔴 El fiado liquidado TAMBIÉN descuenta (fase 5). Las órdenes pay-later
        // nacen con items reales y la mercancía salió cuando se sirvió; bajo la
        // regla vigente ("se descuenta al quedar pagada"), liquidar ES ese momento.
        // Era el único camino de cobro que marcaba PAID sin tocar inventario.
        // El vale nace DENTRO del CAS: quien pierde la carrera no llega aquí, así
        // que dos liquidaciones concurrentes no pueden descontar dos veces.
        const itemsParaPosting = await tx.orderItem.findMany({
          where: { orderId },
          include: { modifiers: { include: { modifier: true } } },
        })
        const posting = await createSalePostingInTx(tx, {
          venueId,
          orderId,
          items: itemsParaPosting as any,
          staffId: null,
        })
        postingId = posting?.id ?? null
        // R8 / Review Focus 3: liquidar desde el dashboard activa los sobres de una cuenta de tarjetas en esta transacción.
        await alQuedarPagadaEnTx(tx, { venueId, orderId, staffId: actorStaffId, items: itemsParaPosting })
        settlementPaymentId = settlementPayment.id
        tableId = fresh.tableId
        // 🔴 R11-8: este vale ya tomó todos los renglones (también los del vale v7): la sesión deja de presentarse cobrable.
        if (vales) sesionDeValesCerrada = await cerrarSesionDeValesAlCerrarLaVenta(tx, vales.session, { venueId, orderId })
        // FT-GRAVES T2: el MISMO gancho de comisión que la terminal, con el dinero. El esquema decide a quién; sin persona, nada.
        await enqueuePaymentCommissionInTx(tx, settlementPayment.id)

        return toSettle
      })()
      return { settledAmount, postingId, settlementPaymentId, baseParaLealtad, sesionDeValesCerrada, tableId }
    },
    { etiqueta: 'settleOrder', ...ORDER_LOCK_WAIT_BUDGET },
  )

  // Fase 2 de la unificación de caja: la liquidación en efectivo TAMBIÉN sube el cajón.
  // Antes el reporte de ventas subía y el arqueo no ⇒ FALTANTE falso al cerrar. Va DESPUÉS
  // del commit y falla abierto: el dinero ya está liquidado, el cajón sólo lo refleja.
  if (settledAmount !== null && settlementPaymentId) {
    // D10-B: liquidar en efectivo una cuenta con una tarjeta en duda deja su rastro. Sin esperarlo.
    void avisarEfectivoConTarjetaEnDuda({
      id: settlementPaymentId,
      venueId,
      orderId,
      amount: settledAmount,
      tipAmount: 0,
      method: 'CASH',
      fundsFlow: 'CASH_DRAWER',
      processedById: actorStaffId,
    })
    try {
      await postCashSaleToDrawer({
        venueId,
        paymentId: settlementPaymentId,
        // Varias cajas: la liquidación del panel es un pago nuevo sin aparato, de la principal (D-M15).
        caja: { tipo: 'PRINCIPAL' },
        orderId,
        status: 'COMPLETED',
        type: 'REGULAR',
        amount: settledAmount,
        tipAmount: 0,
        method: 'CASH',
        fundsFlow: 'CASH_DRAWER',
        staffId: null,
      })
    } catch (err) {
      logger.error('[CASH-DRAWER] Falló registrar la liquidación en el cajón (la liquidación NO se afecta)', {
        orderId,
        paymentId: settlementPaymentId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (settledAmount === null) {
    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      settledAmount: 0,
      message: 'Order has no pending balance to settle',
    }
  }

  if (tableId) {
    const { liberarMesasLiquidadas } = await import('../tpv/table.tpv.service')
    await liberarMesasLiquidadas(venueId, [tableId])
  }

  // 🔴 Lealtad: la MISMA regla que todos los canales de cobro (`awardLoyaltyForPaidOrder`), después
  // del commit y sin poder tumbar la liquidación. Este camino y `settleCustomerBalance` eran los dos
  // que marcaban PAID sin sellar ni dar puntos: el fiado liquidado desde el dashboard —justo el
  // cliente con más probabilidad de estar inscrito en la tarjeta— se quedaba sin su café gratis.
  // Import dinámico como en `payCashOrder`: el helper importa de `customer.dashboard.service`.
  try {
    const { awardLoyaltyForPaidOrder } = await import('@/services/shared/loyaltyOnPaidOrder')
    await awardLoyaltyForPaidOrder({
      venueId,
      orderId,
      orderTotal: baseParaLealtad,
      staffId: actorStaffId,
      legacyCustomer: order.customer
        ? { id: order.customer.id, firstName: order.customer.firstName, lastName: order.customer.lastName }
        : null,
    })
  } catch (err) {
    logger.error('[LOYALTY] Falló acreditar la lealtad al liquidar (la liquidación NO se afecta; el reconciliador reintenta)', {
      orderId,
      error: err instanceof Error ? err.message : String(err),
    })
  }

  // Aplicar el vale ya commiteado. Nunca lanza hacia arriba: la liquidación
  // (dinero) está hecha, y un fallo aquí deja el posting PENDING para que el
  // sweeper lo reintente — visible, no perdido.
  if (postingId) {
    try {
      await applySalePosting(postingId, actorStaffId)
    } catch (err) {
      logger.error('[InventoryPosting] Falló la deducción al liquidar (la liquidación NO se afecta)', {
        orderId,
        postingId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  // REFERRAL HOOK: trigger referral qualification if this order had a pending referral
  try {
    const { onOrderPaid } = await import('@/services/referrals/referralQualification.service')
    await onOrderPaid({ orderId, venueId })
  } catch (err) {
    console.error('[referral hook] onOrderPaid failed for order', orderId, err)
  }

  logger.info(`Order settled: ${orderId}`, {
    venueId,
    orderId,
    orderNumber: order.orderNumber,
    settledAmount,
    notes,
  })

  logAction({
    staffId: getContext()?.userId,
    venueId,
    action: 'ORDER_SETTLED',
    entity: 'Order',
    entityId: order.id,
    data: { settledAmount, orderNumber: order.orderNumber, ...(sesionDeValesCerrada ? { sesionDeValesCerrada: true } : {}) },
  })

  return {
    orderId: order.id,
    orderNumber: order.orderNumber,
    settledAmount,
    message: `Successfully settled order ${order.orderNumber} for ${settledAmount}`,
  }
}
