import { InvalidScopeError, InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
jest.mock('../../../src/mcp/oauth/tokenStore', () => ({
  consumeAuthCode: jest.fn(),
  peekAuthCodeChallenge: jest.fn(),
  createRefreshToken: jest.fn(),
  leerPermiso: jest.fn(),
  renovarPermiso: jest.fn(),
  revokeRefreshToken: jest.fn(),
  permisoGuardado: jest.fn(),
}))
jest.mock('../../../src/services/access/sesionDeSuperadmin', () => ({
  esPersonaSuperadmin: jest.fn(async () => false),
  avisarEntradaRechazada: jest.fn(),
}))
jest.mock('../../../src/mcp/oauth/clientsStore', () => ({ prismaClientsStore: {} }))

import { MCP_DIRECTORY_RESOURCE_URL, MCP_RESOURCE_URL } from '../../../src/mcp/oauth/config'
import { verifierForMcpResource, provider } from '../../../src/mcp/oauth/provider'
import { issueMcpToken, verifyMcpToken } from '../../../src/mcp/mcpToken'
import * as store from '../../../src/mcp/oauth/tokenStore'
import { avisarEntradaRechazada, esPersonaSuperadmin } from '../../../src/services/access/sesionDeSuperadmin'

beforeAll(() => {
  process.env.ACCESS_TOKEN_SECRET = 'test-secret'
})
const guard = jest.requireActual('../../../src/utils/passwordChangeGuard')
let corteSpy: jest.SpyInstance
let accesoSpy: jest.SpyInstance
beforeEach(() => {
  jest.clearAllMocks()
  // Como la base: guarda el siguiente permiso y lo entrega con su alcance. Cada prueba cambia lo que necesita.
  jest.mocked(store.renovarPermiso).mockImplementation(async (_t, d) => ({
    ...(await store.createRefreshToken(d)),
    scopes: d.scopes,
    repetida: false,
  }))
  // Sin corte por default: estas pruebas no tocan la base (Codex S4 abajo cambia el valor).
  corteSpy = jest.spyOn(guard, 'motivoDeConcesionInvalidada').mockResolvedValue(null)
  accesoSpy = jest.spyOn(guard, 'motivoDeSesionInvalidada').mockResolvedValue(null)
})
afterEach(() => {
  corteSpy.mockRestore()
  accesoSpy.mockRestore()
})

it('verifyAccessToken returns AuthInfo with staffId/activeOrg in extra', async () => {
  const token = issueMcpToken('s1', 'o1', 3600, 'c1')
  const info = await provider.verifyAccessToken(token)
  expect(info.clientId).toBe('c1')
  expect(info.extra).toEqual({ staffId: 's1', activeOrg: 'o1', scopes: ['mcp:read'], clientId: 'c1' })
  expect(info.scopes).toContain('mcp:read')
})

// Evidencia (15-oct): sin `cid` no se inventa una app con el id de la persona (el `clientId` del SDK sí cae en `sub`).
it('un token sin app (cid) deja extra.clientId en null', async () => {
  const info = await provider.verifyAccessToken(issueMcpToken('s1', 'o1', 3600))
  expect(info.extra?.clientId).toBeNull()
})

it('verifyAccessToken throws on a non-MCP token', async () => {
  await expect(provider.verifyAccessToken('garbage')).rejects.toBeTruthy()
})

it('exchangeAuthorizationCode consumes the code and returns access+refresh', async () => {
  ;(store.consumeAuthCode as jest.Mock).mockResolvedValue({
    clientId: 'c1',
    staffId: 's1',
    activeOrg: 'o1',
    codeChallenge: 'cc',
    redirectUri: 'http://cb',
    scopes: ['mcp:read'],
  })
  ;(store.createRefreshToken as jest.Mock).mockResolvedValue({ token: 'refresh123' })
  const tokens = await provider.exchangeAuthorizationCode({ client_id: 'c1', redirect_uris: ['http://cb'] } as never, 'thecode')
  expect(tokens.access_token).toBeTruthy()
  expect(tokens.refresh_token).toBe('refresh123')
  expect(tokens.token_type).toBe('Bearer')
  const verified = await provider.verifyAccessToken(tokens.access_token)
  // The granted scope now round-trips through the token (was dropped at mint → hardcoded full set).
  expect(verified.extra).toEqual({ staffId: 's1', activeOrg: 'o1', scopes: ['mcp:read'], clientId: 'c1' })
  expect(verified.scopes).toEqual(['mcp:read']) // NOT the full supported set — only what was granted
})

it('exchangeAuthorizationCode rejects a code bound to a different client', async () => {
  ;(store.consumeAuthCode as jest.Mock).mockResolvedValue({
    clientId: 'OTHER',
    staffId: 's1',
    activeOrg: 'o1',
    codeChallenge: 'cc',
    redirectUri: 'http://cb',
    scopes: [],
  })
  await expect(
    provider.exchangeAuthorizationCode({ client_id: 'c1', redirect_uris: ['http://cb'] } as never, 'thecode'),
  ).rejects.toBeTruthy()
})

// ─── Codex S4: las concesiones del MCP mueren con el corte de sesión ──────────────────────────
// Cambiar la contraseña o «cerrar sesión en todos mis dispositivos» mata los tokens del dashboard.
// Los del MCP vivían aparte: un código sin canjear, un refresh de 30 días y el acceso de 1 h seguían
// sirviendo. Ahora los tres consultan el MISMO corte.
describe('Codex S4 — corte de sesión', () => {
  const emitida = new Date('2026-09-20T10:00:00Z')

  it('🔴 un código emitido antes del corte ya no se canjea', async () => {
    ;(store.consumeAuthCode as jest.Mock).mockResolvedValue({
      clientId: 'c1',
      staffId: 's1',
      activeOrg: 'o1',
      codeChallenge: 'cc',
      redirectUri: 'http://cb',
      scopes: [],
      issuedAt: emitida,
    })
    corteSpy.mockResolvedValue('PASSWORD_CHANGED')
    await expect(provider.exchangeAuthorizationCode({ client_id: 'c1' } as never, 'x')).rejects.toThrow(/sesión|session/i)
    expect(corteSpy).toHaveBeenCalledWith('s1', emitida)
    expect(store.createRefreshToken).not.toHaveBeenCalled()
  })

  it('🔴 un refresh emitido antes del corte ya no rota', async () => {
    ;(store.leerPermiso as jest.Mock).mockResolvedValue({
      clientId: 'c1',
      staffId: 's1',
      activeOrg: 'o1',
      scopes: [],
      issuedAt: emitida,
    })
    corteSpy.mockResolvedValue('SESSIONS_REVOKED')
    await expect(provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r')).rejects.toThrow(/sesión|session/i)
    expect(corteSpy).toHaveBeenCalledWith('s1', emitida)
    expect(store.createRefreshToken).not.toHaveBeenCalled()
  })

  it('🔴 el acceso de 1 h emitido antes del corte deja de servir', async () => {
    accesoSpy.mockResolvedValue('PASSWORD_CHANGED')
    await expect(provider.verifyAccessToken(issueMcpToken('s1', 'o1', 3600, 'c1'))).rejects.toBeTruthy()
    expect(accesoSpy).toHaveBeenCalledWith('s1', expect.any(Number))
  })

  it('sin corte, los tres siguen funcionando (regresión)', async () => {
    ;(store.leerPermiso as jest.Mock).mockResolvedValue({
      clientId: 'c1',
      staffId: 's1',
      activeOrg: 'o1',
      scopes: [],
      issuedAt: emitida,
    })
    ;(store.createRefreshToken as jest.Mock).mockResolvedValue({ token: 'nuevo' })
    await expect(provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r')).resolves.toMatchObject({ refresh_token: 'nuevo' })
    await expect(provider.verifyAccessToken(issueMcpToken('s1', 'o1', 3600, 'c1'))).resolves.toBeTruthy()
  })
})

// ─── Codex ronda 8, P1: la carrera validar → cambiar contraseña → emitir ───────────────────────
// La renovación comprobaba el corte y DESPUÉS creaba el reemplazo con la fecha de HOY. Si la
// contraseña cambiaba entre las dos cosas, el reemplazo nacía «después» del corte y seguía rotando.
// Ahora la cadena HEREDA la fecha de la autorización original: ningún corte posterior se la salta.
describe('Codex ronda 8 — la cadena de renovación hereda la fecha original', () => {
  const autorizada = new Date('2026-09-20T10:00:00Z')
  const datos = (issuedAt: Date) => ({ clientId: 'c1', staffId: 's1', activeOrg: 'o1', scopes: [], issuedAt })

  it('el refresh que reemplaza al consumido lleva la fecha ORIGINAL, no la de hoy', async () => {
    ;(store.leerPermiso as jest.Mock).mockResolvedValue(datos(autorizada))
    ;(store.createRefreshToken as jest.Mock).mockResolvedValue({ token: 'nuevo' })
    await provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r')
    expect((store.createRefreshToken as jest.Mock).mock.calls[0][0].grantedAt).toEqual(autorizada)
  })

  it('el primer refresh (al canjear el código) lleva la fecha del código', async () => {
    ;(store.consumeAuthCode as jest.Mock).mockResolvedValue({ ...datos(autorizada), codeChallenge: 'cc', redirectUri: 'http://cb' })
    ;(store.createRefreshToken as jest.Mock).mockResolvedValue({ token: 'r1' })
    await provider.exchangeAuthorizationCode({ client_id: 'c1' } as never, 'x')
    expect((store.createRefreshToken as jest.Mock).mock.calls[0][0].grantedAt).toEqual(autorizada)
  })

  it('🔴 la carrera de Codex: renovar → cambia la contraseña → la siguiente renovación YA NO rota', async () => {
    let corte: Date | null = null
    corteSpy.mockImplementation(async (_s: string, emitida: Date) =>
      corte && emitida.getTime() <= corte.getTime() ? 'PASSWORD_CHANGED' : null,
    )
    // El almacén modelado como la base: el reemplazo guarda la fecha que le pasen, o la de HOY.
    let guardada: Date = autorizada
    ;(store.leerPermiso as jest.Mock).mockImplementation(async () => datos(guardada))
    ;(store.createRefreshToken as jest.Mock).mockImplementation(async (d: { grantedAt?: Date }) => {
      guardada = d.grantedAt ?? new Date(Date.now() + 1000)
      return { token: 'siguiente' }
    })

    await provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r') // pasa: aún no hay corte
    corte = new Date() // la contraseña cambia justo después de la validación
    await expect(provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'siguiente')).rejects.toThrow(/sesión|session/i)
  })

  it('🔴 el acceso de 1 h emitido en esa carrera también muere: se juzga con la fecha original', async () => {
    ;(store.leerPermiso as jest.Mock).mockResolvedValue(datos(autorizada))
    ;(store.createRefreshToken as jest.Mock).mockResolvedValue({ token: 'nuevo' })
    const { access_token } = await provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r')
    await provider.verifyAccessToken(access_token)
    expect(accesoSpy).toHaveBeenCalledWith('s1', Math.floor(autorizada.getTime() / 1000))
  })

  it('un acceso sin fecha de concesión (tokens viejos o del servidor de desarrollo) se juzga como siempre, por su iat', async () => {
    const token = issueMcpToken('s1', 'o1', 3600, 'c1')
    await provider.verifyAccessToken(token)
    const iat = accesoSpy.mock.calls[0][1]
    expect(Math.abs(iat - Math.floor(Date.now() / 1000))).toBeLessThanOrEqual(2)
  })
})

describe('regresión: un refresh nunca amplía el consentimiento', () => {
  beforeEach(() => {
    ;(store.leerPermiso as jest.Mock).mockResolvedValue({
      clientId: 'c1',
      staffId: 's1',
      activeOrg: 'o1',
      scopes: ['mcp:read'],
      issuedAt: new Date(),
    })
    ;(store.createRefreshToken as jest.Mock).mockResolvedValue({ token: 'r2' })
  })

  it.each([['mcp:write'], ['mcp:read', 'mcp:write'], ['unknown']])('rechaza scopes fuera del grant: %j', async (...requested) => {
    await expect(provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r1', requested)).rejects.toThrow(InvalidScopeError)
    expect(store.createRefreshToken).not.toHaveBeenCalled()
  })

  it('conserva un grant explícitamente vacío, sin fallback a acceso completo', async () => {
    const token = issueMcpToken('s1', 'o1', 3600, 'c1', [])
    const info = await provider.verifyAccessToken(token)
    expect(info.scopes).toEqual([])
    expect(info.extra?.scopes).toEqual([])
  })

  it('un token legacy sin grant conserva sólo lectura, nunca escritura', async () => {
    const info = await provider.verifyAccessToken(issueMcpToken('s1', 'o1', 3600, 'c1'))
    expect(info.scopes).toEqual(['mcp:read'])
    expect(info.extra?.scopes).toEqual(['mcp:read'])
  })

  it('un refresh sin scope conserva el grant original', async () => {
    const result = await provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r1')
    expect((await provider.verifyAccessToken(result.access_token)).scopes).toEqual(['mcp:read'])
  })
})

describe.each([
  ['manual', MCP_RESOURCE_URL, MCP_DIRECTORY_RESOURCE_URL],
  ['directory', MCP_DIRECTORY_RESOURCE_URL, MCP_RESOURCE_URL],
])('el consentimiento no cambia de catálogo al canjear o renovar (%s)', (_profile, resource, other) => {
  beforeEach(() => {
    const data = { clientId: 'c1', staffId: 's1', activeOrg: 'o1', scopes: ['mcp:read'], resource: resource.href }
    ;(store.consumeAuthCode as jest.Mock).mockResolvedValue({ ...data, redirectUri: 'http://cb' })
    ;(store.leerPermiso as jest.Mock).mockResolvedValue(data)
    ;(store.createRefreshToken as jest.Mock).mockResolvedValue({ token: 'rotated' })
  })
  it('conserva el recurso del código en acceso y refresh', async () => {
    const result = await provider.exchangeAuthorizationCode({ client_id: 'c1' } as never, 'code', undefined, undefined, resource)
    expect((await provider.verifyAccessToken(result.access_token)).resource?.href).toBe(resource.href)
    expect(store.createRefreshToken).toHaveBeenCalledWith(expect.objectContaining({ resource: resource.href }))
  })
  it('renueva sólo para el recurso original incluso cuando el cliente lo omite', async () => {
    const result = await provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'refresh', ['mcp:read'])
    expect((await provider.verifyAccessToken(result.access_token)).resource?.href).toBe(resource.href)
    expect(store.createRefreshToken).toHaveBeenCalledWith(expect.objectContaining({ resource: resource.href }))
  })
  it('rechaza cambiar el recurso en código o refresh', async () => {
    await expect(provider.exchangeAuthorizationCode({ client_id: 'c1' } as never, 'code', undefined, undefined, other)).rejects.toThrow()
    await expect(provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'refresh', undefined, other)).rejects.toThrow()
    expect(store.createRefreshToken).not.toHaveBeenCalled()
  })
})

it('cada endpoint rechaza tokens del otro recurso aunque scopes y usuario coincidan', async () => {
  const manual = issueMcpToken('s1', 'o1', 3600, 'c1', ['mcp:read', 'mcp:write'])
  const directory = issueMcpToken('s1', 'o1', 3600, 'c1', ['mcp:read', 'mcp:write'], undefined, 'directory')
  await expect(verifierForMcpResource(MCP_RESOURCE_URL).verifyAccessToken(directory)).rejects.toThrow()
  await expect(verifierForMcpResource(MCP_DIRECTORY_RESOURCE_URL).verifyAccessToken(manual)).rejects.toThrow()
  await expect(verifierForMcpResource(MCP_RESOURCE_URL).verifyAccessToken(manual)).resolves.toBeTruthy()
  await expect(verifierForMcpResource(MCP_DIRECTORY_RESOURCE_URL).verifyAccessToken(directory)).resolves.toBeTruthy()
})

describe('hz:4c6cc82a:D1 — el pase de un SUPERADMIN vale sólo si el SERVIDOR guardó su permiso', () => {
  const permiso = { clientId: 'c1', staffId: 'sa1', activeOrg: 'o1', scopes: ['mcp:read'], issuedAt: new Date('2026-12-01T10:00:00Z') }
  beforeEach(() => {
    jest.mocked(esPersonaSuperadmin).mockResolvedValue(true)
    ;(store.permisoGuardado as jest.Mock).mockImplementation(
      async (d: any) => d.tokenHash === 'huella-1' && d.staffId === 'sa1' && d.clientId === 'c1',
    )
    ;(store.createRefreshToken as jest.Mock).mockResolvedValue({ token: 'r1', tokenHash: 'huella-1' })
  })
  afterEach(() => jest.mocked(esPersonaSuperadmin).mockResolvedValue(false))

  it('el pase que nace del código o de una renovación lleva la huella de su permiso y pasa', async () => {
    ;(store.consumeAuthCode as jest.Mock).mockResolvedValue({ ...permiso, codeChallenge: 'cc', redirectUri: 'http://cb' })
    ;(store.leerPermiso as jest.Mock).mockResolvedValue(permiso)
    const delCodigo = await provider.exchangeAuthorizationCode({ client_id: 'c1' } as never, 'x')
    const renovado = await provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r')
    await expect(provider.verifyAccessToken(delCodigo.access_token)).resolves.toMatchObject({ clientId: 'c1' })
    await expect(provider.verifyAccessToken(renovado.access_token)).resolves.toMatchObject({ clientId: 'c1' })
    expect(avisarEntradaRechazada).not.toHaveBeenCalled()
  })

  it('🔴 sin huella, o con la de otro permiso, no pasa y avisa', async () => {
    const con = (gid?: string) => issueMcpToken('sa1', 'o1', 3600, 'c1', ['mcp:read'], undefined, 'manual', gid)
    await expect(provider.verifyAccessToken(con())).rejects.toBeInstanceOf(InvalidTokenError)
    await expect(provider.verifyAccessToken(con('otra'))).rejects.toBeInstanceOf(InvalidTokenError)
    expect(avisarEntradaRechazada).toHaveBeenCalledTimes(2)
    expect(avisarEntradaRechazada).toHaveBeenCalledWith('sa1', undefined, expect.any(String))
  })

  it('regresión: a los demás no se les pide', async () => {
    jest.mocked(esPersonaSuperadmin).mockResolvedValue(false)
    await expect(provider.verifyAccessToken(issueMcpToken('s1', 'o1', 3600, 'c1'))).resolves.toBeTruthy()
    expect(store.permisoGuardado).not.toHaveBeenCalled()
  })
})

describe('hz:81730e9b:D1 — la renovación repetida recibe el permiso que ya se guardó', () => {
  const datos = {
    clientId: 'c1',
    staffId: 's1',
    activeOrg: 'o1',
    scopes: ['mcp:read', 'mcp:write'],
    issuedAt: new Date('2026-12-01T10:00:00Z'),
  }
  beforeEach(() => {
    ;(store.leerPermiso as jest.Mock).mockResolvedValue(datos)
    jest.mocked(store.renovarPermiso).mockResolvedValue({ token: 'el-mismo', tokenHash: 'huella', scopes: ['mcp:read'], repetida: true })
  })

  it('entrega ese permiso; su pase lleva la huella de ese permiso y nunca más alcance que él', async () => {
    const salida = await provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r')
    expect(salida).toMatchObject({ refresh_token: 'el-mismo', scope: 'mcp:read' })
    expect(verifyMcpToken(salida.access_token, 'either')).toMatchObject({ gid: 'huella', scp: ['mcp:read'] })
  })

  it('🔴 si la contraseña cambió entre las dos, la repetida ni se intenta', async () => {
    corteSpy.mockResolvedValue('PASSWORD_CHANGED')
    await expect(provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r')).rejects.toThrow(/sesión|session/i)
    expect(store.renovarPermiso).not.toHaveBeenCalled()
  })

  it('🔴 los plazos cuentan desde que llegó la petición, aunque la base tarde en contestar', async () => {
    const antes = Date.now()
    ;(store.leerPermiso as jest.Mock).mockImplementation(() => new Promise(listo => setTimeout(() => listo(datos), 120)))
    await provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r')
    const llego = jest.mocked(store.renovarPermiso).mock.calls[0][2]
    expect(llego.getTime() - antes).toBeLessThan(100)
    expect(jest.mocked(store.leerPermiso).mock.calls[0][1]).toBe(llego)
  })

  it('🔴 una base que no contesta al renovar no se vuelve «permiso inválido»: el programa no borra su conexión', async () => {
    const vencida = Object.assign(new Error('Transaction already closed'), { code: 'P2028' })
    jest.mocked(store.renovarPermiso).mockRejectedValue(vencida)
    await expect(provider.exchangeRefreshToken({ client_id: 'c1' } as never, 'r')).rejects.toBe(vencida)
  })
})
