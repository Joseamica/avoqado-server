/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 3 (Codex plan-c-r3 #15): un rechazo por la huella (quitada o con otra revisión)
 * con el PIN CORRECTO de esa persona no gasta intento. Los limitadores de las rutas del PIN lo devuelven cuando el controlador
 * marca `res.locals.pinAcerto`. Un PIN de otra persona o inventado SÍ gasta, como hoy; y lo que salió bien sigue como siempre
 * (el checador lo devuelve; el relevo y la autorización de gerente lo cuentan).
 */
import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

type Caso = 'bien' | 'pin-ajeno' | 'pin-correcto-rechazado'

function cargarEnProduccion() {
  const antes = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  let m: any
  jest.isolateModules(() => {
    m = require('../../../src/middlewares/pin-login-rate-limit.middleware')
  })
  process.env.NODE_ENV = antes
  return m
}

/** La ruta contesta como las reales: según el caso, 200, un PIN ajeno (422) o un PIN correcto rechazado por la huella (422 + `pinAcerto`). */
function app(limitadores: any[]) {
  const a = express()
  a.use((req: Request, _res: Response, next: NextFunction) => {
    ;(req as any).authContext = { sid: req.headers['x-sid'] }
    next()
  })
  a.post('/venues/:venueId/ruta', ...limitadores, (req: Request, res: Response) => {
    const caso = req.headers['x-caso'] as Caso
    if (caso === 'bien') return res.status(200).json({ ok: true })
    if (caso === 'pin-correcto-rechazado') res.locals.pinAcerto = true
    return res.status(422).json({ code: 'HUELLA_PIN_VIEJO' })
  })
  return a
}

const llamar = (a: express.Express, caso: Caso, sid = 's1') => request(a).post('/venues/v1/ruta').set('x-sid', sid).set('x-caso', caso)
const veces = async (a: express.Express, n: number, caso: Caso, sid?: string) => {
  const estados: number[] = []
  for (let i = 0; i < n; i++) estados.push((await llamar(a, caso, sid)).status)
  return estados
}

const LIMITADORES = [
  ['checador (pinLoginRateLimiter)', 'pinLoginRateLimiter', true],
  ['cambiar de usuario y destapar el candado (pinSwitchUserRateLimiter)', 'pinSwitchUserRateLimiter', false],
  ['autorización de gerente (pinOverrideRateLimiter)', 'pinOverrideRateLimiter', false],
] as const

describe.each(LIMITADORES)('%s', (_nombre, llave, devuelveLoQueSaleBien) => {
  const montar = () => app([].concat(cargarEnProduccion()[llave]))

  it('🔴 un rechazo de huella con el PIN CORRECTO no gasta intento: 30 seguidos y ninguno es 429', async () => {
    const a = montar()
    expect(new Set(await veces(a, 30, 'pin-correcto-rechazado'))).toEqual(new Set([422]))
    // …y el cupo completo sigue ahí: 10 PIN ajenos pasan y el siguiente es 429.
    expect(new Set(await veces(a, 10, 'pin-ajeno'))).toEqual(new Set([422]))
    expect((await llamar(a, 'pin-ajeno')).status).toBe(429)
  })

  it('🔑 un PIN de otra persona o inventado SÍ gasta, como hoy: el 11.º en producción es 429', async () => {
    const a = montar()
    expect(new Set(await veces(a, 10, 'pin-ajeno'))).toEqual(new Set([422]))
    const siguiente = await llamar(a, 'pin-ajeno')
    expect(siguiente.status).toBe(429)
    expect(siguiente.body.code).toBe('RATE_LIMIT_EXCEEDED')
  })

  it('🔴 intentos mezclados: sólo los ajenos cuentan (5 ajenos + 20 con PIN correcto + 5 ajenos ⇒ el siguiente es 429)', async () => {
    const a = montar()
    expect(new Set(await veces(a, 5, 'pin-ajeno'))).toEqual(new Set([422]))
    expect(new Set(await veces(a, 20, 'pin-correcto-rechazado'))).toEqual(new Set([422]))
    expect(new Set(await veces(a, 5, 'pin-ajeno'))).toEqual(new Set([422]))
    // Tampoco el que trae el PIN correcto se cuela: el tope ya está lleno al ENTRAR.
    expect((await llamar(a, 'pin-correcto-rechazado')).status).toBe(429)
    expect((await llamar(a, 'pin-ajeno')).status).toBe(429)
  })

  it(
    devuelveLoQueSaleBien
      ? 'lo que sale bien sigue sin gastar (el checador, como desde na526456)'
      : 'lo que sale bien SIGUE contando, como hoy: el 11.º en producción es 429',
    async () => {
      const a = montar()
      const estados = await veces(a, 11, 'bien')
      if (devuelveLoQueSaleBien) expect(new Set(estados)).toEqual(new Set([200]))
      else expect(estados).toEqual([...Array(10).fill(200), 429])
    },
  )
})

describe('el rechazo con el PIN correcto sólo se devuelve en SU ventana y una vez', () => {
  it('cada petición devuelve un solo intento (no regala cupo extra)', async () => {
    const a = app([].concat(cargarEnProduccion().pinSwitchUserRateLimiter))
    // 9 ajenos gastan 9; 50 correctos-rechazados entran y salen sin dejar rastro; queda UN intento.
    await veces(a, 9, 'pin-ajeno')
    await veces(a, 50, 'pin-correcto-rechazado')
    expect((await llamar(a, 'pin-ajeno')).status).toBe(422)
    expect((await llamar(a, 'pin-ajeno')).status).toBe(429)
  })
})
