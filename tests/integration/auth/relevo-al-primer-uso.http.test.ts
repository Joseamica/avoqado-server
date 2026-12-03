/**
 * hz:4e87da3e:D2 (dirección F) · «Cambiar usuario» cierra a quien sale cuando quien entra usa su llave por primera vez.
 * Por HTTP y con un Postgres real y desechable (el candado del aparato y el CAS son de verdad).
 *
 * El caso que arregla, en una tablet de mostrador:
 *   CAJERA B teclea su PIN en «Más › Cambiar usuario» → el SERVIDOR hace el relevo → ⚠️ la respuesta se pierde (WiFi que se cae
 *   un segundo) → antes: la sesión de A ya estaba cerrada y la de B nunca llegó ⇒ la tablet salía a «Iniciar sesión».
 *   Ahora: A sigue viva hasta que la tablet use la llave de B; si nunca la recibió, sigue con A y B vuelve a teclear su PIN.
 */
import type { Server } from 'http'
import { StaffRole } from '@prisma/client'
import bcrypt from 'bcryptjs'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { hashToken } from '@/services/auth/refreshGrant.service'
import { revokeAllSessionsForStaff, revokeSessionsForDevice } from '@/services/auth/session.service'

jest.setTimeout(60_000)

const SUF = `primeruso_${Date.now()}`
const CORREO = `${SUF}@test.local`
const CONTRASENA = 'Clave-de-prueba-1'
const PIN_DE_BETO = '2468'
const NUEVA = { 'x-device-platform': 'ANDROID', 'x-app-version': '2.25.24' }
const VIEJA = { 'x-device-platform': 'ANDROID', 'x-app-version': '2.25.23' }

let server: Server
let orgId: string
let venueId: string
let venueY: string
let anaId: string
let betoId: string
let n = 0

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
  orgId = (await prisma.organization.create({ data: { name: `Org ${SUF}`, email: `org-${SUF}@test.local`, phone: '5555555555' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: `V ${SUF}`, slug: `v-${SUF}`, status: 'ACTIVE' } })).id
  anaId = (
    await prisma.staff.create({
      data: {
        email: CORREO,
        firstName: 'Ana',
        lastName: 'Caja',
        password: await bcrypt.hash(CONTRASENA, 4),
        emailVerified: true,
        active: true,
      },
    })
  ).id
  await prisma.staffVenue.create({ data: { staffId: anaId, venueId, role: StaffRole.MANAGER, pin: '1357', active: true } })
  betoId = (
    await prisma.staff.create({
      data: { email: `tpv-${SUF}@internal.avoqado.io`, firstName: 'Beto', lastName: 'Caja', active: true, emailVerified: false },
    })
  ).id
  await prisma.staffVenue.create({ data: { staffId: betoId, venueId, role: StaffRole.CASHIER, pin: PIN_DE_BETO, active: true } })
  // Una segunda sucursal, para cuando ANA se cambia de sucursal en el POS.
  venueY = (await prisma.venue.create({ data: { organizationId: orgId, name: `Y ${SUF}`, slug: `y-${SUF}`, status: 'ACTIVE' } })).id
  await prisma.staffVenue.create({ data: { staffId: anaId, venueId: venueY, role: StaffRole.MANAGER, pin: '1357', active: true } })
  await prisma.staffVenue.create({ data: { staffId: betoId, venueId: venueY, role: StaffRole.CASHIER, pin: PIN_DE_BETO, active: true } })
})

afterAll(async () => {
  // Sin venue no se creó nada de este archivo: ningún deleteMany corre con filtros vacíos.
  if (!venueId) return
  const personas = [anaId, betoId].filter(Boolean)
  await prisma.session.deleteMany({ where: { staffId: { in: personas } } }) // sus RefreshGrant caen en cascada
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.staff.deleteMany({ where: { id: { in: personas } } })
  const sucursales = [venueId, venueY].filter(Boolean)
  // Entrar con las cabeceras del POS registra el aparato en la sucursal (`DEVICE_REGISTERED`): sin borrarlo, la sucursal no se va.
  await prisma.terminal.deleteMany({ where: { venueId: { in: sucursales } } })
  await prisma.venue.deleteMany({ where: { id: { in: sucursales } } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await new Promise<void>(listo => server.close(() => listo()))
})

/** Ana entra con correo en un aparato nuevo; devuelve sus llaves, su sesión y el aparato. */
async function entraAna() {
  const aparato = `aparato-${SUF}-${++n}`
  const login = await request(server)
    .post('/api/v1/mobile/auth/login')
    .set('X-Device-Id', aparato)
    .send({ email: CORREO, password: CONTRASENA })
  expect(login.status).toBe(200)
  const { sessionId } = await prisma.refreshGrant.findUniqueOrThrow({ where: { tokenHash: hashToken(login.body.refreshToken) } })
  return { aparato, access: login.body.accessToken as string, refresh: login.body.refreshToken as string, sesion: sessionId }
}

const relevo = (aparato: string, access: string, app: Record<string, string>, sucursal = venueId) =>
  request(server)
    .post(`/api/v1/mobile/venues/${sucursal}/auth/switch-user`)
    .set('Authorization', `Bearer ${access}`)
    .set('X-Device-Id', aparato)
    .set(app)
    .send({ pin: PIN_DE_BETO })

/** «Cualquier petición» con una llave: una ruta del POS que sólo pide la sesión viva. */
const usar = (aparato: string, access: string) =>
  request(server).get('/api/v1/mobile/auth/passkeys').set('Authorization', `Bearer ${access}`).set('X-Device-Id', aparato).set(NUEVA)

const sesionDe = async (refresh: string) =>
  (await prisma.refreshGrant.findUniqueOrThrow({ where: { tokenHash: hashToken(refresh) } })).sessionId
const fila = (id: string) => prisma.session.findUniqueOrThrow({ where: { id } })

it('🔴 app 2.25.24: el PIN deja a A viva y a B pendiente; la primera petición de B cierra a A («fue un relevo»)', async () => {
  const ana = await entraAna()
  const r = await relevo(ana.aparato, ana.access, NUEVA)
  expect(r.status).toBe(200)
  const beto = await sesionDe(r.body.refreshToken)

  expect(await fila(ana.sesion)).toMatchObject({ revokedAt: null })
  expect(await fila(beto)).toMatchObject({ revokedAt: null, pendienteDeUso: true, parentSessionId: ana.sesion })
  // Mientras B no se usa, A sigue sirviendo (sus peticiones en vuelo no se caen).
  expect((await usar(ana.aparato, ana.access)).status).toBe(200)

  // Primer uso de B.
  expect((await usar(ana.aparato, r.body.accessToken)).status).toBe(200)
  expect(await fila(ana.sesion)).toMatchObject({ revokedReason: 'switch_user' })
  expect(await fila(beto)).toMatchObject({ revokedAt: null, pendienteDeUso: false })

  // Las consultas tardías de A: 401 con «fue un relevo» (la app 2.25.24+ no sale a «Iniciar sesión»).
  const tardia = await usar(ana.aparato, ana.access)
  expect(tardia.status).toBe(401)
  expect(tardia.body.code).toBe('SESSION_SWITCHED_USER')
})

it('🔴 respuesta perdida: A sigue y la tablet repite el PIN; la B que sí llegó cierra a A y a la B que se perdió', async () => {
  const ana = await entraAna()
  const perdida = await relevo(ana.aparato, ana.access, NUEVA) // la tablet nunca ve esta respuesta
  expect(perdida.status).toBe(200)
  const bPerdida = await sesionDe(perdida.body.refreshToken)

  // La tablet sigue con A: nada se cayó.
  expect((await usar(ana.aparato, ana.access)).status).toBe(200)

  const otraVez = await relevo(ana.aparato, ana.access, NUEVA)
  expect(otraVez.status).toBe(200)
  const bBuena = await sesionDe(otraVez.body.refreshToken)

  // Primer uso de la buena por renovación (el otro camino de entrada).
  const renovada = await request(server)
    .post('/api/v1/mobile/auth/refresh')
    .set('X-Device-Id', ana.aparato)
    .send({ refreshToken: otraVez.body.refreshToken })
  expect(renovada.status).toBe(200)

  expect(await fila(ana.sesion)).toMatchObject({ revokedReason: 'switch_user' })
  expect(await fila(bBuena)).toMatchObject({ revokedAt: null, pendienteDeUso: false })
  expect(await fila(bPerdida)).toMatchObject({ revokedReason: 'relevo_no_usado' })
})

it('🔴 dos primeros usos de B a la vez: los dos pasan y A se cierra una sola vez', async () => {
  const ana = await entraAna()
  const r = await relevo(ana.aparato, ana.access, NUEVA)
  const beto = await sesionDe(r.body.refreshToken)

  const [uno, dos] = await Promise.all([usar(ana.aparato, r.body.accessToken), usar(ana.aparato, r.body.accessToken)])

  expect([uno.status, dos.status]).toEqual([200, 200])
  expect(await fila(ana.sesion)).toMatchObject({ revokedReason: 'switch_user' })
  expect(await fila(beto)).toMatchObject({ revokedAt: null, pendienteDeUso: false })
})

it('🔴 «Sacar aparato» antes del primer uso: A y B quedan cerradas y la llave de B nunca sirve', async () => {
  const ana = await entraAna()
  const r = await relevo(ana.aparato, ana.access, NUEVA)
  const beto = await sesionDe(r.body.refreshToken)

  await revokeSessionsForDevice({ venueId, deviceId: ana.aparato, reason: 'device_removed_from_dashboard' })

  expect((await usar(ana.aparato, r.body.accessToken)).status).toBe(401)
  expect(await fila(ana.sesion)).toMatchObject({ revokedReason: 'device_removed_from_dashboard' })
  expect(await fila(beto)).toMatchObject({ revokedReason: 'device_removed_from_dashboard' })
})

it('🔴 A cerrada por «Cerrar sesión» antes del primer uso: B muere al usarse (nunca da acceso sin que A ceda)', async () => {
  const ana = await entraAna()
  const r = await relevo(ana.aparato, ana.access, NUEVA)
  const beto = await sesionDe(r.body.refreshToken)

  const salir = await request(server).post('/api/v1/mobile/auth/logout').set('X-Device-Id', ana.aparato).send({ refreshToken: ana.refresh })
  expect(salir.status).toBeLessThan(300)

  expect((await usar(ana.aparato, r.body.accessToken)).status).toBe(401)
  expect(await fila(beto)).toMatchObject({ revokedReason: 'relevo_no_usado' })
})

it('N1 · «Cerrar sesión» como primer uso de B: cierra a A y luego a B', async () => {
  const ana = await entraAna()
  const r = await relevo(ana.aparato, ana.access, NUEVA)
  const beto = await sesionDe(r.body.refreshToken)

  const salir = await request(server)
    .post('/api/v1/mobile/auth/logout')
    .set('X-Device-Id', ana.aparato)
    .send({ refreshToken: r.body.refreshToken })
  expect(salir.status).toBeLessThan(300)

  expect(await fila(ana.sesion)).toMatchObject({ revokedReason: 'switch_user' })
  expect(await fila(beto)).toMatchObject({ revokedReason: 'logout' })
})

it('app 2.25.23: el camino de hoy, A se cierra en el PIN y B nace activa', async () => {
  const ana = await entraAna()
  const r = await relevo(ana.aparato, ana.access, VIEJA)
  expect(r.status).toBe(200)
  const beto = await sesionDe(r.body.refreshToken)

  expect(await fila(ana.sesion)).toMatchObject({ revokedReason: 'switch_user' })
  expect(await fila(beto)).toMatchObject({ revokedAt: null, pendienteDeUso: false })
})

it('🔴 Codex código r1 · dos sesiones del MISMO relevo (el PIN se mandó dos veces) usadas a la vez: gana una sola', async () => {
  const ana = await entraAna()
  const r1 = await relevo(ana.aparato, ana.access, NUEVA)
  const r2 = await relevo(ana.aparato, ana.access, NUEVA)
  const [b1, b2] = [await sesionDe(r1.body.refreshToken), await sesionDe(r2.body.refreshToken)]

  const [u1, u2] = await Promise.all([usar(ana.aparato, r1.body.accessToken), usar(ana.aparato, r2.body.accessToken)])

  const vivas = [await fila(b1), await fila(b2)].filter(f => f.revokedAt === null)
  expect(vivas).toHaveLength(1)
  expect(vivas[0].pendienteDeUso).toBe(false)
  expect([u1.status, u2.status].sort()).toEqual([200, 401])
  expect(await fila(ana.sesion)).toMatchObject({ revokedReason: 'switch_user' })
})

it('🔴 Codex código r1 #1 · ANA entró en una sucursal y se cambió a otra; «Sacar aparato» en la otra antes del primer uso de BETO la cierra también', async () => {
  const ana = await entraAna() // su sesión queda anotada en la sucursal de entrada (la primera operativa)
  const entrada = (await fila(ana.sesion)).venueId
  const otra = entrada === venueId ? venueY : venueId
  const cambio = await request(server)
    .post('/api/v1/mobile/auth/refresh')
    .set('X-Device-Id', ana.aparato)
    .send({ refreshToken: ana.refresh, venueId: otra })
  expect(cambio.status).toBe(200)
  const r = await relevo(ana.aparato, cambio.body.accessToken, NUEVA, otra)
  expect(r.status).toBe(200)
  const beto = await sesionDe(r.body.refreshToken)

  await revokeSessionsForDevice({ venueId: otra, deviceId: ana.aparato, reason: 'device_removed_from_dashboard' })

  expect(await fila(beto)).toMatchObject({ revokedReason: 'device_removed_from_dashboard' })
  // La de ANA sigue anotada en la sucursal de entrada: sin el arrastre, «Sacar aparato» en la otra no la alcanzaba.
  expect(await fila(ana.sesion)).toMatchObject({ venueId: entrada, revokedReason: 'device_removed_from_dashboard' })
  expect((await usar(ana.aparato, cambio.body.accessToken)).status).toBe(401)
})

it('🔴 Codex código r2 #1 · BETO cerró «todas sus sesiones» antes de usar la suya: «Sacar aparato» en la otra sucursal igual cierra a ANA', async () => {
  // ANA se cambió de sucursal → BETO teclea su PIN y la respuesta se pierde → BETO cierra todas sus sesiones desde otro equipo
  // → el DUEÑO saca el aparato en la sucursal a la que ANA se cambió: sin padre que arrastrar, la encuentra por D13.
  const ana = await entraAna()
  const entrada = (await fila(ana.sesion)).venueId
  const otra = entrada === venueId ? venueY : venueId
  const cambio = await request(server)
    .post('/api/v1/mobile/auth/refresh')
    .set('X-Device-Id', ana.aparato)
    .send({ refreshToken: ana.refresh, venueId: otra })
  expect(cambio.status).toBe(200)
  const r = await relevo(ana.aparato, cambio.body.accessToken, NUEVA, otra)
  expect(r.status).toBe(200)
  const beto = await sesionDe(r.body.refreshToken)
  await revokeAllSessionsForStaff(betoId, 'logout_all')
  expect(await fila(beto)).toMatchObject({ revokedReason: 'logout_all' })
  expect((await fila(ana.sesion)).revokedAt).toBeNull() // la tablet sigue con ANA

  await revokeSessionsForDevice({ venueId: otra, deviceId: ana.aparato, reason: 'device_removed_from_dashboard' })

  expect(await fila(ana.sesion)).toMatchObject({ venueId: entrada, revokedReason: 'device_removed_from_dashboard' })
  expect((await usar(ana.aparato, cambio.body.accessToken)).status).toBe(401)
})

it('🔴 Codex código r3 #1 · ANA se cambió de sucursal ANTES de D13 (lista vacía): el PIN la anota y «Sacar aparato» ahí la cierra', async () => {
  const ana = await entraAna()
  const entrada = (await fila(ana.sesion)).venueId
  const otra = entrada === venueId ? venueY : venueId
  const cambio = await request(server)
    .post('/api/v1/mobile/auth/refresh')
    .set('X-Device-Id', ana.aparato)
    .send({ refreshToken: ana.refresh, venueId: otra })
  expect(cambio.status).toBe(200)
  await prisma.session.update({ where: { id: ana.sesion }, data: { venuesConLlave: [] } }) // como la dejó la migración
  const r = await relevo(ana.aparato, cambio.body.accessToken, NUEVA, otra)
  expect(r.status).toBe(200)
  await revokeAllSessionsForStaff(betoId, 'logout_all')

  await revokeSessionsForDevice({ venueId: otra, deviceId: ana.aparato, reason: 'device_removed_from_dashboard' })

  expect(await fila(ana.sesion)).toMatchObject({ venueId: entrada, revokedReason: 'device_removed_from_dashboard' })
  expect((await usar(ana.aparato, cambio.body.accessToken)).status).toBe(401)
})
