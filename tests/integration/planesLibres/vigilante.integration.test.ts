// D8 (rumbo A, 14-dic): el vigilante de planes libres contra Postgres de verdad. Una prueba por cada hallazgo de Codex b1b r4 que
// el vigilante deja bien en una pasada, y que una segunda pasada no cambia nada. Stripe se simula (sólo lectura y la programación
// del fin); el recorte, la bitácora y los contratos son reales.
//   r4 #1 / #2 — «Reactivar» escribió tarde en Stripe encima de un plan local → se vuelve a programar el fin (y caso de dinero
//                si ya cobró un periodo, r5 #5); una reactivación que sí terminó no se toca (r5 #3/#4).
//   r4 #3 / #4 — ya no hay regreso automático que pueda fallar o deshacer un recorte (rumbo B de hz:4f44541a:D13): el vigilante sólo
//                recorta, con la marca que la dueña usa para regresarlos, y nunca prende a nadie.
import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { crearContratoLocal, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { ACCION_RENOVACION_DETENIDA, CATEGORIA_RENOVACION_ENCIMA, vigilarNegocio } from '@/services/planesLibres/vigilante.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const mockStripe: { cancelAtPeriodEnd: boolean; status: string; currentPeriodStart: Date | null } = {
  cancelAtPeriodEnd: false,
  status: 'active',
  currentPeriodStart: null,
}
const mockProgramar = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  retrievePlanSubscription: jest.fn(async () => ({ ...mockStripe })),
  setSubscriptionCancelAtPeriodEnd: (...a: unknown[]) => {
    mockProgramar(...a)
    mockStripe.cancelAtPeriodEnd = true
    return Promise.resolve({})
  },
}))

const stamp = `${Date.now()}${process.pid}`
const MIN = 60_000
const HORA = 3_600_000
const DIA = 86_400_000
const OFERTA = 800_000 + (Date.now() % 90_000)
let n = 0
const unico = (p: string) => `${p}-vig${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], staff: [] as string[], oferta: '', features: [] as string[] }

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'd8-test' },
  })
  ids.oferta = v.id
})

beforeEach(() => {
  mockProgramar.mockClear()
  mockStripe.cancelAtPeriodEnd = false
  mockStripe.status = 'active'
  mockStripe.currentPeriodStart = new Date(Date.now() - 20 * DIA)
})

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.moneyAnomaly.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.invitation.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.staffVenue.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.staff.deleteMany({ where: { id: { in: ids.staff } } })
  await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  if (ids.features.length) await prisma.feature.deleteMany({ where: { id: { in: ids.features } } })
  await prisma.$disconnect()
})

async function negocio(o: { seatCapExempt?: boolean } = {}) {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, seatCapExempt: o.seatCapExempt ?? false },
  })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return venue.id
}

async function equipo(venueId: string, roles: StaffRole[]) {
  for (const [i, role] of roles.entries()) {
    const s = await prisma.staff.create({
      data: { email: `${unico('p')}@test.mx`, firstName: `P${i}`, lastName: 'X', lastLoginAt: new Date(Date.now() - (10 - i) * MIN) },
    })
    ids.staff.push(s.id)
    await prisma.staffVenue.create({ data: { staffId: s.id, venueId, role, active: true } })
  }
}
const activos = (venueId: string) => prisma.staffVenue.count({ where: { venueId, active: true, role: { not: StaffRole.SUPERADMIN } } })
const marcados = (venueId: string) => prisma.staffVenue.count({ where: { venueId, active: false, deactivatedBySeatCap: true } })

const crear = (venueId: string, o: Partial<NuevoContratoLocal> = {}) =>
  prisma.$transaction(tx =>
    crearContratoLocal(tx, {
      venueId,
      tipo: 'CORTESIA',
      planId: 'BASICO_2',
      ofertaNumero: OFERTA,
      featureCodes: ['LOYALTY_PROGRAM'],
      seatCap: 3,
      startsAt: new Date(Date.now() - MIN),
      endsAt: new Date(Date.now() + 30 * DIA),
      ...o,
    }),
  )

/** Una suscripción clásica de Pro ligada a Stripe (el caso de «Reactivar»). */
async function conProDeStripe(venueId: string) {
  let pro = await prisma.feature.findUnique({ where: { code: 'PLAN_PRO' } })
  if (!pro) {
    pro = await prisma.feature.create({ data: { code: 'PLAN_PRO', name: 'PLAN_PRO', category: 'OPERATIONS', monthlyPrice: 1 } })
    ids.features.push(pro.id)
  }
  const subscriptionId = unico('sub_test')
  const vf = await prisma.venueFeature.create({
    data: {
      venueId,
      featureId: pro.id,
      active: true,
      monthlyPrice: 0,
      startDate: new Date(Date.now() - DIA),
      stripeSubscriptionId: subscriptionId,
    },
  })
  return { vfId: vf.id, subscriptionId }
}
const bitacora = (venueId: string, vfId: string, action: string, subscriptionId: string, createdAt: Date) =>
  prisma.activityLog.create({ data: { venueId, action, entity: 'VenueFeature', entityId: vfId, data: { subscriptionId }, createdAt } })

describe('el equipo dentro del tope (sólo recorta; nunca prende a nadie)', () => {
  it('🔴 r4 #4: una cortesía de 3 lugares con 5 activos → una pasada deja 3 (con la marca), la segunda no cambia nada', async () => {
    const v = await negocio()
    await equipo(v, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER, StaffRole.WAITER])
    await crear(v)
    expect(await vigilarNegocio(v)).toEqual({ recortado: true, renovacionDetenida: false })
    expect(await activos(v)).toBe(3)
    expect(await marcados(v)).toBe(2) // la dueña los ve en «Volver a activarlas»
    expect(await vigilarNegocio(v)).toEqual({ recortado: false, renovacionDetenida: false })
    expect(await activos(v)).toBe(3)
  }, 30_000)

  it('🔴 r4 #3: con espacio de sobra no prende a nadie de los que apagó el tope', async () => {
    const v = await negocio()
    await equipo(v, [StaffRole.OWNER])
    const s = await prisma.staff.create({ data: { email: `${unico('apagada')}@test.mx`, firstName: 'A', lastName: 'X' } })
    ids.staff.push(s.id)
    await prisma.staffVenue.create({
      data: { staffId: s.id, venueId: v, role: StaffRole.WAITER, active: false, deactivatedBySeatCap: true },
    })
    await crear(v, { seatCap: null })
    expect(await vigilarNegocio(v)).toEqual({ recortado: false, renovacionDetenida: false })
    expect(await marcados(v)).toBe(1)
  }, 30_000)

  it('una cortesía que perdió su cobertura hace 1 h no se recorta todavía; hace 2 días, sí (al tope de Gratis)', async () => {
    const reciente = await negocio()
    await equipo(reciente, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER])
    // endsAt + 3 días de gracia = hace 1 hora.
    await crear(reciente, { startsAt: new Date(Date.now() - 40 * DIA), endsAt: new Date(Date.now() - 3 * DIA - HORA) })
    expect((await vigilarNegocio(reciente)).recortado).toBe(false)
    expect(await activos(reciente)).toBe(4)

    const viejo = await negocio()
    await equipo(viejo, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER])
    await crear(viejo, { startsAt: new Date(Date.now() - 40 * DIA), endsAt: new Date(Date.now() - 5 * DIA) })
    expect((await vigilarNegocio(viejo)).recortado).toBe(true)
    expect(await activos(viejo)).toBe(2)
  }, 30_000)

  it('un negocio exento no se recorta', async () => {
    const v = await negocio({ seatCapExempt: true })
    await equipo(v, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER, StaffRole.WAITER])
    await crear(v)
    expect((await vigilarNegocio(v)).recortado).toBe(false)
    expect(await activos(v)).toBe(5)
  }, 30_000)
})

describe('ninguna renovación clásica reactivada a destiempo encima de un plan local', () => {
  const MARCA = 'PLAN_REACTIVATION_UNCONFIRMED'

  it('🔴 r4 #1/#2: «Reactivar» no terminó, el plan local se escribió justo después y Stripe renueva → se programa el fin, una vez', async () => {
    const v = await negocio()
    await equipo(v, [StaffRole.OWNER])
    const { vfId, subscriptionId } = await conProDeStripe(v)
    await bitacora(v, vfId, MARCA, subscriptionId, new Date(Date.now() - 2 * MIN))
    await crear(v)
    expect(await vigilarNegocio(v)).toEqual({ recortado: false, renovacionDetenida: true })
    expect(mockProgramar).toHaveBeenCalledWith(subscriptionId, true)
    expect(await prisma.activityLog.count({ where: { venueId: v, action: ACCION_RENOVACION_DETENIDA } })).toBe(1)
    expect(await prisma.moneyAnomaly.count({ where: { venueId: v } })).toBe(0) // Stripe no ha cobrado un periodo nuevo
    // Segunda pasada: Stripe ya dice que termina.
    expect(await vigilarNegocio(v)).toEqual({ recortado: false, renovacionDetenida: false })
    expect(mockProgramar).toHaveBeenCalledTimes(1)
  }, 30_000)

  it('🔴 r5 #5: si Stripe ya cobró un periodo nuevo después de la marca, abre UN caso de dinero (dos pasadas, uno)', async () => {
    const v = await negocio()
    await equipo(v, [StaffRole.OWNER])
    const { vfId, subscriptionId } = await conProDeStripe(v)
    await bitacora(v, vfId, MARCA, subscriptionId, new Date(Date.now() - 5 * MIN))
    await crear(v)
    mockStripe.currentPeriodStart = new Date(Date.now() - MIN)
    await vigilarNegocio(v)
    mockStripe.cancelAtPeriodEnd = false // la escritura tardía vuelve a caer
    await vigilarNegocio(v)
    expect(mockProgramar).toHaveBeenCalledTimes(2)
    const casos = await prisma.moneyAnomaly.findMany({ where: { venueId: v }, take: 5 })
    expect(casos).toHaveLength(1)
    expect(casos[0]).toMatchObject({ category: CATEGORIA_RENOVACION_ENCIMA, resolvedAt: null })
  }, 30_000)

  it('🔴 r5 #3: una reactivación que SÍ terminó (aunque su bitácora falte) no deja marca: no se toca', async () => {
    const v = await negocio()
    await equipo(v, [StaffRole.OWNER])
    await conProDeStripe(v)
    await crear(v)
    expect((await vigilarNegocio(v)).renovacionDetenida).toBe(false)
    expect(mockProgramar).not.toHaveBeenCalled()
  }, 30_000)

  it('una marca vieja seguida de una reactivación que sí terminó es legítima: no se toca', async () => {
    const v = await negocio()
    await equipo(v, [StaffRole.OWNER])
    const { vfId, subscriptionId } = await conProDeStripe(v)
    await bitacora(v, vfId, MARCA, subscriptionId, new Date(Date.now() - 3 * MIN))
    await bitacora(v, vfId, 'PLAN_REACTIVATED', subscriptionId, new Date(Date.now() - 2 * MIN))
    await crear(v)
    expect((await vigilarNegocio(v)).renovacionDetenida).toBe(false)
    expect(mockProgramar).not.toHaveBeenCalled()
  }, 30_000)

  it('el plan local llegó mucho después de la marca (Stripe ya renovaba antes): coexistencia legítima, no se toca', async () => {
    const v = await negocio()
    await equipo(v, [StaffRole.OWNER])
    const { vfId, subscriptionId } = await conProDeStripe(v)
    await bitacora(v, vfId, MARCA, subscriptionId, new Date(Date.now() - 2 * HORA))
    await crear(v)
    expect((await vigilarNegocio(v)).renovacionDetenida).toBe(false)
    expect(mockProgramar).not.toHaveBeenCalled()
  }, 30_000)

  it('sin plan local vigente (su gracia ya pasó) no se toca la suscripción', async () => {
    const v = await negocio()
    await equipo(v, [StaffRole.OWNER])
    const { vfId, subscriptionId } = await conProDeStripe(v)
    await bitacora(v, vfId, MARCA, subscriptionId, new Date(Date.now() - 2 * MIN))
    await crear(v, { startsAt: new Date(Date.now() - 40 * DIA), endsAt: new Date(Date.now() - 5 * DIA) })
    expect((await vigilarNegocio(v)).renovacionDetenida).toBe(false)
    expect(mockProgramar).not.toHaveBeenCalled()
  }, 30_000)
})
