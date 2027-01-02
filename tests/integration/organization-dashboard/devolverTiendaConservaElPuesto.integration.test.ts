/**
 * hz:52db422d:D4 — «Usuarios» del negocio, contra Postgres real: quitarle a alguien todas sus sucursales y devolvérselas le regresa el puesto
 * que tenía en CADA una (antes quedaba de «Sólo consulta» en todas), y la respuesta dice con cuál quedó.
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration --testPathPattern "devolverTiendaConservaElPuesto" --ci
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import express from 'express'
import request from 'supertest'
import prisma from '@/utils/prismaClient'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    const ctx = req.headers['x-test-auth-context']
    if (ctx) req.authContext = JSON.parse(ctx as string)
    next()
  },
}))

import organizationConfigRouter from '@/routes/dashboard/organizationConfig.routes'

const tag = `d4rol${randomUUID().slice(0, 8)}`
const ORG = cuid()
const v: Record<string, string> = {}
let persona = ''
let duena = ''

const app = express()
app.use(express.json())
app.use('/dashboard/organizations/:orgId', organizationConfigRouter)
app.use((e: any, _req: any, res: any, _next: any) => res.status(e.statusCode ?? 500).json({ message: e.message, code: e.code }))

const guardar = (ruta: string, body: object) =>
  request(app)
    .patch(`/dashboard/organizations/${ORG}/team/${persona}/${ruta}`)
    .set('x-test-auth-context', JSON.stringify({ userId: duena, orgId: ORG, venueId: v.a, role: 'OWNER' }))
    .send(body)
const fichas = async () =>
  Object.fromEntries(
    (await prisma.staffVenue.findMany({ where: { staffId: persona }, include: { venue: { select: { name: true } } } })).map(f => [
      f.venue.name.slice(tag.length + 1),
      `${f.role} ${f.active ? 'activa' : 'apagada'}`,
    ]),
  )

beforeAll(async () => {
  await prisma.organization.create({ data: { id: ORG, name: tag, email: `${tag}@example.com`, phone: '5500000000', seatCapExempt: true } })
  for (const n of ['a', 'b', 'c'])
    v[n] = (
      await prisma.venue.create({
        data: { organizationId: ORG, name: `${tag} ${n}`, slug: `${tag}-${n}`, timezone: 'America/Mexico_City', type: 'SALON' },
      })
    ).id
  const alta = (n: string) =>
    prisma.staff.create({ data: { firstName: n, lastName: 'Prueba', email: `${tag}-${n}@example.com`, active: true } })
  persona = (await alta('persona')).id
  duena = (await alta('duena')).id
  await prisma.staffOrganization.createMany({
    data: [
      { staffId: persona, organizationId: ORG, role: 'MEMBER', isActive: true },
      { staffId: duena, organizationId: ORG, role: 'OWNER', isActive: true },
    ],
  })
})

beforeEach(async () => {
  await prisma.staffVenue.deleteMany({ where: { staffId: persona } })
  await prisma.staffVenue.createMany({
    data: [
      { staffId: persona, venueId: v.a, role: 'MANAGER', pin: '5101' },
      { staffId: persona, venueId: v.b, role: 'CASHIER', pin: '5102' },
    ],
  })
})

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { OR: [{ venueId: { in: Object.values(v) } }, { organizationId: ORG }] } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: [persona, duena] } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: ORG } })
  await prisma.staff.deleteMany({ where: { id: { in: [persona, duena] } } })
  await prisma.venue.deleteMany({ where: { id: { in: Object.values(v) } } })
  await prisma.organization.deleteMany({ where: { id: ORG } })
  await prisma.$disconnect()
})

it('🔴 quitarle todas y devolvérselas: gerente en A y cajera en B, como estaba; y la que nunca tuvo lo dice', async () => {
  expect((await guardar('venues', { venueIds: [] })).status).toBe(200)
  expect(await fichas()).toEqual({ a: 'MANAGER apagada', b: 'CASHIER apagada' })

  const res = await guardar('venues', { venueIds: [v.a, v.b] })

  expect(res.status).toBe(200)
  expect(await fichas()).toEqual({ a: 'MANAGER activa', b: 'CASHIER activa' })
  expect(res.body.data.addedRoles.map((r: any) => [r.venueId, r.role])).toEqual([
    [v.a, 'MANAGER'],
    [v.b, 'CASHIER'],
  ])

  // Una tienda que nunca tuvo toma el puesto de una suya activa.
  const nueva = await guardar('venues', { venueIds: [v.b, v.c] })
  expect(nueva.body.data.addedRoles).toEqual([expect.objectContaining({ venueId: v.c })])
  expect((await fichas()).c).toBe(`${nueva.body.data.addedRoles[0].role} activa`)
  expect(nueva.body.data.addedRoles[0].role).not.toBe('VIEWER')
})

it('si la bajaron de puesto mientras no tenía sucursales, regresa con el puesto nuevo, no con el de antes', async () => {
  await guardar('venues', { venueIds: [] })
  expect((await guardar('role', { role: 'WAITER' })).status).toBe(200)

  await guardar('venues', { venueIds: [v.a, v.b] })

  expect(await fichas()).toEqual({ a: 'WAITER activa', b: 'WAITER activa' })
})

it('sin ninguna activa, una sucursal que nunca tuvo toma el puesto de una apagada, no «Sólo consulta»', async () => {
  await prisma.staffVenue.deleteMany({ where: { staffId: persona, venueId: v.a } })
  await guardar('venues', { venueIds: [] })

  const res = await guardar('venues', { venueIds: [v.c] })

  expect(res.status).toBe(200)
  expect(await fichas()).toEqual({ b: 'CASHIER apagada', c: 'CASHIER activa' })
})

it('🔴 la bajaron sólo en una sucursal: al devolverle la otra no recupera el puesto de antes', async () => {
  await guardar('venues', { venueIds: [v.b] }) // le quitan A, donde era gerente
  await prisma.staffVenue.updateMany({ where: { staffId: persona, venueId: v.b }, data: { role: 'WAITER' } }) // «Equipo» de B escribe sólo esa ficha

  const res = await guardar('venues', { venueIds: [v.a, v.b] })

  expect(res.body.data.addedRoles).toEqual([expect.objectContaining({ venueId: v.a, role: 'WAITER' })])
  expect(await fichas()).toEqual({ a: 'WAITER activa', b: 'WAITER activa' })
})
