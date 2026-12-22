// R23: el límite REAL de crear pedidos (sin mockear express-rate-limit) y R10: el tope es por visitante Y negocio; con sesión, por clienta.
import express from 'express'
import jwt from 'jsonwebtoken'
import request from 'supertest'

jest.mock('@/middlewares/resolveOperationalVenueBySlug.middleware', () => ({
  __esModule: true,
  resolveOperationalVenueBySlug: (req: any, _res: any, next: any) => {
    req.publicVenue = { id: `id-${req.params.venueSlug}`, slug: req.params.venueSlug }
    next()
  },
}))
jest.mock('@/middlewares/resolveVenueBySlug.middleware', () => ({
  __esModule: true,
  resolveVenueBySlug: (req: any, _res: any, next: any) => {
    req.publicVenue = { id: `id-${req.params.venueSlug}`, slug: req.params.venueSlug }
    next()
  },
  // Codex r3: crear pedido resuelve el venue con éste (aunque esté desactivado); activo, operativo y plan los pide el servicio.
  resolveVenueBySlugIncludingInactive: (req: any, _res: any, next: any) => {
    req.publicVenue = { id: `id-${req.params.venueSlug}`, slug: req.params.venueSlug }
    next()
  },
}))
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  __esModule: true,
  requirePublicVenueFeatureStrict: () => (_req: any, _res: any, next: any) => next(),
}))
jest.mock('@/middlewares/customerAuth.middleware', () => ({
  __esModule: true,
  authenticateOrderingCustomerOptional: (req: any, _res: any, next: any) => {
    req.customerAuth = null
    next()
  },
}))
jest.mock('@/services/online-ordering/order.service', () => ({
  __esModule: true,
  createOnlineOrder: jest.fn(async () => ({ orderId: 'ord1', replay: false })),
  getTrackingByToken: jest.fn(),
  abandonCardPayment: jest.fn(async () => ({ venueId: 'x', orderNumber: '' })),
}))
jest.mock('@/services/online-ordering/resolverLlave.service', () => ({
  __esModule: true,
  resolverLlave: jest.fn(async () => ({ estado: 'CERRADO' })),
}))
jest.mock('@/services/online-ordering/presence.service', () => ({ __esModule: true, getAcceptingStatus: jest.fn() }))
jest.mock('@/services/online-ordering/menu.service', () => ({ __esModule: true, getPublicMenu: jest.fn() }))
jest.mock('@/services/online-ordering/quote.service', () => ({ __esModule: true, quoteCart: jest.fn(), toPublicQuote: jest.fn() }))
jest.mock('@/services/online-ordering/transitions.service', () => ({ __esModule: true, cancelOnlineOrderByCustomer: jest.fn() }))

import { generateCustomerSession, generateOrderingCustomerToken } from '@/jwt.service'
import router from '@/routes/public/onlineOrdering.public.routes'

const app = express()
app.use(express.json())
app.use('/venues/:venueSlug/ordering', router)

const body = {
  items: [{ productId: 'p1', quantity: 1 }],
  paymentMode: 'PAY_AT_PICKUP',
  expectedTotal: '93.00',
  customer: { name: 'María G.', phone: '55 4345 3965' },
}
const post = (slug: string, ip = '198.51.100.10', sesion?: string) => {
  const r = request(app).post(`/venues/${slug}/ordering/orders`).set('CF-Connecting-IP', ip).set('Idempotency-Key', 'k'.repeat(32))
  return (sesion ? r.set('Authorization', `Bearer ${sesion}`) : r).send(body)
}

it('el sexto pedido del mismo visitante al mismo negocio en un minuto es 429; otro negocio u otro visitante tienen su propio tope (R10)', async () => {
  for (let i = 0; i < 5; i++) expect((await post('flautas')).status).toBe(201)
  const sexto = await post('flautas')
  expect(sexto.status).toBe(429)
  // El 429 también habla el sobre JSON de la API y en español (restricción global 5).
  expect(sexto.body).toMatchObject({ success: false, code: 'RATE_LIMIT_EXCEEDED' })
  expect((await post('tacos')).status).toBe(201)
  // Otra IP REAL (la que manda Cloudflare) en el MISMO negocio tiene su propia cubeta.
  expect((await post('flautas', '203.0.113.7')).status).toBe(201)
})

it('S5: abandonar el pago usa el MISMO limitador que cancelar (10 por minuto, cubeta compartida)', async () => {
  const token = 'T'.repeat(32)
  const abandonar = () =>
    request(app).post(`/venues/pagos/ordering/orders/${token}/abandon-payment`).set('CF-Connecting-IP', '198.51.100.20')
  for (let i = 0; i < 10; i++) expect((await abandonar()).status).toBe(200)
  expect((await abandonar()).status).toBe(429)
  const cancelar = await request(app).post(`/venues/pagos/ordering/orders/${token}/cancel`).set('CF-Connecting-IP', '198.51.100.20')
  expect(cancelar.status).toBe(429)
})

it('hz:16b4e757:D4: preguntar cómo terminó un pedido tiene su propio tope (60 por minuto) y no gasta el de pedir', async () => {
  const preguntar = () =>
    request(app)
      .post('/venues/dudas/ordering/orders/resolve')
      .set('CF-Connecting-IP', '198.51.100.21')
      .set('Idempotency-Key', 'k'.repeat(32))
  for (let i = 0; i < 60; i++) expect((await preguntar()).status).toBe(200)
  const deMas = await preguntar()
  expect(deMas.status).toBe(429)
  expect(deMas.body).toMatchObject({ code: 'RATE_LIMIT_EXCEEDED' })
  expect((await post('dudas', '198.51.100.21')).status).toBe(201)
})

describe('Shake al salir (hz:a5bfc2b4:D1): en el WiFi del estudio todas comparten IP', () => {
  const sesion = (sub: string) => generateCustomerSession({ sub, venueId: 'id-estudio', v: 0, contactos: [] })
  const dePedidos = (sub: string) => generateOrderingCustomerToken(sub, 'id-estudio', '+525543453965')
  /** La firma es de otra sesión: alguien le cambió la clienta. */
  const alterado = (sub: string) => {
    const [cabeza, cuerpo, firma] = sesion('otra').split('.')
    const suyo = { ...JSON.parse(Buffer.from(cuerpo, 'base64url').toString()), sub }
    return [cabeza, Buffer.from(JSON.stringify(suyo)).toString('base64url'), firma].join('.')
  }
  const vencido = (sub: string) =>
    jwt.sign({ sub, venueId: 'id-estudio', type: 'customer_session', v: 0, contactos: [] }, process.env.ACCESS_TOKEN_SECRET!, {
      algorithm: 'HS256',
      expiresIn: -1,
    })

  it.each([
    ['la sesión', '198.51.100.30', sesion],
    ['el token anterior de pedidos', '198.51.100.31', dePedidos],
  ])('🔴 con %s se cuenta por clienta: seis confirman en el mismo minuto; el sexto de UNA es 429', async (_con, ip, firmar) => {
    const clientas = Array.from({ length: 6 }, (_c, i) => firmar(`clienta-${i}-${ip}`))
    for (const c of clientas) expect((await post('estudio', ip, c)).status).toBe(201)
    for (let i = 0; i < 4; i++) expect((await post('estudio', ip, clientas[0])).status).toBe(201)
    expect((await post('estudio', ip, clientas[0])).status).toBe(429)
    expect((await post('estudio', ip, clientas[1])).status).toBe(201)
  })

  it.each([
    ['alterado', '198.51.100.40', alterado],
    ['vencido', '198.51.100.41', vencido],
  ])(
    '🔴 con un token %s, por conexión, como sin sesión: el sexto es 429 aunque el token cambie en cada intento',
    async (_con, ip, firmar) => {
      for (let i = 0; i < 5; i++) expect((await post('estudio', ip, firmar(`clienta-${i}`))).status).toBe(201)
      expect((await post('estudio', ip, firmar('clienta-5'))).status).toBe(429)
      expect((await post('estudio', ip)).status).toBe(429)
    },
  )

  it('🔴 una clienta que agota sus lecturas (60 por minuto, entre la carta y su salida) no le gasta las suyas a otra', async () => {
    const [ana, eva] = [sesion('ana'), sesion('eva')]
    const ver = async (camino: string, de: string) =>
      (
        await request(app)
          .get(`/venues/estudio/ordering/${camino}`)
          .set('CF-Connecting-IP', '198.51.100.50')
          .set('Authorization', `Bearer ${de}`)
      ).status
    // El doble de la sesión de este archivo no trae clienta: preguntar por la salida contesta 401, y también gasta una lectura.
    for (let i = 0; i < 30; i++) expect([await ver('menu', ana), await ver('salida/RES-AB12CD', ana)]).toEqual([200, 401])
    expect([await ver('menu', ana), await ver('salida/RES-AB12CD', ana)]).toEqual([429, 429])
    expect([await ver('menu', eva), await ver('salida/RES-AB12CD', eva)]).toEqual([200, 401])
  })
})
