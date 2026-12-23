/**
 * hz:30834177:D1 — cambiar el PIN desde «Usuarios» de la organización, contra Postgres real: el cambio sale en la bitácora de CADA
 * sucursal donde quedó (la de la tienda filtra por venueId), y no en una donde la persona no trabaja.
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration --testPathPattern "pinDeLaOrgEnLaBitacora" --ci
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import express from 'express'
import request from 'supertest'
import prisma from '@/utils/prismaClient'

// La bitácora es lo que se prueba: aquí va la de verdad (integration-setup la simula para todas).
jest.unmock('@/services/dashboard/activity-log.service')
jest.mock('@/services/access/rolVigente', () => ({
  esSuperadminReal: jest.fn(async () => true),
  esSuperadminDeLaSesion: jest.fn(async (s: any) => s?.role === 'SUPERADMIN'),
}))
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    const ctx = req.headers['x-test-auth-context']
    if (ctx) req.authContext = JSON.parse(ctx as string)
    next()
  },
}))

import organizationConfigRouter from '@/routes/dashboard/organizationConfig.routes'
import { queryVenueActivityLogs } from '@/services/dashboard/activity-log.service'

const tag = `d1bit${randomUUID().slice(0, 8)}`
const ORG = cuid()
const v: Record<string, string> = {}
let persona = ''
let soporte = ''

const app = express()
app.use(express.json())
app.use('/dashboard/organizations/:orgId', organizationConfigRouter)

beforeAll(async () => {
  await prisma.organization.create({ data: { id: ORG, name: tag, email: `${tag}@example.com`, phone: '5500000000' } })
  for (const n of ['a', 'b', 'ajena'])
    v[n] = (
      await prisma.venue.create({
        data: { organizationId: ORG, name: `${tag} ${n}`, slug: `${tag}-${n}`, timezone: 'America/Mexico_City', type: 'RESTAURANT' },
      })
    ).id
  persona = (await prisma.staff.create({ data: { firstName: 'Persona', lastName: 'Prueba', email: `${tag}-p@example.com`, active: true } }))
    .id
  soporte = (await prisma.staff.create({ data: { firstName: 'Soporte', lastName: 'Prueba', email: `${tag}-s@example.com`, active: true } }))
    .id
  await prisma.staffOrganization.create({ data: { staffId: persona, organizationId: ORG, role: 'MEMBER', isActive: true } })
  await prisma.staffVenue.createMany({
    data: [
      { staffId: persona, venueId: v.a, role: 'WAITER', pin: '5101' },
      { staffId: persona, venueId: v.b, role: 'WAITER', pin: '5102' },
    ],
  })
})

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { OR: [{ venueId: { in: Object.values(v) } }, { organizationId: ORG }] } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: [persona, soporte] } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: ORG } })
  await prisma.staff.deleteMany({ where: { id: { in: [persona, soporte] } } })
  await prisma.venue.deleteMany({ where: { id: { in: Object.values(v) } } })
  await prisma.organization.deleteMany({ where: { id: ORG } })
  await prisma.$disconnect()
})

/** logAction no se espera (fire-and-forget): se lee hasta que aparece, con tope. */
const bitacoraDe = async (venueId: string, esperadas: number) => {
  for (let i = 0; i < 40; i++) {
    const { logs } = await queryVenueActivityLogs({ venueId, action: 'PIN_UPDATED' })
    if (logs.length >= esperadas) return logs
    await new Promise(r => setTimeout(r, 50))
  }
  return (await queryVenueActivityLogs({ venueId, action: 'PIN_UPDATED' })).logs
}

it('el cambio de PIN de la organización sale en la bitácora de cada sucursal tocada, y no en la ajena', async () => {
  const res = await request(app)
    .patch(`/dashboard/organizations/${ORG}/team/${persona}/pin`)
    .set('x-test-auth-context', JSON.stringify({ userId: soporte, orgId: ORG, venueId: v.a, role: 'SUPERADMIN' }))
    .send({ pin: '5199' })

  expect(res.status).toBe(200)
  expect(res.body.data.venuesUpdated).toBe(2)

  for (const venueId of [v.a, v.b]) {
    const logs = await bitacoraDe(venueId, 1)
    expect(logs).toHaveLength(1)
    // El valor completo: los ids de la fila (al azar) pueden traer esos 4 dígitos seguidos (hz:c35d6c34:D1).
    expect(JSON.stringify(logs[0])).not.toContain('"5199"')
  }
  const filas = await prisma.activityLog.findMany({
    where: { action: 'PIN_UPDATED', entityId: persona },
    select: { venueId: true, organizationId: true, staffId: true, data: true },
    take: 10,
  })
  expect(filas.map(f => f.venueId).sort()).toEqual([v.a, v.b].sort())
  for (const f of filas)
    expect(f).toMatchObject({ organizationId: ORG, staffId: soporte, data: { orgId: ORG, venuesUpdated: 2, nombre: 'Persona Prueba' } })
  expect(await bitacoraDe(v.ajena, 0)).toHaveLength(0)
})
