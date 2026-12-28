/**
 * Permisos 4e-5 (hz:1c2e2347:D7): autorizar una operación con el PIN de un gerente sólo gasta el tope de intentos (10 por IP y 20
 * por negocio cada 15 min) cuando FALLA, como el checador y el login de la TPV. Aparte, un tope de VOLUMEN (120 por negocio cada
 * 15 min) cuenta todas, salgan como salgan. La declaración «no se presentó tarjeta» con PIN comparte los topes de intentos, sigue
 * contando lo que sale bien y no pasa por el de volumen.
 *
 * Con los topes de PRODUCCIÓN. Cada prueba carga su propio módulo (almacenes nuevos) y levanta un servidor en 127.0.0.1 (ver
 * `pin-rate-limit-code.test.ts`, por qué no `request(app)`).
 */
import type { Server } from 'http'
import express, { type Request, type Response } from 'express'
import request from 'supertest'

const PIN_GERENTE = '4321'
const PIN_EQUIVOCADO = '0000'
/** Existe, pero su puesto no alcanza el permiso pedido. */
const PIN_SIN_PERMISO = '1111'
/** El de la gerente, con su huella rechazada: el controlador lo marca con `pinAcerto`. */
const PIN_HUELLA_RECHAZADA = '2222'

const POR_INTENTOS = 'Demasiados intentos de autorización. Espera 15 minutos.'
const POR_VOLUMEN = 'Demasiadas autorizaciones en poco tiempo. Espera 15 minutos.'

const ip = (n: number) => `172.71.151.${n}`

function cargarEnProduccion(): typeof import('../../../src/middlewares/pin-login-rate-limit.middleware') {
  const antes = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  let m: any
  jest.isolateModules(() => {
    m = require('../../../src/middlewares/pin-login-rate-limit.middleware')
  })
  process.env.NODE_ENV = antes
  return m
}

/** Contesta como las rutas reales según el PIN: 201 si autoriza, 403 si no alcanza, 422 si rechazó su huella y 401 si no es de nadie. */
function contestar(req: Request, res: Response) {
  const pin = req.body.pin ?? req.body.supervisorPin
  if (pin === PIN_GERENTE) return res.status(201).json({ success: true })
  if (pin === PIN_SIN_PERMISO) return res.status(403).json({ code: 'OVERRIDE_INSUFFICIENT' })
  if (pin === PIN_HUELLA_RECHAZADA) {
    res.locals.pinAcerto = true
    return res.status(422).json({ code: 'HUELLA_PIN_VIEJO' })
  }
  return res.status(401).json({ code: 'OVERRIDE_INVALID_PIN' })
}

let servidores: Server[] = []

async function app(): Promise<Server> {
  const { pinOverrideRateLimiter, noInstrumentPinRateLimiter } = cargarEnProduccion()
  const a = express()
  a.set('trust proxy', 1)
  a.use(express.json())
  a.post('/venues/:venueId/permission-overrides', ...pinOverrideRateLimiter, contestar)
  a.post('/sin-negocio/permission-overrides', ...pinOverrideRateLimiter, contestar)
  a.post('/venues/:venueId/no-instrument-resolution', ...noInstrumentPinRateLimiter, contestar)
  const servidor = a.listen(0, '127.0.0.1')
  servidores.push(servidor)
  await new Promise<void>(listo => servidor.once('listening', () => listo()))
  return servidor
}

afterEach(async () => {
  await Promise.all(servidores.map(s => new Promise<void>(listo => s.close(() => listo()))))
  servidores = []
})

const autorizar = (a: Server, pin: string, { negocio = 'venues/v1', desde = ip(1) } = {}) =>
  request(a).post(`/${negocio}/permission-overrides`).set('X-Forwarded-For', desde).send({ pin, permission: 'orders:comp' })

const declarar = (a: Server, desde = ip(1)) =>
  request(a).post('/venues/v1/no-instrument-resolution').set('X-Forwarded-For', desde).send({ supervisorPin: PIN_GERENTE })

const veces = async (n: number, enviar: (i: number) => request.Test) => {
  const estados: number[] = []
  for (let i = 0; i < n; i++) estados.push((await enviar(i)).status)
  return estados
}

const todos = (n: number, estado: number): number[] => Array(n).fill(estado)

describe('hz:1c2e2347:D7 · la autorización con PIN de gerente sólo gasta intentos con lo que falla', () => {
  // NEW FEATURE TESTS
  it('25 autorizaciones correctas seguidas del mismo negocio y la misma IP pasan', async () => {
    const a = await app()
    expect(await veces(25, () => autorizar(a, PIN_GERENTE))).toEqual(todos(25, 201))
  })

  it('9 equivocados, 5 correctos, 1 equivocado: el siguiente da 429', async () => {
    const a = await app()
    expect(await veces(9, () => autorizar(a, PIN_EQUIVOCADO))).toEqual(todos(9, 401))
    expect(await veces(5, () => autorizar(a, PIN_GERENTE))).toEqual(todos(5, 201))
    expect((await autorizar(a, PIN_EQUIVOCADO)).status).toBe(401)
    expect((await autorizar(a, PIN_EQUIVOCADO)).status).toBe(429)
  })

  // REGRESSION TESTS: contra quien adivina, igual que antes
  it('10 códigos equivocados de una IP dan 429 al 11', async () => {
    const a = await app()
    expect(await veces(10, () => autorizar(a, PIN_EQUIVOCADO))).toEqual(todos(10, 401))
    const once = await autorizar(a, PIN_EQUIVOCADO)
    expect(once.status).toBe(429)
    expect(once.body.message).toBe(POR_INTENTOS)
    // Bloqueada la IP, tampoco pasa un código correcto; desde otra, el negocio sigue autorizando.
    expect((await autorizar(a, PIN_GERENTE)).status).toBe(429)
    expect((await autorizar(a, PIN_GERENTE, { desde: ip(2) })).status).toBe(201)
  })

  it('por negocio: 20 códigos equivocados desde IPs distintas dan 429 al 21, aunque sea correcto', async () => {
    const a = await app()
    expect(await veces(20, i => autorizar(a, PIN_EQUIVOCADO, { desde: ip(i) }))).toEqual(todos(20, 401))
    const siguiente = await autorizar(a, PIN_GERENTE, { desde: ip(99) })
    expect(siguiente.status).toBe(429)
    expect(siguiente.body.message).toBe(POR_INTENTOS)
  })

  it('un código correcto que no alcanza el permiso (403) gasta intento', async () => {
    const a = await app()
    expect(await veces(10, () => autorizar(a, PIN_SIN_PERMISO))).toEqual(todos(10, 403))
    expect((await autorizar(a, PIN_SIN_PERMISO)).status).toBe(429)
  })
})

describe('hz:1c2e2347:D7 · tope de volumen: 120 autorizaciones por negocio cada 15 minutos, salgan como salgan', () => {
  it('la autorizacion 121 de un negocio en 15 minutos da 429, y otro negocio sigue pasando', async () => {
    const a = await app()
    // Repartidas en varias IPs: el tope es del negocio, no de la IP.
    expect(await veces(120, i => autorizar(a, PIN_GERENTE, { desde: ip(i % 12) }))).toEqual(todos(120, 201))
    const siguiente = await autorizar(a, PIN_GERENTE)
    expect(siguiente.status).toBe(429)
    expect(siguiente.body.message).toBe(POR_VOLUMEN)
    expect(siguiente.headers['ratelimit-policy']).toBe('120;w=900') // 120 cada 15 minutos
    expect((await autorizar(a, PIN_GERENTE, { negocio: 'venues/v2' })).status).toBe(201)
  })

  it('cuenta todo: también lo equivocado, lo que no alcanza y el PIN correcto con la huella rechazada', async () => {
    const a = await app()
    // 4 + 4 fallidos no llegan al tope de intentos: el que corta en la 121 es el de volumen.
    expect(await veces(4, () => autorizar(a, PIN_EQUIVOCADO))).toEqual(todos(4, 401))
    expect(await veces(4, () => autorizar(a, PIN_SIN_PERMISO))).toEqual(todos(4, 403))
    expect(await veces(4, () => autorizar(a, PIN_HUELLA_RECHAZADA))).toEqual(todos(4, 422))
    expect(await veces(108, () => autorizar(a, PIN_GERENTE))).toEqual(todos(108, 201))
    const siguiente = await autorizar(a, PIN_GERENTE)
    expect(siguiente.status).toBe(429)
    expect(siguiente.body.message).toBe(POR_VOLUMEN)
  })

  it('va primero: cuenta también lo que rechaza el tope de intentos', async () => {
    const a = await app()
    expect(await veces(120, () => autorizar(a, PIN_EQUIVOCADO))).toEqual([...todos(10, 401), ...todos(110, 429)])
    const desdeOtraIp = await autorizar(a, PIN_GERENTE, { desde: ip(2) })
    expect(desdeOtraIp.status).toBe(429)
    expect(desdeOtraIp.body.message).toBe(POR_VOLUMEN)
  })

  it('sin negocio en la ruta se salta, como el tope de intentos por negocio', async () => {
    const a = await app()
    expect(await veces(121, () => autorizar(a, PIN_GERENTE, { negocio: 'sin-negocio' }))).toEqual(todos(121, 201))
  })
})

describe('hz:1c2e2347:D7 · la declaración «no se presentó tarjeta» con PIN no cambia', () => {
  it('la declaracion con PIN de supervisor sigue contando lo que sale bien', async () => {
    const a = await app()
    expect(await veces(11, () => declarar(a))).toEqual([...todos(10, 201), 429])
    // Y por negocio: con otras 10 desde otra IP ya van 20, y no pasa ni una autorización correcta desde una IP limpia.
    expect(await veces(10, () => declarar(a, ip(2)))).toEqual(todos(10, 201))
    expect((await declarar(a, ip(3))).status).toBe(429)
    expect((await autorizar(a, PIN_GERENTE, { desde: ip(3) })).status).toBe(429)
  })

  it('mezclada con autorizaciones correctas también: comparten almacén y cada autorización devuelve sólo lo suyo', async () => {
    const a = await app()
    expect(await veces(5, () => declarar(a))).toEqual(todos(5, 201))
    expect(await veces(8, () => autorizar(a, PIN_GERENTE))).toEqual(todos(8, 201))
    expect(await veces(5, () => declarar(a))).toEqual(todos(5, 201))
    expect((await declarar(a)).status).toBe(429)
    expect((await autorizar(a, PIN_GERENTE)).status).toBe(429)
  })

  it('no pasa por el tope de volumen: con el volumen lleno, la declaración entra', async () => {
    const a = await app()
    expect(await veces(121, () => autorizar(a, PIN_GERENTE))).toEqual([...todos(120, 201), 429])
    expect((await declarar(a)).status).toBe(201)
  })
})
