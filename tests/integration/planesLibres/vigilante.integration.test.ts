// D8 (rumbo A, 14-dic): el vigilante de planes libres contra Postgres de verdad: una pasada deja al equipo dentro del tope (r4 #3/#4:
// ya no hay regreso automático que pueda fallar o deshacer un recorte; rumbo B de hz:4f44541a:D13, sólo recorta, con la marca que la
// dueña usa para regresarlos) y una segunda pasada no cambia nada. r4 #1/#2 los cierra «un solo plan cobrando a la vez» (cortesia y
// pruebaLocal.integration).
import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { crearContratoLocal, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { vigilarNegocio } from '@/services/planesLibres/vigilante.service'
import { CATEGORIA_DOS_PLANES, conciliarNegocio } from '@/services/planesLibres/cobroEncimaDeUnPlanLocal'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const mockFacturas = jest.fn()
jest.mock('@/services/stripe.service', () => {
  const real = jest.requireActual('@/services/stripe.service')
  return { ...real, stripe: { ...real.stripe, invoices: { list: (...a: unknown[]) => mockFacturas(...a) } } }
})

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

describe('el equipo dentro del tope (sólo recorta; nunca prende a nadie)', () => {
  it('🔴 r4 #4: una cortesía de 3 lugares con 5 activos → una pasada deja 3 (con la marca), la segunda no cambia nada', async () => {
    const v = await negocio()
    await equipo(v, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER, StaffRole.WAITER])
    await crear(v)
    expect(await vigilarNegocio(v)).toBe(true)
    expect(await activos(v)).toBe(3)
    expect(await marcados(v)).toBe(2) // la dueña los ve en «Volver a activarlas»
    expect(await vigilarNegocio(v)).toBe(false)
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
    expect(await vigilarNegocio(v)).toBe(false)
    expect(await marcados(v)).toBe(1)
  }, 30_000)

  it('una cortesía que perdió su cobertura hace 1 h no se recorta todavía; hace 2 días, sí (al tope de Gratis)', async () => {
    const reciente = await negocio()
    await equipo(reciente, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER])
    // endsAt + 3 días de gracia = hace 1 hora.
    await crear(reciente, { startsAt: new Date(Date.now() - 40 * DIA), endsAt: new Date(Date.now() - 3 * DIA - HORA) })
    expect(await vigilarNegocio(reciente)).toBe(false)
    expect(await activos(reciente)).toBe(4)

    const viejo = await negocio()
    await equipo(viejo, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER])
    await crear(viejo, { startsAt: new Date(Date.now() - 40 * DIA), endsAt: new Date(Date.now() - 5 * DIA) })
    expect(await vigilarNegocio(viejo)).toBe(true)
    expect(await activos(viejo)).toBe(2)
  }, 30_000)

  it('un negocio exento no se recorta', async () => {
    const v = await negocio({ seatCapExempt: true })
    await equipo(v, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER, StaffRole.WAITER])
    await crear(v)
    expect(await vigilarNegocio(v)).toBe(false)
    expect(await activos(v)).toBe(5)
  }, 30_000)
})

describe('«Quién se queda» pendiente y dos planes cobrando a la vez', () => {
  const seleccion = (keepStaffVenueIds: string[], scheduledFor: Date) => ({
    keepStaffVenueIds,
    scheduledFor: scheduledFor.toISOString(),
    createdAt: new Date().toISOString(),
  })

  it('🔴 r7 #5: con «Quién se queda» esperando el fin de su plan clásico, el vigilante no recorta (lo hace ese fin, con la selección)', async () => {
    const v = await negocio()
    await equipo(v, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER])
    await crear(v, { startsAt: new Date(Date.now() - 40 * DIA), endsAt: new Date(Date.now() - 5 * DIA) })
    await prisma.venue.update({ where: { id: v }, data: { pendingSeatReconciliation: seleccion([], new Date(Date.now() + 5 * DIA)) } })
    expect(await vigilarNegocio(v)).toBe(false)
    expect(await activos(v)).toBe(4)
  }, 30_000)

  it('🔴 r8 #4: una selección vencida sin aplicar → el vigilante la aplica (queda quien eligió la dueña) y la borra', async () => {
    const v = await negocio()
    await equipo(v, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER])
    await crear(v, { startsAt: new Date(Date.now() - 40 * DIA), endsAt: new Date(Date.now() - 5 * DIA) })
    const [duena, cajera] = await Promise.all([
      prisma.staffVenue.findFirstOrThrow({ where: { venueId: v, role: StaffRole.OWNER } }),
      prisma.staffVenue.findFirstOrThrow({ where: { venueId: v, role: StaffRole.CASHIER } }),
    ])
    await prisma.venue.update({
      where: { id: v },
      data: { pendingSeatReconciliation: seleccion([duena.id, cajera.id], new Date(Date.now() - 3 * DIA)) },
    })
    expect(await vigilarNegocio(v)).toBe(true)
    expect(await activos(v)).toBe(2)
    expect(await prisma.staffVenue.findUnique({ where: { id: cajera.id } })).toMatchObject({ active: true })
    expect((await prisma.venue.findUnique({ where: { id: v } }))!.pendingSeatReconciliation).toBeNull()
  }, 30_000)

  // D8 (Codex b1b r10): el cobro con tarjeta encima de un plan local se concilia contra las facturas pagadas de Stripe (simulado).
  async function conProDeStripe(venueId: string) {
    let pro = await prisma.feature.findUnique({ where: { code: 'PLAN_PRO' } })
    if (!pro) {
      pro = await prisma.feature.create({ data: { code: 'PLAN_PRO', name: 'PLAN_PRO', category: 'OPERATIONS', monthlyPrice: 1 } })
      ids.features.push(pro.id)
    }
    const subscriptionId = unico('sub_test')
    await prisma.venueFeature.create({
      data: {
        venueId,
        featureId: pro.id,
        active: true,
        monthlyPrice: 0,
        startDate: new Date(Date.now() - DIA),
        stripeSubscriptionId: subscriptionId,
      },
    })
    return subscriptionId
  }
  const factura = (id: string, pagadaHace: number, centavos = 115_884) => ({
    id,
    amount_paid: centavos,
    status_transitions: { paid_at: Math.floor((Date.now() - pagadaHace) / 1000) },
  })

  it('🔴 una factura pagada mientras había una cortesía → UN caso por factura (la pasada siguiente no lo repite)', async () => {
    const v = await negocio()
    const c = await crear(v, { startsAt: new Date(Date.now() - 2 * DIA) })
    await prisma.contratoLocal.update({ where: { id: c.id }, data: { createdAt: new Date(Date.now() - 2 * DIA) } }) // se dio hace 2 días
    const sub = await conProDeStripe(v)
    const id = unico('in')
    mockFacturas.mockResolvedValue({ data: [factura(id, HORA)] })
    expect(await conciliarNegocio(v)).toBe(1)
    expect(await conciliarNegocio(v)).toBe(0)
    expect(mockFacturas).toHaveBeenCalledWith(expect.objectContaining({ subscription: sub, status: 'paid' }))
    const caso = await prisma.moneyAnomaly.findFirst({ where: { venueId: v, stripeEventId: `factura:${id}` } })
    expect(caso).toMatchObject({ category: CATEGORIA_DOS_PLANES, resolvedAt: null })
    expect(caso!.amount!.toString()).toBe('1158.84')
  }, 30_000)

  it('🔴 la cortesía ya se terminó, pero cubría cuando se pagó → caso; una factura de antes de la cortesía, no', async () => {
    const v = await negocio()
    const c = await crear(v, { startsAt: new Date(Date.now() - 2 * DIA) })
    await prisma.contratoLocal.update({ where: { id: c.id }, data: { endedAt: new Date(), createdAt: new Date(Date.now() - 2 * DIA) } })
    await conProDeStripe(v)
    const cubierta = unico('in')
    mockFacturas.mockResolvedValue({ data: [factura(cubierta, HORA), factura(unico('in'), 5 * DIA)] })
    expect(await conciliarNegocio(v)).toBe(1)
    expect(await prisma.moneyAnomaly.count({ where: { venueId: v } })).toBe(1)
  }, 30_000)
})
