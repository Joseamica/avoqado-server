/**
 * hz:be9ff982:D1 — «Ya llegó» de un pedido que YA se pagó con tarjeta. La venta, los puntos y el dinero quedaron al cobrarse; falta la
 * mercancía. En una transacción, bajo el candado de la orden: pasa a «Por entregar», crea su vale de inventario y deja la marca de cocina.
 * Después del commit se aplica el vale, se arma la comanda y se le avisa a la clienta; si el proceso muere ahí, los barridos de siempre
 * (`inventory-posting-sweeper` y `kitchen-tickets-reconciliation`) lo terminan. No cobra, no recotiza y no da puntos.
 *
 * Repetirlo (respuesta perdida, otra caja, el mismo PIN) contesta `YA_LLEGO` con el estado de hoy y no mueve nada. El que se paga en caja
 * al llegar es un guardado (`yaLlego.service.ts`), y el de la salida de una clase se suelta solo: los dos son 404 aquí.
 */
import { PaymentStatus, type Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import { applySalePosting, createSalePostingInTx } from '@/services/inventory/inventoryPosting.service'
import { debeMarcarCocina } from '@/services/kds/kitchenDisplayStations'
import { exigirPinDeOperacionEnTx, type AutorizacionAtada } from '@/services/mobile/permission-override.mobile.service'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { announceCancelledElsewhere } from '../cancelledOrderSync'
import { announceAccepted, casTransitionInTx, prepMinutes, type CasResult } from '../transitions.service'
import { esperaLlegada } from './visibilidad'
import { estadoDelFolio, type YaLlegoResultado } from './yaLlego.service'

const noExiste = () => new NotFoundError('No encontramos ese pedido.', 'ORDER_NOT_FOUND')

type Params = { venueId: string; orderId: string; staffId: string | null; autorizacion?: AutorizacionAtada; now?: Date }

export async function yaLlegoPagado(p: Params): Promise<YaLlegoResultado> {
  const { venueId, orderId, staffId } = p
  const suyo = await prisma.onlineOrder.count({
    where: { orderId, venueId, pickupDeadlineAt: { not: null }, salidaDeReservaId: null },
  })
  if (suyo === 0) throw noExiste()
  const minutes = await prepMinutes(venueId)
  const marcarCocina = await debeMarcarCocina(venueId, { orderId })

  const { r, postingId, hoy } = await withDeadlockRetry(
    async tx => {
      const r = await casTransitionInTx(tx, {
        kind: 'ARRIVE',
        venueId,
        orderId,
        now: p.now,
        onlineData: now => ({ arrivedAt: now, acceptedAt: now, estimatedReadyAt: new Date(now.getTime() + minutes * 60_000) }),
        orderExtra: now => (marcarCocina ? { kitchenPendingAt: now } : {}),
      })
      if (r.r !== 'OK') return { r, postingId: null, hoy: await sinSoltar(tx, p, r) }

      const autorizadoPor = p.autorizacion?.requerido ? await exigirPinDeOperacionEnTx(tx, venueId, p.autorizacion) : undefined
      const { items } = await tx.order.findFirstOrThrow({
        where: { id: orderId, venueId },
        select: { items: { include: { modifiers: { include: { modifier: true } } } } },
      })
      const posting = await createSalePostingInTx(tx, { venueId, orderId, items: items as any, staffId })
      await tx.activityLog.create({
        data: {
          action: 'ONLINE_ORDER_ARRIVED',
          entity: 'OnlineOrder',
          entityId: r.onlineOrderId,
          staffId,
          venueId,
          data: { orderNumber: r.orderNumber, orderId, ...(autorizadoPor ? { autorizadoPor } : {}) },
        },
      })
      const hoy: YaLlegoResultado = { outcome: 'OK', orderId, folio: r.orderNumber, pagado: true, estadoFolio: 'POR_ENTREGAR' }
      return { r, postingId: posting?.id ?? null, hoy }
    },
    { etiqueta: 'yaLlegoPagado', ...ORDER_LOCK_WAIT_BUDGET },
  )

  if (r.r === 'STALE' && r.cancelledElsewhere) announceCancelledElsewhere(r.cancelledElsewhere, r.now)
  if (r.r !== 'OK') return hoy
  if (postingId) {
    void applySalePosting(postingId, staffId).catch(error =>
      logger.error('[al-llegar] no se pudo descontar el inventario de un pedido que ya llegó; lo retoma su barrido', {
        postingId,
        orderId,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
  }
  announceAccepted({ venueId, orderId, staffId, minutes, marcarCocina, bitacoraEnTx: true }, r)
  return hoy
}

/** Por qué no se soltó, leído bajo el mismo candado: lo que la caja le dice a la clienta. No escribe nada. */
async function sinSoltar(
  tx: Prisma.TransactionClient,
  { venueId, orderId, now }: Params,
  r: Exclude<CasResult, { r: 'OK' }>,
): Promise<YaLlegoResultado> {
  const oo = await tx.onlineOrder.findFirst({
    where: { orderId, venueId },
    select: {
      status: true,
      salidaDeReservaId: true,
      arrivedAt: true,
      pickupDeadlineAt: true,
      refundRequestedAt: true,
      refundedAt: true,
      order: { select: { orderNumber: true, paymentStatus: true } },
    },
  })
  if (!oo || r.r === 'NOT_FOUND') throw noExiste()
  const pagado = oo.order.paymentStatus === PaymentStatus.PAID
  const de = { orderId, folio: oo.order.orderNumber }
  if (r.r === 'STALE' && r.confirmingPayment) return { outcome: 'CONFIRMANDO_PAGO', ...de, pagado: false }

  const ahora = r.r === 'STALE' ? r.now : (now ?? new Date())
  // Lo devuelto, o devolviéndose, se cierra como «Entregado» con su marca: `estadoDelFolio` no la mira y aquí mandaría a entregarlo.
  const devuelto = !!(oo.refundRequestedAt || oo.refundedAt) || oo.order.paymentStatus === PaymentStatus.REFUNDED
  const estadoFolio = devuelto ? 'CANCELADO' : (await estadoDelFolio(tx, venueId, orderId, ahora)).estadoFolio
  if (estadoFolio === 'CANCELADO' && !oo.arrivedAt) return { outcome: 'CANCELADO', ...de }
  if (!esperaLlegada(oo)) return { outcome: 'YA_LLEGO', ...de, pagado, estadoFolio }
  if (oo.pickupDeadlineAt && oo.pickupDeadlineAt <= ahora) return { outcome: 'VENCIDO_PAGADO', ...de, pagado }
  // Alguien le agregó algo a la cuenta. No se manda a cobrar: un pedido pagado en línea no admite otro cobro en la caja.
  throw new ConflictError(
    'La cuenta de este pedido cambió y le falta un pago. Pídele al gerente que la revise en el panel.',
    'PAYMENT_REQUIRED',
  )
}
