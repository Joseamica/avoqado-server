import type { CreditItemBalance, CreditTransaction, Prisma } from '@prisma/client'
import type { Request, RequestHandler } from 'express'
import logger from '@/config/logger'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { venueEndOfDay, venueStartOfDay, zonaValida } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'

/** La llave del toque (`Idempotency-Key`), opcional: las apps viejas y iOS no la mandan. */
export function llaveDeLaPeticion(req: Request): string | undefined {
  const cruda = req.headers?.['idempotency-key']
  if (cruda === undefined) return undefined
  const llave = (Array.isArray(cruda) ? cruda[0] : cruda).trim()
  if (!llave || llave.length > 64) throw new BadRequestError('Idempotency-Key debe tener entre 1 y 64 caracteres')
  return llave
}

/**
 * hz:16b4e757:D3: va ANTES del permiso, como `conClave` en «Crear cliente»: a quien repite lo SUYO con la misma llave se le contesta el movimiento
 * que ya hizo, sin pedirle otro PIN de gerente. Así un 403 sí quiere decir que no quedó, y la pantalla puede dejar de dudar (Codex código r9 #2
 * y #3). A cualquier otra persona le toca el permiso, y ahí la llave la mira `unaSolaVez`.
 */
export const loSuyoYaHecho =
  (type: 'REDEEM' | 'ADJUST', respuesta = (transaction: CreditTransaction): object => transaction): RequestHandler =>
  async (req, res, next) => {
    try {
      const { venueId, balanceId } = req.params
      const staffId = req.authContext?.userId
      const idempotencyKey = llaveDeLaPeticion(req)
      if (!idempotencyKey || !staffId) return next()
      const hecho = await prisma.creditTransaction.findFirst({
        where: { venueId, idempotencyKey, creditItemBalanceId: balanceId, type, createdBy: { staffId } },
      })
      const pedida = req.body?.quantity ?? 1
      if (!hecho || hecho.quantity !== (type === 'REDEEM' ? -pedida : pedida)) return next()
      res.json(respuesta(hecho))
    } catch (error) {
      next(error)
    }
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

/** Medio día: cubre «regístralo tú al rato». Con 24 h también le preguntaría a la clienta que viene diario (medido en producción, 22-dic). */
const HORAS_PARA_PREGUNTAR = 12

/** Movido A MANO (no por una reserva), en ese sentido y hace menos de 12 h. */
const aManoHaceRato = (quantity: number): Prisma.CreditTransactionWhereInput => ({
  type: { in: ['REDEEM', 'ADJUST'] },
  quantity: quantity < 0 ? { lt: 0 } : { gt: 0 },
  reservationId: null,
  createdAt: { gt: new Date(Date.now() - HORAS_PARA_PREGUNTAR * 3_600_000) },
})

type Saldo = Pick<CreditItemBalance, 'id' | 'productId' | 'unlimited'> & {
  product: { name: string }
  creditPackPurchase: { venueId: string; customerId: string }
}

/** Los movimientos de una clienta en un servicio. De aquí cuelgan lo hecho a mano y lo de sus reservas. */
type Servicio = { venueId: string; customerId: string; creditItemBalance: Prisma.CreditItemBalanceWhereInput }
const servicioDe = ({ productId, creditPackPurchase: { venueId, customerId } }: Saldo): Servicio => ({
  venueId,
  customerId,
  creditItemBalance: { productId },
})

/**
 * Lo último que cuenta: movido a mano hace rato o, al descontar, la reserva de HOY (por la hora de la clase, en la zona del negocio) que ya descontó
 * y sigue cobrada (hz:b32ef103:D4). `neto` = cuántos siguen descontados por esa reserva: un «No llegó» devuelto queda en 0 y no cuenta.
 */
export async function ultimoQueCuenta(db: Prisma.TransactionClient, servicio: Servicio, quantity: number) {
  const { timezone } = await db.venue.findUniqueOrThrow({ where: { id: servicio.venueId }, select: { timezone: true } })
  const zona = zonaValida(timezone)
  const deHoy =
    quantity < 0
      ? await db.creditTransaction.groupBy({
          by: ['reservationId'],
          where: {
            ...servicio,
            type: { in: ['REDEEM', 'REFUND'] },
            reservation: { status: { not: 'CANCELLED' }, startsAt: { gte: venueStartOfDay(zona), lte: venueEndOfDay(zona) } },
          },
          _sum: { quantity: true },
          having: { quantity: { _sum: { lt: 0 } } },
        })
      : []
  const ultimo = await db.creditTransaction.findFirst({
    where: { ...servicio, OR: [aManoHaceRato(quantity), { type: 'REDEEM', reservationId: { in: deHoy.map(r => r.reservationId!) } }] },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: {
      id: true,
      creditItemBalance: { select: { id: true, productId: true, unlimited: true, product: { select: { name: true } } } },
      quantity: true,
      createdAt: true,
      createdBy: { select: { staff: { select: { firstName: true, lastName: true } } } },
      reservation: { select: { id: true, startsAt: true, classSession: { select: { product: { select: { name: true } } } } } },
    },
  })
  return ultimo && { ...ultimo, zona, neto: deHoy.find(r => r.reservationId === ultimo.reservation?.id)?._sum.quantity ?? ultimo.quantity }
}

/**
 * Lo último que cuenta de esa clienta en ese servicio, en el mismo sentido (usar o sumar) y en cualquiera de sus paquetes, con el texto que lo
 * cuenta: quién o qué reserva, cuántos, a qué hora y si fue en otro paquete.
 */
export async function ultimoMovimiento(db: Prisma.TransactionClient, saldo: Saldo, quantity: number) {
  const ultimo = await ultimoQueCuenta(db, servicioDe(saldo), quantity)
  if (!ultimo) return null
  const { remainingQuantity } = await db.creditItemBalance.findUniqueOrThrow({
    where: { id: saldo.id },
    select: { remainingQuantity: true },
  })
  const createdByName = [ultimo.createdBy?.staff.firstName, ultimo.createdBy?.staff.lastName].filter(Boolean).join(' ') || null
  const { reservation, neto } = ultimo
  const hora = (reservation?.startsAt ?? ultimo.createdAt).toLocaleTimeString('es-MX', { timeStyle: 'short', timeZone: ultimo.zona })
  const otherPack = ultimo.creditItemBalance.id !== saldo.id
  const texto = reservation
    ? `Su reserva de ${reservation.classSession?.product.name ?? saldo.product.name} de hoy a las ${hora} ya descontó ${-neto}.`
    : `${createdByName ?? 'Alguien'} ya ${quantity < 0 ? 'descontó' : 'agregó'} ${Math.abs(neto)} de ${saldo.product.name} a las ${hora}`
  return {
    texto: texto + (otherPack ? ' Fue en otro de sus paquetes.' : ''),
    lastTransactionId: ultimo.id,
    quantity: neto,
    createdAt: ultimo.createdAt.toISOString(),
    createdByName,
    // Los de ESTE paquete. No se dicen en un Ilimitado (por dentro es 99,999; D679) ni si el movimiento fue en otro: no explicarían nada.
    remaining: saldo.unlimited || otherPack ? null : remainingQuantity,
    otherPack,
    /** Sólo si lo descontó una reserva: la hora de la clase. */
    reservationStartsAt: reservation?.startsAt.toISOString(),
  }
}

function cuantosQuedan(remaining: number | null) {
  if (remaining === null) return ''
  if (remaining <= 0) return ' Ya no queda ninguno.'
  return remaining === 1 ? ' Queda 1.' : ` Quedan ${remaining}.`
}

/**
 * hz:16b4e757:D3 · «¿Es otro?», la misma regla que compras y producción (founder, 7 y 8-dic): quien repite desde otra pestaña, otro aparato o
 * tras cerrar la app no trae la llave. Si ya se le movió a mano, o ya lo descontó su reserva de hoy (hz:b32ef103:D4), no se mueve nada y la
 * pantalla pregunta. `visto` = el último que la ventana ya enseñó (`null`: ninguno): el «Sí» vale para ése y lo anterior, y si entretanto hubo
 * uno más se vuelve a preguntar. Sin `visto` (iOS y las versiones viejas) no se pregunta: no sabrían contestar.
 *
 * Va al principio de la transacción, con un candado por clienta y servicio: dos cajas con dos paquetes distintos de la misma clienta tampoco se cruzan.
 */
export async function preguntarSiEsOtro(tx: Prisma.TransactionClient, saldo: Saldo, quantity: number, visto: string | null | undefined) {
  const { venueId, customerId } = saldo.creditPackPurchase
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`creditos-a-mano:${venueId}:${customerId}:${saldo.productId}`}, 0))`
  if (visto === undefined) return
  const ultimo = await ultimoMovimiento(tx, saldo, quantity)
  if (!ultimo || ultimo.lastTransactionId === visto) return
  // Lo que enseñó pudo dejar de contar (se canceló la reserva, pasaron las 12 h): tampoco se pregunta por algo de antes.
  const marca = visto && (await tx.creditTransaction.findFirst({ where: { ...servicioDe(saldo), id: visto }, select: { createdAt: true } }))
  if (marca && ultimo.createdAt < marca.createdAt.toISOString()) return
  const { texto, ...details } = ultimo
  throw new ConflictError(texto + cuantosQuedan(details.remaining), 'CREDIT_LOOKS_REPEATED', details)
}
