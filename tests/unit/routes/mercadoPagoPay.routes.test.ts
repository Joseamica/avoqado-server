import express from 'express'
import request from 'supertest'
jest.mock('@/controllers/hybridBilling.controller', () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }))
jest.mock(
  '@/controllers/kiosk/kioskCheckIn.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/cfdi.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/creditPack.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/customerEmail.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/customerPortal.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/featureCatalog.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/landing.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/launchOffer.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/otpAuth.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/passkit.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/privacyNotice.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/receipt.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/receiptReview.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/reservation.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/tpvOrder.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/unsubscribe.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/venueChat.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/walletPass.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)
jest.mock(
  '@/controllers/public/walletStamps.public.controller',
  () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) }),
)

const mockLinkPay = jest.fn()
const mockVenuePay = jest.fn()
const mockCharge = jest.fn()
const mockSesion = jest.fn()
jest.mock('@/services/dashboard/paymentLink.service', () => ({
  executeMercadoPagoPaymentForPaymentLink: (...args: unknown[]) => mockLinkPay(...args),
  createMercadoPagoPaymentIntentForPaymentLink: async () => ({ sessionId: 'cs-1' }),
  completeCharge: (...args: unknown[]) => mockCharge(...args),
  sendPaymentLinkReceiptEmail: async () => ({ sent: true }),
  getSessionStatus: () => mockSesion(),
  getPaymentLinkByShortCode: async () => ({}),
}))
jest.mock('@/services/dashboard/venueCheckout.service', () => ({
  executeMercadoPagoPaymentForVenue: (...args: unknown[]) => mockVenuePay(...args),
  createMercadoPagoPaymentIntentForVenue: async () => ({ sessionId: 'cs-1' }),
  getVenueCheckoutSessionStatus: () => mockSesion(),
  getVenueCheckoutInfo: async () => ({}),
}))
import routes from '@/routes/public.routes'

let visitor = 0
const app = express()
app.use(express.json())
app.use('/api/v1/public', routes)
app.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ message: err.message, code: err.code }))
const valid = {
  sessionId: 'cs-1',
  paymentMethodId: 'visa',
  token: 'card-token',
  installments: 1,
  payer: { email: 'buyer@example.com', firstName: 'Ana' },
}
beforeEach(() => {
  mockLinkPay.mockReset().mockResolvedValue({ paymentId: 99, status: 'pending' })
  mockVenuePay.mockReset().mockResolvedValue({ paymentId: 99, status: 'pending' })
  mockSesion.mockReset().mockResolvedValue({})
})

for (const [name, url, service, source] of [
  ['liga', '/api/v1/public/payment-links/link1/mp-pay', mockLinkPay, 'link1'],
  ['venue', '/api/v1/public/venues/venue1/checkout/mp-pay', mockVenuePay, 'venue1'],
] as const) {
  describe(`middleware mp-pay ${name}`, () => {
    it.each(['oxxo', 'clabe'])('envía %s sin token al servicio', async paymentMethodId => {
      const { sessionId, ...payInput } = { ...valid, token: undefined }
      const response = await request(app)
        .post(url)
        .set('CF-Connecting-IP', `192.0.2.${++visitor}`)
        .send({ sessionId, ...payInput, paymentMethodId })
      expect(response.status).toBe(201)
      expect(service).toHaveBeenCalledWith(source, sessionId, { ...payInput, paymentMethodId })
    })
    it('conserva tarjeta válida', async () => {
      expect((await request(app).post(url).set('CF-Connecting-IP', `192.0.2.${++visitor}`).send(valid)).status).toBe(201)
      const { sessionId, ...payInput } = valid
      expect(service).toHaveBeenCalledWith(source, sessionId, payInput)
    })
    it.each([
      { token: undefined },
      { token: '' },
      { token: undefined, paymentMethodId: 'OXXO' },
      { token: undefined, paymentMethodId: 'arbitrario' },
      { sessionId: '' },
      { installments: 0 },
      { payer: { email: 'invalid' } },
    ])('rechaza %j antes del servicio', async invalid => {
      const response = await request(app)
        .post(url)
        .set('CF-Connecting-IP', `192.0.2.${++visitor}`)
        .send({ ...valid, ...invalid })
      expect(response.status).toBe(400)
      // hz:3e3883b6:D5: el envío no salió; con este código la página lo sabe y deja corregirlo.
      expect(response.body.code).toBe('PAYMENT_DATA_REJECTED')
      expect(service).not.toHaveBeenCalled()
    })
    it('el correo mal escrito se dice en llano, sin «Error de validación»', async () => {
      const response = await request(app)
        .post(url)
        .set('CF-Connecting-IP', `192.0.2.${++visitor}`)
        .send({ ...valid, payer: { email: 'ana.@example.com' } })
      expect(response.body.message).toBe('Tu correo no es válido. No se te cobró: revísalo e inténtalo otra vez.')
    })
  })
}

// hz:37752219:D5: en el WiFi de un local todos comparten IP. Con los topes de verdad (express-rate-limit sin simular).
describe('varias personas pagan desde el mismo WiFi', () => {
  const desde = (ip: string, metodo: 'get' | 'post', ruta: string, body?: object) =>
    request(app)[metodo](`/api/v1/public${ruta}`).set('CF-Connecting-IP', ip).send(body)
  const liga = '/payment-links/link1'
  const spei = { ...valid, token: undefined, paymentMethodId: 'clabe' }
  const recibo = (ip: string, sessionId: string) => desde(ip, 'post', `${liga}/send-receipt-email`, { sessionId, email: 'ana@example.com' })

  it.each([
    ['liga', liga, '198.51.100.1'],
    ['página de cobro del negocio', '/venues/venue1/checkout', '198.51.100.2'],
  ])(
    '%s: 25 personas escriben su importe, cambian la propina, pagan y esperan su SPEI en el mismo minuto',
    async (_n, base, ip) => {
      const abrir = base === liga ? liga : '/venues/venue1/checkout-info'
      for (let persona = 0; persona < 25; persona++) {
        expect((await desde(ip, 'get', abrir)).status).toBe(200)
        // La página prepara el pago con cada dígito del importe y de la propina: $1,250.75, 10 %, «Otro» y $49.25 son 12.
        for (const amount of [1, 12, 125, 1250, 1250.7, 1250.75])
          expect((await desde(ip, 'post', `${base}/mp-payment-intent`, { amount })).status).toBe(201)
        for (const tipAmount of [125.08, undefined, 4, 49, 49.2, 49.25])
          expect((await desde(ip, 'post', `${base}/mp-payment-intent`, { amount: 1250.75, tipAmount })).status).toBe(201)
        expect((await desde(ip, 'post', `${base}/mp-pay`, spei)).status).toBe(201)
        // «Pago pendiente» pregunta cada 2 s, 30 veces; con quien toca «Consultar de nuevo», 1,175 en el minuto. No le quita a los demás el abrir su liga.
        for (let i = 0; i < 47; i++) expect((await desde(ip, 'get', `${base}/session/cs-${persona}`)).status).toBe(200)
      }
    },
    30_000,
  )

  it('una transferencia no lleva tarjeta: ni gasta del cupo de las rechazadas ni la frena', async () => {
    const ip = '198.51.100.8'
    mockLinkPay.mockResolvedValue({ paymentId: 1, status: 'rejected' })
    for (let i = 0; i < 60; i++) expect((await desde(ip, 'post', `${liga}/mp-pay`, spei)).status).toBe(201)
    for (let i = 0; i < 50; i++) expect((await desde(ip, 'post', `${liga}/mp-pay`, valid)).status).toBe(201)
    expect((await desde(ip, 'post', `${liga}/mp-pay`, valid)).status).toBe(429)
    expect((await desde(ip, 'post', `${liga}/mp-pay`, spei)).status).toBe(201)
    expect((await desde(ip, 'post', `${liga}/mp-pay/`, spei)).status).toBe(201) // Express también atiende la dirección con diagonal al final
  })

  // El rechazo puede no venir en la respuesta del pago: Mercado Pago contesta «en proceso» y su aviso con el rechazo llega antes de contestarle.
  it.each([
    ['liga', liga, '198.51.100.9'],
    ['página de cobro del negocio', '/venues/venue1/checkout', '198.51.100.10'],
  ])('%s: también cuenta la tarjeta que ya consta sin cobrar aunque el pago conteste otra cosa', async (_n, base, ip) => {
    const pagar = base === liga ? mockLinkPay : mockVenuePay
    pagar.mockResolvedValue({ paymentId: 1, status: 'in_process' })
    mockSesion.mockResolvedValue({ status: 'CANCELLED', errorCode: 'PAYMENT_DATA_REJECTED' })
    for (let i = 0; i < 25; i++) expect((await desde(ip, 'post', `${base}/mp-pay`, valid)).status).toBe(201)
    pagar.mockResolvedValue({ paymentId: 1, status: 'cancelled' })
    mockSesion.mockRejectedValue(new Error('la base no contestó')) // sin la sesión decide lo que dijo Mercado Pago
    for (let i = 0; i < 25; i++) expect((await desde(ip, 'post', `${base}/mp-pay`, valid)).status).toBe(201)
    expect((await desde(ip, 'post', `${base}/mp-pay`, valid)).status).toBe(429)
  })

  it.each([
    ['25 pagos buenos al mismo tiempo pasan aunque en esa red ya hubiera 20 tarjetas rechazadas', 20, 25, '198.51.100.7'],
    ['con 26 rechazadas el que no cupo vuelve a tocar «Pagar» y pasa: haberlo frenado no se suma', 26, 24, '198.51.100.11'],
  ])('%s', async (_n, rechazadas, pasan, ip) => {
    mockLinkPay.mockResolvedValue({ paymentId: 1, status: 'rejected' })
    for (let i = 0; i < rechazadas; i++) expect((await desde(ip, 'post', `${liga}/mp-pay`, valid)).status).toBe(201)
    let contestar!: () => void
    const banco = new Promise<void>(r => (contestar = r))
    mockLinkPay.mockReset().mockImplementation(async () => (await banco, { paymentId: 1, status: 'approved' }))
    mockSesion.mockResolvedValue({ status: 'COMPLETED', errorCode: null })
    let frenados = 0
    const pagos = Array.from({ length: 25 }, async () => {
      const { status } = await desde(ip, 'post', `${liga}/mp-pay`, valid)
      if (status === 429) frenados++
      return status
    })
    // Los 25 llegaron juntos: unos esperan al banco, que todavía no contesta, y los demás ya se frenaron.
    for (let i = 0; i < 400 && mockLinkPay.mock.calls.length + frenados < 25; i++) await new Promise(r => setTimeout(r, 5))
    expect([mockLinkPay.mock.calls.length, frenados]).toEqual([pasan, 25 - pasan])
    contestar()
    expect((await Promise.all(pagos)).filter(s => s === 201)).toHaveLength(pasan)
    const otraVez = await desde(ip, 'post', `${liga}/mp-pay`, valid)
    expect([otraVez.status, otraVez.headers['ratelimit-remaining']]).toEqual([201, String(50 - rechazadas - 1)])
  })

  it('probar tarjetas sí se frena: 50 que no se cobraron en 10 minutos, aunque Mercado Pago conteste 201 «rejected»', async () => {
    const ip = '198.51.100.3'
    // Las buenas no gastan: cobrada al momento, cobrada aunque Mercado Pago conteste «en proceso», y todavía pendiente.
    for (const [status, sesion] of [
      ['approved', 'COMPLETED'],
      ['in_process', 'COMPLETED'],
      ['in_process', 'PENDING'],
    ]) {
      mockLinkPay.mockResolvedValue({ paymentId: 1, status })
      mockSesion.mockResolvedValue({ status: sesion, errorCode: null })
      for (let i = 0; i < 5; i++) expect((await desde(ip, 'post', `${liga}/mp-pay`, valid)).status).toBe(201)
    }
    mockSesion.mockResolvedValue({})
    mockLinkPay.mockResolvedValue({ paymentId: 1, status: 'rejected' })
    mockVenuePay.mockResolvedValue({ paymentId: 1, status: 'rejected' })
    mockCharge.mockRejectedValue(Object.assign(new Error('Tarjeta rechazada'), { statusCode: 400 }))
    // Decir «clabe» donde sí viaja una tarjeta no la saca de la cuenta.
    // Las tres puertas gastan del mismo cupo: cambiar de puerta no da otros 50.
    for (let i = 0; i < 50; i++) {
      if (i % 3 === 0) expect((await desde(ip, 'post', `${liga}/mp-pay`, valid)).status).toBe(201)
      if (i % 3 === 1) expect((await desde(ip, 'post', '/venues/venue1/checkout/mp-pay', valid)).status).toBe(201)
      if (i % 3 === 2) expect((await desde(ip, 'post', `${liga}/charge`, { sessionId: 'cs-1', paymentMethodId: 'clabe' })).status).toBe(400)
    }
    mockLinkPay.mockClear()
    const frenado = await desde(ip, 'post', `${liga}/mp-pay`, valid)
    expect(frenado.status).toBe(429)
    expect(frenado.body).toMatchObject({ success: false, code: 'RATE_LIMIT_EXCEEDED', message: expect.stringContaining('Espera') })
    expect(mockLinkPay).not.toHaveBeenCalled()
    // Abrir la página sigue: sólo se frena mandar otra tarjeta.
    expect((await desde(ip, 'post', `${liga}/mp-payment-intent`, {})).status).toBe(201)
  })

  it('el recibo se limita por pago, no por WiFi: cinco por minuto de cada uno', async () => {
    const ip = '198.51.100.4'
    for (let i = 0; i < 5; i++) expect((await recibo(ip, 'cs-ana')).status).toBe(200)
    expect((await recibo('198.51.100.5', 'cs-ana')).status).toBe(429) // el mismo pago, ni desde otra red
    expect((await recibo(ip, 'cs-beto')).status).toBe(200)
  })

  it('el tope de lo demás no se movió: pagar no gasta el de las otras rutas', async () => {
    const ip = '198.51.100.6'
    for (let i = 0; i < 10; i++) expect((await desde(ip, 'post', `${liga}/mp-payment-intent`, {})).status).toBe(201)
    const otras = []
    for (let i = 0; i < 6; i++) otras.push((await desde(ip, 'post', '/price-list/selection', {})).status)
    expect(otras.slice(0, 5)).not.toContain(429)
    expect(otras[5]).toBe(429)
  })
})
