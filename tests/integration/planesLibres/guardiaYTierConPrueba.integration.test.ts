// Planes libres, F3 (Codex b1b r1): contra Postgres de verdad, sin mockear `planQueManda`.
//  a) Las acciones del SUPERADMIN que DAN cobertura clásica, con una PRUEBA local viva → 409 PLAN_LOCAL_VIGENTE y nada escrito;
//     sin contrato, como hoy.
//  b) `getVenuePlanInfo` (lo que sirve `/plan-tier`) y «Tu plan» (`getPlanState`) con una PRUEBA real de un plan v2: un reparto que
//     NO cubre el Pro clásico → tier FREE con su planId/nombre; uno que sí → PRO; al terminar el contrato → FREE.
//  c) Ola 6b: lo que QUITA cobertura clásica («Ajustar vigencia» −días, «Asignar plan comp» Gratis) en un negocio con contratos nuevos
//     recalcula en su misma transacción, bajo los candados del plan: el tier pasa a lo que proyecta el plan local que ahora manda y queda
//     registrado su aviso del día. Un negocio sólo clásico queda como hoy.
//  d) Ola 7 (Codex b1d r7 #1): «Desactivar función» con PLAN_PRO hace lo mismo que (c); y con la marca, aunque el contrato local ya
//     terminó, los cuatro escritores que quitan el clásico recalculan el tier (sale del clásico, que `planQueManda` sabe leer).
//  e) Ola 8 (Codex b1d r8 #1): con la marca y el contrato local ya terminado, los que DAN el clásico también recalculan (`planTier` = el
//     tier del clásico); un negocio sólo clásico queda como hoy. La entrega de Stripe: `entregaClasicaConMarca.integration.test.ts`.
import prisma from '@/utils/prismaClient'
import { getVenuePlanInfo } from '@/services/access/basePlan.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { getPlanState } from '@/services/dashboard/planState.service'
import { assignCompPlan, disableFeatureForVenue, grantTrialForVenue } from '@/services/dashboard/superadmin.service'
import {
  activateVenuePlan,
  adjustVenuePlanEndDate,
  deactivateVenuePlan,
  grantVenuePlanTrial,
} from '@/services/superadmin/subscription.service'
import { crearContratoLocal, terminarContratoLocal, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { diaLocal } from '@/services/planesLibres/avisosDelPlan.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'
import { alas19 } from './reloj.fixture'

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

describe('c) ola 6b · el SUPERADMIN quita el clásico con un plan local vivo: tier y aviso del día en la misma transacción', () => {
  beforeEach(() => void alas19())
  afterEach(() => void jest.useRealTimers())
  /** Un Pro clásico sin Stripe (prueba con fin, o cortesía sin fin) y, si se pide, una cortesía local Básico que termina en 2 min. */
  async function conClasicoYLocal(o: { finDelClasico: Date | null; conLocal: boolean }) {
    const venueId = await negocio()
    const pro = await prisma.feature.findUniqueOrThrow({ where: { code: 'PLAN_PRO' } })
    await prisma.venueFeature.create({
      data: {
        venueId,
        featureId: pro.id,
        active: true,
        monthlyPrice: 0,
        startDate: new Date(Date.now() - 5 * DIA),
        endDate: o.finDelClasico,
      },
    })
    const fin = new Date(Date.now() + 2 * MIN)
    if (o.conLocal) await crear(prueba(venueId, { tipo: 'CORTESIA', startsAt: new Date(Date.now() - DIA), endsAt: fin }))
    else await prisma.venue.update({ where: { id: venueId }, data: { planTier: 'PRO' } })
    return { venueId, fin }
  }
  const venue = (venueId: string) => prisma.venue.findUniqueOrThrow({ where: { id: venueId } })
  const avisos = (venueId: string) => prisma.avisoDelPlan.findMany({ where: { venueId }, take: 10 })

  it.each([
    [
      '«Ajustar vigencia» −30 días (adjustVenuePlanEndDate)',
      new Date(Date.now() + 10 * DIA),
      (v: string) => adjustVenuePlanEndDate(v, -30, ids.staff),
    ],
    ['«Asignar plan comp» Gratis (assignCompPlan)', null, (v: string) => assignCompPlan(v, 'FREE', ids.staff)],
    [
      '(ola 7) «Desactivar función» PLAN_PRO (disableFeatureForVenue)',
      null,
      (v: string) => disableFeatureForVenue(v, 'PLAN_PRO', ids.staff),
    ],
  ])(
    '%s: el tier pasa a lo que proyecta la cortesía local (Gratis en las apps viejas) y queda su «vence hoy» PENDIENTE',
    async (_q, finDelClasico, quitar) => {
      const { venueId, fin } = await conClasicoYLocal({ finDelClasico, conLocal: true })
      // Con el Pro clásico vivo manda el clásico: ni el tier de la cortesía ni su «vence».
      expect((await venue(venueId)).planTier).toBe('PRO')
      expect(await avisos(venueId)).toEqual([])

      await quitar(venueId)

      const { planTier, timezone } = await venue(venueId)
      expect(planTier).toBe('GRATIS')
      expect(await avisos(venueId)).toEqual([
        expect.objectContaining({ tipo: 'VENCE_HOY', paraFecha: diaLocal(fin, timezone), estado: 'PENDIENTE' }),
      ])
    },
  )

  it.each([
    [
      '«Ajustar vigencia» −30 días (adjustVenuePlanEndDate)',
      new Date(Date.now() + 10 * DIA),
      (v: string) => adjustVenuePlanEndDate(v, -30, ids.staff),
    ],
    ['«Asignar plan comp» Gratis (assignCompPlan)', null, (v: string) => assignCompPlan(v, 'FREE', ids.staff)],
    [
      '(ola 7) «Desactivar función» PLAN_PRO (disableFeatureForVenue)',
      null,
      (v: string) => disableFeatureForVenue(v, 'PLAN_PRO', ids.staff),
    ],
  ])('%s en un negocio sólo clásico: como hoy (el tier no se toca, ningún aviso)', async (_q, finDelClasico, quitar) => {
    const { venueId } = await conClasicoYLocal({ finDelClasico, conLocal: false })
    await quitar(venueId)
    expect(await venue(venueId)).toMatchObject({ planTier: 'PRO', conContratosNuevos: false })
    expect(await avisos(venueId)).toEqual([])
  })
})

describe('d) ola 7 · con la marca y el contrato local ya terminado, quitar el clásico recalcula el tier', () => {
  it.each([
    ['«Desactivar plan» (deactivateVenuePlan)', (v: string) => deactivateVenuePlan(v, ids.staff)],
    ['«Ajustar vigencia» −30 días (adjustVenuePlanEndDate)', (v: string) => adjustVenuePlanEndDate(v, -30, ids.staff)],
    ['«Asignar plan comp» Gratis (assignCompPlan)', (v: string) => assignCompPlan(v, 'FREE', ids.staff)],
    ['«Desactivar función» PLAN_PRO (disableFeatureForVenue)', (v: string) => disableFeatureForVenue(v, 'PLAN_PRO', ids.staff)],
  ])('%s: el tier pasa de PRO a GRATIS (ya no manda ningún plan) y no hay aviso', async (_q, quitar) => {
    const venueId = await negocio()
    const pro = await prisma.feature.findUniqueOrThrow({ where: { code: 'PLAN_PRO' } })
    await prisma.venueFeature.create({
      data: {
        venueId,
        featureId: pro.id,
        active: true,
        monthlyPrice: 0,
        startDate: new Date(Date.now() - 5 * DIA),
        endDate: new Date(Date.now() + 10 * DIA),
      },
    })
    // Una cortesía local que ya terminó: la marca se queda; el Pro clásico vuelve a mandar (tier PRO).
    const c = await crear(
      prueba(venueId, { tipo: 'CORTESIA', startsAt: new Date(Date.now() - 2 * DIA), endsAt: new Date(Date.now() + DIA) }),
    )
    await prisma.$transaction(tx => terminarContratoLocal(tx, c.id, new Date()))
    expect(await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).toMatchObject({ planTier: 'PRO', conContratosNuevos: true })

    await quitar(venueId)

    expect((await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).planTier).toBe('GRATIS')
    expect(await prisma.avisoDelPlan.findMany({ where: { venueId }, take: 10 })).toEqual([])
  })
})

describe('e) ola 8 · con la marca y el contrato local ya terminado, dar el clásico deja su tier en las apps viejas', () => {
  const dan: Array<[string, string, (v: string) => Promise<unknown>]> = [
    ['«Activar» (activateVenuePlan)', 'PRO', v => activateVenuePlan(v, ids.staff)],
    ['prueba desde Suscripciones (grantVenuePlanTrial)', 'PRO', v => grantVenuePlanTrial(v, 30, ids.staff)],
    ['prueba genérica PLAN_PRO (grantTrialForVenue)', 'PRO', v => grantTrialForVenue(v, 'PLAN_PRO', 30, ids.staff)],
    ['«Asignar plan comp» Pro (assignCompPlan)', 'PRO', v => assignCompPlan(v, 'PRO', ids.staff)],
    ['«Asignar plan comp» Premium (assignCompPlan)', 'PREMIUM', v => assignCompPlan(v, 'PREMIUM', ids.staff)],
  ]

  it.each(dan)('%s: el tier pasa de GRATIS al del clásico (%s)', async (_q, esperado, dar) => {
    const venueId = await negocio()
    // Una cortesía local que ya terminó: el negocio queda en Gratis y con la marca.
    const c = await crear(
      prueba(venueId, { tipo: 'CORTESIA', startsAt: new Date(Date.now() - 2 * DIA), endsAt: new Date(Date.now() + DIA) }),
    )
    await prisma.$transaction(tx => terminarContratoLocal(tx, c.id, new Date()))
    expect(await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).toMatchObject({ planTier: 'GRATIS', conContratosNuevos: true })

    await dar(venueId)

    expect((await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).planTier).toBe(esperado)
  })

  it.each(dan)('%s en un negocio sólo clásico: como hoy, el tier no se toca', async (_q, _esperado, dar) => {
    const venueId = await negocio()
    await prisma.venue.update({ where: { id: venueId }, data: { planTier: 'GRATIS' } })
    await dar(venueId)
    expect(await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).toMatchObject({
      planTier: 'GRATIS',
      conContratosNuevos: false,
    })
  })
})
