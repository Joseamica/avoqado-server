// Codex b1d r9 #2, contra Postgres de verdad: el job de cancelación lee una fila suspendida hace 14+ días, pregunta a Stripe y la
// cancela. Si entre la lectura y la limpieza el pago se recuperó (el aviso de Stripe la volvió a activar), la limpieza ya no encuentra la
// suspensión que leyó: no se toca la fila ni sale «tu suscripción se canceló». En un negocio con contratos nuevos, la limpieza normal va
// por `escribirElClasico` (candados del plan + recálculo del tier). Un negocio sólo clásico, como hoy. Sólo se simulan Stripe (la
// consulta fresca y la cancelación) y el envío del correo.
// 🔴 `cancelExpiredStripeSubscriptions` recorre TODA la base: a las suscripciones que no son de este archivo la consulta fresca les dice
// «active» y el job las salta sin tocarlas. Sólo corre en la base desechable de la nube (avq-verify / el CI).
import prisma from '@/utils/prismaClient'
import { CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO, SubscriptionCancellationJob } from '@/jobs/subscription-cancellation.job'
import emailService from '@/services/email.service'
import { crearContratoLocal, terminarContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

/** Por suscripción: lo que pasa en el mundo mientras Stripe la cancela (el pago se recupera), o nada. */
const mockAlCancelar = new Map<string, () => Promise<void>>()
/** Ola 10: las suscripciones cuya última factura Stripe da por PAGADA al cancelarlas (la evidencia de un pago recuperado). */
const mockPagadas = new Set<string>()
const mockCancel = jest.fn(async (sub: string, _params?: unknown) => {
  const hook = mockAlCancelar.get(sub)
  if (!hook) throw new Error(`suscripción ajena a la prueba: ${sub}`)
  await hook()
  const pagada = mockPagadas.has(sub)
  return {
    id: sub,
    status: 'canceled',
    latest_invoice: {
      id: `in_${sub}`,
      status: pagada ? 'paid' : 'open',
      amount_paid: pagada ? 99_900 : 0,
      currency: 'mxn',
      status_transitions: { paid_at: pagada ? Math.floor(Date.now() / 1000) : null },
    },
  }
})
const mockAnular = jest.fn()
// Perezoso: varios módulos crean su cliente de Stripe al importarse.
jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    subscriptions: { retrieve: jest.fn(), cancel: (...a: [string, unknown]) => mockCancel(...a) },
    // Al cancelar, el job anula lo que quedó sin pagar: la última factura de la suscripción, si sigue abierta.
    invoices: {
      list: ({ subscription, status }: { subscription: string; status: string }) => ({
        async *[Symbol.asyncIterator]() {
          if (status === 'open' && !mockPagadas.has(subscription)) yield { id: `in_${subscription}` }
        },
      }),
      voidInvoice: (...a: unknown[]) => mockAnular(...a),
    },
  })),
)
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  // La consulta fresca: las de este archivo siguen sin pagar; cualquier otra, al corriente (el job no la toca).
  estadoDeLaSuscripcion: async (sub: string) => (mockAlCancelar.has(sub) ? 'past_due' : 'active'),
}))

const stamp = `${Date.now()}${process.pid}`
const DIA = 86_400_000
const OFERTA = 800_000 + ((Date.now() + 23_000) % 90_000)
let n = 0
const unico = (p: string) => `${p}-r9c${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], oferta: '', features: [] as string[], pro: '' }
let correo: jest.SpyInstance

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'r9c-test' },
  })
  ids.oferta = v.id
  if (!(await prisma.feature.findUnique({ where: { code: 'PLAN_PRO' } }))) {
    const f = await prisma.feature.create({ data: { code: 'PLAN_PRO', name: 'PLAN_PRO', category: 'OPERATIONS', monthlyPrice: 999 } })
    ids.features.push(f.id)
  }
  ids.pro = (await prisma.feature.findUniqueOrThrow({ where: { code: 'PLAN_PRO' } })).id
})

beforeEach(() => {
  correo = jest.spyOn(emailService, 'sendSubscriptionCanceledEmail').mockResolvedValue(true)
})

afterEach(() => {
  correo.mockRestore()
  mockAnular.mockClear()
  mockAlCancelar.clear()
  mockPagadas.clear()
})

afterAll(async () => {
  const deEstos = { venueId: { in: ids.venues } }
  await prisma.moneyAnomaly.deleteMany({ where: deEstos })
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

/** Un negocio con su Pro clásico suspendido hace 20 días (gracia vencida hace 10). Con la marca: una cortesía local ya terminada. */
async function negocioSuspendido(o: { conMarca: boolean }) {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, planTier: 'PRO' } })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  if (o.conMarca) {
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
  }
  const sub = unico('sub')
  const fila = await prisma.venueFeature.create({
    data: {
      venueId: venue.id,
      featureId: ids.pro,
      active: false,
      monthlyPrice: 999,
      startDate: new Date(Date.now() - 60 * DIA),
      stripeSubscriptionId: sub,
      suspendedAt: new Date(Date.now() - 20 * DIA),
      gracePeriodEndsAt: new Date(Date.now() - 10 * DIA),
    },
  })
  return { venueId: venue.id, sub, filaId: fila.id }
}

/**
 * Lo que haría el aviso de Stripe de un pago recuperado: la fila activa otra vez (y, con la marca, el tier recalculado). Y Stripe da su
 * última factura por pagada. Con `yBorrada`, además llega el aviso de borrado que manda nuestra propia cancelación y la apaga
 * (`handleSubscriptionDeleted` sólo escribe `active: false`).
 */
const recuperar =
  (filaId: string, venueId: string, conMarca: boolean, o: { yBorrada?: boolean } = {}) =>
  async () => {
    const fila = await prisma.venueFeature.update({
      where: { id: filaId },
      data: { active: true, suspendedAt: null, gracePeriodEndsAt: null },
    })
    mockPagadas.add(fila.stripeSubscriptionId as string)
    if (conMarca) await prisma.venue.update({ where: { id: venueId }, data: { planTier: 'PRO' } })
    if (o.yBorrada) await prisma.venueFeature.update({ where: { id: filaId }, data: { active: false } })
  }

const cancelarVencidas = () =>
  (new SubscriptionCancellationJob() as unknown as { cancelExpiredStripeSubscriptions(): Promise<void> }).cancelExpiredStripeSubscriptions()
const fila = (id: string) => prisma.venueFeature.findUniqueOrThrow({ where: { id } })
const tier = async (venueId: string) => (await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).planTier
/** Los casos de dinero de este negocio con la categoría de la ola 9b. */
const casosDe = (venueId: string) =>
  prisma.moneyAnomaly.findMany({ where: { venueId, category: CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO }, take: 5 })
/** Vuelve a dejarla como la leyó el job (suspendida hace 20 días, con la misma suscripción): otra pasada la vuelve a tomar. */
const resuspender = (filaId: string) =>
  prisma.venueFeature.update({
    where: { id: filaId },
    data: { active: false, suspendedAt: new Date(Date.now() - 20 * DIA), gracePeriodEndsAt: new Date(Date.now() - 10 * DIA) },
  })

describe('Codex b1d r9 #2 · el pago se recupera entre la lectura y la limpieza', () => {
  it('sólo clásico: la fila sigue activa con su suscripción y no sale el correo', async () => {
    const s = await negocioSuspendido({ conMarca: false })
    mockAlCancelar.set(s.sub, recuperar(s.filaId, s.venueId, false))

    await cancelarVencidas()

    expect(mockCancel).toHaveBeenCalledWith(s.sub, { prorate: false, expand: ['latest_invoice'] })
    expect(await fila(s.filaId)).toMatchObject({ active: true, stripeSubscriptionId: s.sub, suspendedAt: null })
    expect(correo).not.toHaveBeenCalled()
    // Ola 9b/10: el cobro recuperado que se canceló abre UN caso de dinero (lo decide la factura pagada que devuelve Stripe), con la
    // suscripción como llave, el importe pagado en pesos, Avoqado y plazo.
    const [caso, ...otros] = await casosDe(s.venueId)
    expect(otros).toHaveLength(0)
    expect(caso).toMatchObject({ stripeEventId: s.sub, owner: 'Avoqado', resolvedAt: null })
    expect(caso.amount?.toString()).toBe('999')
    expect(caso.dueAt).not.toBeNull()
    expect(caso.expectedState).toMatchObject({ subscriptionId: s.sub, venueFeatureId: s.filaId, featureCode: 'PLAN_PRO' })
    expect(caso.observedState).toMatchObject({ estadoEnStripe: 'canceled', facturaId: `in_${s.sub}`, moneda: 'mxn' })
  })

  it('r10 #1: pagada y el aviso de borrado ya apagó la fila: igual UN caso, sin limpieza ni correo', async () => {
    const s = await negocioSuspendido({ conMarca: false })
    mockAlCancelar.set(s.sub, recuperar(s.filaId, s.venueId, false, { yBorrada: true }))

    await cancelarVencidas()

    expect(await fila(s.filaId)).toMatchObject({ active: false, stripeSubscriptionId: s.sub, suspendedAt: null })
    expect(correo).not.toHaveBeenCalled()
    expect(await casosDe(s.venueId)).toEqual([expect.objectContaining({ stripeEventId: s.sub })])
  })

  it('otra pasada sobre la misma suscripción no duplica el caso', async () => {
    const s = await negocioSuspendido({ conMarca: false })
    mockAlCancelar.set(s.sub, recuperar(s.filaId, s.venueId, false))
    await cancelarVencidas()
    await resuspender(s.filaId)

    await cancelarVencidas()

    expect(mockCancel.mock.calls.filter(([sub]) => sub === s.sub)).toHaveLength(2)
    expect(await casosDe(s.venueId)).toHaveLength(1)
  })

  it('con la marca: la fila sigue activa, el tier queda PRO y no sale el correo', async () => {
    const s = await negocioSuspendido({ conMarca: true })
    mockAlCancelar.set(s.sub, recuperar(s.filaId, s.venueId, true))

    await cancelarVencidas()

    expect(await fila(s.filaId)).toMatchObject({ active: true, stripeSubscriptionId: s.sub })
    expect(await tier(s.venueId)).toBe('PRO')
    expect(correo).not.toHaveBeenCalled()
    // La rama del caso no depende de la marca.
    expect(await casosDe(s.venueId)).toEqual([expect.objectContaining({ stripeEventId: s.sub })])
  })

  it('con la marca y el aviso de borrado ya llegó: también UN caso', async () => {
    const s = await negocioSuspendido({ conMarca: true })
    mockAlCancelar.set(s.sub, recuperar(s.filaId, s.venueId, true, { yBorrada: true }))

    await cancelarVencidas()

    expect(correo).not.toHaveBeenCalled()
    expect(await casosDe(s.venueId)).toHaveLength(1)
  })
})

describe('sin recuperación, como hoy', () => {
  it('con la marca: la limpieza va bajo los candados del plan, recalcula el tier y sale el correo', async () => {
    const s = await negocioSuspendido({ conMarca: true })
    await prisma.venue.update({ where: { id: s.venueId }, data: { planTier: 'PRO' } }) // una copia vieja
    mockAlCancelar.set(s.sub, async () => {})

    await cancelarVencidas()

    expect(await fila(s.filaId)).toMatchObject({ active: false, stripeSubscriptionId: null })
    expect(await tier(s.venueId)).toBe('GRATIS')
    expect(correo).toHaveBeenCalledTimes(1)
    expect(await casosDe(s.venueId)).toHaveLength(0) // su última factura sigue sin pagar: no hay caso
  })

  it('sólo clásico: limpia el vínculo, manda el correo y no toca el tier', async () => {
    const s = await negocioSuspendido({ conMarca: false })
    mockAlCancelar.set(s.sub, async () => {})

    await cancelarVencidas()

    expect(await fila(s.filaId)).toMatchObject({ active: false, stripeSubscriptionId: null })
    expect(await tier(s.venueId)).toBe('PRO')
    expect(correo).toHaveBeenCalledTimes(1)
    expect(await casosDe(s.venueId)).toHaveLength(0)
  })
})
