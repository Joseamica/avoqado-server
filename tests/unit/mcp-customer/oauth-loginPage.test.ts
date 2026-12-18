import { renderLoginPage, escapeHtml } from '../../../src/mcp/oauth/loginPage'

it('escapes every interpolated value to prevent XSS via oauth params', () => {
  expect(escapeHtml(`"><script>alert(1)</script>`)).not.toContain('<script>')
})

it('embeds the oauth params as hidden fields and posts to the approve route', () => {
  const html = renderLoginPage({
    clientId: 'c1',
    redirectUri: 'https://claude.ai/cb',
    codeChallenge: 'cc',
    state: 's"x',
    scope: 'mcp:read',
    resource: 'https://api.avoqado.io/mcp',
    clientName: 'Claude',
  })
  expect(html).toContain('action="/mcp-oauth/approve"')
  expect(html).toContain('name="client_id" value="c1"')
  expect(html).toContain('name="code_challenge" value="cc"')
  expect(html).toContain('s&quot;x') // state escaped
  expect(html).not.toContain('s"x')
})

it('shows an error banner when provided', () => {
  expect(renderLoginPage({ clientId: 'c1', redirectUri: 'x', codeChallenge: 'cc' }, { error: 'Bad password' })).toContain('Bad password')
})

it('identifica el catálogo de publicación antes del consentimiento', () => {
  const { MCP_DIRECTORY_RESOURCE_URL } = require('@/mcp/oauth/config')
  const html = renderLoginPage({
    clientId: 'c',
    redirectUri: 'http://cb',
    codeChallenge: 'challenge',
    resource: MCP_DIRECTORY_RESOURCE_URL.href,
  })
  expect(html).toContain('Catálogo de publicación')
  expect(html).toContain('No incluye cobros, reembolsos ni nómina')
})

it('con la tanda de lecturas prendida, el consentimiento describe la operación diaria', () => {
  const previous = process.env.MCP_DIRECTORY_TIER
  process.env.MCP_DIRECTORY_TIER = '1'
  try {
    jest.isolateModules(() => {
      const { renderLoginPage: render } = require('@/mcp/oauth/loginPage')
      const { MCP_DIRECTORY_RESOURCE_URL } = require('@/mcp/oauth/config')
      const html = render({ clientId: 'c', redirectUri: 'http://cb', codeChallenge: 'cc', resource: MCP_DIRECTORY_RESOURCE_URL.href })
      expect(html).toContain('la operación diaria de tus locales')
      expect(html).toContain('No incluye cobros, reembolsos, facturación ni nómina')
      expect(html).not.toContain('ventas, productos e inventario.')
    })
  } finally {
    if (previous === undefined) delete process.env.MCP_DIRECTORY_TIER
    else process.env.MCP_DIRECTORY_TIER = previous
  }
})

// Norma del MCP para un servidor que identifica con un tercero: la página de permiso muestra adónde regresa la conexión.
// El nombre de la app lo escribe quien la registra; el destino no se puede fingir (hz:456f47b2:D1).
describe('dice adónde regresa la conexión, en las tres formas de la página', () => {
  const base = { clientId: 'c', codeChallenge: 'cc', clientName: 'Claude' }
  it.each([
    ['https://claude.ai/api/mcp/auth_callback', 'claude.ai'],
    ['https://claude.ai.malo.example/cb', 'claude.ai.malo.example'],
    ['http://localhost:51234/callback', 'una app en esta computadora'],
    ['http://127.0.0.1:51234/callback', 'una app en esta computadora'],
    ['cursor://anysphere.cursor-mcp/oauth/callback', 'cursor://anysphere.cursor-mcp'],
  ])('%s ⇒ %s', (redirectUri, destino) => {
    const p = { ...base, redirectUri }
    const formas = [
      renderLoginPage(p),
      renderLoginPage(p, { session: { email: 'a@b.mx' } }),
      renderLoginPage(p, { orgPick: { orgs: [{ id: 'o1', name: 'Uno', role: 'OWNER' }], token: 't' } }),
    ]
    for (const html of formas) expect(html).toContain(`Al terminar regresas a <strong>${destino}</strong>.`)
  })
})
