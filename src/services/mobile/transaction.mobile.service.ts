/**
 * Mobile Transaction Service
 *
 * Provides transaction (payment) data for the iOS/Android app.
 * Reuses query patterns from payment.dashboard.service.ts but
 * returns a lighter payload suitable for mobile clients.
 */

import { PaymentMethod, Prisma, TransactionStatus } from '@prisma/client'
import { DE_QUE_ENCARGO, encargoDelCobro } from '@/services/shared/cuentaDeEncargo'
import { filtroPorFolio } from '@/services/shared/filtroPorFolio'
import { conNombreDelCobro, nombreDelPago } from '@/services/shared/nombreDelPago'
import { NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { etiquetaDeFicha } from '../../utils/etiquetaDeCuenta'
import { isCustomerAssignableSale, type CustomerAttributionActor } from '../shared/customerAttributionPolicy'
import { devolucionesDeLaCompraEnTx, devueltoParaElDetalle, listRefundsForPayment } from '../dashboard/refund.dashboard.service'
import { devolvibleDe, leerDevolvibleDeLaOrden } from '../fiscal/cobradoDeLaOrden'
import { centavosDevueltosPorComponente, centavosYaDevueltos } from '../shared/devueltoDeUnCobro'
import {
  COBROS_DE_VENTA,
  comprobanteDelPago,
  cortesiaEnCeroDe,
  sinCargosDeApp,
  totalDelRenglonEnElTicket,
  totalesSinLaCortesia,
} from '../shared/ticketTotals'
import { leerReparto } from '../shared/repartoDescuento'
import { copiaGuardada } from '../shared/lineasDelTicket'
import { fotocopiaDelRecibo } from '../shared/fotocopiaDelRecibo'
import { nombresDeLosCombos } from '../shared/combosDelRecibo'
import { esTarjetaDePedidoEnLinea } from '../online-ordering/card/guards'
import { quienDevuelve, seDevuelveEnTerminal, sePuedeEscogerComoDevolver } from '../tpv/terminalRefundTarget'
import { isGiftCardTenderKind } from '../giftCards/giftCardTender'
import { mensajeDelPagoEnLinea, isReservationPrepaymentTenderKind } from '../reservation/reservationPrepaymentPredicates'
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
        type: true,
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
            ...DE_QUE_ENCARGO,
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
    data: (await conNombreDelCobro(prisma, venueId, payments)).map(p => ({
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
      // Aditivo (Encargos): de qué encargo es este abono. Sólo viene si es de uno.
      ...encargoDelCobro(p.order),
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

/** Lo que hay que leer de cada descuento para saber si fue un regalo (`queSeRegalo`). */
const DESCUENTO_DE_LA_VENTA = {
  id: true,
  type: true,
  amount: true,
  isManual: true,
  discountId: true,
  couponCodeId: true,
  loyaltyTransactionId: true,
  appliedToItemIds: true,
  reparto: true,
  discount: { select: { type: true } },
} satisfies Prisma.OrderDiscountSelect

type VentaConDescuentos = {
  orderDiscounts: Prisma.OrderDiscountGetPayload<{ select: typeof DESCUENTO_DE_LA_VENTA }>[]
  _count: { payments: number }
}

/**
 * hz:14c40593:D21: ¿qué renglones se regalaron? El que trae `isCortesia`, el que un descuento de cortesía del catálogo dejó en $0, y todos
 * si la venta se regaló completa: quedó en $0 sin otro cobro y la mayor parte de lo que se le quitó a la cuenta fue cortesía. Con puntos,
 * cupón, un premio de sellos o un descuento del catálogo no se regaló.
 *
 * La «Cortesía» de toda la venta en Cobrar no marca sus renglones y se guarda igual que un descuento libre de la cuenta; por eso un descuento
 * libre por todo el total también dice que sí. Sin filas (ventas de antes de guardarlas), sí, como lo leían las apps.
 */
async function queSeRegalo(cobro: { amount: unknown; tipAmount: unknown }, venta: VentaConDescuentos | null | undefined) {
  const filas = venta?.orderDiscounts ?? []
  // En «Cobrar», la cortesía del catálogo viaja como importe: sólo el catálogo dice que lo era.
  const esCortesia = (f: (typeof filas)[number]) => f.type === 'COMP' || f.discount?.type === 'COMP'
  // Un cupón o un descuento del catálogo a toda la cuenta también trae los ids de sus renglones: manda el reparto guardado.
  const esDeLaCuenta = (f: (typeof filas)[number]) =>
    (leerReparto(f.reparto)?.alcance ?? (f.appliedToItemIds.length > 0 ? 'DIRIGIDO' : 'CUENTA')) === 'CUENTA'

  const seRegaloCompleta = async (): Promise<boolean> => {
    if (Number(cobro.amount) !== 0 || Number(cobro.tipAmount) < 0 || (venta?._count.payments ?? 0) > 0) return false
    if (filas.length === 0) return true
    const libres = filas.filter(
      f =>
        esDeLaCuenta(f) &&
        !esCortesia(f) &&
        f.isManual &&
        !f.discountId &&
        !f.couponCodeId &&
        !f.loyaltyTransactionId &&
        f.appliedToItemIds.length === 0, // Con ids fue uno del catálogo que después se borró.
    )
    // El premio de sellos escribe la misma fila que un descuento libre: sólo lo distingue su `StampReward`.
    const premios = libres.length
      ? await prisma.stampReward.findMany({
          where: { orderDiscountId: { in: libres.map(f => f.id) } },
          select: { orderDiscountId: true },
          take: libres.length, // `orderDiscountId` es único: a lo más un premio por fila.
        })
      : []
    const cortesiasDeLaCuenta = filas.filter(
      f => esDeLaCuenta(f) && (esCortesia(f) || (libres.includes(f) && !premios.some(p => p.orderDiscountId === f.id))),
    )
    // Lo que ya vive en su producto (una rebaja, un precio a mano, un producto regalado) no cuenta de ningún lado: no dejó la venta en $0.
    const yaEnSuProducto = (f: (typeof filas)[number]) => leerReparto(f.reparto)?.espejo ?? f.appliedToItemIds.length > 0
    const loDemas = filas.filter(f => !cortesiasDeLaCuenta.includes(f) && !esCortesia(f) && !yaEnSuProducto(f))
    const suma = (fs: typeof filas) => fs.reduce((total, f) => total + toCents(f.amount), 0)
    return suma(cortesiasDeLaCuenta) > suma(loDemas)
  }

  const completa = await seRegaloCompleta()
  return (item: { id: string; isCortesia: boolean; total: unknown; discountAmount: unknown }): boolean =>
    item.isCortesia ||
    (completa && Number(item.total) > 0) ||
    (Number(item.discountAmount) > 0 &&
      Number(item.discountAmount) >= Number(item.total) &&
      filas.some(f => esCortesia(f) && f.appliedToItemIds.includes(item.id)))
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
      processorId: true,
      orderId: true,
      processedBy: {
        select: {
          firstName: true,
          lastName: true,
        },
      },
      order: {
        select: {
          ...DE_QUE_ENCARGO,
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
          // hz:14c40593:D21: qué se regaló (`queSeRegalo`).
          orderDiscounts: { select: DESCUENTO_DE_LA_VENTA },
          _count: { select: { payments: { where: COBROS_DE_VENTA } } },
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
  const seRegalo = await queSeRegalo(payment, payment.order)
  const cobroParaDevolver = { ...payment, tenderSystemKind: payment.tenderType?.systemKind ?? null }
  const saldo = esDevolucionASaldoAFavor(payment) ? (await saldosAFavorDeReembolsos(venueId, [payment.id])).get(payment.id) : undefined

  // Antes que lo demás de la devolución: si entra una mientras se arma el detalle, el POS no dice haber visto lo que no pinta.
  const devolucionesDelFolio = payment.orderId ? await devolucionesDeLaCompraEnTx(prisma, venueId, payment.orderId) : []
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

  // Lo ya devuelto de cada renglón en TODA la cuenta, no sólo desde este cobro (hz:801a9cf9:D2): «Reembolsado», «N de X ya reembolsado» y
  // el tope del contador salen de lo mismo que revisa el escritor.
  const devuelto = await devueltoParaElDetalle(venueId, payment.orderId, async () => refunds)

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
    // Aditivo (hz:801a9cf9:D2): con él, la caja sabe que un reembolso sin confirmar de otro cobro es de esta misma cuenta.
    orderId: payment.orderId,
    orderNumber: payment.order?.orderNumber ?? null,
    // Aditivo (Encargos): como en la lista.
    ...encargoDelCobro(payment.order),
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
    // Aditivo (hz:801a9cf9:D2): la cuenta tiene otro cobro, así que lo que se devuelve puede salir de los dos (`refund/preview`).
    hasOtherPayments: (payment.order?._count?.payments ?? 0) > 1,
    // Aditivo (30-sep-2026): ¿el cajero puede escoger con qué devolver? Misma regla que valida el reembolso.
    canChooseRefundMethod: sePuedeEscogerComoDevolver(cobroParaDevolver),
    // Aditivo (hz:801a9cf9:D5): quién le regresa el dinero al cliente (la app de reparto, Pedidos en línea o la gaveta); null = la cajera
    // por fuera, como siempre. Va aparte de `refundBlockedReason`, que en las apps instaladas también apaga «Cambio».
    refundReturnedBy: quienDevuelve(
      cobroParaDevolver,
      await esTarjetaDePedidoEnLinea(prisma, { venueId, orderId: payment.orderId, processorId: payment.processorId }),
    ),
    // Aditivo (tarjetas de regalo, 1a): la devolución de este cobro regresa al saldo de la tarjeta (las apps 1b lo dicen así).
    refundToGiftCardBalance: isGiftCardTenderKind(payment.tenderType?.systemKind),
    // Aditivo (hz:d97109a2:D1): la marca de la lista, para que el detalle y la reimpresión digan «Tarjeta de regalo», no «Otro».
    esSaldoDeTarjeta: isGiftCardTenderKind(payment.tenderType?.systemKind),
    // Aditivo (hz:bdaccc8f:D2): la misma marca de la lista, para el detalle y la reimpresión.
    esPagadoEnLinea: isReservationPrepaymentTenderKind(payment.tenderType?.systemKind),
    // Aditivo (hz:fa9494ad:D14): por qué este cobro NO se devuelve desde la caja (hoy sólo el anticipo pagado en línea); null = sí.
    refundBlockedReason: isReservationPrepaymentTenderKind(payment.tenderType?.systemKind)
      ? mensajeDelPagoEnLinea(payment.processorData)
      : null,
    // Aditivo (saldo a favor, spec §5.5): ¿la cajera puede escoger «Saldo a favor»? Si no, el POS lo pinta en gris con `reason`.
    storeCreditOption: opcionDeSaldoAFavor(cobroParaDevolver),
    // Aditivo: en la devolución a saldo, a quién se abonó (reimpresión del ticket).
    ...reimpresionDeSaldo(saldo),
    // El mismo nombre que la lista, la cuenta y el recibo: lo pagado dentro de una app o en otra terminal no guarda `tenderLabel`.
    tenderLabel: nombreDelPago((await conNombreDelCobro(prisma, venueId, [payment]))[0]),
    // Aditivo (IVA por producto, plan 7a, D3; r1 #1, #2, #9; r2 R2-6, R2-9; r3 R3-11): el comprobante COMPLETO —subtotal, cargo,
    // IVA agregado, propina, total y si es devolución—, el mismo que el recibo digital. La reimpresión lo usa tal cual y no vuelve
    // a leer `amount`/`tipAmount` (que siguen aquí arriba, vivos, como siempre).
    ticketTotals: totalesParaLasApps,
    // D41 «C», aditivo: la cortesía que Mesas guardó en $0 y que el comprobante suma a subtotal y descuento (como Mostrador). Sólo si > 0.
    ...(cortesiaDelTicket > 0 ? { cortesiaDelTicket } : {}),
    // D1 «fotocopia del ticket», aditivo y APARTE de ticketTotals (las apps viejas no la ven): los renglones que imprimió el cobro de
    // esta parte. La reimpresión los pinta en vez de «Pago parcial». Sin copia, la llave no existe.
    lineasDelTicket: lineasDelTicket ?? undefined,
    // Aditivo (hz:801a9cf9:D2): las de TODA la cuenta, para que el POS diga cuáles vio al reembolsar (`devolucionesDelFolioVistas`).
    devolucionesDelFolio,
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
      const ya = devuelto.get(item.id)
      // Lo devuelto de él con su parte del servicio (hz:28d26371:D3), como `chargedTotal`.
      const prior = { quantity: ya?.quantity ?? 0, amount: ((ya?.amountCents ?? 0) + (ya?.serviceChargeCents ?? 0)) / 100 }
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
        regalado: seRegalo(item),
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
