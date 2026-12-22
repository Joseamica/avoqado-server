/**
 * «Anular producto» en la cuenta de MESA del POS (ANDROID y WINDOWS; Flautas Coyoacán, 20-nov-2026).
 *
 * Square: lo enviado no se borra, sólo se da de cortesía o se anula. Esto es la anulación de UN renglón, aunque ya esté en cocina.
 * Reusa `voidItems` de la TPV (candados, dinero, bitácora, socket); aquí sólo lo que cambia en la mesa del POS:
 * - el autor es la sesión (hz:87f4b879:D1), no un vendedor del cuerpo;
 * - como la cortesía, nada sobre una cuenta con pagos (`soloSinCobros`);
 * - el último renglón no se anula (`sinCancelarLaCuenta`): eso cancela la cuenta y aquí no se suelta la mesa.
 * Las dos guardas corren bajo el candado de la cuenta, dentro de `voidItems`.
 * Y dos de alcance, que no cambian después (Codex r1 #2 y #4): sólo cuentas de MESA, y nunca una pieza suelta de una promoción
 * (dejaría las demás a precio de combo y la promoción guardada describiendo otra compra).
 *
 * hz:97e5caff:D4: también lo AGREGADO por error a la cuenta que abrió la llegada de una cita (sin mesa, RES-…). Ahí:
 * - sale sólo lo que el POS agregó (su llave de ronda), nunca lo reservado: eso se cambia en la reservación;
 * - la versión es obligatoria: si alguien movió la cuenta mientras la CAJERA elegía el motivo, no se quita nada;
 * - el anticipo pagado en línea no lo frena; un abono de la caja sí (`deLaCita` en `voidItems`).
 */
import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { LA_CUENTA_CAMBIO, voidItems } from '../tpv/order.tpv.service'
import { esCuentaDeUnaLlegada } from '../reservation/reservationPrepaymentPredicates'
import { esLlaveDeRonda } from './llaveDeRonda'

export const VOID_ITEM_NOT_TABLE = 'ORDER_ITEM_VOID_NOT_TABLE'
export const VOID_ITEM_RESERVED = 'ORDER_ITEM_VOID_RESERVED'
export const VOID_ITEM_PROMOTION = 'ORDER_ITEM_VOID_PROMOTION'
/** El mismo texto que pone en gris el POS (`PROMOCION_SIN_ANULAR` de ANDROID). */
export const PROMOCION_NO_SE_ANULA_SUELTA =
  'Es parte de una promoción y no se cancela suelto. Puedes darlo de cortesía o cancelar la cuenta completa.'
export const LO_DE_LA_CITA_NO_SE_CANCELA =
  'Aquí sólo se cancela lo que se agregó a la cuenta desde el POS. Lo de la cita se cambia en la reservación.'

export async function voidOrderItem(params: {
  venueId: string
  orderId: string
  itemId: string
  reason: string
  actorId: string
  expectedVersion?: number
}) {
  const reason = params.reason?.trim()
  if (!reason) throw new BadRequestError('Elige el motivo para cancelar el producto')

  // Lectura previa sólo para hablar en español (lo de `voidItems` sale en inglés para las TPV viejas). Lo que cuenta se vuelve a
  // revisar bajo el candado.
  const order = await prisma.order.findFirst({
    where: { id: params.orderId, venueId: params.venueId },
    select: {
      version: true,
      tableId: true,
      reservationId: true,
      source: true,
      items: { where: { id: params.itemId }, select: { id: true, orderPromotionId: true, externalId: true } },
    },
  })
  if (!order) throw new NotFoundError('Orden no encontrada')
  const deLaCita = esCuentaDeUnaLlegada(order)
  if (!order.tableId && !deLaCita) {
    throw new BadRequestError('Así sólo se cancelan productos de una cuenta de mesa.', VOID_ITEM_NOT_TABLE)
  }
  const [item] = order.items
  if (!item) throw new NotFoundError('Ese producto ya no está en la cuenta. Vuelve a abrirla.')
  if (item.orderPromotionId) throw new BadRequestError(PROMOCION_NO_SE_ANULA_SUELTA, VOID_ITEM_PROMOTION)
  if (deLaCita && !esLlaveDeRonda(item.externalId)) {
    throw new BadRequestError(LO_DE_LA_CITA_NO_SE_CANCELA, VOID_ITEM_RESERVED)
  }
  // Con la versión que se vio, `voidItems` compara bajo el candado; sin ella no hay qué comparar.
  if (deLaCita && params.expectedVersion == null) throw new ConflictError(LA_CUENTA_CAMBIO, 'VERSION_CONFLICT')

  const updated = await voidItems(params.venueId, params.orderId, {
    itemIds: [params.itemId],
    reason,
    staffId: params.actorId,
    actorId: params.actorId,
    // ponytail: sin versión del cliente, la de esta lectura; un cambio en el medio da 409 y se reintenta.
    expectedVersion: params.expectedVersion ?? order.version,
    ...(deLaCita ? { deLaCita: true } : { soloSinCobros: true }),
    sinCancelarLaCuenta: true,
  })

  return {
    id: updated.id,
    itemId: params.itemId,
    reason,
    version: updated.version,
    subtotal: Number(updated.subtotal),
    total: Number(updated.total),
    remainingBalance: Number(updated.remainingBalance),
  }
}
