/**
 * hz:3e3883b6:D3 — Si se corta la conexión con otra empresa, el error de axios trae la petición completa: la llave del negocio en
 * `Authorization` y lo que se mandó (correo, token de la tarjeta). La bitácora no debe guardarlos por ningún camino.
 * Se usa el logger DE VERDAD (`jest.requireActual`: la suite lo simula) y peticiones de verdad a un servidor local.
 */
import fs from 'fs'
import http from 'http'
import os from 'os'
import path from 'path'
import { AddressInfo } from 'net'
import axios, { type AxiosError } from 'axios'
import { Writable } from 'stream'
import winston from 'winston'
import { sinLlaves } from '@/observability/errorDeRed'

const LLAVE = 'LLAVE-INVENTADA-9f3a'
const CORREO = 'cliente@example.test'
const TARJETA = 'token-de-tarjeta-77'

let cortado: AxiosError
let rechazado: AxiosError

const pedir = (url: string) =>
  axios
    .post(url, { email: CORREO, token: TARJETA }, { headers: { Authorization: `Bearer ${LLAVE}` }, params: { key: LLAVE } })
    .then(() => Promise.reject(new Error('debía fallar')))
    .catch(e => e as AxiosError)

beforeAll(async () => {
  const servidor = http.createServer((_q, r) => {
    r.writeHead(401, { 'content-type': 'application/json' })
    r.end(JSON.stringify({ message: 'invalid access token', status: 401 }))
  })
  await new Promise<void>(r => servidor.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(servidor.address() as AddressInfo).port}/v1/payments`
  rechazado = await pedir(url)
  await new Promise(r => servidor.close(r))
  cortado = await pedir(url) // mismo puerto, ya cerrado: ECONNREFUSED, sin respuesta
})

/** Lo que escribiría producción (JSON) con la misma cadena de formatos que `src/config/logger.ts`. */
function escribir(registrar: (l: winston.Logger) => void, conArreglo = true): string {
  const { combine, timestamp, splat, json } = winston.format
  const lineas: string[] = []
  const destino = new winston.transports.Stream({
    stream: new Writable({ write: (t, _e, ok) => (lineas.push(String(t)), ok()) }),
    format: combine(...(conArreglo ? [sinLlaves()] : []), timestamp(), splat(), json()),
  })
  registrar(winston.createLogger({ level: 'debug', transports: [destino] }))
  return lineas.join('')
}

const CAMINOS: [string, (l: winston.Logger, e: AxiosError) => void][] = [
  ['como segundo dato', (l, e) => l.error('No se pudo cobrar', e)],
  ['como único dato', (l, e) => l.error(e as any)],
  ['dentro de un objeto', (l, e) => l.error('No se pudo cobrar', { venueId: 'v1', error: e })],
  ['más adentro, como causa', (l, e) => l.error('No se pudo cobrar', { error: { paso: 'mp', cause: e }, intentos: [1, { err: e }] })],
  ['causa de un Error propio', (l, e) => l.error('No se pudo cobrar', Object.assign(new Error('fuera'), { cause: e }))],
  [
    'causa oculta (como la deja `new Error(texto, { cause })`) mezclada en el texto',
    (l, e) => l.error('No se pudo cobrar: %o', Object.defineProperty(new Error('fuera'), 'cause', { value: e })),
  ],
  ['mezclado en el texto', (l, e) => l.error('No se pudo cobrar: %o', e)],
  ['con dos datos', (l, e) => l.error('No se pudo cobrar', { venueId: 'v1' }, e)],
  ['en un hijo del logger', (l, e) => l.child({ modulo: 'mp' }).error('No se pudo cobrar', { error: e })],
  ['sólo su configuración', (l, e) => l.error('No se pudo cobrar', { config: e.config })],
  ['sólo su respuesta', (l, e) => l.error('No se pudo cobrar', { r: e.response ?? { config: e.config, status: 0 } })],
]

it('el escenario sí filtra: sin el arreglo, la llave sale en la línea', () => {
  expect(escribir(l => l.error('No se pudo cobrar', cortado), false)).toContain(LLAVE)
})

describe.each([
  ['se cortó la conexión', () => cortado],
  ['contestó 401', () => rechazado],
])('%s', (_n, error) => {
  it.each(CAMINOS)('🔴 %s: ni la llave ni lo que se mandó', (_c, registrar) => {
    const linea = escribir(l => registrar(l, error()))
    for (const secreto of [LLAVE, CORREO, TARJETA]) expect(linea).not.toContain(secreto)
    expect(linea.length).toBeGreaterThan(20)
  })
})

it('lo útil se queda: qué pasó, a dónde iba y qué contestó', () => {
  const sinRespuesta = JSON.parse(escribir(l => l.error('No se pudo cobrar', cortado)))
  expect(sinRespuesta).toMatchObject({ level: 'error', code: 'ECONNREFUSED' })
  expect(sinRespuesta.message).toContain('No se pudo cobrar')
  expect(sinRespuesta.message).toContain('ECONNREFUSED')
  expect(sinRespuesta.peticion).toMatch(/^POST http:\/\/127\.0\.0\.1:\d+\/v1\/payments$/)
  expect(sinRespuesta.stack).toBeTruthy()

  const conRespuesta = JSON.parse(escribir(l => l.error('No se pudo cobrar', { venueId: 'v1', error: rechazado })))
  expect(conRespuesta.venueId).toBe('v1')
  expect(conRespuesta.error).toMatchObject({
    message: expect.stringContaining('401'),
    code: 'ERR_BAD_REQUEST',
    respuesta: { status: 401, data: { message: 'invalid access token' } },
  })
})

it.each([[false], [123], [null], ['Bad Request'], [['uno']]])('lo que contestó se conserva también si es %j', data => {
  const contesto = Object.assign(Object.create(Object.getPrototypeOf(rechazado)), rechazado, { response: { ...rechazado.response, data } })
  expect(JSON.parse(escribir(l => l.error('x', { error: contesto }))).error.respuesta).toEqual({ status: 401, data })
})

it('🔴 el error de Google (gaxios) trae la dirección en su texto: sale sin parámetros', async () => {
  const deGoogle = await jest
    .requireActual('gaxios')
    .request({
      url: `https://www.googleapis.com/calendar/v3/events?key=${LLAVE}`,
      headers: { Authorization: `Bearer ${LLAVE}` },
      retry: false,
      fetchImplementation: async (u: unknown) => Promise.reject(new Error(`request to ${u} failed, reason: socket hang up`)),
    })
    .catch((e: unknown) => e)
  expect(deGoogle.message).toContain(LLAVE)
  for (const [, registrar] of CAMINOS) {
    const linea = escribir(l => registrar(l, deGoogle))
    expect(linea).not.toContain(LLAVE)
    expect(linea).toContain('www.googleapis.com/calendar/v3/events')
  }
})

it('no toca el error: quien lo registró lo sigue usando igual', () => {
  escribir(l => l.error('x', { error: cortado }))
  expect(cortado.config?.headers?.Authorization).toBe(`Bearer ${LLAVE}`)
})

describe('lo que no es un error de red sale idéntico', () => {
  const circular: Record<string, unknown> = { a: 1 }
  circular.yo = circular
  it.each([
    ['texto', (l: winston.Logger) => l.info('hola')],
    ['con valor', (l: winston.Logger) => l.info('hola %s', 'mundo')],
    [
      'objeto con fecha',
      (l: winston.Logger) => l.info('hola', { venueId: 'v1', cuando: new Date(0), config: { url: '/x', tier: 'PRO' }, n: null }),
    ],
    ['tabla con encabezados', (l: winston.Logger) => l.info('hola', { config: { headers: ['Fecha', 'Total'] }, filas: 15 })],
    ['ajuste con encabezados', (l: winston.Logger) => l.info('hola', { config: { headers: { titulo: 'Ventas' }, tema: 'claro' } })],
    ['tabla con método de cálculo', (l: winston.Logger) => l.info('hola', { config: { headers: { fecha: 'Fecha' }, method: 'sum' } })],
    ['tabla con ruta de informe', (l: winston.Logger) => l.info('hola', { config: { headers: { a: 'A' }, url: '/informes/diario' } })],
    ['circular', (l: winston.Logger) => l.info('hola', { circular })],
    ['Error propio', (l: winston.Logger) => l.error('falló', Object.assign(new Error('x'), { stack: 'pila', code: 'P2002' }))],
  ])('%s', (_n, registrar) => {
    const sinHora = (t: string) => t.replace(/"timestamp":"[^"]+"/, '')
    expect(sinHora(escribir(registrar))).toBe(sinHora(escribir(registrar, false)))
  })
})

it('si algo truena al limpiar, la línea sale con sus textos y sin los datos: nunca tumba el registro', () => {
  const malo = Object.defineProperty({}, 'x', {
    enumerable: true,
    get: () => {
      throw new Error('no')
    },
  })
  const info = { level: 'error', message: 'se registró', venueId: 'v1', malo, [Symbol.for('splat')]: [{ malo }] }
  Object.defineProperty(info, 'x', Object.getOwnPropertyDescriptor(malo, 'x')!)
  expect(sinLlaves().transform(info as any)).toEqual({ level: 'error', message: 'se registró', venueId: 'v1' })
})

it('con un «%%» en el texto winston no copia el dato: tampoco se pierde', () => {
  const linea = escribir(l => l.error('Al 100%% y falló', cortado))
  expect(linea).toContain('ECONNREFUSED')
  expect(linea).not.toContain(LLAVE)
})

describe.each(['production', 'development'])('🔴 la bitácora de verdad en %s', modo => {
  it('ninguna de sus salidas escribe la llave', () => {
    const antes = { ...process.env }
    Object.assign(process.env, { NODE_ENV: modo, LOG_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'registro-')) })
    let real!: winston.Logger
    try {
      jest.isolateModules(() => (real = jest.requireActual('@/config/logger').default))
    } finally {
      process.env = antes
    }
    expect(real.transports.length).toBeGreaterThan(1)
    for (const t of real.transports) {
      const base = { level: 'error', message: 'No se pudo cobrar', [Symbol.for('level')]: 'error' }
      for (const info of [
        { ...base, error: cortado },
        // Así la arma winston con `logger.error('No se pudo cobrar', error)`: copia sus campos y deja el error en los datos sueltos.
        { ...base, ...cortado, message: `No se pudo cobrar ${cortado.message}`, [Symbol.for('splat')]: [cortado] },
      ]) {
        const linea = String((t.format!.transform(info as any, t.format!.options) as any)[Symbol.for('message')])
        expect(linea).toContain('No se pudo cobrar')
        expect(linea).toContain('ECONNREFUSED')
        expect(linea).not.toContain(LLAVE)
      }
    }
    real.close()
  })
})
