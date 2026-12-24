import { normalizeEntrypoint, redactPathSecrets } from '@/observability/entrypoint'
import { redactUrlSecrets } from '@/middlewares/requestLogger'

const TOKEN = 'Zx9_aB-3kLmN0pQrStUvWxYz12345678' // 32 caracteres base64url, como generateTrackingToken()

describe('🔴 el token de seguimiento de un pedido en línea es un secreto (R9)', () => {
  it('se redacta en el seguimiento y en la cancelación', () => {
    expect(normalizeEntrypoint('GET', `/api/v1/public/venues/flautas/ordering/orders/${TOKEN}`)).toBe(
      'GET /api/v1/public/venues/flautas/ordering/orders/:token',
    )
    expect(normalizeEntrypoint('POST', `/api/v1/public/venues/flautas/ordering/orders/${TOKEN}/cancel`)).toBe(
      'POST /api/v1/public/venues/flautas/ordering/orders/:token/cancel',
    )
    expect(redactPathSecrets(`/api/v1/public/venues/flautas/ordering/orders/${TOKEN}`, '[redactado]')).not.toContain(TOKEN)
  })

  it('también con query string y con diagonal final, y en la URL cruda que escribe el log de peticiones', () => {
    expect(normalizeEntrypoint('GET', `/api/v1/public/venues/flautas/ordering/orders/${TOKEN}?utm_source=whatsapp`)).toBe(
      'GET /api/v1/public/venues/flautas/ordering/orders/:token',
    )
    expect(normalizeEntrypoint('GET', `/api/v1/public/venues/flautas/ordering/orders/${TOKEN}/`)).toBe(
      'GET /api/v1/public/venues/flautas/ordering/orders/:token/',
    )
    expect(redactUrlSecrets(`/api/v1/public/venues/flautas/ordering/orders/${TOKEN}?utm_source=whatsapp`)).toBe(
      '/api/v1/public/venues/flautas/ordering/orders/[redactado]?utm_source=whatsapp',
    )
    expect(redactUrlSecrets(`/api/v1/public/venues/flautas/ordering/orders/${TOKEN}/`)).not.toContain(TOKEN)
  })

  it('el código de la reserva de una salida se tapa: una sola etiqueta para todas (hz:a5bfc2b4:D1)', () => {
    const ruta = '/api/v1/public/venues/estudio/ordering/salida/'
    expect(normalizeEntrypoint('GET', `${ruta}RES-AB12CD`)).toBe(`GET ${ruta}:token`)
    expect(normalizeEntrypoint('GET', `${ruta}RES-ZZ99ZZ`)).toBe(`GET ${ruta}:token`)
    expect(redactUrlSecrets(`${ruta}RES-AB12CD`)).toBe(`${ruta}[redactado]`)
    expect(redactUrlSecrets('/api/v1/public/venues/estudio/ordering/menu?salida=RES-AB12CD')).not.toContain('RES-AB12CD')
  })

  it('crear el pedido y las demás rutas de la tienda no cambian', () => {
    expect(normalizeEntrypoint('POST', '/api/v1/public/venues/flautas/ordering/orders')).toBe(
      'POST /api/v1/public/venues/flautas/ordering/orders',
    )
    expect(normalizeEntrypoint('GET', '/api/v1/public/venues/flautas/ordering/menu')).toBe(
      'GET /api/v1/public/venues/flautas/ordering/menu',
    )
  })
})
