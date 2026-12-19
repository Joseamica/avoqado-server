/**
 * hz:95925cb6:D13 (Codex r6 #4), contra Postgres REAL y por la RUTA real (app + token firmado).
 *
 * «Esta ficha se juntó con otra» (409) es un dato del negocio: sólo lo oye quien ya pasó la entrada y el permiso de ESE negocio.
 * Sin sesión, 401; con la sesión de otro negocio, 403; con la del negocio, 409. Leerla lleva a la que quedó.
 */
import type { Server } from 'http'
import jwt from 'jsonwebtoken'
import request from 'supertest'

jest.setTimeout(60000)

import app from '@/app'
import prisma from '@/utils/prismaClient'

const RUN = `${Date.now()}-${process.pid}`
let server: Server
const orgs: string[] = []
const venues: string[] = []
const duenos: Record<'A' | 'B', { id: string; orgId: string; venueId: string }> = {} as never
let vieja: string
let queda: string

async function negocio(letra: 'A' | 'B') {
  const orgId = (
    await prisma.organization.create({
      data: { name: `D13 aislamiento ${letra} ${RUN}`, email: `d13-ais-${letra}-${RUN}@example.test`, phone: '5550000000' },
    })
  ).id
  const venueId = (
    await prisma.venue.create({
      data: {
        name: `D13 aislamiento ${letra} ${RUN}`,
        slug: `d13-ais-${letra.toLowerCase()}-${RUN}`,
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
  orgs.push(orgId)
  venues.push(venueId)
  const dueno = await prisma.staff.create({
    data: {
      email: `d13-ais-${letra.toLowerCase()}-${RUN}@example.test`,
      firstName: `Dueño ${letra}`,
      lastName: 'D13',
      organizations: { create: { organizationId: orgId, role: 'OWNER', isPrimary: true, isActive: true } },
      venues: { create: { venueId, role: 'OWNER', active: true } },
    },
  })
  duenos[letra] = { id: dueno.id, orgId, venueId }
}

beforeAll(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL ?? '')
  expect(['localhost', '127.0.0.1']).toContain(url.hostname)
  expect(url.pathname).toMatch(/^\/avoqado_[a-z0-9_]+_test_/)
  await negocio('A')
  await negocio('B')
  const venueId = duenos.B.venueId
  queda = (await prisma.customer.create({ data: { venueId, firstName: 'Queda', phone: '5551110013' } })).id
  vieja = (await prisma.customer.create({ data: { venueId, firstName: 'Vieja', active: false } })).id
  await prisma.customer.update({ where: { id: vieja }, data: { juntadaConId: queda } })
  server = app.listen(0, '127.0.0.1')
  await new Promise<void>(listo => server.once('listening', () => listo()))
})

afterAll(async () => {
  if (server) await new Promise<void>(listo => server.close(() => listo()))
  const step = (fn: () => Promise<unknown>) => fn().catch(() => undefined)
  await step(() => prisma.activityLog.deleteMany({ where: { venueId: { in: venues } } }))
  if (vieja) await step(() => prisma.customer.update({ where: { id: vieja }, data: { juntadaConId: null } }))
  await step(() => prisma.customer.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.staffVenue.deleteMany({ where: { venueId: { in: venues } } }))
  await step(() => prisma.venue.deleteMany({ where: { id: { in: venues } } }))
  await step(() => prisma.staffOrganization.deleteMany({ where: { organizationId: { in: orgs } } }))
  await step(() => prisma.staff.deleteMany({ where: { email: { endsWith: `-${RUN}@example.test` } } }))
  await step(() => prisma.organization.deleteMany({ where: { id: { in: orgs } } }))
})

const sesionDe = (letra: 'A' | 'B') =>
  `Bearer ${jwt.sign(
    { sub: duenos[letra].id, orgId: duenos[letra].orgId, venueId: duenos[letra].venueId, role: 'OWNER' },
    process.env.ACCESS_TOKEN_SECRET as string,
    { expiresIn: '15m' },
  )}`

const fichaVieja = (prefijo: 'dashboard' | 'mobile') => `/api/v1/${prefijo}/venues/${duenos.B.venueId}/customers/${vieja}`

describe('hz:95925cb6:D13 · la ficha juntada sólo se nombra después de la entrada y el permiso del negocio', () => {
  it.each(['dashboard', 'mobile'] as const)('%s · sin sesión: 401, nunca «se juntó con otra»', async prefijo => {
    const r = await request(server).put(fichaVieja(prefijo)).send({ firstName: 'X' })
    expect(r.status).toBe(401)
    expect(JSON.stringify(r.body)).not.toContain('CUSTOMER_MERGED')
  })

  it.each(['dashboard', 'mobile'] as const)('%s · con la sesión de OTRO negocio: 403, nunca «se juntó con otra»', async prefijo => {
    const r = await request(server).put(fichaVieja(prefijo)).set('Authorization', sesionDe('A')).send({ firstName: 'X' })
    expect(r.status).toBe(403)
    expect(JSON.stringify(r.body)).not.toContain('CUSTOMER_MERGED')
  })

  it('con la sesión del negocio: 409 «Ábrela de nuevo» y la ficha que quedó no cambia', async () => {
    const r = await request(server).put(fichaVieja('dashboard')).set('Authorization', sesionDe('B')).send({ firstName: 'Cambiada' })
    expect(r.status).toBe(409)
    expect(JSON.stringify(r.body)).toContain('CUSTOMER_MERGED')
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: queda } })).firstName).toBe('Queda')
  })

  it('leerla con la sesión del negocio lleva a la que quedó', async () => {
    const r = await request(server).get(fichaVieja('dashboard')).set('Authorization', sesionDe('B'))
    expect(r.status).toBe(200)
    expect(JSON.stringify(r.body)).toContain(queda)
  })
})
