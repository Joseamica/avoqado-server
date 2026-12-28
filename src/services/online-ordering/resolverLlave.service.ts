import { ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { enQueVa } from './alLlegar/guardado.service'
import { borradorResuelto } from './card/draft.service'
import { ESTADO_PUBLICO_SELECT, estadoPublicoDeAlLlegar, type AlLlegarPublico } from './card/estadoPublico'
import { TX_OPTIONS, decisionDePrecio, guardarDecisionDePrecio, lockKey } from './order.service'

/**
 * hz:16b4e757:D4: cómo terminó un pedido cuya respuesta se perdió. `CERRADO`: no se creó (o su página de pago nunca salió: nadie la pudo pagar)
 * y con esa llave ya nunca se crea. `EXISTE`: su seguimiento y en qué va (un guardado, sólo si ya llegó o terminó); con tarjeta sin pagar, también su
 * página de pago (vacía si ya no se puede pagar ahí). `alLlegar`: pagado (o el banco lo confirma) y espera a que llegue, como en el seguimiento.
 */
export type DesenlaceDeLaLlave =
  | { estado: 'CERRADO' }
  | {
      estado: 'EXISTE'
      trackingToken: string
      orderNumber: string
      guardado?: true
      status?: string
      checkoutUrl?: string
      alLlegar?: AlLlegarPublico
    }

/**
 * La tienda nunca vuelve a mandar un pedido sin respuesta: pregunta aquí, bajo el MISMO candado con que los tres creadores (la cuenta, el
 * guardado y el borrador de tarjeta) deciden. Si ya existe, dice cuál es; si no, deja LA decisión de la llave (la fila que los tres leen
 * antes de crear) y el envío que llegue tarde choca. Una decisión que ya estaba (cambió el precio) también es «no se creó». Repetible.
 * No pide sesión: saber la llave (32 a 64 caracteres al azar) es saber el pedido, como con el `trackingToken`.
 */
export async function resolverLlave(venueId: string, idempotencyKey: string, now = new Date()): Promise<DesenlaceDeLaLlave> {
  const externalId = `web:${idempotencyKey}`
  const llave = { venueId_idempotencyKey: { venueId, idempotencyKey } }
  const r = await prisma.$transaction(async tx => {
    await lockKey(tx, venueId, externalId)
    const cuenta = await tx.order.findUnique({
      where: { venueId_externalId: { venueId, externalId } },
      select: { orderNumber: true, onlineOrder: { select: { ...ESTADO_PUBLICO_SELECT, trackingToken: true } } },
    })
    if (cuenta?.onlineOrder)
      return {
        trackingToken: cuenta.onlineOrder.trackingToken,
        orderNumber: cuenta.orderNumber,
        ...estadoPublicoDeAlLlegar(cuenta.onlineOrder, now),
      }
    const guardado = await tx.onlineOrderGuardado.findUnique({
      where: llave,
      select: { trackingToken: true, folio: true, status: true, valeHasta: true },
    })
    if (guardado)
      return {
        trackingToken: guardado.trackingToken,
        orderNumber: guardado.folio,
        guardado: true as const,
        ...(await enQueVa(tx, guardado, now)),
      }
    const borrador = await tx.onlineOrderCharge.findUnique({ where: llave })
    if (borrador) return { borrador }
    const where = { organizationId_actorStaffId_endpoint_idempotencyKey: decisionDePrecio(venueId, idempotencyKey) }
    if (!(await tx.idempotencyRequest.findUnique({ where, select: { id: true } }))) {
      const error = new ConflictError('Ese pedido no llegó y se cerró. Vuelve a confirmarlo.', 'IDEMPOTENCY_KEY_CONFLICT')
      // Una huella que ninguna solicitud tiene: a cualquiera que llegue con esta llave le toca el conflicto.
      await guardarDecisionDePrecio(tx, { venueId, idempotencyKey, requestHash: 'resuelta', error, now })
    }
    return null
  }, TX_OPTIONS)
  if (!r) return { estado: 'CERRADO' }
  if (!r.borrador) return { estado: 'EXISTE', ...r }
  // Fuera del candado: si el borrador se quedó sin su página, se le pide a Stripe con la misma clave (502 si no contesta: se repite; a los
  // 30 s se cierra).
  const b = await borradorResuelto(r.borrador, now)
  if (!b) return { estado: 'CERRADO' }
  const { trackingToken, status, checkoutUrl, alLlegar } = b
  return { estado: 'EXISTE', trackingToken, orderNumber: '', status, checkoutUrl, ...(alLlegar ? { alLlegar } : {}) }
}
