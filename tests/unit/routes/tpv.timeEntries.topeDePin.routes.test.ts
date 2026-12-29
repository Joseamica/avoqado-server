/**
 * Entrada y salida en la terminal: tope de PIN equivocados por persona (hz:4c6cc82a:D15).
 *
 * Router, `validateVenueAccess`, limitadores y controlador REALES; se mockean la sesión (por encabezado), prisma y el servicio, que
 * contesta como el de verdad: 401 con el PIN equivocado, 400 si ya había entrada. Cada prueba usa a SU gente: la cuenta es del módulo.
 * El mismo recorrido contra Postgres: `tests/integration/tpv/topeDePinDelChecador.http.integration.test.ts`.
 */
import type { Server } from 'http'
import express from 'express'
import request from 'supertest'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    const ctx = req.headers['x-test-auth-context']
    if (ctx) req.authContext = JSON.parse(ctx as string)
    next()
  },
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { terminal: { findFirst: jest.fn(async () => null) }, staffVenue: { findFirst: jest.fn(async () => null) } },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/tpv/time-entry.tpv.service', () => ({ clockIn: jest.fn(), clockOut: jest.fn() }))

import { BadRequestError, UnauthorizedError } from '@/errors/AppError'
import * as timeEntryService from '@/services/tpv/time-entry.tpv.service'
import tpvRouter from '@/routes/tpv.routes'

const SUCURSAL = 'venue-1'
const PIN_BUENO = '4321'
const MAX = 10
const DIA = 24 * 60 * 60 * 1000

let server: Server
beforeAll(() => {
  const app = express()
  app.use(express.json())
  app.use('/tpv', tpvRouter)
  app.use((err: any, _req: any, res: any, _next: any) => res.status(err?.statusCode || 500).json({ message: err?.message }))
  server = app.listen(0)
})
afterAll(done => {
  server.close(done)
})

const contesta = async ({ pin, jobRole }: any) => {
  if (jobRole === 'falla') throw new Error('sin base')
  if (pin !== PIN_BUENO) throw new UnauthorizedError('PIN inválido')
  if (jobRole === 'yaAdentro') throw new BadRequestError('El empleado ya tiene entrada registrada. Primero marca la salida.')
  return { id: 'te-1' } as any
}
beforeEach(() => {
  jest.mocked(timeEntryService.clockIn).mockReset().mockImplementation(contesta)
  jest.mocked(timeEntryService.clockOut).mockReset().mockImplementation(contesta)
})
afterEach(() => jest.restoreAllMocks())

type Extra = { a?: string; ruta?: 'clock-in' | 'clock-out'; sucursal?: string; terminal?: string; sesion?: object; cuerpo?: object }
/** `quien` tiene la sesión; `a` es de quien es la checada (por omisión, la suya). */
const checar = (quien: string, pin: unknown, extra: Extra = {}) => {
  const venueId = extra.sucursal ?? SUCURSAL
  const sesion = { userId: quien, orgId: 'o', venueId, role: 'WAITER', terminalSerialNumber: extra.terminal ?? 'T1', ...extra.sesion }
  return request(server)
    .post(`/tpv/venues/${venueId}/time-entries/${extra.ruta ?? 'clock-in'}`)
    .set('x-test-auth-context', JSON.stringify(sesion))
    .send({ staffId: extra.a ?? quien, pin, ...extra.cuerpo })
    .then(r => r)
}
const pinMalo = (n: number) => String(9000 + n)
const agotar = async (quien: string, extra: Extra = {}) => {
  for (let i = 0; i < MAX; i++) expect((await checar(quien, pinMalo(i), extra)).status).toBe(401)
}

describe('el tope: 10 PIN equivocados distintos en 24 h por persona', () => {
  it('el siguiente contesta 429, y con el PIN bueno contesta lo mismo sin llegar al servicio', async () => {
    await agotar('tope')
    const malo = await checar('tope', pinMalo(MAX))
    jest.mocked(timeEntryService.clockIn).mockClear()
    const bueno = await checar('tope', PIN_BUENO)

    expect([malo.status, bueno.status]).toEqual([429, 429])
    expect(bueno.body).toEqual({
      error: 'RATE_LIMIT_EXCEEDED',
      code: 'RATE_LIMIT_EXCEEDED',
      message:
        'No quedó registrada la entrada o salida: hubo demasiados PIN equivocados. Vuelve a intentar en 24 horas o pídele a tu gerente que la registre.',
      retryAfter: expect.any(Number),
    })
    expect(bueno.body.message).toBe(malo.body.message)
    expect(bueno.body.retryAfter).toBeGreaterThan(24 * 3600 - 60)
    expect(bueno.body.retryAfter).toBeLessThanOrEqual(24 * 3600)
    expect(timeEntryService.clockIn).not.toHaveBeenCalled()
  })

  it('el aviso dice lo que falta: «1 hora» al final, y al día siguiente se puede otra vez', async () => {
    const real = Date.now()
    let adelanto = 0
    jest.spyOn(Date, 'now').mockImplementation(() => real + adelanto)
    await agotar('dia')
    adelanto = DIA - 30 * 60 * 1000
    expect((await checar('dia', PIN_BUENO)).body.message).toContain('Vuelve a intentar en 1 hora o pídele')
    adelanto = DIA + 60_000
    expect((await checar('dia', PIN_BUENO)).status).toBe(201)
  })

  it('entrada y salida son la misma cuenta, y es una sola aunque cambie la persona de la checada', async () => {
    for (let i = 0; i < MAX; i++) {
      const ruta = i % 2 ? 'clock-out' : 'clock-in'
      expect((await checar('reparte', pinMalo(i), { ruta, a: `companero-${i}` })).status).toBe(401)
    }
    expect((await checar('reparte', pinMalo(0), { a: 'companero-nuevo' })).status).toBe(429)
    expect((await checar('reparte', PIN_BUENO, { ruta: 'clock-out' })).status).toBe(429)
  })

  it('otra terminal, otra sesión u otra sucursal no estrenan cuenta', async () => {
    await agotar('viaja')
    expect((await checar('viaja', PIN_BUENO, { terminal: 'T2' })).status).toBe(429)
    expect((await checar('viaja', PIN_BUENO, { sucursal: 'venue-2', sesion: { sid: 'otra' } })).status).toBe(429)
  })

  it('30 a la vez: sólo 10 llegan al servicio', async () => {
    const todas = await Promise.all(Array.from({ length: 30 }, (_, i) => checar('paralelo', pinMalo(i))))
    expect(todas.filter(r => r.status === 401)).toHaveLength(MAX)
    expect(todas.filter(r => r.status === 429)).toHaveLength(20)
    expect(timeEntryService.clockIn).toHaveBeenCalledTimes(MAX)
  })

  it('con «ver como», la cuenta es de quien está detrás', async () => {
    await agotar('vista', { sesion: { realUserId: 'soporte' } })
    expect((await checar('vista', PIN_BUENO)).status).toBe(201)
    expect((await checar('otra-vista', PIN_BUENO, { sesion: { realUserId: 'soporte' } })).status).toBe(429)
  })
})

describe('a quien checa bien no lo frena', () => {
  it('20 personas seguidas con una sola sesión, tres de ellas con un error de dedo', async () => {
    for (let i = 0; i < 20; i++) {
      if (i % 7 === 0) expect((await checar('turno', pinMalo(i), { a: `empleada-${i}` })).status).toBe(401)
      expect((await checar('turno', PIN_BUENO, { a: `empleada-${i}` })).status).toBe(201)
    }
  })

  it('una persona frenada no frena a otra en la misma terminal, ni a la persona de esas checadas', async () => {
    await agotar('frenada', { a: 'companera' })
    expect((await checar('companera', PIN_BUENO)).status).toBe(201)
    expect((await checar('companera', PIN_BUENO, { terminal: 'T2', ruta: 'clock-out' })).status).toBe(200)
  })

  it('las buenas no gastan ni borran los fallos', async () => {
    for (let i = 0; i < MAX - 1; i++) await checar('mezcla', pinMalo(i))
    for (let i = 0; i < 15; i++) expect((await checar('mezcla', PIN_BUENO)).status).toBe(201)
    expect((await checar('mezcla', pinMalo(MAX))).status).toBe(401)
    expect((await checar('mezcla', PIN_BUENO)).status).toBe(429)
  })

  it('«ya tiene entrada» (400) y un error del servidor (500) no gastan', async () => {
    for (let i = 0; i < 15; i++) expect((await checar('ya', PIN_BUENO, { cuerpo: { jobRole: 'yaAdentro' } })).status).toBe(400)
    for (let i = 0; i < 15; i++) expect((await checar('ya', pinMalo(i), { cuerpo: { jobRole: 'falla' } })).status).toBe(500)
    expect((await checar('ya', PIN_BUENO)).status).toBe(201)
  })

  it('la terminal reenvía sola el mismo PIN tras un 401: cuenta una vez', async () => {
    for (let i = 0; i < 21; i++) expect((await checar('reenvio', '9999')).status).toBe(401)
    expect((await checar('reenvio', PIN_BUENO)).status).toBe(201)
    for (let i = 0; i < MAX - 1; i++) expect((await checar('reenvio', pinMalo(i))).status).toBe(401)
    expect((await checar('reenvio', PIN_BUENO)).status).toBe(429)
  })

  it('dos PIN viejos reenviados por turnos desde dos terminales cuentan dos, no cada vez', async () => {
    for (let i = 0; i < 12; i++) expect((await checar('alterna', i % 2 ? '9998' : '9999')).status).toBe(401)
    for (let i = 0; i < MAX - 3; i++) expect((await checar('alterna', pinMalo(i))).status).toBe(401)
    expect((await checar('alterna', PIN_BUENO)).status).toBe(201)
    expect((await checar('alterna', pinMalo(MAX))).status).toBe(401)
    expect((await checar('alterna', PIN_BUENO)).status).toBe(429)
  })

  it('el que se frena mientras otra checada buena va en camino no gasta el último intento', async () => {
    for (let i = 0; i < MAX - 1; i++) await checar('en-camino', pinMalo(i))
    let termina = () => {}
    const llego = new Promise<void>(yaLlego => {
      jest.mocked(timeEntryService.clockIn).mockImplementationOnce(async () => {
        yaLlego()
        await new Promise<void>(r => (termina = r))
        return { id: 'te-1' } as any
      })
    })
    const primera = checar('en-camino', PIN_BUENO)
    await llego
    expect((await checar('en-camino', PIN_BUENO)).status).toBe(429)
    termina()
    expect((await primera).status).toBe(201)
    expect((await checar('en-camino', PIN_BUENO)).status).toBe(201)
  })

  it('al día siguiente el PIN de ayer vuelve a contar: su recuerdo caduca con la cuenta', async () => {
    const real = Date.now()
    let adelanto = 0
    jest.spyOn(Date, 'now').mockImplementation(() => real + adelanto)
    expect((await checar('ayer', '9999')).status).toBe(401)
    adelanto = DIA + 60_000
    expect((await checar('ayer', '9999')).status).toBe(401)
    for (let i = 0; i < MAX - 1; i++) expect((await checar('ayer', pinMalo(i))).status).toBe(401)
    expect((await checar('ayer', PIN_BUENO)).status).toBe(429)
  })

  it('un PIN que falló al final de la cuenta de ayer vuelve a contar en la de hoy', async () => {
    const real = Date.now()
    let adelanto = 0
    jest.spyOn(Date, 'now').mockImplementation(() => real + adelanto)
    expect((await checar('cruce', '9999')).status).toBe(401)
    adelanto = DIA - 60_000
    expect((await checar('cruce', '9998')).status).toBe(401)
    adelanto = DIA + 60_000
    expect((await checar('cruce', '9998')).status).toBe(401)
    for (let i = 0; i < MAX - 1; i++) expect((await checar('cruce', pinMalo(i))).status).toBe(401)
    expect((await checar('cruce', PIN_BUENO)).status).toBe(429)
  })

  it('el mismo PIN en otra sucursal sí cuenta: allá es otra ficha', async () => {
    expect((await checar('dos-sucursales', '9999')).status).toBe(401)
    expect((await checar('dos-sucursales', '9999', { sucursal: 'venue-2' })).status).toBe(401)
    for (let i = 0; i < MAX - 2; i++) expect((await checar('dos-sucursales', pinMalo(i))).status).toBe(401)
    expect((await checar('dos-sucursales', PIN_BUENO)).status).toBe(429)
  })

  it('un PIN que no es texto cuenta como equivocado, por hondo que venga anidado', async () => {
    const hondo = 40_000
    const sesion = { userId: 'anidado', orgId: 'o', venueId: SUCURSAL, role: 'WAITER', terminalSerialNumber: 'T1' }
    const r = await request(server)
      .post(`/tpv/venues/${SUCURSAL}/time-entries/clock-in`)
      .set('x-test-auth-context', JSON.stringify(sesion))
      .set('Content-Type', 'application/json')
      .send(`{"staffId":"anidado","pin":${'['.repeat(hondo)}${']'.repeat(hondo)}}`)
    expect(r.status).toBe(401)
    for (let i = 0; i < MAX - 1; i++) expect((await checar('anidado', pinMalo(i))).status).toBe(401)
    expect((await checar('anidado', PIN_BUENO)).status).toBe(429)
  })

  it('el mismo PIN con otra persona sí cuenta', async () => {
    for (let i = 0; i < MAX; i++) expect((await checar('mismo-pin', '9999', { a: `companero-${i}` })).status).toBe(401)
    expect((await checar('mismo-pin', PIN_BUENO)).status).toBe(429)
  })
})
