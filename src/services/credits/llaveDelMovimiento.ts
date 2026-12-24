import type { CreditItemBalance, CreditTransaction, Prisma } from '@prisma/client'
import type { Request, RequestHandler } from 'express'
import logger from '@/config/logger'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { guardadoVivoWhere } from '@/services/online-ordering/alLlegar/vivo'
import { productIdsDeLaReserva } from '@/services/reservation/loYaPagadoDeLaReserva'
import { venueEndOfDay, venueStartOfDay, zonaValida } from '@/utils/datetime'
import prisma from '@/utils/prismaClient'
import { clasesDe, conNombreJunto, listaDeNombres, nombresQueCubre, OTRAS_NOMBRES } from './coberturaDelSaldo'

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

/** Movido A MANO (no por una reserva ni por un pedido en línea), en ese sentido y hace menos de 12 h. */
const aManoHaceRato = (quantity: number): Prisma.CreditTransactionWhereInput => ({
  type: { in: ['REDEEM', 'ADJUST'] },
  quantity: quantity < 0 ? { lt: 0 } : { gt: 0 },
  reservationId: null,
  orderId: null,
  guardadoId: null,
  createdAt: { gt: new Date(Date.now() - HORAS_PARA_PREGUNTAR * 3_600_000) },
})

type Saldo = Pick<CreditItemBalance, 'id' | 'productId' | 'unlimited'> & {
  product: { name: string }
  alsoCovers: { productId: string; product: { name: string } }[]
  creditPackPurchase: { venueId: string; customerId: string }
}

/**
 * Los movimientos de una clienta en las clases de un saldo. De aquí cuelgan lo hecho a mano y lo de sus reservas. Cuentan los de CUALQUIER paquete
 * que pague alguna de esas clases: con «8 clases de Hatha o Yin» y «4 de Yin», la misma Yin pudo salir de los dos (hz:cf6cbc51:D5).
 */
type Servicio = { venueId: string; customerId: string; creditItemBalance: Prisma.CreditItemBalanceWhereInput }
const servicioDe = (saldo: Saldo): Servicio => {
  const { venueId, customerId } = saldo.creditPackPurchase
  const productId = { in: clasesDe(saldo) }
  return { venueId, customerId, creditItemBalance: { OR: [{ productId }, { alsoCovers: { some: { productId } } }] } }
}

/**
 * Sus reservas de HOY, en la zona del negocio: lo descontado y lo devuelto. Manda la hora de la CLASE: si el estudio la mueve, sus «No llegó» se quedan
 * con la vieja, aunque luego se corrijan con «Sí llegó» (Codex D4 r2 #1).
 */
const deSusReservasDeHoy = (zona: string): Prisma.CreditTransactionWhereInput => {
  const hoy = { startsAt: { gte: venueStartOfDay(zona), lte: venueEndOfDay(zona) } }
  return {
    type: { in: ['REDEEM', 'REFUND'] },
    reservation: { status: { not: 'CANCELLED' }, OR: [{ classSession: hoy }, { classSessionId: null, ...hoy }] },
  }
}

/**
 * hz:a5bfc2b4:D1: sus pedidos en línea de HOY: lo descontado y lo devuelto. Manda el día del PEDIDO, como en las reservas el de la clase: lo que
 * pidió anoche para la salida de hoy también cuenta, y lo que ya recogió ayer no. Es de hoy la cuenta que nació hoy (también la de un guardado), la
 * pagada que espera su llegada o llegó hoy, y lo guardado que sigue vivo.
 */
async function deSusPedidosDeHoy(
  db: Prisma.TransactionClient,
  { venueId, customerId }: Servicio,
  zona: string,
): Promise<Prisma.CreditTransactionWhereInput> {
  const hoy = { gte: venueStartOfDay(zona), lte: venueEndOfDay(zona) }
  const deHoy: Prisma.OrderWhereInput = {
    OR: [{ createdAt: hoy }, { onlineOrder: { OR: [{ status: 'AWAITING_ARRIVAL' }, { arrivedAt: hoy }] } }],
  }
  // Un guardado descontó con su propio id y sólo apunta a la cuenta que nació de él, sin relación en Prisma. El que llegó hoy se busca por su propia
  // hora: su cuenta pudo nacer después de esta lectura, o ya no estar a nombre de la clienta.
  const cuentas = await db.order.findMany({ where: { venueId, customerId, ...deHoy }, select: { id: true }, take: 200 })
  return {
    type: { in: ['REDEEM', 'REFUND'] },
    OR: [
      { order: deHoy },
      { guardado: { OR: [guardadoVivoWhere(venueId, new Date()), { llegoAt: hoy }, { orderId: { in: cuentas.map(c => c.id) } }] } },
    ],
  }
}

const suma = (movimientos: { quantity: number }[]) => movimientos.reduce((n, m) => n + m.quantity, 0)

/**
 * Todo lo que ya se le movió en ese sentido, lo más reciente primero: lo hecho A MANO hace rato y, al descontar, cada reserva (hz:b32ef103:D4) y
 * cada pedido en línea (hz:a5bfc2b4:D1) de HOY que ya descontó y sigue cobrado. Va completo: si falta uno, a quien toma dos clases el mismo día
 * parece que le falta la otra.
 */
export async function yaMovido(db: Prisma.TransactionClient, servicio: Servicio, quantity: number) {
  const { timezone } = await db.venue.findUniqueOrThrow({ where: { id: servicio.venueId }, select: { timezone: true } })
  const zona = zonaValida(timezone)
  const buscar = (cuales: Prisma.CreditTransactionWhereInput) =>
    db.creditTransaction.findMany({
      where: { ...servicio, ...cuales },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 200, // de UNA clienta en un día: sólo para que nunca quede sin tope
      select: {
        id: true,
        type: true,
        quantity: true,
        createdAt: true,
        reservationId: true,
        orderId: true,
        guardadoId: true,
        creditItemBalance: {
          select: { id: true, productId: true, unlimited: true, product: { select: { name: true } }, ...OTRAS_NOMBRES },
        },
        createdBy: { select: { staff: { select: { firstName: true, lastName: true } } } },
        reservation: {
          select: {
            startsAt: true,
            productId: true,
            productIds: true,
            classSession: { select: { startsAt: true, product: { select: { name: true } } } },
          },
        },
      },
    })
  // Aparte: con un solo tope, lo hecho a mano podía sacar de la lista a una reserva (Codex D4 r2 #3).
  const aMano = await buscar(aManoHaceRato(quantity))
  const deReservas = quantity < 0 ? await buscar(deSusReservasDeHoy(zona)) : []
  const dePedidos = quantity < 0 ? await buscar(await deSusPedidosDeHoy(db, servicio, zona)) : []
  type Fila = (typeof aMano)[number]
  // Lo que sigue descontado, agrupado sólo por su origen: una cita o un pedido que se pagó con dos paquetes es UNO (hz:cf6cbc51:D5). Por origen y
  // paquete, lo descontado menos lo devuelto: un «No llegó» o un pedido cancelado con su crédito devuelto queda en 0 y no cuenta. Tampoco un grupo
  // sin ningún `REDEEM`: es la devolución de un paquete que se compró en ese pedido (`retirarPaqueteEnTx`), no un gasto.
  const sinDevolver = (filas: Fila[], origen: (m: Fila) => string | null) => {
    const siguen = filas.filter(m => {
      const suyas = filas.filter(o => origen(o) === origen(m) && o.creditItemBalance.id === m.creditItemBalance.id)
      return suma(suyas) < 0 && suyas.some(o => o.type === 'REDEEM')
    })
    return [...new Set(siguen.map(origen))].map(id => siguen.filter(m => origen(m) === id))
  }
  const reservas = sinDevolver(deReservas, m => m.reservationId)
  const pedidos = sinDevolver(dePedidos, m => m.guardadoId ?? m.orderId)
  const cuentan = [...aMano, ...reservas.flat(), ...pedidos.flat()].sort((a, b) => +b.createdAt - +a.createdAt)
  return cuentan.length ? { zona, cuentan, aMano, reservas, pedidos } : null
}

type Movimiento = NonNullable<Awaited<ReturnType<typeof yaMovido>>>['cuentan'][number]

const nombreDe = (saldo: Pick<Saldo, 'product' | 'alsoCovers'>) => conNombreJunto(saldo).product.name

/** De qué fue una reserva: su clase o, si es cita, los servicios que pagó. Si ya no cubren ninguno (se lo cambiaron), el nombre de lo que la pagó. */
function deQueFue(suyos: Movimiento[]): string[] {
  const { classSession, ...cita } = suyos[0].reservation!
  if (classSession) return [classSession.product.name]
  const pagados = suyos.flatMap(m => nombresQueCubre(m.creditItemBalance, productIdsDeLaReserva(cita)))
  return pagados.length ? pagados : suyos.map(m => nombreDe(m.creditItemBalance))
}

/**
 * Lo mismo, con el texto que lo cuenta: quién hizo a mano lo último, cuántos, de qué, a qué hora y cuántos más hubo antes; cuántos descontaron sus
 * pedidos en línea y sus reservas de hoy, y si fue en otro de sus paquetes. El nombre es el de lo que YA se movió, no el del saldo que se está
 * moviendo (hz:cf6cbc51:D5).
 */
export async function ultimoMovimiento(db: Prisma.TransactionClient, saldo: Saldo, quantity: number) {
  const ya = await yaMovido(db, servicioDe(saldo), quantity)
  if (!ya) return null
  const { remainingQuantity } = await db.creditItemBalance.findUniqueOrThrow({
    where: { id: saldo.id },
    select: { remainingQuantity: true },
  })
  const { cuentan, aMano, reservas, pedidos } = ya
  const [ultimo, ...antes] = aMano
  const quien = ({ createdBy }: Movimiento) => [createdBy?.staff.firstName, createdBy?.staff.lastName].filter(Boolean).join(' ') || null
  const hora = (cuando: Date) => cuando.toLocaleTimeString('es-MX', { timeStyle: 'short', timeZone: ya.zona })
  const deAMano = ultimo && nombreDe(ultimo.creditItemBalance)
  const deAntes = Math.abs(suma(antes))
  const deReservas = -suma(reservas.flat())
  const dePedidos = -suma(pedidos.flat())
  /** Lo que los pagó: el nombre del saldo del que salió. */
  const conQue = (suyos: Movimiento[]) => listaDeNombres(suyos.map(m => nombreDe(m.creditItemBalance)))
  const pedido = pedidos.length ? conQue(pedidos.flat()) : undefined
  // El panel arma su frase con los datos: empieza por lo más reciente, a mano o de un pedido (cada uno es UNA entrada, con la hora de su último
  // movimiento), y lo demás es «antes».
  const [cabeza, ...anteriores] = [
    ...aMano.map(m => ({ quantity: m.quantity, createdAt: m.createdAt, por: quien(m), de: nombreDe(m.creditItemBalance) })),
    ...pedidos.map(p => ({ quantity: suma(p), createdAt: p[0].createdAt, por: 'Su pedido en línea', de: conQue(p) })),
  ].sort((a, b) => +b.createdAt - +a.createdAt)
  const reservada = reservas[0]?.[0].reservation
  const laUltima = reservada && {
    clases: listaDeNombres(reservas.flatMap(deQueFue)),
    empieza: (reservada.classSession ?? reservada).startsAt,
  }
  // Lo que se quedó descontado en cada paquete: el que pagó una reserva que luego se pasó a otro ya no cuenta.
  const otherPack = suma(cuentan.filter(m => m.creditItemBalance.id === saldo.id)) === 0
  const frases = [
    ultimo &&
      `${quien(ultimo) ?? 'Alguien'} ya ${quantity < 0 ? 'descontó' : 'agregó'} ${Math.abs(ultimo.quantity)} de ${deAMano} a las ${hora(ultimo.createdAt)}`,
    deAntes > 0 && `Antes ya se ${deAntes === 1 ? 'había' : 'habían'} ${quantity < 0 ? 'descontado' : 'agregado'} ${deAntes} más.`,
    pedido &&
      (pedidos.length > 1
        ? `Sus ${pedidos.length} pedidos en línea ya descontaron ${dePedidos}.`
        : `Su pedido en línea ya descontó ${dePedidos} de ${pedido}.`),
    laUltima &&
      (reservas.length > 1
        ? `Sus ${reservas.length} reservas de ${laUltima.clases} de hoy ya descontaron ${deReservas}.`
        : `Su reserva de ${laUltima.clases} de hoy a las ${hora(laUltima.empieza)} ya descontó ${deReservas}.`),
    otherPack && 'Fue en otro de sus paquetes.',
  ]
  // La pantalla arma su texto con el nombre del paquete que está moviendo: sólo hace falta decirle el que NO es ése.
  const siNoEsEste = (nombre: string | undefined) => (nombre === nombreDe(saldo) ? undefined : nombre)
  return {
    texto: frases.filter(Boolean).join(' '),
    /** El texto nombró algo que no es de este paquete: al decir cuántos quedan hay que decir de cuál. */
    nombraOtro: [deAMano, pedido, laUltima?.clases].some(siNoEsEste),
    /** Todo lo que cuenta esta pregunta. La pantalla lo regresa tal cual con su «Sí» (`lastSeenTransactionId`): no lo interpreta. */
    lastTransactionId: cuentan
      .filter(m => m.type !== 'REFUND')
      .map(m => m.id)
      .join(),
    // Quién, cuántos y cuándo: lo último a mano o de un pedido; sin eso, lo de sus reservas, para un panel anterior que no las conoce.
    quantity: cabeza?.quantity ?? -deReservas,
    createdAt: (cabeza ?? cuentan[0]).createdAt.toISOString(),
    createdByName: cabeza ? cabeza.por : quien(cuentan[0]),
    /** De qué fue lo de arriba, si no fue de sus reservas. */
    productName: siNoEsEste(cabeza?.de),
    /** A mano o de sus pedidos, antes de ése. */
    earlierQuantity: anteriores.length ? suma(anteriores) : undefined,
    // Los de ESTE paquete. No se dicen en un Ilimitado (por dentro es 99,999; D679) ni si nada salió de él: no explicarían nada.
    remaining: saldo.unlimited || otherPack ? null : remainingQuantity,
    otherPack,
    /** Sus reservas de hoy que ya descontaron (`startsAt`: la de la última que se reservó). `only`: no hay nada más; lo de arriba es de ellas. */
    reservations: laUltima && {
      count: reservas.length,
      quantity: -deReservas,
      startsAt: laUltima.empieza.toISOString(),
      only: !cabeza,
      /** De qué son; con varias, la lista. */
      productName: siNoEsEste(laUltima.clases),
    },
  }
}

/** `deEste`: de qué es el paquete que se mueve, si antes se nombró otro. Sin él, «Quedan 3» parecería de aquél. */
function cuantosQuedan(remaining: number | null, deEste: string) {
  if (remaining === null) return ''
  if (remaining <= 0) return ` Ya no queda ninguno${deEste}.`
  return remaining === 1 ? ` Queda 1${deEste}.` : ` Quedan ${remaining}${deEste}.`
}

/**
 * hz:16b4e757:D3 · «¿Es otro?», la misma regla que compras y producción (founder, 7 y 8-dic): quien repite desde otra pestaña, otro aparato o
 * tras cerrar la app no trae la llave. Si ya se le movió a mano, o ya lo descontó su reserva (hz:b32ef103:D4) o su pedido en línea
 * (hz:a5bfc2b4:D1) de hoy, no se mueve nada y la pantalla pregunta. `visto` = lo que la ventana ya enseñó (`null`: nada): el «Sí» vale para eso,
 * y si hay algo que no enseñó se vuelve a preguntar. Sin `visto` (iOS y las versiones viejas) no se pregunta: no sabrían contestar.
 *
 * Va al principio de la transacción, con un candado por clienta: dos cajas con dos paquetes distintos de la misma clienta tampoco se cruzan. No es
 * por servicio porque dos paquetes pueden compartir sólo algunas de sus clases (hz:cf6cbc51:D5).
 */
export async function preguntarSiEsOtro(tx: Prisma.TransactionClient, saldo: Saldo, quantity: number, visto: string | null | undefined) {
  const { venueId, customerId } = saldo.creditPackPurchase
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`creditos-a-mano:${venueId}:${customerId}`}, 0))`
  if (visto === undefined) return
  // La reserva o el pedido que está descontando en este instante todavía no se ve: se esperan TODOS los saldos de la clienta antes de leer. Por
  // id, como todos los que toman varios.
  await tx.$queryRaw`
    SELECT b.id FROM "CreditItemBalance" b JOIN "CreditPackPurchase" p ON p.id = b."creditPackPurchaseId"
    WHERE p."customerId" = ${customerId} AND p."venueId" = ${venueId}
    ORDER BY b.id FOR UPDATE OF b`
  const ya = await ultimoMovimiento(tx, saldo, quantity)
  if (!ya) return
  const { texto, nombraOtro, ...details } = ya
  const vistos = visto?.split(',') ?? []
  if (details.lastTransactionId.split(',').every(id => vistos.includes(id))) return
  const deEste = nombraOtro ? ` de ${nombreDe(saldo)}` : ''
  throw new ConflictError(texto + cuantosQuedan(details.remaining, deEste), 'CREDIT_LOOKS_REPEATED', details)
}
