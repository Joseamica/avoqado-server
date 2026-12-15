/**
 * hz:95925cb6:D3, contra Postgres REAL y por la RUTA real (app + token firmado).
 *
 * Si se pierde la respuesta de «Crear cliente» o «Ajustar sellos», el POS repite con la MISMA `Idempotency-Key` y el SERVIDOR
 * contesta lo que ya hizo: un cliente, un ajuste, un premio. La llave se mira ANTES del permiso, así que repetir no pide otro PIN.
 * Sin llave, como siempre (apps viejas).
 */
import { randomUUID } from 'crypto'
import type { Server } from 'http'
import jwt from 'jsonwebtoken'
import request from 'supertest'

// El plan (Lealtad) no es lo que se prueba.
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  ...jest.requireActual('@/middlewares/checkFeatureAccess.middleware'),
  checkFeatureAccess: () => (_req: any, _res: any, next: any) => next(),
}))
jest.setTimeout(60000)

import app from '@/app'
import prisma from '@/utils/prismaClient'

const RUN = `${Date.now()}-${process.pid}`
let server: Server
let orgId: string
let venueId: string
let cocinaId: string
let gerenteSv: string
let consecutivo = 0

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  orgId = (
    await prisma.organization.create({ data: { name: `D3 llave ${RUN}`, email: `d3-llave-${RUN}@example.test`, phone: '5550000000' } })
  ).id
  venueId = (
    await prisma.venue.create({
      data: {
        name: `D3 llave ${RUN}`,
        slug: `d3-llave-${RUN}`,
        organizationId: orgId,
        address: 'X',
        city: 'X',
        state: 'X',
        country: 'MX',
        zipCode: '00000',
        timezone: 'America/Mexico_City',
      },
    })
  ).id
  await prisma.venueSettings.create({ data: { venueId, managerPinOverrideEnabled: true } })
  await prisma.loyaltyConfig.create({
    data: { venueId, active: true, stampsEnabled: true, stampsRequired: 5, stampRewardType: 'FREE_PRODUCT', stampRewardLabel: 'Café' },
  })
  const persona = async (role: 'KITCHEN' | 'MANAGER') => {
    const s = await prisma.staff.create({
      data: {
        email: `${role.toLowerCase()}-${RUN}@example.test`,
        firstName: role,
        lastName: 'D3',
        organizations: { create: { organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true } },
        venues: { create: { venueId, role, active: true } },
      },
      include: { venues: true },
    })
    return { id: s.id, sv: s.venues[0].id }
  }
  cocinaId = (await persona('KITCHEN')).id
  gerenteSv = (await persona('MANAGER')).sv
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  if (!venueId || !orgId) return
  const step = (fn: () => Promise<unknown>) => fn().catch(() => undefined)
  await step(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } }))
  await step(() => prisma.permissionOverride.deleteMany({ where: { venueId } }))
  await step(() => prisma.stampReward.deleteMany({ where: { venueId } }))
  await step(() => prisma.stampEvent.deleteMany({ where: { venueId } }))
  await step(() => prisma.stampCard.deleteMany({ where: { venueId } }))
  await step(() => prisma.activityLog.deleteMany({ where: { venueId } }))
  await step(() => prisma.customer.deleteMany({ where: { venueId } }))
  await step(() => prisma.loyaltyConfig.deleteMany({ where: { venueId } }))
  await step(() => prisma.venueSettings.deleteMany({ where: { venueId } }))
  await step(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
  await step(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  await step(() => prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } }))
  await step(() => prisma.staff.deleteMany({ where: { email: { endsWith: `-${RUN}@example.test` } } }))
  await step(() => prisma.organization.deleteMany({ where: { id: orgId } }))
})

/** El PIN del gerente, ya tecleado: un token de un uso. */
async function pin(permission: 'customers:create' | 'loyalty:adjust') {
  const token = randomUUID()
  await prisma.permissionOverride.create({
    data: { venueId, token, permission, authorizedById: gerenteSv, expiresAt: new Date(Date.now() + 60_000) },
  })
  return token
}

/** Cocina no tiene ninguno de los dos permisos: todo lo que entra, entra con el PIN. */
function mandar(ruta: string, cuerpo: object, opciones: { llave?: string; token?: string } = {}) {
  const sesion = jwt.sign({ sub: cocinaId, orgId, venueId, role: 'KITCHEN', origen: 'POS' }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '15m',
  })
  let r = request(server).post(`/api/v1/mobile/venues/${venueId}/customers${ruta}`).set('Authorization', `Bearer ${sesion}`)
  if (opciones.llave) r = r.set('Idempotency-Key', opciones.llave)
  if (opciones.token) r = r.set('X-Permission-Override', opciones.token)
  return r.send(cuerpo)
}

const nueva = () => ({ firstName: 'Ana', phone: `55${String(Date.now()).slice(-6)}${String(++consecutivo).padStart(2, '0')}` })
const conEseTelefono = (phone: string) => prisma.customer.count({ where: { venueId, phone } })

describe('«Crear cliente» con llave', () => {
  it('repetir tras perder la respuesta devuelve al mismo cliente, sin otro PIN y sin duplicar', async () => {
    const cuerpo = nueva()
    const intento = { llave: randomUUID(), token: await pin('customers:create') }
    const primera = await mandar('', cuerpo, intento)
    expect(primera.status).toBe(201)

    const repetida = await mandar('', cuerpo, intento) // el token ya se gastó
    expect(repetida.status).toBe(201)
    expect(repetida.body).toEqual(primera.body)
    expect(await conEseTelefono(cuerpo.phone)).toBe(1)
  })

  it('un «no» no se queda en la llave: con el PIN ya puesto, la misma llave sí crea', async () => {
    const cuerpo = nueva()
    const llave = randomUUID()
    expect((await mandar('', cuerpo, { llave })).status).toBe(403)
    expect((await mandar('', cuerpo, { llave, token: await pin('customers:create') })).status).toBe(201)
    expect(await conEseTelefono(cuerpo.phone)).toBe(1)
  })

  it('otra llave con el mismo teléfono sigue siendo «Ya existe», y sin llave va como siempre', async () => {
    const cuerpo = nueva()
    expect((await mandar('', cuerpo, { token: await pin('customers:create') })).status).toBe(201)
    for (const llave of [randomUUID(), undefined]) {
      const r = await mandar('', cuerpo, { llave, token: await pin('customers:create') })
      expect(r.status).toBe(400)
      expect(r.body.message).toContain('Ya existe un cliente con el teléfono')
    }
  })

  it('la llave de otra persona no le contesta a cocina', async () => {
    const cuerpo = nueva()
    const llave = randomUUID()
    const sv = await prisma.staffVenue.findUniqueOrThrow({ where: { id: gerenteSv } })
    const sesion = jwt.sign({ sub: sv.staffId, orgId, venueId, role: 'MANAGER', origen: 'POS' }, process.env.ACCESS_TOKEN_SECRET as string)
    const suya = await request(server)
      .post(`/api/v1/mobile/venues/${venueId}/customers`)
      .set('Authorization', `Bearer ${sesion}`)
      .set('Idempotency-Key', llave)
      .send(cuerpo)
    expect(suya.status).toBe(201)
    expect((await mandar('', cuerpo, { llave })).status).toBe(403)
  })
})

describe('«Ajustar sellos» con llave', () => {
  const ajuste = (total: number) => ({
    stampsEarned: total,
    expectedStampCardId: null,
    expectedStampsEarned: 0,
    expectedVersion: 0,
    expectedStampsRequired: 5,
    reason: 'Migración de sellos',
  })
  const cliente = async () => (await prisma.customer.create({ data: { venueId, ...nueva() } })).id

  it('repetir devuelve el mismo ajuste, sin otro PIN, aunque una venta haya sellado en medio', async () => {
    const id = await cliente()
    const intento = { llave: randomUUID(), token: await pin('loyalty:adjust') }
    const primera = await mandar(`/${id}/stamps/adjust`, ajuste(3), intento)
    expect(primera.status).toBe(200)
    expect(primera.body).toMatchObject({ to: 3, completed: false })
    await prisma.stampCard.updateMany({ where: { venueId, customerId: id }, data: { stampsEarned: 4 } }) // la venta de otra caja

    const repetida = await mandar(`/${id}/stamps/adjust`, ajuste(3), intento)
    expect(repetida.status).toBe(200)
    expect(repetida.body).toEqual(primera.body)
    expect((await prisma.stampCard.findFirstOrThrow({ where: { venueId, customerId: id } })).stampsEarned).toBe(4)
  })

  it('completar la tarjeta y repetir gana UN premio', async () => {
    const id = await cliente()
    const intento = { llave: randomUUID(), token: await pin('loyalty:adjust') }
    const primera = await mandar(`/${id}/stamps/adjust`, ajuste(5), intento)
    expect(primera.body).toMatchObject({ completed: true })
    expect((await mandar(`/${id}/stamps/adjust`, ajuste(5), intento)).body).toEqual(primera.body)
    expect(await prisma.stampReward.count({ where: { venueId, customerId: id } })).toBe(1)
  })

  it('otra llave sobre la misma foto sigue siendo «cambió»', async () => {
    const id = await cliente()
    expect((await mandar(`/${id}/stamps/adjust`, ajuste(3), { llave: randomUUID(), token: await pin('loyalty:adjust') })).status).toBe(200)
    const r = await mandar(`/${id}/stamps/adjust`, ajuste(3), { llave: randomUUID(), token: await pin('loyalty:adjust') })
    expect(r.status).toBe(409)
    expect(r.body.code).toBe('STAMPS_CHANGED')
  })
})
