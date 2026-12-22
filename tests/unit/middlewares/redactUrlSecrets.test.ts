/**
 * El log NUNCA debe llevar credenciales en la URL.
 *
 * Hallado por auditoría externa el 2026-08-20: el request logger escribe `req.url` completo
 * en `Request Start` y `Request End`. El callback de OAuth de Uber recibe
 * `?code=…&state=…` — o sea, el código de autorización de un solo uso quedaba en texto
 * plano en el log, y con él se puede canjear un token si alguien lo lee antes de que expire.
 */
import { redactUrlSecrets } from '@/middlewares/requestLogger'

describe('redactUrlSecrets', () => {
  it('🔴 redacta el `code` de OAuth', () => {
    const r = redactUrlSecrets('/api/v1/delivery/uber/oauth/callback?code=crd.EA.CAESEDSg&state=abc.def')
    expect(r).not.toContain('crd.EA.CAESEDSg')
    expect(r).toContain('code=%5Bredactado%5D')
  })

  it('🔴 el WhatsApp de ventas: la consulta va entera (teléfono, búsqueda y cursor), con cualquier mayúscula', () => {
    expect(redactUrlSecrets('/api/v1/crm/whatsapp/messages?phone=%2B525512345678&cursor=abc')).toBe(
      '/api/v1/crm/whatsapp/messages?[redactado]',
    )
    expect(redactUrlSecrets('/api/v1/Crm/WhatsApp/chats?q=Ana&sinProspecto=true')).toBe('/api/v1/Crm/WhatsApp/chats?[redactado]')
    // Las demás rutas del CRM siguen legibles.
    expect(redactUrlSecrets('/api/v1/crm/accounts?q=Cafe')).toBe('/api/v1/crm/accounts?q=Cafe')
  })

  it('🔴 redacta el `state`', () => {
    expect(redactUrlSecrets('/x?state=abc123.mac')).not.toContain('abc123.mac')
  })

  it('🔴 redacta el `intent` de la conexión de Uber: el enlace firmado es una credencial durante 10 minutos', () => {
    const r = redactUrlSecrets('/api/v1/delivery/uber/oauth/start?intent=cmint123.firmaHmacBase64url')
    expect(r).not.toContain('cmint123')
    expect(r).not.toContain('firmaHmacBase64url')
    expect(r).toContain('intent=%5Bredactado%5D')
  })

  it('🔴 Planes libres (Codex código r1 #4): redacta la `liga` de un plan oculto; el resto de la consulta queda legible', () => {
    const r = redactUrlSecrets('/api/v1/onboarding/organizations/org_1/progress?liga=ligaDePlanOculto_12345&step=plan')
    expect(r).not.toContain('ligaDePlanOculto_12345')
    expect(r).toContain('liga=%5Bredactado%5D')
    expect(r).toContain('step=plan')
    expect(redactUrlSecrets('/api/v1/public/plan-offer?LIGA=otraLiga_000000000001')).not.toContain('otraLiga_000000000001')
  })

  it('🔴 redacta el `hmac` del callback de Shopify; el resto de la consulta queda legible', () => {
    const hmac = '700e2dadb827fcc8609e9d5ce208b2e9cdaab9df07390d2cbca10d7c328fc4bf'
    const r = redactUrlSecrets(`/api/v1/shopify/oauth/callback?code=c1&hmac=${hmac}&shop=t.myshopify.com&state=s&timestamp=1`)
    expect(r).not.toContain(hmac)
    expect(r).toContain('hmac=%5Bredactado%5D')
    expect(r).toContain('shop=t.myshopify.com')
  })

  it('redacta tokens, secretos y contraseñas por cualquiera de sus nombres comunes', () => {
    const r = redactUrlSecrets('/x?access_token=A&refresh_token=B&client_secret=C&password=D&api_key=E&signature=F')
    for (const secreto of ['=A', '=B', '=C', '=D', '=E', '=F']) expect(r).not.toContain(secreto)
  })

  it('no distingue mayúsculas: `?CODE=` también se redacta', () => {
    expect(redactUrlSecrets('/x?CODE=secreto')).not.toContain('secreto')
  })

  it('deja intactos los parámetros inofensivos', () => {
    const r = redactUrlSecrets('/api/v1/orders?page=2&from=2026-08-01&venueId=cmr123')
    expect(r).toBe('/api/v1/orders?page=2&from=2026-08-01&venueId=cmr123')
  })

  it('una URL sin query string pasa sin tocarse', () => {
    expect(redactUrlSecrets('/api/v1/orders')).toBe('/api/v1/orders')
  })

  it('conserva la ruta y el resto de los parámetros al redactar', () => {
    const r = redactUrlSecrets('/cb?code=X&venueId=v1')
    expect(r).toContain('/cb?')
    expect(r).toContain('venueId=v1')
    expect(r).not.toContain('code=X')
  })

  it('una query malformada no revienta: se redacta entera por prudencia', () => {
    expect(() => redactUrlSecrets('/x?%%%&code=Y')).not.toThrow()
    expect(redactUrlSecrets('/x?%%%&code=Y')).not.toContain('Y')
  })

  // nuevo — conector de pases: el secreto viaja como SEGMENTO de la ruta, no en el query
  it('🔴 redacta el token del webhook de pases, con o sin query', () => {
    const token = 'Zx9_aB-3kLmN0pQrStUvWxYz1234567890abcdEFGH'
    expect(redactUrlSecrets(`/api/v1/webhooks/aggregators/totalpass/${token}/booking`)).toBe(
      '/api/v1/webhooks/aggregators/totalpass/[redactado]/booking',
    )
    expect(redactUrlSecrets(`/api/v1/webhooks/aggregators/totalpass/${token}/booking?page=2`)).toBe(
      '/api/v1/webhooks/aggregators/totalpass/[redactado]/booking?page=2',
    )
    expect(redactUrlSecrets(`/api/v1/webhooks/aggregators/totalpass/${token}/booking?token=x`)).not.toContain(token)
  })

  // 1b S6 — la página pública del regalo: el `pageToken` de la ruta ES la llave de la tarjeta (enseña el código)
  it('🔴 tapa el pageToken de la página pública del regalo, con o sin query', () => {
    const pageToken = 'Xk3pQ9vLmN2rT8wYz5aB7cD1eF4gH6jK0sU'
    expect(redactUrlSecrets(`/api/v1/public/gift-cards/${pageToken}`)).toBe('/api/v1/public/gift-cards/[redactado]')
    expect(redactUrlSecrets(`/api/v1/public/gift-cards/${pageToken}?x=1`)).toBe('/api/v1/public/gift-cards/[redactado]?x=1')
    expect(redactUrlSecrets(`/api/v1/Public/Gift-Cards/${pageToken}`)).not.toContain(pageToken)
  })

  // 1b S6 m1 — con una barra de más Express IGUAL sirve la página (el montaje se come la barra) y el log llevaba el token
  // entero. Es de toda la familia de secretos en la ruta. El log conserva sus barras: sólo cambia el secreto.
  it('🔴 tapa el secreto aunque la ruta traiga barras repetidas, en toda la familia', () => {
    const pageToken = 'Xk3pQ9vLmN2rT8wYz5aB7cD1eF4gH6jK0sU'
    const tracking = 'Tr4ck1ngT0k3nDelPedido_EnLinea-abcdefgh'
    const conector = 'Zx9_aB-3kLmN0pQrStUvWxYz1234567890abcdEFGH'
    expect(redactUrlSecrets(`/api/v1/public//gift-cards/${pageToken}`)).toBe('/api/v1/public//gift-cards/[redactado]')
    expect(redactUrlSecrets(`/api/v1/public/gift-cards//${pageToken}?x=1`)).toBe('/api/v1/public/gift-cards//[redactado]?x=1')
    expect(redactUrlSecrets(`/api/v1/public///gift-cards///${pageToken}/`)).toBe('/api/v1/public///gift-cards///[redactado]/')
    expect(redactUrlSecrets(`/api/v1/public/venues/x/ordering//orders/${tracking}/cancel`)).toBe(
      '/api/v1/public/venues/x/ordering//orders/[redactado]/cancel',
    )
    expect(redactUrlSecrets(`/api/v1/webhooks//aggregators/totalpass/${conector}/booking`)).toBe(
      '/api/v1/webhooks//aggregators/totalpass/[redactado]/booking',
    )
  })

  it('una ruta SIN secreto con barras repetidas sale igual (no se colapsa ni se reescribe)', () => {
    expect(redactUrlSecrets('/api/v1//orders/cm2k9x0ab0001c912abcdefgh?page=2')).toBe('/api/v1//orders/cm2k9x0ab0001c912abcdefgh?page=2')
    expect(redactUrlSecrets('/api/v1/public//gift-cards')).toBe('/api/v1/public//gift-cards')
    expect(redactUrlSecrets('/api/v1/public/gift-cards//')).toBe('/api/v1/public/gift-cards//')
  })

  it('las rutas de tarjetas con sesión (id de la tarjeta, no secreto) no se tapan', () => {
    const ruta = '/api/v1/mobile/venues/v1/gift-cards/cm2k9x0ab0001c912abcdefgh/resend'
    expect(redactUrlSecrets(ruta)).toBe(ruta)
    expect(redactUrlSecrets('/api/v1/public/gift-cards')).toBe('/api/v1/public/gift-cards')
  })

  it('🔴 el código de la invitación al pedir la liga de Google no llega al log (hz:77148fd2:D2)', () => {
    expect(redactUrlSecrets('/api/v1/dashboard/auth/google/url?invitationToken=ckinvitaciona0000000000000')).toBe(
      '/api/v1/dashboard/auth/google/url?invitationToken=%5Bredactado%5D',
    )
  })
})
