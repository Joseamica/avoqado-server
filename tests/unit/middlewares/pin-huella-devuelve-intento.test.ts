/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 3 (Codex plan-c-r3 #15): un rechazo por la huella (quitada o con otra revisión)
 * con el PIN CORRECTO de esa persona no gasta intento. Los limitadores de las rutas del PIN lo devuelven cuando el controlador
 * marca `res.locals.pinAcerto`. Un PIN de otra persona o inventado SÍ gasta, como hoy. Lo que salió bien: el checador lo
 * devuelve; la autorización de gerente, SÓLO la de registrar huellas (`teams:update`: registrar a un equipo pide una por
 * persona). Las demás autorizaciones, el relevo y «no se presentó tarjeta» lo siguen contando (revisión final de la rama #1).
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
  // Sin cuerpo (`permission` no es `teams:update`): la autorización que sale bien SIGUE contando, como en develop.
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
      ? 'lo que sale bien no gasta (el checador desde na526456)'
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

/**
 * Revisión final de la rama #1 (acota Codex código r1 #10): de las autorizaciones de gerente que salen bien, sólo la de registrar
 * huellas (`permission: 'teams:update'`) devuelve su intento: registrar a un equipo pide una por persona. Las demás, y la
 * declaración «no se presentó tarjeta» con `supervisorPin` (TPV y POS, `noInstrumentPinRateLimiter`, la MISMA cubeta), cuentan lo
 * que sale bien como siempre. Un PIN equivocado gasta en todas.
 */
describe('🔴 autorizaciones de gerente: lo que sale bien sólo se devuelve en la de registrar huellas (y la cubeta es una con «no se presentó tarjeta»)', () => {
  function appCompartida() {
    const m = cargarEnProduccion()
    const a = express()
    a.use(express.json())
    const contestar = (req: Request, res: Response) =>
      req.headers['x-caso'] === 'bien' ? res.status(201).json({ ok: true }) : res.status(403).json({ code: 'PIN_INCORRECTO' })
    a.post('/venues/:venueId/override', ...m.pinOverrideRateLimiter, contestar)
    a.post('/venues/:venueId/no-instrument', ...m.noInstrumentPinRateLimiter, contestar)
    return a
  }
  const override = (a: express.Express, caso: 'bien' | 'malo', permission = 'teams:update') =>
    request(a).post('/venues/v1/override').set('x-caso', caso).send({ pin: '1234', permission })
  const declarar = (a: express.Express, caso: 'bien' | 'malo', conPin = true) =>
    request(a)
      .post('/venues/v1/no-instrument')
      .set('x-caso', caso)
      .send(conPin ? { supervisorPin: '1234' } : {})

  it('15 autorizaciones correctas de teams:update no llegan al 429; 11 PIN malos sí', async () => {
    const a = appCompartida()
    for (let i = 0; i < 15; i++) expect((await override(a, 'bien')).status).toBe(201)
    for (let i = 0; i < 10; i++) expect((await override(a, 'malo')).status).toBe(403)
    const siguiente = await override(a, 'malo')
    expect(siguiente.status).toBe(429)
    expect(siguiente.body).toMatchObject({
      code: 'RATE_LIMIT_EXCEEDED',
      message: 'Demasiados intentos de autorización. Espera 15 minutos.',
    })
  })

  it('🔴 11 autorizaciones correctas de OTRO permiso: la 11.ª es 429 (como en develop)', async () => {
    const a = appCompartida()
    for (let i = 0; i < 10; i++) expect((await override(a, 'bien', 'orders:comp')).status).toBe(201)
    expect((await override(a, 'bien', 'orders:comp')).status).toBe(429)
  })

  it('🔴 «no se presentó tarjeta» con supervisorPin cuenta lo que sale bien, en la MISMA cubeta que la autorización', async () => {
    const a = appCompartida()
    // Sin PIN no toca la cubeta, salga como salga.
    for (let i = 0; i < 15; i++) expect((await declarar(a, 'malo', false)).status).toBe(403)
    // 5 declaraciones correctas + 5 autorizaciones correctas de otro permiso llenan la cubeta compartida (10 por IP en producción).
    for (let i = 0; i < 5; i++) expect((await declarar(a, 'bien')).status).toBe(201)
    for (let i = 0; i < 5; i++) expect((await override(a, 'bien', 'orders:comp')).status).toBe(201)
    expect((await declarar(a, 'bien')).status).toBe(429)
    expect((await override(a, 'bien')).status).toBe(429)
  })
})
