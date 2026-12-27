/**
 * hz:4c6cc82a:D1 · la entrada de un SUPERADMIN vale sólo con su propia sesión guardada, por HTTP y contra Postgres real: panel, terminal y
 * asistente. A los demás puestos no les cambia nada: su entrada sin sesión sigue pasando.
 */
import type { Server } from 'http'
import { StaffRole } from '@prisma/client'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import { generateAccessToken } from '@/jwt.service'
import { issueMcpToken } from '@/mcp/mcpToken'
import { provider } from '@/mcp/oauth/provider'
import { createRefreshToken } from '@/mcp/oauth/tokenStore'
import { _olvidarSuperadmins } from '@/services/access/sesionDeSuperadmin'
import { sendOpsAlert } from '@/services/alerts/opsAlert.service'
import { revokeSession } from '@/services/auth/session.service'
import { invalidateSession } from '@/services/auth/sessionCache'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn(async () => true) }))
jest.setTimeout(60_000)

const SUF = `sasesion${Date.now()}`
const CONTRASENA = 'Clave-de-prueba-1'
const SERIE = `AVQD-${SUF}`
const ESTADO = '/api/v1/dashboard/auth/status'
const DE_PLATAFORMA = '/api/v1/dashboard/superadmin/features'

let server: Server
let orgId: string
let venueId: string
let superId: string
let meseraId: string

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
  orgId = (await prisma.organization.create({ data: { name: SUF, email: `org-${SUF}@test.local`, phone: '5555555555' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: SUF, slug: SUF, status: 'ACTIVE' } })).id
  await prisma.terminal.create({
    data: { venueId, name: SUF, serialNumber: SERIE, type: 'TPV_ANDROID', status: 'ACTIVE', activatedAt: new Date() },
  })
  const alta = async (nombre: string, role: StaffRole, pin: string) => {
    const password = await bcrypt.hash(CONTRASENA, 4)
    const persona = await prisma.staff.create({
      data: { email: `${nombre}-${SUF}@test.local`, firstName: nombre, lastName: 'P', password, emailVerified: true, active: true },
    })
    await prisma.staffVenue.create({ data: { staffId: persona.id, venueId, role, pin, active: true } })
    return persona.id
  }
  superId = await alta('super', StaffRole.SUPERADMIN, '7391')
  meseraId = await alta('mesera', StaffRole.WAITER, '4826')
})

afterAll(async () => {
  if (!venueId) return
  const personas = [superId, meseraId].filter(Boolean)
  await prisma.mcpRefreshToken.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.session.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.activityLog.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.staff.deleteMany({ where: { id: { in: personas } } })
  await prisma.terminal.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await new Promise<void>(listo => server.close(() => listo()))
})

beforeEach(() => {
  _olvidarSuperadmins()
  jest.mocked(sendOpsAlert).mockClear()
})

const pedir = (ruta: string, token: string) => request(server).get(ruta).set('Authorization', `Bearer ${token}`)
const deLaRespuesta = (r: request.Response) =>
  (r.headers['set-cookie'] as unknown as string[]).find(c => c.startsWith('accessToken='))!.match(/accessToken=([^;]+)/)![1]

describe('panel', () => {
  it('entra con su contraseña, abre lo de plataforma, y al cerrar su sesión deja de abrir', async () => {
    const login = await request(server)
      .post('/api/v1/dashboard/auth/login')
      .send({ email: `super-${SUF}@test.local`, password: CONTRASENA })
    expect(login.status).toBe(200)
    const token = deLaRespuesta(login)

    expect((await pedir(DE_PLATAFORMA, token)).status).toBe(200)
    expect((await request(server).get(ESTADO).set('Cookie', `accessToken=${token}`)).body.authenticated).toBe(true)
    expect(sendOpsAlert).not.toHaveBeenCalled()

    const { sid } = jwt.decode(token) as { sid: string }
    await prisma.session.update({ where: { id: sid }, data: { revokedAt: new Date(), revokedReason: 'admin' } })
    expect((await pedir(DE_PLATAFORMA, token)).status).toBe(401)
  })

  it('🔴 sin su sesión, con el puesto que sea: 401, no autenticado, y un solo aviso con la dirección real', async () => {
    for (const role of [StaffRole.SUPERADMIN, StaffRole.OWNER]) {
      const token = generateAccessToken(superId, orgId, venueId, role)
      const r = await pedir(DE_PLATAFORMA, token).set('CF-Connecting-IP', '203.0.113.9')
      expect({ status: r.status, code: r.body.code }).toEqual({ status: 401, code: 'SESSION_CLOSED' })
      const estado = await request(server).get(ESTADO).set('Cookie', `accessToken=${token}`)
      expect(estado.body).toMatchObject({ authenticated: false, user: null })
    }
    expect(sendOpsAlert).toHaveBeenCalledTimes(1)
    expect(jest.mocked(sendOpsAlert).mock.calls[0][0].lines.join(' ')).toContain('203.0.113.9')
  })

  it('🔴 con una sesión que nunca existió: 401 y también avisa; con una que sí cerró, 401 sin aviso', async () => {
    const con = (sid: string) => generateAccessToken(superId, orgId, venueId, StaffRole.SUPERADMIN, false, { sid })
    const cerrada = await prisma.session.create({
      data: { staffId: superId, venueId, authMethod: 'PASSWORD', revokedAt: new Date(), revokedReason: 'logout' },
    })
    expect((await pedir(DE_PLATAFORMA, con(cerrada.id))).status).toBe(401)
    expect(sendOpsAlert).not.toHaveBeenCalled()
    expect((await pedir(DE_PLATAFORMA, con('cnuncaexistio000000000000'))).status).toBe(401)
    expect(sendOpsAlert).toHaveBeenCalledTimes(1)
  })

  it('🔴 con la sesión de OTRA persona tampoco', async () => {
    const ajena = await prisma.session.create({ data: { staffId: meseraId, venueId, authMethod: 'PASSWORD' } })
    const token = generateAccessToken(superId, orgId, venueId, StaffRole.SUPERADMIN, false, { sid: ajena.id })
    expect((await pedir(DE_PLATAFORMA, token)).status).toBe(401)
  })

  it('regresión: una mesera sin sesión sigue entrando', async () => {
    const token = generateAccessToken(meseraId, orgId, venueId, StaffRole.WAITER)
    expect((await request(server).get(ESTADO).set('Cookie', `accessToken=${token}`)).body.authenticated).toBe(true)
  })
})

describe('terminal', () => {
  const entrar = (pin: string) => request(server).post(`/api/v1/tpv/venues/${venueId}/auth`).send({ pin, serialNumber: SERIE })
  const renovar = (refreshToken: string) => request(server).post(`/api/v1/tpv/venues/${venueId}/auth/refresh`).send({ refreshToken })
  const PERMISOS = '/api/v1/tpv/auth/permissions'

  it('el PIN de un SUPERADMIN abre y renueva; cerrada su sesión (p. ej. «en todos mis dispositivos»), ya no abre ni renueva', async () => {
    const login = await entrar('7391')
    expect({ status: login.status, error: login.status === 200 ? null : login.body }).toEqual({ status: 200, error: null })
    expect((await pedir(PERMISOS, login.body.accessToken)).status).toBe(200)

    const renovada = await renovar(login.body.refreshToken)
    expect(renovada.status).toBe(200)
    expect((await pedir(PERMISOS, renovada.body.accessToken)).status).toBe(200)
    expect(await prisma.session.count({ where: { staffId: superId, authMethod: 'PIN' } })).toBe(1)

    const { sid } = jwt.decode(renovada.body.accessToken) as { sid: string }
    await revokeSession(sid, 'logout')
    await invalidateSession(sid, 'logout')
    expect((await pedir(PERMISOS, renovada.body.accessToken)).status).toBe(401)
    expect((await renovar(login.body.refreshToken)).status).toBe(401)
    expect(await prisma.session.count({ where: { staffId: superId, authMethod: 'PIN' } })).toBe(1)
    expect(sendOpsAlert).not.toHaveBeenCalled() // una renovación que llega después de cerrarla no es de un desconocido
  })

  it('regresión: una mesera entra, renueva y no nace ninguna sesión', async () => {
    const antes = await prisma.session.count({ where: { staffId: meseraId } })
    const login = await entrar('4826')
    expect(login.status).toBe(200)
    const renovada = await renovar(login.body.refreshToken)
    expect(renovada.status).toBe(200)
    expect((await pedir(PERMISOS, renovada.body.accessToken)).status).toBe(200)
    expect(await prisma.session.count({ where: { staffId: meseraId } })).toBe(antes)
  })
})

describe('asistente', () => {
  const app1 = { client_id: `app-${SUF}` } as never

  beforeAll(async () => {
    await prisma.mcpOAuthClient.create({ data: { clientId: `app-${SUF}`, clientName: SUF, redirectUris: ['http://localhost/cb'] } })
  })
  afterAll(async () => {
    await prisma.mcpRefreshToken.deleteMany({ where: { clientId: `app-${SUF}` } })
    await prisma.mcpOAuthClient.deleteMany({ where: { clientId: `app-${SUF}` } })
  })

  it('renueva y su pase abre; el de antes de renovar sigue valiendo su hora', async () => {
    const { token } = await createRefreshToken({ clientId: `app-${SUF}`, staffId: superId, activeOrg: orgId, scopes: ['mcp:read'] })
    const uno = await provider.exchangeRefreshToken(app1, token)
    const dos = await provider.exchangeRefreshToken(app1, uno.refresh_token!)
    await expect(provider.verifyAccessToken(uno.access_token)).resolves.toBeTruthy()
    await expect(provider.verifyAccessToken(dos.access_token)).resolves.toBeTruthy()
  })

  it('🔴 sin permiso guardado no abre; a la mesera no se le pide', async () => {
    await expect(provider.verifyAccessToken(issueMcpToken(superId, orgId, 3600, `app-${SUF}`))).rejects.toThrow()
    await expect(provider.verifyAccessToken(issueMcpToken(meseraId, orgId, 3600, `app-${SUF}`))).resolves.toBeTruthy()
  })

  it('🔴 el aviso dice desde qué dirección y con qué programa se pidió', async () => {
    const r = await request(server)
      .post('/mcp')
      .set({ Authorization: `Bearer ${issueMcpToken(superId, orgId, 3600, `app-${SUF}`)}`, 'CF-Connecting-IP': '203.0.113.7' })
      .set({ 'User-Agent': 'asistente-de-prueba', Accept: 'application/json, text/event-stream' })
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    expect(r.status).toBe(401)
    expect(r.headers['x-correlation-id']).toBeTruthy()
    const texto = jest.mocked(sendOpsAlert).mock.calls[0][0].lines.join(' ')
    expect(texto).toContain('Desde: 203.0.113.7 · Programa: asistente-de-prueba · Pidió: usar el asistente')
  })
})
