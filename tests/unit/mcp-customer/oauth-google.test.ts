/**
 * «Continuar con Google» en «Conecta tu IA a Avoqado» (hz:456f47b2:D1), por las RUTAS reales.
 * 🔴 Lo que no puede pasar: emitir un código sin un toque en nuestra página (cualquiera registra un cliente y manda la liga),
 * aceptar una vuelta que no empezó en este navegador, o perder la petición del asistente en el camino.
 */
const getClient = jest.fn()
const createAuthCode = jest.fn()
const getToken = jest.fn()
const verifyIdToken = jest.fn()
const ligar = jest.fn()
const db = {
  staff: { findUnique: jest.fn() },
  staffOrganization: { findMany: jest.fn(), findFirst: jest.fn() },
  staffVenue: { findFirst: jest.fn() },
  venue: { findUnique: jest.fn() },
}

jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: db }))
jest.mock('../../../src/mcp/oauth/tokenStore', () => ({ createAuthCode: (...a: unknown[]) => createAuthCode(...a) }))
jest.mock('../../../src/mcp/oauth/clientsStore', () => ({ prismaClientsStore: { getClient: (...a: unknown[]) => getClient(...a) } }))
jest.mock('../../../src/services/auth/google/ligarCuentaConGoogle', () => ({ ligarCuentaConGoogle: (...a: unknown[]) => ligar(...a) }))
jest.mock('google-auth-library', () => ({
  ...jest.requireActual('google-auth-library'),
  OAuth2Client: class extends jest.requireActual('google-auth-library').OAuth2Client {
    getToken = getToken
    verifyIdToken = verifyIdToken
  },
}))
jest.mock('../../../src/utils/passwordChangeGuard', () => ({
  ...jest.requireActual('../../../src/utils/passwordChangeGuard'),
  motivoDeConcesionInvalidada: jest.fn().mockResolvedValue(null),
}))

import { createHash } from 'crypto'
import express from 'express'
import 'express-async-errors' // como app.ts
import request from 'supertest'
import { MCP_DIRECTORY_RESOURCE_URL, MCP_ISSUER_URL } from '../../../src/mcp/oauth/config'
import { mountCustomerMcpAuth } from '../../../src/mcp/oauth/router'

const app = express()
mountCustomerMcpAuth(app)

const PETICION = {
  client_id: 'c1',
  redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
  code_challenge: 'a'.repeat(43),
  scope: 'mcp:read mcp:write',
  state: 'estado del asistente & "raro"',
  resource: MCP_DIRECTORY_RESOURCE_URL.href,
}
const ANA = {
  id: 's1',
  email: 'ana@gmail.com',
  active: true,
  googleId: 'sub-A',
  emailVerified: true,
  password: null,
  photoUrl: null,
}
const ORG = (id: string) => ({ role: 'OWNER', organization: { id, name: `Org ${id}` } })
const envAntes = { id: process.env.GOOGLE_CLIENT_ID, secreto: process.env.GOOGLE_CLIENT_SECRET }

beforeEach(() => {
  jest.clearAllMocks()
  process.env.GOOGLE_CLIENT_ID = 'web-del-panel'
  process.env.GOOGLE_CLIENT_SECRET = 'secreto'
  getClient.mockResolvedValue({ client_id: 'c1', client_name: 'Claude', redirect_uris: [PETICION.redirect_uri] })
  createAuthCode.mockResolvedValue({ code: 'codigo' })
  getToken.mockResolvedValue({ tokens: { id_token: 'idt' } })
  conGoogle()
  ligar.mockResolvedValue({ aplicada: true, contrasenaAnulada: false })
  db.staff.findUnique.mockResolvedValue(ANA)
  conOrganizaciones([ORG('o1')])
})
afterAll(() => {
  for (const [k, v] of [
    ['GOOGLE_CLIENT_ID', envAntes.id],
    ['GOOGLE_CLIENT_SECRET', envAntes.secreto],
  ] as const)
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
})

/** Sin membresía directa, la organización sale de su sucursal (dueño de sucursal). */
function conOrganizaciones(orgs: ReturnType<typeof ORG>[], conSucursal = true) {
  db.staffOrganization.findMany.mockResolvedValue(orgs)
  db.staffOrganization.findFirst.mockResolvedValue(orgs[0] ? { organizationId: orgs[0].organization.id } : null)
  db.staffVenue.findFirst.mockResolvedValue(conSucursal ? { venueId: 'v1' } : null)
  db.venue.findUnique.mockResolvedValue({ organizationId: 'o1' })
}
function conGoogle(p: Record<string, unknown> = {}) {
  verifyIdToken.mockResolvedValue({ getPayload: () => ({ sub: 'sub-A', email: 'Ana@Gmail.com', email_verified: true, ...p }) })
}
/** Toca el botón: devuelve la cookie del navegador y el `state` que se le mandó a Google. */
async function irAGoogle(peticion: Record<string, string> = PETICION) {
  const r = await request(app).get('/mcp-oauth/google').query(peticion)
  const cookie = String(r.headers['set-cookie']?.[0] ?? '')
  return { r, cookie, galleta: cookie.split(';')[0], google: r.headers.location ? new URL(r.headers.location) : null }
}
const volver = (galleta: string | undefined, query: Record<string, string>) => {
  const r = request(app).get('/mcp-oauth/google/vuelta').query(query)
  return galleta ? r.set('Cookie', galleta) : r
}
async function irYVolver() {
  const { galleta, google } = await irAGoogle()
  return volver(galleta, { code: 'de-google', state: google!.searchParams.get('state')! })
}

describe('el botón', () => {
  it('sale en la página de correo y contraseña, con la petición entera y fuera del iframe', async () => {
    const { text } = await request(app)
      .get('/authorize')
      .query({ ...PETICION, response_type: 'code', code_challenge_method: 'S256' })
    const [, href, resto] = text.match(/<a class="google" href="([^"]+)"([^>]*)>/) ?? []
    expect(text).toContain('Continuar con Google')
    expect(resto).toContain('target="_top"')
    const url = new URL(
      href
        .replace(/&amp;/g, '&')
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"'),
      MCP_ISSUER_URL,
    )
    expect(url.pathname).toBe('/mcp-oauth/google')
    expect(Object.fromEntries(url.searchParams)).toEqual(PETICION)
    expect(text).toContain('name="password"') // correo y contraseña siguen ahí
  })

  it('sin las llaves de Google no sale', async () => {
    delete process.env.GOOGLE_CLIENT_SECRET
    const { text } = await request(app)
      .get('/authorize')
      .query({ ...PETICION, response_type: 'code', code_challenge_method: 'S256' })
    expect(text).not.toContain('Continuar con Google')
    expect(text).toContain('name="password"')
  })

  it('con una petición que no cabe en la cookie no sale (en vez de fallar al volver)', async () => {
    const { text } = await request(app)
      .get('/authorize')
      .query({ ...PETICION, state: 'x'.repeat(3500), response_type: 'code', code_challenge_method: 'S256' })
    expect(text).not.toContain('Continuar con Google')
    expect(text).toContain('name="password"')
  })
})

describe('GET /mcp-oauth/google', () => {
  it('manda a Google a elegir cuenta, con una llave que sólo conoce este navegador', async () => {
    const { r, cookie, galleta, google } = await irAGoogle()
    expect(r.status).toBe(302)
    expect(google!.origin).toBe('https://accounts.google.com')
    const q = Object.fromEntries(google!.searchParams)
    expect(q).toMatchObject({
      client_id: 'web-del-panel',
      redirect_uri: `${MCP_ISSUER_URL.origin}/mcp-oauth/google/vuelta`,
      prompt: 'select_account',
      response_type: 'code',
      code_challenge_method: 'S256',
    })
    expect(cookie).toMatch(/HttpOnly/i)
    expect(cookie).toMatch(/SameSite=Lax/i)
    expect(cookie).toContain('Path=/mcp-oauth/google')
    // Lo que viaja por la liga es el resumen de la llave, nunca la llave.
    const { k } = JSON.parse(Buffer.from(galleta.split('=')[1], 'base64url').toString())
    expect(q.state).toBe(createHash('sha256').update(k).digest('base64url'))
    expect(q.code_challenge).toBe(q.state)
    expect(r.headers.location).not.toContain(k)
  })

  it.each([
    ['regreso sin registrar', { redirect_uri: 'https://atacante.example/cb' }],
    ['permiso inventado', { scope: 'mcp:admin' }],
    ['recurso ajeno', { resource: 'https://atacante.example/mcp' }],
  ])('%s ⇒ 400 sin ir a Google', async (_caso, cambio) => {
    const { r, cookie } = await irAGoogle({ ...PETICION, ...cambio })
    expect(r.status).toBe(400)
    expect(cookie).toBe('')
  })
})

describe('GET /mcp-oauth/google/vuelta', () => {
  it('🔴 sin la cookie de este navegador, o con el state de otro intento: ni habla con Google ni conecta', async () => {
    const { galleta, google } = await irAGoogle()
    const state = google!.searchParams.get('state')!
    for (const r of [
      await volver(undefined, { code: 'x', state }),
      await volver(galleta, { code: 'x', state: 'de-otro' }),
      await volver(galleta, { code: 'x' }),
    ]) {
      expect(r.status).toBe(403)
      expect(r.text).toContain('vuelve a conectar Avoqado')
      expect(r.headers.location).toBeUndefined()
    }
    expect(getToken).not.toHaveBeenCalled()
  })

  it('la cookie se gasta en el intento', async () => {
    const r = await irYVolver()
    expect(String(r.headers['set-cookie'])).toMatch(/avq_mcp_google=;.*Expires=Thu, 01 Jan 1970/)
  })

  it('si falla la base al volver, el intento se conserva y recargar la página termina (Codex r2 #2)', async () => {
    const { galleta, google } = await irAGoogle()
    const query = { code: 'de-google', state: google!.searchParams.get('state')! }
    getClient.mockRejectedValueOnce(new Error('connect ECONNREFUSED 10.0.0.1'))
    const falla = await volver(galleta, query)
    expect(falla.status).toBe(500)
    expect(falla.text).toContain('Recarga esta página')
    expect(falla.text).not.toContain('ECONNREFUSED')
    expect(falla.headers['set-cookie']).toBeUndefined()
    expect(getToken).not.toHaveBeenCalled() // el código de Google sigue sin usarse

    const bien = await volver(galleta, query)
    expect(bien.status).toBe(302)
    expect(bien.headers.location).toContain('/mcp-oauth/pick-org?')
  })

  it('cancelar en Google regresa a la página con la petición intacta', async () => {
    const { galleta, google } = await irAGoogle()
    const r = await volver(galleta, { error: 'access_denied', state: google!.searchParams.get('state')! })
    expect(r.status).toBe(302)
    const url = new URL(r.headers.location, MCP_ISSUER_URL)
    expect(url.pathname).toBe('/authorize')
    expect(Object.fromEntries(url.searchParams)).toEqual({
      ...PETICION,
      response_type: 'code',
      code_challenge_method: 'S256',
      prompt: 'login',
    })
    expect(getToken).not.toHaveBeenCalled()
  })

  it('canjea con la llave del navegador y la audiencia del mismo cliente', async () => {
    const { galleta, google } = await irAGoogle()
    const { k } = JSON.parse(Buffer.from(galleta.split('=')[1], 'base64url').toString())
    await volver(galleta, { code: 'de-google', state: google!.searchParams.get('state')! })
    expect(getToken).toHaveBeenCalledWith({
      code: 'de-google',
      codeVerifier: k,
      redirect_uri: `${MCP_ISSUER_URL.origin}/mcp-oauth/google/vuelta`,
    })
    expect(verifyIdToken).toHaveBeenCalledWith({ idToken: 'idt', audience: 'web-del-panel' })
  })

  it('🔴 identificado NO es conectado: pide confirmar y nunca emite el código', async () => {
    const r = await irYVolver()
    expect(r.status).toBe(302)
    expect(r.headers.location).toMatch(/^\/mcp-oauth\/pick-org\?/)
    expect(createAuthCode).not.toHaveBeenCalled()
  })

  it.each([
    ['sin cuenta', {}, null, 'No encontramos una cuenta de Avoqado con ese correo'],
    ['apagada', {}, { ...ANA, active: false }, 'desactivada'],
    ['ligada a otro Google', {}, { ...ANA, googleId: 'sub-B' }, 'ligada a otra cuenta de Google'],
    [
      'sin ligar y Google no es dueño del buzón',
      { email: 'ana@empresa.mx' },
      { ...ANA, googleId: null },
      'todavía no está ligada a Google',
    ],
    ['correo sin verificar en Google', { email_verified: false }, ANA, 'no está verificado en Google'],
  ])('%s ⇒ lo dice en la página, con la petición intacta y sin ligar nada', async (_caso, google, cuenta, texto) => {
    conGoogle(google)
    db.staff.findUnique.mockResolvedValue(cuenta)
    const r = await irYVolver()
    expect(r.status).toBe(401)
    expect(r.text).toContain(texto)
    expect(r.text).toContain('name="client_id" value="c1"')
    expect(r.text).toContain('estado del asistente &amp; &quot;raro&quot;')
    expect(r.text).toContain('<strong>Claude</strong>')
    expect(ligar).not.toHaveBeenCalled()
    expect(createAuthCode).not.toHaveBeenCalled()
  })

  it('Google no responde bien ⇒ mensaje claro, sin detalles internos', async () => {
    getToken.mockRejectedValue(new Error('invalid_grant: secreto'))
    const r = await irYVolver()
    expect(r.status).toBe(401)
    expect(r.text).toContain('No pudimos confirmar tu cuenta de Google')
    expect(r.text).not.toContain('invalid_grant')
  })

  it('la cuenta cambió en ese instante ⇒ vuelve a intentarlo, sin conectar', async () => {
    ligar.mockResolvedValue({ aplicada: false, contrasenaAnulada: false })
    const r = await irYVolver()
    expect(r.status).toBe(401)
    expect(r.text).toContain('Vuelve a intentarlo')
  })

  it('sin organización ni sucursal ⇒ lo dice y no liga nada (como el POS)', async () => {
    conOrganizaciones([], false)
    const r = await irYVolver()
    expect(r.status).toBe(401)
    expect(r.text).toContain('no tiene una organización ni local activo')
    expect(ligar).not.toHaveBeenCalled()
  })

  it('si falla la base al buscar sus organizaciones, no le dice que no tiene (Codex r1 #2)', async () => {
    db.staffOrganization.findFirst.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1'))
    db.staffVenue.findFirst.mockResolvedValue(null) // sólo falla la primera (Codex r2 #1)
    const r = await irYVolver()
    expect(r.status).toBe(500)
    expect(r.text).toContain('No se pudo conectar. Intenta de nuevo.')
    expect(r.text).not.toContain('no tiene una organización')
    expect(ligar).not.toHaveBeenCalled()
  })

  it('una falla de la base no se disfraza de «cuenta incorrecta» ni enseña su texto', async () => {
    db.staff.findUnique.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.1'))
    const r = await irYVolver()
    expect(r.text).toContain('No se pudo conectar. Intenta de nuevo.')
    expect(r.text).not.toContain('ECONNREFUSED')
  })
})

describe('la confirmación y el final', () => {
  const abrirConfirmacion = async () => {
    const r = await irYVolver()
    return request(app).get(r.headers.location)
  }
  const campos = (html: string) =>
    Object.fromEntries(
      [...html.matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)">/g)].map(m => [
        m[1],
        m[2]
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'")
          .replace(/&amp;/g, '&'),
      ]),
    )

  it.each([
    ['una organización', [ORG('o1')]],
    ['sin organización directa (dueño de sucursal)', []],
  ])('%s: «Conectar como» con su correo, la app y «Usar otra cuenta»; sin la marca de sesión del panel', async (_caso, orgs) => {
    conOrganizaciones(orgs)
    const { status, text } = await abrirConfirmacion()
    expect(status).toBe(200)
    expect(text).toContain('Conectar como ana@gmail.com')
    expect(text).toContain('<strong>Claude</strong> quiere acceder')
    expect(text).toContain('Usar otra cuenta')
    expect(campos(text)).toMatchObject(PETICION)
    expect(campos(text).sso).toBeUndefined()
  })

  it('varias organizaciones: la lista de siempre, también con «Usar otra cuenta»', async () => {
    conOrganizaciones([ORG('o1'), ORG('o2')])
    const { text } = await abrirConfirmacion()
    expect(text).toContain('Elige la organización')
    expect(text).toContain('Org o2')
    expect(text).toContain('Usar otra cuenta')
  })

  it('al confirmar, el asistente recibe su código y su state; la concesión nace ANTES de hablar con Google', async () => {
    let canjeadoEn = 0
    getToken.mockImplementation(async () => {
      canjeadoEn = Date.now()
      await new Promise(r => setTimeout(r, 20))
      return { tokens: { id_token: 'idt' } }
    })
    const { text } = await abrirConfirmacion()
    const r = await request(app).post('/mcp-oauth/approve').set('Origin', MCP_ISSUER_URL.origin).type('form').send(campos(text))
    expect(r.status).toBe(302)
    const regreso = new URL(r.headers.location)
    expect(regreso.origin + regreso.pathname).toBe(PETICION.redirect_uri)
    expect(regreso.searchParams.get('code')).toBe('codigo')
    expect(regreso.searchParams.get('state')).toBe(PETICION.state)
    expect(createAuthCode).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: 'c1',
        staffId: 's1',
        activeOrg: 'o1',
        codeChallenge: PETICION.code_challenge,
        scopes: ['mcp:read', 'mcp:write'],
        resource: PETICION.resource,
      }),
    )
    expect(createAuthCode.mock.calls[0][0].grantedAt.getTime()).toBeLessThanOrEqual(canjeadoEn)
  })

  describe('la base falla un segundo: la página lo dice, no culpa a la petición y se puede repetir (Codex r3 #1)', () => {
    const CAIDA = new Error('connect ECONNREFUSED 10.0.0.1')
    const aprobar = (cuerpo: object) =>
      request(app)
        .post('/mcp-oauth/approve')
        .set('Origin', MCP_ISSUER_URL.origin)
        .set('X-Mcp-Submit', 'fetch')
        .type('form')
        .send(cuerpo)
        .timeout(2000)

    it.each([
      ['el asistente', () => getClient.mockRejectedValueOnce(CAIDA)],
      ['sus organizaciones', () => db.staffOrganization.findMany.mockRejectedValueOnce(CAIDA)],
      ['su cuenta', () => db.staff.findUnique.mockRejectedValueOnce(CAIDA)],
    ])('al abrir la confirmación, buscando %s: pide recargar y al recargar sale', async (_que, caer) => {
      const { headers } = await irYVolver()
      caer()
      const falla = await request(app).get(headers.location).timeout(2000)
      expect(falla.status).toBe(500)
      expect(falla.text).toContain('Recarga esta página')
      expect(falla.text).not.toMatch(/ECONNREFUSED|Invalid OAuth/)

      const bien = await request(app).get(headers.location)
      expect(bien.text).toContain('Conectar como')
    })

    it.each([
      ['sus organizaciones', () => db.staffOrganization.findMany.mockRejectedValueOnce(CAIDA)],
      ['dónde guardar el permiso', () => createAuthCode.mockRejectedValueOnce(CAIDA)],
    ])('al tocar «Conectar como», buscando %s: lo dice ahí mismo y el siguiente toque conecta', async (_que, caer) => {
      const cuerpo = campos((await abrirConfirmacion()).text)
      caer()
      const falla = await aprobar(cuerpo)
      expect(falla.status).toBe(500)
      expect(falla.body).toEqual({ error: 'No se pudo conectar. Intenta de nuevo.' })
      expect((await aprobar(cuerpo)).body.redirect).toContain('code=codigo')
    })
  })

  it('🔴 el pase de una petición no sirve para otra (otra app, otro regreso u otro catálogo)', async () => {
    const { text } = await abrirConfirmacion()
    getClient.mockImplementation(async (id: string) => ({ client_id: id, redirect_uris: [PETICION.redirect_uri] }))
    const cambios: Record<string, string>[] = [{ client_id: 'atacante' }, { code_challenge: 'b'.repeat(43) }, { resource: '' }]
    for (const cambio of cambios) {
      const cuerpo: Record<string, string> = { ...campos(text), ...cambio }
      if (!cuerpo.resource) delete cuerpo.resource
      const r = await request(app).post('/mcp-oauth/approve').set('Origin', MCP_ISSUER_URL.origin).type('form').send(cuerpo)
      expect(r.status).toBe(401)
    }
    expect(createAuthCode).not.toHaveBeenCalled()
  })
})
