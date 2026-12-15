import { OrderStatus, PaymentStatus as OrderPaymentStatus, Prisma } from '@prisma/client'
import { activarSobresDeCuentaPagadaEnTx, dineroDeLaCuenta } from '@/services/giftCards/giftCardLedger'
import {
  CREDIT_PACK_LINE_HELD,
  CreditPackSnapshotSchema,
  fulfillCreditPacksForOrder,
  retenerRenglonDePaqueteEnTx,
} from '@/services/shared/creditPacksOnPaidOrder'
import { FULL_PAYMENT_TOLERANCE } from '@/services/shared/orderBalance'
import { lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import type { TxConReintento } from '@/utils/serializableRetry'

/**
 * Tienda en línea (hz:433063d4:D18, diseño §3.2): lo que pasa cuando una cuenta queda PAGADA. Los 15 escritores que la dejan pagada
 * llaman ESTA función (antes `activarSobresDeCuentaPagadaEnTx`), en la misma transacción del cobro: activa los sobres de tarjeta de
 * regalo como hoy y entrega las clases de los paquetes del folio. Cada efecto decide por su lado: los sobres salen temprano sin
 * renglón de tarjeta, los paquetes sin renglón de paquete. Una cuenta sin paquete da lo mismo que antes y `paquetes: null`: con los
 * renglones que quien llama ya leyó (`items`) no se consulta nada. Sólo si los trae TODOS con su `creditPackId`: una lista vacía o sin ese
 * campo (la que sólo lleva el renglón de tarjeta) no dice que no hay paquete, y se pregunta.
 *
 * 🔴 `items` es la lista COMPLETA de renglones de la cuenta: sin `take`, sin `where` y sin escoger. Una parcial cuyos renglones dicen todos
 * `creditPackId: null` salta la entrega, y las clases no llegan hasta la pasada de la noche. Quien no la tenga completa, no la pasa. Cada
 * llamador que la pasa está revisado en `alQuedarPagada.guard.test.ts`.
 */
export async function alQuedarPagadaEnTx(
  tx: TxConReintento,
  p: {
    venueId: string
    orderId: string
    staffId?: string | null
    items?: ReadonlyArray<{ giftCardId?: string | null; creditPackId?: string | null }>
  },
): Promise<{ activated: string[]; paquetes: { delivered: number; held: number } | null }> {
  const sobres = await activarSobresDeCuentaPagadaEnTx(tx, p)
  if (p.items?.length && p.items.every(item => item.creditPackId === null)) return { ...sobres, paquetes: null }
  const paquetes = await entregarPaquetesSiProcedeEnTx(tx, { venueId: p.venueId, orderId: p.orderId })
  return { ...sobres, paquetes }
}

const centavos = (d: Prisma.Decimal | string | number) => new Prisma.Decimal(d).mul(100).toDecimalPlaces(0).toNumber()

/**
 * La condición (1) de la entrega: la cuenta está PAID y viva (una CANCELLED o DELETED que dice PAID nunca tuvo clases). La misma la
 * usa lo apartado (`paqueteEnElFolio.ts`) para el renglón retenido: lo que no se entrega, tampoco se aparta.
 */
export function cuentaPagadaYViva<T extends { paymentStatus: OrderPaymentStatus; status: OrderStatus }>(c: T | null | undefined): c is T {
  return !!c && c.paymentStatus === 'PAID' && c.status !== 'CANCELLED' && c.status !== 'DELETED'
}

export const MOTIVO_SIN_DINERO = 'el folio no conserva el dinero del paquete'
export const MOTIVO_CON_DESCUENTO = 'el renglón del paquete trae descuento'

/**
 * Entrega los renglones de paquete VIVOS sin compra (con o sin su caso retenido abierto) de un folio, sólo si se cumplen las cuatro:
 *   (1) la cuenta está PAID (y viva: una CANCELLED que dice PAID no entrega, como la revisión de tarjetas);
 *   (2) el folio es de «Nadie» (`requiresAcceptance === false`);
 *   (3) lo que conserva la cuenta (`dineroDeLaCuenta`) más lo que el negocio absorbió (`FolioPackAbsorption`) alcanza para Σ total de los
 *       renglones de paquete vivos (sin compra, o con compra no `REFUNDED`), con la tolerancia de centavo del cierre. «El negocio absorbe»
 *       dice que el paquete se queda con sus clases: si nunca se entregó, se entrega. Retirar un paquete pone en 0 lo absorbido;
 *   (4) el renglón está intacto: sin descuento y con `unitPrice` = `total` = precio de su foto.
 * Si falla (3) o (4), el renglón se retiene con su caso (uno ya retenido se queda como está) y nunca recibe clases en esta pasada; lo
 * demás lo decide `fulfillCreditPacksForOrder`, sólo con los renglones que pasaron. Entregar un renglón retenido cierra su caso en la
 * misma transacción. La primera vez que un paquete se entrega o se retiene, `CreditPack.soldInStoreAt` (v37; sin el candado
 * «primer-sobre»: en la transacción del cobro ya van tomadas la cuenta y el cobro, como en la activación de sobres).
 * `null` = la cuenta no tiene renglón de paquete o no es folio (sin `OnlineOrder`). `quien`: la persona cuyo toque lo entrega y por qué,
 * para el caso retenido que se cierra; sin él lo cerró el sistema, al quedar pagado.
 */
export async function entregarPaquetesSiProcedeEnTx(
  tx: TxConReintento,
  p: { venueId: string; orderId: string },
  quien: { staffId: string; motivo: string } = { staffId: 'SYSTEM', motivo: 'Entregado al quedar pagado' },
): Promise<{ delivered: number; held: number } | null> {
  const conPaquete = await tx.orderItem.findFirst({
    where: { orderId: p.orderId, creditPackId: { not: null }, order: { venueId: p.venueId } },
    select: { id: true },
  })
  if (!conPaquete) return null
  const folio = await tx.onlineOrder.findFirst({ where: { orderId: p.orderId, venueId: p.venueId }, select: { requiresAcceptance: true } })
  if (!folio) return null
  if (!(await lockExistingOrderForPayment(tx, p))) return null

  const cuenta = await tx.order.findFirst({
    where: { id: p.orderId, venueId: p.venueId },
    select: {
      paymentStatus: true,
      status: true,
      items: {
        where: { creditPackId: { not: null } },
        orderBy: { id: 'asc' },
        select: {
          id: true,
          creditPackId: true,
          unitPrice: true,
          total: true,
          discountAmount: true,
          creditPackSnapshot: true,
          creditPackPurchase: { select: { status: true } },
        },
      },
    },
  })
  const resultado = { delivered: 0, held: 0 }
  if (!cuentaPagadaYViva(cuenta)) return resultado
  if (folio.requiresAcceptance !== false) return resultado

  const vivos = cuenta.items.filter(l => l.creditPackPurchase?.status !== 'REFUNDED')
  const sinCompra = vivos.filter(l => !l.creditPackPurchase)
  if (sinCompra.length === 0) return resultado

  const { conservado } = await dineroDeLaCuenta(tx, p)
  const absorcion = await tx.folioPackAbsorption.findFirst({
    where: { orderId: p.orderId, venueId: p.venueId },
    select: { absorbedCents: true },
  })
  const respaldo = centavos(conservado) + (absorcion?.absorbedCents ?? 0)
  const alcanza = respaldo >= vivos.reduce((s, l) => s + centavos(l.total), 0) - centavos(FULL_PAYMENT_TOLERANCE)

  const pasan: string[] = []
  for (const l of sinCompra) {
    const foto = CreditPackSnapshotSchema.safeParse(l.creditPackSnapshot)
    // Una foto inválida la retiene `fulfillCreditPacksForOrder` con su propio motivo.
    const intacto =
      !foto.success ||
      (centavos(l.discountAmount) === 0 && centavos(l.unitPrice) === centavos(l.total) && centavos(l.total) === centavos(foto.data.price))
    const motivo = !intacto ? MOTIVO_CON_DESCUENTO : !alcanza ? MOTIVO_SIN_DINERO : null
    if (!motivo) {
      pasan.push(l.id)
      continue
    }
    await retenerRenglonDePaqueteEnTx(tx, { ...p, orderItemId: l.id, creditPackId: l.creditPackId, motivo })
    resultado.held++
  }

  if (pasan.length > 0) {
    const r = await fulfillCreditPacksForOrder(tx, p.orderId, { soloRenglones: pasan })
    resultado.delivered += r.delivered
    resultado.held += r.held
    const entregados = await tx.creditPackPurchase.findMany({
      where: { venueId: p.venueId, orderItemId: { in: pasan } },
      select: { orderItemId: true },
      take: pasan.length,
    })
    if (entregados.length > 0) {
      await tx.moneyAnomaly.updateMany({
        where: {
          venueId: p.venueId,
          category: CREDIT_PACK_LINE_HELD,
          stripeEventId: { in: entregados.map(e => `order-item:${e.orderItemId}`) },
          resolvedAt: null,
        },
        data: { resolvedAt: new Date(), resolvedBy: quien.staffId, resolutionKind: 'EXPLICADO', resolution: quien.motivo },
      })
    }
  }

  // Por id, no en el orden de los renglones: otro folio con los mismos paquetes al revés se trabaría con éste a medio cobro.
  for (const creditPackId of [...new Set(sinCompra.map(l => l.creditPackId!))].sort()) {
    await tx.creditPack.updateMany({
      where: { id: creditPackId, venueId: p.venueId, soldInStoreAt: null },
      data: { soldInStoreAt: new Date() },
    })
  }
  return resultado
}
