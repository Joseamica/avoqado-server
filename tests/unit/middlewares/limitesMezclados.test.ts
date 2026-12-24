/**
 * Alta con código, Tarea 4: el presupuesto de intentos de un correo es UNO solo entre
 * `/onboarding/verify-email` y `/public/alta/verificar` (la MISMA instancia del limitador).
 * 3 intentos en una + 3 en la otra con el mismo correo => el sexto da 429.
 */
import fs from 'fs'
import path from 'path'
import express from 'express'
import request from 'supertest'

type Limites = typeof import('@/middlewares/limitesDeCodigo')

/** Módulo FRESCO (contadores en cero) como se carga en producción: el tope (5) se decide al importar. */
function cargarComoEnProduccion(): Limites {
  const original = process.env.NODE_ENV
  process.env.NODE_ENV = 'production'
  let modulo!: Limites
  try {
    jest.isolateModules(() => {
      modulo = require('@/middlewares/limitesDeCodigo')
    })
  } finally {
    process.env.NODE_ENV = original
  }
  return modulo
}

describe('límites mezclados entre onboarding y alta con código', () => {
  it('3 en /onboarding/verify-email + 3 en /public/alta/verificar con el mismo correo: el sexto da 429', async () => {
    const { limiteIntentosDeCodigo } = cargarComoEnProduccion()
    const app = express()
    app.use(express.json())
    // Mismo cableado que las rutas reales (ver la prueba de código fuente de abajo).
    app.post('/onboarding/verify-email', limiteIntentosDeCodigo, (_q, s) => s.status(400).json({ ok: false }))
    app.post('/public/alta/verificar', limiteIntentosDeCodigo, (_q, s) => s.status(400).json({ ok: false }))

    const cuerpo = { email: 'Mezclado@Example.com' }
    for (let i = 0; i < 3; i++) expect((await request(app).post('/onboarding/verify-email').send(cuerpo)).status).toBe(400)
    for (let i = 0; i < 2; i++) expect((await request(app).post('/public/alta/verificar').send(cuerpo)).status).toBe(400)
    const sexto = await request(app).post('/public/alta/verificar').send(cuerpo)
    expect(sexto.status).toBe(429)
    expect(sexto.body).toEqual({
      success: false,
      code: 'DEMASIADOS_INTENTOS',
      message: 'Hiciste demasiados intentos. Espera 15 minutos y pide un código nuevo.',
    })
    // La otra puerta dice lo mismo: en texto plano, el panel enseñaba «Código inválido o expirado» con el código correcto.
    const onb = await request(app).post('/onboarding/verify-email').send(cuerpo)
    expect(onb.status).toBe(429)
    expect(onb.body).toEqual(sexto.body)
    // Otro correo no se ve afectado.
    expect((await request(app).post('/public/alta/verificar').send({ email: 'otra@example.com' })).status).toBe(400)
  })

  it('tope diario: el intento 16 del mismo correo da 429 en JSON; otro correo no se afecta', async () => {
    const { limiteDiarioDeIntentosDeCodigoEnAlta } = cargarComoEnProduccion()
    const app = express()
    app.use(express.json())
    app.post('/public/alta/verificar', limiteDiarioDeIntentosDeCodigoEnAlta, (_q, s) => s.status(400).json({ ok: false }))
    const cuerpo = { email: 'Diario@Example.com' }
    for (let i = 0; i < 15; i++) expect((await request(app).post('/public/alta/verificar').send(cuerpo)).status).toBe(400)
    const mas = await request(app).post('/public/alta/verificar').send(cuerpo)
    expect(mas.status).toBe(429)
    expect(mas.body).toEqual({
      success: false,
      code: 'DEMASIADOS_INTENTOS',
      message: 'Demasiados intentos con este correo hoy. Pide ayuda en WhatsApp o intenta mañana.',
    })
    expect((await request(app).post('/public/alta/verificar').send({ email: 'otro@example.com' })).status).toBe(400)
  })

  it('tope diario compartido: con el interruptor prendido, 15 intentos repartidos entre las dos rutas agotan el día; apagado, verify-email no lo siente', async () => {
    const { limiteDiarioDeIntentosDeCodigoEnAlta, limiteDiarioSiAltaConCodigo } = cargarComoEnProduccion()
    const app = express()
    app.use(express.json())
    app.post('/onboarding/verify-email', limiteDiarioSiAltaConCodigo, (_q, s) => s.status(400).json({ ok: false }))
    app.post('/public/alta/verificar', limiteDiarioDeIntentosDeCodigoEnAlta, (_q, s) => s.status(400).json({ ok: false }))
    const original = process.env.ALTA_LANDING_CON_CODIGO
    try {
      process.env.ALTA_LANDING_CON_CODIGO = 'true'
      const cuerpo = { email: 'Compartido@Example.com' }
      for (let i = 0; i < 8; i++) expect((await request(app).post('/onboarding/verify-email').send(cuerpo)).status).toBe(400)
      for (let i = 0; i < 7; i++) expect((await request(app).post('/public/alta/verificar').send(cuerpo)).status).toBe(400)
      expect((await request(app).post('/public/alta/verificar').send(cuerpo)).status).toBe(429)
      expect((await request(app).post('/onboarding/verify-email').send(cuerpo)).status).toBe(429)

      process.env.ALTA_LANDING_CON_CODIGO = 'false'
      const otro = { email: 'apagado-diario@example.com' }
      for (let i = 0; i < 20; i++) expect((await request(app).post('/onboarding/verify-email').send(otro)).status).toBe(400)
    } finally {
      if (original === undefined) delete process.env.ALTA_LANDING_CON_CODIGO
      else process.env.ALTA_LANDING_CON_CODIGO = original
    }
  })

  it('recuperar contraseña: el mismo correo con espacios o mayúsculas es UNA cuenta, y uno larguísimo no se guarda ni se registra entero', async () => {
    const { emailRateLimiter } = require('@/middlewares/password-reset-rate-limit.middleware')
    const logger = require('@/config/logger').default
    const avisos = jest.spyOn(logger, 'warn').mockImplementation(() => logger)
    const app = express()
    app.use(express.json())
    app.post('/request-reset', emailRateLimiter, (_q, s) => s.json({ ok: true }))
    const pedir = (email: string) => request(app).post('/request-reset').send({ email })

    for (const e of ['ana@example.com', ' Ana@Example.com', 'ANA@example.com ']) expect((await pedir(e)).status).toBe(200)
    expect((await pedir('ana@example.com')).status).toBe(429)

    const largo = 'a'.repeat(5000)
    for (let i = 0; i < 3; i++) expect((await pedir(largo + i)).status).toBe(200)
    expect((await pedir(largo + 'x')).status).toBe(429)
    expect(JSON.stringify(avisos.mock.calls)).not.toContain('aaaaaaaaaa')
    avisos.mockRestore()
  })

  it('el alta topada lo dice en JSON, con `message`', () => {
    const fuente = fs.readFileSync(path.join(__dirname, '../../../src/routes/onboarding.routes.ts'), 'utf8')
    expect(fuente).toMatch(
      /signupRateLimiter = rateLimit\(\{[^}]*message: \{\s*success: false,\s*code: 'DEMASIADOS_INTENTOS',\s*message: '/,
    )
  })

  it('las rutas REALES usan esas mismas instancias, con la compuerta primero', () => {
    const fuente = (f: string) => fs.readFileSync(path.join(__dirname, '../../../src', f), 'utf8')
    expect(fuente('routes/onboarding.routes.ts')).toMatch(
      /router\.post\('\/verify-email', limiteIntentosDeCodigo, limiteDiarioSiAltaConCodigo,/,
    )
    const publicas = fuente('routes/public.routes.ts')
    expect(publicas).toMatch(
      /router\.post\('\/alta\/verificar', soloConAltaConCodigo, contrasenaValidaEnAlta, limiteIntentosDeCodigo, limiteDiarioDeIntentosDeCodigoEnAlta, validateRequest\(altaVerificarSchema\), verificarAlta\)/,
    )
    expect(publicas).toMatch(
      /router\.post\('\/alta\/reenviar', soloConAltaConCodigo, limiteEnviosDeCodigoEnContacto, validateRequest\(altaReenviarSchema\), reenviarAlta\)/,
    )
  })

  it('con el interruptor APAGADO las dos rutas responden 404 sin consumir el limitador; prendido, pasan', async () => {
    const { limiteIntentosDeCodigo, limiteEnviosDeCodigoEnContacto } = cargarComoEnProduccion()
    const { soloConAltaConCodigo } = require('@/config/altaLandingConCodigo') as typeof import('@/config/altaLandingConCodigo')
    const app = express()
    app.use(express.json())
    // Mismo orden que las rutas reales: compuerta, limitador, controlador.
    app.post('/public/alta/verificar', soloConAltaConCodigo, limiteIntentosDeCodigo, (_q, s) => s.status(400).json({ ok: false }))
    app.post('/public/alta/reenviar', soloConAltaConCodigo, limiteEnviosDeCodigoEnContacto, (_q, s) => s.json({ success: true }))
    const original = process.env.ALTA_LANDING_CON_CODIGO
    const cuerpo = { email: 'apagado@example.com' }
    try {
      process.env.ALTA_LANDING_CON_CODIGO = 'false'
      for (let i = 0; i < 8; i++) expect((await request(app).post('/public/alta/verificar').send(cuerpo)).status).toBe(404)
      for (let i = 0; i < 5; i++) expect((await request(app).post('/public/alta/reenviar').send(cuerpo)).status).toBe(404)
      process.env.ALTA_LANDING_CON_CODIGO = 'true'
      // Nada se gastó mientras estuvo apagado: los 5 intentos y los 3 envíos completos siguen disponibles.
      for (let i = 0; i < 5; i++) expect((await request(app).post('/public/alta/verificar').send(cuerpo)).status).toBe(400)
      for (let i = 0; i < 3; i++) expect((await request(app).post('/public/alta/reenviar').send(cuerpo)).status).toBe(200)
    } finally {
      if (original === undefined) delete process.env.ALTA_LANDING_CON_CODIGO
      else process.env.ALTA_LANDING_CON_CODIGO = original
    }
  })

  it('una contraseña rechazada NO gasta intentos: 6 con «12345678» dan 400 CONTRASENA_INVALIDA y la siguiente buena no da 429', async () => {
    const { contrasenaValidaEnAlta, limiteIntentosDeCodigo, limiteDiarioDeIntentosDeCodigoEnAlta } = cargarComoEnProduccion()
    const app = express()
    app.use(express.json())
    app.post('/public/alta/verificar', contrasenaValidaEnAlta, limiteIntentosDeCodigo, limiteDiarioDeIntentosDeCodigoEnAlta, (_q, s) =>
      s.status(400).json({ ok: false }),
    )
    const email = 'contra@example.com'
    for (let i = 0; i < 6; i++) {
      const r = await request(app).post('/public/alta/verificar').send({ email, codigo: '123456', password: '12345678' })
      expect(r.status).toBe(400)
      expect(r.body).toEqual({ success: false, code: 'CONTRASENA_INVALIDA', message: 'Esa contraseña es muy común. Elige otra.' })
    }
    const buena = await request(app).post('/public/alta/verificar').send({ email, codigo: '123456', password: 'Una-contrasena-larga-1' })
    expect(buena.status).toBe(400)
    expect(buena.body).toEqual({ ok: false }) // llegó al final de la cadena: ningún 429
  })
})
