/**
 * hz:99e19f75:D3 · Al inscribir a mano a una clienta en una clase se usa solo su paquete, y se dice qué pasó. Decide el SERVIDOR: el personal no
 * escoge. Se elige como en la página de reservas (`opcionesQueCubren` del WIDGET) y descuenta el canje único de las reservas.
 *
 * 🔴 Sólo si la app lo pide (`usePackage`): una app vieja manda lo mismo en «Solo inscribir» y en «Inscribir y cobrar», así que descontarle sin que
 * lo pida sería descontar Y cobrar.
 */
import type { Prisma } from '@prisma/client'
import { lookupCustomerCredits } from '@/services/dashboard/creditPack.public.service'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { venueEndOfDay, venueStartOfDay, zonaValida } from '@/utils/datetime'
import { saldosQueCubren } from './coberturaDelSaldo'
import { CREDIT_UNLIMITED_ONE_SEAT, errorDejaFuera, errorIlimitado, errorPaqueteVenceAntes, LUGAR_DEL_PASE } from './ilimitado'
import { yaMovido } from './llaveDelMovimiento'
import type { MotivoDelSaldo } from './veredictoDelSaldo'

type Motivo = 'NO_PACKAGE' | 'NOT_ENOUGH' | 'EXPIRES_BEFORE' | 'ONE_SEAT_ONLY' | 'LEAVES_OUT' | 'ALREADY_ENROLLED' | 'ALREADY_REDEEMED'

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

const clases = (n: number) => (n === 1 ? '1 clase' : `${n} clases`)
const no = (reason: Motivo, message: string): UsoDelPaquete => ({ used: false, reason, message })

/** ¿Ya se le contó esta clase? Con la clase bajo candado y ANTES de crear la reserva nueva. */
async function yaSeLeConto(tx: Prisma.TransactionClient, { venueId, customerId, clase }: Pedido): Promise<UsoDelPaquete | null> {
  const lugar = await tx.reservation.findFirst({
    where: { venueId, customerId, classSessionId: clase.id, status: { in: LUGAR_DEL_PASE } },
    select: { id: true },
  })
  if (lugar) return no('ALREADY_ENROLLED', 'Ya tenía lugar en esta clase: se agregó otro y no se descontó de su paquete.')

  // Quien ya se la descontó a mano desde la ficha, como se hacía antes de esto. Sólo para una clase de HOY.
  const { timezone } = await tx.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } })
  const zona = zonaValida(timezone)
  if (clase.startsAt < venueStartOfDay(zona) || clase.startsAt > venueEndOfDay(zona)) return null
  const { productId } = clase
  const suyo = { venueId, customerId: customerId!, creditItemBalance: { OR: [{ productId }, { alsoCovers: { some: { productId } } }] } }
  const aMano = [await yaMovido(tx, suyo, -1), await yaMovido(tx, suyo, 1)].flatMap(m => m?.aMano ?? [])
  const neto = aMano.reduce((n, m) => n + m.quantity, 0)
  return neto < 0 ? no('ALREADY_REDEEMED', `Hace rato ya se le descontó ${-neto} a mano: no se descontó otra.`) : null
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
async function sinPaquete(tx: Prisma.TransactionClient, venueId: string, clase: Clase): Promise<UsoDelPaquete | null> {
  const enVenta = await tx.creditPack.findFirst({
    where: { venueId, active: true, items: { some: saldosQueCubren([clase.productId]) as Prisma.CreditPackItemWhereInput } },
    select: { id: true },
  })
  return enVenta && no('NO_PACKAGE', 'No tiene un paquete vigente para esta clase.')
}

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
    YA_EN_LA_CLASE: () => no('ALREADY_ENROLLED', 'Ya tenía lugar en esta clase con su Ilimitado.'),
    DEJA_FUERA: () => no('LEAVES_OUT', errorDejaFuera(new Date(primero.noAntesDe!), zona, 'PERSONAL').message),
  }
  return porque[primero.motivo as MotivoDelSaldo]()
}

/**
 * Decide ANTES de crear la reserva (con la clase ya bajo candado) y contesta cómo descontar DESPUÉS de crearla, en la misma transacción
 * SERIALIZABLE: si otro mueve el saldo en medio, la base repite todo y se vuelve a elegir.
 */
export async function paqueteAlInscribir(tx: Prisma.TransactionClient, pedido: Pedido) {
  const { venueId, customerId, clase, lugares } = pedido
  const decidido = customerId ? ((await yaSeLeConto(tx, pedido)) ?? (await elegir(tx, pedido))) : await sinPaquete(tx, venueId, clase)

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
