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
 * Lo que ya se le movió en ese sentido: lo último hecho A MANO hace rato y, al descontar, sus reservas de HOY (por la hora de la clase, en la zona del
 * negocio) que ya descontaron y siguen cobradas (hz:b32ef103:D4). Van las dos: con una sola, quien toma dos clases el mismo día parecería deber la otra.
 * `ultimo` es el más reciente de los dos: el «Sí» vale para él y para todo lo de antes.
 */
export async function yaMovido(db: Prisma.TransactionClient, servicio: Servicio, quantity: number) {
  const { timezone } = await db.venue.findUniqueOrThrow({ where: { id: servicio.venueId }, select: { timezone: true } })
  const zona = zonaValida(timezone)
  const ultimoDe = (where: Prisma.CreditTransactionWhereInput) =>
    db.creditTransaction.findFirst({
      where: { ...servicio, ...where },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: {
        id: true,
        creditItemBalance: { select: { id: true, productId: true, unlimited: true, product: { select: { name: true } } } },
        quantity: true,
        createdAt: true,
        createdBy: { select: { staff: { select: { firstName: true, lastName: true } } } },
        reservation: { select: { startsAt: true, classSession: { select: { product: { select: { name: true } } } } } },
      },
    })
  const aMano = await ultimoDe(aManoHaceRato(quantity))
  // Por reserva, lo descontado menos lo devuelto: un «No llegó» con su crédito devuelto queda en 0 y no cuenta.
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
  const deReserva = deHoy.length ? await ultimoDe({ type: 'REDEEM', reservationId: { in: deHoy.map(r => r.reservationId!) } }) : null
  const ultimo = aMano && deReserva && aMano.createdAt < deReserva.createdAt ? deReserva : (aMano ?? deReserva)
  const reservas = deReserva && { ...deReserva, cuantas: deHoy.length, neto: deHoy.reduce((suma, r) => suma + r._sum.quantity!, 0) }
  return ultimo && { zona, ultimo, aMano, reservas }
}

/**
 * Lo mismo, con el texto que lo cuenta: quién lo hizo a mano, cuántos y a qué hora; cuántos descontaron sus reservas de hoy, y si fue en otro de sus
 * paquetes.
 */
export async function ultimoMovimiento(db: Prisma.TransactionClient, saldo: Saldo, quantity: number) {
  const ya = await yaMovido(db, servicioDe(saldo), quantity)
  if (!ya) return null
  const { remainingQuantity } = await db.creditItemBalance.findUniqueOrThrow({
    where: { id: saldo.id },
    select: { remainingQuantity: true },
  })
  const { ultimo, aMano, reservas } = ya
  const { createdAt, createdBy } = aMano ?? ultimo
  const createdByName = [createdBy?.staff.firstName, createdBy?.staff.lastName].filter(Boolean).join(' ') || null
  const hora = (cuando: Date) => cuando.toLocaleTimeString('es-MX', { timeStyle: 'short', timeZone: ya.zona })
  const servicio = saldo.product.name
  const otherPack = ![aMano, reservas].some(m => m?.creditItemBalance.id === saldo.id)
  const frases = [
    aMano &&
      `${createdByName ?? 'Alguien'} ya ${quantity < 0 ? 'descontó' : 'agregó'} ${Math.abs(aMano.quantity)} de ${servicio} a las ${hora(createdAt)}`,
    reservas &&
      (reservas.cuantas > 1
        ? `Sus ${reservas.cuantas} reservas de ${servicio} de hoy ya descontaron ${-reservas.neto}.`
        : `Su reserva de ${reservas.reservation!.classSession?.product.name ?? servicio} de hoy a las ${hora(reservas.reservation!.startsAt)} ya descontó ${-reservas.neto}.`),
    otherPack && 'Fue en otro de sus paquetes.',
  ]
  return {
    texto: frases.filter(Boolean).join(' '),
    ultimoEn: ultimo.createdAt,
    lastTransactionId: ultimo.id,
    // Quién, cuántos y cuándo: lo hecho a mano; sin eso, lo de su reserva, para un panel anterior que no la conoce.
    quantity: aMano?.quantity ?? reservas!.neto,
    createdAt: createdAt.toISOString(),
    createdByName,
    // Los de ESTE paquete. No se dicen en un Ilimitado (por dentro es 99,999; D679) ni si el movimiento fue en otro: no explicarían nada.
    remaining: saldo.unlimited || otherPack ? null : remainingQuantity,
    otherPack,
    /** Sus reservas de hoy que ya descontaron (`startsAt`: la hora de la última que se reservó). `only`: a mano no hay nada; lo de arriba es de ellas. */
    reservations: reservas
      ? { count: reservas.cuantas, quantity: reservas.neto, startsAt: reservas.reservation!.startsAt.toISOString(), only: !aMano }
      : undefined,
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
  const { texto, ultimoEn, ...details } = ultimo
  if (marca && ultimoEn < marca.createdAt) return
  throw new ConflictError(texto + cuantosQuedan(details.remaining), 'CREDIT_LOOKS_REPEATED', details)
}
