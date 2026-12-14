// hz:6dab954e:D1 — el ayudante que usa el setup de integración para no mandar correo ni WhatsApp reales.
import { LLAVES_DE_ENVIO, quitarLlavesDeEnvio, vaciarLlavesDeEnvio } from '../../__helpers__/sinLlavesDeEnvio'

describe('quitarLlavesDeEnvio', () => {
  it('quita las llaves de envío del entorno, también si traen valor o están vacías', () => {
    const env: NodeJS.ProcessEnv = { RESEND_API_KEY: 'valor', WHATSAPP_ACCESS_TOKEN: '', SUPPORT_WHATSAPP_ACCESS_TOKEN: 'otro' }
    quitarLlavesDeEnvio(env)
    for (const llave of LLAVES_DE_ENVIO) expect(Object.prototype.hasOwnProperty.call(env, llave)).toBe(false)
  })

  it('no toca el resto del entorno', () => {
    const env: NodeJS.ProcessEnv = { RESEND_API_KEY: 'valor', NODE_ENV: 'test', TEST_DATABASE_URL: 'postgres://x', PATH: '/bin' }
    quitarLlavesDeEnvio(env)
    expect(env).toEqual({ NODE_ENV: 'test', TEST_DATABASE_URL: 'postgres://x', PATH: '/bin' })
  })

  it('cubre Resend y los dos tokens de WhatsApp que el servidor usa para mandar', () => {
    expect([...LLAVES_DE_ENVIO].sort()).toEqual(['RESEND_API_KEY', 'SUPPORT_WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_ACCESS_TOKEN'])
  })

  it('sin argumentos limpia process.env', () => {
    const antes = process.env.RESEND_API_KEY
    process.env.RESEND_API_KEY = 'valor'
    try {
      quitarLlavesDeEnvio()
      expect(process.env.RESEND_API_KEY).toBeUndefined()
    } finally {
      if (antes === undefined) delete process.env.RESEND_API_KEY
      else process.env.RESEND_API_KEY = antes
    }
  })
})

describe('vaciarLlavesDeEnvio', () => {
  it('las deja vacías (no borradas) y no toca el resto', () => {
    const env: NodeJS.ProcessEnv = { RESEND_API_KEY: 'valor', NODE_ENV: 'test' }
    vaciarLlavesDeEnvio(env)
    expect(env).toEqual({ RESEND_API_KEY: '', WHATSAPP_ACCESS_TOKEN: '', SUPPORT_WHATSAPP_ACCESS_TOKEN: '', NODE_ENV: 'test' })
  })
})
