// Ola 8 (Codex b1d r8 #1), contra Postgres de verdad: la entrega de un plan clásico de Stripe (`entregarSuscripcionDePlan`) en un negocio
// con contratos nuevos cuyo contrato local ya terminó deja `Venue.planTier` en el tier del clásico (las apps viejas leen ese campo); en
// un negocio sólo clásico, como hoy (no lo toca). Sólo se simula Stripe (la suscripción que devuelve) y la revisión en segundo plano.
import prisma from '@/utils/prismaClient'
import { entregarSuscripcionDePlan } from '@/services/stripe.service'
import { crearContratoLocal, terminarContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const mockSubRetrieve = jest.fn()
// Perezoso: varios módulos crean su cliente de Stripe al importarse, antes de que exista `mockSubRetrieve`.
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({ subscriptions: { retrieve: (...a: unknown[]) => mockSubRetrieve(...a) } })))
jest.mock('@/services/billing/pagadaAparteQueElPlanDa', () => ({
  ...jest.requireActual('@/services/billing/pagadaAparteQueElPlanDa'),
  detectarPagadaAparteDespues: jest.fn(),
}))

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const OFERTA = 800_000 + ((Date.now() + 53_000) % 90_000)
let n = 0
const unico = (p: string) => `${p}-o8${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], oferta: '', features: [] as string[] }

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'o8-test' },
  })
  ids.oferta = v.id
  for (const code of ['PLAN_PRO', 'PLAN_PREMIUM']) {
    if (await prisma.feature.findUnique({ where: { code } })) continue
    const f = await prisma.feature.create({ data: { code, name: code, category: 'OPERATIONS', monthlyPrice: 999 } })
    ids.features.push(f.id)
  }
})

afterAll(async () => {
  const deEstos = { venueId: { in: ids.venues } }
  await prisma.avisoDelPlan.deleteMany({ where: deEstos })
  await prisma.activityLog.deleteMany({ where: deEstos })
  await prisma.venueFeature.deleteMany({ where: deEstos })
  await prisma.capabilityGrant.deleteMany({ where: deEstos })
  await prisma.contratoLocal.deleteMany({ where: deEstos })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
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

/** Una suscripción Pro vigente de este negocio, como la devuelve Stripe. */
const suscripcionPro = (id: string, venueId: string) => ({
  id,
  status: 'active',
  customer: 'cus_o8',
  trial_end: null,
  metadata: { venueId },
  items: { has_more: false, data: [{ price: { id: 'price_o8', lookup_key: 'plan_pro_monthly', product: 'prod_o8' } }] },
})
const venue = (venueId: string) => prisma.venue.findUniqueOrThrow({ where: { id: venueId } })

describe('ola 8 · la entrega clásica de Stripe', () => {
  it('con la marca y el contrato local ya terminado: entregar un Pro deja PRO en las apps viejas', async () => {
    const venueId = await negocio()
    const c = await prisma.$transaction(tx =>
      crearContratoLocal(tx, {
        venueId,
        tipo: 'CORTESIA',
        planId: 'BASICO_2',
        ofertaNumero: OFERTA,
        featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
        seatCap: 3,
        startsAt: new Date(Date.now() - 2 * DIA),
        endsAt: new Date(Date.now() + DIA),
      }),
    )
    await prisma.$transaction(tx => terminarContratoLocal(tx, c.id, new Date()))
    expect(await venue(venueId)).toMatchObject({ planTier: 'GRATIS', conContratosNuevos: true })
    const sub = unico('sub')
    mockSubRetrieve.mockResolvedValue(suscripcionPro(sub, venueId))

    const concedido = await entregarSuscripcionDePlan({ venueId, subscriptionId: sub, detectedBy: 'prueba-ola-8' })

    expect(concedido).toMatchObject({ featureCode: 'PLAN_PRO', subscriptionId: sub })
    expect((await venue(venueId)).planTier).toBe('PRO')
  })

  it('en un negocio sólo clásico: como hoy, la entrega concede y el tier no se toca', async () => {
    const venueId = await negocio()
    await prisma.venue.update({ where: { id: venueId }, data: { planTier: 'GRATIS' } })
    const sub = unico('sub')
    mockSubRetrieve.mockResolvedValue(suscripcionPro(sub, venueId))

    const concedido = await entregarSuscripcionDePlan({ venueId, subscriptionId: sub, detectedBy: 'prueba-ola-8' })

    expect(concedido).toMatchObject({ featureCode: 'PLAN_PRO', subscriptionId: sub })
    expect(await venue(venueId)).toMatchObject({ planTier: 'GRATIS', conContratosNuevos: false })
  })
})
