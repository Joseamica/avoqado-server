/**
 * Con qué correo nace el cliente de Stripe de una sucursal: ahí llegan los recibos y los avisos de cobro de su plan (hz:4ee4657b:D2).
 * Antes era el de «un» Propietario cualquiera del negocio: el de otra sucursal o el de alguien dado de baja. Contra Postgres, porque lo
 * que decide es la consulta.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern billing/aQuienLeLlegan --ci
 */
import type { OrgRole, StaffRole } from '@prisma/client'
import {
  createVenueBillingPortalSession,
  createVenuePlanCheckoutSession,
  createVenueSetupIntent,
} from '@/services/dashboard/venue.dashboard.service'
import prisma from '@/utils/prismaClient'

const mockCliente = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  getOrCreateStripeCustomer: (...a: unknown[]) => mockCliente(...a),
  createTrialSetupIntent: jest.fn(async () => 'seti_secret'),
  createCustomerPortalSession: jest.fn(async () => 'https://billing.stripe.test/p'),
}))
// El pago en sí no se prueba aquí: el cliente ya se creó cuando se pide esta autorización.
jest.mock('@/services/access/autorizarObligacionNueva', () => ({ autorizarObligacionNueva: jest.fn(async () => 'https://pago.test') }))

const sufijo = `recibos-${process.pid}-${Date.now()}`
let seq = 0
const unico = (n: string) => `${n}-${++seq}-${sufijo}`.toLowerCase()
const orgs: string[] = []

async function negocio() {
  const email = `${unico('negocio')}@example.test`
  const { id: orgId } = await prisma.organization.create({ data: { name: email, email, phone: '5500000000' }, select: { id: true } })
  orgs.push(orgId)
  const sucursal = async (n: string) => {
    const slug = unico(n)
    return (await prisma.venue.create({ data: { organizationId: orgId, name: slug, slug, status: 'ACTIVE' }, select: { id: true } })).id
  }
  // «norte» nace primero: sin orden ni filtro, sus fichas son las primeras que encuentra la búsqueda vieja.
  const norte = await sucursal('norte')
  return { orgId, email, norte, centro: await sucursal('centro') }
}

interface Persona {
  registro?: { role: OrgRole; isActive?: boolean; leftAt?: Date; joinedAt?: Date }
  ficha?: { venueId: string; role?: StaffRole; active?: boolean }
  cuentaActiva?: boolean
  correo?: string
}
async function persona(orgId: string, { registro = { role: 'MEMBER' }, ficha, cuentaActiva = true, correo }: Persona) {
  const email = correo ?? `${unico('p')}@example.test`
  await prisma.staff.create({
    data: {
      email,
      firstName: 'Ana',
      lastName: 'Prueba',
      active: cuentaActiva,
      organizations: { create: { organizationId: orgId, ...registro } },
      venues: { create: ficha ? [{ role: 'OWNER' as StaffRole, ...ficha }] : [] },
    },
  })
  return email
}
const correoDe = async (orgId: string, venueId: string) => {
  mockCliente.mockReset().mockResolvedValue(unico('cus'))
  await createVenueSetupIntent(orgId, venueId)
  return mockCliente.mock.calls[0][1]
}

afterAll(async () => {
  await prisma.staff.deleteMany({ where: { email: { contains: sufijo } } })
  if (orgs.length) {
    await prisma.venue.deleteMany({ where: { organizationId: { in: orgs } } })
    await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  }
  await prisma.$disconnect()
})

describe('a quién le llegan los recibos del plan de «centro»', () => {
  it('🔴 a la dueña del negocio, no al Propietario de otra sucursal ni al de la misma', async () => {
    const n = await negocio()
    await persona(n.orgId, { ficha: { venueId: n.norte } })
    await persona(n.orgId, { ficha: { venueId: n.centro } })
    const duena = await persona(n.orgId, { registro: { role: 'OWNER' }, ficha: { venueId: n.norte } })
    expect(await correoDe(n.orgId, n.centro)).toBe(duena)
  })

  it('🔴 sin dueña registrada en el negocio, al Propietario de ESA sucursal', async () => {
    const n = await negocio()
    await persona(n.orgId, { ficha: { venueId: n.norte } })
    const suyo = await persona(n.orgId, { ficha: { venueId: n.centro } })
    expect(await correoDe(n.orgId, n.centro)).toBe(suyo)
  })

  it('🔴 nunca a quien ya no está: si no queda nadie, al correo del negocio', async () => {
    const n = await negocio()
    await persona(n.orgId, { registro: { role: 'OWNER', isActive: false }, ficha: { venueId: n.norte } })
    await persona(n.orgId, { registro: { role: 'OWNER', leftAt: new Date() }, ficha: { venueId: n.norte } })
    await persona(n.orgId, { registro: { role: 'OWNER' }, ficha: { venueId: n.norte }, cuentaActiva: false })
    await persona(n.orgId, { ficha: { venueId: n.centro, active: false } })
    await persona(n.orgId, { ficha: { venueId: n.centro }, cuentaActiva: false })
    await persona(n.orgId, { ficha: { venueId: n.centro, role: 'ADMIN' } })
    await persona(n.orgId, { ficha: { venueId: n.norte } })
    expect(await correoDe(n.orgId, n.centro)).toBe(n.email)
  })

  // Desactivarla o bajarla en el equipo del negocio sólo cambia sus fichas: su registro puede seguir diciendo que es dueña.
  it.each([
    ['la desactivaron', { role: 'OWNER', active: false }],
    ['la bajaron a gerente', { role: 'MANAGER' }],
    ['la quitaron y ya no tiene ninguna ficha', null],
  ] as const)('🔴 a una dueña que sólo lo es en su registro tampoco: %s', async (_caso, ficha) => {
    const n = await negocio()
    await persona(n.orgId, { registro: { role: 'OWNER' }, ficha: ficha ? { venueId: n.centro, ...ficha } : undefined })
    expect(await correoDe(n.orgId, n.centro)).toBe(n.email)
    const socia = await persona(n.orgId, { registro: { role: 'OWNER' }, ficha: { venueId: n.norte } })
    expect(await correoDe(n.orgId, n.centro)).toBe(socia)
  })

  it('🔴 ni a quien bajaron aquí, aunque siga de Propietaria en otro negocio', async () => {
    const [n, otro] = [await negocio(), await negocio()]
    const correo = await persona(n.orgId, { registro: { role: 'OWNER' }, ficha: { venueId: n.centro, role: 'MANAGER' } })
    await prisma.staffVenue.create({
      data: { venueId: otro.centro, role: 'OWNER', staffId: (await prisma.staff.findUniqueOrThrow({ where: { email: correo } })).id },
    })
    expect(await correoDe(n.orgId, n.centro)).toBe(n.email)
  })

  it('🔴 ni a una cuenta que sólo entra con PIN: su correo es inventado y no le llega a nadie', async () => {
    const n = await negocio()
    await persona(n.orgId, { registro: { role: 'OWNER' }, ficha: { venueId: n.centro }, correo: `tpv-${unico('pin')}@internal.avoqado.io` })
    expect(await correoDe(n.orgId, n.centro)).toBe(n.email)
  })

  it('con dos dueñas, siempre a la misma: la que entró primero', async () => {
    const n = await negocio()
    await persona(n.orgId, { registro: { role: 'OWNER' }, ficha: { venueId: n.centro } })
    const primera = await persona(n.orgId, { registro: { role: 'OWNER', joinedAt: new Date('2020-01-01') }, ficha: { venueId: n.norte } })
    expect(await correoDe(n.orgId, n.centro)).toBe(primera)
    expect(await correoDe(n.orgId, n.norte)).toBe(primera)
  })
})

it.each([
  ['guardar una tarjeta', (o: string, v: string) => createVenueSetupIntent(o, v)],
  ['abrir el portal de Stripe', (o: string, v: string) => createVenueBillingPortalSession(o, v, 'https://panel.test')],
  ['contratar el plan', (o: string, v: string) => createVenuePlanCheckoutSession(o, v, 'monthly', 'PRO')],
])('🔴 las tres puertas eligen igual: %s', async (_puerta, abrir) => {
  const n = await negocio()
  await persona(n.orgId, { ficha: { venueId: n.norte } })
  const duena = await persona(n.orgId, { registro: { role: 'OWNER' }, ficha: { venueId: n.norte } })
  const { name, slug } = await prisma.venue.findUniqueOrThrow({ where: { id: n.centro }, select: { name: true, slug: true } })
  mockCliente.mockReset().mockResolvedValue(unico('cus'))

  // Contratar puede seguir hasta el precio, que aquí no está configurado: el cliente ya se pidió antes.
  await abrir(n.orgId, n.centro).catch(() => undefined)

  expect(mockCliente.mock.calls).toEqual([[n.centro, duena, 'Ana Prueba', name, slug]])
})
