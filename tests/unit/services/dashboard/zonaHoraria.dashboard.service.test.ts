// hz:65d26dd8:D1: la zona horaria de una dirección la pide el servidor, con su propia llave de Google.
import express from 'express'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import request from 'supertest'
import { getTimezoneByLocation } from '../../../../src/controllers/dashboard/zonaHoraria.dashboard.controller'
import { validateRequest } from '../../../../src/middlewares/validation'
import { zonaHorariaQuerySchema } from '../../../../src/schemas/dashboard/zonaHoraria.schema'

const LLAVE = 'llave-de-prueba'
const google = jest.fn()
const fetchReal = global.fetch
const llaveReal = process.env.GOOGLE_GEOLOCATION_API_KEY

const app = express()
app.get('/tz', validateRequest(zonaHorariaQuerySchema), getTimezoneByLocation)
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  res.status(err.statusCode ?? 500).json({ message: err.message })
})
const pedir = (query: string) => request(app).get(`/tz${query}`)

beforeEach(() => {
  process.env.GOOGLE_GEOLOCATION_API_KEY = LLAVE
  google.mockReset()
  global.fetch = google as unknown as typeof fetch
})
afterAll(() => {
  global.fetch = fetchReal
  if (llaveReal === undefined) delete process.env.GOOGLE_GEOLOCATION_API_KEY
  else process.env.GOOGLE_GEOLOCATION_API_KEY = llaveReal
})

describe('zona horaria de una dirección', () => {
  it('contesta la zona que da Google para esas coordenadas, y nunca la llave', async () => {
    google.mockResolvedValue({ ok: true, json: async () => ({ status: 'OK', timeZoneId: 'America/Tijuana' }) })
    const r = await pedir('?latitude=32.51&longitude=-117.03')
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ timezone: 'America/Tijuana' })
    const url = new URL(google.mock.calls[0][0])
    expect(url.origin + url.pathname).toBe('https://maps.googleapis.com/maps/api/timezone/json')
    expect(url.searchParams.get('location')).toBe('32.51,-117.03')
    expect(JSON.stringify(r.body)).not.toContain(LLAVE)
  })

  it.each([
    ['Google la niega', () => google.mockResolvedValue({ ok: true, json: async () => ({ status: 'REQUEST_DENIED' }) })],
    ['Google contesta con error', () => google.mockResolvedValue({ ok: false, status: 500, json: async () => ({}) })],
    ['Google no contesta', () => google.mockRejectedValue(new Error('tiempo agotado'))],
  ])('si %s, contesta sin zona: la persona la elige a mano', async (_caso, preparar) => {
    preparar()
    const r = await pedir('?latitude=19.4&longitude=-99.1')
    expect(r.status).toBe(200)
    expect(r.body).toEqual({ timezone: null })
  })

  it('sin llave configurada no llama a Google', async () => {
    delete process.env.GOOGLE_GEOLOCATION_API_KEY
    const r = await pedir('?latitude=19.4&longitude=-99.1')
    expect(r.body).toEqual({ timezone: null })
    expect(google).not.toHaveBeenCalled()
  })

  it.each([
    '',
    '?latitude=19.4',
    '?latitude=&longitude=',
    '?latitude=91&longitude=0',
    '?latitude=0&longitude=181',
    '?latitude=x&longitude=0',
  ])('rechaza coordenadas que no lo son («%s») sin gastar una llamada', async query => {
    expect((await pedir(query)).status).toBe(400)
    expect(google).not.toHaveBeenCalled()
  })

  it('la ruta pide sesión y tiene tope por persona: cada consulta le cuesta a Avoqado', () => {
    const rutas = readFileSync(join(__dirname, '../../../../src/routes/dashboard.routes.ts'), 'utf8')
    const ruta = /router\.get\(\s*'\/timezone',([\s\S]*?)\n\)/.exec(rutas)?.[1] ?? ''
    expect(ruta).toMatch(/^\s*authenticateTokenMiddleware,\s*timezoneRateLimiter,/)
  })
})
