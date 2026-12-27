import { NextFunction, Request, Response } from 'express'
import logger from '../../config/logger'
import AppError from '../../errors/AppError'
import { previewRefund as previewRefundService, refundPayment } from '../../services/dashboard/reembolsoEnVariosCobros.service'
import { cubiertasDeLaPeticion, partesDeLaPeticion } from '../../services/shared/repartirDevolucion'
import * as refundService from '../../services/dashboard/refund.dashboard.service'
import { resolveReversedCardRefund } from '@/services/online-ordering/card/refund.service'
import { reembolsarLigaALaTarjeta } from '../../services/online-ordering/card/refundDeLiga.service'
import { creditoAlDevolverEnCaja } from '../../services/online-ordering/salida/enEspera'
import { exigirSoloSaldoFueraDelPos } from '../../services/storeCredit/storeCreditRefund.service'
import { rechazarSiLaTerminalEstaDevolviendo } from '../../services/storeCredit/terminalRefundMarker'
import { permisoConcedidoDe } from '../../middlewares/permisoDeReembolso.middleware'
import prisma from '../../utils/prismaClient'
import { esCantidadNoNegativaEnCentavos, esCantidadPositivaEnCentavos, vieneAusente } from '../../services/shared/devueltoDeUnCobro'

const MOTIVOS_DEL_PANEL = new Set<string>(['RETURNED_GOODS', 'ACCIDENTAL_CHARGE', 'CANCELLED_ORDER', 'FRAUDULENT_CHARGE', 'OTHER'])

/**
 * Issue a refund against an existing payment.
 * @route POST /api/v1/dashboard/venues/:venueId/payments/:paymentId/refund
 *
 * Body: { amount: number (cents), reason: RefundReason, note?: string }
 */
export async function issueRefund(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, paymentId } = req.params
    const {
      amount,
      items,
      restockItemIds,
      reason,
      note,
      tipRefundCents,
      idempotencyKey,
      parts,
      covers,
      devolucionesVistas,
      devolucionesDelFolioVistas: vistasDelFolio,
    } = req.body ?? {}

    const hasItems = Array.isArray(items) && items.length > 0
    if (!vieneAusente(amount) && !esCantidadPositivaEnCentavos(amount)) {
      return res.status(400).json({ success: false, message: 'amount debe ser un entero seguro positivo expresado en centavos' })
    }
    if (!vieneAusente(tipRefundCents) && !esCantidadNoNegativaEnCentavos(tipRefundCents)) {
      return res.status(400).json({ success: false, message: 'tipRefundCents debe ser un entero seguro no negativo expresado en centavos' })
    }
    if (!hasItems && (typeof amount !== 'number' || amount <= 0)) {
      return res.status(400).json({
        success: false,
        message: 'Se requiere `amount` (centavos) o `items` con al menos un elemento',
      })
    }
    if (!reason || typeof reason !== 'string') {
      return res.status(400).json({ success: false, message: 'reason es requerido' })
    }
    // Un motivo fuera del catálogo se saltaría «Sólo saldo a favor» (Codex r1 #2).
    if (!MOTIVOS_DEL_PANEL.has(reason)) {
      return res.status(400).json({ success: false, message: 'reason no es un motivo válido' })
    }
    // D1 (12-nov): la llave del panel. El servicio reconoce el envío repetido (la persona toca otra vez tras un error de red, o
    // el panel lo repite solo) y devuelve el reembolso ya hecho; con otros datos, 409 IDEMPOTENCY_KEY_REUSED. Su formato lo
    // valida el servicio.
    if (!vieneAusente(idempotencyKey) && typeof idempotencyKey !== 'string') {
      return res.status(400).json({ success: false, message: 'idempotencyKey debe ser texto' })
    }
    // hz:866db0a4:D5: los reembolsos del cobro que tenía enfrente. Los paneles viejos no la mandan y siguen igual.
    if (!vieneAusente(devolucionesVistas) && !(Array.isArray(devolucionesVistas) && devolucionesVistas.every(d => typeof d === 'string'))) {
      return res.status(400).json({ success: false, message: 'devolucionesVistas debe ser una lista de ids' })
    }
    // hz:801a9cf9:D2: las de TODA la cuenta que había al abrir la ventana (`listRefunds`), como el POS. Los paneles viejos no la mandan y siguen igual.
    if (!vieneAusente(vistasDelFolio) && !(Array.isArray(vistasDelFolio) && vistasDelFolio.every(d => typeof d === 'string'))) {
      return res.status(400).json({ success: false, message: 'devolucionesDelFolioVistas debe ser una lista de ids' })
    }
    const partes = partesDeLaPeticion(parts)

    const result = await refundPayment({
      // Codex r2 #3: el permiso que concedió la ruta para ESTE destino (el panel no escoge medio; ver `destinoDelReembolso`).
      permisoConcedido: permisoConcedidoDe(req),
      idempotencyKey: vieneAusente(idempotencyKey) ? undefined : idempotencyKey,
      venueId,
      paymentId,
      amount: typeof amount === 'number' ? amount : undefined,
      items: hasItems ? items : undefined,
      restockItemIds: Array.isArray(restockItemIds) ? restockItemIds : undefined,
      reason: reason as refundService.RefundReason,
      staffId: req.authContext?.userId,
      note: typeof note === 'string' ? note : null,
      tipRefundCents: typeof tipRefundCents === 'number' ? tipRefundCents : undefined,
      parts: partes,
      covers: cubiertasDeLaPeticion(covers),
      reglasBajoCandado: async (tx, cobro) => {
        // Repartida entra una vez por cobro: la cuenta se mira en el primero, antes de escribir ninguno. Las mismas dos reglas del POS.
        if (vistasDelFolio && cobro.original.id === (partes?.[0]?.paymentId ?? paymentId)) {
          const { orderId } = cobro.original
          await refundService.exigirDevolucionesVistasEnTx(tx, {
            venueId,
            orderId,
            compra: true,
            devolucionesDelFolioVistas: vistasDelFolio,
          })
          await rechazarSiLaTerminalEstaDevolviendo(venueId, { orderId }, tx)
        }
        // Es la lista de ESTE cobro.
        if (devolucionesVistas && cobro.original.id === paymentId) refundService.devolucionesVistasEnElCobro(cobro, devolucionesVistas)
        await exigirSoloSaldoFueraDelPos(tx, { venueId, reason, pagadoConSaldo: cobro.original.tenderSystemKind === 'GIFT_CARD' })
      },
    })

    return res.status(201).json({ success: true, data: result })
  } catch (error) {
    // Un rechazo de NEGOCIO (4xx: «ya no queda propina», cantidad agotada) no es una falla del
    // servidor: se anota como aviso. Sólo lo inesperado va como error y dispara alertas.
    if (error instanceof AppError && error.statusCode < 500) logger.warn(`Refund rejected (dashboard): ${error.message}`)
    else logger.error('Error issuing refund (dashboard):', error)
    next(error)
  }
}

/**
 * De qué cobros saldría la devolución de estos productos (hz:801a9cf9:D2). No escribe: al confirmar se mandan sus `parts` a `/refund`.
 * @route POST /api/v1/{dashboard,mobile}/venues/:venueId/payments/:paymentId/refund/preview
 *
 * Body: { items: [{ orderItemId, quantity? }], includeTip?: boolean, refundMethod?: 'STORE_CREDIT',
 *         covers?: [ids de lo que la terminal ya devolvió por estos productos] }
 */
export async function previewRefund(req: Request, res: Response, next: NextFunction) {
  try {
    const { items, includeTip, refundMethod, covers } = req.body ?? {}
    const validos =
      Array.isArray(items) &&
      items.length > 0 &&
      items.length <= 500 &&
      items.every(i => typeof i?.orderItemId === 'string' && (vieneAusente(i.quantity) || typeof i.quantity === 'number'))
    if (!validos) return res.status(400).json({ success: false, message: '`items` debe traer los productos que se devuelven' })

    const data = await previewRefundService({
      venueId: req.params.venueId,
      paymentId: req.params.paymentId,
      items: items.map(i => ({ orderItemId: i.orderItemId, quantity: i.quantity ?? undefined })),
      includeTip: includeTip === true,
      toStoreCredit: refundMethod === 'STORE_CREDIT',
      covers: cubiertasDeLaPeticion(covers),
    })
    return res.status(200).json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * hz:866db0a4:D5: reembolsar una liga de pago a la tarjeta con que se pagó.
 * @route POST /api/v1/dashboard/venues/:venueId/payments/:paymentId/card-refund
 */
export async function refundToCard(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, paymentId } = req.params
    const { amount, items, restockItemIds, tipRefundCents, reason, note, idempotencyKey, devolucionesVistas } = req.body
    const data = await reembolsarLigaALaTarjeta({
      venueId,
      paymentId,
      staffId: req.authContext!.userId,
      amount: amount ?? undefined,
      items: items ?? undefined,
      restockItemIds: restockItemIds ?? undefined,
      tipRefundCents: tipRefundCents ?? undefined,
      reason,
      note,
      idempotencyKey,
      devolucionesVistas,
    })
    return res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * hz:866db0a4:D5: «Ya se lo devolví en…»: cierra un reembolso a la tarjeta que el banco regresó.
 * @route POST /api/v1/dashboard/venues/:venueId/payments/:paymentId/card-refunds/:cardRefundId/resolve
 */
export async function resolveCardRefund(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, paymentId, cardRefundId } = req.params
    const { method, note } = req.body
    const staffId = req.authContext!.userId
    const data = await resolveReversedCardRefund({ venueId, paymentId, cardRefundId, method, staffId, note })
    return res.json({ success: true, data })
  } catch (error) {
    next(error)
  }
}

/**
 * List refunds for a given payment (for drawer display).
 * @route GET /api/v1/dashboard/venues/:venueId/payments/:paymentId/refunds
 */
export async function listRefunds(req: Request, res: Response, next: NextFunction) {
  try {
    const { venueId, paymentId } = req.params
    // hz:801a9cf9:D2: las de TODA la cuenta. Se leen ANTES que la lista: la que entre en medio puede verse, pero cuenta como no vista.
    const devolucionesDelFolio = await refundService.devolucionesDelFolioDelCobro(venueId, paymentId)
    // hz:f240839f:D1: `credito`, si es de un pedido en línea pagado en la caja y algo se pagó con un paquete: ¿vuelve solo?
    const [refunds, credito] = await Promise.all([
      refundService.listRefundsForPayment(venueId, paymentId),
      // Es sólo un aviso: si no se puede leer, se calla. Sin la lista, en cambio, el panel no deja reembolsar.
      creditoAlDevolverEnCaja(prisma, { venueId, paymentId }).catch((error: Error) => {
        logger.warn('[REEMBOLSO] No se pudo leer si regresa el crédito del paquete', { venueId, paymentId, error: error.message })
        return null
      }),
    ])
    return res.status(200).json({ success: true, data: refunds, devolucionesDelFolio, ...(credito ? { credito } : {}) })
  } catch (error) {
    next(error)
  }
}
