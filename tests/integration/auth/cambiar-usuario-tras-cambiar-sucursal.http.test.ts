/**
 * «Cambiar usuario» después de cambiar de sucursal, por HTTP y con un Postgres real y desechable.
 *
 * Lo que pasó en producción (30-nov): un dueño con varias sucursales entró al POS de WINDOWS, se cambió a otra sucursal
 * y en «Cambiar usuario» tecleó el PIN correcto de un gerente de esa sucursal. El POS dijo «PIN incorrecto»: el servidor
 * ni miró el PIN («Relevo rechazado: sesión saliente inválida»), porque el token ya era de la sucursal nueva pero la
 * Session seguía anotada en la de entrada.
 *
 * Recorrido: entrar con correo (la sesión nace en la sucursal A) → renovar pidiendo la B → «Cambiar usuario» en la B con
 * el PIN de alguien de la B → 200, y la sesión de quien entra queda en la B. La sesión del dueño se queda anotada en la A, con la B en su lista.
 */
import type { Server } from 'http'
import { OrgRole, StaffRole } from '@prisma/client'
import bcrypt from 'bcryptjs'
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { hashToken } from '@/services/auth/refreshGrant.service'
import { revokeSessionsForDevice } from '@/services/auth/session.service'

jest.setTimeout(60_000)

const SUF = `cambsuc_${Date.now()}`
const CORREO = `${SUF}@test.local`
const CONTRASENA = 'Clave-de-prueba-1'
const APARATO = `aparato-${SUF}`
const PIN_DEL_GERENTE = '1993'

let server: Server
let orgId: string
let venueA: string
let venueB: string
let duenoId: string
let gerenteId: string

beforeAll(async () => {
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
  orgId = (await prisma.organization.create({ data: { name: `Org ${SUF}`, email: `org-${SUF}@test.local`, phone: '5555555555' } })).id
  venueA = (await prisma.venue.create({ data: { organizationId: orgId, name: `A ${SUF}`, slug: `a-${SUF}`, status: 'ACTIVE' } })).id
  venueB = (await prisma.venue.create({ data: { organizationId: orgId, name: `B ${SUF}`, slug: `b-${SUF}`, status: 'ACTIVE' } })).id
  duenoId = (
    await prisma.staff.create({
      data: {
        email: CORREO,
        firstName: 'Dueño',
        lastName: 'Varias',
        password: await bcrypt.hash(CONTRASENA, 4),
        emailVerified: true,
        active: true,
      },
    })
  ).id
  await prisma.staffVenue.create({ data: { staffId: duenoId, venueId: venueA, role: StaffRole.OWNER, active: true } })
  await prisma.staffVenue.create({ data: { staffId: duenoId, venueId: venueB, role: StaffRole.OWNER, active: true } })
  // El gerente de la B, sin correo real ni contraseña: sólo PIN (como «Solo TPV»).
  gerenteId = (
    await prisma.staff.create({
      data: { email: `tpv-${SUF}@internal.avoqado.io`, firstName: 'Manager', lastName: 'A', active: true, emailVerified: false },
    })
  ).id
  // Está en las dos para que la prueba no dependa de en cuál nace la sesión del dueño (el login toma la primera operativa).
  await prisma.staffVenue.create({
    data: { staffId: gerenteId, venueId: venueA, role: StaffRole.MANAGER, pin: PIN_DEL_GERENTE, active: true },
  })
  await prisma.staffVenue.create({
    data: { staffId: gerenteId, venueId: venueB, role: StaffRole.MANAGER, pin: PIN_DEL_GERENTE, active: true },
  })
})

afterAll(async () => {
  // Sin venues no se creó nada de este archivo: ningún deleteMany corre con filtros vacíos.
  if (!venueA) return
  const personas = [duenoId, gerenteId].filter(Boolean)
  await prisma.session.deleteMany({ where: { staffId: { in: personas } } }) // sus RefreshGrant caen en cascada
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.staff.deleteMany({ where: { id: { in: personas } } })
  await prisma.venue.deleteMany({ where: { id: { in: [venueA, venueB].filter(Boolean) } } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
  await new Promise<void>(listo => server.close(() => listo()))
})

it('entra en una sucursal, se cambia a la otra y «Cambiar usuario» con el PIN de esa sucursal entra', async () => {
  // 1. Entrar con correo: la sesión nace en la primera sucursal operativa.
  const login = await request(server)
    .post('/api/v1/mobile/auth/login')
    .set('X-Device-Id', APARATO)
    .send({ email: CORREO, password: CONTRASENA })
  expect(login.status).toBe(200)
  const { sessionId } = await prisma.refreshGrant.findUniqueOrThrow({ where: { tokenHash: hashToken(login.body.refreshToken) } })
  const entrada = (await prisma.session.findUniqueOrThrow({ where: { id: sessionId } })).venueId
  const otra = entrada === venueA ? venueB : venueA

  // 2. Cambiar de sucursal en el POS = renovar pidiendo la otra.
  const cambio = await request(server)
    .post('/api/v1/mobile/auth/refresh')
    .set('X-Device-Id', APARATO)
    .send({ refreshToken: login.body.refreshToken, venueId: otra })
  expect(cambio.status).toBe(200)
  // La fila de la sesión se queda donde nació, a propósito, y anota la sucursal a la que se cambió (D13).
  expect(await prisma.session.findUniqueOrThrow({ where: { id: sessionId } })).toMatchObject({ venueId: entrada, venuesConLlave: [otra] })

  // 3. «Cambiar usuario» en la sucursal a la que se cambió, con el PIN de su gerente.
  const relevo = await request(server)
    .post(`/api/v1/mobile/venues/${otra}/auth/switch-user`)
    .set('Authorization', `Bearer ${cambio.body.accessToken}`)
    .set('X-Device-Id', APARATO)
    .send({ pin: PIN_DEL_GERENTE })

  expect({ status: relevo.status, error: relevo.status === 200 ? null : relevo.body }).toEqual({ status: 200, error: null })
  const sesionDelGerente = await prisma.session.findFirstOrThrow({ where: { staffId: gerenteId, revokedAt: null } })
  expect(sesionDelGerente).toMatchObject({ venueId: otra, deviceId: APARATO })
})

it('un dueño SÓLO por organización (sin alta en la otra sucursal) no entrega la tablet allá: lo mismo que la renovación', async () => {
  // Codex r2: `requireVenueMembership` lo deja pasar por ser dueño de la organización, pero no podría renovar hacia la B.
  const correo = `org-${CORREO}`
  const duenoOrg = (
    await prisma.staff.create({
      data: {
        email: correo,
        firstName: 'Dueño',
        lastName: 'Org',
        password: await bcrypt.hash(CONTRASENA, 4),
        emailVerified: true,
        active: true,
      },
    })
  ).id
  try {
    await prisma.staffOrganization.create({
      data: { staffId: duenoOrg, organizationId: orgId, role: OrgRole.OWNER, isActive: true, isPrimary: true },
    })
    await prisma.staffVenue.create({ data: { staffId: duenoOrg, venueId: venueA, role: StaffRole.OWNER, active: true } })
    const aparato = `${APARATO}-org`
    const login = await request(server)
      .post('/api/v1/mobile/auth/login')
      .set('X-Device-Id', aparato)
      .send({ email: correo, password: CONTRASENA })
    expect(login.status).toBe(200)

    const relevo = await request(server)
      .post(`/api/v1/mobile/venues/${venueB}/auth/switch-user`)
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .set('X-Device-Id', aparato)
      .send({ pin: PIN_DEL_GERENTE })

    expect(relevo.status).toBe(401)
    expect(await prisma.session.count({ where: { staffId: gerenteId, venueId: venueB, deviceId: aparato } })).toBe(0)
  } finally {
    await prisma.session.deleteMany({ where: { staffId: duenoOrg } })
    await prisma.staffVenue.deleteMany({ where: { staffId: duenoOrg } })
    await prisma.staffOrganization.deleteMany({ where: { staffId: duenoOrg } })
    await prisma.staff.deleteMany({ where: { id: duenoOrg } })
  }
})

// hz:4e87da3e:D13 · el caso: la tablet entra en la sucursal X → se cambia a la Y → el DUEÑO toca «Sacar aparato» en la Y →
// ⚠️ hoy el panel decía «Este aparato no tenía ninguna sesión abierta» y la tablet seguía trabajando en la Y.
describe('🔴 D13 · «Sacar aparato» después de cambiar de sucursal', () => {
  async function entraYSeCambia(aparato: string) {
    const login = await request(server)
      .post('/api/v1/mobile/auth/login')
      .set('X-Device-Id', aparato)
      .send({ email: CORREO, password: CONTRASENA })
    expect(login.status).toBe(200)
    const { sessionId } = await prisma.refreshGrant.findUniqueOrThrow({ where: { tokenHash: hashToken(login.body.refreshToken) } })
    const entrada = (await prisma.session.findUniqueOrThrow({ where: { id: sessionId } })).venueId
    const otra = entrada === venueA ? venueB : venueA
    const cambio = await request(server)
      .post('/api/v1/mobile/auth/refresh')
      .set('X-Device-Id', aparato)
      .send({ refreshToken: login.body.refreshToken, venueId: otra })
    expect(cambio.status).toBe(200)
    return { sessionId, entrada, otra, refreshDeLaOtra: cambio.body.refreshToken as string }
  }

  it('en la sucursal a la que se cambió la saca (y su llave ya no renueva); en una donde nunca tuvo llave, no la toca', async () => {
    const aparato = `${APARATO}-d13-a`
    const { sessionId, otra, refreshDeLaOtra } = await entraYSeCambia(aparato)

    const ajena = (await prisma.venue.create({ data: { organizationId: orgId, name: `C ${SUF}`, slug: `c-${SUF}`, status: 'ACTIVE' } })).id
    try {
      expect(await revokeSessionsForDevice({ venueId: ajena, deviceId: aparato, reason: 'device_removed_from_dashboard' })).toBe(0)
    } finally {
      await prisma.venue.deleteMany({ where: { id: ajena } })
    }
    expect((await prisma.session.findUniqueOrThrow({ where: { id: sessionId } })).revokedAt).toBeNull()

    expect(await revokeSessionsForDevice({ venueId: otra, deviceId: aparato, reason: 'device_removed_from_dashboard' })).toBe(1)
    const renovar = await request(server)
      .post('/api/v1/mobile/auth/refresh')
      .set('X-Device-Id', aparato)
      .send({ refreshToken: refreshDeLaOtra })
    expect(renovar.status).toBe(401)
  })

  it('en la sucursal donde entró también la saca, como hoy', async () => {
    const aparato = `${APARATO}-d13-b`
    const { sessionId, entrada } = await entraYSeCambia(aparato)

    expect(await revokeSessionsForDevice({ venueId: entrada, deviceId: aparato, reason: 'device_removed_from_dashboard' })).toBe(1)
    expect((await prisma.session.findUniqueOrThrow({ where: { id: sessionId } })).revokedAt).not.toBeNull()
  })
})
