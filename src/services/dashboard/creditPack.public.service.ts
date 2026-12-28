/**
 * Credit Pack Public Service
 *
 * Handles public-facing credit pack operations:
 * - Listing available packs
 * - Customer credit lookups
 * - Stripe Checkout session creation
 * - Purchase fulfillment (webhook)
 * - Credit redemption for reservations
 */

import Stripe from 'stripe'
import { nanoid } from 'nanoid'
import { Prisma, CreditPurchaseStatus, ReservationStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, UnauthorizedError } from '@/errors/AppError'
import { withDeadlockRetry } from '@/utils/serializableRetry'
import { logAction } from './activity-log.service'
import { assertCustomerCanCreateReservation } from '@/services/public/customerBookingAccess.service'
import { findCustomerIdByPhone } from '@/services/public/customerPhoneLookup'
import emailService from '@/services/email.service'
import { sendPurchaseConfirmationWhatsApp } from '@/services/whatsapp.service'
import { resolveChargeableStripeMerchant } from '@/services/payments/ecommerceCapability'
import { calculateApplicationFeeWithVAT, toStripeAmount } from '@/services/payments/providers/money'
import { getVatRateBps } from '@/services/superadmin/platformSettings.service'
import { UNLIMITED_LATE_CANCEL_MARK, vigenciaAlEntregar } from '@/services/credits/ilimitado'
import { DEFAULT_TIMEZONE } from '@/utils/datetime'
import { LUGAR_DEL_PASE } from '@/services/credits/ilimitado'
import { llegaAlHorario, veredictoDelSaldo } from '@/services/credits/veredictoDelSaldo'
import { aceptaPaquetes, PAQUETE_VENDIBLE_EN_LINEA, seVendeEnLinea } from '@/services/credits/paqueteVendible'
import {
  CLASE_CON_BANDERAS,
  comoSeOfrece,
  listaDeNombres,
  OTRAS_CLASES,
  OTRAS_IDS,
  OTRAS_NOMBRES,
  otrasClases,
  saldosQueCubren,
} from '@/services/credits/coberturaDelSaldo'
import { palabrasDelPaquete, tiposDe, type Tipo } from '@/services/credits/palabrasDelPaquete'
import { clasesAEntregar, crearSaldos, type RenglonVendido } from '@/services/credits/saldosDeLaCompra'
import { bloquearSaldosYComprasPorId } from '@/services/reservation/creditRedemption.service'
import { noAntesDe, recalcularVigencia, usosVivos, vencimientoDesde } from '@/services/credits/vigenciaDesdePrimeraClase'
import { assertVenueTakesOnlinePayments } from '@/services/venueSalesGuard'
import {
  buildCreditPackSnapshot,
  CREDIT_PACK_LINE_HELD,
  CreditPackSnapshotSchema,
  type CreditPackSnapshot,
} from '@/services/shared/creditPacksOnPaidOrder'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { seUsaEnLaTienda, versionDelPaquete } from '@/services/online-ordering/paqueteDeLaTienda'

/**
 * hz:e681e423:D1: un paquete pagado en línea que no se pudo entregar completo. No es `CREDIT_PACK_LINE_HELD`: ese lo cierra el folio
 * (`CASOS_DEL_FOLIO`), y esta compra no tiene folio; éste lo cierra la bandeja de casos de dinero («Devuelto» o «Explicado»).
 */
export const CREDIT_PACK_ONLINE_LINE_MISSING = 'CREDIT_PACK_ONLINE_LINE_MISSING' as const

/**
 * hz:e681e423:D1: la foto de lo que se cobra viaja en la metadata de la sesión de Stripe, en trozos ASCII de ≤ 500
 * caracteres (el tope de Stripe por valor). Si la dueña edita el paquete mientras la clienta paga, se entrega lo que vio.
 * ponytail: Stripe acepta 50 llaves por sesión: caben ~250 productos. Un paquete más grande abre el pago SIN foto y se entrega
 * el vigente, como antes (Codex r1 #3). Si alguno llega a eso, guardar la foto en una fila propia y mandar sólo su id.
 * Uno con renglones para varias clases siempre cabe: suman a lo más 100 (`TOPE_CLASES_COMPARTIDAS`).
 */
const LLAVES_DE_STRIPE = 50
const FOTO_EN_STRIPE = 'packFoto'
/** Codex r3 #8: al abrir el pago se leen a lo más éstos (+1 para saber si hay más); pasando el tope, el pago abre sin foto. */
const RENGLONES_EN_LA_FOTO_TOPE = 250
function fotoEnMetadata(foto: CreditPackSnapshot): Record<string, string> {
  const s = Buffer.from(JSON.stringify(foto)).toString('base64url')
  const trozos: Record<string, string> = {}
  for (let i = 0; i * 500 < s.length; i++) trozos[`${FOTO_EN_STRIPE}${i}`] = s.slice(i * 500, (i + 1) * 500)
  return trozos
}
/** null si la sesión nació antes de esto, o la foto no es de ese paquete o no se puede leer: se entrega el paquete vigente. */
function fotoDeMetadata(md: Record<string, string>, packId: string): CreditPackSnapshot | null {
  let s = ''
  for (let i = 0; md[`${FOTO_EN_STRIPE}${i}`] !== undefined; i++) s += md[`${FOTO_EN_STRIPE}${i}`]
  if (!s) return null
  try {
    const f = CreditPackSnapshotSchema.safeParse(JSON.parse(Buffer.from(s, 'base64url').toString('utf8')))
    return f.success && f.data.creditPackId === packId ? f.data : null
  } catch {
    return null
  }
}

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY || '')

// Stripe charge bounds (MXN cents). Kept inline mirroring the other payment
// services (paymentLink / venueCheckout / reservation) — a pair of env-tunable
// constants, not worth another shared module. Defaults: $10 min, $50,000 max.
function getStripeChargeBounds() {
  return {
    min: Number(process.env.STRIPE_MIN_CHARGE_CENTS ?? 1000),
    max: Number(process.env.STRIPE_MAX_CHARGE_CENTS ?? 5_000_000),
  }
}

/**
 * Get active credit packs for a venue (public)
 */
/**
 * hz:58b8415a:D2: el horario de una reserva para los paquetes en venta. `startsAt` ya resuelto (de la clase, su hora VIGENTE).
 * `seats` y `productId`, si vienen, dicen además si el paquete paga ESA reserva.
 */
/**
 * hz:58b8415a:D2: la hora de la reserva que se está armando. Una clase cuenta con su hora VIGENTE (recepción pudo moverla), leída
 * aquí y nunca la que trae la página. `null` si no se pidió horario o la clase no es de este negocio.
 */
export async function horaDeLaReserva(
  venueId: string,
  q: { startsAt?: string; classSessionId?: string },
): Promise<{ startsAt: Date; classSessionId?: string } | null> {
  if (q.classSessionId) {
    const clase = await prisma.classSession.findFirst({ where: { id: q.classSessionId, venueId }, select: { startsAt: true } })
    return clase ? { startsAt: clase.startsAt, classSessionId: q.classSessionId } : null
  }
  if (q.startsAt) {
    const d = new Date(q.startsAt)
    return Number.isNaN(d.getTime()) ? null : { startsAt: d }
  }
  return null
}

export type ReservaParaPaquetes = { startsAt: Date; seats?: number; productId?: string }

/**
 * `opts.ids` (paquete en el folio: la carta de la tienda): sólo esos paquetes, con tope = su número. Sin `opts` la lectura es la de siempre.
 */
export async function getAvailablePacks(
  venueId: string,
  productId?: string,
  reserva?: ReservaParaPaquetes | Date,
  opts?: { ids?: string[] },
) {
  // D679 (Codex código r2 #3): paquete y renglones en UNA foto de la base (Prisma los lee en dos consultas). Con esta lista el POS
  // firma la foto con la que vende sin red; una lectura partida contra una edición daría un Ilimitado con la vigencia vieja.
  const leidos = await prisma.$transaction(
    tx =>
      tx.creditPack.findMany({
        // Con `ids` ya los escogió la tienda con SU regla (`paquetesVendiblesEnTienda`): ahí una bebida agotada no saca su paquete.
        where: { venueId, active: true, ...(opts?.ids ? { id: { in: opts.ids } } : PAQUETE_VENDIBLE_EN_LINEA) },
        include: {
          // Los renglones van sin tope: con uno, la `version` de un paquete enorme cambiaría y nunca se podría comprar (hz:cf6cbc51:D5).
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  type: true,
                  price: true,
                  imageUrl: true,
                  duration: true,
                  allowCreditRedemption: true,
                  active: true,
                  deletedAt: true,
                },
              },
              ...OTRAS_CLASES,
            },
          },
        },
        orderBy: { displayOrder: 'asc' },
        ...(opts?.ids ? { take: opts.ids.length } : {}),
      }),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
  // Un Ilimitado sin vigencia no se ofrece (ni en el POS ni en la tienda): siempre vence (la edición lo exige; esto cuida datos viejos).
  const packs = leidos
    .filter(pack => pack.validityDays != null || !pack.items.some(item => item.unlimited))
    // hz:cf6cbc51:D5: un renglón para varias clases sólo nombra las que hoy se pueden usar, con la misma regla que lo puso a la venta.
    .map(pack => ({ ...pack, items: pack.items.map(item => comoSeOfrece(item, opts?.ids ? seUsaEnLaTienda : seVendeEnLinea)) }))
  const sirvePara = (id: string) => (item: (typeof packs)[number]['items'][number]) =>
    item.covers ? item.covers.some(clase => clase.id === id) : item.productId === id

  // If productId filter, only return packs that include that product
  const filtrados = productId ? packs.filter(pack => pack.items.some(sirvePara(productId))) : packs
  if (!reserva) return filtrados

  // hz:58b8415a:D2: ¿la vigencia (entrega ahora + días) llega al horario, y paga esa reserva? Campos nuevos, sólo con el horario.
  const r: ReservaParaPaquetes = reserva instanceof Date ? { startsAt: reserva } : reserva
  const ahora = Date.now()
  return filtrados.map(pack => {
    const llega = llegaAlHorario(pack, r.startsAt, ahora)
    const renglon = r.productId ? pack.items.find(sirvePara(r.productId)) : undefined
    const alcanza = !renglon || (renglon.unlimited ? (r.seats ?? 1) <= 1 : renglon.quantity >= (r.seats ?? 1))
    return { ...pack, llegaAlHorario: llega, sirveParaLaReserva: llega && alcanza }
  })
}

/**
 * Lookup the credits of the AUTHENTICATED customer (Fase 0.B).
 *
 * Antes se buscaba por email/teléfono de la query: cualquiera que supiera tu email veía
 * tus compras y obtenía un `balanceId` para canjearlo como invitado (auditoría 2, P1).
 * El balance es dato de cuenta: sólo por `customerId` de la sesión, dentro del venue.
 *
 * Optional `opts.seats`: annotates each itemBalance with `sufficient: remainingQuantity >= seats`
 *   so the widget can disable balances that can't cover the booking.
 * Optional `opts.productId`: filters balances to only those that pay for the productId.
 * Optional `opts.productIds`: filters balances to those that pay for ANY of the listed
 *   productIds (multi-service /appointments). Wins over `productId` when both
 *   are provided; the widget never sends both.
 *
 * hz:cf6cbc51:D5: un saldo puede servir para varias clases. Sale una vez, con las que hoy puede pagar (`comoSeOfrece`).
 */
export async function lookupCustomerCredits(
  venueId: string,
  customerId: string,
  opts?: {
    seats?: number
    productId?: string
    productIds?: string[]
    /** hz:58b8415a:D2: el horario de la reserva; con él, cada saldo trae el veredicto del canje (`sirve`, `motivo`, `faltan`). */
    startsAt?: Date
    /** En una clase: su id (la hora ya resuelta va en `startsAt`); suma el motivo YA_EN_LA_CLASE del Ilimitado. */
    classSessionId?: string
  },
  /** La transacción de quien va a canjear lo que lea (hz:99e19f75:D3). */
  db: Prisma.TransactionClient = prisma,
) {
  if (!customerId) {
    throw new UnauthorizedError('Inicia sesión para consultar tus créditos', 'CUSTOMER_AUTH_REQUIRED')
  }

  const seats = opts?.seats
  const productIds = opts?.productIds && opts.productIds.length > 0 ? opts.productIds : undefined
  const productId = productIds ? undefined : opts?.productId

  const customer = await db.customer.findFirst({ where: { id: customerId, venueId } })

  if (!customer) {
    return { customer: null, purchases: [], requestedSeats: seats ?? null }
  }

  // Get active purchases with balances
  const purchases = await db.creditPackPurchase.findMany({
    where: {
      venueId,
      customerId: customer.id,
      status: CreditPurchaseStatus.ACTIVE,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    include: {
      creditPack: { select: { name: true } },
      // hz:79185340:D6: ¿la compra trae un Ilimitado? Aunque el filtro de abajo esconda su renglón (la regla es de la compra).
      _count: { select: { itemBalances: { where: { unlimited: true } } } },
      itemBalances: {
        where: { remainingQuantity: { gt: 0 }, ...saldosQueCubren(productIds ?? (productId ? [productId] : undefined)) },
        orderBy: { id: 'asc' },
        include: { product: { select: { ...CLASE_CON_BANDERAS, imageUrl: true } }, ...OTRAS_CLASES },
      },
    },
    orderBy: { expiresAt: 'asc' },
  })

  // hz:58b8415a:D2: la clienta ya tiene un lugar en esta clase pagado con un Ilimitado suyo (la misma consulta que `revisarPase`).
  const startsAt = opts?.startsAt
  const paseYaEnLaClase =
    startsAt && opts?.classSessionId && purchases.some(p => p.itemBalances.some(b => b.unlimited))
      ? !!(await db.creditTransaction.findFirst({
          where: {
            venueId,
            type: 'REDEEM',
            customerId: customer.id,
            creditItemBalance: { unlimited: true },
            reservation: { classSessionId: opts.classSessionId, status: { in: LUGAR_DEL_PASE } },
          },
          select: { id: true },
        }))
      : false

  // hz:79185340:D6: lo más temprano que se puede reservar sin dejar fuera otra clase del periodo (`exigirPeriodo`), en cada saldo de una
  // compra con Ilimitado que cuenta desde la primera clase, con o sin horario: el horario de la semana lee el saldo una vez y sin horario.
  const conPeriodo = purchases.filter(p => p.daysFromFirstClass != null && p._count.itemBalances > 0)
  const desdeDe = new Map<string, Date | null>()
  if (conPeriodo.length > 0) {
    const usos = await usosVivos(
      db,
      conPeriodo.map(p => p.id),
    )
    const timezone = (await db.venue.findUnique({ where: { id: venueId }, select: { timezone: true } }))?.timezone ?? DEFAULT_TIMEZONE
    for (const p of conPeriodo) desdeDe.set(p.id, noAntesDe(usos.get(p.id) ?? [], p.expiresAt, p.daysFromFirstClass!, timezone))
  }

  // hz:05efe1a4:D2: «Empieza en tu primera clase/cita» habla de TODO lo que trae la compra, no sólo de los saldos que dejó pasar el filtro.
  const sinEstrenar = purchases.filter(p => p.daysFromFirstClass != null && !p.expiresAt).map(p => p.id)
  const renglonesDe = sinEstrenar.length
    ? await db.creditItemBalance.findMany({
        where: { creditPackPurchaseId: { in: sinEstrenar } },
        select: { creditPackPurchaseId: true, product: { select: { type: true } }, ...OTRAS_NOMBRES },
        orderBy: { id: 'asc' },
        take: 500, // de UNA clienta y sin estrenar; una compra que quedara fuera sólo diría «clase o cita»
      })
    : []

  // Annotate each balance with `sufficient` flag when seats was requested.
  // Drop empty purchases (no matching balances) when productId filter was applied.
  const annotated = purchases
    .map(({ _count, ...p }) => ({
      ...p,
      ...(sinEstrenar.includes(p.id) ? { productTypes: tiposDe(renglonesDe.filter(r => r.creditPackPurchaseId === p.id)) } : {}),
      itemBalances: p.itemBalances.map(b => ({
        ...comoSeOfrece(b, aceptaPaquetes),
        // D679 (N2): un Ilimitado es personal, cubre 1 lugar; su 99,999 no cuenta como «alcanza para 2».
        sufficient: seats == null ? true : b.unlimited ? seats <= 1 : b.remainingQuantity >= seats,
        ...(desdeDe.has(p.id) ? { noAntesDe: desdeDe.get(p.id)?.toISOString() ?? null } : {}),
        ...(startsAt
          ? veredictoDelSaldo({ ...b, expiresAt: p.expiresAt, noAntesDe: desdeDe.get(p.id) ?? null }, seats ?? 1, startsAt, paseYaEnLaClase)
          : {}),
      })),
    }))
    .filter(p => (productId || productIds ? p.itemBalances.length > 0 : true))

  return {
    customer: {
      id: customer.id,
      firstName: customer.firstName,
      lastName: customer.lastName,
      email: customer.email,
      phone: customer.phone,
    },
    purchases: annotated,
    requestedSeats: seats ?? null,
    // hz:58b8415a:D2: el eco de la selección del veredicto; la página sólo lo pinta si coincide con lo que tiene elegido.
    ...(startsAt ? { requestedStartsAt: startsAt.toISOString(), requestedClassSessionId: opts?.classSessionId ?? null } : {}),
  }
}

/** Lo que la lista enseñó antes de cobrar (kiosco y página de reservas). `startsOnFirstClass`: hz:79185340:D6; `version`: hz:cf6cbc51:D5. */
export type PaqueteMostrado = { priceCents: number; validityDays: number | null; startsOnFirstClass?: boolean; version?: string }

/**
 * hz:cf6cbc51:D5: la `version` que la lista manda con cada paquete y vuelve en `shown`: dice también qué clases trae. Va sin ella el que no se
 * podría entregar y el que pasa del tope de la foto: ése abre el pago sin foto y, con `version`, ya nunca se podría comprar. No lanza.
 */
export function versionDeLoMostrado(pack: Parameters<typeof buildCreditPackSnapshot>[0]): string | undefined {
  try {
    return pack.items.length > RENGLONES_EN_LA_FOTO_TOPE ? undefined : versionDelPaquete(buildCreditPackSnapshot(pack))
  } catch {
    return undefined
  }
}

/**
 * Create a Stripe Checkout Session for purchasing a credit pack
 */
export async function createCheckoutSession(
  venueId: string,
  packId: string,
  email: string | undefined,
  phone: string | undefined,
  successUrl: string,
  cancelUrl: string,
  /**
   * Fase 0.B: identidad de sesión. Cuando viene `customerId`, el límite por cliente se
   * cuenta por ese id (no por el email del body, que es manipulable) y viaja en la
   * metadata de Stripe para que el fulfillment ligue la compra a ESA cuenta.
   */
  identity?: {
    customerId?: string | null
    shown?: PaqueteMostrado
    /** `'kiosk'` = el QR de la D3: la página `/compra` y el WhatsApp sólo existen para esas sesiones. */
    source?: 'kiosk'
    /** hz:cc60a312:D1: la clase para la que se compra, desde su confirmación. Se coteja con su hora ACTUAL. */
    paraLaClase?: string
  },
) {
  // hz:ddfcd1d0:D5: un almacén no vende paquetes en línea (ni por el QR del kiosco), ni una sucursal suspendida (hz:77a30fe8:D1): se
  // corta antes de ir a Stripe.
  await assertVenueTakesOnlinePayments(venueId)
  const sessionCustomerId = identity?.customerId ?? null

  // 🔴 Fase 1 — el gate va ANTES de Stripe, no después. Si el negocio no aprobó a esta
  // persona, no se le cobra un paquete que no va a poder usar. Al revés (cobrar y rechazar
  // luego) el dinero YA es suyo: por eso rechazar NO revoca créditos ya acreditados, y por
  // eso el único punto donde se puede evitar el problema es aquí.
  await withDeadlockRetry(async tx => assertCustomerCanCreateReservation(tx, { customerId: sessionCustomerId, venueId }), {
    etiqueta: 'createCheckoutSession',
  })

  // Codex r1 #2: cabecera (precio) y renglones (la foto) en UNA foto de la base; Prisma los lee en dos consultas.
  // hz:3a184f5b:D5: un paquete con una clase que no acepta paquetes no se cobra (la clienta no podría usarlo).
  const pack = await prisma.$transaction(
    tx =>
      tx.creditPack.findFirst({
        where: { id: packId, venueId, active: true, ...PAQUETE_VENDIBLE_EN_LINEA },
        include: { items: { orderBy: { id: 'asc' }, take: RENGLONES_EN_LA_FOTO_TOPE + 1, include: OTRAS_IDS } },
      }),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )

  if (!pack) {
    throw new NotFoundError('Paquete no encontrado o no disponible')
  }
  // hz:e681e423:D1: la foto se toma de la MISMA fila que arma el precio; un paquete que no se podría entregar no abre el pago.
  const fotoDelPaquete =
    pack.items.length > RENGLONES_EN_LA_FOTO_TOPE
      ? null
      : buildCreditPackSnapshot({ ...pack, items: pack.items.map(i => ({ ...i, alsoProductIds: otrasClases(i) })) })

  // Kiosco: lo que la alumna vio en pantalla debe ser lo que se cobra. El cotejo va con ESTA fila, la
  // misma que arma el precio de Stripe: una lectura aparte dejaría colar una edición entre las dos.
  // hz:79185340:D6: también «desde la primera clase», si quien enseñó la lista lo manda (un cliente anterior no lo manda).
  // hz:cf6cbc51:D5: igual la `version`, que además dice qué clases trae. Si vino y hoy ya no hay foto con qué compararla, cambió.
  const shown = identity?.shown
  const desdeLaPrimera = pack.validityStartsOnFirstClass === true && !!pack.validityDays
  if (
    shown &&
    (new Prisma.Decimal(pack.price).mul(100).toNumber() !== shown.priceCents ||
      pack.validityDays !== shown.validityDays ||
      (shown.startsOnFirstClass !== undefined && shown.startsOnFirstClass !== desdeLaPrimera) ||
      (shown.version !== undefined && (!fotoDelPaquete || shown.version !== versionDelPaquete(fotoDelPaquete))))
  ) {
    throw new ConflictError('El paquete cambió. Revísalo antes de pagar.', 'KIOSK_PACK_CHANGED')
  }

  // hz:cc60a312:D1 (Codex código r6 #1): si recepción movió la clase mientras la clienta pagaba, el paquete puede ya no llegar a ella
  // y el canje lo rechazaría DESPUÉS de cobrarlo. Mismo corte que el canje: empieza en o después del vencimiento.
  if (identity?.paraLaClase && pack.validityDays) {
    const clase = await prisma.classSession.findFirst({ where: { id: identity.paraLaClase, venueId }, select: { startsAt: true } })
    if (clase && !llegaAlHorario(pack, clase.startsAt)) {
      throw new ConflictError(
        'Este paquete vence antes de la clase: cambió de horario. Elige otra clase u otro paquete.',
        'CREDIT_PACK_ENDS_BEFORE_CLASS',
      )
    }
  }

  // 🔒 Gate + money routing: a pack can only be sold when the venue can collect
  // online AND the money lands in the VENUE's own account (Stripe Connect), never
  // the platform's. Mirrors reservation deposits (reservation.public.controller)
  // and venue checkout (venueCheckout.service). No chargeable merchant → no sale.
  const merchant = await resolveChargeableStripeMerchant(venueId)
  if (!merchant) {
    throw new BadRequestError('Este negocio aún no tiene pagos en línea configurados para vender paquetes.')
  }
  const connectAccountId = (merchant.providerCredentials as { connectAccountId?: string } | null)?.connectAccountId
  if (!connectAccountId) {
    throw new BadRequestError('La cuenta Stripe Connect del negocio no está configurada.')
  }

  // Check maxPerCustomer if applicable. Fase 0.B: con sesión, se cuenta por el customer del
  // token; sin sesión, por la misma ficha a la que irá la compra (`findGuestCustomer`).
  if (pack.maxPerCustomer) {
    const limitCustomerId = sessionCustomerId ? sessionCustomerId : ((await findGuestCustomer(venueId, email, phone))?.id ?? null)

    if (limitCustomerId) {
      // hz:95925cb6:D13 (Codex r9 #2, r10 #2): si esa ficha se juntó con otra, cuentan las compras de la persona (la que quedó),
      // en UNA lectura: una junta que confirma en medio no deja contar sólo las de una ficha.
      const purchaseCount = await prisma.creditPackPurchase.count({
        where: {
          OR: [{ customerId: limitCustomerId }, { customer: { juntadas: { some: { id: limitCustomerId } } } }],
          creditPackId: packId,
          status: { notIn: [CreditPurchaseStatus.REFUNDED] },
        },
      })

      if (purchaseCount >= pack.maxPerCustomer) {
        throw new BadRequestError(`Has alcanzado el limite de ${pack.maxPerCustomer} compras para este paquete`)
      }
    }
  }

  // Amount + Avoqado's application_fee (same VAT logic as reservations / payment
  // links). Both in Stripe minor units (cents); the ledger stays in pesos.
  const stripeAmount = toStripeAmount(new Prisma.Decimal(pack.price))
  const bounds = getStripeChargeBounds()
  if (stripeAmount < bounds.min) {
    throw new BadRequestError('El precio del paquete es menor al mínimo permitido por Stripe.')
  }
  if (stripeAmount > bounds.max) {
    throw new BadRequestError('El precio del paquete excede el máximo permitido por transacción.')
  }
  const vatRateBps = await getVatRateBps()
  const applicationFeeAmount = calculateApplicationFeeWithVAT(stripeAmount, merchant.platformFeeBps, vatRateBps)

  // Create the Checkout Session ON THE CONNECTED ACCOUNT. Inline `price_data`
  // (not a pre-created Price) because a platform Price can't be used on a
  // connected account — this also lets us drop the platform Product/Price
  // caching entirely. `application_fee_amount` routes Avoqado's cut back to the
  // platform; the rest settles in the venue's own Stripe balance.
  const datos: Record<string, string> = {
    type: 'credit_pack_purchase',
    venueId,
    packId: pack.id,
    ecommerceMerchantId: merchant.id,
    ...(sessionCustomerId ? { customerId: sessionCustomerId } : {}),
    ...(identity?.source ? { source: identity.source } : {}),
    ...(phone ? { customerPhone: phone } : {}),
    ...(email ? { customerEmail: email } : {}),
    // hz:79185340:D6: si la foto no cabe, esta llave dice lo que se vendió (modo y días); sin ella se entrega normal.
    ...(desdeLaPrimera ? { firstClass: String(pack.validityDays) } : {}),
  }
  const trozos = fotoDelPaquete ? fotoEnMetadata(fotoDelPaquete) : {}
  const cabe = !!fotoDelPaquete && Object.keys(datos).length + Object.keys(trozos).length <= LLAVES_DE_STRIPE
  if (!cabe) logger.warn('[CREDIT PACK] La foto del paquete no cabe en la sesión de Stripe: se entregará el vigente', { venueId, packId })
  const metadata = cabe ? { ...datos, ...trozos } : datos

  const session = await stripe.checkout.sessions.create(
    {
      mode: 'payment',
      // 🔴 Sólo tarjeta (Codex r1, D3). Sin esto Stripe ofrece los métodos que tenga prendidos la cuenta Connect; con
      // uno DIFERIDO (OXXO) `checkout.session.completed` llega sin pagar, el webhook no entrega y nadie atiende
      // `async_payment_succeeded`: se cobraría sin dar las clases. Aplica al kiosco y al widget.
      payment_method_types: ['card'],
      line_items: [
        {
          price_data: {
            currency: pack.currency.toLowerCase(),
            unit_amount: stripeAmount,
            product_data: {
              name: pack.name,
              ...(pack.description ? { description: pack.description } : {}),
            },
          },
          quantity: 1,
        },
      ],
      payment_intent_data: { application_fee_amount: applicationFeeAmount },
      metadata,
      ...(email ? { customer_email: email } : {}),
      success_url: successUrl,
      cancel_url: cancelUrl,
    },
    {
      stripeAccount: connectAccountId,
      idempotencyKey: `creditpack:${pack.id}:${nanoid(10)}`,
    },
  )

  logger.info('✅ [CREDIT PACK] Checkout session created (connected account)', {
    sessionId: session.id,
    venueId,
    packId: pack.id,
    connectAccountId,
    applicationFeeAmount,
    amount: pack.price.toString(),
  })

  return {
    checkoutUrl: session.url,
    sessionId: session.id,
    expiresAt: session.expires_at ? new Date(session.expires_at * 1000).toISOString() : null,
  }
}

/**
 * Compra de paquete desde el kiosco (D3 del pizarrón): el QR que se escanea con el teléfono.
 *
 * 🔴 La sesión SIEMPRE lleva contacto. Sin él, Stripe cobraba y `fulfillPurchase` reventaba en
 * `findOrCreateCustomer` («Se requiere email o telefono»): dinero cobrado, clases nunca entregadas.
 * Con ficha existente viaja su `customerId` (entrega a prueba de formatos de teléfono, tope por
 * clienta y candado de aprobación por id); sin ficha, va como invitada con su teléfono.
 *
 * 🔒 Nunca el correo de la ficha: el kiosco está en la entrada y cualquiera teclea cualquier
 * número; con `customer_email` la página de Stripe le enseñaría ese correo a quien escanea.
 */
export async function createKioskPackCheckout(args: {
  venueId: string
  packId: string
  phone: string
  /** Lo que el kiosco le enseñó a la alumna; ausente en apps viejas. */
  shown?: PaqueteMostrado
}): Promise<{ url: string; sessionId: string; expiresAt: string | null }> {
  const { venueId, packId, phone, shown } = args
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { slug: true } })
  if (!venue) throw new NotFoundError('Local no encontrado')

  const foundId = await findCustomerIdByPhone(prisma, venueId, phone)
  const customer = foundId ? await prisma.customer.findFirst({ where: { id: foundId, venueId }, select: { id: true } }) : null

  const base = process.env.BOOKING_SITE_URL ?? 'https://book.avoqado.io'
  let session: Awaited<ReturnType<typeof createCheckoutSession>>
  try {
    session = await createCheckoutSession(
      venueId,
      packId,
      undefined,
      phone,
      // La alumna regresa a la página que confirma SU compra (Stripe pone el id de la sesión). La cancelación, como antes.
      `${base}/${venue.slug}/compra?s={CHECKOUT_SESSION_ID}`,
      `${base}/${venue.slug}?packs=1`,
      { customerId: customer?.id ?? null, shown, source: 'kiosk' },
    )
  } catch (error) {
    // 🔴 Un 401 aquí le cierra la sesión al POS: la app lo toma como token vencido, refresca,
    // reintenta y, al volver 401, borra la sesión. El candado de aprobación habla de la CLIENTA,
    // no del aparato: se contesta 403 con el mismo código.
    if (error instanceof UnauthorizedError) {
      throw new ForbiddenError('No podemos venderte este paquete aquí. Pide ayuda en el mostrador.', error.code)
    }
    throw error
  }
  if (!session.checkoutUrl) throw new BadRequestError('No pudimos preparar el pago. Intenta otra vez.')
  return { url: session.checkoutUrl, sessionId: session.sessionId, expiresAt: session.expiresAt }
}

/**
 * Lo que se lee de una compra para su recibo (pantalla de la D3, papel y página del celular). Las cantidades, la marca de
 * Ilimitado, el monto y la moneda salen de lo que GUARDÓ la compra, no del catálogo editable (#34). Los nombres del paquete y
 * de cada clase salen de su foto (`receiptSnapshot`, código r1 #16); las compras de antes de la foto los toman del catálogo.
 * Todos los renglones, sin corte (r1 #15): un paquete tiene los renglones que le puso la dueña, y el recibo los enseña todos.
 */
const RECIBO_SELECT = {
  id: true,
  amountPaid: true,
  currency: true,
  expiresAt: true,
  daysFromFirstClass: true,
  purchasedAt: true,
  receiptSnapshot: true,
  creditPack: { select: { name: true, currency: true } },
  venue: { select: { name: true, timezone: true } },
  itemBalances: {
    select: { originalQuantity: true, unlimited: true, product: { select: { name: true, type: true } }, ...OTRAS_NOMBRES },
    orderBy: { id: 'asc' },
  },
} satisfies Prisma.CreditPackPurchaseSelect

type CompraParaRecibo = Prisma.CreditPackPurchaseGetPayload<{ select: typeof RECIBO_SELECT }>

type RenglonDelRecibo = {
  name: string
  qty: number
  unlimited: boolean
  /** hz:cf6cbc51:D5: sólo en un renglón para varias clases (`name` las trae todas): cómo se cuenta su total. */
  unidad?: 'clases' | 'créditos'
}

/** La foto que guarda la entrega: lo que se vendió, con los nombres de ese momento. */
export type FotoDelRecibo = {
  packName: string
  items: RenglonDelRecibo[]
}

/** El recibo de una compra, SIN nombre ni correo: la D3 puede verlo quien sigue en la fila (#31). Contrato §2. */
export interface ReciboDeCompra {
  ref: string
  packName: string
  /** `qty` es lo que se compró; con `unlimited` el número no se enseña (D679 N3: nunca «99999 clases»). */
  items: RenglonDelRecibo[]
  /** Las clases de todos los renglones, contadas aquí (r1 #15). null si alguno es Ilimitado (entonces `unlimited`). */
  totalClasses: number | null
  unlimited: boolean
  /** Centavos a propósito: es el contrato con la D3 y el widget (las dos pintan desde centavos, como Stripe). */
  amountPaidCents: number
  currency: string
  expiresAt: string | null
  /** hz:79185340:D6: sin estrenar (expiresAt null) sus días corren desde su primera clase. Sólo viene en esa compra. */
  daysFromFirstClass?: number
  /** hz:05efe1a4:D2: los tipos de todo lo que trae, sin repetir: con ellos la pantalla dice «clase», «cita» o «créditos». */
  productTypes: Tipo[]
  purchasedAt: string
  venueName: string
  /** La zona de la sucursal: las fechas se formatean como en la D3 (r1 #14). */
  timeZone: string
}

/** El folio de la compra: el mismo del correo («Folio XXXX» en la D3, en el papel y en el celular). */
export const refDeCompra = (purchaseId: string) => purchaseId.slice(-8).toUpperCase()

/** La moneda del cobro; las compras de antes del 30-nov no la guardaron y usan la del paquete. */
const monedaDeLaCompra = (c: { currency: string | null; creditPack: { currency: string | null } }) =>
  (c.currency || c.creditPack.currency || 'MXN').toUpperCase()

/** La foto guardada, si tiene la forma que escribe `fulfillPurchase`; si no (compra vieja), null. */
function leerFoto(foto: Prisma.JsonValue | null): FotoDelRecibo | null {
  if (!foto || typeof foto !== 'object' || Array.isArray(foto)) return null
  const f = foto as Record<string, unknown>
  if (typeof f.packName !== 'string' || !Array.isArray(f.items)) return null
  const items = f.items.filter(
    (i): i is RenglonDelRecibo =>
      !!i &&
      typeof i === 'object' &&
      typeof (i as any).name === 'string' &&
      typeof (i as any).qty === 'number' &&
      typeof (i as any).unlimited === 'boolean',
  )
  return items.length === f.items.length ? { packName: f.packName, items } : null
}

function reciboDeCompra(c: CompraParaRecibo): ReciboDeCompra {
  const foto = leerFoto(c.receiptSnapshot)
  const items: RenglonDelRecibo[] =
    foto?.items ?? c.itemBalances.map(b => ({ name: b.product.name, qty: b.originalQuantity, unlimited: b.unlimited }))
  const unlimited = items.some(i => i.unlimited)
  return {
    ref: refDeCompra(c.id),
    packName: foto?.packName ?? c.creditPack.name,
    items,
    totalClasses: unlimited ? null : items.reduce((t, i) => t + i.qty, 0),
    unlimited,
    amountPaidCents: new Prisma.Decimal(c.amountPaid).mul(100).toDecimalPlaces(0, Prisma.Decimal.ROUND_HALF_UP).toNumber(),
    currency: monedaDeLaCompra(c),
    expiresAt: c.expiresAt ? c.expiresAt.toISOString() : null,
    ...(c.daysFromFirstClass != null ? { daysFromFirstClass: c.daysFromFirstClass } : {}),
    productTypes: tiposDe(c.itemBalances),
    purchasedAt: c.purchasedAt.toISOString(),
    venueName: c.venue.name,
    timeZone: c.venue.timezone || DEFAULT_TIMEZONE,
  }
}

/**
 * Estado del QR del kiosco. `PAID` sólo cuando ya existe NUESTRA compra (las clases ya son
 * suyas): Stripe cobrado sin webhook todavía sigue siendo `OPEN`. A Stripe sólo se le pregunta
 * para saber si venció. Este sondeo nunca entrega nada; eso lo hace el webhook.
 *
 * Con `PAID` va `purchase` (contrato §2), para enseñar e imprimir el recibo. Campo nuevo y opcional: las apps viejas sólo
 * leen `status`.
 */
export async function getKioskPackCheckoutStatus(args: {
  venueId: string
  sessionId: string
}): Promise<{ status: 'OPEN' | 'PAID' | 'EXPIRED'; purchase?: ReciboDeCompra }> {
  const { venueId, sessionId } = args
  const compra = await prisma.creditPackPurchase.findFirst({
    where: { stripeCheckoutSessionId: sessionId, venueId },
    select: RECIBO_SELECT,
  })
  if (compra) return { status: 'PAID', purchase: reciboDeCompra(compra) }

  const merchant = await resolveChargeableStripeMerchant(venueId, { paraLeerUnCobroYaHecho: true })
  const stripeAccount = (merchant?.providerCredentials as { connectAccountId?: string } | null)?.connectAccountId
  if (!stripeAccount) return { status: 'OPEN' }

  let session: Stripe.Checkout.Session
  try {
    session = await stripe.checkout.sessions.retrieve(sessionId, undefined, { stripeAccount })
  } catch (error: any) {
    if (error?.code === 'resource_missing') throw new NotFoundError('Pago no encontrado')
    throw error
  }
  if (session.metadata?.type !== 'credit_pack_purchase' || session.metadata?.venueId !== venueId) {
    throw new NotFoundError('Pago no encontrado')
  }
  return { status: session.status === 'expired' ? 'EXPIRED' : 'OPEN' }
}

/**
 * La página del celular contesta durante 72 h desde que se CREÓ la sesión de Stripe: las 24 h que vive el QR más 48 h. Un solo
 * reloj para los dos caminos, con compra local o sin ella (código r1 #10).
 */
const VENTANA_DE_LA_PAGINA_MS = 72 * 3_600_000

export type EstadoDeLaCompraEnElCelular = 'PAID' | 'PAID_EN_REVISION' | 'OPEN' | 'EXPIRED' | 'DESCONOCIDO'

/**
 * Página del celular de la alumna (`/<slug>/compra?s=…`, contrato §3). Pública: la llave es el id de la sesión de Stripe.
 *
 * - 404 sólo cuando la sesión SÍ se leyó y no es del KIOSCO, no es de ESTA sucursal o pasaron 72 h desde que se creó (#30,
 *   r1 #10). Si no se pudo leer en la cuenta Stripe de hoy (cuenta cambiada, red, 429): `DESCONOCIDO`, nunca 404 (r1 #11).
 * - `PAID` sólo si la compra local existe. Si Stripe, en la cuenta Connect que cobró, dice `payment_status=paid` y aún no hay
 *   compra local: `PAID_EN_REVISION` de inmediato, con su referencia (r1 #9); la página sigue preguntando.
 * - El recibo lleva el nombre de pila de la beneficiaria, nunca su correo ni su apellido.
 */
export async function getKioskPurchaseForPhone(args: { venueSlug: string; sessionId: string; ahora?: Date }): Promise<{
  status: EstadoDeLaCompraEnElCelular
  purchase?: ReciboDeCompra & { firstName: string | null }
  ref?: string
}> {
  const ahora = (args.ahora ?? new Date()).getTime()
  const noEncontrada = () => new NotFoundError('Compra no encontrada')
  // Sin sucursal no hay a quién preguntarle: 404 (un enlace con un negocio que ya no existe o está apagado).
  const venue = await prisma.venue.findFirst({ where: { slug: args.venueSlug, active: true }, select: { id: true } })
  if (!venue) throw noEncontrada()

  // El origen (`source`) y la hora de creación viven en la sesión de Stripe: sin leerla no se afirma nada.
  const merchant = await resolveChargeableStripeMerchant(venue.id, { paraLeerUnCobroYaHecho: true })
  const stripeAccount = (merchant?.providerCredentials as { connectAccountId?: string } | null)?.connectAccountId
  if (!merchant || !stripeAccount) return { status: 'DESCONOCIDO' }

  let session: Stripe.Checkout.Session
  try {
    session = await stripe.checkout.sessions.retrieve(args.sessionId, undefined, { stripeAccount })
  } catch (error: any) {
    logger.warn('[CREDIT PACK] Página de compra: no se pudo leer la sesión en Stripe', { venueId: venue.id, code: error?.code })
    return { status: 'DESCONOCIDO' }
  }
  const md = session.metadata ?? {}
  if (md.type !== 'credit_pack_purchase' || md.venueId !== venue.id || md.source !== 'kiosk') throw noEncontrada()
  if (!session.created || ahora - session.created * 1000 > VENTANA_DE_LA_PAGINA_MS) throw noEncontrada()

  const compra = await prisma.creditPackPurchase.findFirst({
    where: { stripeCheckoutSessionId: args.sessionId, venueId: venue.id },
    select: { ...RECIBO_SELECT, customer: { select: { firstName: true } } },
  })
  if (compra) return { status: 'PAID', purchase: { ...reciboDeCompra(compra), firstName: compra.customer.firstName ?? null } }
  if (session.status === 'expired') return { status: 'EXPIRED' }
  if (session.payment_status === 'paid') {
    // Se leyó en la cuenta del comercio de HOY; sólo vale si es el mismo que cobró según la sesión.
    if (md.ecommerceMerchantId !== merchant.id) return { status: 'DESCONOCIDO' }
    return { status: 'PAID_EN_REVISION', ref: args.sessionId.slice(-8).toUpperCase() }
  }
  return { status: 'OPEN' }
}

/**
 * Fulfill a credit pack purchase after successful payment (called from webhook)
 */
export const CREDIT_PACK_OWNER_UNRESOLVED = 'CREDIT_PACK_OWNER_UNRESOLVED' as const

/**
 * Fase 0.B — dueño de una compra cuyo checkout nació con sesión de cliente. Fail-closed:
 * si `customerId` no resuelve dentro del venue, registra `MoneyAnomaly` (categoría
 * CREDIT_PACK_OWNER_UNRESOLVED, clave = id de la sesión de Checkout, así un reintento de
 * Stripe no duplica la anomalía) y lanza un `ConflictError` con ese código. Nunca cae al
 * contacto. Exportada para probarla sola.
 */
export async function resolveSessionCustomerForFulfillment(args: {
  customerId: string
  venueId: string
  checkoutSessionId: string
  packId: string
}): Promise<{ id: string; approvalStatus?: string }> {
  const customer = await prisma.customer.findFirst({ where: { id: args.customerId, venueId: args.venueId } })
  if (customer) return customer

  const expectedState = { customerId: args.customerId, venueId: args.venueId, packId: args.packId }
  try {
    await prisma.moneyAnomaly.create({
      data: {
        category: CREDIT_PACK_OWNER_UNRESOLVED,
        // Clave de idempotencia: la sesión de Checkout identifica el dinero cobrado.
        stripeEventId: args.checkoutSessionId,
        expectedState,
        observedState: { customerFoundInVenue: false, checkoutSessionId: args.checkoutSessionId },
      },
    })
  } catch (err: any) {
    // P2002 = ya registrada por una entrega anterior del webhook. Cualquier otra cosa
    // tampoco debe tapar el error real: lo que importa es NO crear la compra.
    if (err?.code !== 'P2002') {
      logger.error('❌ [CREDIT PACK] No se pudo registrar MoneyAnomaly', { ...expectedState, err: err?.message })
    }
  }
  logger.error('🚨 [CREDIT PACK] Money anomaly: compra pagada cuyo customer de sesión no resuelve en el venue', {
    ...expectedState,
    checkoutSessionId: args.checkoutSessionId,
  })
  throw new ConflictError(
    'La compra está pagada pero su cliente ya no existe en este negocio. Requiere reconciliación manual.',
    CREDIT_PACK_OWNER_UNRESOLVED,
    expectedState,
  )
}

export async function fulfillPurchase(checkoutSessionId: string, connectAccountId?: string) {
  // Retrieve session from Stripe. New purchases are created on the venue's
  // CONNECTED account (Stripe Connect), so the retrieve must be scoped with
  // `stripeAccount` (passed from the Connect webhook's event.account). Legacy
  // sessions created on the platform account pass no connectAccountId.
  const session = await stripe.checkout.sessions.retrieve(
    checkoutSessionId,
    undefined,
    connectAccountId ? { stripeAccount: connectAccountId } : undefined,
  )
  const metadata = session.metadata!

  if (metadata.type !== 'credit_pack_purchase') {
    return // Not a credit pack purchase
  }

  if (session.payment_status !== 'paid') {
    throw new BadRequestError('La sesión de Checkout aún no está pagada')
  }

  const { venueId, packId, customerPhone, customerEmail } = metadata
  // Identidad de la beneficiaria (a quién se le dan las clases). NO cambia con el recibo: una mamá que paga con su correo
  // por el teléfono de su hija no se lleva las clases de la hija.
  const email = customerEmail || session.customer_email || undefined
  const phone = customerPhone
  // A quién le llega el RECIBO: también el correo que Stripe le pidió a quien pagó (el kiosco no lo manda en la sesión).
  const receiptEmail = customerEmail || session.customer_email || session.customer_details?.email || undefined
  // La moneda del cobro, no la del paquete (que se puede editar después: #34).
  const currency = session.currency ? session.currency.toUpperCase() : null

  // Idempotency: check if already processed
  const existing = await prisma.creditPackPurchase.findUnique({
    where: { stripeCheckoutSessionId: checkoutSessionId },
  })

  if (existing) {
    logger.info('⏭️ [CREDIT PACK] Purchase already fulfilled', { checkoutSessionId })
    return existing
  }

  // Find credit pack with items — scoped to the venue in the metadata (Fase 0.B).
  const pack = await prisma.creditPack.findFirst({
    where: { id: packId, venueId },
    include: { items: { include: OTRAS_IDS } },
  })

  if (!pack) {
    logger.error('❌ [CREDIT PACK] Pack not found during fulfillment', { packId, venueId })
    throw new Error(`CreditPack ${packId} not found`)
  }

  // Fase 0.B: a quién pertenece la compra.
  //
  // Con `metadata.customerId` (el checkout nació con sesión de cliente) el fulfillment es
  // FAIL-CLOSED: la compra es de ESE customer o de nadie. Si no resuelve en el venue
  // (borrado, o id de otro venue), NO se reasigna a quien coincida por email/teléfono —
  // eso era "Stripe vuelve silenciosamente al contacto" (auditoría 2): dinero pagado
  // atribuido a otra identidad. Se registra MoneyAnomaly (reconciliación manual: la
  // sesión de Stripe y el customerId quedan ahí) y se lanza. Un customer INACTIVO sí
  // resuelve (no se filtra `active`): el dinero es suyo; no podrá usar los créditos hasta
  // que el venue lo reactive (el canje exige sesión, y los emisores de token lo niegan).
  //
  // Sin customerId (checkout invitado) se resuelve/crea por contacto, como siempre.
  const customer = metadata.customerId
    ? await resolveSessionCustomerForFulfillment({ customerId: metadata.customerId, venueId, checkoutSessionId, packId })
    : await findOrCreateCustomer(venueId, email, phone)

  // 🔴 Fase 1 — el pago entró DESPUÉS de que el negocio rechazara a esta persona.
  //
  // Puede pasar: el gate corre antes de crear la sesión de Stripe, pero la URL sobrevive
  // (~24 h). Si rechazan en medio, el cliente todavía puede pagar.
  //
  // Se ACREDITA igual, a propósito: el dinero ya salió de su tarjeta y quedarse con él sin
  // darle nada es peor que cualquier alternativa. Lo que NO puede pasar es que ocurra en
  // silencio — hasta aquí, nadie se enteraba. El rastro es lo que le permite al negocio
  // decidir si lo reembolsa o si lo reconsidera.
  if ((customer as { approvalStatus?: string }).approvalStatus === 'REJECTED') {
    logger.warn('[CREDIT PACK] Pago recibido de un cliente RECHAZADO — se acredita y se deja rastro', {
      venueId,
      customerId: customer.id,
      checkoutSessionId,
      packId,
    })
    void logAction({
      action: 'CREDIT_PACK_PAID_BY_REJECTED_CUSTOMER',
      entity: 'Customer',
      entityId: customer.id,
      venueId,
      data: { checkoutSessionId, packId, amountTotal: (session.amount_total || 0) / 100 },
    })
  }

  const amountPaid = new Prisma.Decimal((session.amount_total || 0) / 100)

  // hz:e681e423:D1: se entrega lo que había al abrir el pago (la foto de la metadata), aunque la dueña lo haya editado
  // mientras tanto. Cada renglón se liga al renglón de HOY del mismo producto si sigue en el paquete. Sin foto (sesión
  // de antes de esto), el paquete vigente, como siempre.
  // hz:79185340:D6: «desde la primera clase» también es lo que se cobró. Con foto, lo dice la foto; sin foto (no cupo), la llave
  // `firstClass` con los días vendidos; sin las dos, normal, aunque el paquete hoy lo tenga prendido.
  const fotoCobrada = fotoDeMetadata(metadata, pack.id)
  const diasDesdeLaPrimera = /^\d+$/.test(metadata.firstClass ?? '') ? Number(metadata.firstClass) : 0
  const vigente = { ...pack, items: pack.items.map((i): RenglonVendido => ({ ...i, alsoProductIds: otrasClases(i) })) }
  const entregar = fotoCobrada
    ? {
        id: pack.id,
        name: fotoCobrada.name,
        validityDays: fotoCobrada.validityDays,
        validityStartsOnFirstClass: fotoCobrada.validityStartsOnFirstClass === true,
        items: fotoCobrada.items.map(
          (i): RenglonVendido => ({
            id: pack.items.find(it => it.productId === i.productId)?.id ?? null,
            productId: i.productId,
            alsoProductIds: i.alsoProductIds,
            quantity: i.quantity,
            unlimited: !!i.unlimited,
          }),
        ),
      }
    : diasDesdeLaPrimera > 0
      ? { ...vigente, validityDays: diasDesdeLaPrimera, validityStartsOnFirstClass: true }
      : { ...vigente, validityStartsOnFirstClass: false }

  // Create everything in a transaction
  const { purchase, receiptSnapshot, tipos } = await withDeadlockRetry(
    async tx => {
      // Calculate expiration. D679 (Codex código r1 #3): un renglón Ilimitado sin vigencia es una lectura partida; se relee aquí.
      const { expiresAt, daysFromFirstClass } = await vigenciaAlEntregar(tx, entregar)

      // La foto del recibo (código r1 y r2 #16), con los MISMOS renglones del paquete con que se entregan las clases y en la
      // misma transacción: un folio nunca cambia de paquete si la dueña renombra algo después. Si los nombres no se pueden
      // leer, la compra no se entrega y Stripe reintenta, igual que cuando falla la lectura del paquete.
      const itemProductIds = [...new Set(entregar.items.flatMap(i => [i.productId, ...(i.alsoProductIds ?? [])]))]
      const itemProducts =
        itemProductIds.length > 0
          ? await tx.product.findMany({
              where: { id: { in: itemProductIds }, venueId },
              // Si sigue en el paquete va en la MISMA consulta (Prisma lo cuenta en el mismo SELECT): una sola foto de la base.
              select: {
                id: true,
                name: true,
                type: true,
                active: true,
                deletedAt: true,
                _count: {
                  select: {
                    creditPackItems: { where: { creditPackId: pack.id } },
                    alsoInCreditPackItems: { where: { creditPackItem: { creditPackId: pack.id } } },
                  },
                },
              },
              take: itemProductIds.length,
            })
          : []
      const productos = new Map(itemProducts.map(p => [p.id, p]))
      // Codex r1 #4: un producto de la foto que ya no existe en este negocio (borrado de verdad) tumbaría la entrega entera y
      // Stripe reintentaría sin fin. Se entrega lo demás y se abre un caso de dinero. Sin foto, los renglones vigentes existen.
      // Codex r3 #2: igual si la dueña lo archivó Y lo sacó del paquete mientras la clienta pagaba (ya no se podría reservar).
      // Archivado pero todavía en el paquete es como ella lo vende hoy: se entrega como siempre. Codex r4 #1 y r5 #1: las dos cosas
      // se leen aquí dentro y juntas; con dos lecturas, una edición de la dueña entre ellas mezclaba dos momentos.
      const archivadoYFuera = new Set(
        itemProducts
          .filter(p => (p.active === false || p.deletedAt != null) && p._count.creditPackItems + p._count.alsoInCreditPackItems === 0)
          .map(p => p.id),
      )
      // hz:cf6cbc51:D5: a un renglón para varias clases le basta una que se pueda reservar: el saldo nace en ella y conserva las demás que
      // existen. Sólo falta el renglón al que no le queda ninguna.
      const existe = (id: string) => !fotoCobrada || productos.has(id)
      const viva = (id: string) => !fotoCobrada || !archivadoYFuera.has(id)
      const faltan = entregar.items.filter(i => !clasesAEntregar(i, existe, viva))
      const aEntregar = entregar.items.flatMap(i => {
        const clases = clasesAEntregar(i, existe, viva)
        return clases ? [{ ...i, ...clases }] : []
      })
      const foto: FotoDelRecibo = {
        packName: entregar.name,
        items: aEntregar.map(({ productId, alsoProductIds, quantity, unlimited }) => {
          const clases = [productId, ...alsoProductIds].map(id => productos.get(id))
          const { unidad } = palabrasDelPaquete(clases.map(c => c?.type))
          return {
            // Con «o»: el kiosco ya publicado escribe «8 x <nombre>», y con «y» se lee como 8 de cada una.
            name: listaDeNombres(
              clases.map(c => c?.name ?? 'Servicio'),
              'disjunction',
            ),
            qty: quantity,
            unlimited: !!unlimited,
            ...(clases.length > 1 ? { unidad } : {}),
          }
        }),
      }

      // Create purchase
      const newPurchase = await tx.creditPackPurchase.create({
        data: {
          venueId,
          customerId: customer.id,
          creditPackId: pack.id,
          stripeCheckoutSessionId: checkoutSessionId,
          stripePaymentIntentId: session.payment_intent as string,
          amountPaid,
          ...(currency ? { currency } : {}),
          receiptSnapshot: foto as unknown as Prisma.InputJsonValue,
          expiresAt,
          ...(daysFromFirstClass ? { daysFromFirstClass } : {}),
          status: CreditPurchaseStatus.ACTIVE,
        },
      })

      if (faltan.length) {
        await abrirCasos(tx, [
          {
            category: CREDIT_PACK_ONLINE_LINE_MISSING,
            key: `checkout:${checkoutSessionId}`,
            venueId,
            amount: amountPaid,
            expectedState: { checkoutSessionId, creditPackId: pack.id, purchaseId: newPurchase.id },
            observedState: {
              motivo: 'un producto del paquete pagado en línea ya no existe o ya no se ofrece en el negocio: se entregó lo demás',
              faltan: faltan.map(i => ({ productId: i.productId, quantity: i.quantity })),
            },
          },
        ])
      }

      await crearSaldos(tx, { id: newPurchase.id, venueId, customerId: customer.id }, aEntregar)

      // Update customer totalSpent. En la ficha donde quedó el paquete: si se juntó con otra, la base lo guardó en la que quedó (D13).
      await tx.customer.update({
        where: { id: newPurchase.customerId },
        data: {
          totalSpent: { increment: amountPaid },
        },
      })

      const tipos = aEntregar.flatMap(i => [i.productId, ...i.alsoProductIds]).map(id => productos.get(id)?.type)
      return { purchase: newPurchase, receiptSnapshot: foto, tipos }
    },
    { etiqueta: 'fulfillPurchase' },
  )

  logger.info('✅ [CREDIT PACK] Purchase fulfilled', {
    purchaseId: purchase.id,
    customerId: customer.id,
    venueId,
    packId: pack.id,
    items: entregar.items.length,
    ...(fotoCobrada ? {} : { sinFoto: true }),
  })

  // Audit: money-in mutation. Fire-and-forget (never blocks/rolls back the
  // purchase). No staff actor — customer-initiated via webhook (logAction maps
  // the absent staffId to null). Reconciliation merchant lives on the session
  // metadata (CreditPackPurchase has no ecommerceMerchantId column).
  void logAction({
    venueId,
    action: 'CREDIT_PACK_PURCHASED',
    entity: 'CreditPackPurchase',
    entityId: purchase.id,
    data: {
      packId: pack.id,
      customerId: customer.id,
      amountPaid: Number(amountPaid),
      currency: currency || pack.currency || 'MXN',
      ecommerceMerchantId: metadata.ecommerceMerchantId ?? null,
      stripeCheckoutSessionId: checkoutSessionId,
    },
  })

  // Recibo por correo y aviso por WhatsApp, best-effort y con UN intento cada uno, después de guardar la compra. La compra
  // y la página del celular son la fuente de verdad; esto es para que tenga su recibo fuera de Stripe.
  const firstName = (customer as { firstName?: string | null }).firstName || null
  // WhatsApp sólo del kiosco (la web no cambia, #26) y sólo si el teléfono ya era de una ficha del negocio (#32): un número
  // nuevo o mal tecleado no recibe nombre, negocio ni monto de otra persona. Plantilla aprobada por Meta (30-nov).
  const mandarWhatsApp = metadata.source === 'kiosk' && !!metadata.customerId && !!customerPhone
  if (receiptEmail || mandarWhatsApp) {
    const moneda = currency || pack.currency || 'MXN'
    let venue: { name: string; slug: string; timezone: string | null } | null = null
    try {
      venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { name: true, slug: true, timezone: true } })
    } catch (error) {
      logger.warn(`[CREDIT PACK] No se pudo leer el negocio para el recibo de la compra ${purchase.id}: ${(error as Error).message}`)
    }

    if (receiptEmail) {
      try {
        // Los nombres de la foto del recibo: el correo dice «5 sesiones de Yoga», no ids.
        const itemLines = receiptSnapshot.items.map(it => {
          // hz:cf6cbc51:D5: el total que sirve para varias dice para cuáles: «8 clases para usar en Hatha, Vinyasa o Yin».
          if (it.unidad) {
            if (it.unlimited) return `Ilimitado en ${it.name}`
            return `${it.qty} ${it.qty === 1 ? it.unidad.slice(0, -1) : it.unidad} para usar en ${it.name}`
          }
          // D679 (N3): nunca «99999 sesiones».
          if (it.unlimited) return `Ilimitado de ${it.name}`
          return `${it.qty} ${it.qty === 1 ? 'sesión' : 'sesiones'} de ${it.name}`
        })
        const customerName = firstName || (customer as { name?: string | null }).name || 'Cliente'
        await emailService.sendCreditPackPurchaseEmail(receiptEmail, {
          customerName,
          venueName: venue?.name ?? 'tu negocio',
          venueSlug: venue?.slug ?? '',
          packName: receiptSnapshot.packName,
          itemLines,
          amountPaid: Number(amountPaid),
          currency: moneda,
          validUntilIso: purchase.expiresAt ? purchase.expiresAt.toISOString() : null,
          daysFromFirstClass: purchase.daysFromFirstClass,
          reserva: palabrasDelPaquete(tipos).reserva,
          purchaseRef: refDeCompra(purchase.id),
          // La vigencia en la zona de la sucursal, como la D3 y el celular (r2 #23).
          timeZone: venue?.timezone || DEFAULT_TIMEZONE,
          // Un solo recibo por compra aunque dos avisos de Stripe la entreguen a la vez.
          idempotencyKey: `creditpack-receipt:${purchase.id}`,
        })
      } catch (mailError) {
        logger.warn(`[CREDIT PACK EMAIL] failed for purchase ${purchase.id}: ${(mailError as Error).message}`)
      }
    }

    if (mandarWhatsApp) {
      // Sin esperarlo: no detiene el aviso de Stripe. Si falla, quedan el correo y la página del celular.
      void sendPurchaseConfirmationWhatsApp(customerPhone, {
        customerName: firstName || 'Cliente',
        venueName: venue?.name ?? 'tu negocio',
        amount: new Intl.NumberFormat('es-MX', { style: 'currency', currency: moneda }).format(Number(amountPaid)),
      }).catch(error => logger.warn(`[CREDIT PACK WHATSAPP] failed for purchase ${purchase.id}: ${(error as Error).message}`))
    }
  }

  return purchase
}

/**
 * Cuánto regresa la política al cancelar ahora (la cuenta de siempre). `tardia` = `TIME_BASED` y dentro de la ventana: con un
 * Ilimitado no quita nada, sólo anota la falta (D679). La usan la devolución y la vista previa del widget.
 */
export function porcentajeDeDevolucion(
  policy: { creditRefundMode: 'NEVER' | 'ALWAYS' | 'TIME_BASED'; creditFreeRefundHoursBefore: number; creditLateRefundPercent: number },
  startsAt: Date,
  now: Date,
): { percent: number; policyApplied: string; tardia: boolean } {
  if (policy.creditRefundMode === 'NEVER') return { percent: 0, policyApplied: 'NEVER', tardia: false }
  if (policy.creditRefundMode === 'ALWAYS') return { percent: 100, policyApplied: 'ALWAYS', tardia: false }
  const hoursUntilStart = (startsAt.getTime() - now.getTime()) / 3_600_000
  if (hoursUntilStart >= policy.creditFreeRefundHoursBefore) {
    return { percent: 100, policyApplied: `TIME_BASED:free (≥${policy.creditFreeRefundHoursBefore}h)`, tardia: false }
  }
  const percent = Math.max(0, Math.min(100, policy.creditLateRefundPercent))
  return { percent, policyApplied: `TIME_BASED:late (${percent}%)`, tardia: true }
}

/** De un canje, cuántas clases regresan con ese porcentaje, hacia abajo. D679 (regla 7): un Ilimitado regresa siempre completo. */
const cuantasRegresan = (t: { quantity: number; creditItemBalance: { unlimited: boolean } | null }, percent: number) =>
  Math.floor((Math.abs(t.quantity) * (t.creditItemBalance?.unlimited ? 100 : percent)) / 100)

export interface LoQueRegresa {
  paquete: string
  usadas: number
  regresan: number
  ilimitado: boolean
  tardia: number | null
  reembolsado: boolean
  seHabiaAcabado: boolean
  /** Hasta cuándo queda valiendo. `null`: sus días vuelven a empezar con su próxima reserva. */
  vence: Date | null
  dias: number | null
  /** Contaba desde su primera reserva, que era ésta: cancelarla la mueve. */
  cambiaDeVigencia: boolean
  compraId: string
}
/**
 * hz:39ee10e9:D9 · Lo que hará `refundCreditsForReservation`, sin escribir: paquete por paquete, cuántas clases usó la reserva y cuántas le
 * regresan. Para decirlo antes de cancelar.
 */
export async function clasesQueRegresan({
  venueId,
  reservationId,
  startsAt,
  policy,
  ahora,
}: Pick<Parameters<typeof refundCreditsForReservation>[0], 'venueId' | 'reservationId' | 'startsAt' | 'policy'> & { ahora: Date }): Promise<
  LoQueRegresa[]
> {
  const { percent, tardia } = porcentajeDeDevolucion(policy, startsAt, ahora)
  const canjes = await prisma.creditTransaction.findMany({
    where: { venueId, reservationId, type: 'REDEEM' },
    select: {
      quantity: true,
      creditItemBalance: { select: { unlimited: true } },
      creditPackPurchase: {
        select: { id: true, status: true, expiresAt: true, daysFromFirstClass: true, creditPack: { select: { name: true } } },
      },
    },
    orderBy: { createdAt: 'asc' },
    take: 100, // una reserva junta uno por clase del paquete
  })
  const renglones = new Map<string, LoQueRegresa>()
  for (const { quantity, creditItemBalance, creditPackPurchase: compra } of canjes) {
    const ilimitado = !!creditItemBalance?.unlimited
    const llave = `${compra.id}:${ilimitado}`
    const r = renglones.get(llave) ?? {
      paquete: compra.creditPack.name,
      usadas: 0,
      regresan: 0,
      ilimitado,
      // `TIME_BASED` y dentro de la ventana: con cuántas horas no se perdía.
      tardia: tardia ? policy.creditFreeRefundHoursBefore : null,
      reembolsado: compra.status === CreditPurchaseStatus.REFUNDED,
      seHabiaAcabado: compra.status === CreditPurchaseStatus.EXHAUSTED,
      vence: compra.expiresAt,
      dias: compra.daysFromFirstClass,
      cambiaDeVigencia: false,
      compraId: compra.id,
    }
    r.usadas += Math.abs(quantity)
    if (!r.reembolsado && creditItemBalance) r.regresan += cuantasRegresan({ quantity, creditItemBalance }, percent)
    renglones.set(llave, r)
  }
  // hz:79185340:D6: la vigencia es de la COMPRA: sólo si ya no le queda ningún uso de esta reserva se vuelve a contar, con las que le queden.
  const conUso = new Set([...renglones.values()].filter(r => r.regresan < r.usadas).map(r => r.compraId))
  const seMueven = [...renglones.values()].filter(r => r.dias !== null && !conUso.has(r.compraId))
  if (seMueven.length) {
    const [usos, venue] = await Promise.all([
      usosVivos(
        prisma,
        seMueven.map(r => r.compraId),
      ),
      prisma.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true } }),
    ])
    for (const r of seMueven) {
      const primera = usos.get(r.compraId)?.find(u => u.reservationId !== reservationId)
      const vence = primera ? vencimientoDesde(primera.hora, r.dias!, venue.timezone) : null
      r.cambiaDeVigencia = vence?.getTime() !== r.vence?.getTime()
      r.vence = vence
    }
  }
  return [...renglones.values()]
}

/**
 * Refund credits for a cancelled reservation according to the venue's policy.
 *
 * Looks up the original REDEEM transaction(s) for this reservation, computes the refund
 * portion based on policy (NEVER / ALWAYS / TIME_BASED) + how far in advance the cancel
 * happened, increments the balance, and writes a REFUND CreditTransaction so the audit
 * trail stays linkable.
 *
 * Returns `{ creditsRefunded: N, policyApplied: '...' }` for the caller to surface to the
 * customer. Does nothing if the reservation never used credits.
 *
 * `onlyIfReservationStatus` (D4): the refund is a side effect of a status change that already
 * committed (e.g. NO_SHOW). Inside the refund transaction the reservation row is locked
 * (`FOR UPDATE`) and, if it is no longer in that status (someone corrected it meanwhile), nothing
 * is written and `skipped: 'STATUS_CHANGED'` is returned. Omitted ⇒ no status check (cancellation).
 *
 * Safe to call outside a transaction — all writes run in one transaction. With `db`, everything runs in the caller's
 * transaction instead: if it fails, the caller's change rolls back too and can be retried (D13). It sums the REDEEMs without
 * subtracting earlier refunds, so a caller must make sure it runs once: the status change it shares the transaction with does.
 */
export async function refundCreditsForReservation(
  args: {
    venueId: string
    reservationId: string
    startsAt: Date
    policy: {
      creditRefundMode: 'NEVER' | 'ALWAYS' | 'TIME_BASED'
      creditFreeRefundHoursBefore: number
      creditLateRefundPercent: number
    }
    reasonPrefix?: string
    onlyIfReservationStatus?: ReservationStatus
    /** Instante con que se mide el plazo (el de la decisión de cancelar); sin él, ahora. */
    ahora?: Date
  },
  db?: Prisma.TransactionClient,
): Promise<{ creditsRefunded: number; policyApplied: string; skipped?: 'STATUS_CHANGED' }> {
  const { venueId, reservationId, startsAt, policy, reasonPrefix, onlyIfReservationStatus, ahora } = args

  // Find the original REDEEM transaction(s) for this reservation.
  // We sum their negative quantities to know how many credits were spent on it.
  // D679: con la marca de su saldo (un Ilimitado siempre regresa).
  const redeems = await (db ?? prisma).creditTransaction.findMany({
    where: { venueId, reservationId, type: 'REDEEM' },
    include: { creditItemBalance: { select: { unlimited: true } } },
  })

  if (redeems.length === 0) return { creditsRefunded: 0, policyApplied: 'no-credits-used' }

  const totalSpent = redeems.reduce((sum, t) => sum + Math.abs(t.quantity), 0)
  if (totalSpent <= 0) return { creditsRefunded: 0, policyApplied: 'no-credits-used' }

  // Compute refund amount based on policy
  const { percent: refundPercent, policyApplied, tardia } = porcentajeDeDevolucion(policy, startsAt, ahora ?? new Date())
  const esIlimitado = (t: (typeof redeems)[number]) => t.creditItemBalance?.unlimited === true
  // D687: el % tardío es de los paquetes normales; un Ilimitado regresa completo, así que su razón no lo enseña (decía «(0%)»).
  const politicaDelPase = tardia ? 'TIME_BASED:late' : policyApplied

  if (refundPercent === 0 && !redeems.some(esIlimitado)) {
    logger.info(`💸 [CREDIT REFUND] No refund per policy (${policyApplied}) — reservation=${reservationId} spent=${totalSpent}`)
    return { creditsRefunded: 0, policyApplied }
  }

  // Refund proportionally per redeem transaction (rounded down — never refund more than spent).
  // For a single REDEEM with quantity=-3 and refundPercent=50 → refund 1 (floor of 1.5).
  let totalRefunded = 0
  const aplicar = async (conexion: Prisma.TransactionClient) => {
    if (onlyIfReservationStatus) {
      // Same row lock any status change takes: a correction either committed before (we see it) or waits for us.
      const rows = await conexion.$queryRaw<{ status: ReservationStatus }[]>`
        SELECT status FROM "Reservation" WHERE id = ${reservationId} AND "venueId" = ${venueId} FOR UPDATE`
      if (rows[0]?.status !== onlyIfReservationStatus) return true
    }
    // hz:433063d4:D18: las compras se releen bajo candado: si el paquete se devolvió mientras esta cancelación esperaba, su clase ya no
    // regresa. Una compra agotada sí la recibe y se reactiva, como siempre.
    const compras = await bloquearSaldosYComprasPorId(
      conexion,
      redeems.flatMap(t => t.creditItemBalanceId ?? []),
    )
    const devueltas = new Set(compras.filter(c => c.status === CreditPurchaseStatus.REFUNDED).map(c => c.id))
    for (const tx of redeems) {
      // D679 (regla 7): un Ilimitado regresa siempre completo; si fue en la ventana tardía, la falta queda anotada en el reason.
      const ilimitado = esIlimitado(tx)
      // Codex código r1 #7: una compra que ya se reembolsó está anulada; devolverle una clase sería un crédito que no se puede usar. Del
      // pase y, desde hz:433063d4:D18, de cualquier paquete: lo devuelto nunca vuelve a tener clases.
      // Codex código r2 #7b: la cancelación tardía de un Ilimitado SÍ se anota (un movimiento de 0 con la marca), para el conteo de faltas.
      if (devueltas.has(tx.creditPackPurchaseId)) {
        if (ilimitado && tardia && tx.creditItemBalanceId) {
          await conexion.creditTransaction.create({
            data: {
              venueId,
              customerId: tx.customerId,
              creditPackPurchaseId: tx.creditPackPurchaseId,
              creditItemBalanceId: tx.creditItemBalanceId,
              type: 'REFUND',
              quantity: 0,
              reservationId,
              reason: `${reasonPrefix ?? 'Cancellation refund'} — policy: ${politicaDelPase} (compra reembolsada, sin devolución) · ${UNLIMITED_LATE_CANCEL_MARK}`,
            },
          })
        }
        continue
      }
      const refundQty = cuantasRegresan(tx, refundPercent)
      if (refundQty <= 0) continue
      if (!tx.creditItemBalanceId) continue

      await conexion.creditItemBalance.update({
        where: { id: tx.creditItemBalanceId },
        data: { remainingQuantity: { increment: refundQty } },
      })
      await conexion.creditTransaction.create({
        data: {
          venueId,
          customerId: tx.customerId,
          creditPackPurchaseId: tx.creditPackPurchaseId,
          creditItemBalanceId: tx.creditItemBalanceId,
          type: 'REFUND',
          quantity: refundQty,
          reservationId,
          reason: `${reasonPrefix ?? 'Cancellation refund'} — policy: ${ilimitado ? politicaDelPase : policyApplied}${ilimitado && tardia ? ` · ${UNLIMITED_LATE_CANCEL_MARK}` : ''}`,
        },
      })
      // If the purchase was marked EXHAUSTED but now has balance again, restore ACTIVE.
      await conexion.creditPackPurchase.updateMany({
        where: { id: tx.creditPackPurchaseId, status: CreditPurchaseStatus.EXHAUSTED },
        data: { status: CreditPurchaseStatus.ACTIVE },
      })
      totalRefunded += refundQty
    }
    // hz:79185340:D6: con la clase ya regresada, la vigencia desde la primera clase vuelve a contar sus usos (las devueltas se saltan).
    await recalcularVigencia(conexion, [...new Set(redeems.map(t => t.creditPackPurchaseId))])
    return false
  }
  const statusChanged = db ? await aplicar(db) : await prisma.$transaction(aplicar)

  if (statusChanged) {
    logger.info(
      `💸 [CREDIT REFUND] Skipped — reservation=${reservationId} is no longer ${onlyIfReservationStatus} (corrected before the refund ran)`,
    )
    return { creditsRefunded: 0, policyApplied, skipped: 'STATUS_CHANGED' }
  }

  logger.info(`💸 [CREDIT REFUND] reservation=${reservationId} refunded=${totalRefunded}/${totalSpent} policy=${policyApplied}`)
  return { creditsRefunded: totalRefunded, policyApplied }
}

// ==========================================
// HELPERS
// ==========================================

// 🔴 Toma de cuentas (auditoría de seguridad 2026-10-01): un pago de invitado NO prueba que el correo y el teléfono sean de quien
// paga. Antes se le rellenaba al cliente el contacto que le faltara: con el teléfono de la víctima y su propio correo, el
// comprador le pegaba ese correo a la ficha y luego entraba con código a la cuenta de la víctima. Ahora la compra cae en la ficha
// que ya tenga el teléfono o, si no hay, el correo (`findGuestCustomer`); una ficha nueva nace con UNA sola llave, y nunca se le
// agrega la otra a nadie. El correo del pago sigue sirviendo para Stripe y el recibo.
async function findOrCreateCustomer(venueId: string, email?: string, phone?: string) {
  if (!email && !phone) {
    throw new BadRequestError('Se requiere email o teléfono del cliente')
  }
  const existente = await findGuestCustomer(venueId, email, phone)
  return (
    existente ??
    withDeadlockRetry(tx => tx.customer.create({ data: { venueId, ...(phone ? { phone } : { email: email! }) } }), {
      etiqueta: 'findOrCreateCustomer',
    })
  )
}

/**
 * El cliente de una compra de invitado: el del teléfono (aunque esté guardado con otro formato) y, si nadie lo tiene, el del
 * correo — un teléfono nuevo o con error no deja la compra pagada en una ficha que nadie puede abrir. Nunca se le pega el otro
 * contacto a nadie.
 */
async function findGuestCustomer(venueId: string, email?: string, phone?: string) {
  if (phone) {
    const exacto = await prisma.customer.findUnique({ where: { venueId_phone: { venueId, phone } } })
    if (exacto) return exacto
    const id = await findCustomerIdByPhone(prisma, venueId, phone)
    if (id) return prisma.customer.findUnique({ where: { id } })
  }
  return email ? prisma.customer.findUnique({ where: { venueId_email: { venueId, email } } }) : null
}
