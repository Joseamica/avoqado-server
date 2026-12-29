/**
 * hz:45c542ef:D4 · Cambiar de persona sin internet: la credencial con que la caja, al volver la red, abre la sesión de quien ya había entrado.
 * Por HTTP y con un Postgres real y desechable.
 *
 * El caso, en una tablet de mostrador:
 *   ANA cobra → se cae el internet → BETO teclea su PIN y la tablet lo deja entrar (ya había entrado ahí antes) → vuelve la red → la tablet
 *   manda la CREDENCIAL que guardó de BETO, nunca su PIN, y el SERVIDOR abre su sesión si hoy sigue pudiendo entrar.
 */
import type { Server } from 'http'
import { StaffRole } from '@prisma/client'
import bcrypt from 'bcryptjs'
import jwt from 'jsonwebtoken'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { hashToken } from '@/services/auth/refreshGrant.service'
import { revokeSessionsForDevice } from '@/services/auth/session.service'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.setTimeout(60_000)

const SUF = `credrelevo_${Date.now()}`
const CORREO = `${SUF}@test.local`
const CONTRASENA = 'Clave-de-prueba-1'
const NUEVA = { 'x-device-platform': 'ANDROID', 'x-app-version': '2.27.0' }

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
  venueY = (await prisma.venue.create({ data: { organizationId: orgId, name: `Y ${SUF}`, slug: `y-${SUF}`, status: 'ACTIVE' } })).id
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
  betoId = (
    await prisma.staff.create({
      data: { email: `tpv-${SUF}@internal.avoqado.io`, firstName: 'Beto', lastName: 'Caja', active: true, emailVerified: false },
    })
  ).id
  for (const v of [venueId, venueY]) {
    await prisma.staffVenue.create({ data: { staffId: anaId, venueId: v, role: StaffRole.MANAGER, pin: '1357', active: true } })
    await prisma.staffVenue.create({ data: { staffId: betoId, venueId: v, role: StaffRole.CASHIER, pin: '2468', active: true } })
  }
})

afterEach(async () => {
  await prisma.staffVenue.updateMany({
    where: { staffId: betoId },
    data: { active: true, pin: '2468', role: StaffRole.CASHIER },
  })
  await prisma.staff.update({ where: { id: betoId }, data: { active: true } })
  await prisma.venue.update({ where: { id: venueId }, data: { status: 'ACTIVE' } })
})

afterAll(async () => {
  if (!venueId) return
  const personas = [anaId, betoId].filter(Boolean)
  const sucursales = [venueId, venueY].filter(Boolean)
  await prisma.activityLog.deleteMany({ where: { venueId: { in: sucursales } } })
  await prisma.cashDrawerEvent.deleteMany({ where: { venueId: { in: sucursales } } })
  await prisma.cashDrawerSession.deleteMany({ where: { venueId: { in: sucursales } } })
  await prisma.shift.deleteMany({ where: { venueId: { in: sucursales } } })
  await prisma.session.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.staff.deleteMany({ where: { id: { in: personas } } })
  await prisma.terminal.deleteMany({ where: { venueId: { in: sucursales } } })
  await prisma.venue.deleteMany({ where: { id: { in: sucursales } } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await new Promise<void>(listo => server.close(() => listo()))
})

/** Ana entra con correo en un aparato nuevo. */
async function entraAna(aparato = `aparato-${SUF}-${++n}`) {
  const login = await request(server)
    .post('/api/v1/mobile/auth/login')
    .set('X-Device-Id', aparato)
    .send({ email: CORREO, password: CONTRASENA })
  expect(login.status).toBe(200)
  const { sessionId } = await prisma.refreshGrant.findUniqueOrThrow({ where: { tokenHash: hashToken(login.body.refreshToken) } })
  return { aparato, access: login.body.accessToken as string, sesion: sessionId }
}

type Caja = { aparato: string; access: string }
const post = (de: Caja, ruta: string, cuerpo: object, sucursal = venueId) =>
  request(server)
    .post(`/api/v1/mobile/venues/${sucursal}/auth/${ruta}`)
    .set('Authorization', `Bearer ${de.access}`)
    .set('X-Device-Id', de.aparato)
    .set(NUEVA)
    .send(cuerpo)

const usar = (de: Caja) =>
  request(server).get('/api/v1/mobile/auth/passkeys').set('Authorization', `Bearer ${de.access}`).set('X-Device-Id', de.aparato).set(NUEVA)

/** Beto entró una vez con su PIN en la caja de Ana (con internet) y Ana volvió: así la caja tiene su credencial y la sesión de Ana. */
async function cajaQueConoceABeto() {
  const ana = await entraAna()
  const conPin = await post(ana, 'switch-user', { pin: '2468' })
  expect(conPin.status).toBe(200)
  return { ana, credencial: conPin.body.credencialDeRelevo as string, pinVersion: conPin.body.pinVersion as string }
}

it('🔴 con la credencial entra Beto, sin su PIN, con su puesto de HOY y la misma forma que el login', async () => {
  const { ana, credencial } = await cajaQueConoceABeto()
  await prisma.staffVenue.updateMany({ where: { staffId: betoId, venueId }, data: { role: StaffRole.WAITER } })

  const r = await post(ana, 'switch-user', { credencial })

  expect(r.status).toBe(200)
  expect(r.body.user.id).toBe(betoId)
  expect(r.body.user.venues[0]).toMatchObject({ id: venueId, role: StaffRole.WAITER, permisosVigentes: true })
  expect(r.body.credencialDeRelevo).toEqual(expect.any(String))
  const { sessionId } = await prisma.refreshGrant.findUniqueOrThrow({ where: { tokenHash: hashToken(r.body.refreshToken) } })
  // Nace viva y colgada de la de Ana (la cadena del aparato), y usarla no cierra a nadie: la caja todavía tiene que subir lo de Ana.
  expect(await prisma.session.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({
    pendienteDeUso: false,
    parentSessionId: ana.sesion,
  })
  expect((await usar({ aparato: ana.aparato, access: r.body.accessToken })).status).toBe(200)
  expect((await usar(ana)).status).toBe(200)
  // Si esta respuesta se pierde, la caja la pide otra vez.
  expect((await post(ana, 'switch-user', { credencial })).status).toBe(200)
})

describe('conservar: quien sale todavía tiene algo por subir', () => {
  const POR_DONDE = [
    ['Cambiar usuario', 'switch-user', {}],
    ['el candado', 'screen-unlock', { puedeRelevo: true }],
  ] as const

  it.each(POR_DONDE)('🔴 %s con el PIN y conservar: entra Beto y la sesión de Ana sigue sirviendo', async (_caso, ruta, mas) => {
    const ana = await entraAna()
    const r = await post(ana, ruta, { pin: '2468', conservar: true, ...mas })
    expect(r.status).toBe(200)
    expect(r.body.user.id).toBe(betoId)
    expect((await usar({ aparato: ana.aparato, access: r.body.accessToken })).status).toBe(200)
    expect((await usar(ana)).status).toBe(200)
  })

  it.each(POR_DONDE)('🔴 %s con el PIN sin conservar: como siempre, el primer uso de Beto cierra la de Ana', async (_caso, ruta, mas) => {
    const ana = await entraAna()
    const r = await post(ana, ruta, { pin: '2468', ...mas })
    expect((await usar({ aparato: ana.aparato, access: r.body.accessToken })).status).toBe(200)
    expect((await prisma.session.findUniqueOrThrow({ where: { id: ana.sesion } })).revokedReason).toBe('switch_user')
  })

  it('🔴 «Sacar aparato» cierra todas las de esa caja', async () => {
    const { ana, credencial } = await cajaQueConoceABeto()
    const beto = await post(ana, 'switch-user', { credencial })
    await revokeSessionsForDevice({ venueId, deviceId: ana.aparato, reason: 'device_removed' })
    expect((await usar(ana)).status).toBe(401)
    expect((await usar({ aparato: ana.aparato, access: beto.body.accessToken })).status).toBe(401)
  })
})

it('🔴 encadenados: la sesión que abrió la credencial de Beto sirve para abrir la siguiente', async () => {
  const { ana, credencial } = await cajaQueConoceABeto()
  const beto = await post(ana, 'switch-user', { credencial })
  const deAna = await post({ aparato: ana.aparato, access: beto.body.accessToken }, 'switch-user', { pin: '1357' })
  expect(deAna.status).toBe(200)
  expect(deAna.body.user.id).toBe(anaId)
})

it.each([
  ['le cambiaron el PIN', () => prisma.staffVenue.updateMany({ where: { staffId: betoId, venueId }, data: { pin: '9753' } })],
  ['lo sacaron de la sucursal', () => prisma.staffVenue.updateMany({ where: { staffId: betoId, venueId }, data: { active: false } })],
  ['lo dieron de baja', () => prisma.staff.update({ where: { id: betoId }, data: { active: false } })],
])('🔴 %s: 422 CREDENCIAL_YA_NO_VALE y la sesión de Ana sigue', async (_caso, pasa) => {
  const { ana, credencial } = await cajaQueConoceABeto()
  await pasa()
  const r = await post(ana, 'switch-user', { credencial })
  expect(r.status).toBe(422)
  expect(r.body.code).toBe('CREDENCIAL_YA_NO_VALE')
  expect((await usar(ana)).status).toBe(200)
})

it('🔴 en otra tablet, en otra sucursal, vencida o inventada: 422', async () => {
  const { ana, credencial } = await cajaQueConoceABeto()
  const otra = await entraAna()
  expect((await post(otra, 'switch-user', { credencial })).status).toBe(422)

  const { sub, iss, aud, type, pinVersion, deviceUid } = jwt.decode(credencial) as jwt.JwtPayload
  const dentro = { sub, iss, aud, type, pinVersion, deviceUid, venueId }
  const secreto = process.env.ACCESS_TOKEN_SECRET!
  const vencida = jwt.sign({ ...dentro, iat: Math.floor(Date.now() / 1000) - 10, exp: Math.floor(Date.now() / 1000) - 5 }, secreto)
  expect((await post(ana, 'switch-user', { credencial: vencida })).status).toBe(422)
  const deOtraSucursal = jwt.sign({ ...dentro, venueId: venueY }, secreto, { expiresIn: '1d' })
  expect((await post(ana, 'switch-user', { credencial: deOtraSucursal })).status).toBe(422)
  // La firma del reloj checador y un token de sesión no son credenciales de relevo.
  const delChecador = jwt.sign({ ...dentro, type: 'checador-pos', aud: 'avoqado-checador-pos' }, secreto, { expiresIn: '1d' })
  expect((await post(ana, 'switch-user', { credencial: delChecador })).status).toBe(422)
  expect((await post(ana, 'switch-user', { credencial: ana.access })).status).toBe(422)
  expect((await post(ana, 'switch-user', { credencial: 'no-es-nada' })).status).toBe(422)
})

it('🔴 la credencial no es una sesión: ninguna ruta la acepta como llave', async () => {
  const { ana, credencial } = await cajaQueConoceABeto()
  expect((await usar({ aparato: ana.aparato, access: credencial })).status).toBe(401)
})

it('🔴 sin una sesión viva en ESE aparato no abre nada', async () => {
  const { ana, credencial } = await cajaQueConoceABeto()
  await prisma.session.updateMany({ where: { id: ana.sesion }, data: { revokedAt: new Date(), revokedReason: 'prueba' } })
  const otra = { ...(await entraAna()), aparato: ana.aparato }
  expect((await post(otra, 'switch-user', { credencial })).status).toBe(401)
})

it('PIN o credencial, exactamente uno', async () => {
  const { ana, credencial } = await cajaQueConoceABeto()
  expect((await post(ana, 'switch-user', { pin: '2468', credencial })).status).toBe(400)
  expect((await post(ana, 'switch-user', {})).status).toBe(400)
  // El POS escribe los opcionales vacíos como null: valen como ausentes.
  expect((await post(ana, 'switch-user', { pin: null, credencial })).status).toBe(200)
  expect((await post(ana, 'switch-user', { pin: '2468', credencial: null })).status).toBe(200)
})

it('un negocio suspendido dice por qué, igual que con el PIN', async () => {
  const { ana, credencial } = await cajaQueConoceABeto()
  await prisma.venue.update({ where: { id: venueId }, data: { status: 'SUSPENDED' } })
  const r = await post(ana, 'switch-user', { credencial })
  expect(r.status).toBe(403)
})

it('🔴 abrir sesiones con credencial no gasta los intentos de PIN', async () => {
  const { ana, credencial } = await cajaQueConoceABeto()
  const antes = Number((await post(ana, 'switch-user', { pin: '0000' })).headers['ratelimit-remaining'])
  for (let i = 0; i < 3; i++) expect((await post(ana, 'switch-user', { credencial })).status).toBe(200)
  const despues = Number((await post(ana, 'switch-user', { pin: '0000' })).headers['ratelimit-remaining'])
  expect(despues).toBe(antes - 1)
})

it('destapar el candado también la entrega: a la titular, a quien releva y al aprender el PIN', async () => {
  const ana = await entraAna()
  const aprende = await post(ana, 'screen-lock/learn', { pin: '1357' })
  const destapa = await post(ana, 'screen-unlock', { pin: '1357', puedeRelevo: true })
  const releva = await post(ana, 'screen-unlock', { pin: '2468', puedeRelevo: true })
  expect(destapa.body.result).toBe('UNLOCKED')
  expect(releva.body.result).toBe('SWITCHED')
  for (const [r, quien] of [
    [aprende, anaId],
    [destapa, anaId],
    [releva, betoId],
  ] as const) {
    expect((jwt.decode(r.body.credencialDeRelevo) as jwt.JwtPayload).sub).toBe(quien)
  }
  // Y sirve: Ana vuelve a su propia caja con la suya.
  expect((await post(ana, 'switch-user', { credencial: destapa.body.credencialDeRelevo })).body.user.id).toBe(anaId)
})

describe('¿quién puede entrar todavía sin internet?', () => {
  const vigentes = (de: Caja, personas: object[]) => post(de, 'relevo/vigentes', { personas })

  it('🔴 contesta sólo por quien sigue, con su puesto y sus permisos de hoy', async () => {
    const { ana, pinVersion } = await cajaQueConoceABeto()
    const r = await vigentes(ana, [{ staffId: betoId, pinVersion }])
    expect(r.status).toBe(200)
    expect(r.body.personas).toHaveLength(1)
    expect(r.body.personas[0]).toMatchObject({
      pinVersion,
      user: { id: betoId, firstName: 'Beto', venues: [{ id: venueId, role: StaffRole.CASHIER, permisosVigentes: true }] },
    })
    expect(JSON.stringify(r.body)).not.toContain('2468')

    await prisma.staffVenue.updateMany({ where: { staffId: betoId, venueId }, data: { pin: '9753' } })
    expect((await vigentes(ana, [{ staffId: betoId, pinVersion }])).body.personas).toEqual([])
  })

  it('🔴 dado de baja, de otra sucursal o inventado: no viene', async () => {
    const { ana, pinVersion } = await cajaQueConoceABeto()
    const enY = await prisma.staffVenue.findFirstOrThrow({ where: { staffId: betoId, venueId: venueY } })
    expect((await vigentes(ana, [{ staffId: betoId, pinVersion: `${enY.id}:${enY.pinVersion}` }])).body.personas).toEqual([])
    expect((await vigentes(ana, [{ staffId: anaId, pinVersion }])).body.personas).toEqual([])
    await prisma.staff.update({ where: { id: betoId }, data: { active: false } })
    expect((await vigentes(ana, [{ staffId: betoId, pinVersion }])).body.personas).toEqual([])
  })

  it('hasta 50 por petición y con sesión', async () => {
    const { ana, pinVersion } = await cajaQueConoceABeto()
    expect((await vigentes(ana, Array(51).fill({ staffId: betoId, pinVersion }))).status).toBe(400)
    expect((await vigentes(ana, [])).body.personas).toEqual([])
    expect((await vigentes({ aparato: ana.aparato, access: 'nada' }, [])).status).toBe(401)
  })
})

/**
 * De quién es lo de la caja cuando lo entrega otra persona. BETO entró sin internet, abrió, metió, sacó o cerró, y su sesión ya no se puede
 * abrir (le cambiaron el PIN durante la caída): lo entrega la de quien esté, con la credencial de Beto como firma. Queda a nombre de Beto.
 */
describe('lo de la caja queda a nombre de quien lo hizo, aunque lo entregue otra persona', () => {
  const caja = (de: Caja, accion: string, cuerpo: object) =>
    request(server)
      .post(`/api/v1/mobile/venues/${venueId}/cash-drawer/${accion}`)
      .set('Authorization', `Bearer ${de.access}`)
      .set('X-Device-Id', de.aparato)
      .set(NUEVA)
      .send(cuerpo)
  const llave = () => `caja-${SUF}-${++n}`
  const abrir = async (de: Caja, extra: object = {}) => {
    const r = await caja(de, 'open', { startingAmount: 100, localId: llave(), ...extra })
    expect(r.status).toBe(201)
    return r.body.data.id as string
  }
  const guardada = (id: string) => prisma.cashDrawerSession.findUniqueOrThrow({ where: { id }, include: { events: true } })
  /** El cierre en la bitácora: con declaración va en la misma transacción; sin ella, por `logAction` (fingida en `integration-setup.ts`). */
  const notaDelCierre = async (entityId: string) =>
    (await prisma.activityLog.findFirst({ where: { venueId, action: 'CASH_DRAWER_CLOSED', entityId } })) ??
    (logAction as jest.Mock).mock.calls.map(([fila]) => fila).find(f => f.action === 'CASH_DRAWER_CLOSED' && f.entityId === entityId)

  /** Ana en la caja; Beto entró ahí otro día y hoy le cambiaron el PIN: su credencial ya no abre sesión, pero dice de quién es. */
  async function betoYaNoPuedeEntrar() {
    const { ana, credencial } = await cajaQueConoceABeto()
    await prisma.session.deleteMany({ where: { staffId: betoId } })
    await prisma.staffVenue.updateMany({ where: { staffId: betoId, venueId }, data: { pin: '8642' } })
    expect((await post(ana, 'switch-user', { credencial })).status).toBe(422)
    return { ana, credencial }
  }

  afterEach(async () => {
    await prisma.cashDrawerSession.updateMany({ where: { venueId, status: 'OPEN' }, data: { status: 'CLOSED', closedAt: new Date() } })
    await prisma.shift.updateMany({ where: { venueId, status: 'OPEN' }, data: { status: 'CLOSED', endTime: new Date() } })
  })

  it('🔴 el cierre que hizo Beto lo entrega la sesión de Ana y lo firma Beto', async () => {
    const { ana, credencial } = await betoYaNoPuedeEntrar()
    const id = await abrir(ana)

    const r = await caja(ana, 'close', { actualAmount: 100, sessionId: id, localId: llave(), staffId: betoId, firmaDelAutor: credencial })

    expect(r.status).toBe(200)
    const s = await guardada(id)
    expect(s).toMatchObject({ status: 'CLOSED', closedByStaffId: betoId, closedByName: 'Beto Caja' })
    expect(s.events.find(e => e.type === 'CLOSE')).toMatchObject({ staffId: betoId, staffName: 'Beto Caja' })
    expect(await notaDelCierre(id)).toMatchObject({ staffId: anaId, data: { autor: betoId, subidoPor: anaId } })
  })

  it('🔴 el día que cambian las llaves del SERVIDOR: su credencial ya no abre sesión, pero el cierre sigue siendo suyo', async () => {
    const { ana, credencial } = await cajaQueConoceABeto()
    const DE_ANTES = 'la-llave-de-antes-del-cambio'
    const deAntes = jwt.sign(jwt.decode(credencial) as object, DE_ANTES)
    await prisma.session.deleteMany({ where: { staffId: betoId } })
    const id = await abrir(ana)
    process.env.ACCESS_TOKEN_SECRET_ANTERIOR = DE_ANTES
    try {
      // Con una llave retirada no entra nadie.
      expect((await post(ana, 'switch-user', { credencial: deAntes })).status).toBe(422)
      const r = await caja(ana, 'close', { actualAmount: 100, sessionId: id, localId: llave(), staffId: betoId, firmaDelAutor: deAntes })
      expect(r.status).toBe(200)
    } finally {
      delete process.env.ACCESS_TOKEN_SECRET_ANTERIOR
    }
    expect(await guardada(id)).toMatchObject({ status: 'CLOSED', closedByStaffId: betoId, closedByName: 'Beto Caja' })
  })

  it('🔴 la apertura que hizo Beto la entrega la sesión de Ana y la caja queda abierta por Beto', async () => {
    const { ana, credencial } = await betoYaNoPuedeEntrar()

    const id = await abrir(ana, { staffId: betoId, firmaDelAutor: credencial })

    const s = await guardada(id)
    expect(s).toMatchObject({ openedByStaffId: betoId, openedByName: 'Beto Caja' })
    expect(s.events.find(e => e.type === 'OPEN')).toMatchObject({ staffId: betoId, staffName: 'Beto Caja' })
    expect(await prisma.shift.findUniqueOrThrow({ where: { id: s.shiftId! } })).toMatchObject({ staffId: betoId })
  })

  it('🔴 la apertura, igual aunque lo hayan dado de baja antes de que suba', async () => {
    const { ana, credencial } = await betoYaNoPuedeEntrar()
    await prisma.staffVenue.updateMany({ where: { staffId: betoId }, data: { active: false } })

    const id = await abrir(ana, { staffId: betoId, firmaDelAutor: credencial })

    const s = await guardada(id)
    expect(s).toMatchObject({ openedByStaffId: betoId, openedByName: 'Beto Caja' })
    expect(await prisma.shift.findUniqueOrThrow({ where: { id: s.shiftId! } })).toMatchObject({ staffId: betoId })
  })

  it('🔴 aunque además lo hayan dado de baja: la firma dice quién contó, no lo deja entrar', async () => {
    const { ana, credencial } = await betoYaNoPuedeEntrar()
    const id = await abrir(ana)
    await prisma.staffVenue.updateMany({ where: { staffId: betoId }, data: { active: false } })

    const r = await caja(ana, 'close', { actualAmount: 100, sessionId: id, localId: llave(), staffId: betoId, firmaDelAutor: credencial })

    expect(r.status).toBe(200)
    expect(await guardada(id)).toMatchObject({ closedByStaffId: betoId })
  })

  it('🔴 el retiro y la entrada que hizo Beto, igual', async () => {
    const { ana, credencial } = await betoYaNoPuedeEntrar()
    const id = await abrir(ana)
    for (const accion of ['pay-in', 'pay-out']) {
      const r = await caja(ana, accion, { amount: 10, sessionId: id, localId: llave(), staffId: betoId, firmaDelAutor: credencial })
      expect(r.status).toBe(201)
    }
    const movimientos = (await guardada(id)).events.filter(e => e.type !== 'OPEN')
    expect(movimientos.map(e => e.staffId)).toEqual([betoId, betoId])
  })

  it.each([
    ['otro aparato', async () => (await cajaQueConoceABeto()).credencial],
    ['otra persona', async () => (await post(await entraAna(), 'switch-user', { pin: '1357' })).body.credencialDeRelevo as string],
    ['nadie (inventada)', async () => 'no-es-una-firma'],
  ])('🔴 una firma de %s no sirve: el cierre queda de quien lo entrega y se anota a quién declaró el aparato', async (_de, firma) => {
    const { ana } = await betoYaNoPuedeEntrar()
    const id = await abrir(ana)
    await prisma.staffVenue.updateMany({ where: { staffId: betoId, venueId }, data: { pin: '2468' } })
    const firmaDelAutor = await firma()
    await prisma.session.deleteMany({ where: { staffId: betoId } })

    const r = await caja(ana, 'close', { actualAmount: 100, sessionId: id, localId: llave(), staffId: betoId, firmaDelAutor })

    expect(r.status).toBe(200)
    expect(await guardada(id)).toMatchObject({ closedByStaffId: anaId })
    expect(await notaDelCierre(id)).toMatchObject({
      data: { autorDelAparato: betoId, autorNoAceptado: 'SIN_SESION_EN_EL_APARATO' },
    })
  })

  it('sin firma, el cierre de quien tuvo su sesión en ese aparato durante esa caja también queda a su nombre', async () => {
    const { ana } = await cajaQueConoceABeto()
    const id = await abrir(ana)
    const beto = await post(ana, 'switch-user', { pin: '2468', conservar: true })
    expect(beto.status).toBe(200)

    const r = await caja({ aparato: ana.aparato, access: beto.body.accessToken }, 'close', {
      actualAmount: 100,
      sessionId: id,
      localId: llave(),
      staffId: anaId,
    })

    expect(r.status).toBe(200)
    expect(await guardada(id)).toMatchObject({ closedByStaffId: anaId })
  })

  it('sin declarar a nadie (las apps de hoy), abre y cierra a nombre de la sesión, sin notas', async () => {
    const ana = await entraAna()
    const id = await abrir(ana)
    expect((await caja(ana, 'close', { actualAmount: 100, sessionId: id, localId: llave() })).status).toBe(200)
    expect(await guardada(id)).toMatchObject({ openedByStaffId: anaId, closedByStaffId: anaId })
    const { data } = await notaDelCierre(id)
    expect(Object.keys(data)).not.toEqual(expect.arrayContaining(['autor']))
    expect(Object.keys(data)).not.toEqual(expect.arrayContaining(['subidoPor']))
  })
})
