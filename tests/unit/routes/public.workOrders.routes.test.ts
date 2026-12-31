/**
 * Encargos, la página del cliente: el ENRUTADO, con `public.routes.ts`, su CORS y sus límites de verdad y los servicios simulados.
 * Contra la base y con la app entera: `tests/integration/workOrders/publico.integration.test.ts`.
 */
import express from 'express'
import request from 'supertest'

const mockProxy = () => new Proxy({}, { get: () => (_req: any, res: any) => res.json({ ok: true }) })
jest.mock('@/controllers/hybridBilling.controller', () => mockProxy())
jest.mock('@/controllers/kiosk/kioskCheckIn.controller', () => mockProxy())
jest.mock('@/controllers/public/cfdi.public.controller', () => mockProxy())
jest.mock('@/controllers/public/creditPack.public.controller', () => mockProxy())
jest.mock('@/controllers/public/customerEmail.public.controller', () => mockProxy())
jest.mock('@/controllers/public/customerPortal.public.controller', () => mockProxy())
jest.mock('@/controllers/public/featureCatalog.public.controller', () => mockProxy())
jest.mock('@/controllers/public/giftCard.public.controller', () => mockProxy())
jest.mock('@/controllers/public/landing.public.controller', () => mockProxy())
jest.mock('@/controllers/public/launchOffer.public.controller', () => mockProxy())
jest.mock('@/controllers/public/otpAuth.public.controller', () => mockProxy())
jest.mock('@/controllers/public/passkit.public.controller', () => mockProxy())
jest.mock('@/controllers/public/paymentLink.public.controller', () => mockProxy())
jest.mock('@/controllers/public/privacyNotice.public.controller', () => mockProxy())
jest.mock('@/controllers/public/receipt.public.controller', () => mockProxy())
jest.mock('@/controllers/public/receiptReview.public.controller', () => mockProxy())
jest.mock('@/controllers/public/reservation.public.controller', () => mockProxy())
jest.mock('@/controllers/public/tpvOrder.public.controller', () => mockProxy())
jest.mock('@/controllers/public/unsubscribe.public.controller', () => mockProxy())
jest.mock('@/controllers/public/venueCheckout.public.controller', () => mockProxy())
jest.mock('@/controllers/public/venueChat.public.controller', () => mockProxy())
jest.mock('@/controllers/public/walletPass.public.controller', () => mockProxy())
jest.mock('@/controllers/public/walletStamps.public.controller', () => mockProxy())

const mockNegocio = jest.fn()
const mockLeer = jest.fn()
jest.mock('@/services/workOrders/publico.service', () => ({
  negocioDeLaLiga: (...args: unknown[]) => mockNegocio(...args),
  leerEncargoPublico: (...args: unknown[]) => mockLeer(...args),
}))
const mockAprobar = jest.fn()
jest.mock('@/services/workOrders/cotizacion.service', () => ({ aprobarPorLiga: (...args: unknown[]) => mockAprobar(...args) }))

import { ConflictError } from '@/errors/AppError'
import routes from '@/routes/public.routes'

const TOKEN = 'Liga'.repeat(8)
const RAIZ = '/api/v1/public/work-orders'
const RUTA = `${RAIZ}/${TOKEN}`
const APROBAR = `${RUTA}/approve`
const PAGINA = 'https://pay.avoqado.io'
const CUERPO = { quoteNumber: 1, name: 'Quien Aprueba' }

/** Los errores que llegan al manejador global, que contesta como el de `app.ts`. */
const errores: any[] = []
const app = express()
app.use(express.json())
app.use('/api/v1/public', routes)
app.use((err: any, _req: any, res: any, _next: any) => {
  errores.push(err)
  res.status(err.statusCode ?? 500).json({ message: err.message, code: err.code, details: err.details })
})

/** Cada petición con su visitante: los límites viven en el módulo y no se reinician entre pruebas. */
let visitante = 0
const nuevaIp = () => `198.51.100.${++visitante}`
const pedir = (metodo: 'get' | 'post' | 'put' | 'delete' | 'options', ruta: string, ip = nuevaIp()) =>
  request(app)[metodo](ruta).set('CF-Connecting-IP', ip).set('Origin', PAGINA)

/** Lo que se ve de una respuesta, menos lo que cambia en cada petición. */
const loQueSeVe = ({ status, text, headers }: request.Response) => ({
  status,
  text,
  headers: Object.entries(headers).filter(([h]) => !/^(date|ratelimit-.*)$/.test(h)),
})

beforeEach(() => {
  errores.length = 0
  mockNegocio.mockReset().mockResolvedValue('v1')
  mockLeer.mockReset().mockResolvedValue({ folio: 'E-0001' })
  mockAprobar.mockReset().mockResolvedValue({ venueId: 'v1', workOrderId: 'e1', approvedNumber: 1 })
})

it('leer y aprobar contestan lo del servicio, y al aprobar viaja la IP del visitante', async () => {
  expect((await pedir('get', RUTA)).body).toEqual({ success: true, data: { folio: 'E-0001' } })
  expect(mockLeer).toHaveBeenCalledWith(TOKEN)

  mockAprobar.mockResolvedValue({ venueId: 'v1', workOrderId: 'e1', approvedNumber: 7 })
  const r = await pedir('post', APROBAR, '203.0.113.9').send({ quoteNumber: 7, name: 'Quien Aprueba' })
  expect(r.status).toBe(200)
  expect(r.body).toEqual({ success: true, approvedNumber: 7, data: { folio: 'E-0001' } })
  expect(mockAprobar).toHaveBeenCalledWith(TOKEN, { quoteNumber: 7, name: 'Quien Aprueba' }, { ip: '203.0.113.9' })
})

it('GET 60 por minuto y POST 10 por minuto por IP; OPTIONS no cuenta; sólo los orígenes de la página', async () => {
  const ip = nuevaIp()
  for (let i = 0; i < 100; i++) {
    const pre = await pedir('options', i % 2 ? APROBAR : RUTA, ip).set('Access-Control-Request-Method', i % 2 ? 'POST' : 'GET')
    expect(pre.status).toBe(204)
    expect(pre.headers['access-control-allow-methods']).toBe('GET,POST,OPTIONS')
  }
  // Los que no abren también cuentan: probar llaves tiene el mismo tope.
  for (let i = 0; i < 60; i++) expect((await pedir('get', i % 2 ? RUTA : `${RUTA}%`, ip)).status).toBe(i % 2 ? 200 : 404)
  for (let i = 0; i < 10; i++) expect((await pedir('post', APROBAR, ip).send(CUERPO)).status).toBe(200)
  mockNegocio.mockClear()
  for (const pasado of [await pedir('get', RUTA, ip), await pedir('post', APROBAR, ip).send(CUERPO)]) {
    expect(pasado.status).toBe(429)
    expect(pasado.body).toEqual({
      success: false,
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiadas consultas seguidas. Espera un minuto e inténtalo de nuevo.',
    })
    expect(pasado.headers).toMatchObject({
      'access-control-allow-origin': PAGINA,
      'cache-control': 'no-store',
      'x-robots-tag': 'noindex, nofollow',
    })
  }
  expect(mockNegocio).not.toHaveBeenCalled() // pasado el tope ya no se busca nada
  expect((await pedir('get', RUTA)).status).toBe(200)

  const origenes: Array<[string, boolean]> = [
    [PAGINA, true],
    ['https://abc.avoqado-checkout.pages.dev', true],
    ['https://feat-encargos.avoqado-checkout-staging.pages.dev', true],
    ['http://localhost:5174', true],
    ['https://evil.example', false],
    ['https://pay.avoqado.io.evil.example', false],
    ['https://x.avoqado-checkout-attacker.pages.dev', false],
    ['http://abc.avoqado-checkout.pages.dev', false],
  ]
  for (const [origen, pasa] of origenes)
    for (const r of [
      await pedir('get', RUTA).set('Origin', origen),
      await pedir('get', `${RUTA}%`).set('Origin', origen),
      await pedir('post', APROBAR).set('Origin', origen).send(CUERPO),
      await pedir('options', APROBAR).set('Origin', origen).set('Access-Control-Request-Method', 'POST'),
    ]) {
      expect(r.headers['access-control-allow-origin']).toBe(pasa ? origen : undefined)
      expect(r.headers['access-control-allow-credentials']).toBeUndefined()
    }
})

it('toda respuesta sale sin caché y fuera de los buscadores, también los errores', async () => {
  const falla = (error: Error) => mockAprobar.mockRejectedValueOnce(error)
  const respuestas: Array<[number, request.Response]> = [
    [200, await pedir('get', RUTA)],
    [200, await pedir('post', APROBAR).send(CUERPO)],
    [204, await pedir('options', RUTA)],
    [400, await pedir('post', APROBAR).send({})],
    [404, await pedir('get', `${RUTA}%`)],
    [404, await pedir('get', RAIZ)],
  ]
  falla(new ConflictError('Cambió', 'WORK_ORDER_QUOTE_CHANGED'))
  respuestas.push([409, await pedir('post', APROBAR).send(CUERPO)])
  falla(new Error('Se cayó'))
  respuestas.push([500, await pedir('post', APROBAR).send(CUERPO)])
  mockNegocio.mockResolvedValueOnce(null)
  respuestas.push([404, await pedir('get', RUTA)])
  for (const [status, r] of respuestas) {
    expect(r.status).toBe(status)
    expect(r.headers).toMatchObject({ 'cache-control': 'no-store', 'x-robots-tag': 'noindex, nofollow' })
  }
})

it('la que no abre contesta el mismo 404 en todas partes, antes de mirar el cuerpo', async () => {
  mockNegocio.mockResolvedValue(null)
  const respuestas = [
    await pedir('get', RUTA),
    await pedir('get', `${RUTA}%`),
    await pedir('get', `${RAIZ}/%E0%A4%A`),
    await pedir('post', APROBAR).send(CUERPO),
    await pedir('post', APROBAR).send({}),
    await pedir('post', APROBAR).send({ quoteNumber: 'x', name: 5 }),
    await pedir('post', `${RUTA}%/approve`).send({}),
  ]
  // La que abría y dejó de abrir justo antes de leerla.
  mockNegocio.mockResolvedValue('v1')
  mockLeer.mockResolvedValue(null)
  respuestas.push(await pedir('get', RUTA), await pedir('post', APROBAR).send(CUERPO))

  expect(respuestas[0].status).toBe(404)
  expect(respuestas[0].body).toEqual({ message: 'No encontramos este encargo.', code: 'WORK_ORDER_NOT_FOUND' })
  for (const r of respuestas) expect(loQueSeVe(r)).toEqual(loQueSeVe(respuestas[0]))
  expect(mockAprobar).toHaveBeenCalledTimes(1) // sólo la última, que sí abría
})

it('nada más se atiende bajo /work-orders: el mismo 404, y nunca con el comodín del resto', async () => {
  const noAbre = await pedir('get', `${RUTA}%`)
  for (const r of [
    await pedir('get', RAIZ),
    await pedir('get', `${RUTA}/otra`),
    await pedir('put', RUTA),
    await pedir('delete', RUTA),
    await pedir('get', APROBAR),
  ])
    expect(loQueSeVe(r)).toEqual(loQueSeVe(noAbre))
  expect(mockLeer).not.toHaveBeenCalled()
  expect((await request(app).get('/api/v1/public/receipt/abc').set('Origin', 'https://evil.example')).headers).toMatchObject({
    'access-control-allow-origin': '*',
  })
})

it('el número de la versión va de 1 a 2,147,483,647; del nombre decide el servicio, también si falta', async () => {
  for (const quoteNumber of [undefined, null, '1', 0, -1, 1.5, 2_147_483_648]) {
    const r = await pedir('post', APROBAR).send({ ...CUERPO, quoteNumber })
    expect(r.status).toBe(400)
  }
  const infinito = await pedir('post', APROBAR).set('Content-Type', 'application/json').send('{"quoteNumber":1e400,"name":"Alguien"}')
  expect(infinito.status).toBe(400)
  expect(mockAprobar).not.toHaveBeenCalled()
  expect((await pedir('post', APROBAR).send({ ...CUERPO, quoteNumber: 2_147_483_647 })).status).toBe(200)
  for (const cuerpo of [{ quoteNumber: 1 }, { quoteNumber: 1, name: 5 }]) {
    await pedir('post', APROBAR).send(cuerpo)
    expect(mockAprobar).toHaveBeenLastCalledWith(TOKEN, { quoteNumber: 1, name: '' }, expect.anything())
  }
})

it('un error de negocio llega entero; uno inesperado llega sin la llave de la liga', async () => {
  mockAprobar.mockRejectedValueOnce(new ConflictError('Se canceló', 'WORK_ORDER_CLOSED', { approved: true }))
  const r = await pedir('post', APROBAR).send(CUERPO)
  expect(r.status).toBe(409)
  expect(r.body).toEqual({ message: 'Se canceló', code: 'WORK_ORDER_CLOSED', details: { approved: true } })

  errores.length = 0
  const conLlave = () => Object.assign(new TypeError(`Invalid findUnique: publicToken "${TOKEN}"`), { meta: { TOKEN }, cause: TOKEN })
  mockNegocio.mockRejectedValueOnce(conLlave())
  expect((await pedir('get', RUTA)).status).toBe(500)
  mockLeer.mockRejectedValueOnce(conLlave())
  expect((await pedir('get', RUTA)).status).toBe(500)
  mockAprobar.mockRejectedValueOnce(conLlave())
  expect((await pedir('post', APROBAR).send(CUERPO)).status).toBe(500)
  expect(errores).toHaveLength(3)
  for (const e of errores) {
    expect(e.name).toBe('TypeError')
    expect(e.message).toContain('Invalid findUnique')
    expect(e.stack).toContain('public.workOrders.routes.test') // de dónde salió se conserva
    expect(`${e.message} ${e.stack} ${JSON.stringify({ ...e, cause: e.cause })}`).not.toContain(TOKEN)
  }
})
