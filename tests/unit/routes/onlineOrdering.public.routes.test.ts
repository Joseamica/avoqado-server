import express from 'express'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'
import AppError, { ConflictError, ServiceUnavailableError, UnauthorizedError } from '@/errors/AppError'
import { generateCustomerToken } from '@/jwt.service'

/** Qué candados corrieron, en orden: cada simulacro de abajo se anota aquí (prueba el CABLEADO de cada ruta). */
const mockRan: string[] = []

// R23: el limitador real se prueba aparte (onlineOrdering.public.rateLimit.test.ts); aquí sólo estorbaría.
jest.mock('express-rate-limit', () => ({
  __esModule: true,
  default: () => (_req: any, _res: any, next: any) => next(),
  rateLimit: () => (_req: any, _res: any, next: any) => next(),
}))
jest.mock('@/middlewares/resolveOperationalVenueBySlug.middleware', () => ({
  __esModule: true,
  // P1-06: `assertOperationalVenue` es el REAL (sobre `prisma.venue.findFirst` simulado); sólo el middleware se anota.
  ...jest.requireActual('@/middlewares/resolveOperationalVenueBySlug.middleware'),
  resolveOperationalVenueBySlug: (req: any, _res: any, next: any) => {
    mockRan.push('operational')
    req.publicVenue = { id: 'v1', slug: req.params.venueSlug }
    next()
  },
}))
jest.mock('@/middlewares/resolveVenueBySlug.middleware', () => ({
  __esModule: true,
  resolveVenueBySlug: (req: any, _res: any, next: any) => {
    mockRan.push('plain')
    req.publicVenue = { id: 'v1', slug: req.params.venueSlug }
    next()
  },
  resolveVenueBySlugIncludingInactive: (req: any, res: any, next: any) => {
    mockRan.push('plain-including-inactive')
    // Codex r4: con este slug corre el resolver REAL (sobre `prisma.venue.findFirst` simulado), para ver su 404 tal cual.
    if (req.params.venueSlug === 'no-existe') {
      return jest.requireActual('@/middlewares/resolveVenueBySlug.middleware').resolveVenueBySlugIncludingInactive(req, res, next)
    }
    req.publicVenue = { id: 'v1', slug: req.params.venueSlug }
    next()
  },
}))
jest.mock('@/middlewares/requirePublicVenueFeatureStrict.middleware', () => ({
  __esModule: true,
  // P1-06: `assertOrderingPlan` es el REAL (sobre `venueHasFeatureAccess` simulado); sólo el middleware se anota.
  ...jest.requireActual('@/middlewares/requirePublicVenueFeatureStrict.middleware'),
  requirePublicVenueFeatureStrict: (featureCode: string) => (_req: any, _res: any, next: any) => {
    mockRan.push(`strict:${featureCode}`)
    next()
  },
}))
jest.mock('@/middlewares/customerAuth.middleware', () => {
  const real = jest.requireActual('@/middlewares/customerAuth.middleware')
  return {
    __esModule: true,
    // El resto del módulo es el REAL: si la ruta montara `authenticateCustomerOptional`, un token general pasaría (H1).
    ...real,
    authenticateOrderingCustomerOptional: (req: any, res: any, next: any) => {
      mockRan.push('ordering-auth')
      // Con `Authorization` corre el middleware REAL de pedidos; sin ella, la cabecera de prueba simula su sesión.
      if (req.headers.authorization) return real.authenticateOrderingCustomerOptional(req, res, next)
      req.customerAuth = req.headers['x-test-customer'] ? { customerId: 'cust1', venueId: 'v1', verifiedPhone: '+525543453965' } : null
      next()
    },
  }
})
jest.mock('@/services/access/basePlan.service', () => ({
  __esModule: true,
  ...jest.requireActual('@/services/access/basePlan.service'),
  venueHasFeatureAccess: jest.fn(),
}))
jest.mock('@/services/online-ordering/presence.service', () => ({ __esModule: true, getAcceptingStatus: jest.fn() }))
jest.mock('@/services/online-ordering/menu.service', () => ({ __esModule: true, getPublicMenu: jest.fn() }))
jest.mock('@/services/online-ordering/quote.service', () => ({
  __esModule: true,
  quoteCart: jest.fn(),
  toPublicQuote: jest.fn((q: any) => q),
}))
jest.mock('@/services/online-ordering/order.service', () => ({
  __esModule: true,
  createOnlineOrder: jest.fn(),
  getTrackingByToken: jest.fn(),
  abandonCardPayment: jest.fn(),
  // Los candados del pedido guardado (cancelar): aquí no hacen nada.
  lockKey: jest.fn(),
  lockAdmission: jest.fn(),
}))
jest.mock('@/services/online-ordering/transitions.service', () => ({ __esModule: true, cancelOnlineOrderByCustomer: jest.fn() }))

import router from '@/routes/public/onlineOrdering.public.routes'
import publicRoutes from '@/routes/public.routes'
import { abandonCardPayment, createOnlineOrder, getTrackingByToken } from '@/services/online-ordering/order.service'
import { cancelOnlineOrderByCustomer } from '@/services/online-ordering/transitions.service'
import { getPublicMenu } from '@/services/online-ordering/menu.service'
import { getAcceptingStatus } from '@/services/online-ordering/presence.service'
import { quoteCart } from '@/services/online-ordering/quote.service'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import * as beneficios from '@/services/online-ordering/beneficios.service'

const app = express()
app.use(express.json())
app.use('/venues/:venueSlug/ordering', router)

const KEY = 'k'.repeat(32)
const TOKEN = 'T'.repeat(32)
const body = {
  items: [{ productId: 'p1', quantity: 2, modifiers: [{ modifierId: 'm1' }] }],
  paymentMode: 'PAY_AT_PICKUP',
  expectedTotal: '206.00',
  customer: { name: 'María G.', phone: '55 4345 3965' },
}
const post = (o: { key?: string | null; customer?: boolean; auth?: string; payload?: object } = {}) => {
  let r = request(app).post('/venues/flautas/ordering/orders')
  if (o.key !== null) r = r.set('Idempotency-Key', o.key ?? KEY)
  if (o.customer) r = r.set('x-test-customer', '1')
  if (o.auth) r = r.set('Authorization', o.auth)
  return r.send(o.payload ?? body)
}
/** P1-06: el controlador le pasa al servicio lo que exige un pedido NUEVO (negocio operativo y plan). */
const PIDE_LO_DE_UN_PEDIDO_NUEVO = expect.objectContaining({ assertCanCreate: expect.any(Function) })
const cancel = (token = TOKEN) => request(app).post(`/venues/flautas/ordering/orders/${token}/cancel`)
const abandon = (token = TOKEN) => request(app).post(`/venues/flautas/ordering/orders/${token}/abandon-payment`)

beforeEach(() => {
  mockRan.length = 0
})

describe('API pública de pedidos en línea', () => {
  it('GET /menu responde la carta', async () => {
    ;(getPublicMenu as jest.Mock).mockResolvedValue({ generatedAt: 'x', truncated: false, categories: [] })
    const r = await request(app).get('/venues/flautas/ordering/menu')
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ success: true, data: { generatedAt: 'x', truncated: false, categories: [] } })
  })

  it('POST /orders sin Idempotency-Key es 400', async () => {
    const r = await post({ key: null })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED')
  })

  it('una llave de menos de 32 caracteres se rechaza (R8: una corta se adivina)', async () => {
    const r = await post({ key: 'k'.repeat(31) })
    expect(r.status).toBe(400)
    expect(r.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED')
    expect(createOnlineOrder).not.toHaveBeenCalled()
  })

  it('un carrito vacío lo rechaza Zod', async () => {
    expect((await post({ payload: { ...body, items: [] } })).status).toBe(400)
  })

  it('rechaza un carrito hostil: 51 renglones, cantidad 21, una nota de 301 caracteres o ids de más de 40', async () => {
    const one = { productId: 'p1', quantity: 1 }
    expect((await post({ payload: { ...body, items: Array.from({ length: 51 }, () => one) } })).status).toBe(400)
    expect((await post({ payload: { ...body, items: [{ ...one, quantity: 21 }] } })).status).toBe(400)
    expect((await post({ payload: { ...body, note: 'x'.repeat(301) } })).status).toBe(400)
    expect((await post({ payload: { ...body, items: [{ ...one, productId: 'p'.repeat(41) }] } })).status).toBe(400)
    expect((await post({ payload: { ...body, items: [{ ...one, modifiers: [{ modifierId: 'm'.repeat(41) }] }] } })).status).toBe(400)
    expect(createOnlineOrder).not.toHaveBeenCalled()
  })

  it('A9: un productId o modifierId con un byte de control o un espacio es 400 en español (nunca llega a la base ni da 500)', async () => {
    const one = { productId: 'p1', quantity: 1 }
    for (const items of [
      [{ ...one, productId: 'p1\u0000' }],
      [{ ...one, productId: 'p\u001b1' }],
      [{ ...one, productId: 'p 1' }],
      [{ ...one, modifiers: [{ modifierId: 'm1\u0000' }] }],
    ]) {
      const r = await post({ customer: true, payload: { ...body, items } })
      expect(r.status).toBe(400)
      // Este app de prueba no monta el manejador de errores de la API: el mensaje viaja en el texto del 400.
      expect(r.text).toMatch(/Producto inválido|Opción inválida/)
    }
    const quote = await request(app)
      .post('/venues/flautas/ordering/quote')
      .send({ items: [{ ...one, productId: 'p1\u0000' }] })
    expect(quote.status).toBe(400)
    expect(createOnlineOrder).not.toHaveBeenCalled()
    expect(quoteCart).not.toHaveBeenCalled()
  })

  it('A9: un cuid normal sigue pasando', async () => {
    ;(createOnlineOrder as jest.Mock).mockResolvedValue({ orderId: 'ord1', trackingToken: TOKEN, replay: false })
    const items = [{ productId: 'cmgq0x0p30001abcd1234efgh', quantity: 1, modifiers: [{ modifierId: 'cmgq0x0p30002abcd1234efgh' }] }]
    expect((await post({ customer: true, payload: { ...body, items } })).status).toBe(201)
  })

  it('🔴 ESC/POS: un `ESC p` en una nota llega SIN el carácter de control; el salto de línea de una nota se queda', async () => {
    ;(createOnlineOrder as jest.Mock).mockResolvedValue({ orderId: 'ord1', trackingToken: TOKEN, replay: false })
    const r = await post({
      customer: true,
      payload: {
        ...body,
        items: [{ productId: 'p1', quantity: 1, note: 'Sin cebolla\u001bp\u0000\nBien dorada' }],
        customer: { name: 'María\n G.\u0007', phone: '55 4345 3965' },
        note: 'Toco el timbre\u001bp\nGracias',
      },
    })
    expect(r.status).toBe(201)
    const input = (createOnlineOrder as jest.Mock).mock.calls[0][0]
    expect(input.items[0].note).toBe('Sin cebollap\nBien dorada')
    expect(input.note).toBe('Toco el timbrep\nGracias')
    // En el nombre tampoco se queda el salto de línea.
    expect(input.customer.name).toBe('María G.')
  })

  it('sin expectedTotal, o sin dos decimales, es 400 (R5)', async () => {
    const sinTotal: Record<string, unknown> = { ...body }
    delete sinTotal.expectedTotal
    expect((await post({ payload: sinTotal })).status).toBe(400)
    expect((await post({ payload: { ...body, expectedTotal: '206' } })).status).toBe(400)
    expect(createOnlineOrder).not.toHaveBeenCalled()
  })

  it('la identidad sale de la SESIÓN (cliente y teléfono verificado), no del cuerpo; 201 con la llave y el total esperado', async () => {
    ;(createOnlineOrder as jest.Mock).mockResolvedValue({ orderId: 'ord1', trackingToken: TOKEN, replay: false })
    const r = await post({ customer: true })
    expect(r.status).toBe(201)
    expect(createOnlineOrder).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: 'v1',
        idempotencyKey: KEY,
        expectedTotal: '206.00',
        customerId: 'cust1',
        verifiedPhone: '+525543453965',
        customer: expect.objectContaining({ phone: '55 4345 3965' }),
      }),
      PIDE_LO_DE_UN_PEDIDO_NUEVO,
    )
  })

  it('sin sesión pasa cliente y teléfono vacíos; el 401 PHONE_VERIFICATION_REQUIRED del servicio se propaga', async () => {
    ;(createOnlineOrder as jest.Mock).mockRejectedValue(new UnauthorizedError('Verifica tu teléfono', 'PHONE_VERIFICATION_REQUIRED'))
    const r = await post()
    expect(createOnlineOrder).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: null, verifiedPhone: null }),
      PIDE_LO_DE_UN_PEDIDO_NUEVO,
    )
    expect(r.status).toBe(401)
    expect(r.body).toMatchObject({ success: false, code: 'PHONE_VERIFICATION_REQUIRED' })
  })

  it('R6: un customerId y un verifiedPhone en el CUERPO, sin sesión, llegan al servicio como null', async () => {
    ;(createOnlineOrder as jest.Mock).mockRejectedValue(new UnauthorizedError('Verifica tu teléfono', 'PHONE_VERIFICATION_REQUIRED'))
    const r = await post({ payload: { ...body, customerId: 'cust1', verifiedPhone: '+525543453965' } })
    expect(r.status).toBe(401)
    expect(createOnlineOrder).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: null, verifiedPhone: null }),
      PIDE_LO_DE_UN_PEDIDO_NUEVO,
    )
  })

  it('H1: un token de cliente GENERAL no basta para pedir: 401 y no se crea nada', async () => {
    // El cliente existe y está activo en este negocio: si la ruta montara el middleware general, este token pasaría.
    prismaMock.customer.findFirst.mockResolvedValue({ id: 'cust1', venueId: 'v1', active: true })
    const r = await post({ auth: `Bearer ${generateCustomerToken('cust1', 'v1')}` })
    expect(r.status).toBe(401)
    expect(r.body.code).toBe('CUSTOMER_TOKEN_INVALID')
    expect(createOnlineOrder).not.toHaveBeenCalled()
  })

  it('una repetición idempotente responde 200', async () => {
    ;(createOnlineOrder as jest.Mock).mockResolvedValue({ orderId: 'ord1', trackingToken: TOKEN, replay: true })
    expect((await post({ customer: true })).status).toBe(200)
  })

  it('el precio cambió: 409 PRICE_CHANGED con la cotización nueva (R5)', async () => {
    ;(createOnlineOrder as jest.Mock).mockRejectedValue(new ConflictError('El precio cambió', 'PRICE_CHANGED', { quote: { total: 210 } }))
    const r = await post({ customer: true })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ success: false, code: 'PRICE_CHANGED', details: { quote: { total: 210 } } })
  })

  it('un 5xx no le enseña al comensal el código interno; nombre y pila quedan en el log del servidor', async () => {
    ;(createOnlineOrder as jest.Mock).mockRejectedValue(Object.assign(new Error('se cayó la base'), { code: 'P2034' }))
    const r = await post({ customer: true })
    expect(r.status).toBe(500)
    expect(r.body).toEqual({ success: false, error: 'No se pudo crear tu pedido' })
    expect(logger.error).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ error: 'se cayó la base', name: 'Error', stack: expect.stringContaining('se cayó la base') }),
    )
    // Sólo FEATURE_CHECK_UNAVAILABLE conserva su código: cualquier otro 503 sigue genérico.
    ;(createOnlineOrder as jest.Mock).mockRejectedValue(new ServiceUnavailableError('detalle interno', 'OTRO_503'))
    const otro = await post({ customer: true })
    expect(otro.status).toBe(503)
    expect(otro.body).toEqual({ success: false, error: 'No se pudo crear tu pedido' })
  })

  it('el seguimiento de OTRO venue es el MISMO 404 que un token inexistente y nunca expone el venueId', async () => {
    const url = `/venues/flautas/ordering/orders/${TOKEN}`
    ;(getTrackingByToken as jest.Mock).mockResolvedValue({ venueId: 'OTRO', orderNumber: 'W1' })
    const ajeno = await request(app).get(url)
    ;(getTrackingByToken as jest.Mock).mockResolvedValue(null)
    const inexistente = await request(app).get(url)
    expect(ajeno.status).toBe(404)
    expect(inexistente.status).toBe(404)
    expect(ajeno.body).toEqual(inexistente.body)
    expect(JSON.stringify(ajeno.body)).not.toContain('OTRO')
  })

  it('1b: GET /info trae el contacto del negocio y la ruta de su aviso de privacidad (relativa al API público)', async () => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue({
      status: 'OPEN',
      reason: null,
      config: { hours: null, acceptsPayAtPickup: true, minOrderAmount: 0, defaultPrepMinutes: 20 },
    })
    prismaMock.venue.findUnique.mockResolvedValue({
      name: 'Flautas Coyoacán',
      timezone: 'America/Mexico_City',
      currency: 'MXN',
      logo: null,
      logoFull: null,
      primaryColor: null,
      secondaryColor: null,
      address: 'Av. Coyoacán 123',
      city: 'CDMX',
      state: 'CDMX',
      zipCode: '04000',
      phone: '5512345678',
    } as any)
    const r = await request(app).get('/venues/flautas/ordering/info')
    expect(r.status).toBe(200)
    expect(r.body.data.contact).toEqual({ address: 'Av. Coyoacán 123, CDMX, CDMX, 04000', phone: '5512345678' })
    expect(r.body.data.privacyNoticePath).toBe('/venues/v1/privacy-notice')
    // Lo de antes sigue igual (campos aditivos).
    expect(r.body.data).toMatchObject({ status: 'OPEN', venue: { slug: 'flautas', name: 'Flautas Coyoacán' }, estimatedPrepMinutes: 20 })
  })

  /**
   * S2 (ronda final, M1 de Opus): la pausa de 15/30/60 min de la bandeja y la del gerente salen con el mismo `reason`
   * (`MANUAL_PAUSE`). `/info` agrega `pausedUntil` SÓLO para la pausa con hora; la tienda dice «Volvemos a recibir pedidos a las HH:MM».
   */
  describe('S2: GET /info y pausedUntil (aditivo)', () => {
    const FIN = new Date(Date.now() + 15 * 60_000)
    const estado = (o: Record<string, unknown>) => ({
      status: 'OPEN',
      reason: null,
      ...o,
      config: {
        hours: null,
        acceptsPayAtPickup: true,
        minOrderAmount: 0,
        defaultPrepMinutes: 20,
        manualPause: false,
        pausedUntil: null,
        ...(o.config as object),
      },
    })
    const info = async (state: object) => {
      ;(getAcceptingStatus as jest.Mock).mockResolvedValue(state)
      prismaMock.venue.findUnique.mockResolvedValue({ name: 'Flautas', timezone: 'America/Mexico_City', currency: 'MXN' } as any)
      return (await request(app).get('/venues/flautas/ordering/info')).body.data
    }

    it('pausa con hora de la bandeja, vigente: pausedUntil en ISO', async () => {
      const data = await info(estado({ status: 'PAUSED', reason: 'MANUAL_PAUSE', config: { pausedUntil: FIN.toISOString() } }))
      expect(data.pausedUntil).toBe(FIN.toISOString())
      expect(data).toMatchObject({ status: 'PAUSED', reason: 'MANUAL_PAUSE' })
    })

    it('pausa del gerente (aunque también tenga hora): null, porque no hay hora a la que volver', async () => {
      const data = await info(
        estado({ status: 'PAUSED', reason: 'MANUAL_PAUSE', config: { manualPause: true, pausedUntil: FIN.toISOString() } }),
      )
      expect(data.pausedUntil).toBeNull()
    })

    it('una hora que ya pasó no se anuncia', async () => {
      const data = await info(
        estado({ status: 'PAUSED', reason: 'MANUAL_PAUSE', config: { pausedUntil: new Date(Date.now() - 60_000).toISOString() } }),
      )
      expect(data.pausedUntil).toBeNull()
    })

    it('abierta, saturada o fuera de horario: null aunque haya una hora guardada', async () => {
      for (const [status, reason] of [
        ['OPEN', null],
        ['PAUSED', 'TOO_BUSY'],
        ['CLOSED', 'OUTSIDE_HOURS'],
      ]) {
        const data = await info(estado({ status, reason, config: { pausedUntil: FIN.toISOString() } }))
        expect({ status, pausedUntil: data.pausedUntil }).toEqual({ status, pausedUntil: null })
      }
    })
  })

  /**
   * Tienda rediseñada (spec §6): `/info` gana `brand.heroImageUrl`, que sale de `Venue.heroImageUrl` (el mismo campo de la página de
   * reservas). ADITIVO: `brand` conserva sus cuatro campos de siempre; un negocio sin portada responde `null` y la tienda no pinta foto.
   */
  describe('GET /info y brand.heroImageUrl (aditivo)', () => {
    const MARCA = {
      logo: 'https://cdn.avoqado.io/flautas/logo.png',
      logoFull: 'https://cdn.avoqado.io/flautas/logo-ancho.png',
      primaryColor: '#c2410c',
      secondaryColor: '#431407',
    }
    const PORTADA = 'https://cdn.avoqado.io/flautas/portada.jpg'
    const info = async (heroImageUrl: string | null) => {
      ;(getAcceptingStatus as jest.Mock).mockResolvedValue({
        status: 'OPEN',
        reason: null,
        config: { hours: null, acceptsPayAtPickup: true, minOrderAmount: 0, defaultPrepMinutes: 20 },
      })
      prismaMock.venue.findUnique.mockResolvedValue({
        name: 'Flautas',
        timezone: 'America/Mexico_City',
        currency: 'MXN',
        ...MARCA,
        heroImageUrl,
      } as any)
      return request(app).get('/venues/flautas/ordering/info')
    }

    it('trae la foto de portada del negocio y deja el resto de brand tal cual', async () => {
      const r = await info(PORTADA)
      expect(r.status).toBe(200)
      expect(r.body.data.brand).toEqual({ ...MARCA, heroImageUrl: PORTADA })
    })

    it('un negocio sin portada responde null: el campo viaja, no desaparece', async () => {
      const r = await info(null)
      expect(r.status).toBe(200)
      expect(r.body.data.brand).toEqual({ ...MARCA, heroImageUrl: null })
    })

    it('le pide la columna a la base (con un mock el select no se nota: sin él, producción respondería siempre null)', async () => {
      await info(PORTADA)
      expect(prismaMock.venue.findUnique).toHaveBeenCalledWith(
        expect.objectContaining({ select: expect.objectContaining({ heroImageUrl: true }) }),
      )
    })
  })

  it('1b: el seguimiento entrega la zona y el contacto del NEGOCIO tal cual (sin venueId)', async () => {
    ;(getTrackingByToken as jest.Mock).mockResolvedValue({
      venueId: 'v1',
      orderNumber: 'WABCD',
      venueTimezone: 'America/Mexico_City',
      venueContact: { address: 'Av. Coyoacán 123, CDMX', phone: '5512345678' },
    })
    const r = await request(app).get(`/venues/flautas/ordering/orders/${TOKEN}`)
    expect(r.status).toBe(200)
    expect(r.body.data).toEqual({
      orderNumber: 'WABCD',
      venueTimezone: 'America/Mexico_City',
      venueContact: { address: 'Av. Coyoacán 123, CDMX', phone: '5512345678' },
    })
  })

  it('el seguimiento propio no incluye venueId', async () => {
    ;(getTrackingByToken as jest.Mock).mockResolvedValue({ venueId: 'v1', orderNumber: 'WABCD', status: 'ACCEPTED' })
    const r = await request(app).get(`/venues/flautas/ordering/orders/${TOKEN}`)
    expect(r.status).toBe(200)
    expect(r.body.data).toEqual({ orderNumber: 'WABCD', status: 'ACCEPTED' })
  })

  it('cancelar traduce STALE a 409 ORDER_STATE_CHANGED con su texto', async () => {
    ;(cancelOnlineOrderByCustomer as jest.Mock).mockResolvedValue({ outcome: 'STALE', status: 'ACCEPTED' })
    const r = await cancel()
    expect(r.status).toBe(409)
    expect(r.body).toEqual({
      success: false,
      code: 'ORDER_STATE_CHANGED',
      status: 'ACCEPTED',
      error: 'Tu pedido ya no está por aceptar, así que no se puede cancelar desde aquí. Revisa su estado o llama al negocio.',
    })
  })

  it('cancelar un pedido con dinero encima es 409 ORDER_HAS_PAYMENTS con su texto (R1)', async () => {
    ;(cancelOnlineOrderByCustomer as jest.Mock).mockResolvedValue({ outcome: 'HAS_PAYMENTS' })
    const r = await cancel()
    expect(r.status).toBe(409)
    expect(r.body).toEqual({
      success: false,
      code: 'ORDER_HAS_PAYMENTS',
      error: 'Tu pedido ya tiene un cobro en curso o registrado. Para cancelarlo, llama al negocio.',
    })
  })

  it('fase 2: cancelar mientras el banco cobra la tarjeta es 409 ONLINE_ORDER_CONFIRMING_PAYMENT', async () => {
    ;(cancelOnlineOrderByCustomer as jest.Mock).mockResolvedValue({ outcome: 'CONFIRMING_PAYMENT' })
    const r = await cancel()
    expect(r.status).toBe(409)
    expect(r.body).toEqual({
      success: false,
      code: 'ONLINE_ORDER_CONFIRMING_PAYMENT',
      error: 'Confirmando el pago con el banco. Espera unos segundos.',
    })
  })

  it('sólo NOT_FOUND es 404; un desenlace desconocido es 500, nunca «No encontramos ese pedido»', async () => {
    ;(cancelOnlineOrderByCustomer as jest.Mock).mockResolvedValue({ outcome: 'NOT_FOUND' })
    const noEsta = await cancel()
    expect(noEsta.status).toBe(404)
    expect(noEsta.body).toEqual({ success: false, code: 'ORDER_NOT_FOUND', error: 'No encontramos ese pedido.' })
    ;(cancelOnlineOrderByCustomer as jest.Mock).mockResolvedValue({ outcome: 'PAYMENT_REQUIRED' })
    const raro = await cancel()
    expect(raro.status).toBe(500)
    expect(raro.body).toEqual({ success: false, error: 'No se pudo cancelar tu pedido' })
  })

  describe('pedir sin caja prendida: el pedido guardado en las mismas rutas de seguimiento', () => {
    const GUARDADO = {
      id: 'cmipublico0guard000000001',
      venueId: 'v1',
      folio: '042',
      trackingToken: TOKEN,
      request: { items: [{ productId: 'cmipublico0prod0000000001', quantity: 2 }] },
      total: new Prisma.Decimal('200.00'),
      valeHasta: new Date(Date.now() + 3_600_000),
      abrimos: null,
      status: 'GUARDADO',
    }
    const conGuardado = (extra: Record<string, unknown> = {}) => ({ ...GUARDADO, ...extra })

    it('GET sin cuenta: responde { guardado } con su folio, estado y renglones (nada de teléfono ni venueId)', async () => {
      ;(getTrackingByToken as jest.Mock).mockResolvedValueOnce(null)
      prismaMock.onlineOrderGuardado.findFirst.mockResolvedValueOnce(conGuardado())
      prismaMock.product.findMany.mockResolvedValueOnce([{ id: 'cmipublico0prod0000000001', name: 'Flautas' }])
      const r = await request(app).get(`/venues/flautas/ordering/orders/${TOKEN}`)
      expect(r.status).toBe(200)
      expect(r.body).toEqual({
        success: true,
        data: {
          guardado: {
            folio: '042',
            status: 'GUARDADO',
            valeHasta: GUARDADO.valeHasta.toISOString(),
            abrimos: null,
            total: '200.00',
            lines: [{ name: 'Flautas', quantity: 2, note: null, modifiers: [] }],
            venueTimezone: 'America/Mexico_City',
          },
        },
      })
      expect(prismaMock.onlineOrderGuardado.findFirst).toHaveBeenCalledWith({ where: { trackingToken: TOKEN, venueId: 'v1' } })
    })

    it('GET: la cuenta manda primero (lo de hoy, sin tocar el guardado)', async () => {
      ;(getTrackingByToken as jest.Mock).mockResolvedValueOnce({ venueId: 'v1', orderNumber: '042', status: 'PENDING_ACCEPTANCE' })
      const r = await request(app).get(`/venues/flautas/ordering/orders/${TOKEN}`)
      expect(r.body).toEqual({ success: true, data: { orderNumber: '042', status: 'PENDING_ACCEPTANCE' } })
      expect(prismaMock.onlineOrderGuardado.findFirst).not.toHaveBeenCalled()
    })

    it('POST cancel sin cuenta: cancela el guardado como la clienta y responde 200 con su seguimiento', async () => {
      ;(cancelOnlineOrderByCustomer as jest.Mock).mockResolvedValueOnce({ outcome: 'NOT_FOUND' })
      prismaMock.onlineOrderGuardado.findFirst
        .mockResolvedValueOnce({ id: GUARDADO.id })
        .mockResolvedValueOnce(conGuardado())
        .mockResolvedValueOnce(conGuardado({ status: 'CANCELADO_POR_CLIENTA' }))
      prismaMock.product.findMany.mockResolvedValueOnce([])
      const r = await cancel()
      expect(r.status).toBe(200)
      expect(r.body).toMatchObject({ success: true, data: { guardado: { folio: '042', status: 'CANCELADO' } } })
      expect(prismaMock.onlineOrderGuardado.update).toHaveBeenCalledWith({
        where: { id: GUARDADO.id },
        data: { status: 'CANCELADO_POR_CLIENTA', cerradoAt: expect.any(Date) },
      })
      expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'ONLINE_ORDER_CANCELLED_BY_CUSTOMER',
          staffId: null,
          data: { folio: '042', por: 'CLIENTA' },
        }),
      })
    })

    it('POST cancel de un vencido: 200 con status VENCIDO (ningún 409 nuevo) y sin escribir', async () => {
      ;(cancelOnlineOrderByCustomer as jest.Mock).mockResolvedValueOnce({ outcome: 'NOT_FOUND' })
      const vencido = conGuardado({ valeHasta: new Date(Date.now() - 1_000) })
      prismaMock.onlineOrderGuardado.findFirst
        .mockResolvedValueOnce({ id: GUARDADO.id })
        .mockResolvedValueOnce(vencido)
        .mockResolvedValueOnce(vencido)
      prismaMock.product.findMany.mockResolvedValueOnce([])
      const r = await cancel()
      expect(r.status).toBe(200)
      expect(r.body).toMatchObject({ success: true, data: { guardado: { status: 'VENCIDO' } } })
      expect(prismaMock.onlineOrderGuardado.update).not.toHaveBeenCalled()
      expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
    })
  })

  describe('S5: abandonar un pago (regreso de Stripe con ?pago=cancelado)', () => {
    it('responde el seguimiento (la misma forma que GET, sin venueId) y nunca llama a cancelar', async () => {
      ;(abandonCardPayment as jest.Mock).mockResolvedValue({
        venueId: 'v1',
        orderNumber: '',
        status: 'PAYMENT_NOT_COMPLETED',
        cardStatus: null,
      })
      const r = await abandon()
      expect(r.status).toBe(200)
      expect(r.body).toEqual({ success: true, data: { orderNumber: '', status: 'PAYMENT_NOT_COMPLETED', cardStatus: null } })
      expect(abandonCardPayment).toHaveBeenCalledWith({ venueId: 'v1', trackingToken: TOKEN })
      expect(cancelOnlineOrderByCustomer).not.toHaveBeenCalled()
    })

    it('sin pedido ni borrador de ese negocio ⇒ 404 ORDER_NOT_FOUND', async () => {
      ;(abandonCardPayment as jest.Mock).mockResolvedValue(null)
      const r = await abandon()
      expect(r.status).toBe(404)
      expect(r.body).toEqual({ success: false, code: 'ORDER_NOT_FOUND', error: 'No encontramos ese pedido.' })
    })

    it('sin respuesta de Stripe al vencer la página ⇒ 502 CARD_PROVIDER_UNAVAILABLE con su texto (la tienda reintenta)', async () => {
      ;(abandonCardPayment as jest.Mock).mockRejectedValue(
        new AppError('No pudimos cerrar la página de pago. Intenta de nuevo en un momento.', 502, true, 'CARD_PROVIDER_UNAVAILABLE'),
      )
      const r = await abandon()
      expect(r.status).toBe(502)
      expect(r.body).toMatchObject({
        success: false,
        code: 'CARD_PROVIDER_UNAVAILABLE',
        error: 'No pudimos cerrar la página de pago. Intenta de nuevo en un momento.',
      })
    })
  })
})

describe('cableado: qué candados corre cada ruta', () => {
  const NUEVOS = ['operational', 'strict:ONLINE_ORDERING']

  beforeEach(() => {
    ;(getAcceptingStatus as jest.Mock).mockResolvedValue({
      status: 'OPEN',
      reason: null,
      config: { hours: null, acceptsPayAtPickup: true, minOrderAmount: 0, defaultPrepMinutes: 20 },
    })
    ;(getPublicMenu as jest.Mock).mockResolvedValue({ categories: [] })
    ;(quoteCart as jest.Mock).mockResolvedValue({ total: 93 })
    ;(createOnlineOrder as jest.Mock).mockResolvedValue({ orderId: 'ord1', trackingToken: TOKEN, replay: false })
    ;(getTrackingByToken as jest.Mock).mockResolvedValue({ venueId: 'v1', orderNumber: 'WABCD' })
    ;(cancelOnlineOrderByCustomer as jest.Mock).mockResolvedValue({ outcome: 'OK', status: 'CANCELLED_BY_CUSTOMER' })
  })

  it.each([
    ['GET /info', () => request(app).get('/venues/flautas/ordering/info')],
    ['GET /menu', () => request(app).get('/venues/flautas/ordering/menu')],
    ['POST /quote', () => request(app).post('/venues/flautas/ordering/quote').send({ items: body.items })],
  ])('%s: venue operativo (sin demo) y candado de plan en modo cerrado (R10, R14)', async (_ruta, llamar) => {
    expect((await llamar()).status).toBe(200)
    expect(mockRan).toEqual(_ruta === 'POST /quote' ? ['operational', 'ordering-auth', 'strict:ONLINE_ORDERING'] : NUEVOS)
  })

  it('POST /orders: el venue por slug AUNQUE esté desactivado → token de PEDIDOS; activo, operativo y plan los pide el servicio (P1-06, Codex r3)', async () => {
    expect((await post({ customer: true })).status).toBe(201)
    expect(mockRan).toEqual(['plain-including-inactive', 'ordering-auth'])
  })

  it('seguimiento y cancelar: sólo el venue activo, SIN candado de plan ni exigir operativo (R14)', async () => {
    expect((await request(app).get(`/venues/flautas/ordering/orders/${TOKEN}`)).status).toBe(200)
    expect(mockRan).toEqual(['plain'])
    mockRan.length = 0
    expect((await cancel()).status).toBe(200)
    expect(mockRan).toEqual(['plain'])
    // S5: abandonar el pago tampoco exige plan ni negocio operativo (el comensal ya pidió).
    ;(abandonCardPayment as jest.Mock).mockResolvedValue({ venueId: 'v1', orderNumber: '' })
    mockRan.length = 0
    expect((await abandon()).status).toBe(200)
    expect(mockRan).toEqual(['plain'])
  })

  it('A9: un slug con bytes de control, espacios o demasiado largo es 400 ANTES de buscar el negocio, en todas las rutas', async () => {
    for (const slug of ['flau%00tas', 'flau%1Btas', 'flau%20tas', 'f'.repeat(201)]) {
      for (const llamar of [
        () => request(app).get(`/venues/${slug}/ordering/info`),
        () => request(app).get(`/venues/${slug}/ordering/menu`),
        () => request(app).post(`/venues/${slug}/ordering/quote`).send({ items: body.items }),
        () => request(app).post(`/venues/${slug}/ordering/orders`).set('Idempotency-Key', KEY).set('x-test-customer', '1').send(body),
        () => request(app).post(`/venues/${slug}/ordering/orders/resolve`).set('Idempotency-Key', KEY),
        () => request(app).get(`/venues/${slug}/ordering/orders/${TOKEN}`),
        () => request(app).post(`/venues/${slug}/ordering/orders/${TOKEN}/cancel`),
        () => request(app).post(`/venues/${slug}/ordering/orders/${TOKEN}/abandon-payment`),
      ]) {
        const r = await llamar()
        expect(r.status).toBe(400)
        expect(r.text).toContain('Negocio inválido')
      }
    }
    expect(mockRan).toEqual([])
  })

  it('un slug con sufijo de unicidad (100 + guion + 13 dígitos) pasa la puerta del slug', async () => {
    const slug = 'f'.repeat(100) + '-' + '1760700000000'
    expect(slug).toHaveLength(114)
    const r = await request(app).get(`/venues/${slug}/ordering/info`)
    expect(r.text).not.toContain('Negocio inválido')
  })

  it('un token mal formado se rechaza ANTES de buscar el negocio (no cuesta una consulta)', async () => {
    expect((await request(app).get('/venues/flautas/ordering/orders/corto')).status).toBe(400)
    expect((await cancel('corto')).status).toBe(400)
    expect((await abandon('corto')).status).toBe(400)
    expect(mockRan).toEqual([])
    expect(getTrackingByToken).not.toHaveBeenCalled()
    expect(cancelOnlineOrderByCustomer).not.toHaveBeenCalled()
    expect(abandonCardPayment).not.toHaveBeenCalled()
  })
})

describe('CORS de la tienda (montaje REAL de /api/v1/public, sin tocar corsOptions.ts)', () => {
  const api = express()
  api.use('/api/v1/public', publicRoutes)

  it('el preflight de crear pedido desde pedidos.avoqado.io permite cualquier origen y las cabeceras de la tienda', async () => {
    const r = await request(api)
      .options('/api/v1/public/venues/x/ordering/orders')
      .set('Origin', 'https://pedidos.avoqado.io')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'idempotency-key,authorization,content-type')
    expect(r.status).toBe(204)
    expect(r.headers['access-control-allow-origin']).toBe('*')
    const permitidas = String(r.headers['access-control-allow-headers'])
      .toLowerCase()
      .split(/\s*,\s*/)
    expect(permitidas).toEqual(expect.arrayContaining(['idempotency-key', 'authorization', 'content-type']))
    expect(String(r.headers['access-control-allow-methods'])).toContain('POST')
    expect(mockRan).toEqual([])
  })
})

describe('P1-06: crear pedido busca SU pedido antes de exigir plan y negocio operativo', () => {
  const REPLAY = { orderId: 'ord1', trackingToken: TOKEN, status: 'ACCEPTED', replay: true }
  const NUEVO = { orderId: 'ord2', trackingToken: 'N'.repeat(32), status: 'PENDING_ACCEPTANCE', replay: false }
  /** El contrato del servicio: con pedido previo responde la repetición; si no, corre `assertCanCreate` y sólo entonces crea. */
  const servicio = (yaExiste: boolean) => {
    const creado = jest.fn()
    ;(createOnlineOrder as jest.Mock).mockImplementation(async (_input: unknown, opts?: { assertCanCreate?: () => Promise<void> }) => {
      if (yaExiste) return REPLAY
      await opts?.assertCanCreate?.()
      creado()
      return NUEVO
    })
    return creado
  }

  beforeEach(() => {
    prismaMock.venue.findFirst.mockResolvedValue({ id: 'v1' } as any) // negocio operativo
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(true) // con plan
  })

  it('repetición con el plan VENCIDO ⇒ 200 con el mismo trackingToken y replay:true', async () => {
    servicio(true)
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(false)
    const r = await post({ customer: true })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ success: true, data: REPLAY })
    expect(mockRan).toEqual(['plain-including-inactive', 'ordering-auth'])
  })

  it('repetición con el negocio que ya NO opera ⇒ 200 con su pedido', async () => {
    servicio(true)
    prismaMock.venue.findFirst.mockResolvedValue(null)
    const r = await post({ customer: true })
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ trackingToken: TOKEN, replay: true })
    expect(mockRan).toEqual(['plain-including-inactive', 'ordering-auth'])
  })

  it('NUEVO con plan y negocio operativo ⇒ 201', async () => {
    const creado = servicio(false)
    expect((await post({ customer: true })).status).toBe(201)
    expect(creado).toHaveBeenCalledTimes(1)
  })

  it('NUEVO sin plan ⇒ 403 PLAN_REQUIRED en el sobre público, sin crear nada', async () => {
    const creado = servicio(false)
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(false)
    const r = await post({ customer: true })
    expect(r.status).toBe(403)
    expect(r.body).toEqual({ success: false, code: 'PLAN_REQUIRED', error: 'Este negocio no recibe pedidos en línea por el momento.' })
    expect(venueHasFeatureAccess).toHaveBeenCalledWith('v1', 'ONLINE_ORDERING')
    expect(creado).not.toHaveBeenCalled()
  })

  it('NUEVO con el negocio que no opera ⇒ 404 VENUE_NOT_FOUND, sin preguntar por el plan ni crear', async () => {
    const creado = servicio(false)
    prismaMock.venue.findFirst.mockResolvedValue(null)
    const r = await post({ customer: true })
    expect(r.status).toBe(404)
    expect(r.body).toMatchObject({ success: false, code: 'VENUE_NOT_FOUND' })
    const where = (prismaMock.venue.findFirst.mock.calls[0][0] as any).where
    expect(where).toMatchObject({ id: 'v1', active: true })
    expect(where.status.in).toEqual(['TRIAL', 'ONBOARDING', 'PENDING_ACTIVATION', 'ACTIVE'])
    expect(venueHasFeatureAccess).not.toHaveBeenCalled()
    expect(creado).not.toHaveBeenCalled()
  })

  it('NUEVO con la verificación de plan caída ⇒ 503 FEATURE_CHECK_UNAVAILABLE CON su code (falla cerrado)', async () => {
    const creado = servicio(false)
    ;(venueHasFeatureAccess as jest.Mock).mockRejectedValue(new Error('db caída'))
    const r = await post({ customer: true })
    expect(r.status).toBe(503)
    expect(r.body).toEqual({
      success: false,
      code: 'FEATURE_CHECK_UNAVAILABLE',
      error: 'No pudimos verificar la disponibilidad. Intenta de nuevo.',
    })
    expect(creado).not.toHaveBeenCalled()
  })

  it('la misma llave con OTRO cliente u OTRA solicitud ⇒ 409 IDEMPOTENCY_KEY_CONFLICT, aunque el plan haya vencido', async () => {
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(false)
    ;(createOnlineOrder as jest.Mock).mockRejectedValue(
      new ConflictError('Esa llave ya se usó para otro pedido. Vuelve a armar tu pedido.', 'IDEMPOTENCY_KEY_CONFLICT'),
    )
    const r = await post({ customer: true })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ success: false, code: 'IDEMPOTENCY_KEY_CONFLICT' })
  })
})

/**
 * Codex r4 (S2): la tienda suelta la llave sólo ante una decisión DURABLE. El servidor la marca con `final: true` (aditivo: no
 * cambia `code`, `error` ni `details`); un 404 previo a la decisión (el resolver con un slug que no existe) no la lleva.
 */
describe('Codex r4: la decisión definitiva viaja como final:true', () => {
  it('un rechazo GUARDADO responde final:true con el mismo code, error y details', async () => {
    const details = { status: 'PAUSED', reason: 'MANUAL_PAUSE' }
    const guardado = Object.assign(new ConflictError('La tienda no está recibiendo pedidos en este momento.', 'ORDERING_PAUSED', details), {
      final: true as const,
    })
    ;(createOnlineOrder as jest.Mock).mockRejectedValueOnce(guardado)
    const r = await post({ customer: true })
    expect(r.status).toBe(409)
    expect(r.body).toEqual({
      success: false,
      code: 'ORDERING_PAUSED',
      error: 'La tienda no está recibiendo pedidos en este momento.',
      details,
      final: true,
    })
  })

  it('sin decisión durable no lo trae: un 401 del servicio y el 404 del resolver con un slug que no existe', async () => {
    ;(createOnlineOrder as jest.Mock).mockRejectedValueOnce(new UnauthorizedError('Verifica tu teléfono.', 'PHONE_VERIFICATION_REQUIRED'))
    const r401 = await post({ customer: true })
    expect(r401.status).toBe(401)
    expect(r401.body).not.toHaveProperty('final')

    prismaMock.venue.findFirst.mockResolvedValueOnce(null)
    ;(createOnlineOrder as jest.Mock).mockClear()
    const r404 = await request(app)
      .post('/venues/no-existe/ordering/orders')
      .set('Idempotency-Key', KEY)
      .set('x-test-customer', '1')
      .send(body)
    expect(r404.status).toBe(404)
    expect(r404.body).toEqual({ message: 'Negocio no encontrado', code: 'VENUE_NOT_FOUND' })
    expect(createOnlineOrder).not.toHaveBeenCalled()
  })
})

describe('S10 · POST /quote con la clienta (P2-4)', () => {
  const PREMIO = 'cmgq0x0p30009abcd1234efgh'

  it('con sesión pasa su customerId (de la sesión, nunca del cuerpo) y lo que eligió; sin sesión, null', async () => {
    const cotiza = jest.spyOn(beneficios, 'cotizarConBeneficios').mockResolvedValue({ total: 80 } as any)
    const eleccion = { cupon: 'DIEZ', puntos: 100, premioId: PREMIO }

    const con = await request(app)
      .post('/venues/flautas/ordering/quote')
      .set('x-test-customer', '1')
      .send({ items: body.items, beneficios: eleccion, customerId: 'otra' })
    expect(con.status).toBe(200)
    expect(con.body).toEqual({ success: true, data: { total: 80 } })
    expect(cotiza).toHaveBeenLastCalledWith('v1', body.items, { customerId: 'cust1', eleccion })

    await request(app).post('/venues/flautas/ordering/quote').send({ items: body.items })
    expect(cotiza).toHaveBeenLastCalledWith('v1', body.items, { customerId: null, eleccion: null })
    cotiza.mockRestore()
  })

  it('r5 #1: con el pool saturado (P2024) al leer la oferta responde 200 con la cotización base y calculados:false, nunca 500', async () => {
    ;(quoteCart as jest.Mock).mockResolvedValue({ ok: true, lines: [], subtotal: 93, total: 93, issues: [] })
    prismaMock.loyaltyConfig.findUnique.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('Timed out fetching a new connection from the connection pool', {
        code: 'P2024',
        clientVersion: 'x',
      }),
    )
    const r = await request(app)
      .post('/venues/flautas/ordering/quote')
      .set('x-test-customer', '1')
      .send({ items: body.items, beneficios: { puntos: 100 } })
    expect(r.status).toBe(200)
    expect(r.body).toEqual({
      success: true,
      data: { ok: true, lines: [], subtotal: 93, total: 93, issues: [], beneficios: { calculados: false } },
    })
  })

  it.each([
    [{ puntos: 1.5 }, 'Los puntos deben ser un número entero'],
    [{ puntos: 0 }, 'Elige al menos 1 punto'],
    [{ cupon: '   ' }, 'Escribe tu cupón'],
    [{ cupon: 'x'.repeat(51) }, 'Cupón demasiado largo'],
    [{ premioId: 'p 1' }, 'Premio inválido'],
  ])('beneficios mal formados %j: 400 en español, sin cotizar', async (eleccion, texto) => {
    const cotiza = jest.spyOn(beneficios, 'cotizarConBeneficios')
    const r = await request(app)
      .post('/venues/flautas/ordering/quote')
      .set('x-test-customer', '1')
      .send({ items: body.items, beneficios: eleccion })
    expect(r.status).toBe(400)
    expect(r.text).toContain(texto)
    expect(cotiza).not.toHaveBeenCalled()
    cotiza.mockRestore()
  })
})
