/**
 * hz:a71fa74a:D7 y hz:0f02ba7c:D5 — El mismo envío otra vez: a la clienta se le perdió la respuesta de su reserva y volvió a tocar con el
 * MISMO número. Recibe la reserva que ya quedó y, si se paga en línea, la MISMA liga: sin otra reserva, otro canje ni otro aviso.
 * El número son 24 caracteres al azar que sólo conoce esa página.
 */
import { randomUUID } from 'crypto'
import { Prisma, type Reservation, type ReservationCheckout, type ReservationStatus } from '@prisma/client'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import prisma from '@/utils/prismaClient'
import { minutosParaPagarElAnticipo } from '@/services/dashboard/reservation.dashboard.service'
import { depositoParaLaClienta } from '@/services/payments/cobroDelDeposito'
import { resolveChargeableStripeMerchant } from '@/services/payments/ecommerceCapability'
import { estadoDeLaLiga } from './anticipoDelPersonal.service'
import { llaveDelApartado, marcaDelEnvio } from './appointmentSlotHold.service'
import { leerLigaDeLaCita } from './citaPagada.service'
import { citaSePaga, pedirLigaDeLaCita } from './citaPorPagar.service'
import { bloqueDeJson, solicitudDeJson } from './citaPorPagar.tipos'
import { soltarClaseSinLiga } from './claseSinLiga'
import { anticipoVencido, noSePudoAbrir, pedirLiga, type ComercioDeLaLiga } from './ligaDePago'
import { bookingPublicUrl, buildReservationCheckoutReturnUrls } from './reservationReturnUrl'
import type { ModifierSelectionInput } from './resolveModifierSelections'
import { normalizeBookedProductIds, reservationBookedProductIds } from './resolveAppointmentWindow'
import type { CobroAceptado } from './saldoEnLaCita'

type NegocioDeLaReserva = { id: string; slug: string; name: string; website: string | null }

export interface EnvioConNumero {
  venue: NegocioDeLaReserva
  numero: string
  body: {
    startsAt: string | Date
    classSessionId?: string
    spotIds?: string[]
    productId?: string
    productIds?: string[]
    partySize?: number
    staffId?: string
    modifierSelections?: ModifierSelectionInput[]
    aPagarHoyEsperado?: number
    aPagarEnLaCitaEsperado?: number
    successUrl?: string
    cancelUrl?: string
  }
  conCreditos: boolean
}

/**
 * hz:cf6cbc51:D1 r6 #1 y r8 #1: la liga vale mientras la reserva siga viva (RECEPCIÓN pudo confirmarla o registrar su llegada mientras
 * Stripe contestaba) y su anticipo esté por pagar.
 */
export const VIVA: ReservationStatus[] = ['PENDING', 'CONFIRMED', 'CHECKED_IN']

/** Stripe rechaza una liga que vence a menos de 30 min de crearla. */
const MINIMO_DE_STRIPE_MS = 30 * 60_000

const horarioTomado = () => new ConflictError('Este horario ya no está disponible. Por favor elige otro horario.')

const venceLaLiga = (r: Pick<Reservation, 'depositExpiresAt'>) =>
  r.depositExpiresAt ?? new Date(Date.now() + minutosParaPagarElAnticipo({}) * 60_000)

/**
 * La liga de una reserva ya guardada, instalada sólo si sigue por pagar y sin otra. `null` = no entró. Una clase sin liga se suelta
 * (hz:0e9fdf20:D3): no tiene plazo que la suelte sola.
 */
export function pedirLigaDeLaReserva(a: {
  reserva: Pick<
    Reservation,
    'id' | 'venueId' | 'classSessionId' | 'confirmationCode' | 'cancelSecret' | 'depositAmount' | 'depositExpiresAt' | 'guestEmail'
  >
  venue: NegocioDeLaReserva
  comercio: ComercioDeLaLiga
  body: Pick<EnvioConNumero['body'], 'successUrl' | 'cancelUrl'>
  llave: string
}): Promise<string | null> {
  const { id, venueId, classSessionId, confirmationCode, cancelSecret, depositAmount, guestEmail } = a.reserva
  const checkoutUrl = pedirLiga({
    comercio: a.comercio,
    importe: depositAmount!,
    // Sin un sitio reconocido vuelve a la página pública (book.avoqado.io/{slug}); FRONTEND_URL es el panel, que la clienta no conoce.
    regreso: buildReservationCheckoutReturnUrls({
      bookingPublicUrl: bookingPublicUrl(),
      venueSlug: a.venue.slug,
      venueWebsite: a.venue.website,
      requestedSuccessUrl: a.body.successUrl,
      requestedCancelUrl: a.body.cancelUrl,
      reservationId: id,
      cancelSecret,
    }),
    vence: venceLaLiga(a.reserva),
    correo: guestEmail,
    metadata: {
      type: classSessionId ? 'class_reservation' : 'reservation_deposit',
      reservationId: id,
      venueId,
      confirmationCode,
    },
    descripcion: `Reserva ${a.venue.name}`,
    llave: a.llave,
    // Con su comercio: la devolución y la conciliación van siempre por la misma cuenta. La misma llave da la misma sesión: si la tarea de
    // conciliación ya la instaló, ésta también pasa.
    instalar: async liga => {
      const { count } = await prisma.reservation.updateMany({
        where: {
          id,
          venueId,
          status: { in: VIVA },
          depositStatus: 'PENDING',
          depositRequestedAt: null,
          OR: [{ checkoutSessionId: null }, { checkoutSessionId: liga.checkoutSessionId }],
        },
        data: liga,
      })
      return count === 1
    },
  })
  if (!classSessionId) return checkoutUrl
  return checkoutUrl.catch(async error => {
    if (!(await soltarClaseSinLiga({ id, venueId, classSessionId }))) throw error
    // Un 400 y no un 5xx: la página toma el 5xx como «quizá sí quedó» y aquí se sabe que no.
    throw new BadRequestError(
      'No pudimos abrir el pago, así que tu lugar no quedó apartado. Inténtalo otra vez.',
      'CLASS_PAYMENT_UNAVAILABLE',
    )
  })
}

/** Con qué hacer otra liga. Sin tiempo, o si el negocio ya no cobra en línea, no hay: elige otra vez. */
async function comercioParaOtraLiga(venueId: string, vence: Date) {
  if (vence.getTime() - Date.now() < MINIMO_DE_STRIPE_MS) throw anticipoVencido()
  const comercio = await resolveChargeableStripeMerchant(venueId)
  if (!comercio) throw horarioTomado()
  return comercio
}

/** Lo que pidió el primer envío. Con otra cosa no es el mismo: no se le entrega una liga que cobra lo que ya no eligió. */
interface PedidoGuardado {
  /** Lo que eligió, en texto: productos, extras y personas; en una clase, sus lugares. */
  elegido: string
  /** En una clase no se guarda. */
  staffId?: string | null
  importe: Prisma.Decimal
  /** De una cita: ahí quedó lo que pagaría al llegar. */
  cobroAceptado: unknown
}
const junta = (partes: string[]) => [...partes].sort().join()
type Extras = Array<{ productId: string; modifierId: string | null; quantity?: number }>
const loElegido = (productIds: string[], partySize: number, extras: Extras) =>
  [junta(productIds), partySize, junta(extras.map(x => `${x.productId}:${x.modifierId}:${x.quantity ?? 1}`))].join('|')
const losLugares = (spotIds: string[], partySize: number) => `${spotIds.length || partySize}|${junta(spotIds)}`

function exigirElMismoPedido({ body, conCreditos }: EnvioConNumero, guardado: PedidoGuardado) {
  const { productIds } = normalizeBookedProductIds({ productId: body.productId, productIds: body.productIds })
  const partySize = body.partySize ?? 1
  const elegido = body.classSessionId
    ? losLugares(body.spotIds ?? [], partySize)
    : loElegido(productIds, partySize, body.modifierSelections ?? [])
  const otro = (visto: unknown, suyo?: Prisma.Decimal | string) =>
    typeof visto === 'number' && suyo !== undefined && !new Prisma.Decimal(visto).toDecimalPlaces(2).equals(suyo)
  const esElMismo =
    !conCreditos &&
    elegido === guardado.elegido &&
    // Sin elegir profesionista, el SERVIDOR asignó una: eso no es otro pedido.
    (!!body.classSessionId || !body.staffId || body.staffId === guardado.staffId) &&
    !otro(body.aPagarHoyEsperado, guardado.importe) &&
    !otro(body.aPagarEnLaCitaEsperado, (guardado.cobroAceptado as CobroAceptado | null)?.enLaCita)
  if (!esElMismo) throw horarioTomado()
}

const DE_LA_REPETIDA = {
  creditTransactions: { where: { type: 'REDEEM' }, select: { quantity: true } },
  modifiers: { select: { productId: true, modifierId: true, quantity: true } },
} satisfies Prisma.ReservationInclude

/** La misma respuesta que recibió (o perdió) el primer envío. */
function respuestaRepetida(
  r: Pick<
    Prisma.ReservationGetPayload<{ include: typeof DE_LA_REPETIDA }>,
    | 'confirmationCode'
    | 'cancelSecret'
    | 'startsAt'
    | 'endsAt'
    | 'status'
    | 'depositStatus'
    | 'depositRequestedAt'
    | 'depositAmount'
    | 'cobroAceptado'
    | 'classSessionId'
    | 'creditTransactions'
  >,
  checkoutUrl: string | null,
) {
  // hz:0e9fdf20:D1: el anticipo que después le pidió el personal no es de este envío.
  const guardado = r.depositRequestedAt ? null : r.depositAmount
  // La primera respuesta de una clase dice su importe como número y no trae `cobro`.
  const suyo = guardado && r.classSessionId ? Number(guardado) : guardado
  const enLinea = suyo !== null && (checkoutUrl !== null || r.depositStatus === 'PAID')
  const debeEnElLocal = suyo !== null && r.depositStatus === null
  const aceptado = r.classSessionId ? null : (r.cobroAceptado as unknown as CobroAceptado | null)
  return {
    confirmationCode: r.confirmationCode,
    cancelSecret: r.cancelSecret,
    startsAt: r.startsAt,
    endsAt: r.endsAt,
    status: r.status,
    depositRequired: checkoutUrl !== null,
    depositAmount: enLinea || debeEnElLocal ? suyo : null,
    creditRedeemed: r.creditTransactions.length > 0,
    creditsUsed: -r.creditTransactions.reduce((suma, t) => suma + t.quantity, 0) || 0,
    checkoutUrl,
    owesAtVenue: debeEnElLocal,
    ...(aceptado
      ? {
          cobro: {
            aPagarHoy: Number(aceptado.hoy),
            aPagarEnLaCita: Number(aceptado.enLaCita),
            total: Number(aceptado.total),
            precioVariable: aceptado.precioVariable,
            forma: enLinea ? 'EN_LINEA' : debeEnElLocal ? 'EN_EL_LOCAL' : 'SIN_COBRO',
          },
        }
      : {}),
  }
}

/**
 * La reserva que ya guardó este número, o `null` si todavía no hay. Con otra hora o ya cancelada no es la misma: 409, y elige de nuevo.
 * Por pagar, entrega su liga; si se quedó sin ella (Stripe falló, o el primer envío todavía la espera), pide una y gana la que se
 * instale primero: la otra vuelta entrega ésa.
 */
export async function reservaDeEseNumero(e: EnvioConNumero, vuelta = 1): Promise<ReturnType<typeof respuestaRepetida> | null> {
  const { venue, numero, body } = e
  let r = await prisma.reservation.findUnique({
    where: { idempotencyKey: llaveDelApartado(venue.id, numero) },
    include: DE_LA_REPETIDA,
  })
  if (!r) {
    const porPagar = await prisma.reservationCheckout.findFirst({ where: { id: numero, venueId: venue.id } })
    if (porPagar && porPagar.status !== 'CREADA') return citaPorPagarDeEseNumero(e, porPagar, vuelta)
    // Ya pagada, la cita nació con el id que le tenía apartado.
    r =
      porPagar &&
      (await prisma.reservation.findFirst({ where: { id: porPagar.reservationId, venueId: venue.id }, include: DE_LA_REPETIDA }))
  }
  if (!r) return null
  // Una clase se reconoce por su sesión: si el estudio le movió la hora, sigue siendo la suya.
  const esLaMisma = r.classSessionId
    ? r.classSessionId === body.classSessionId
    : !body.classSessionId && r.startsAt.getTime() === new Date(body.startsAt).getTime()
  if (!esLaMisma) throw horarioTomado()
  if (r.status === 'CANCELLED' || r.status === 'NO_SHOW')
    throw r.status === 'CANCELLED' && depositoParaLaClienta(r) === 'EXPIRED' ? anticipoVencido() : horarioTomado()

  const esperaPagoEnLinea = r.depositStatus === 'PENDING' && !r.depositRequestedAt && VIVA.includes(r.status)
  if (!esperaPagoEnLinea) return respuestaRepetida(r, null)
  exigirElMismoPedido(e, {
    elegido: r.classSessionId ? losLugares(r.spotIds, r.partySize) : loElegido(reservationBookedProductIds(r), r.partySize, r.modifiers),
    staffId: r.assignedStaffId,
    importe: r.depositAmount!,
    cobroAceptado: r.cobroAceptado,
  })

  const yaTermino = () => r.endsAt <= new Date()
  if (r.checkoutSessionId) {
    const liga = await estadoDeLaLiga(r, r.checkoutSessionId)
    // Ya pagada: `estadoDeLaLiga` la registró; se vuelve a leer la reserva.
    if (liga?.pagado && vuelta === 1) return reservaDeEseNumero(e, 2)
    if (liga?.status === 'EXPIRED' || (liga?.status === 'PENDING' && yaTermino())) throw anticipoVencido()
    if (liga?.status === 'PENDING' && liga.url) return respuestaRepetida(r, liga.url)
    // Sin saber cómo va la guardada no se hace otra: podrían quedar dos que se pueden pagar.
    throw noSePudoAbrir()
  }

  if (yaTermino()) throw anticipoVencido()
  const comercio = await comercioParaOtraLiga(venue.id, venceLaLiga(r))
  const llave = `reservation:${r.id}:repetida:${randomUUID()}`
  const checkoutUrl = await pedirLigaDeLaReserva({ reserva: r, venue, comercio, body, llave })
  if (checkoutUrl) return respuestaRepetida(r, checkoutUrl)
  if (vuelta > 1) throw noSePudoAbrir()
  return reservaDeEseNumero(e, 2)
}

type DeSuFicha = Pick<
  Reservation,
  | 'id'
  | 'venueId'
  | 'endsAt'
  | 'status'
  | 'depositStatus'
  | 'depositRequestedAt'
  | 'checkoutSessionId'
  | 'ecommerceMerchantId'
  | 'idempotencyKey'
>

/**
 * ¿«Tu Reservación» ofrece pagar esta reservada en línea? Mientras espere su pago, tenga su página y no haya terminado. Si RECEPCIÓN la confirmó o registró
 * su llegada, no (hz:0f02ba7c:D7): lo que falte se arregla en el negocio.
 */
export const sePagaDesdeSuFicha = (r: DeSuFicha) =>
  r.status === 'PENDING' && r.depositStatus === 'PENDING' && !r.depositRequestedAt && r.checkoutSessionId !== null && r.endsAt > new Date()

/**
 * «Pagar» en esa ficha: la MISMA página de pago con que nació, desde cualquier aparato. Nunca hace otra. `envio` es la marca con que
 * regresa, para que el navegador reconozca su vuelta.
 */
export async function paginaDePagoDeSuFicha(
  de: { reservation: DeSuFicha } | { citaPorPagar: ReservationCheckout },
): Promise<{ checkoutUrl: string; envio: string | null } | { paid: true }> {
  const vencida = () =>
    new ConflictError('Se terminó el tiempo para pagar esta reserva. Si todavía la quieres, reserva otra vez.', 'DEPOSIT_NOT_PAYABLE')
  if ('citaPorPagar' in de) {
    const c = de.citaPorPagar
    if (!citaSePaga(c)) throw vencida()
    const liga = await leerLigaDeLaCita(c.id, 5_000)
    if (liga === 'VENCIDA') throw vencida()
    if (typeof liga === 'string') throw noSePudoAbrir()
    if (!('url' in liga)) return { paid: true }
    if (!liga.url) throw noSePudoAbrir()
    return { checkoutUrl: liga.url, envio: marcaDelEnvio(llaveDelApartado(c.venueId, c.id)) }
  }
  const r = de.reservation
  const liga = await estadoDeLaLiga(r, r.checkoutSessionId!)
  if (liga?.pagado) return { paid: true }
  if (liga?.status === 'EXPIRED') throw vencida()
  if (liga?.status !== 'PENDING' || !liga.url) throw noSePudoAbrir()
  return { checkoutUrl: liga.url, envio: marcaDelEnvio(r.idempotencyKey) }
}

/** Lo mismo con una cita que todavía no nace: sólo existe su cita por pagar (hz:ea4f509b:D7). */
async function citaPorPagarDeEseNumero(e: EnvioConNumero, c: ReservationCheckout, vuelta: number) {
  const { venue, body } = e
  const { data, contexto } = solicitudDeJson(c.solicitud)
  if (body.classSessionId || data.startsAt.getTime() !== new Date(body.startsAt).getTime()) throw horarioTomado()
  if (c.status !== 'ESPERANDO_PAGO') throw c.status === 'VENCIDA' ? anticipoVencido() : horarioTomado()
  const { productIds } = normalizeBookedProductIds({ productId: data.productId, productIds: data.productIds })
  exigirElMismoPedido(e, {
    elegido: loElegido(productIds, data.partySize ?? 1, data.modifierSelections ?? []),
    staffId: data.assignedStaffId,
    importe: c.depositAmount,
    cobroAceptado: contexto.cobroAceptado,
  })
  const conSuLiga = (checkoutUrl: string) =>
    respuestaRepetida(
      {
        confirmationCode: c.confirmationCode,
        cancelSecret: c.cancelSecret,
        startsAt: data.startsAt,
        endsAt: new Date(bloqueDeJson(c.bloqueAceptado).finalEndsAt),
        status: 'PENDING',
        depositStatus: 'PENDING',
        depositRequestedAt: null,
        depositAmount: c.depositAmount,
        cobroAceptado: contexto.cobroAceptado as Prisma.JsonValue,
        classSessionId: null,
        creditTransactions: [],
      },
      checkoutUrl,
    )

  const yaTermino = () => new Date(bloqueDeJson(c.bloqueAceptado).finalEndsAt) <= new Date()
  if (c.checkoutSessionId) {
    const liga = await leerLigaDeLaCita(c.id, 5_000)
    if (liga === 'VENCIDA' || (typeof liga === 'object' && 'url' in liga && yaTermino())) throw anticipoVencido()
    if (typeof liga === 'object' && 'url' in liga && liga.url) return conSuLiga(liga.url)
    // Pagada: la crea el aviso de Stripe (o su tarea), que tarda más que esta petición; en un momento ya está. Sin respuesta, no se sabe.
    throw noSePudoAbrir()
  }

  if (yaTermino()) throw anticipoVencido()
  const comercio = await comercioParaOtraLiga(venue.id, c.expiresAt)
  const checkoutUrl = await pedirLigaDeLaCita({
    checkout: c,
    venue,
    comercio,
    correo: data.guestEmail,
    requestedSuccessUrl: body.successUrl,
    requestedCancelUrl: body.cancelUrl,
    descripcion: `Reserva ${venue.name}`,
    llave: `reservation-checkout:${c.id}:repetida:${randomUUID()}`,
  })
  if (checkoutUrl) return conSuLiga(checkoutUrl)
  if (vuelta > 1) throw noSePudoAbrir()
  return reservaDeEseNumero(e, 2)
}
