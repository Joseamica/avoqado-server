// Codex b1d r5 #1: la prueba CLÁSICA de un plan (sólo en la base, sin Stripe) vence mientras sigue viva una cortesía local. El job de
// cancelación la apaga como siempre y, en un negocio con contratos nuevos, recalcula `Venue.planTier` bajo los candados del plan: queda lo
// que proyecta la cortesía para las apps viejas, y no sale «Tu prueba terminó» (el acceso sigue). Un negocio sólo clásico queda como hoy:
// el correo sale y el tier no se toca. Contra Postgres de verdad; sólo se simulan la oferta vigente, la destinataria y el envío del correo.
// Ola 6 (Codex b1d r6 #1, #2): el CAS que la apaga y el tier van en UNA transacción, bajo los candados y con un reloj leído después de
// tomarlos: si la transacción falla no se apaga nada (la siguiente pasada lo repite y el correo sale entonces), y una cortesía que empezó
// mientras el job esperaba su turno ya cuenta en el tier.
// 🔴 `expireDbOnlyTrials` recorre TODA la base: apaga cualquier prueba clásica vencida que encuentre, no sólo las de este archivo. Sólo
// corre en la base desechable de la nube (avq-verify / el CI), nunca contra una base compartida.
import prisma from '@/utils/prismaClient'
import { SubscriptionCancellationJob } from '@/jobs/subscription-cancellation.job'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { ofertaVigente } from '@/services/billing/planOffer'
import emailService from '@/services/email.service'
import * as contratoLocal from '@/services/planesLibres/contratoLocal.service'
import { crearContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { tomarCandadosDelPlan } from '@/services/planesLibres/planQueManda'
import { barrerNegocio } from '@/services/planesLibres/barrido.service'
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
const activa = async (id: string) => (await prisma.venueFeature.findUniqueOrThrow({ where: { id } })).active
const espera = (ms: number) => new Promise(r => setTimeout(r, ms))

/** Retiene el candado de obligaciones del negocio en OTRA conexión (otro escritor del plan a media transacción) mientras corre `fn`. */
async function conCandadoRetenido<T>(venueId: string, ms: number, fn: () => Promise<T>): Promise<T> {
  let tomado!: () => void
  const yaTomado = new Promise<void>(r => (tomado = r))
  const retenedor = prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`stripe-obligaciones:${venueId}`}))::text`
      tomado()
      await espera(ms)
    },
    { timeout: 30_000 },
  )
  await yaTomado
  const [r] = await Promise.all([fn(), retenedor])
  return r
}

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

  it('(Codex b1d r6 #2) una cortesía Premium que empieza mientras el job espera el turno del negocio ya cuenta: tier PREMIUM y sin «Tu prueba terminó»', async () => {
    const venue = await negocio()
    const inicio = new Date(Date.now() + 1500)
    await prisma.$transaction(async tx => {
      await tomarCandadosDelPlan(tx, venue.id, { esperar: true })
      await crearContratoLocal(tx, {
        venueId: venue.id,
        tipo: 'CORTESIA',
        planId: 'PREMIUM',
        ofertaNumero: OFERTA,
        featureCodes: [...REPARTO_V1.PREMIUM],
        seatCap: null,
        startsAt: inicio,
        endsAt: new Date(inicio.getTime() + 30 * DIA),
      })
    })
    const prueba = await pruebaProVencida(venue.id)
    await prisma.venue.update({ where: { id: venue.id }, data: { planTier: 'PRO' } })

    // El job arranca antes del inicio de la cortesía y llega al negocio después (otro escritor tenía sus candados).
    await conCandadoRetenido(venue.id, inicio.getTime() - Date.now() + 1000, vencerPruebas)

    expect(await activa(prueba.id)).toBe(false)
    expect(await tier(venue.id)).toBe('PREMIUM')
    expect(correosA(venue.name)).toHaveLength(0)
  }, 30_000)

  it('(Codex b1d r6 #1) si la transacción del tier falla, la prueba sigue ACTIVA y sin correo; la siguiente pasada la apaga y el correo sale entonces', async () => {
    const venue = await negocio()
    await prisma.venue.update({ where: { id: venue.id }, data: { conContratosNuevos: true, planTier: 'PRO' } })
    const prueba = await pruebaProVencida(venue.id)
    const real = contratoLocal.sincronizarTierDelNegocio
    const falla = jest.spyOn(contratoLocal, 'sincronizarTierDelNegocio').mockImplementation(async (tx, venueId, ahora, o) => {
      if (venueId === venue.id) throw new Error('se cayó la conexión')
      return real(tx, venueId, ahora, o)
    })

    // En un `finally`: si una aserción falla antes, el espía no se cuela a la siguiente prueba (re-revisión de la ola 6).
    try {
      await vencerPruebas()

      expect(await activa(prueba.id)).toBe(true)
      expect(await tier(venue.id)).toBe('PRO')
      expect(correosA(venue.name)).toHaveLength(0)
    } finally {
      falla.mockRestore()
    }
    await vencerPruebas()

    expect(await activa(prueba.id)).toBe(false)
    expect(await tier(venue.id)).toBe('GRATIS')
    expect(correosA(venue.name)).toHaveLength(1)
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

// Ola 11 (Codex b1d r11 #2): con un plan local vivo cuya versión no se puede leer, la sincronización del tier lanza: no se apaga la prueba,
// no se escribe el tier y no sale «Tu prueba terminó» (la siguiente pasada lo repite).
describe('ola 11 · la prueba clásica que vence con un plan local que no se puede leer', () => {
  it('la prueba sigue ACTIVA, el tier no cambia y no sale el correo', async () => {
    const venue = await negocio()
    await prisma.contratoLocal.create({
      data: {
        venueId: venue.id,
        tipo: 'CORTESIA',
        planId: 'PREMIUM',
        ofertaNumero: 2_000_000_000 - 4 - (Number(stamp.slice(-6)) % 1_000_000),
        featureCodes: [...REPARTO_V1.PREMIUM],
        seatCap: null,
        startsAt: new Date(Date.now() - DIA),
        endsAt: new Date(Date.now() + 30 * DIA),
        inicioProcesadoEn: new Date(),
      },
    })
    await prisma.venue.update({ where: { id: venue.id }, data: { conContratosNuevos: true, planTier: 'PRO' } })
    const prueba = await pruebaProVencida(venue.id)

    await vencerPruebas()

    expect(await activa(prueba.id)).toBe(true)
    expect(await tier(venue.id)).toBe('PRO')
    expect(correosA(venue.name)).toHaveLength(0)
  }, 30_000)
})

// Ola 15 (Codex b1d r15 #1): la prueba de Pro terminó mientras una cortesía local seguía en su gracia. Los dos avisos de pérdida («Tu negocio
// pasó a Gratis» del barrido y «Tu prueba terminó» de este job) anuncian lo mismo: en cualquier orden sale uno solo. Fechas reales: la prueba
// venció hace 1 min y el barrido corre con su propio reloj.
describe('ola 15 · el correo de prueba terminada no repite el «pasó a Gratis»', () => {
  const avisosDePasoAGratis = (venueId: string) => prisma.avisoDelPlan.count({ where: { venueId, tipo: 'PASO_A_GRATIS' } })
  /** Negocio marcado con la prueba de Pro vencida y, si `graciaHasta`, una cortesía Premium cuya gracia termina ahí. */
  async function conPruebaYCortesia(graciaHasta?: (finDeLaPrueba: number) => number) {
    const venue = await negocio()
    await prisma.venue.update({ where: { id: venue.id }, data: { conContratosNuevos: true, planTier: 'PRO' } })
    const prueba = await pruebaProVencida(venue.id)
    const finDeLaPrueba = (prueba.endDate as Date).getTime()
    const finDeGracia = graciaHasta ? graciaHasta(finDeLaPrueba) : null
    if (finDeGracia !== null)
      await prisma.contratoLocal.create({
        data: {
          venueId: venue.id,
          tipo: 'CORTESIA',
          planId: 'PREMIUM',
          ofertaNumero: OFERTA,
          featureCodes: [...REPARTO_V1.PREMIUM],
          seatCap: null,
          startsAt: new Date(finDeGracia - 33 * DIA),
          endsAt: new Date(finDeGracia - 3 * DIA),
          inicioProcesadoEn: new Date(),
        },
      })
    return { venue, prueba, finDeLaPrueba, finDeGracia }
  }

  it('(a) primero el corte y luego este job: sólo «Tu negocio pasó a Gratis»; la prueba se apaga igual', async () => {
    // La gracia de la cortesía terminó 30 s después que la prueba (hace ~30 s).
    const { venue, prueba } = await conPruebaYCortesia(f => f + 30_000)

    expect(await barrerNegocio(venue.id, new Date())).toBe('A_GRATIS')
    await vencerPruebas()

    expect(await activa(prueba.id)).toBe(false)
    expect(await tier(venue.id)).toBe('GRATIS')
    expect({ pasoAGratis: await avisosDePasoAGratis(venue.id), pruebaTermino: correosA(venue.name).length }).toEqual({
      pasoAGratis: 1,
      pruebaTermino: 0,
    })
  }, 30_000)

  it('(b) primero este job con la cortesía en su gracia: sin «Tu prueba terminó»; el corte de después manda el «pasó a Gratis»', async () => {
    // La gracia de la cortesía termina dentro de ~1 min.
    const { venue, prueba, finDeGracia } = await conPruebaYCortesia(f => f + 2 * MIN)

    await vencerPruebas()
    expect(await activa(prueba.id)).toBe(false)
    expect(correosA(venue.name)).toHaveLength(0)

    expect(await barrerNegocio(venue.id, new Date((finDeGracia as number) + 1000))).toBe('A_GRATIS')
    await vencerPruebas()

    expect({ pasoAGratis: await avisosDePasoAGratis(venue.id), pruebaTermino: correosA(venue.name).length }).toEqual({
      pasoAGratis: 1,
      pruebaTermino: 0,
    })
  }, 30_000)

  it('(c) la prueba sola, en un negocio marcado y sin contrato local: «Tu prueba terminó», como hoy', async () => {
    const { venue } = await conPruebaYCortesia()

    await vencerPruebas()

    expect({ pasoAGratis: await avisosDePasoAGratis(venue.id), pruebaTermino: correosA(venue.name).length }).toEqual({
      pasoAGratis: 0,
      pruebaTermino: 1,
    })
  }, 30_000)

  it('(d) un «pasó a Gratis» de un corte ANTERIOR al fin de la prueba no la calla: «Tu prueba terminó» sale', async () => {
    const { venue, finDeLaPrueba } = await conPruebaYCortesia()
    await prisma.avisoDelPlan.create({
      data: {
        venueId: venue.id,
        tipo: 'PASO_A_GRATIS',
        paraFecha: new Date('2026-01-01T00:00:00.000Z'),
        estado: 'ENVIADO',
        createdAt: new Date(finDeLaPrueba - 1),
      },
    })

    await vencerPruebas()

    expect(correosA(venue.name)).toHaveLength(1)
  }, 30_000)

  it('(e) (r16 #2) un «pasó a Gratis» de después del fin que FALLÓ (nunca llegó) no la calla: «Tu prueba terminó» sale', async () => {
    const { venue, finDeLaPrueba } = await conPruebaYCortesia()
    await prisma.avisoDelPlan.create({
      data: {
        venueId: venue.id,
        tipo: 'PASO_A_GRATIS',
        paraFecha: new Date('2026-01-02T00:00:00.000Z'),
        estado: 'FALLIDO',
        intentos: 5,
        createdAt: new Date(finDeLaPrueba + 1),
      },
    })

    await vencerPruebas()

    expect(correosA(venue.name)).toHaveLength(1)
  }, 30_000)
})
