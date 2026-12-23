import type { Prisma } from '@prisma/client'
import logger from '../../config/logger'
import { executeHttpOperation, type HttpOperation, type OperationReply } from './http-operation.mobile.service'
import { mergeOrdersInTransaction, publishMergedOrders } from './order.mobile.service'
import type { PedidoDeUnir } from './separarCuenta/unirPartes'
import { rechazarSiLaMesaEsDeOtro } from './service-charge.mobile.service'

type Union = Awaited<ReturnType<typeof mergeOrdersInTransaction>>

/**
 * 🔴 hz:b7db38c8:D1 · una unión por toque, como el cargo por servicio (`aplicarCargoConRecibo`). El POST de «Fusionar cuentas» con
 * `httpOperation` y el reenvío de la cola de ESE toque usan la MISMA llave: el primero une y guarda su desenlace en la MISMA
 * transacción; el otro espera ese recibo y recibe lo mismo. Antes, la repetición encontraba el origen ya cancelado por su propia
 * unión (409 ORDER_MOVED) y el POS decía «1 operación necesita revisión» aunque sí se unieron. Si las unió OTRO toque (otra caja),
 * este recibo no existe y sigue por revisar: ese aparato pudo traer una ronda que ya no entró.
 *
 * `cola` (sólo el reenvío): la regla de propiedad de mesa aplica a quien encoló, sobre las dos cuentas y sólo si esta vez decide.
 * `tpvTableFreed` es lo que la TPV enseña como «mesa libre»; sólo se sabe si este envío fue el que unió.
 */
export async function unirCuentasConRecibo(p: {
  venueId: string
  orderId: string
  sourceOrderId: string
  staffId: string
  unir: PedidoDeUnir
  operation: HttpOperation
  cola?: { soloSusMesas: boolean }
}): Promise<{ reply: OperationReply; tpvTableFreed?: boolean }> {
  const { venueId, orderId, sourceOrderId, staffId, unir, operation, cola } = p
  const manifest = {
    action: 'mergeOrders' as const,
    refs: { orderId, sourceOrderId },
    payload: {
      ...(unir.porCuenta ? { porCuenta: true as const } : {}),
      ...(unir.esperado ? { esperado: unir.esperado } : {}),
      // T-S: sólo si viene, para que la huella de un «Juntar» de siempre no cambie.
      ...(unir.deshacerSeparacion ? { deshacerSeparacion: true as const } : {}),
    },
  }
  // El reenvío de la cola es el mismo toque aunque suba con la sesión de otra persona (cambio de usuario).
  const input = { venueId, actorId: staffId, operation, manifest, ...(cola ? { deLaCola: true as const } : {}) }
  const reply = await executeHttpOperation(input, async tx => {
    if (cola?.soloSusMesas) {
      await rechazarSiLaMesaEsDeOtro(tx, venueId, orderId, staffId)
      await rechazarSiLaMesaEsDeOtro(tx, venueId, sourceOrderId, staffId)
    }
    const union = await mergeOrdersInTransaction(tx, venueId, orderId, sourceOrderId, staffId, unir)
    return { audit: union, response: { status: 200, body: { success: true, data: union.data } }, affectedRefs: union.affectedRefs }
  })
  if (reply.kind !== 'TERMINAL' || reply.envelope.outcome !== 'APPLIED' || !reply.appliedNow || !reply.audit) return { reply }
  const union = reply.audit as Union
  try {
    await publishMergedOrders(venueId, union, staffId)
  } catch (error) {
    logger.error('mergeOrders committed; notification failed', error)
  }
  return { reply, tpvTableFreed: union.tpvTableFreed }
}

/**
 * hz:b7db38c8:D2 · las cuentas cuyos productos terminaron en [orderId] («Fusionar cuentas», también en cadena A → B → C). El POS las
 * busca entre lo que el SERVIDOR le rechazó: una ronda rechazada de la cuenta unida frena «Pagar» en la cuenta donde quedó todo.
 * Lee por `Order_mergedIntoOrderId_idx` (parcial: sólo las unidas). `UNION` corta un ciclo, que la unión nunca crea.
 */
export async function cuentasUnidasEn(db: Pick<Prisma.TransactionClient, '$queryRaw'>, venueId: string, orderId: string) {
  const filas = await db.$queryRaw<{ id: string }[]>`
    WITH RECURSIVE unidas AS (
      SELECT o.id FROM "Order" o WHERE o."mergedIntoOrderId" = ${orderId} AND o."venueId" = ${venueId}
      UNION
      SELECT o.id FROM "Order" o JOIN unidas u ON o."mergedIntoOrderId" = u.id WHERE o."venueId" = ${venueId}
    )
    SELECT id FROM unidas`
  return (filas ?? []).map(f => f.id) // `?? []`: las pruebas unitarias no simulan esta consulta
}
