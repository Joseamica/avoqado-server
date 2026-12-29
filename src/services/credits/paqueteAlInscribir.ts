/**
 * hz:99e19f75:D3 · Al inscribir a mano a una clienta en una clase se usa solo su paquete, y se dice qué pasó. Decide el SERVIDOR: el personal no
 * escoge. Se elige como en la página de reservas (`opcionesQueCubren` del WIDGET) y descuenta el canje único de las reservas.
 *
 * 🔴 Sólo si la app lo pide (`usePackage`): una app vieja manda lo mismo en «Solo inscribir» y en «Inscribir y cobrar», así que descontarle sin que
 * lo pida sería descontar Y cobrar.
 */
import type { Prisma } from '@prisma/client'
import { lookupCustomerCredits } from '@/services/dashboard/creditPack.public.service'
import { cuentaSinCobrarDeLaReserva } from '@/services/reservation/createOrderFromReservation'
import { laApartaronGratis } from '@/services/reservation/cuentaDeLaLlegada'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { enPesos } from '@/services/reservation/preguntaDelAnticipo'
import { clasePagada, hasPaidOrder } from '@/services/reservation/undoNoShow.service'
import { ConflictError } from '@/errors/AppError'
import { zonaValida } from '@/utils/datetime'
import { saldosQueCubren } from './coberturaDelSaldo'
import { CREDIT_UNLIMITED_ONE_SEAT, errorDejaFuera, errorIlimitado, errorPaqueteVenceAntes, LUGAR_DEL_PASE } from './ilimitado'
import { yaMovido } from './llaveDelMovimiento'
import type { MotivoDelSaldo } from './veredictoDelSaldo'

type Motivo = 'NO_PACKAGE' | 'NOT_ENOUGH' | 'EXPIRES_BEFORE' | 'ONE_SEAT_ONLY' | 'LEAVES_OUT'

/** Lo que pintan las apps. `message` va tal cual, después de «Ana quedó inscrita.»; un Ilimitado nunca enseña su número interno. */
export type UsoDelPaquete =
  | { used: false; reason: Motivo; message: string }
  | {
      used: true
      message: string
      packName: string
      creditsUsed: number
      remaining: number | null
      unlimited: boolean
      expiresAt: string | null
    }

type Clase = { id: string; productId: string; startsAt: Date }
type Pedido = { venueId: string; customerId: string | null | undefined; clase: Clase; lugares: number }

const UN_PASE = '(TotalPass/Wellhub)'
const clases = (n: number) => (n === 1 ? '1 clase' : `${n} clases`)
const no = (reason: Motivo, message: string): UsoDelPaquete => ({ used: false, reason, message })

/**
 * ¿Ya se le contó esta clase? Estas dos preguntas van ANTES de escribir nada (409): otro lugar suyo que nadie pidió se confunde con el primero al
 * quitar uno, y cobrarla o descontarla otra vez sería dos veces. Con la clase bajo candado: dos tablets no pasan las dos.
 */
async function preguntarSiYaTieneLugar(tx: Prisma.TransactionClient, { venueId, customerId, clase }: Pedido) {
  const lugares = await tx.reservation.findMany({
    where: { venueId, customerId, classSessionId: clase.id, status: { in: LUGAR_DEL_PASE } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 50, // los lugares de UNA persona en UNA clase
    select: {
      id: true,
      status: true,
      depositStatus: true,
      depositAmount: true,
      depositRequestedAt: true,
      depositSettledAt: true,
      refundStatus: true,
      product: { select: { id: true, price: true, requireCreditForBooking: true } },
      aggregatorBooking: { select: { id: true } },
      creditTransactions: {
        where: { type: 'REDEEM' },
        select: { type: true, creditPackPurchase: { select: { creditPack: { select: { name: true } } } } },
      },
    },
  })
  const yaEsta = (message: string) => new ConflictError(message, 'ALREADY_ENROLLED')
  const vivos = lugares.filter(l => l.status !== 'NO_SHOW')
  // No se liberan solos: el que pidió el personal (hz:0e9fdf20:D1) ni el de quien ya llegó (D15: vence su depósito, no su lugar).
  const vivo = vivos.find(l => l.depositStatus !== 'PENDING' || l.depositRequestedAt || ['CHECKED_IN', 'COMPLETED'].includes(l.status))
  if (vivo) {
    const paquete = vivo.creditTransactions[0]?.creditPackPurchase.creditPack.name
    if (paquete) throw yaEsta(`Ya tiene lugar en esta clase, con su paquete «${paquete}».`)
    if (vivo.aggregatorBooking) throw yaEsta(`Ya tiene lugar en esta clase, con su pase ${UN_PASE}.`)
    // hz:0e9fdf20:D1: ya dijeron que en la caja se cobró, aunque su cuenta siga abierta por el total.
    if (vivo.depositSettledAt) throw yaEsta('Ya tiene lugar en esta clase.')
    // Con «Inscribir y cobrar» esta pregunta la detiene antes de la caja: sin decirlo, parecería pagada. Y si su llegada (o «Pagar después») ya
    // le abrió una cuenta, se cobra ésa: venderla en «Cobrar» la dejaría debiendo.
    const cuenta = await cuentaSinCobrarDeLaReserva(tx, { reservationId: vivo.id, venueId })
    if (cuenta) {
      const donde = cuenta.isTableOrder ? '«Mesas»' : '«Más», «Cuentas»'
      throw yaEsta(`Ya tiene lugar en esta clase y su cuenta ${cuenta.orderNumber} sigue sin cobrar: cóbrala en ${donde}.`)
    }
    const eraGratis = !!vivo.product && (await laApartaronGratis(tx, venueId, vivo.product, [vivo.id])).size > 0
    const pagada = clasePagada(vivo, vivo.creditTransactions, await hasPaidOrder(tx, venueId, vivo.id, clase.id), eraGratis)
    if (!pagada && vivo.depositRequestedAt && vivo.depositStatus === 'PENDING' && vivo.depositAmount)
      throw yaEsta(
        `Ya tiene lugar en esta clase, con un anticipo de ${enPesos(vivo.depositAmount)} que todavía no paga. Si le cobras aquí, primero quítale el anticipo.`,
      )
    throw yaEsta(`Ya tiene lugar en esta clase${pagada ? '.' : ' y no se ve su pago. Si falta, cóbrala en «Cobrar».'}`)
  }
  if (vivos.length) {
    throw yaEsta(
      'Apartó su lugar en línea y no lo ha pagado; si no paga, se libera solo. Para darle lugar desde aquí, toca «Agregar otro lugar».',
    )
  }
  if (!lugares.length) return
  // «Sí llegó» no sale en la reserva de un pase (`assertNotPassBooking`).
  const salida = lugares[0].aggregatorBooking
    ? `Vino de un pase ${UN_PASE}: su falta no se corrige aquí y no hace falta agregar otro lugar.`
    : 'Si ya llegó, toca «Sí llegó» en la lista.'
  throw yaEsta(`Quedó en «No se presentó» en esta clase. ${salida}`)
}

async function preguntarSiYaSeDesconto(tx: Prisma.TransactionClient, { venueId, customerId, clase }: Pedido) {
  // Quien ya se la descontó a mano desde la ficha, como se hacía antes de esto. También para una clase de otro día: preguntar es barato.
  const { productId } = clase
  const suyo = { venueId, customerId: customerId!, creditItemBalance: { OR: [{ productId }, { alsoCovers: { some: { productId } } }] } }
  const [menos, mas] = [await yaMovido(tx, suyo, -1), await yaMovido(tx, suyo, 1)]
  // En orden: lo que se le agregó corrige un descuento de ANTES, no tapa uno que vino después.
  const neto = [...(menos?.aMano ?? []), ...(mas?.aMano ?? [])]
    .sort((a, b) => +a.createdAt - +b.createdAt)
    .reduce((n, m) => Math.min(0, n + m.quantity), 0)
  if (!menos?.aMano.length || neto >= 0) return
  const hora = menos.aMano[0].createdAt.toLocaleTimeString('es-MX', { timeStyle: 'short', timeZone: menos.zona })
  throw new ConflictError(
    `A las ${hora} se ${neto === -1 ? 'le descontó' : 'le descontaron'} ${clases(-neto)} a mano. ¿Fue por esta clase?`,
    'ALREADY_REDEEMED',
  )
}

/** Una clase gratis no gasta su paquete, salvo la que es «sólo con paquete»: como la página de reservas (`usaPaquetes` del WIDGET). */
async function noGastaPaquete(db: Prisma.TransactionClient, venueId: string, productId: string): Promise<boolean> {
  return !!(await db.product.findFirst({
    where: { id: productId, venueId, price: { lte: 0 }, requireCreditForBooking: false },
    select: { id: true },
  }))
}

/** ¿Esta clase se vende con paquetes? Hay uno en venta que la cubre, o alguien trae todavía uno vigente (retirado, o que ya no la incluye). */
export async function claseConPaquetes(db: Prisma.TransactionClient, venueId: string, productId: string): Promise<boolean> {
  if (await noGastaPaquete(db, venueId, productId)) return false
  const cubre = saldosQueCubren([productId])
  const enVenta = await db.creditPack.findFirst({
    where: { venueId, active: true, items: { some: cubre as Prisma.CreditPackItemWhereInput } },
    select: { id: true },
  })
  if (enVenta) return true
  // Una compra vencida se queda ACTIVE en la base: decide su fecha.
  const vigente = { venueId, status: 'ACTIVE' as const, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] }
  return !!(await db.creditItemBalance.findFirst({
    where: { ...cubre, remainingQuantity: { gt: 0 }, creditPackPurchase: vigente },
    select: { id: true },
  }))
}

type Saldo = { id: string; packName: string; expiresAt: Date | null; cubre: number; remainingQuantity: number }
const vence = (s: Saldo) => s.expiresAt?.getTime() ?? Number.POSITIVE_INFINITY
/** Vence primero (sin fecha, al final) → sirve para menos clases (deja libre el flexible) → le quedan menos → id. */
const comoLaPagina = (a: Saldo, b: Saldo) =>
  (vence(a) === vence(b) ? 0 : vence(a) - vence(b)) ||
  a.cubre - b.cubre ||
  a.remainingQuantity - b.remainingQuantity ||
  (a.id < b.id ? -1 : 1)

/** «No tiene paquete» sólo dice algo donde esta clase se vende con paquetes; si no, `null`: la app no lo menciona. */
const sinPaquete = async (tx: Prisma.TransactionClient, venueId: string, clase: Clase) =>
  (await claseConPaquetes(tx, venueId, clase.productId)) ? no('NO_PACKAGE', 'No tiene un paquete vigente para esta clase.') : null

/** El saldo que paga, o por qué ninguno sirve (el motivo del que se habría usado primero). */
async function elegir(
  tx: Prisma.TransactionClient,
  { venueId, customerId, clase, lugares }: Pedido,
): Promise<string | UsoDelPaquete | null> {
  const { purchases } = await lookupCustomerCredits(
    venueId,
    customerId!,
    { seats: lugares, productId: clase.productId, startsAt: clase.startsAt, classSessionId: clase.id },
    tx,
  )
  const saldos = purchases
    .flatMap(p => p.itemBalances.map(b => ({ ...b, packName: p.creditPack.name, expiresAt: p.expiresAt, cubre: b.covers?.length ?? 1 })))
    .sort(comoLaPagina)
  const elegido = saldos.find(s => 'sirve' in s && s.sirve)
  if (elegido) return elegido.id
  const primero = saldos[0]
  if (!primero || !('motivo' in primero)) return sinPaquete(tx, venueId, clase)

  const { timezone } = await tx.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
  const zona = zonaValida(timezone)
  const quedan = primero.remainingQuantity
  const porque: Record<MotivoDelSaldo, () => UsoDelPaquete> = {
    FALTAN: () =>
      no(
        'NOT_ENOUGH',
        `A su paquete «${primero.packName}» le ${quedan === 1 ? 'queda' : 'quedan'} ${clases(quedan)} y son ${lugares} lugares.`,
      ),
    VENCE_ANTES: () => no('EXPIRES_BEFORE', errorPaqueteVenceAntes(primero.expiresAt!, zona, 'PERSONAL').message),
    PERSONAL: () => no('ONE_SEAT_ONLY', errorIlimitado(CREDIT_UNLIMITED_ONE_SEAT, 'PERSONAL').message),
    YA_EN_LA_CLASE: () => no('ONE_SEAT_ONLY', 'Su Ilimitado ya le dio su lugar en esta clase. Este otro se paga aparte.'),
    DEJA_FUERA: () => no('LEAVES_OUT', errorDejaFuera(new Date(primero.noAntesDe!), zona, 'PERSONAL').message),
  }
  return porque[primero.motivo as MotivoDelSaldo]()
}

/**
 * `yaPreguntado`: el personal contestó «Agregar otro lugar» o «No, es otra» (`addAnother`).
 *
 * Decide ANTES de crear la reserva (con la clase ya bajo candado) y contesta cómo descontar DESPUÉS de crearla, en la misma transacción
 * SERIALIZABLE: si otro mueve el saldo en medio, la base repite todo y se vuelve a elegir.
 */
export async function paqueteAlInscribir(tx: Prisma.TransactionClient, pedido: Pedido, yaPreguntado = false) {
  const { venueId, customerId, clase, lugares } = pedido
  const gratis = await noGastaPaquete(tx, venueId, clase.productId)
  if (customerId && !yaPreguntado) {
    await preguntarSiYaTieneLugar(tx, pedido)
    if (!gratis) await preguntarSiYaSeDesconto(tx, pedido)
  }
  const decidido = customerId && !gratis ? await elegir(tx, pedido) : await sinPaquete(tx, venueId, clase)

  return async (reserva: { id: string; confirmationCode: string }): Promise<UsoDelPaquete | null> => {
    if (typeof decidido !== 'string') return decidido
    const { balances, creditsUsed } = await redeemCreditsForReservation(tx, {
      venueId,
      reservationId: reserva.id,
      confirmationCode: reserva.confirmationCode,
      balanceIds: [decidido],
      creditsPerBalance: lugares,
      customerId,
      expectedProductIds: [clase.productId],
      contexto: 'CLASE',
    })
    const { packName, remaining, unlimited, expiresAt } = balances[0]
    const quedan = remaining === 0 ? 'era la última' : `le ${remaining === 1 ? 'queda' : 'quedan'} ${remaining}`
    const message = unlimited
      ? `Se usó su paquete «${packName}».`
      : `Se ${creditsUsed === 1 ? 'usó' : 'usaron'} ${clases(creditsUsed)} de «${packName}»: ${quedan}.`
    return { used: true, message, packName, creditsUsed, remaining: unlimited ? null : remaining, unlimited, expiresAt }
  }
}
