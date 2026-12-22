import type { CreditTransaction } from '@prisma/client'
import type { Request } from 'express'
import logger from '@/config/logger'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'

/** La llave del toque (`Idempotency-Key`), opcional: las apps viejas y iOS no la mandan. */
export function llaveDeLaPeticion(req: Request): string | undefined {
  const cruda = req.headers?.['idempotency-key']
  if (cruda === undefined) return undefined
  const llave = (Array.isArray(cruda) ? cruda[0] : cruda).trim()
  if (!llave || llave.length > 64) throw new BadRequestError('Idempotency-Key debe tener entre 1 y 64 caracteres')
  return llave
}

type Pedido = Pick<CreditTransaction, 'venueId' | 'creditItemBalanceId' | 'type' | 'quantity'>

/**
 * hz:16b4e757:D3: canjear o ajustar un paquete a mano se aplica UNA vez por llave. La llave se guarda en la misma fila (y la misma
 * transacción) que el movimiento, como `CreditPackPurchase.deliveryKey` en la venta: si se perdió la respuesta, repetir contesta el
 * movimiento que ya se hizo, sin importar quién repite, cuánto después, ni que ese movimiento haya agotado el paquete.
 *
 * Si `mover` falla se vuelve a mirar la llave: la gemela que ganó (P2002, o «no hay créditos» porque ella usó el último) y el COMMIT
 * que sí entró pero cuya confirmación se perdió ya tienen su fila, y ésa es la respuesta.
 */
export async function unaSolaVez(
  pedido: Pedido,
  llave: string | undefined,
  mover: () => Promise<CreditTransaction>,
): Promise<CreditTransaction> {
  if (!llave) return mover()
  const previo = await yaHecho(pedido, llave)
  if (previo) return previo
  try {
    return await mover()
  } catch (error) {
    const ganador = await yaHecho(pedido, llave)
    if (ganador) return ganador
    throw error
  }
}

async function yaHecho(pedido: Pedido, llave: string): Promise<CreditTransaction | null> {
  const hecho = await prisma.creditTransaction.findUnique({
    where: { venueId_idempotencyKey: { venueId: pedido.venueId, idempotencyKey: llave } },
  })
  if (!hecho) return null
  if (hecho.creditItemBalanceId !== pedido.creditItemBalanceId || hecho.type !== pedido.type || hecho.quantity !== pedido.quantity) {
    throw new ConflictError('Esa llave ya se usó en otro movimiento de créditos')
  }
  logger.info('[CREDITOS] Llave ya aplicada: se contesta el mismo movimiento', { transactionId: hecho.id, venueId: pedido.venueId })
  return hecho
}
