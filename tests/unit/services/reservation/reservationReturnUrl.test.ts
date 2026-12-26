import {
  bookingPublicUrl,
  buildReservationCheckoutReturnUrls,
  buildReservationReturnUrl,
  sanitizeReservationReturnUrl,
} from '@/services/reservation/reservationReturnUrl'

describe('reservation return URL policy', () => {
  const production = { nodeEnv: 'production', venueWebsite: 'https://wellness.example.com/about' }

  it.each([
    ['javascript:alert(1)'],
    ['data:text/html,pwned'],
    ['ftp://book.avoqado.io/return'],
    ['http://book.avoqado.io/return'],
    ['https://evilavoqado.io/return'],
    ['https://avoqado.io.attacker.test/return'],
    ['https://foreign.example/return'],
    ['not a URL'],
  ])('ignores an unsafe production URL: %s', candidate => {
    expect(sanitizeReservationReturnUrl(candidate, production)).toBeUndefined()
  })

  it.each([
    ['https://avoqado.io/return'],
    ['https://book.avoqado.io/return?source=widget'],
    ['https://wellness.example.com/checkout/return'],
  ])('accepts an allowlisted production URL: %s', candidate => {
    expect(sanitizeReservationReturnUrl(candidate, production)).toBe(candidate)
  })

  it('matches Venue.website by exact hostname, not by suffix or substring', () => {
    expect(sanitizeReservationReturnUrl('https://sub.wellness.example.com/return', production)).toBeUndefined()
    expect(sanitizeReservationReturnUrl('https://wellness.example.com.attacker.test/return', production)).toBeUndefined()
  })

  it.each(['http://localhost:5174/return', 'https://localhost/return', 'http://127.0.0.1:3000/return'])(
    'accepts localhost only in development: %s',
    candidate => {
      expect(sanitizeReservationReturnUrl(candidate, { ...production, nodeEnv: 'development' })).toBe(candidate)
      expect(sanitizeReservationReturnUrl(candidate, production)).toBeUndefined()
    },
  )

  it('rejects credential-bearing URLs even on an allowed hostname', () => {
    expect(sanitizeReservationReturnUrl('https://user:password@book.avoqado.io/return', production)).toBeUndefined()
  })

  it('sets payment parameters safely while preserving existing query and fragment', () => {
    expect(
      buildReservationReturnUrl('https://book.avoqado.io/venue?source=embed#confirmation', {
        payment: 'success',
        reservationId: 'reservation / ? 1',
        session_id: '{CHECKOUT_SESSION_ID}',
      }),
    ).toBe(
      'https://book.avoqado.io/venue?source=embed&payment=success&reservationId=reservation+%2F+%3F+1&session_id={CHECKOUT_SESSION_ID}#confirmation',
    )
  })

  it('falls back independently when widget return URL overrides are unsafe', () => {
    expect(
      buildReservationCheckoutReturnUrls({
        bookingPublicUrl: 'https://book.avoqado.io',
        venueSlug: 'wellness',
        venueWebsite: 'https://wellness.example.com',
        requestedSuccessUrl: 'javascript:alert(1)',
        requestedCancelUrl: 'https://wellness.example.com/cancel?from=widget',
        reservationId: 'reservation-1',
        nodeEnv: 'production',
      }),
    ).toEqual({
      successUrl: 'https://book.avoqado.io/wellness?payment=success&reservationId=reservation-1&session_id={CHECKOUT_SESSION_ID}',
      cancelUrl: 'https://wellness.example.com/cancel?from=widget&payment=cancelled&reservationId=reservation-1',
    })
  })

  // hz:0f02ba7c:D8: el «Sitio web» lo teclea el negocio, y su página abre con o sin www.
  describe('el sitio del negocio, como lo haya escrito', () => {
    const acepta = (venueWebsite: string | null, regreso: string) =>
      sanitizeReservationReturnUrl(regreso, { nodeEnv: 'production', venueWebsite }) === regreso

    it.each([
      ['sin https://', 'negocio.example', 'https://negocio.example/reservas'],
      ['sin https:// y con www', 'www.negocio.example', 'https://negocio.example/reservas'],
      ['con www, y la página abre sin él', 'https://www.negocio.example', 'https://negocio.example/reservas'],
      ['sin www, y la página abre con él', 'https://negocio.example', 'https://www.negocio.example/reservas'],
      ['con http://', 'http://negocio.example', 'https://negocio.example/reservas'],
      ['con espacios y mayúsculas', '  WWW.Negocio.Example/Inicio ', 'https://negocio.example/reservas'],
      ['con ruta y sin https://', 'negocio.example/reservas?x=1', 'https://negocio.example/otra'],
      ['con puerto y sin https://', 'negocio.example:8443', 'https://negocio.example/reservas'],
      ['otra dirección suya, no la raíz', 'https://tienda.negocio.example', 'https://www.tienda.negocio.example/reservas'],
    ])('la reconoce %s', (_caso, sitio, regreso) => expect(acepta(sitio, regreso)).toBe(true))

    it.each([
      ['un dominio parecido', 'negocio.example', 'https://minegocio.example/robar'],
      ['uno que termina en otro', 'negocio.example', 'https://negocio.example.robo.test/robar'],
      ['un subdominio que no es www', 'negocio.example', 'https://pagos.negocio.example/robar'],
      ['un subdominio que empieza con www', 'negocio.example', 'https://www2.negocio.example/robar'],
      ['www dos veces', 'negocio.example', 'https://www.www.negocio.example/robar'],
      ['www dos veces, guardado', 'www.www.negocio.example', 'https://negocio.example/robar'],
      ['un subdominio detrás de www', 'www.negocio.example', 'https://www.pagos.negocio.example/robar'],
      ['la raíz de un subdominio', 'https://tienda.negocio.example', 'https://negocio.example/robar'],
      ['www pegado sin punto', 'negocio.example', 'https://wwwnegocio.example/robar'],
      ['sin https', 'negocio.example', 'http://negocio.example/reservas'],
      ['con usuario y contraseña', 'negocio.example', 'https://ana:clave@negocio.example/robar'],
      ['el dominio del negocio como usuario', 'negocio.example', 'https://negocio.example@robo.test/robar'],
      ['el correo del negocio en vez de su sitio', 'negocio@correo.example', 'https://correo.example/robar'],
      ['el correo del negocio con https://', 'https://negocio@correo.example', 'https://correo.example/robar'],
      ['un texto que no es dirección', 'Mi Negocio', 'https://negocio.example/robar'],
      ['otro esquema', 'javascript:alert(1)', 'https://javascript/robar'],
      ['sólo espacios', '   ', 'https://negocio.example/robar'],
      ['sin sitio guardado', null, 'https://negocio.example/robar'],
    ])('no acepta %s', (_caso, sitio, regreso) => expect(acepta(sitio, regreso)).toBe(false))
  })

  // hz:0f02ba7c:D8: si no se reconoce el sitio, la página general abre su reserva y no el calendario.
  describe('la dirección general lleva la clave de su reserva', () => {
    const regresos = (o: Partial<Parameters<typeof buildReservationCheckoutReturnUrls>[0]>) =>
      buildReservationCheckoutReturnUrls({
        bookingPublicUrl: 'https://book.avoqado.io',
        venueSlug: 'negocio',
        venueWebsite: null,
        reservationId: 'reserva-1',
        cancelSecret: 'clave-1',
        nodeEnv: 'production',
        ...o,
      })

    it.each([
      ['no se reconoce', { requestedSuccessUrl: 'https://negocio.example/ok', requestedCancelUrl: 'https://negocio.example/no' }],
      ['no llega', {}],
    ])('si el sitio %s, pagar y regresar abren «Tu Reservación»', (_caso, pedidas) => {
      expect(regresos(pedidas)).toEqual({
        successUrl:
          'https://book.avoqado.io/negocio?manage=clave-1&payment=success&reservationId=reserva-1&session_id={CHECKOUT_SESSION_ID}',
        cancelUrl: 'https://book.avoqado.io/negocio?manage=clave-1&payment=cancelled&reservationId=reserva-1',
      })
    })

    it('en el sitio del negocio la clave no viaja', () => {
      const { successUrl, cancelUrl } = regresos({
        venueWebsite: 'negocio.example',
        requestedSuccessUrl: 'https://www.negocio.example/ok',
        requestedCancelUrl: 'https://www.negocio.example/no',
      })
      expect(successUrl).toMatch(/^https:\/\/www\.negocio\.example\/ok\?payment=success/)
      expect(cancelUrl).toMatch(/^https:\/\/www\.negocio\.example\/no\?payment=cancelled/)
      expect(successUrl + cancelUrl).not.toContain('clave-1')
    })
  })
})

// hz:0f02ba7c:D11: quien paga desde el botón depende de esta dirección: sin configurar, un negocio de verdad no manda a nadie a localhost.
it.each([
  ['production', undefined, 'https://book.avoqado.io'],
  ['development', undefined, 'http://localhost:5174'],
  ['production', 'https://otra.avoqado.io', 'https://otra.avoqado.io'],
])('la página general en %s con BOOKING_PUBLIC_URL=%s es %s', (nodeEnv, configurada, esperada) => {
  const antes = { ...process.env }
  try {
    process.env.NODE_ENV = nodeEnv
    if (configurada) process.env.BOOKING_PUBLIC_URL = configurada
    else delete process.env.BOOKING_PUBLIC_URL
    expect(bookingPublicUrl()).toBe(esperada)
  } finally {
    process.env = antes
  }
})
