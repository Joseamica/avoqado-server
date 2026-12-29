import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '../../../src/app'
import { issueMcpToken, MCP_AUDIENCE, MCP_DIRECTORY_AUDIENCE } from '../../../src/mcp/mcpToken'
import * as cortes from '../../../src/utils/passwordChangeGuard'

/**
 * The MCP endpoint is JSON-RPC over POST only (stateless Streamable HTTP: no GET/SSE
 * stream, and we never issue session ids so there is nothing to DELETE). The
 * Streamable HTTP spec prescribes 405 + `Allow: POST` for BOTH GET and DELETE —
 * an Express 404 makes us look like a broken/absent endpoint instead of an MCP one.
 */
describe.each(['/mcp', '/mcp/directory'])('%s — HTTP method handling', endpoint => {
  it.each(['get', 'delete'] as const)('%s /mcp → 405 with Allow: POST and a JSON-RPC error body', async method => {
    const res = await request(app)[method](endpoint)

    expect(res.status).toBe(405)
    expect(res.headers.allow).toBe('POST')
    expect(res.body).toMatchObject({ jsonrpc: '2.0', id: null })
    expect(res.body.error.code).toBe(-32000)
  })

  it('REGRESSION — POST /mcp is NOT swallowed by the 405 handler (still hits auth, not 405)', async () => {
    const res = await request(app).post(endpoint).send({ jsonrpc: '2.0', method: 'tools/list', id: 1 })

    // Unauthenticated → the bearer-auth middleware rejects it (401). The ONLY thing
    // this asserts is that POST never falls through to the Method-Not-Allowed handler.
    expect(res.status).not.toBe(405)
    expect(res.status).toBe(401)
  })
})

it('anuncia el recurso de directorio en discovery y en el desafío 401', async () => {
  const metadata = await request(app).get('/.well-known/oauth-protected-resource/mcp/directory')
  expect(metadata.status).toBe(200)
  expect(metadata.body.resource).toMatch(/\/mcp\/directory$/)
  const denied = await request(app).post('/mcp/directory').send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  expect(denied.status).toBe(401)
  expect(denied.headers['www-authenticate']).toContain('/.well-known/oauth-protected-resource/mcp/directory')
})

// hz:8095744c:D8: con 500 el asistente cree que Avoqado falló; con 401 + WWW-Authenticate renueva solo y repite.
describe.each([
  ['/mcp', 'manual', MCP_AUDIENCE],
  ['/mcp/directory', 'directory', MCP_DIRECTORY_AUDIENCE],
] as const)('%s — un pase que ya no sirve pide renovar, no dice «error interno»', (endpoint, profile, audience) => {
  const llave = process.env.ACCESS_TOKEN_SECRET
  beforeAll(() => {
    process.env.ACCESS_TOKEN_SECRET = 'llave-de-prueba'
  })
  afterEach(() => {
    process.env.ACCESS_TOKEN_SECRET = 'llave-de-prueba'
    jest.restoreAllMocks()
  })
  afterAll(() => {
    if (llave === undefined) delete process.env.ACCESS_TOKEN_SECRET
    else process.env.ACCESS_TOKEN_SECRET = llave
  })

  const llamar = (token: string) =>
    request(app).post(endpoint).set('Authorization', `Bearer ${token}`).send({ jsonrpc: '2.0', id: 1, method: 'tools/list' })
  const pase = (ttl: number) => issueMcpToken('s1', 'o1', ttl, 'c1', ['mcp:read'], undefined, profile)
  const b64 = (texto: string) => Buffer.from(texto).toString('base64url')

  it.each([
    ['vencido', () => pase(-60)],
    ['basura', () => 'no-es-un-pase'],
    ['firmado con otra llave', () => jwt.sign({ sub: 's1', org: 'o1' }, 'otra', { audience, expiresIn: 3600 })],
    ['de otro sistema (sin la audiencia del asistente)', () => jwt.sign({ sub: 's1', org: 'o1' }, 'llave-de-prueba', { expiresIn: 3600 })],
    ['sin organización', () => jwt.sign({ sub: 's1' }, 'llave-de-prueba', { audience, expiresIn: 3600 })],
    // `jsonwebtoken` deja salir aquí un SyntaxError pelón, que no es JsonWebTokenError.
    ['con el contenido roto', () => `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64('{roto"\n')}.${b64('x')}`],
  ])('%s → 401 con el desafío para renovar', async (_caso, token) => {
    const res = await llamar(token())
    expect(res.status).toBe(401)
    expect(res.body.error).toBe('invalid_token')
    expect(res.headers['www-authenticate']).toContain('error="invalid_token"')
    expect(res.headers['www-authenticate']).toContain(`/.well-known/oauth-protected-resource${endpoint}"`)
  })

  it('una falla NUESTRA sigue siendo 500: sin la llave configurada o con la base caída', async () => {
    const bueno = pase(3600)
    jest.spyOn(cortes, 'motivoDeSesionInvalidada').mockRejectedValue(new Error('base caída'))
    expect((await llamar(bueno)).status).toBe(500)
    delete process.env.ACCESS_TOKEN_SECRET
    expect((await llamar(bueno)).status).toBe(500)
  })

  it('REGRESIÓN — un pase vigente pasa la entrada', async () => {
    jest.spyOn(cortes, 'motivoDeSesionInvalidada').mockResolvedValue(null)
    const res = await llamar(pase(3600))
    expect(res.status).not.toBe(401)
    expect(res.headers['www-authenticate']).toBeUndefined()
  })
})
