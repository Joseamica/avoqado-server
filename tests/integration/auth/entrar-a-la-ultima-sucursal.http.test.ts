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
import { logAction } from '@/services/dashboard/activity-log.service'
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
      data: {
        venueId: venues.B,
        name: 'La que ganó',
        type: 'POS_ANDROID',
        status: 'ACTIVE',
        deviceUid: aparato,
        lastHeartbeat: new Date(),
      },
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

// ─── hz:23ae0a89:D3 · en un aparato nuevo, la app que sabe preguntar deja elegir ───────────────────────────────────────────────────
describe('aparato nuevo: la persona elige', () => {
  async function entrarEligiendo(correo: string, aparato?: string) {
    const peticion = request(server).post('/api/v1/mobile/auth/login').set('X-Puede-Elegir-Sucursal', '1')
    if (aparato) peticion.set('X-Device-Id', aparato).set('X-Device-Platform', 'ANDROID')
    const r = await peticion.send({ email: correo, password: CONTRASENA })
    expect(r.status).toBe(200)
    return r.body as { selectedVenueId: string; refreshToken: string; elegirSucursalEntre?: string[] }
  }
  async function elegir(refreshToken: string, venueId: string, aparato: string) {
    const r = await request(server)
      .post('/api/v1/mobile/auth/refresh')
      .set({ 'X-Device-Id': aparato, 'X-Device-Platform': 'ANDROID', 'X-Puede-Elegir-Sucursal': '1' })
      .send({ refreshToken, venueId })
    return { status: r.status, body: r.body as { refreshToken: string; accessToken: string } }
  }
  /** En qué sucursales quedó «entró» en la bitácora de esta persona (en integración `logAction` está simulada). */
  const entradas = (staffId: string) =>
    (logAction as jest.Mock).mock.calls.map(([a]) => a).filter(a => a.action === 'STAFF_LOGIN' && a.staffId === staffId)

  it('pregunta, y vuelve a preguntar hasta que alguien elija; después entra directo a la elegida', async () => {
    const { id, correo } = await persona('elige', 'A', 'B')
    const aparato = `elige-${SUF}`
    const aMedias = await entrarEligiendo(correo, aparato)
    expect(aMedias.elegirSucursalEntre).toEqual([venues.A, venues.B])
    // La app se cerró sin elegir: nada quedó anotado, ni el aparato dado de alta en la sugerida.
    expect(await prisma.terminal.count({ where: { deviceUid: aparato } })).toBe(0)

    const otraVez = await entrarEligiendo(correo, aparato)
    expect(otraVez.elegirSucursalEntre).toHaveLength(2)
    expect((await elegir(otraVez.refreshToken, venues.B, aparato)).status).toBe(200)

    const tercera = await entrarEligiendo(correo, aparato)
    expect(tercera.elegirSucursalEntre).toBeUndefined()
    expect(tercera.selectedVenueId).toBe(venues.B)
    // La bitácora sólo dice que entró donde de verdad entró: al elegir y en la entrada directa.
    expect(entradas(id).map(a => [a.venueId, a.data.method])).toEqual([
      [venues.B, 'password'],
      [venues.B, 'password'],
    ])
  })

  it('elegir la sugerida también cuenta como elegir', async () => {
    const { correo } = await persona('sugerida', 'A', 'B')
    const aparato = `sugerida-${SUF}`
    const r = await entrarEligiendo(correo, aparato)
    await elegir(r.refreshToken, r.selectedVenueId, aparato)
    expect((await entrarEligiendo(correo, aparato)).elegirSucursalEntre).toBeUndefined()
  })

  it('no pregunta con una sola que opere, ni a una app que no sabe preguntar, ni donde ya se trabaja', async () => {
    const una = await persona('una', 'A')
    expect((await entrarEligiendo(una.correo, `una-${SUF}`)).elegirSucursalEntre).toBeUndefined()

    const vieja = await persona('vieja', 'A', 'B')
    const r = await request(server)
      .post('/api/v1/mobile/auth/login')
      .set({ 'X-Device-Id': `vieja-${SUF}`, 'X-Device-Platform': 'ANDROID' })
      .send({ email: vieja.correo, password: CONTRASENA })
    expect(r.body).not.toHaveProperty('elegirSucursalEntre')

    // La caja de B: quien llega con A y B entra directo a B, aunque sea su primera vez en ella.
    const caja = `caja-elige-${SUF}`
    await entrar((await persona('cajera2', 'B')).correo, caja)
    const llega = await entrarEligiendo((await persona('llega', 'A', 'B')).correo, caja)
    expect(llega).toMatchObject({ selectedVenueId: venues.B })
    expect(llega.elegirSucursalEntre).toBeUndefined()
  })

  it('sólo ofrece las que operan; con una suspendida quedan dos', async () => {
    const { correo } = await persona('ofrece', 'A', 'B', 'C')
    await prisma.venue.update({ where: { id: venues.B }, data: { status: 'SUSPENDED' } })
    expect((await entrarEligiendo(correo, `ofrece-${SUF}`)).elegirSucursalEntre).toEqual([venues.A, venues.C])
  })

  it('si la app no pudo leer su identificador, pregunta: nunca abre una que nadie eligió', async () => {
    const { correo } = await persona('sinid', 'A', 'B')
    expect((await entrarEligiendo(correo)).elegirSucursalEntre).toHaveLength(2)
  })

  it('si se pierde la respuesta y toca otra, repetir con la llave recibida termina con las dos llaves en la elegida', async () => {
    const { correo } = await persona('pierde', 'A', 'B')
    const aparato = `pierde-${SUF}`
    const de = (llave: string) => (jwt.decode(llave) as { venueId?: string }).venueId
    const { refreshToken } = await entrarEligiendo(correo, aparato)
    await elegir(refreshToken, venues.A, aparato) // esta respuesta «se perdió»: la app conserva la llave de antes
    const r2 = await elegir(refreshToken, venues.B, aparato)
    expect([de(r2.body.accessToken), de(r2.body.refreshToken)]).toEqual([venues.B, venues.A]) // por esto la app renueva otra vez
    const r3 = await elegir(r2.body.refreshToken, venues.B, aparato)
    expect([de(r3.body.accessToken), de(r3.body.refreshToken)]).toEqual([venues.B, venues.B])
    expect((await entrarEligiendo(correo, aparato)).selectedVenueId).toBe(venues.B)
  })
})
