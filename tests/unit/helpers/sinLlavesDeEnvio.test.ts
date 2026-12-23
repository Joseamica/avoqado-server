// hz:6dab954e:D1 — el ayudante que usan los setups de unitarias e integración para no mandar correo ni WhatsApp reales.
import { LLAVES_DE_ENVIO, vaciarLlavesDeEnvio } from '../../__helpers__/sinLlavesDeEnvio'

describe('vaciarLlavesDeEnvio', () => {
  it('cubre Resend y los dos tokens de WhatsApp que el servidor usa para mandar', () => {
    expect([...LLAVES_DE_ENVIO].sort()).toEqual(['RESEND_API_KEY', 'SUPPORT_WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_ACCESS_TOKEN'])
  })

  it('las deja vacías (no borradas) y no toca el resto', () => {
    const env: NodeJS.ProcessEnv = { RESEND_API_KEY: 'valor', NODE_ENV: 'test' }
    vaciarLlavesDeEnvio(env)
    expect(env).toEqual({ RESEND_API_KEY: '', WHATSAPP_ACCESS_TOKEN: '', SUPPORT_WHATSAPP_ACCESS_TOKEN: '', NODE_ENV: 'test' })
  })
})
