// Planes libres, F3 (Codex b1b r1): contra Postgres de verdad, sin mockear `planQueManda`.
//  a) Las acciones del SUPERADMIN que DAN cobertura clásica, con una PRUEBA local viva → 409 PLAN_LOCAL_VIGENTE y nada escrito;
//     sin contrato, como hoy.
//  b) `getVenuePlanInfo` (lo que sirve `/plan-tier`) y «Tu plan» (`getPlanState`) con una PRUEBA real de un plan v2: un reparto que
//     NO cubre el Pro clásico → tier FREE con su planId/nombre; uno que sí → PRO; al terminar el contrato → FREE.
import prisma from '@/utils/prismaClient'
import { getVenuePlanInfo } from '@/services/access/basePlan.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { getPlanState } from '@/services/dashboard/planState.service'
import { assignCompPlan, grantTrialForVenue } from '@/services/dashboard/superadmin.service'
import { activateVenuePlan, adjustVenuePlanEndDate, grantVenuePlanTrial } from '@/services/superadmin/subscription.service'
import { crearContratoLocal, terminarContratoLocal, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const stamp = `${Date.now()}${process.pid}`
const MIN = 60_000
const DIA = 86_400_000
const OFERTA = 900_000 + ((Date.now() + 37_000) % 90_000) // una versión propia, con un número que nadie más usa
let n = 0
const unico = (p: string) => `${p}-f3${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], staff: '', oferta: '', features: [] as string[] }

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'f3-test' },
  })
  ids.oferta = v.id
  for (const code of ['PLAN_PRO', 'PLAN_PREMIUM']) {
    if (await prisma.feature.findUnique({ where: { code } })) continue
    const f = await prisma.feature.create({ data: { code, name: code, category: 'OPERATIONS', monthlyPrice: 999 } })
    ids.features.push(f.id)
  }
  const s = await prisma.staff.create({ data: { email: `${unico('sa')}@test.mx`, firstName: 'Super', lastName: 'Admin' } })
  ids.staff = s.id
})

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.staff.deleteMany({ where: { id: ids.staff } })
  await prisma.feature.deleteMany({ where: { id: { in: ids.features } } })
  await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  await prisma.$disconnect()
})

async function negocio() {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return venue.id
}

const prueba = (venueId: string, o: Partial<NuevoContratoLocal> = {}): NuevoContratoLocal => ({
  venueId,
  tipo: 'PRUEBA',
  planId: 'BASICO_2',
  ofertaNumero: OFERTA,
  featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
  seatCap: 3,
  startsAt: new Date(Date.now() - MIN),
  endsAt: new Date(Date.now() + 30 * DIA),
  ...o,
})
const crear = (c: NuevoContratoLocal) => prisma.$transaction(tx => crearContratoLocal(tx, c))
const filasDelPlan = (venueId: string) =>
  prisma.venueFeature.count({ where: { venueId, feature: { code: { in: ['PLAN_PRO', 'PLAN_PREMIUM'] } } } })

describe('a) con una PRUEBA local viva, el SUPERADMIN no da cobertura clásica encima', () => {
  it.each([
    ['«Activar» (activateVenuePlan)', (v: string) => activateVenuePlan(v, ids.staff)],
    ['prueba desde Suscripciones (grantVenuePlanTrial)', (v: string) => grantVenuePlanTrial(v, 30, ids.staff)],
    ['prueba genérica PLAN_PRO (grantTrialForVenue)', (v: string) => grantTrialForVenue(v, 'PLAN_PRO', 30, ids.staff)],
    ['«Asignar plan comp» Pro (assignCompPlan)', (v: string) => assignCompPlan(v, 'PRO', ids.staff)],
  ])('%s → 409 PLAN_LOCAL_VIGENTE y nada escrito', async (_puerta, dar) => {
    const venueId = await negocio()
    await crear(prueba(venueId))
    await expect(dar(venueId)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_LOCAL_VIGENTE' })
    expect(await filasDelPlan(venueId)).toBe(0)
  })

  it('«Ajustar vigencia» +días sobre un Pro clásico → 409 y el fin no se mueve', async () => {
    const venueId = await negocio()
    const pro = await prisma.feature.findUniqueOrThrow({ where: { code: 'PLAN_PRO' } })
    const fin = new Date(Date.now() + 10 * DIA)
    const fila = await prisma.venueFeature.create({
      data: { venueId, featureId: pro.id, active: true, monthlyPrice: 0, startDate: new Date(Date.now() - DIA), endDate: fin },
    })
    await crear(prueba(venueId))
    await expect(adjustVenuePlanEndDate(venueId, 15, ids.staff)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_LOCAL_VIGENTE' })
    expect((await prisma.venueFeature.findUniqueOrThrow({ where: { id: fila.id } })).endDate?.getTime()).toBe(fin.getTime())
  })

  it('igual que antes: sin contrato local, «Activar» concede el Pro clásico', async () => {
    const venueId = await negocio()
    await activateVenuePlan(venueId, ids.staff)
    expect(await filasDelPlan(venueId)).toBe(1)
  })
})

describe('b) /plan-tier y «Tu plan» con una PRUEBA real de un plan v2', () => {
  it('un reparto que NO cubre el Pro clásico → tier FREE con su plan; al terminar → FREE sin plan', async () => {
    const venueId = await negocio()
    const c = await crear(prueba(venueId))

    const info = await getVenuePlanInfo(venueId)
    expect(info).toMatchObject({ tier: 'FREE', planId: 'BASICO_2', planName: 'Básico' })
    const tuPlan = await getPlanState(venueId)
    expect(tuPlan).toMatchObject({ planId: 'BASICO_2', planLocal: { tipo: 'PRUEBA', planId: 'BASICO_2' } })

    await prisma.$transaction(tx => terminarContratoLocal(tx, c.id, new Date()))
    const despues = await getVenuePlanInfo(venueId)
    expect(despues.tier).toBe('FREE')
    expect(despues.planId).not.toBe('BASICO_2')
    expect((await getPlanState(venueId)).planLocal ?? null).toBeNull()
  })

  it('un reparto que SÍ cubre el Pro clásico → tier PRO con su plan', async () => {
    const venueId = await negocio()
    await crear(prueba(venueId, { featureCodes: [...REPARTO_V1.PRO] }))
    expect(await getVenuePlanInfo(venueId)).toMatchObject({ tier: 'PRO', planId: 'BASICO_2' })
  })
})
