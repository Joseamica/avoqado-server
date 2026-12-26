interface ReservationReturnUrlOptions {
  venueWebsite?: string | null
  nodeEnv?: string
}

const LOCAL_DEVELOPMENT_HOSTNAMES = new Set(['localhost', '127.0.0.1'])
const STRIPE_CHECKOUT_SESSION_PLACEHOLDER = '{CHECKOUT_SESSION_ID}'

/** `www.negocio.com` y `negocio.com` son el mismo sitio. Sólo un `www.`, y ningún otro subdominio. */
const sinWww = (hostname: string) => hostname.replace(/^www\./, '')

/** El dominio del «Sitio web» como lo tecleó el negocio, con o sin `https://` (hz:0f02ba7c:D8). Un correo no es un sitio. */
function hostnameFromWebsite(website?: string | null): string | null {
  const texto = website?.trim()
  if (!texto) return null

  try {
    const url = new URL(/^https?:/i.test(texto) ? texto : `https://${texto}`)
    return url.username ? null : sinWww(url.hostname.toLowerCase())
  } catch {
    return null
  }
}

/**
 * Return a caller-provided booking redirect only when it belongs to an origin
 * controlled by Avoqado or the venue. Invalid input is intentionally ignored:
 * a malformed widget override must not turn a valid reservation into a 400.
 */
export function sanitizeReservationReturnUrl(candidate: unknown, options: ReservationReturnUrlOptions = {}): string | undefined {
  if (typeof candidate !== 'string' || candidate.length === 0) return undefined

  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return undefined
  }

  if (parsed.username || parsed.password) return undefined

  const hostname = parsed.hostname.toLowerCase()
  const isLocalDevelopmentHost = LOCAL_DEVELOPMENT_HOSTNAMES.has(hostname)
  if (isLocalDevelopmentHost) {
    const isDevelopment = (options.nodeEnv ?? process.env.NODE_ENV) === 'development'
    if (!isDevelopment || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return undefined
    return candidate
  }

  if (parsed.protocol !== 'https:') return undefined

  const isAvoqadoHostname = hostname === 'avoqado.io' || hostname.endsWith('.avoqado.io')
  const venueHostname = hostnameFromWebsite(options.venueWebsite)
  if (!isAvoqadoHostname && sinWww(hostname) !== venueHostname) return undefined

  return candidate
}

/** Add or overwrite server-owned return parameters without string concatenation. */
export function buildReservationReturnUrl(baseUrl: string, params: Record<string, string>): string {
  const url = new URL(baseUrl)
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value)

  // URLSearchParams correctly escapes every value, but Stripe requires this
  // one documented template token to remain literal for post-checkout expansion.
  return url.toString().replace(encodeURIComponent(STRIPE_CHECKOUT_SESSION_PLACEHOLDER), STRIPE_CHECKOUT_SESSION_PLACEHOLDER)
}

/** La página general de reservas. Sin configurar, sólo en desarrollo y en pruebas es la local. */
export const bookingPublicUrl = () =>
  process.env.BOOKING_PUBLIC_URL ||
  (['development', 'test'].includes(process.env.NODE_ENV ?? '') ? 'http://localhost:5174' : 'https://book.avoqado.io')

interface ReservationCheckoutReturnUrlsInput extends ReservationReturnUrlOptions {
  bookingPublicUrl: string
  venueSlug: string
  requestedSuccessUrl?: unknown
  requestedCancelUrl?: unknown
  reservationId: string
  /** La clave de su reserva: sin un sitio reconocido vuelve a «Tu Reservación» y no al calendario (hz:0f02ba7c:D8). */
  cancelSecret?: string
}

export function buildReservationCheckoutReturnUrls(input: ReservationCheckoutReturnUrlsInput): {
  successUrl: string
  cancelUrl: string
} {
  const manage = input.cancelSecret ? `?manage=${encodeURIComponent(input.cancelSecret)}` : ''
  const defaultReturnUrl = `${input.bookingPublicUrl.replace(/\/+$/, '')}/${encodeURIComponent(input.venueSlug)}${manage}`
  const policy = { venueWebsite: input.venueWebsite, nodeEnv: input.nodeEnv }
  const baseSuccess = sanitizeReservationReturnUrl(input.requestedSuccessUrl, policy) ?? defaultReturnUrl
  const baseCancel = sanitizeReservationReturnUrl(input.requestedCancelUrl, policy) ?? baseSuccess

  return {
    successUrl: buildReservationReturnUrl(baseSuccess, {
      payment: 'success',
      reservationId: input.reservationId,
      session_id: STRIPE_CHECKOUT_SESSION_PLACEHOLDER,
    }),
    cancelUrl: buildReservationReturnUrl(baseCancel, {
      payment: 'cancelled',
      reservationId: input.reservationId,
    }),
  }
}

/**
 * hz:0f02ba7c:D10: a dónde vuelve quien compra un paquete en línea. Mismo candado que las reservas; sin un sitio reconocido no se rechaza la
 * compra: vuelve a la página general, que con `avq_credits` ya le dice cómo quedó.
 */
export function buildPackCheckoutReturnUrls(input: {
  venueSlug: string
  venueWebsite?: string | null
  requestedSuccessUrl?: unknown
  requestedCancelUrl?: unknown
}): { successUrl: string; cancelUrl: string } {
  const base = bookingPublicUrl().replace(/\/+$/, '')
  const regreso = (pedida: unknown, resultado: 'success' | 'cancel') =>
    sanitizeReservationReturnUrl(pedida, { venueWebsite: input.venueWebsite }) ??
    `${base}/${encodeURIComponent(input.venueSlug)}?avq_credits=${resultado}`

  return { successUrl: regreso(input.requestedSuccessUrl, 'success'), cancelUrl: regreso(input.requestedCancelUrl, 'cancel') }
}
