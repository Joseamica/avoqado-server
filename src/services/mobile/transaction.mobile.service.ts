/**
 * Mobile Transaction Service
 *
 * Provides transaction (payment) data for the iOS/Android app.
 * Reuses query patterns from payment.dashboard.service.ts but
 * returns a lighter payload suitable for mobile clients.
 */

import { OrderDiscount, PaymentMethod, Prisma, TransactionStatus } from '@prisma/client'
import { filtroPorFolio } from '@/services/shared/filtroPorFolio'
import { nombreDelPago } from '@/services/shared/nombreDelPago'
import { NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { etiquetaDeFicha } from '../../utils/etiquetaDeCuenta'
import { isCustomerAssignableSale, type CustomerAttributionActor } from '../shared/customerAttributionPolicy'
import { listRefundsForPayment } from '../dashboard/refund.dashboard.service'
import { devolvibleDe, leerDevolvibleDeLaOrden } from '../fiscal/cobradoDeLaOrden'
import { centavosDevueltosPorComponente, centavosYaDevueltos } from '../shared/devueltoDeUnCobro'
import {
  comprobanteDelPago,
  cortesiaEnCeroDe,
  sinCargosDeApp,
  totalDelRenglonEnElTicket,
  totalesSinLaCortesia,
} from '../shared/ticketTotals'
import { copiaGuardada } from '../shared/lineasDelTicket'
import { fotocopiaDelRecibo } from '../shared/fotocopiaDelRecibo'
import { nombresDeLosCombos } from '../shared/combosDelRecibo'
import { seDevuelveEnTerminal, sePuedeEscogerComoDevolver } from '../tpv/terminalRefundTarget'
import { isGiftCardTenderKind } from '../giftCards/giftCardTender'
import {
  MENSAJE_PAGO_EN_LINEA_SE_DEVUELVE_POR_LA_RESERVA,
  isReservationPrepaymentTenderKind,
} from '../reservation/reservationPrepaymentPredicates'
import { exchangeDetailFields } from '../exchanges/exchangeDetail'
import { tiemposDeLaVenta } from './tiemposDeLaVenta'
import { opcionDeSaldoAFavor, saldosAFavorDeReembolsos } from '../storeCredit/storeCreditRefund.service'
import { esDevolucionASaldoAFavor, esMedioDeSaldoAFavor } from '../fiscal/fiscalScope'

export interface MobileTransactionFilters {
  search?: string
  method?: PaymentMethod
  dateFrom?: string // ISO date string
  dateTo?: string // ISO date string
  /**
   * hz:db9d6bcf:D3 (Codex r1 #4): id del último renglón que el POS ya tiene. Con `dateTo` (su hora), lo que sigue se pide
   * DESPUÉS de ese renglón en el orden (hora, id) y `page` se ignora: un cobro nuevo con la misma hora ya no recorre a los demás.
   * Opcional: las apps viejas no lo mandan y paginan por número como siempre.
   */
  despuesDe?: string
}

/**
 * Get paginated transactions for a venue (mobile-optimized).
 */
export async function getTransactions(venueId: string, page: number, pageSize: number, filters?: MobileTransactionFilters) {
  if (!venueId) {
    throw new NotFoundError('El ID de la sucursal es requerido')
  }

  const porCursor = Boolean(filters?.despuesDe && filters?.dateTo)
  const skip = porCursor ? 0 : (page - 1) * pageSize
  const take = pageSize

  // D1 (IQ, 5-nov-2026): un pago FAILED (no se cobró, p. ej. una venta duplicada anulada) tampoco va: las apps no leen `status`
  // en la lista y lo pintaban como una venta cobrada más.
  const whereClause: any = {
    venueId,
    status: {
      notIn: ['PENDING', 'FAILED'] as TransactionStatus[],
    },
  }

  if (filters) {
    if (filters.method) {
      whereClause.method = filters.method
    }

    if (filters.dateFrom || filters.dateTo) {
      whereClause.createdAt = {}
      if (filters.dateFrom) {
        whereClause.createdAt.gte = new Date(filters.dateFrom)
      }
      if (filters.dateTo && !porCursor) {
        whereClause.createdAt.lte = new Date(filters.dateTo)
      }
    }

    if (porCursor) {
      // El mismo orden que la lista: hora desc, id desc. Lo que sigue = más viejo, o del mismo instante con id menor.
      const hasta = new Date(filters.dateTo!)
      whereClause.AND = [{ OR: [{ createdAt: { lt: hasta } }, { createdAt: hasta, id: { lt: filters.despuesDe } }] }]
    }

    if (filters.search) {
      const searchTerm = filters.search.trim()
      const searchNumber = parseFloat(searchTerm)

      whereClause.OR = [
        ...(isNaN(searchNumber) ? [] : [{ amount: { gte: searchNumber, lt: searchNumber + 1 } }]),
        { maskedPan: { contains: searchTerm, mode: 'insensitive' } },
        { referenceNumber: { contains: searchTerm, mode: 'insensitive' } },
        { authorizationNumber: { contains: searchTerm, mode: 'insensitive' } },
        { order: filtroPorFolio(searchTerm) },
        {
          processedBy: {
            OR: [{ firstName: { contains: searchTerm, mode: 'insensitive' } }, { lastName: { contains: searchTerm, mode: 'insensitive' } }],
          },
        },
      ]
    }
  }

  const [payments, total] = await prisma.$transaction([
    prisma.payment.findMany({
      where: whereClause,
      select: {
        id: true,
        amount: true,
        tipAmount: true,
        method: true,
        // hz:9509ef76:D6: con qué se pagó un `OTHER` (`nombreDelPago`).
        tenderLabel: true,
        externalSource: true,
        status: true,
        cardBrand: true,
        maskedPan: true,
        referenceNumber: true,
        createdAt: true,
        // 1b Q28: qué cobro es saldo de tarjeta de regalo.
        tenderType: { select: { systemKind: true } },
        order: {
          select: {
            orderNumber: true,
            // D4 (mesas40): la reimpresión dice «Mesa N» / «Para llevar» como el ticket del cobro.
            type: true,
            // La ficha de barra enseña el nombre de la cuenta (`etiqueta`).
            customerName: true,
            table: { select: { number: true, isTabSlot: true } },
          },
        },
        processedBy: {
          select: {
            firstName: true,
            lastName: true,
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take,
    }),
    prisma.payment.count({
      where: whereClause,
    }),
  ])

  // Saldo a favor (spec §5.5, Codex plan r1 h9): la reimpresión del REFUND dice a quién se abonó. Una consulta, acotada por la página.
  const saldos = await saldosAFavorDeReembolsos(
    venueId,
    payments.filter(p => esMedioDeSaldoAFavor(p.tenderType?.systemKind)).map(p => p.id),
  )

  return {
    data: payments.map(p => ({
      id: p.id,
      amount: Number(p.amount),
      tipAmount: Number(p.tipAmount),
      method: p.method,
      // Aditivo (hz:9509ef76:D6): «Rappi», «Vales», «Tarjeta (otra terminal)»; null = basta el método.
      tenderLabel: nombreDelPago(p),
      status: p.status,
      cardBrand: p.cardBrand,
      maskedPan: p.maskedPan,
      referenceNumber: p.referenceNumber,
      createdAt: p.createdAt.toISOString(),
      orderNumber: p.order?.orderNumber ?? null,
      staffName: p.processedBy ? `${p.processedBy.firstName ?? ''} ${p.processedBy.lastName ?? ''}`.trim() : null,
      // Aditivos (D4, mesas40): opcionales; sin orden o sin mesa, null.
      orderType: p.order?.type ?? null,
      tableNumber: p.order?.table?.number ?? null,
      // Aditivo (fichas de barra): el mismo texto que cocina y el detalle de la orden («Juan», «Mesa 5»); sin orden o sin mesa, null.
      etiqueta: p.order ? etiquetaDeFicha(p.order) : null,
      // Aditivo (1b Q28): las apps lo nombran «Tarjeta de regalo».
      esSaldoDeTarjeta: isGiftCardTenderKind(p.tenderType?.systemKind),
      // Aditivo (hz:bdaccc8f:D2): el anticipo de una reserva; las apps lo nombran «Pagado en línea», no «Otro».
      esPagadoEnLinea: isReservationPrepaymentTenderKind(p.tenderType?.systemKind),
      // Aditivo (saldo a favor): sólo en la devolución a saldo; «Devuelto con: Saldo a favor (nombre)».
      ...reimpresionDeSaldo(saldos.get(p.id)),
    })),
    meta: {
      total,
      page,
      pageSize,
      pageCount: Math.ceil(total / pageSize),
      // Con `despuesDe`, `total` es lo que queda desde ese renglón: hay más si `total` > lo que vino en `data`.
      ...(porCursor ? { porCursor: true } : {}),
    },
  }
}

/** Lo que la reimpresión de una devolución a saldo necesita: a quién y cuánto (la destinataria, no la clienta de la venta). */
const reimpresionDeSaldo = (s: { customerName: string; amountCents: number } | undefined) =>
  s ? { storeCredit: { customerName: s.customerName, amountCents: s.amountCents } } : {}

/** Pesos → centavos enteros (la convención del carril de reembolso). */
const toCents = (pesos: unknown): number => Math.round(Number(pesos ?? 0) * 100)

type DescuentoDeLaVenta = Pick<
  OrderDiscount,
  'type' | 'isManual' | 'discountId' | 'couponCodeId' | 'loyaltyTransactionId' | 'appliedToItemIds'
>

/**
 * hz:14c40593:D21: ¿la venta quedó en $0 porque se regaló completa? La «Cortesía» de toda la venta en Cobrar no marca sus renglones: es
 * un descuento libre de la cuenta. Con puntos, cupón o un descuento del catálogo que no es de cortesía, no se regaló. Sin filas (ventas de
 * antes de guardarlas), sí, como lo leían las apps. Un descuento libre por todo el total se guarda igual que la cortesía: también dice que sí.
 */
function seRegaloCompleta(cobro: { amount: unknown; tipAmount: unknown }, filas: DescuentoDeLaVenta[]): boolean {
  if (Number(cobro.amount) !== 0 || Number(cobro.tipAmount) < 0) return false
  if (filas.length === 0) return true
  return filas.some(f =>
    f.type === 'COMP'
      ? // La de unos cuantos productos trae sus ids, y esos ya van marcados.
        !!f.discountId || !!f.couponCodeId || f.appliedToItemIds.length === 0
      : f.isManual && !f.discountId && !f.couponCodeId && !f.loyaltyTransactionId && f.appliedToItemIds.length === 0,
  )
}

/**
 * Get full transaction detail with order items.
 */
export async function getTransactionDetail(venueId: string, paymentId: string) {
  const payment = await prisma.payment.findFirst({
    where: {
      id: paymentId,
      venueId,
    },
    select: {
      id: true,
      amount: true,
      tipAmount: true,
      // Redondeo de efectivo: la reimpresión del POS imprime el renglón «Redondeo» (la venta sigue exacta).
      cashRoundingAmount: true,
      method: true,
      source: true,
      externalSource: true,
      tenderSatFormaPago: true,
      fundsFlow: true,
      tenderTypeId: true,
      tenderCountsAsCash: true,
      tenderLabel: true,
      // Tarjetas de regalo (B1): la marca del tender de sistema decide «Devolver con» y el aviso «regresa al saldo».
      tenderType: { select: { systemKind: true } },
      status: true,
      type: true,
      cardBrand: true,
      maskedPan: true,
      referenceNumber: true,
      authorizationNumber: true,
      createdAt: true,
      processorData: true,
      orderId: true,
      processedBy: {
        select: {
          firstName: true,
          lastName: true,
        },
      },
      order: {
        select: {
          status: true,
          paymentStatus: true,
          customerId: true,
          customerName: true,
          orderCustomers: {
            where: { isPrimary: true },
            select: { customerId: true, customer: { select: { firstName: true, lastName: true } } },
            take: 1,
          },
          orderNumber: true,
          // hz:14c40593:D21: qué dejó en $0 una venta (`seRegaloCompleta`).
          orderDiscounts: {
            select: {
              type: true,
              isManual: true,
              discountId: true,
              couponCodeId: true,
              loyaltyTransactionId: true,
              appliedToItemIds: true,
            },
          },
          // D4 (mesas40): la reimpresión dice «Mesa N» / «Para llevar» como el ticket del cobro.
          type: true,
          table: { select: { number: true, isTabSlot: true } },
          items: {
            select: {
              id: true,
              productName: true,
              quantity: true,
              unitPrice: true,
              total: true,
              // D41 «C»: para pintar la cortesía en $0 a su bruto en la reimpresión (`totalEnElTicket`).
              isCortesia: true,
              discountAmount: true,
              // hz:14c40593:D19: la app de reparto retiró el producto después del cobro.
              removedAt: true,
              orderPromotionId: true,
              weightQuantity: true,
              // «Ventas» del POS (5-dic): en qué tiempo iba cada producto, para agruparlos en el detalle (`tiemposDeLaVenta`).
              course: true,
              serviceCourse: true,
              createdAt: true,
              product: {
                select: {
                  name: true,
                  imageUrl: true,
                  trackInventory: true,
                },
              },
              modifiers: {
                select: {
                  name: true,
                  price: true,
                },
              },
            },
          },
        },
      },
    },
  })

  if (!payment) {
    throw new NotFoundError(`Payment con ID ${paymentId} no encontrado`)
  }

  const { fields, itemExtras } = await exchangeDetailFields(prisma, venueId, paymentId)
  const tiempos = await tiemposDeLaVenta(venueId, payment.order?.items ?? [])
  const nombresDeCombos = await nombresDeLosCombos(prisma, payment.order?.items ?? [])
  const regaladaCompleta = seRegaloCompleta(payment, payment.order?.orderDiscounts ?? [])
  const cobroParaDevolver = { ...payment, tenderSystemKind: payment.tenderType?.systemKind ?? null }
  const saldo = esDevolucionASaldoAFavor(payment) ? (await saldosAFavorDeReembolsos(venueId, [payment.id])).get(payment.id) : undefined

  const refunds = payment.status !== 'PENDING' && payment.status !== 'REFUNDED' ? await listRefundsForPayment(venueId, payment.id) : []
  // C2 A-R4: lo que cobró cada artículo, con el MISMO cargador que usa el escritor de devoluciones (la pantalla y el servidor no difieren).
  const cobrado = payment.orderId ? await leerDevolvibleDeLaOrden(prisma, payment.orderId, toCents(payment.amount)) : null
  // IVA por producto, plan 7a: el MISMO comprobante que vio el cliente (r2 R2-9). Sólo aquí, con el cobro ya comprobado dentro del
  // negocio de la ruta (sin IDOR): del recibo digital si existe; si no, de la orden y el pago.
  const { totales: totalesDelTicket, ordenDelRecibo, snapshotDelRecibo } = await comprobanteDelPago(prisma, paymentId)
  // D41 «C» (Codex r2 #1): `ticketTotals` sigue diciendo lo que entienden las apps publicadas (sin la cortesía en $0, que sus renglones
  // pintan en $0); la app nueva la suma con `cortesiaDelTicket` y pinta cada renglón con `totalEnElTicket`.
  // hz:fe3173c2:D2: y sin los cargos de un pedido de app, que su papel no pinta (`sinCargosDeApp`).
  const { totales: totalesSinCortesia, cortesia: cortesiaDelComprobante } = totalesSinLaCortesia(totalesDelTicket)
  const totalesParaLasApps = sinCargosDeApp(totalesSinCortesia)
  // Codex r5 #1 y r6 #1: la cortesía del comprobante sólo viaja si su recibo se emitió para la MISMA orden que tiene hoy el cobro (y,
  // además, si cuadra con sus renglones). Un cobro que Soporte movió a otra orden tras emitir su recibo trae la cortesía de la mesa
  // original: la app nueva pintaba un subtotal o unos renglones distintos del digital. Así, se reimprime como antes.
  const mismaOrden = ordenDelRecibo === undefined || ordenDelRecibo === payment.orderId
  const cortesiaDelTicket =
    cortesiaDelComprobante > 0 &&
    mismaOrden &&
    cortesiaEnCeroDe(payment.order?.items ?? []).equals(new Prisma.Decimal(String(cortesiaDelComprobante)))
      ? cortesiaDelComprobante
      : 0
  // Encargo 27fd34 (Codex r7 #1): y si se movió, la app que pinta `lineasDelTicket` (D1: ANDROID nuevo e iOS 1.15.12) reimprime la
  // FOTOCOPIA del recibo emitido —sus renglones, su subtotal y su descuento—, igual que el digital. La copia D1 del propio cobro manda
  // primero. Si el recibo no se puede copiar sin inventar (cargo, IVA aparte, renglones que no cuadran), null y se reimprime como antes.
  const lineasDelTicket =
    copiaGuardada(payment.processorData) ??
    (typeof ordenDelRecibo === 'string' && ordenDelRecibo !== payment.orderId ? fotocopiaDelRecibo(snapshotDelRecibo) : null)

  // Los topes cuentan EXACTAMENTE como `issueRefund` (Codex, 29-sep): sólo los reembolsos COMPLETED movieron dinero, y lo ya
  // devuelto es el MÁXIMO entre esas filas y el acumulado histórico `processorData.refundedAmountCents`. Todo en centavos
  // enteros — sumar pesos con `+` deriva (`1 − 0.67 = 0.32999999999999996`). La suma vive en `shared/devueltoDeUnCobro.ts`:
  // aquí no se reimplementa.
  // 🔴 `listRefundsForPayment` devuelve `amount` = TOTAL negativo; a esos helpers se les pasa la VENTA (`saleAmount`) y la
  // propina por separado, o la propina se contaría dos veces.
  // Un fallo de FILAS ilegibles (o de un acumulado corrupto) lanza en vez de inventar un saldo: `issueRefund` se negaría igual.
  const filas = refunds.map(refund => ({ amount: refund.saleAmount, tipAmount: refund.tipAmount, status: refund.status }))
  const originalSaleCents = toCents(payment.amount)
  const originalTipCents = toCents(payment.tipAmount)
  const yaDevueltoCents = centavosYaDevueltos({ processorData: payment.processorData, filas })
  const { salesCents: ventaDevueltaCents, tipCents: propinaDevueltaCents } = centavosDevueltosPorComponente(filas)
  const remainingRefundableCents = Math.max(0, originalSaleCents + originalTipCents - yaDevueltoCents)
  // Saldo POR COMPONENTE (aditivo): con «Incluir propina» apagada el POS sólo puede ofrecer la VENTA restante — el tope total
  // dejaba mandar $220 con `tipRefundCents: 0` sobre una venta de $200 y el servidor lo rechazaba (Testarudo, 17-sep-2026).
  // Un reembolso histórico sin reparto viene con todo en `saleAmount`: se descuenta de la venta, la app ofrece de menos.
  // Cada componente se topa además con el total restante: un acumulado histórico sin filas baja el total, no el reparto.
  const remainingRefundable = remainingRefundableCents / 100
  const remainingRefundableSale = Math.min(remainingRefundableCents, Math.max(0, originalSaleCents - ventaDevueltaCents)) / 100
  const remainingRefundableTip = Math.min(remainingRefundableCents, Math.max(0, originalTipCents - propinaDevueltaCents)) / 100

  // Aggregate per-orderItemId refund totals across all refunds for this payment.
  // Used by the mobile UI to mark lines as "Reembolsado" / "N de X ya reembolsado"
  // and to clamp the stepper max to the remaining refundable quantity per line.
  type PerItemRefund = { quantity: number; amount: number }
  const refundedByOrderItemId = new Map<string, PerItemRefund>()
  for (const refund of refunds) {
    const pd = (refund.processorData as Record<string, unknown> | null) ?? {}
    const refundedItems = Array.isArray(pd.refundedItems) ? (pd.refundedItems as Array<Record<string, unknown>>) : []
    for (const ri of refundedItems) {
      const orderItemId = typeof ri.orderItemId === 'string' ? ri.orderItemId : null
      if (!orderItemId) continue
      const qty = Number(ri.quantity) || 0
      const amountCents =
        typeof ri.amountCents === 'number' ? ri.amountCents : typeof ri.amount === 'number' ? Math.round(ri.amount * 100) : 0
      const current = refundedByOrderItemId.get(orderItemId) ?? { quantity: 0, amount: 0 }
      current.quantity += qty
      // Lo devuelto de él con su parte del servicio (hz:28d26371:D3), como `chargedTotal`.
      current.amount += (amountCents + (typeof ri.serviceChargeCents === 'number' ? ri.serviceChargeCents : 0)) / 100
      refundedByOrderItemId.set(orderItemId, current)
    }
  }

  return {
    id: payment.id,
    customerId: payment.order?.customerId ?? payment.order?.orderCustomers?.[0]?.customerId ?? null,
    customerName: payment.order?.customerId
      ? payment.order.customerName
      : payment.order?.orderCustomers?.[0]
        ? `${payment.order.orderCustomers[0].customer.firstName ?? ''} ${payment.order.orderCustomers[0].customer.lastName ?? ''}`.trim() ||
          null
        : null,
    canAssignCustomer:
      isCustomerAssignableSale(payment, payment.order) && !payment.order?.customerId && !payment.order?.orderCustomers?.[0],
    amount: Number(payment.amount),
    tipAmount: Number(payment.tipAmount),
    // Aditivo (redondeo de efectivo): pesos con signo; 0 si no hubo. Lo que entró al cajón = amount + tipAmount + cashRoundingAmount.
    cashRoundingAmount: Number(payment.cashRoundingAmount ?? 0),
    method: payment.method,
    status: payment.status,
    cardBrand: payment.cardBrand,
    maskedPan: payment.maskedPan,
    referenceNumber: payment.referenceNumber,
    authorizationNumber: payment.authorizationNumber,
    createdAt: payment.createdAt.toISOString(),
    orderNumber: payment.order?.orderNumber ?? null,
    staffName: payment.processedBy ? `${payment.processedBy.firstName ?? ''} ${payment.processedBy.lastName ?? ''}`.trim() : null,
    // Aditivos (D4, mesas40): opcionales; sin orden o sin mesa, null.
    orderType: payment.order?.type ?? null,
    tableNumber: payment.order?.table?.number ?? null,
    // Aditivo (fichas de barra): la reimpresión dice «Juan» como el recibo del cobro (mismo texto que cocina y el detalle de la orden).
    etiqueta: payment.order ? etiquetaDeFicha(payment.order) : null,
    remainingRefundable,
    remainingRefundableSale,
    remainingRefundableTip,
    // Aditivo (30-sep-2026): ¿la devolución se abre en la terminal? Sólo la tarjeta que cobró NUESTRA terminal;
    // todo lo demás se reembolsa como el efectivo. Misma regla que acepta `refund-request` (`seDevuelveEnTerminal`).
    refundOnTerminal: seDevuelveEnTerminal(payment),
    // Aditivo (30-sep-2026): ¿el cajero puede escoger con qué devolver? Misma regla que valida el reembolso.
    canChooseRefundMethod: sePuedeEscogerComoDevolver(cobroParaDevolver),
    // Aditivo (tarjetas de regalo, 1a): la devolución de este cobro regresa al saldo de la tarjeta (las apps 1b lo dicen así).
    refundToGiftCardBalance: isGiftCardTenderKind(payment.tenderType?.systemKind),
    // Aditivo (hz:d97109a2:D1): la marca de la lista, para que el detalle y la reimpresión digan «Tarjeta de regalo», no «Otro».
    esSaldoDeTarjeta: isGiftCardTenderKind(payment.tenderType?.systemKind),
    // Aditivo (hz:bdaccc8f:D2): la misma marca de la lista, para el detalle y la reimpresión.
    esPagadoEnLinea: isReservationPrepaymentTenderKind(payment.tenderType?.systemKind),
    // Aditivo (hz:fa9494ad:D14): por qué este cobro NO se devuelve desde la caja (hoy sólo el anticipo pagado en línea); null = sí.
    refundBlockedReason: isReservationPrepaymentTenderKind(payment.tenderType?.systemKind)
      ? MENSAJE_PAGO_EN_LINEA_SE_DEVUELVE_POR_LA_RESERVA
      : null,
    // Aditivo (saldo a favor, spec §5.5): ¿la cajera puede escoger «Saldo a favor»? Si no, el POS lo pinta en gris con `reason`.
    storeCreditOption: opcionDeSaldoAFavor(cobroParaDevolver),
    // Aditivo: en la devolución a saldo, a quién se abonó (reimpresión del ticket).
    ...reimpresionDeSaldo(saldo),
    // El mismo nombre que la lista, la cuenta y el recibo: lo pagado dentro de una app o en otra terminal no guarda `tenderLabel`.
    tenderLabel: nombreDelPago(payment),
    // Aditivo (IVA por producto, plan 7a, D3; r1 #1, #2, #9; r2 R2-6, R2-9; r3 R3-11): el comprobante COMPLETO —subtotal, cargo,
    // IVA agregado, propina, total y si es devolución—, el mismo que el recibo digital. La reimpresión lo usa tal cual y no vuelve
    // a leer `amount`/`tipAmount` (que siguen aquí arriba, vivos, como siempre).
    ticketTotals: totalesParaLasApps,
    // D41 «C», aditivo: la cortesía que Mesas guardó en $0 y que el comprobante suma a subtotal y descuento (como Mostrador). Sólo si > 0.
    ...(cortesiaDelTicket > 0 ? { cortesiaDelTicket } : {}),
    // D1 «fotocopia del ticket», aditivo y APARTE de ticketTotals (las apps viejas no la ven): los renglones que imprimió el cobro de
    // esta parte. La reimpresión los pinta en vez de «Pago parcial». Sin copia, la llave no existe.
    lineasDelTicket: lineasDelTicket ?? undefined,
    refunds: refunds.map(refund => {
      const processorData = (refund.processorData as Record<string, unknown>) || {}
      return {
        id: refund.id,
        amount: Math.abs(Number(refund.amount) || 0),
        saleAmount: Math.abs(Number(refund.saleAmount) || 0),
        tipAmount: Math.abs(Number(refund.tipAmount) || 0),
        reason: typeof processorData.refundReason === 'string' ? processorData.refundReason : null,
        createdAt: refund.createdAt.toISOString(),
        status: refund.status,
      }
    }),
    items: (payment.order?.items ?? []).map(item => {
      const prior = refundedByOrderItemId.get(item.id) ?? { quantity: 0, amount: 0 }
      const refundedQty = Math.min(prior.quantity, item.quantity)
      const remainingQty = Math.max(0, item.quantity - refundedQty)
      return {
        id: item.id,
        productName: item.productName ?? item.product?.name ?? 'Producto',
        quantity: item.quantity,
        unitPrice: Number(item.unitPrice),
        total: Number(item.total),
        // D41 «C» (aditivo): lo que pinta el renglón en la reimpresión de la app nueva, que suma `cortesiaDelTicket` al subtotal (la
        // cortesía que Mesas guardó en $0, a su bruto). `total` no cambia: lo leen las devoluciones y las apps publicadas.
        totalEnElTicket: totalDelRenglonEnElTicket(item, cortesiaDelTicket > 0 ? totalesDelTicket : null),
        // C2 A-R4 (aditivo, opcional): lo que cobró el renglón completo; se omite si la venta no es atribuible (A-R3).
        // Los POS usan `chargedTotal ?? total` en la misma cuenta por unidades que hace el servidor al devolver.
        // hz:28d26371:D3: ya trae su parte del servicio en %; `chargedServiceCharge` dice cuánto.
        ...devolvibleDe(cobrado, item.id),
        productImageUrl: item.product?.imageUrl ?? null,
        trackInventory: item.product?.trackInventory ?? false,
        refundedQty,
        refundedAmount: Math.round(prior.amount * 100) / 100,
        remainingQty,
        modifiers: item.modifiers.map(m => ({
          name: m.name,
          price: Number(m.price),
        })),
        ...itemExtras.get(item.id),
        // Aditivos (hz:eee2741e:D2), para el papel de la reimpresión: de qué combo es la pieza (se agrupan por `orderPromotionId`) y los
        // kilos de lo vendido por peso. Ausentes en lo demás.
        ...(item.orderPromotionId
          ? {
              orderPromotionId: item.orderPromotionId,
              promotionName: nombresDeCombos.get(item.orderPromotionId) ?? 'Combo',
              ...(item.isCortesia ? { isCortesia: true } : {}),
            }
          : {}),
        ...(item.weightQuantity != null ? { weightQuantity: Number(item.weightQuantity) } : {}),
        // Aditivos, sólo para decirlo en la pantalla: los importes no cambian. `regalado` viaja siempre, para que la app distinga «no se
        // regaló» de un SERVIDOR viejo. No se manda `isCortesia` en todos: cambiaría la reimpresión de las apps publicadas.
        regalado: item.isCortesia || (regaladaCompleta && Number(item.total) > 0),
        ...(item.removedAt ? { retirado: true } : {}),
        // Aditivo: sólo si la venta trae tiempos (`courseLabel` «Aperitivos», `courseOrder` su lugar). Sin tiempos, como antes.
        ...tiempos.get(item.id),
      }
    }),
    ...fields,
  }
}

export async function assignTransactionCustomer(venueId: string, paymentId: string, customerId: string, actor: CustomerAttributionActor) {
  const { attachCustomerToPayment } = await import('./order.mobile.service')
  return attachCustomerToPayment(venueId, paymentId, customerId, actor.staffId, { actor, historicalOnly: true })
}
