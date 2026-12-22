/**
 * A qué sucursal entra el POS cuando la persona tiene dos o más (hz:23ae0a89:D1), por HTTP y con un Postgres real y desechable.
 *
 * Lo que pasó en producción (21-dic): una persona con dos negocios entraba a uno u otro sin elegir; la lista se leía sin orden
 * y se tomaba la primera. Cayó en el vacío y la caja enseñó «Todos los productos» en blanco.
 */
import type { Server } from 'http'
import { StaffRole, TerminalStatus } from '@prisma/client'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { createSession } from '@/services/auth/session.service'
import { registerDeviceSeen } from '@/services/mobile/deviceRegistry.service'

jest.setTimeout(60_000)

const SUF = `ultsuc_${Date.now()}`
const CONTRASENA = 'Clave-de-prueba-1'

let server: Server
let orgId: string
let hash: string
const venues: Record<'A' | 'B' | 'C', string> = { A: '', B: '', C: '' }
const personas: string[] = []

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
  hash = await bcrypt.hash(CONTRASENA, 4)
  orgId = (await prisma.organization.create({ data: { name: `Org ${SUF}`, email: `org-${SUF}@test.local`, phone: '5555555555' } })).id
  for (const n of ['A', 'B', 'C'] as const) {
    venues[n] = (
      await prisma.venue.create({
        data: { organizationId: orgId, name: `${n} ${SUF}`, slug: `${n}-${SUF}`.toLowerCase(), status: 'ACTIVE' },
      })
    ).id
  }
})

afterEach(async () => {
  if (venues.B) await prisma.venue.update({ where: { id: venues.B }, data: { status: 'ACTIVE' } })
})

afterAll(async () => {
  // Sin venues no se creó nada de este archivo: ningún deleteMany corre con filtros vacíos.
  if (!venues.A) return
  const ids = Object.values(venues).filter(Boolean)
  await prisma.session.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.terminal.deleteMany({ where: { venueId: { in: ids } } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.staff.deleteMany({ where: { id: { in: personas } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await new Promise<void>(listo => server.close(() => listo()))
})

/** Una persona nueva con acceso a estas sucursales, dadas de alta en este orden. */
async function persona(nombre: string, ...en: Array<'A' | 'B' | 'C'>) {
  const correo = `${nombre}-${SUF}@test.local`.toLowerCase()
  const { id } = await prisma.staff.create({
    data: { email: correo, firstName: nombre, lastName: 'Prueba', password: hash, emailVerified: true, active: true },
  })
  personas.push(id)
  for (const [i, n] of en.entries()) {
    await prisma.staffVenue.create({
      data: { staffId: id, venueId: venues[n], role: StaffRole.MANAGER, active: true, startDate: new Date(Date.UTC(2026, 0, 1 + i)) },
    })
  }
  return { id, correo }
}

async function entrar(correo: string, aparato?: string) {
  const peticion = request(server).post('/api/v1/mobile/auth/login')
  if (aparato) peticion.set('X-Device-Id', aparato).set('X-Device-Platform', 'ANDROID')
  const r = await peticion.send({ email: correo, password: CONTRASENA })
  expect({ status: r.status, error: r.status === 200 ? null : r.body }).toEqual({ status: 200, error: null })
  // Las apps que no conocen `selectedVenueId` (iOS y ANDROID anterior a noviembre) abren la PRIMERA de la lista.
  expect(r.body.user.venues[0].id).toBe(r.body.selectedVenueId)
  // Y las dos llaves son de esa misma sucursal: si no, la app enseñaría una y el SERVIDOR trabajaría en otra.
  for (const llave of [r.body.accessToken, r.body.refreshToken]) {
    expect((jwt.decode(llave) as { venueId?: string }).venueId).toBe(r.body.selectedVenueId)
  }
  return r.body as { selectedVenueId: string; accessToken: string; refreshToken: string; user: { venues: Array<{ id: string }> } }
}

async function cambiarDeSucursal(refreshToken: string, venueId: string, aparato: string) {
  const r = await request(server)
    .post('/api/v1/mobile/auth/refresh')
    .set('X-Device-Id', aparato)
    .set('X-Device-Platform', 'ANDROID')
    .send({ refreshToken, venueId })
  expect(r.status).toBe(200)
}

it('en un aparato conocido entra a la última sucursal que usó ese aparato, y la lista trae todas con ella primero', async () => {
  const { correo } = await persona('cambia', 'A', 'B')
  const aparato = `ap1-${SUF}`
  const primera = await entrar(correo, aparato)
  const otra = primera.selectedVenueId === venues.A ? venues.B : venues.A
  await cambiarDeSucursal(primera.refreshToken, otra, aparato)

  const segunda = await entrar(correo, aparato)
  expect(segunda.selectedVenueId).toBe(otra)
  expect(segunda.user.venues).toHaveLength(2)
})

it('la caja de una sucursal mete ahí a quien entra por primera vez en ella, aunque venga de otra', async () => {
  const cajera = await persona('cajera', 'B')
  const duena = await persona('duena', 'A', 'B')
  const caja = `caja-${SUF}`
  await entrar(cajera.correo, caja)
  await createSession({ staffId: duena.id, venueId: venues.A, authMethod: 'PASSWORD' })

  expect((await entrar(duena.correo, caja)).selectedVenueId).toBe(venues.B)
})

it('en un aparato nuevo entra a la última sucursal que usó la persona, también si se cambió a media sesión', async () => {
  const { id, correo } = await persona('estrena', 'A', 'B', 'C')
  await createSession({ staffId: id, venueId: venues.B, authMethod: 'PASSWORD' })
  expect((await entrar(correo, `nuevo1-${SUF}`)).selectedVenueId).toBe(venues.B)

  const sesion = await createSession({ staffId: id, venueId: venues.A, authMethod: 'PASSWORD' })
  await prisma.session.update({ where: { id: sesion.id }, data: { venuesConLlave: [venues.C] } })
  expect((await entrar(correo, `nuevo2-${SUF}`)).selectedVenueId).toBe(venues.C)
})

it('un relevo por PIN que nunca se usó no cuenta como la última sucursal de la persona', async () => {
  const { id, correo } = await persona('relevo', 'A', 'B')
  await createSession({ staffId: id, venueId: venues.A, authMethod: 'PASSWORD' })
  const sinUsar = await createSession({ staffId: id, venueId: venues.B, authMethod: 'PIN' })
  // Un minuto después: con la misma hora, la prueba podría pasar sin el filtro.
  await prisma.session.update({ where: { id: sinUsar.id }, data: { pendienteDeUso: true, createdAt: new Date(Date.now() + 60_000) } })

  expect((await entrar(correo, `tras-relevo-${SUF}`)).selectedVenueId).toBe(venues.A)
})

it('ninguna consulta ni reporte de la sucursal anterior cambia a dónde se entra, por tarde que termine', async () => {
  const { id, correo } = await persona('lenta', 'A', 'B')
  const aparato = `lenta-${SUF}`
  const primera = await entrar(correo, aparato)
  expect(primera.selectedVenueId).toBe(venues.A)
  await cambiarDeSucursal(primera.refreshToken, venues.B, aparato)
  // Lo que hace el registro pasivo cuando por fin termina la consulta de A: su última actividad queda después del cambio.
  await registerDeviceSeen({ venueId: venues.A, staffId: id, identity: { deviceUid: aparato, platform: 'ANDROID' } })

  expect((await entrar(correo, aparato)).selectedVenueId).toBe(venues.B)
})

it('si otra petición da de alta el aparato en ese mismo instante, la entrada se anota igual', async () => {
  const { id, correo } = await persona('carrera', 'A', 'B')
  const aparato = `carrera-${SUF}`
  const primera = await entrar(correo, aparato)
  // El alta que pierde contra otra (índice único) sólo relee la fila de la que ganó.
  const alta = jest.spyOn(prisma.terminal, 'create').mockImplementationOnce((async () => {
    await prisma.terminal.create({
      data: { venueId: venues.B, name: 'La que ganó', type: 'POS_ANDROID', status: 'ACTIVE', deviceUid: aparato, lastHeartbeat: new Date() },
    })
    throw Object.assign(new Error('unique'), { code: 'P2002' })
  }) as never)
  await cambiarDeSucursal(primera.refreshToken, venues.B, aparato)
  expect(alta).toHaveBeenCalled()
  alta.mockRestore()
  await registerDeviceSeen({ venueId: venues.A, staffId: id, identity: { deviceUid: aparato, platform: 'ANDROID' } })

  expect((await entrar(correo, aparato)).selectedVenueId).toBe(venues.B)
})

it('sin historial entra siempre a la misma (la primera que le dieron), aunque cambie su fila', async () => {
  const { id, correo } = await persona('nueva', 'B', 'A')
  // Actualizar la fila la mueve en la tabla: sin orden, la base la devolvía después.
  await prisma.staffVenue.updateMany({ where: { staffId: id, venueId: venues.B }, data: { totalOrders: 1 } })
  expect((await entrar(correo)).selectedVenueId).toBe(venues.B)
})

it('nunca entra a la última si ya está suspendida, ni a una de la que ya la quitaron', async () => {
  const { id, correo } = await persona('corte', 'A', 'B', 'C')
  const aparato = `corte-${SUF}`
  const primera = await entrar(correo, aparato)
  await cambiarDeSucursal(primera.refreshToken, venues.B, aparato)

  await prisma.venue.update({ where: { id: venues.B }, data: { status: 'SUSPENDED' } })
  const conSuspendida = await entrar(correo, aparato)
  expect(conSuspendida.selectedVenueId).toBe(venues.A)
  expect(conSuspendida.user.venues).toHaveLength(3) // el contrato sigue: también la suspendida, pero no primero

  await prisma.staffVenue.updateMany({ where: { staffId: id, venueId: venues.A }, data: { active: false } })
  expect((await entrar(correo, aparato)).selectedVenueId).toBe(venues.C)
})

it('un aparato retirado en el panel sigue entrando a la última que usó: retirarlo no le quita la entrada', async () => {
  const { correo } = await persona('retirada', 'A', 'B')
  const aparato = `retirado-${SUF}`
  const primera = await entrar(correo, aparato)
  await cambiarDeSucursal(primera.refreshToken, venues.B, aparato)
  await prisma.terminal.updateMany({ where: { deviceUid: aparato, venueId: venues.B }, data: { status: TerminalStatus.RETIRED } })

  expect((await entrar(correo, aparato)).selectedVenueId).toBe(venues.B)
})
