/**
 * hz:fcd47470:D4, contra Postgres REAL: el alta de SUPERADMIN mandaba todas las invitaciones sin ver el tope del plan. En Gratis
 * (2 usuarios) con 3 personas, las pendientes ya llenaban la sucursal y NINGUNA se podía aceptar, ni la de la dueña.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import { createVenueWizard } from '@/controllers/superadmin/onboarding.controller'
import { acceptInvitation } from '@/services/invitation.service'
import { asegurarBaseDePrueba } from '../commission/_mundoComisiones'

const tag = `d4alta${randomUUID().slice(0, 8)}`
const correo = (n: string) => `${tag}-${n}@example.test`
const orgs: string[] = []
let superadmin = ''

beforeAll(async () => {
  asegurarBaseDePrueba()
  jest.spyOn(emailService, 'sendTeamInvitation').mockResolvedValue(true as never)
  superadmin = (await prisma.staff.create({ data: { email: correo('soporte'), firstName: 'Soporte', lastName: 'QA' } })).id
})
afterAll(async () => {
  jest.restoreAllMocks()
  const venues = (await prisma.venue.findMany({ where: { organizationId: { in: orgs } }, select: { id: true } })).map(v => v.id)
  if (venues.length) {
    await prisma.invitation.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.activityLog.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  }
  await prisma.staffOrganization.deleteMany({ where: { organizationId: { in: orgs } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  await prisma.staff.deleteMany({ where: { email: { startsWith: tag } } })
  await prisma.$disconnect()
})

async function alta(nombre: string, features: string[] = []) {
  const persona = (n: string, role: string) => ({ email: correo(`${nombre}-${n}`), firstName: n, lastName: 'QA', role })
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  const body = {
    organization: { mode: 'new', name: `${tag} ${nombre}`, email: correo(`${nombre}-org`), phone: '5512345678' },
    venue: { name: `${tag} ${nombre}`, venueType: 'SALON' },
    team: { owner: persona('duena', 'OWNER'), additionalStaff: [persona('ana', 'WAITER'), persona('beto', 'CASHIER')] },
    features,
  }
  await createVenueWizard({ body, authContext: { userId: superadmin } } as any, res, next)
  expect(next).not.toHaveBeenCalled()
  const r = res.json.mock.calls[0][0]
  orgs.push(r.organizationId)
  const invitaciones = await prisma.invitation.findMany({ where: { venueId: r.venueId }, orderBy: { createdAt: 'asc' } })
  return { venueId: r.venueId as string, paso: r.steps.find((s: any) => s.step === 'invitations'), invitaciones }
}
let ultimoPin = 1000 // uno distinto por persona: al azar, dos del mismo negocio sacaron el mismo y la segunda no pudo entrar
const aceptar = (token: string) =>
  acceptInvitation(token, {
    firstName: 'Q',
    lastName: 'A',
    password: 'Contrasena-9281',
    pin: String(++ultimoPin),
  } as any)
const activos = (venueId: string) => prisma.staffVenue.count({ where: { venueId, active: true } })

it('🔴 Gratis con 3 personas: invita a 2, dice a quién no, y las 2 pueden entrar', async () => {
  const { venueId, paso, invitaciones } = await alta('gratis')
  expect(invitaciones.map(i => i.email)).toEqual([correo('gratis-duena'), correo('gratis-ana')])
  expect(paso).toMatchObject({ status: 'error', data: { count: 2, notInvited: [correo('gratis-beto')] } })
  for (const i of invitaciones) await aceptar(i.token)
  expect(await activos(venueId)).toBe(2)
})

it('con Pro en la misma alta: invita a las 3 y las 3 entran', async () => {
  const feature =
    (await prisma.feature.findUnique({ where: { code: 'PLAN_PRO' } })) ??
    (await prisma.feature.create({
      data: { code: 'PLAN_PRO', name: 'Pro', description: 'Pro', category: 'OPERATIONS', monthlyPrice: 999 } as any,
    }))
  expect(feature.active).toBe(true)
  const { venueId, paso, invitaciones } = await alta('pro', ['PLAN_PRO'])
  expect(paso).toMatchObject({ status: 'success', data: { count: 3 } })
  for (const i of invitaciones) await aceptar(i.token)
  expect(await activos(venueId)).toBe(3)
})
