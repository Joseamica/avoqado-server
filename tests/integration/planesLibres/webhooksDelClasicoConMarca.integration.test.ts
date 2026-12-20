// Ola 8b (tras Codex b1d r8 #1), contra Postgres de verdad: los avisos de Stripe y la cobranza que cambian el plan CLÁSICO de un negocio
// con contratos nuevos cuyo contrato local ya terminó dejan `Venue.planTier` (lo que leen las apps viejas) en lo que el clásico da
// ahora. En un negocio sólo clásico, como hoy (no lo tocan). Sólo se simulan Stripe, el tope de equipo y el aviso de «tu plan terminó».
import prisma from '@/utils/prismaClient'
import { addDays } from 'date-fns'
import {
  handleCustomerDeleted,
  handleInvoicePaymentSucceeded,
  handleSubscriptionDeleted,
  handleSubscriptionUpdated,
} from '@/services/stripe.webhook.service'
import { DIAS_DE_GRACIA, handlePaymentFailure } from '@/services/stripe.service'
import { crearContratoLocal, terminarContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const mockStripe = {
  subRetrieve: jest.fn(),
  subList: jest.fn(),
  invRetrieve: jest.fn(),
  invList: jest.fn(),
}
// Perezoso: varios módulos crean su cliente de Stripe al importarse (y `customer.deleted` lo crea con `require`).
jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    subscriptions: { retrieve: (...a: unknown[]) => mockStripe.subRetrieve(...a), list: (...a: unknown[]) => mockStripe.subList(...a) },
    invoices: { retrieve: (...a: unknown[]) => mockStripe.invRetrieve(...a), list: (...a: unknown[]) => mockStripe.invList(...a) },
  })),
)
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({
  ...jest.requireActual('@/services/dashboard/seatReconciliation.service'),
  executeSeatReconciliation: jest.fn().mockResolvedValue(0),
}))
jest.mock('@/services/billing/avisosDelBasico', () => ({
  ...jest.requireActual('@/services/billing/avisosDelBasico'),
  avisarPlanTerminado: jest.fn().mockResolvedValue(undefined),
}))

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const OFERTA = 800_000 + ((Date.now() + 71_000) % 90_000)
let n = 0
const unico = (p: string) => `${p}-o8b${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], oferta: '', features: [] as string[], pro: '' }

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'o8b-test' },
  })
  ids.oferta = v.id
  for (const code of ['PLAN_PRO', 'PLAN_PREMIUM']) {
    if (await prisma.feature.findUnique({ where: { code } })) continue
    const f = await prisma.feature.create({ data: { code, name: code, category: 'OPERATIONS', monthlyPrice: 999 } })
    ids.features.push(f.id)
  }
  ids.pro = (await prisma.feature.findUniqueOrThrow({ where: { code: 'PLAN_PRO' } })).id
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

beforeEach(() => {
  mockStripe.subRetrieve.mockReset()
  mockStripe.subList.mockReset()
  mockStripe.invRetrieve.mockReset()
  mockStripe.invList.mockReset()
})

async function negocio(o: { conMarca: boolean }) {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, stripeCustomerId: unico('cus') },
  })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  if (o.conMarca) {
    // Una cortesía local que ya terminó: el negocio queda en Gratis y con la marca.
    const c = await prisma.$transaction(tx =>
      crearContratoLocal(tx, {
        venueId: venue.id,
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
    expect(await prisma.venue.findUniqueOrThrow({ where: { id: venue.id } })).toMatchObject({
      planTier: 'GRATIS',
      conContratosNuevos: true,
    })
  }
  return { venueId: venue.id, customerId: venue.stripeCustomerId! }
}

/** La fila del Pro clásico ligada a `sub`, y el tier que le corresponde hoy (como lo dejaría su escritor). */
async function filaPro(venueId: string, sub: string, o: { active: boolean; tier: 'PRO' | 'GRATIS'; extra?: object }) {
  await prisma.venueFeature.create({
    data: {
      venueId,
      featureId: ids.pro,
      active: o.active,
      monthlyPrice: 999,
      startDate: new Date(Date.now() - 40 * DIA),
      stripeSubscriptionId: sub,
      ...o.extra,
    },
  })
  await prisma.venue.update({ where: { id: venueId }, data: { planTier: o.tier } })
}

/** Una suscripción Pro de Stripe con el estado pedido. */
const suscripcionPro = (id: string, status: string, venueId: string) => ({
  id,
  status,
  customer: 'cus_x',
  trial_end: null,
  metadata: { venueId },
  items: { has_more: false, data: [{ price: { id: 'price_o8b', lookup_key: 'plan_pro_monthly', product: 'prod_o8b' } }] },
})
const tier = async (venueId: string) => (await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).planTier

describe('ola 8b · con la marca y el contrato local ya terminado, los avisos de Stripe y la cobranza mueven el tier', () => {
  it('«customer.subscription.updated» cancelada apaga el Pro: PRO → GRATIS', async () => {
    const { venueId } = await negocio({ conMarca: true })
    const sub = unico('sub')
    await filaPro(venueId, sub, { active: true, tier: 'PRO' })
    mockStripe.subRetrieve.mockResolvedValue(suscripcionPro(sub, 'canceled', venueId))

    await handleSubscriptionUpdated(suscripcionPro(sub, 'canceled', venueId) as never)

    expect(await tier(venueId)).toBe('GRATIS')
  })

  it('«customer.subscription.updated» activa vuelve a dar el Pro: GRATIS → PRO', async () => {
    const { venueId } = await negocio({ conMarca: true })
    const sub = unico('sub')
    await filaPro(venueId, sub, { active: false, tier: 'GRATIS' })
    mockStripe.subRetrieve.mockResolvedValue(suscripcionPro(sub, 'active', venueId))

    await handleSubscriptionUpdated(suscripcionPro(sub, 'active', venueId) as never)

    expect(await tier(venueId)).toBe('PRO')
  })

  it('«invoice.payment_succeeded» reactiva el Pro: GRATIS → PRO', async () => {
    const { venueId } = await negocio({ conMarca: true })
    const sub = unico('sub')
    await filaPro(venueId, sub, { active: false, tier: 'GRATIS' })
    mockStripe.subRetrieve.mockResolvedValue(suscripcionPro(sub, 'active', venueId))

    await handleInvoicePaymentSucceeded({
      id: unico('in'),
      metadata: {},
      amount_paid: 99900,
      currency: 'mxn',
      subscription: sub,
      billing_reason: 'subscription_cycle',
    } as never)

    expect(await tier(venueId)).toBe('PRO')
  })

  it('«customer.subscription.deleted» apaga el Pro: PRO → GRATIS', async () => {
    const { venueId } = await negocio({ conMarca: true })
    const sub = unico('sub')
    await filaPro(venueId, sub, { active: true, tier: 'PRO' })

    await handleSubscriptionDeleted(suscripcionPro(sub, 'canceled', venueId) as never)

    expect(await tier(venueId)).toBe('GRATIS')
  })

  it('«customer.deleted» retira lo que respaldaba su cliente: PRO → GRATIS', async () => {
    const { venueId, customerId } = await negocio({ conMarca: true })
    const sub = unico('sub')
    await filaPro(venueId, sub, { active: true, tier: 'PRO' })
    mockStripe.subList.mockResolvedValue({ data: [{ id: sub }], has_more: false })

    await handleCustomerDeleted({ id: customerId, email: null, name: null } as never)

    expect(await tier(venueId)).toBe('GRATIS')
  })

  it('cobranza: el primer cobro que falla suspende el Pro: PRO → GRATIS', async () => {
    const { venueId } = await negocio({ conMarca: true })
    const sub = unico('sub')
    await filaPro(venueId, sub, { active: true, tier: 'PRO' })
    mockStripe.invList.mockResolvedValue({ data: [], has_more: false }) // sin pagos: primer cobro

    await handlePaymentFailure(sub, 1)

    expect(await prisma.venueFeature.findFirstOrThrow({ where: { stripeSubscriptionId: sub } })).toMatchObject({ active: false })
    expect(await tier(venueId)).toBe('GRATIS')
  })

  it('cobranza: una factura ya pagada quita el corte que había puesto (tras la prueba): GRATIS → PRO', async () => {
    const { venueId } = await negocio({ conMarca: true })
    const sub = unico('sub')
    // La gracia de 4 días tras la prueba ya venció y cortó el acceso (fin = ancla + 4 días, en el pasado).
    const ancla = new Date(Math.floor((Date.now() - 10 * DIA) / 1000) * 1000) // Stripe da segundos
    const fin = addDays(ancla, DIAS_DE_GRACIA.TRAS_PRUEBA)
    await filaPro(venueId, sub, { active: true, tier: 'GRATIS', extra: { endDate: fin, gracePeriodEndsAt: fin, paymentFailureCount: 1 } })
    mockStripe.invRetrieve.mockResolvedValue({
      id: unico('in'),
      status: 'paid',
      created: Math.floor(ancla.getTime() / 1000),
      status_transitions: { finalized_at: Math.floor(ancla.getTime() / 1000) },
    })

    await handlePaymentFailure(sub, 1, { invoiceId: unico('in'), amountDue: 999, currency: 'mxn' })

    expect(await prisma.venueFeature.findFirstOrThrow({ where: { stripeSubscriptionId: sub } })).toMatchObject({
      endDate: null,
      gracePeriodEndsAt: null,
    })
    expect(await tier(venueId)).toBe('PRO')
  })
})

describe('ola 8b · en un negocio sólo clásico, como hoy: el tier no se toca', () => {
  it('«customer.subscription.updated» cancelada apaga el Pro y el tier se queda', async () => {
    const { venueId } = await negocio({ conMarca: false })
    const sub = unico('sub')
    await filaPro(venueId, sub, { active: true, tier: 'PRO' })
    mockStripe.subRetrieve.mockResolvedValue(suscripcionPro(sub, 'canceled', venueId))

    await handleSubscriptionUpdated(suscripcionPro(sub, 'canceled', venueId) as never)

    expect(await prisma.venueFeature.findFirstOrThrow({ where: { stripeSubscriptionId: sub } })).toMatchObject({ active: false })
    expect(await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).toMatchObject({ planTier: 'PRO', conContratosNuevos: false })
  })

  it('«customer.subscription.deleted» y la cobranza tampoco lo tocan', async () => {
    const { venueId } = await negocio({ conMarca: false })
    const sub = unico('sub')
    await filaPro(venueId, sub, { active: true, tier: 'PRO' })
    await handleSubscriptionDeleted(suscripcionPro(sub, 'canceled', venueId) as never)
    expect(await tier(venueId)).toBe('PRO')

    const sub2 = unico('sub')
    await prisma.venueFeature.deleteMany({ where: { venueId } })
    await filaPro(venueId, sub2, { active: true, tier: 'PRO' })
    mockStripe.invList.mockResolvedValue({ data: [], has_more: false })
    await handlePaymentFailure(sub2, 1)
    expect(await prisma.venueFeature.findFirstOrThrow({ where: { stripeSubscriptionId: sub2 } })).toMatchObject({ active: false })
    expect(await tier(venueId)).toBe('PRO')
  })
})
