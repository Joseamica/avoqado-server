/**
 * Precios de Stripe de una versión de la oferta (B1, Task 5).
 *
 * Crea o recupera el precio de UNA ranura (plan × periodicidad). No escribe en la base: quien llama guarda el
 * `priceId` y el `intento`. Nunca se llama bajo `plan-offer-publish` (ninguna llamada a Stripe ocurre con ese candado).
 */
import type Stripe from 'stripe'
import { stripe } from '@/services/stripe.service'
import { BRUTO_MAXIMO_CENTS, BRUTO_MINIMO_CENTS } from './planOffer'
import type { Periodicidad } from './planOffer'

/**
 * Planes libres (A5): una ranura es `<id del plan>:<periodicidad>`. La de hoy (`Ranura`, Pro o Premium) es un caso de ésta; un plan
 * nuevo (`BASICO_2:annual`) entra igual. Su llave lleva el id en minúsculas: un id sólo trae mayúsculas, dígitos y `_`, así que
 * dos ranuras nunca comparten llave.
 */
export type RanuraDePlan = `${string}:${Periodicidad}`

const OPCIONES_DE_STRIPE = { timeout: 15_000, maxNetworkRetries: 0 }

export type MotivoDePreparacion = 'INCIERTO' | 'RECHAZADO' | 'NO_COINCIDE' | 'DUPLICADO'

export class ErrorDePreparacion extends Error {
  motivo: MotivoDePreparacion
  ranura: RanuraDePlan
  stripeCode?: string
  constructor(motivo: MotivoDePreparacion, ranura: RanuraDePlan, message: string, stripeCode?: string, cause?: unknown) {
    super(message)
    // El objetivo es es2020 (sin `ErrorOptions`): la causa va no enumerable, como `new Error(msg, { cause })`.
    if (cause !== undefined) Object.defineProperty(this, 'cause', { value: cause, enumerable: false, writable: true, configurable: true })
    this.name = 'ErrorDePreparacion'
    this.motivo = motivo
    this.ranura = ranura
    this.stripeCode = stripeCode
  }
}

function partes(ranura: RanuraDePlan): { tier: string; interval: Periodicidad } {
  const corte = ranura.lastIndexOf(':')
  return { tier: ranura.slice(0, corte), interval: ranura.slice(corte + 1) as Periodicidad }
}

export function llaveDeBusqueda(versionId: string, ranura: RanuraDePlan): string {
  const { tier, interval } = partes(ranura)
  return `po_${versionId}_${tier.toLowerCase()}_${interval}`
}

export function llaveDeIdempotencia(versionId: string, ranura: RanuraDePlan, intento: number): string {
  const { tier, interval } = partes(ranura)
  return `plan-offer-price:${versionId}:${tier}:${interval}:${intento}`
}

function statusDe(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const s = (error as { statusCode?: unknown }).statusCode
  return typeof s === 'number' ? s : undefined
}

/** Lo desconocido es incierto: sólo un 4xx conocido es un rechazo definitivo. */
export function clasificarErrorDeStripe(error: unknown): 'INCIERTO' | 'DEFINITIVO' {
  const status = statusDe(error)
  if (status === undefined) return 'INCIERTO'
  return [400, 401, 402, 403, 404].includes(status) ? 'DEFINITIVO' : 'INCIERTO'
}

function intervaloDeStripe(interval: Periodicidad): 'month' | 'year' {
  return interval === 'monthly' ? 'month' : 'year'
}

function deErrorDeCreacion(error: unknown, ranura: RanuraDePlan): ErrorDePreparacion {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
  const stripeCode = typeof code === 'string' ? code : undefined
  const motivo = clasificarErrorDeStripe(error) === 'DEFINITIVO' ? 'RECHAZADO' : 'INCIERTO'
  return new ErrorDePreparacion(
    motivo,
    ranura,
    `Stripe ${motivo === 'RECHAZADO' ? 'rechazó' : 'no confirmó'} el precio de ${ranura}.`,
    stripeCode,
    error,
  )
}

const productoDe = (price: Stripe.Price) => (typeof price.product === 'string' ? price.product : price.product?.id)

/** `productId: null` (un plan nuevo, A6): el producto lo creó Stripe con el precio; cualquiera sirve mientras exista. */
function validar(price: Stripe.Price, a: { versionId: string; ranura: RanuraDePlan; grossCents: number; productId: string | null }): void {
  const { tier, interval } = partes(a.ranura)
  const producto = productoDe(price)
  const md = price.metadata ?? {}
  const ok =
    price.active === true &&
    price.unit_amount === a.grossCents &&
    price.currency === 'mxn' &&
    price.tax_behavior === 'inclusive' &&
    price.recurring?.interval === intervaloDeStripe(interval) &&
    price.recurring?.interval_count === 1 &&
    (a.productId === null ? typeof producto === 'string' && producto.length > 0 : producto === a.productId) &&
    price.lookup_key === llaveDeBusqueda(a.versionId, a.ranura) &&
    md.kind === 'PLAN_OFFER_PRICE' &&
    md.planOfferVersionId === a.versionId &&
    md.tier === tier &&
    md.interval === interval
  if (!ok) throw new ErrorDePreparacion('NO_COINCIDE', a.ranura, `El precio de Stripe de ${a.ranura} no coincide con la versión.`)
}

/**
 * El precio de UNA ranura. `productId`: el producto del plan (Pro y Premium, o el de otra ranura del mismo plan). Planes libres (A6):
 * un plan nuevo sin producto todavía pasa `productId: null` y `productoNuevo`, y Stripe crea el producto junto con su primer precio
 * (`product_data`, en la MISMA llamada idempotente: un reintento no deja un producto huérfano); la otra ranura del plan lo lee con
 * `productoDelPrecio`.
 */
export async function asegurarPrecioDeLaRanura(args: {
  versionId: string
  ranura: RanuraDePlan
  grossCents: number
  productId: string | null
  productoNuevo?: { name: string; planId: string }
  intento: number
}): Promise<{ priceId: string }> {
  const { versionId, ranura, grossCents, productId, productoNuevo, intento } = args
  const { tier, interval } = partes(ranura)
  const lookupKey = llaveDeBusqueda(versionId, ranura)

  let found: Stripe.ApiList<Stripe.Price>
  try {
    found = await stripe.prices.list({ lookup_keys: [lookupKey], limit: 2 }, OPCIONES_DE_STRIPE)
  } catch (error) {
    // Una búsqueda fallida siempre es incierta: la llave de idempotencia aún no se usó.
    const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined
    throw new ErrorDePreparacion(
      'INCIERTO',
      ranura,
      `Stripe no respondió la búsqueda del precio de ${ranura}; reintenta.`,
      typeof code === 'string' ? code : undefined,
      error,
    )
  }
  if (found.has_more || found.data.length > 1) {
    throw new ErrorDePreparacion('DUPLICADO', ranura, `Hay más de un precio con la llave ${lookupKey}.`)
  }

  let price: Stripe.Price | undefined = found.data[0]
  if (!price) {
    if (!Number.isInteger(grossCents) || grossCents < BRUTO_MINIMO_CENTS || grossCents > BRUTO_MAXIMO_CENTS) {
      throw new Error(`grossCents fuera de rango para ${ranura}: ${grossCents}`)
    }
    if (!productId && !productoNuevo) throw new Error(`productId vacío para ${ranura}`)
    try {
      price = await stripe.prices.create(
        {
          ...(productId
            ? { product: productId }
            : { product_data: { name: productoNuevo!.name, metadata: { kind: 'PLAN_OFFER_PRODUCT', planId: productoNuevo!.planId } } }),
          lookup_key: lookupKey,
          currency: 'mxn',
          unit_amount: grossCents,
          tax_behavior: 'inclusive',
          recurring: { interval: intervaloDeStripe(interval), interval_count: 1 },
          metadata: { kind: 'PLAN_OFFER_PRICE', planOfferVersionId: versionId, tier, interval },
        },
        { ...OPCIONES_DE_STRIPE, idempotencyKey: llaveDeIdempotencia(versionId, ranura, intento) },
      )
    } catch (error) {
      throw deErrorDeCreacion(error, ranura)
    }
  }
  validar(price, { versionId, ranura, grossCents, productId })
  return { priceId: price.id }
}

/** El producto de un precio ya creado (para que otra ranura del mismo plan use el mismo). Un fallo de Stripe es incierto. */
export async function productoDelPrecio(priceId: string, ranura: RanuraDePlan): Promise<string> {
  try {
    const price = await stripe.prices.retrieve(priceId, {}, OPCIONES_DE_STRIPE)
    const producto = productoDe(price)
    if (producto) return producto
  } catch (error) {
    throw new ErrorDePreparacion(
      'INCIERTO',
      ranura,
      `Stripe no respondió el producto del precio de ${ranura}; reintenta.`,
      undefined,
      error,
    )
  }
  throw new ErrorDePreparacion('NO_COINCIDE', ranura, `El precio de Stripe de ${ranura} no trae producto.`)
}
