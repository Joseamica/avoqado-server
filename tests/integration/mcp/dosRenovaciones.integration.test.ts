import { randomUUID } from 'node:crypto'
import { InvalidGrantError, InvalidScopeError } from '@modelcontextprotocol/sdk/server/auth/errors.js'
import prisma from '@/utils/prismaClient'
import { provider } from '@/mcp/oauth/provider'
import { MCP_DIRECTORY_RESOURCE_URL, MCP_RESOURCE_URL } from '@/mcp/oauth/config'
import { createRefreshToken, renovarPermiso, siguientePermiso } from '@/mcp/oauth/tokenStore'

// hz:81730e9b:D1: el asistente manda dos consultas con el pase vencido y renueva dos veces con el mismo permiso.
describe('dos renovaciones del mismo permiso del asistente — PostgreSQL real', () => {
  const clientId = `d1-${randomUUID()}`
  const cliente = { client_id: clientId } as never
  const scopes = ['mcp:read', 'mcp:write']
  const nuevo = async (resource = MCP_RESOURCE_URL.href) =>
    createRefreshToken({ clientId, staffId: `persona-${clientId}`, activeOrg: 'demo', scopes, resource })
  const renovar = (token: string, pide?: string[], resource?: URL, quien = cliente) =>
    provider.exchangeRefreshToken!(quien, token, pide, resource)
  const vivos = () => prisma.mcpRefreshToken.count({ where: { clientId, revokedAt: null } })
  const consumidoHace = (tokenHash: string, segundos: number) =>
    prisma.mcpRefreshToken.update({ where: { tokenHash }, data: { revokedAt: new Date(Date.now() - segundos * 1000) } })

  afterEach(() => prisma.mcpRefreshToken.deleteMany({ where: { clientId } }))

  it.each([
    ['/mcp', MCP_RESOURCE_URL],
    ['/mcp/directory', MCP_DIRECTORY_RESOURCE_URL],
  ])(
    '🔴 cinco a la vez en %s: todas reciben el MISMO permiso nuevo, sus pases sirven y la conexión sigue siendo una',
    async (_ruta, recurso) => {
      const { token } = await nuevo(recurso.href)
      const salidas = await Promise.all(Array.from({ length: 5 }, () => renovar(token, undefined, recurso)))
      expect(new Set(salidas.map(s => s.refresh_token)).size).toBe(1)
      expect(salidas[0].refresh_token).not.toBe(token)
      expect(await vivos()).toBe(1)
      for (const s of salidas) {
        await expect(provider.verifyAccessToken(s.access_token)).resolves.toMatchObject({ clientId, scopes, resource: recurso })
      }
      // La cadena sigue: el permiso que se repartió renueva.
      await expect(renovar(salidas[4].refresh_token!)).resolves.toMatchObject({ token_type: 'Bearer' })
    },
  )

  it('🔴 se perdió la respuesta: repetir a los 50 s da el mismo permiso; a los 61 s ya no', async () => {
    const { token, tokenHash } = await nuevo()
    const primera = await renovar(token)
    await consumidoHace(tokenHash, 50)
    expect((await renovar(token)).refresh_token).toBe(primera.refresh_token)
    await consumidoHace(tokenHash, 61)
    await expect(renovar(token)).rejects.toBeInstanceOf(InvalidGrantError)
  })

  it('🔴 los plazos, al milisegundo y contados desde que llegó: 59.999 s sí, 60 s no; y uno que vence mientras la base tarda, sí', async () => {
    const datos = { clientId, staffId: 'x', activeOrg: 'demo', scopes }
    const { token, tokenHash } = await nuevo()
    const primera = await renovarPermiso(token, datos, new Date())
    const { revokedAt } = await prisma.mcpRefreshToken.findUniqueOrThrow({ where: { tokenHash } })
    const alos = (ms: number) => renovarPermiso(token, datos, new Date(revokedAt!.getTime() + ms))
    expect(await alos(59_999)).toEqual({ ...primera, repetida: true })
    expect(await alos(60_000)).toBeNull()

    const otro = await nuevo()
    const llego = new Date(Date.now() - 300)
    await prisma.mcpRefreshToken.update({ where: { tokenHash: otro.tokenHash }, data: { expiresAt: new Date(llego.getTime() + 1) } })
    expect(await renovarPermiso(otro.token, datos, llego)).toMatchObject({ repetida: false })
  })

  it('si el permiso nuevo ya se usó, el viejo no sirve aunque no hayan pasado 60 s', async () => {
    const { token } = await nuevo()
    await renovar((await renovar(token)).refresh_token!)
    await expect(renovar(token)).rejects.toBeInstanceOf(InvalidGrantError)
  })

  it('desconectar apaga: ni el permiso apagado ni el anterior renuevan, dentro de los 60 s', async () => {
    const apagado = await nuevo()
    await provider.revokeToken!(cliente, { token: apagado.token })
    await expect(renovar(apagado.token)).rejects.toBeInstanceOf(InvalidGrantError)

    const { token } = await nuevo()
    const { refresh_token } = await renovar(token)
    await provider.revokeToken!(cliente, { token: refresh_token! })
    await expect(renovar(token)).rejects.toBeInstanceOf(InvalidGrantError)
    expect(await vivos()).toBe(0)
  })

  it('🔴 se perdió la respuesta y la persona desconecta con el permiso viejo: la conexión se apaga y no revive', async () => {
    const { token } = await nuevo()
    await renovar(token)
    await provider.revokeToken!(cliente, { token })
    await expect(renovar(token)).rejects.toBeInstanceOf(InvalidGrantError)
    expect(await vivos()).toBe(0)
  })

  it('la repetición pasa los mismos candados: otro programa, otro catálogo o más alcance se rechazan', async () => {
    const { token } = await nuevo()
    await renovar(token)
    await expect(renovar(token, undefined, undefined, { client_id: 'otro' } as never)).rejects.toBeInstanceOf(InvalidGrantError)
    await expect(renovar(token, undefined, MCP_DIRECTORY_RESOURCE_URL)).rejects.toBeInstanceOf(InvalidGrantError)
    await expect(renovar(token, ['mcp:admin'])).rejects.toBeInstanceOf(InvalidScopeError)
    expect(await vivos()).toBe(1)
  })

  it('una renovación rechazada no gasta el permiso: la siguiente, bien pedida, renueva', async () => {
    const { token } = await nuevo()
    await expect(renovar(token, ['mcp:admin'])).rejects.toBeInstanceOf(InvalidScopeError)
    await expect(renovar(token)).resolves.toMatchObject({ token_type: 'Bearer' })
  })

  it('la repetida no gana alcance: si la primera pidió sólo leer, la segunda recibe sólo leer', async () => {
    const { token } = await nuevo()
    await renovar(token, ['mcp:read'])
    const segunda = await renovar(token)
    expect(segunda.scope).toBe('mcp:read')
    expect((await provider.verifyAccessToken(segunda.access_token)).scopes).toEqual(['mcp:read'])
  })

  it('si no se puede guardar el siguiente, el permiso no se gasta', async () => {
    const { token } = await nuevo()
    const { tokenHash } = await createRefreshToken(
      { clientId, staffId: 'x', activeOrg: 'demo', scopes },
      siguientePermiso(token), // su lugar ya está ocupado: guardar el siguiente truena
    )
    await expect(renovar(token)).rejects.toMatchObject({ code: 'P2002' })
    await prisma.mcpRefreshToken.delete({ where: { tokenHash } })
    await expect(renovar(token)).resolves.toMatchObject({ token_type: 'Bearer' })
  })

  it('un permiso vencido no renueva', async () => {
    const { token, tokenHash } = await nuevo()
    await prisma.mcpRefreshToken.update({ where: { tokenHash }, data: { expiresAt: new Date(Date.now() - 1000) } })
    await expect(renovar(token)).rejects.toBeInstanceOf(InvalidGrantError)
  })
})
