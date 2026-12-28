/**
 * 🔴 El PIN de una persona sólo sale de la base si se pide por su nombre (hz:d4e88578:D2).
 *
 * El omit global de `src/utils/prismaClient.ts` lo esconde en toda fila de `StaffVenue`; quien lo necesita lo pide con
 * `select: { pin: true }` u `omit: { pin: false }` (la lista cerrada: `tests/unit/architecture/pinSoloPorSuNombre.test.ts`).
 * TypeScript no avisa a quien se quede sin él (el cliente se exporta con un cast) y el cliente simulado de las unitarias
 * tampoco: aquí, contra base real, quien trae la fila completa tiene que seguir contestando lo mismo.
 *
 * Correr (base desechable): npx jest --selectProjects=integration --runInBand --ci --testPathPattern pinSoloPorSuNombre
 */
import bcrypt from 'bcrypt'
import express from 'express'
import request from 'supertest'
import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { lockSeatCap } from '@/services/access/seatCap.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { getTeamMember, getTeamMembers, updateTeamMember } from '@/services/dashboard/team.dashboard.service'
import { acceptInvitation } from '@/services/invitation.service'
import organizationConfigRouter from '@/routes/dashboard/organizationConfig.routes'

// El candado del tope se toma entre leer la ficha y escribirla: ahí se mete el cambio que alguien más hace a la vez.
jest.mock('@/services/access/seatCap.service', () => {
  const real = jest.requireActual('@/services/access/seatCap.service')
  return { ...real, lockSeatCap: jest.fn(real.lockSeatCap) }
})
const mockSesion: Record<string, unknown> = { role: 'OWNER' }
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    req.authContext = mockSesion
    next()
  },
}))

const suf = `pin-nombre-${process.pid}-${Date.now()}`
const v = { a: '', b: '', c: '' }
const personas: string[] = []
let orgId = ''
let duena = { staffId: '', id: '' }
let mesera = { staffId: '', id: '' }

const correo = (nombre: string) => `${nombre}-${suf}@example.test`.toLowerCase()
async function alta(nombre: string, ficha: { role?: StaffRole; active?: boolean; pin: string | null }, cuenta: { password?: string } = {}) {
  const staffId = (
    await prisma.staff.create({ data: { email: correo(nombre), firstName: nombre, lastName: 'Prueba', active: true, ...cuenta } })
  ).id
  personas.push(staffId)
  await prisma.staffOrganization.create({
    data: { staffId, organizationId: orgId, role: ficha.role === 'OWNER' ? 'OWNER' : 'MEMBER', isActive: true, isPrimary: true },
  })
  const { id } = await prisma.staffVenue.create({ data: { staffId, venueId: v.a, role: 'WAITER', ...ficha } })
  return { staffId, id }
}
const pinDe = async (id: string) => (await prisma.staffVenue.findUniqueOrThrow({ where: { id }, select: { pin: true } })).pin

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({ data: { name: suf, email: `${suf}@example.test`, phone: '5500000000', seatCapExempt: true } })
  ).id
  for (const n of ['a', 'b', 'c'] as const)
    v[n] = (await prisma.venue.create({ data: { organizationId: orgId, name: `Sucursal ${n}`, slug: `${suf}-${n}` } })).id
  duena = await alta('Duena', { role: 'OWNER', pin: '4821' })
  mesera = await alta('Mesera', { pin: '7310' })
  Object.assign(mockSesion, { userId: duena.staffId, orgId, venueId: v.a })
})

afterAll(async () => {
  if (!orgId) return
  await prisma.invitation.deleteMany({ where: { organizationId: orgId } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: personas } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: orgId } })
  await prisma.staff.deleteMany({ where: { id: { in: personas } } })
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('si nadie lo pide, no sale', () => {
  const enB = (staffId: string) => ({ staffId_venueId: { staffId, venueId: v.b } })

  it.each<[string, () => Promise<unknown>]>([
    ['suelta', () => prisma.staffVenue.findUniqueOrThrow({ where: { id: mesera.id } })],
    ['en una lista', async () => (await prisma.staffVenue.findMany({ where: { id: mesera.id }, take: 1 }))[0]],
    [
      'dentro de la persona',
      async () => (await prisma.staff.findUniqueOrThrow({ where: { id: mesera.staffId }, include: { venues: true } })).venues[0],
    ],
    [
      'dentro de la sucursal',
      async () => (await prisma.venue.findUniqueOrThrow({ where: { id: v.a }, include: { staff: true } })).staff[0],
    ],
    ['al crearla', () => prisma.staffVenue.create({ data: { staffId: duena.staffId, venueId: v.b, role: 'OWNER', pin: '4822' } })],
    ['al cambiarla', () => prisma.staffVenue.update({ where: { id: mesera.id }, data: { pin: '7310' } })],
    [
      'con upsert',
      () =>
        prisma.staffVenue.upsert({
          where: enB(mesera.staffId),
          create: { staffId: mesera.staffId, venueId: v.b, role: 'WAITER', pin: '7311' },
          update: {},
        }),
    ],
    ['dentro de una transacción', () => prisma.$transaction(tx => tx.staffVenue.findUniqueOrThrow({ where: { id: mesera.id } }))],
    [
      'en una transacción por lote',
      async () => (await prisma.$transaction([prisma.staffVenue.findUniqueOrThrow({ where: { id: mesera.id } })]))[0],
    ],
  ])('🔴 la fila %s llega sin la llave `pin`', async (_como, leer) => {
    const fila = await leer()
    expect(fila).toHaveProperty('role') // lo demás sigue saliendo
    expect(fila).not.toHaveProperty('pin')
  })

  it('pedido por su nombre sí sale: con `select` o con la fila completa, también anidado y dentro de una transacción', async () => {
    const where = { id: mesera.id }
    expect(await prisma.staffVenue.findUnique({ where, select: { pin: true } })).toEqual({ pin: '7310' })
    expect(await prisma.staffVenue.findUnique({ where, omit: { pin: false }, include: { venue: true } })).toMatchObject({
      pin: '7310',
      role: 'WAITER',
      venue: { id: v.a },
    })
    const persona = await prisma.staff.findUnique({
      where: { id: mesera.staffId },
      include: { venues: { where, omit: { pin: false } } },
    })
    expect(persona?.venues).toEqual([expect.objectContaining({ pin: '7310' })])
    const escrita = await prisma.$transaction(tx => tx.staffVenue.update({ where, data: { active: true }, omit: { pin: false } }))
    expect(escrita.pin).toBe('7310')
  })
})

describe('quien trae la fila completa sigue contestando lo mismo', () => {
  it('«Equipo»: la lista y la ficha dicen quién tiene PIN; el número, sólo a un superadmin', async () => {
    const sinPin = await alta('Sinpin', { pin: null })
    const lista = async (veElPin: boolean) => {
      const { data } = await getTeamMembers(v.a, 1, 50, undefined, undefined, StaffRole.OWNER, veElPin)
      return [duena.id, mesera.id, sinPin.id].map(id => data.find(m => m.id === id)?.pin)
    }
    expect(await lista(false)).toEqual(['••••', '••••', null])
    expect(await lista(true)).toEqual(['4821', '7310', null])
    expect((await getTeamMember(v.a, mesera.id)).pin).toBe('••••')
    expect((await getTeamMember(v.a, mesera.id, true)).pin).toBe('7310')
    expect((await getTeamMember(v.a, sinPin.id)).pin).toBeNull()
  })

  it('«Equipo»: guardar el PIN que ya tenía no es un cambio en la bitácora; uno distinto, sí', async () => {
    const { id } = await alta('Cambia', { pin: '5101' })
    const guardar = (pin: string) => updateTeamMember(v.a, id, { pin, performedBy: duena.staffId, callerRole: StaffRole.OWNER })
    const cambios = () => jest.mocked(logAction).mock.calls.filter(([l]) => l.action === 'PIN_UPDATED').length

    expect((await guardar('5101')).pin).toBe('••••') // la respuesta dice que sí tiene
    expect(cambios()).toBe(0)
    expect((await guardar('5102')).pin).toBe('••••')
    expect(cambios()).toBe(1)
    expect(await pinDe(id)).toBe('5102')
  })

  it('«Usuarios»: la lista dice en qué sucursales tiene PIN, y al darle más avisa sólo de las que se quedan sin él', async () => {
    const { staffId } = await alta('Tiendas', { pin: '5201' })
    // En la B quedó suspendida por el tope del plan, con su PIN; en la C nunca ha estado.
    const enLaB = await prisma.staffVenue.create({
      data: { staffId, venueId: v.b, role: 'WAITER', active: false, deactivatedBySeatCap: true, pin: '5202' },
    })
    const app = express()
    app.use(express.json())
    app.use('/organizations/:orgId', organizationConfigRouter)
    const pines = async () => {
      const { body } = await request(app).get(`/organizations/${orgId}/team`)
      const suyas: Array<{ id: string; pin: string | null }> = body.data.find((p: { id: string }) => p.id === staffId).venues
      return Object.fromEntries(suyas.map(s => [s.id, s.pin]))
    }

    expect(await pines()).toEqual({ [v.a]: '••••', [v.b]: '••••' })
    const dar = await request(app)
      .patch(`/organizations/${orgId}/team/${staffId}/venues`)
      .send({ venueIds: Object.values(v) })
    expect(dar.status).toBe(200)
    expect(dar.body.data).toMatchObject({ added: 2, addedWithoutPin: [{ venueId: v.c, venueName: 'Sucursal c' }] })
    expect(await pines()).toEqual({ [v.a]: '••••', [v.b]: '••••', [v.c]: null })
    expect(await pinDe(enLaB.id)).toBe('5202') // volvió con el suyo
  })

  describe('reinvitar a alguien que ya tiene ficha', () => {
    const invitada = async (nombre: string, ficha: { active: boolean; pin: string | null }) => {
      const { id } = await alta(nombre, ficha, { password: await bcrypt.hash('Prueba12345', 4) })
      const { token } = await prisma.invitation.create({
        data: {
          email: correo(nombre),
          role: 'WAITER',
          organizationId: orgId,
          venueId: v.a,
          invitedById: duena.staffId,
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      })
      return { id, aceptar: () => acceptInvitation(token, { password: 'Prueba12345' }) }
    }

    it.each([
      ['Activa', { active: true, pin: '6101' }, '6102'],
      ['Debaja', { active: false, pin: null }, '6202'],
    ])('🔴 %s: si a la vez le ponen otro PIN, 409 y se queda el nuevo', async (nombre, ficha, nuevo) => {
      const { id, aceptar } = await invitada(nombre, ficha)
      const { lockSeatCap: real } = jest.requireActual('@/services/access/seatCap.service')
      jest.mocked(lockSeatCap).mockImplementationOnce(async (...args) => {
        await prisma.staffVenue.update({ where: { id }, data: { pin: nuevo } })
        return real(...args)
      })
      await expect(aceptar()).rejects.toMatchObject({ statusCode: 409 })
      expect(await pinDe(id)).toBe(nuevo)
    })

    it('si nadie lo toca, acepta y conserva el suyo', async () => {
      const { id, aceptar } = await invitada('Conserva', { active: true, pin: '6301' })
      await expect(aceptar()).resolves.toMatchObject({ user: { organizationId: orgId } })
      expect(await pinDe(id)).toBe('6301')
    })
  })
})
