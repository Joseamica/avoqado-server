// Codex b1d r5 #1: la prueba CLÁSICA de un plan (sólo en la base, sin Stripe) vence mientras sigue viva una cortesía local. El job de
// cancelación la apaga como siempre y, en un negocio con contratos nuevos, recalcula `Venue.planTier` bajo los candados del plan: queda lo
// que proyecta la cortesía para las apps viejas, y no sale «Tu prueba terminó» (el acceso sigue). Un negocio sólo clásico queda como hoy:
// el correo sale y el tier no se toca. Contra Postgres de verdad; sólo se simulan la oferta vigente, la destinataria y el envío del correo.
import prisma from '@/utils/prismaClient'
import { SubscriptionCancellationJob } from '@/jobs/subscription-cancellation.job'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { ofertaVigente } from '@/services/billing/planOffer'
import emailService from '@/services/email.service'
import { crearContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { tomarCandadosDelPlan } from '@/services/planesLibres/planQueManda'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  ofertaVigente: jest.fn(),
}))
jest.mock('@/services/access/planNotification.service', () => ({
  ...jest.requireActual('@/services/access/planNotification.service'),
  resolvePlanNotificationTarget: jest.fn(),
}))

const stamp = `${Date.now()}${process.pid}`
const MIN = 60_000
const DIA = 86_400_000
const OFERTA = 600_000 + (Date.now() % 90_000)
let n = 0
const ids = { orgs: [] as string[], venues: [] as string[], oferta: '', features: [] as string[] }
let correo: jest.SpyInstance

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'r5-test' },
  })
  ids.oferta = v.id
})

beforeEach(() => {
  ;(ofertaVigente as jest.Mock).mockResolvedValue({
    number: OFERTA,
    versionId: ids.oferta,
    definition: definicionV2DePrueba(),
    respaldo: false,
  })
  ;(resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({ email: 'duena@example.test', locale: 'es' })
  correo = jest.spyOn(emailService, 'sendTrialExpiredEmail').mockResolvedValue(true)
})

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  if (ids.venues.length) {
    const deEstos = { venueId: { in: ids.venues } }
    await prisma.avisoDelPlan.deleteMany({ where: deEstos })
    await prisma.activityLog.deleteMany({ where: deEstos })
    await prisma.capabilityGrant.deleteMany({ where: deEstos })
    await prisma.contratoLocal.deleteMany({ where: deEstos })
    await prisma.venueFeature.deleteMany({ where: deEstos })
    await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  }
  if (ids.orgs.length) await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  if (ids.features.length) await prisma.feature.deleteMany({ where: { id: { in: ids.features } } })
  if (ids.oferta) await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  await prisma.$disconnect()
})

async function negocio() {
  const id = `neg-r5${stamp}-${++n}`
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return venue
}

/** La prueba clásica de Pro (fila `PLAN_PRO` sin Stripe) que venció hace 1 min. */
async function pruebaProVencida(venueId: string) {
  let pro = await prisma.feature.findUnique({ where: { code: 'PLAN_PRO' } })
  if (!pro) {
    pro = await prisma.feature.create({ data: { code: 'PLAN_PRO', name: 'PLAN_PRO', category: 'OPERATIONS', monthlyPrice: 999 } })
    ids.features.push(pro.id)
  }
  return prisma.venueFeature.create({
    data: {
      venueId,
      featureId: pro.id,
      active: true,
      monthlyPrice: 0,
      startDate: new Date(Date.now() - 14 * DIA),
      endDate: new Date(Date.now() - MIN),
    },
  })
}

/** Sólo la parte del job que apaga las pruebas clásicas vencidas (sin cancelar nada en Stripe). */
const vencerPruebas = () => (new SubscriptionCancellationJob() as unknown as { expireDbOnlyTrials(): Promise<void> }).expireDbOnlyTrials()
const tier = async (venueId: string) => (await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).planTier
const correosA = (venueName: string) => correo.mock.calls.filter(([, datos]) => datos.venueName === venueName)

describe('Codex b1d r5 #1 · la prueba clásica que vence con un plan local vivo (Postgres de verdad)', () => {
  it('prueba de Pro que vence con una cortesía Básico viva: planTier pasa a lo que proyecta el Básico (Gratis en las apps viejas) y no sale «Tu prueba terminó»', async () => {
    const venue = await negocio()
    await prisma.$transaction(async tx => {
      await tomarCandadosDelPlan(tx, venue.id, { esperar: true })
      await crearContratoLocal(tx, {
        venueId: venue.id,
        tipo: 'CORTESIA',
        planId: 'BASICO_2',
        ofertaNumero: OFERTA,
        featureCodes: ['LOYALTY_PROGRAM'],
        seatCap: 3,
        startsAt: new Date(Date.now() - DIA),
        endsAt: new Date(Date.now() + 30 * DIA),
      })
    })
    const prueba = await pruebaProVencida(venue.id)
    // Lo que veían las apps viejas mientras la prueba de Pro vivía.
    await prisma.venue.update({ where: { id: venue.id }, data: { planTier: 'PRO' } })

    await vencerPruebas()

    expect((await prisma.venueFeature.findUniqueOrThrow({ where: { id: prueba.id } })).active).toBe(false)
    expect(await tier(venue.id)).toBe('GRATIS')
    expect(correosA(venue.name)).toHaveLength(0)
  }, 30_000)

  it('un negocio sólo clásico (sin contratos nuevos): igual que hoy, sale el correo y planTier no se toca', async () => {
    const venue = await negocio()
    const prueba = await pruebaProVencida(venue.id)
    await prisma.venue.update({ where: { id: venue.id }, data: { planTier: 'PRO' } })

    await vencerPruebas()

    expect((await prisma.venueFeature.findUniqueOrThrow({ where: { id: prueba.id } })).active).toBe(false)
    expect(await tier(venue.id)).toBe('PRO')
    expect(correosA(venue.name)).toEqual([['duena@example.test', expect.objectContaining({ venueName: venue.name })]])
  }, 30_000)
})
