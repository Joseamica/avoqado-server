/**
 * The entry point is the label an investigation filters by: "show me everything that came
 * through POST /api/v1/tpv/payments". That only works if the label is stable.
 *
 * Left raw, `/api/v1/orders/cmr123` and `/api/v1/orders/cmr456` would be two different
 * entry points, and the question "how often does this endpoint fail" becomes unanswerable.
 *
 * The second job is privacy: query strings in this platform carry emails, RFCs and tokens.
 * They must not survive into a log field.
 */

import { normalizeEntrypoint, redactPathSecrets } from '@/observability/entrypoint'

describe('normalizeEntrypoint', () => {
  it('uppercases the method and keeps a plain path', () => {
    expect(normalizeEntrypoint('post', '/api/v1/tpv/payments')).toBe('POST /api/v1/tpv/payments')
  })

  it('replaces a cuid segment, which is what this schema uses everywhere', () => {
    expect(normalizeEntrypoint('GET', '/api/v1/orders/cmrb9clsl0001c9126obyxp2q')).toBe('GET /api/v1/orders/:id')
  })

  it('replaces a uuid segment', () => {
    expect(normalizeEntrypoint('GET', '/api/v1/venues/3f2504e0-4f89-41d3-9a0c-0305e82c3301/staff')).toBe('GET /api/v1/venues/:id/staff')
  })

  it('replaces a numeric id segment', () => {
    expect(normalizeEntrypoint('DELETE', '/api/v1/tables/4218')).toBe('DELETE /api/v1/tables/:id')
  })

  it('replaces every id in a path with more than one', () => {
    expect(normalizeEntrypoint('GET', '/api/v1/venues/cmrb9clsl0001c9126obyxp2q/orders/cmrb9clsl0001c9126obyxp3z')).toBe(
      'GET /api/v1/venues/:id/orders/:id',
    )
  })

  it('🔴 drops the query string entirely — it carries emails, RFCs and tokens', () => {
    expect(normalizeEntrypoint('GET', '/api/v1/customers?email=cliente@ejemplo.com&rfc=AAA010101AAA')).toBe('GET /api/v1/customers')
  })

  it('keeps the version segment, which is not an id', () => {
    expect(normalizeEntrypoint('GET', '/api/v1/health')).toBe('GET /api/v1/health')
  })

  it('keeps a venue slug: a small stable set, and useful to see', () => {
    expect(normalizeEntrypoint('GET', '/api/v1/venues/mindform-hidrogeno/menu')).toBe('GET /api/v1/venues/mindform-hidrogeno/menu')
  })

  it('keeps ordinary resource names that merely contain digits', () => {
    expect(normalizeEntrypoint('GET', '/api/v1/cfdi40/status')).toBe('GET /api/v1/cfdi40/status')
  })

  it('handles the root path', () => {
    expect(normalizeEntrypoint('GET', '/')).toBe('GET /')
  })

  it('🔴 collapses the same endpoint hit with different ids into one label', () => {
    const first = normalizeEntrypoint('GET', '/api/v1/orders/cmrb9clsl0001c9126obyxp2q')
    const second = normalizeEntrypoint('GET', '/api/v1/orders/cmk8aaaaa0001c9126obyxp3z')
    expect(first).toBe(second)
  })

  // nuevo — conector de pases: el segmento `:token` ES el secreto (el proveedor no firma)
  describe('🔴 secretos en la ruta', () => {
    const TOKEN = 'Zx9_aB-3kLmN0pQrStUvWxYz1234567890abcdEFGH' // base64url de 32 bytes, como newWebhookToken()

    it('colapsa el token del webhook de pases a :token', () => {
      expect(normalizeEntrypoint('POST', `/api/v1/webhooks/aggregators/totalpass/${TOKEN}/booking`)).toBe(
        'POST /api/v1/webhooks/aggregators/totalpass/:token/booking',
      )
    })

    it('aunque el token tenga forma de id, o la ruta venga en otras mayúsculas', () => {
      expect(normalizeEntrypoint('POST', '/api/v1/webhooks/aggregators/wellhub/4218/checkin')).toBe(
        'POST /api/v1/webhooks/aggregators/wellhub/:token/checkin',
      )
      const r = normalizeEntrypoint('POST', `/api/v1/Webhooks/AGGREGATORS/totalpass/${TOKEN}/booking?x=1`)
      expect(r).not.toContain(TOKEN)
    })

    // 1b S6 — la página pública del regalo: el `pageToken` es la llave de la tarjeta
    it('colapsa el pageToken de la página pública del regalo a :token, con o sin query', () => {
      const pageToken = 'Xk3pQ9vLmN2rT8wYz5aB7cD1eF4gH6jK0sU'
      expect(normalizeEntrypoint('GET', `/api/v1/public/gift-cards/${pageToken}`)).toBe('GET /api/v1/public/gift-cards/:token')
      expect(normalizeEntrypoint('GET', `/api/v1/public/gift-cards/${pageToken}?x=1`)).toBe('GET /api/v1/public/gift-cards/:token')
    })

    // Encargos: la llave de la liga lee la cotización y la aprueba
    it('colapsa la llave de la liga del encargo a :token, al leer y al aprobar', () => {
      const llave = 'Liga'.repeat(8)
      expect(normalizeEntrypoint('GET', `/api/v1/public/work-orders/${llave}?x=1`)).toBe('GET /api/v1/public/work-orders/:token')
      expect(normalizeEntrypoint('POST', `/api/v1/public/work-orders/${llave}/approve`)).toBe(
        'POST /api/v1/public/work-orders/:token/approve',
      )
      expect(normalizeEntrypoint('GET', `/api/v1/PUBLIC//Work-Orders/${llave}%`)).toBe('GET /api/v1/PUBLIC//Work-Orders/:token')
      // La del panel lleva ids, no llaves.
      expect(redactPathSecrets('/api/v1/dashboard/venues/v1/work-orders/e1', ':token')).toBe('/api/v1/dashboard/venues/v1/work-orders/e1')
    })

    // 1b S6 m1 — Express sirve `/public//gift-cards/<token>` (el montaje se come la barra de más): el secreto se tapa igual
    it('🔴 con barras repetidas también colapsa el secreto a :token, en toda la familia', () => {
      const pageToken = 'Xk3pQ9vLmN2rT8wYz5aB7cD1eF4gH6jK0sU'
      const tracking = 'Tr4ck1ngT0k3nDelPedido_EnLinea-abcdefgh'
      expect(normalizeEntrypoint('GET', `/api/v1/public//gift-cards/${pageToken}`)).toBe('GET /api/v1/public//gift-cards/:token')
      expect(normalizeEntrypoint('GET', `/api/v1/public/gift-cards//${pageToken}?x=1`)).toBe('GET /api/v1/public/gift-cards//:token')
      expect(normalizeEntrypoint('GET', `/api/v1/public/venues/x/ordering//orders/${tracking}`)).toBe(
        'GET /api/v1/public/venues/x/ordering//orders/:token',
      )
      expect(normalizeEntrypoint('POST', `/api/v1/webhooks//aggregators/totalpass/${TOKEN}/booking`)).toBe(
        'POST /api/v1/webhooks//aggregators/totalpass/:token/booking',
      )
    })

    it('un segmento vacío donde va el proveedor sigue tapando el token (como antes de S6 m1)', () => {
      // Antes el `*` casaba con el segmento vacío y el token era el siguiente: colapsar las barras lo habría destapado.
      expect(redactPathSecrets(`/api/v1/webhooks/aggregators//${TOKEN}/booking`, ':token')).not.toContain(TOKEN)
    })

    it('una ruta SIN secreto con barras repetidas no cambia de forma (las métricas por entrypoint siguen igual)', () => {
      expect(normalizeEntrypoint('GET', '/api/v1//orders/cmrb9clsl0001c9126obyxp2q')).toBe('GET /api/v1//orders/:id')
      expect(redactPathSecrets('/api/v1//public//receipt/abc', ':token')).toBe('/api/v1//public//receipt/abc')
    })

    it('la ruta de tarjetas del POS conserva su :id (no es un secreto)', () => {
      expect(normalizeEntrypoint('POST', '/api/v1/mobile/venues/v1/gift-cards/cm2k9x0ab0001c912abcdefgh/resend')).toBe(
        'POST /api/v1/mobile/venues/v1/gift-cards/:id/resend',
      )
    })

    it('redactPathSecrets no toca otras rutas', () => {
      expect(redactPathSecrets('/api/v1/webhooks/delivery/rappi/new-order', ':token')).toBe('/api/v1/webhooks/delivery/rappi/new-order')
      expect(redactPathSecrets('/api/v1/webhooks/aggregators', ':token')).toBe('/api/v1/webhooks/aggregators')
    })
  })
})
