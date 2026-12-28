/**
 * hz:1122f93f:D4 POR HTTP: el SERVIDOR cambió las llaves con que firma y la caja vuelve con el pase que ya tenía.
 *
 * Un pase «de antes del cambio» se arma tal como quedó en el mundo real: el MISMO contenido que dio el login, firmado con otra llave,
 * y su huella en `RefreshGrant`. Lo que tiene que pasar:
 * - la caja renueva (200) y lo que recibe ya va firmado con la llave vigente;
 * - un pase inventado con la llave de antes y el `sid` de otra persona → 401, y NO le cierra la sesión a esa persona;
 * - un acceso firmado con la llave de antes no entra, aunque su sesión siga viva.
 */
import type { Server } from 'http'
import { StaffRole } from '@prisma/client'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { hashToken } from '@/services/auth/refreshGrant.service'

jest.setTimeout(60_000)

const SUF = `llaves_${Date.now()}`
const CORREO = `${SUF}@test.local`
const CONTRASENA = 'Clave-de-prueba-1'
const LLAVE_DE_ANTES = 'llave-de-antes-del-cambio-0123456789'

let server: Server
let orgId: string
let venueId: string
let staffId: string

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
  orgId = (await prisma.organization.create({ data: { name: `Org ${SUF}`, email: `org-${SUF}@test.local`, phone: '5555555555' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V ${SUF}`, slug: `v-${SUF}`, status: 'ACTIVE' } })).id
  staffId = (
    await prisma.staff.create({
      data: {
        email: CORREO,
        firstName: 'Caja',
        lastName: 'Prueba',
        password: await bcrypt.hash(CONTRASENA, 4),
        emailVerified: true,
        active: true,
      },
    })
  ).id
  await prisma.staffVenue.create({ data: { staffId, venueId, role: StaffRole.CASHIER, active: true } })
})

afterAll(async () => {
  // Sin venue no se creó nada de este archivo: ningún deleteMany corre con filtros vacíos.
  if (!venueId) return
  if (staffId) {
    await prisma.session.deleteMany({ where: { staffId } }) // sus RefreshGrant caen en cascada
    await prisma.staffVenue.deleteMany({ where: { staffId } })
    await prisma.staff.deleteMany({ where: { id: staffId } })
  }
  await prisma.venue.deleteMany({ where: { id: venueId } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await new Promise<void>(listo => server.close(() => listo()))
})

const contenido = (token: string) => jwt.decode(token) as jwt.JwtPayload
const conLaLlaveDeAntes = (c: jwt.JwtPayload) => jwt.sign(c, LLAVE_DE_ANTES, { algorithm: 'HS256' })
const grantDe = (refresh: string) => prisma.refreshGrant.findUniqueOrThrow({ where: { tokenHash: hashToken(refresh) } })
const sesion = (id: string) => prisma.session.findUniqueOrThrow({ where: { id } })
const renovar = (refreshToken: string) => request(server).post('/api/v1/mobile/auth/refresh').send({ refreshToken })
/** Una ruta autenticada cualquiera del POS (exige `sid` vivo). */
const rutaAutenticada = (access: string) => request(server).get('/api/v1/mobile/auth/passkeys').set('Authorization', `Bearer ${access}`)

/** Entra de verdad y deja sus dos pases como si los hubiera firmado la llave de antes. */
async function entrarAntesDelCambio(): Promise<{ access: string; refresh: string; sessionId: string }> {
  const res = await request(server).post('/api/v1/mobile/auth/login').send({ email: CORREO, password: CONTRASENA })
  expect({ status: res.status, body: res.status === 200 ? null : res.body }).toEqual({ status: 200, body: null })
  const { id, sessionId } = await grantDe(res.body.refreshToken)
  const refresh = conLaLlaveDeAntes(contenido(res.body.refreshToken))
  await prisma.refreshGrant.update({ where: { id }, data: { tokenHash: hashToken(refresh) } })
  return { access: conLaLlaveDeAntes(contenido(res.body.accessToken)), refresh, sessionId }
}

it('la caja renueva con el pase de antes: 200, su sesión sigue y lo nuevo ya va con la llave vigente', async () => {
  const { refresh, sessionId } = await entrarAntesDelCambio()

  const res = await renovar(refresh)

  expect(res.status).toBe(200)
  expect(() => jwt.verify(res.body.refreshToken, process.env.REFRESH_TOKEN_SECRET!)).not.toThrow()
  expect((await rutaAutenticada(res.body.accessToken)).status).toBe(200)
  expect(await sesion(sessionId)).toMatchObject({ revokedAt: null })
  // Y el pase nuevo renueva como cualquiera.
  expect((await renovar(res.body.refreshToken)).status).toBe(200)
})

it('se perdió esa respuesta: el mismo pase de antes, otra vez → el MISMO pase nuevo (no la saca)', async () => {
  const { refresh, sessionId } = await entrarAntesDelCambio()

  const perdida = await renovar(refresh)
  const otra = await renovar(refresh)

  expect(otra.status).toBe(200)
  expect(otra.body.refreshToken).toBe(perdida.body.refreshToken)
  // Y el recuperado también renueva: la caja no se queda a medias en la siguiente vuelta.
  expect((await renovar(otra.body.refreshToken)).status).toBe(200)
  expect((await sesion(sessionId)).revokedAt).toBeNull()
})

it('un pase inventado con la llave de antes y el sid de otra persona → 401, y a ella no se le cierra nada', async () => {
  const { refresh, sessionId } = await entrarAntesDelCambio()
  const inventado = conLaLlaveDeAntes({ ...contenido(refresh), tokenId: 'f'.repeat(32) })

  expect((await renovar(inventado)).status).toBe(401)

  expect((await sesion(sessionId)).revokedAt).toBeNull()
  expect((await renovar(refresh)).status).toBe(200)
})

it('un acceso firmado con la llave de antes no entra, aunque su sesión siga viva', async () => {
  const { access, sessionId } = await entrarAntesDelCambio()

  expect((await rutaAutenticada(access)).status).toBe(401)
  expect((await sesion(sessionId)).revokedAt).toBeNull()
})

it('un pase de antes ya vencido, o sin sid, → 401 aunque su huella exista', async () => {
  const { refresh, sessionId } = await entrarAntesDelCambio()
  const { id } = await grantDe(refresh)
  const sinSid = { ...contenido(refresh) }
  delete sinSid.sid
  for (const c of [{ ...contenido(refresh), exp: Math.floor(Date.now() / 1000) - 1 }, sinSid]) {
    const pase = conLaLlaveDeAntes(c)
    await prisma.refreshGrant.update({ where: { id }, data: { tokenHash: hashToken(pase) } })
    expect((await renovar(pase)).status).toBe(401)
  }
  expect((await sesion(sessionId)).revokedAt).toBeNull()
})

it('la huella existe pero es de OTRA sesión → 401 y ninguna de las dos se cierra', async () => {
  const a = await entrarAntesDelCambio()
  const b = await entrarAntesDelCambio()
  const cruzado = conLaLlaveDeAntes({ ...contenido(a.refresh), sid: b.sessionId })
  await prisma.refreshGrant.update({ where: { id: (await grantDe(a.refresh)).id }, data: { tokenHash: hashToken(cruzado) } })

  expect((await renovar(cruzado)).status).toBe(401)
  expect((await sesion(a.sessionId)).revokedAt).toBeNull()
  expect((await sesion(b.sessionId)).revokedAt).toBeNull()
})

it('«Cerrar sesión» con el pase de antes sí cierra la sesión en el SERVIDOR', async () => {
  const { refresh, sessionId } = await entrarAntesDelCambio()

  const res = await request(server).post('/api/v1/mobile/auth/logout').send({ refreshToken: refresh })

  expect(res.status).toBeLessThan(300)
  expect(await sesion(sessionId)).toMatchObject({ revokedAt: expect.any(Date), revokedReason: 'logout' })
})
