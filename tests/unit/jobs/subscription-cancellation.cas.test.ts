/**
 * R0 del rediseño de la compra (Codex, 21-sep-2026): el job de cancelación escribía por `id` LO QUE LEYÓ,
 * sin comprobar que la fila siguiera igual. Dos ventanas reales:
 *
 * - Rama de suspendidas: cancela `sub_vieja` en Stripe y luego limpia el vínculo por `id`. Si entre las dos
 *   se ligó una recompra (`sub_nueva`), borraba el vínculo NUEVO: la suscripción recién pagada quedaba sin
 *   representación local.
 * - Rama de trials locales: lee un trial vencido sin Stripe y lo desactiva por `id`. Si entre las dos una
 *   compra lo convirtió en pagado, le apagaba el acceso recién comprado (y le mandaba «tu prueba terminó»).
 */
const mockSubCancel = jest.fn()
const mockSubRetrieve = jest.fn()
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({ subscriptions: { retrieve: mockSubRetrieve, cancel: mockSubCancel } })))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))
const mockTrialEmail = jest.fn().mockResolvedValue(true)
const mockCanceledEmail = jest.fn().mockResolvedValue(true)
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: {
    sendTrialExpiredEmail: (...a: unknown[]) => mockTrialEmail(...a),
    sendSubscriptionCanceledEmail: (...a: unknown[]) => mockCanceledEmail(...a),
  },
}))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: jest.fn() }))
const mockAnular = jest.fn().mockResolvedValue(undefined)
jest.mock('@/services/stripe.service', () => ({
  __esModule: true,
  estadoDeLaSuscripcion: jest.fn().mockResolvedValue('unpaid'),
  anularLoQueQuedoSinPagar: (...a: unknown[]) => mockAnular(...a),
}))
jest.mock('@/services/access/planNotification.service', () => ({
  resolvePlanNotificationTarget: jest.fn().mockResolvedValue({ email: 'dueno@cafe.mx', locale: 'es' }),
}))

// B4 Task 2: la versión del editor que rige (nula = sin versión). Lo demás de planOffer, real.
const mockVersionQueCobra = jest.fn().mockResolvedValue(null)
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  versionQueCobra: (...a: unknown[]) => mockVersionQueCobra(...a),
}))

// hz:e0fc2249:D2: el tope de usuarios de Gratis lo aplica el job con el mismo ajuste que el aviso de borrado de Stripe.
const mockAjusteDelTope = jest.fn().mockResolvedValue(undefined)
jest.mock('@/services/stripe.webhook.service', () => ({ runSeatReconciliation: (...a: unknown[]) => mockAjusteDelTope(...a) }))

// hz:e0fc2249:D3: el barrido del tope tras un plan local terminado llama directo al recorte de siempre.
const mockRecorte = jest.fn().mockResolvedValue({ apagados: 0, espera: null })
const mockRevision = jest.fn().mockResolvedValue({ revisados: 0, resueltos: 0, esperando: 0, fallidos: 0 })
jest.mock('@/services/planesLibres/vigilante.service', () => ({
  ...jest.requireActual('@/services/planesLibres/vigilante.service'),
  recortarTrasPlanClasico: (...a: unknown[]) => mockRecorte(...a),
  revisarEquiposPendientes: (...a: unknown[]) => mockRevision(...a),
}))

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO, SubscriptionCancellationJob } from '@/jobs/subscription-cancellation.job'

const venue = { id: 'v1', name: 'Cafe', organization: { id: 'o1', email: 'o@b.c' } }
const suspendida = {
  id: 'vf1',
  venueId: 'v1',
  stripeSubscriptionId: 'sub_vieja',
  active: false,
  suspendedAt: new Date('2026-09-01T00:00:00Z'),
  gracePeriodEndsAt: new Date('2026-09-02T00:00:00Z'),
  feature: { id: 'f1', code: 'INVENTORY_TRACKING', name: 'Inventario' },
  venue,
}
const trialVencido = {
  id: 'vf2',
  venueId: 'v1',
  stripeSubscriptionId: null,
  active: true,
  endDate: new Date('2026-09-10T00:00:00Z'),
  feature: { id: 'f2', code: 'LOYALTY_PROGRAM', name: 'Lealtad' },
  venue,
}

const updateMany = () => prisma.venueFeature.updateMany as jest.Mock
const casos = () => prisma.moneyAnomaly.createMany as jest.Mock

beforeEach(() => {
  jest.clearAllMocks()
  mockAjusteDelTope.mockReset().mockResolvedValue(undefined)
  mockRecorte.mockReset().mockResolvedValue({ apagados: 0, espera: null })
  mockRevision.mockReset().mockResolvedValue({ revisados: 0, resueltos: 0, esperando: 0, fallidos: 0 })
  mockSubCancel.mockReset()
  mockSubRetrieve.mockReset()
  ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) =>
    args?.where?.suspendedAt ? [suspendida] : args?.where?.stripeSubscriptionId === null ? [trialVencido] : [],
  )
  ;(prisma.venueFeature.update as jest.Mock).mockResolvedValue({})
  updateMany().mockResolvedValue({ count: 1 })
  casos().mockResolvedValue({ count: 1 })
})

describe('R0 · el job de cancelación escribe sólo si la fila sigue siendo la que procesó', () => {
  it('🔴 tras cancelar, limpia el vínculo SÓLO si sigue apuntando a la suscripción cancelada', async () => {
    await new SubscriptionCancellationJob().runNow()

    expect(mockSubCancel).toHaveBeenCalledWith('sub_vieja', expect.anything())
    expect(updateMany()).toHaveBeenCalledWith(
      expect.objectContaining({
        // Codex b1d r9 #2: también la misma suspensión que se leyó (si el pago se recuperó, la fila ya no está suspendida).
        where: { id: 'vf1', stripeSubscriptionId: 'sub_vieja', active: false, suspendedAt: suspendida.suspendedAt },
        data: expect.objectContaining({ stripeSubscriptionId: null }),
      }),
    )
    // Nunca por id a secas: ése es el que borraba el vínculo nuevo.
    expect(prisma.venueFeature.update).not.toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'vf1' } }))
  })

  it('🔴 un trial vencido se apaga SÓLO si sigue siendo trial local vencido', async () => {
    await new SubscriptionCancellationJob().runNow()

    expect(updateMany()).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: 'vf2', stripeSubscriptionId: null, active: true, endDate: expect.anything() }),
        data: { active: false },
      }),
    )
  })

  it('🔴 si mientras tanto se compró (el CAS no encontró la fila), NO avisa «tu prueba terminó»', async () => {
    updateMany().mockResolvedValue({ count: 0 })

    await new SubscriptionCancellationJob().runNow()

    expect(mockTrialEmail).not.toHaveBeenCalled()
  })

  it('🔴 si el vínculo cambió (recompra), NO avisa «tu suscripción se canceló» al negocio que acaba de pagar', async () => {
    ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) => (args?.where?.suspendedAt ? [suspendida] : []))
    updateMany().mockResolvedValue({ count: 0 })

    await new SubscriptionCancellationJob().runNow()

    expect(mockSubCancel).toHaveBeenCalledWith('sub_vieja', expect.anything())
    expect(mockCanceledEmail).not.toHaveBeenCalled()
    // Una recompra no es un cobro recuperado: no abre caso de dinero.
    expect(casos()).not.toHaveBeenCalled()
  })
})

/** Lo que contesta Stripe al cancelar, con su última factura expandida (ola 10). */
const segundos = (iso: string) => Math.floor(new Date(iso).getTime() / 1000)
const canceladaCon = (sub: string, factura: { status: string; paidAt?: string }) => ({
  id: sub,
  status: 'canceled',
  latest_invoice: {
    id: `in_${sub}`,
    status: factura.status,
    amount_paid: factura.status === 'paid' ? 99_950 : 0,
    currency: 'mxn',
    status_transitions: { paid_at: factura.paidAt ? segundos(factura.paidAt) : null },
  },
})
const soloSuspendida = () =>
  (prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) => (args?.where?.suspendedAt ? [suspendida] : []))

describe('Codex b1d r10 #1 · el caso de dinero lo decide la evidencia de Stripe, no la fila', () => {
  it('🔴 la cancelación pide la última factura expandida', async () => {
    await new SubscriptionCancellationJob().runNow()
    expect(mockSubCancel).toHaveBeenCalledWith('sub_vieja', { prorate: false, expand: ['latest_invoice'] })
  })

  it('🔴 última factura PAGADA después de la suspensión leída: un caso con su importe, aunque la fila ya esté apagada', async () => {
    soloSuspendida()
    updateMany().mockResolvedValue({ count: 0 }) // el aviso de borrado de Stripe ya la apagó: la limpieza no la encuentra
    mockSubCancel.mockResolvedValueOnce(canceladaCon('sub_vieja', { status: 'paid', paidAt: '2026-12-18T08:00:00Z' }))
    const logger = (await import('@/config/logger')).default

    await new SubscriptionCancellationJob().runNow()

    expect(mockCanceledEmail).not.toHaveBeenCalled()
    expect(prisma.venueFeature.findUnique).not.toHaveBeenCalled() // la fila ya no decide el caso
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('pago se recuperó'),
      expect.objectContaining({
        venueFeatureId: 'vf1',
        subscriptionId: 'sub_vieja',
        estadoEnStripe: 'canceled',
        facturaId: 'in_sub_vieja',
      }),
    )
    expect(casos()).toHaveBeenCalledTimes(1)
    expect(casos()).toHaveBeenCalledWith({
      data: [
        {
          category: CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO,
          stripeEventId: 'sub_vieja',
          venueId: 'v1',
          amount: new Prisma.Decimal('999.5'),
          expectedState: {
            subscriptionId: 'sub_vieja',
            venueFeatureId: 'vf1',
            featureCode: 'INVENTORY_TRACKING',
            esperado: 'suscripción activa tras pagar',
          },
          observedState: {
            estadoEnStripe: 'canceled',
            facturaId: 'in_sub_vieja',
            facturaPagadaEn: '2026-12-18T08:00:00.000Z',
            moneda: 'mxn',
          },
          reservationId: null,
        },
      ],
      skipDuplicates: true,
    })
    expect(CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO).toBe('SUBSCRIPTION_CANCELED_AFTER_PAYMENT_RECOVERED')
  })

  it('🔴 pagada y la fila sigue suspendida (el aviso aún no llega): el caso se abre igual y la fila se limpia como hoy', async () => {
    soloSuspendida()
    mockSubCancel.mockResolvedValueOnce(canceladaCon('sub_vieja', { status: 'paid', paidAt: '2026-12-18T08:00:00Z' }))

    await new SubscriptionCancellationJob().runNow()

    expect(casos()).toHaveBeenCalledTimes(1)
    expect(updateMany()).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'vf1' }) }))
  })

  it('última factura sin pagar, o pagada antes de la suspensión: ningún caso', async () => {
    soloSuspendida()
    updateMany().mockResolvedValue({ count: 0 })
    mockSubCancel.mockResolvedValueOnce(canceladaCon('sub_vieja', { status: 'open' }))
    await new SubscriptionCancellationJob().runNow()

    mockSubCancel.mockResolvedValueOnce(canceladaCon('sub_vieja', { status: 'paid', paidAt: '2026-08-20T08:00:00Z' }))
    await new SubscriptionCancellationJob().runNow()

    expect(casos()).not.toHaveBeenCalled()
  })

  it('🔴 si la base no deja abrir el caso, se grita y el job sigue con las demás filas', async () => {
    const otra = { ...suspendida, id: 'vf9', stripeSubscriptionId: 'sub_otra' }
    ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) =>
      args?.where?.suspendedAt ? [suspendida, otra] : [],
    )
    updateMany().mockImplementation(async (args: any) => ({ count: args.where.id === 'vf1' ? 0 : 1 }))
    mockSubCancel.mockImplementation(async (sub: string) =>
      canceladaCon(sub, sub === 'sub_vieja' ? { status: 'paid', paidAt: '2026-12-18T08:00:00Z' } : { status: 'open' }),
    )
    casos().mockRejectedValueOnce(new Error('la base no contesta'))
    const logger = (await import('@/config/logger')).default

    await new SubscriptionCancellationJob().runNow()

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('No se pudo abrir el caso de dinero'),
      expect.objectContaining({ venueFeatureId: 'vf1', subscriptionId: 'sub_vieja', error: 'la base no contesta' }),
    )
    // La otra fila sí se limpia y su negocio recibe el correo.
    expect(mockSubCancel).toHaveBeenCalledWith('sub_otra', expect.anything())
    expect(updateMany()).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: 'vf9' }) }))
    expect(mockCanceledEmail).toHaveBeenCalledTimes(1)
  })
})

/**
 * D1 (hz:e5b93316:D1): la respuesta de la cancelación se pierde. Medido en Stripe TEST el 19-dic: el SDK reintenta solo el DELETE tras un
 * corte y, si el primero sí canceló, el segundo contesta 404 «No such subscription». Sin releer, el caso del pago recuperado se perdía y la
 * fila quedaba dando ese 404 cada noche.
 */
describe('D1 · respuesta perdida de la cancelación: el caso lo abre la relectura de Stripe', () => {
  const noExiste = () =>
    Object.assign(new Error("No such subscription: 'sub_vieja'"), {
      type: 'StripeInvalidRequestError',
      statusCode: 404,
      code: 'resource_missing',
    })
  const pagadaTrasSuspender = () => canceladaCon('sub_vieja', { status: 'paid', paidAt: '2026-12-18T08:00:00Z' })
  const limpiezaDeVf1 = () => updateMany().mock.calls.filter(([args]: any[]) => args?.where?.id === 'vf1')
  const estadoFresco = async () => (await import('@/services/stripe.service')).estadoDeLaSuscripcion as jest.Mock

  it('🔴 la cancelación truena (404 tras el reintento del SDK) y Stripe dice cancelada: caso, limpieza y correo como con respuesta', async () => {
    soloSuspendida()
    mockSubCancel.mockRejectedValueOnce(noExiste())
    mockSubRetrieve.mockResolvedValueOnce(pagadaTrasSuspender())

    await new SubscriptionCancellationJob().runNow()

    expect(mockSubRetrieve).toHaveBeenCalledWith('sub_vieja', { expand: ['latest_invoice'] })
    expect(casos()).toHaveBeenCalledTimes(1)
    expect(casos().mock.calls[0][0].data[0]).toEqual(
      expect.objectContaining({ category: CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO, stripeEventId: 'sub_vieja', venueId: 'v1' }),
    )
    expect(limpiezaDeVf1()).toHaveLength(1)
    expect(mockCanceledEmail).toHaveBeenCalledTimes(1)
  })

  it('la cancelación truena y la relectura NO dice cancelada: no toca nada (la fila queda para la noche siguiente)', async () => {
    soloSuspendida()
    mockSubCancel.mockRejectedValueOnce(new Error('socket hang up'))
    mockSubRetrieve.mockResolvedValueOnce({ id: 'sub_vieja', status: 'unpaid', latest_invoice: null })
    const logger = (await import('@/config/logger')).default

    await new SubscriptionCancellationJob().runNow()

    expect(casos()).not.toHaveBeenCalled()
    expect(limpiezaDeVf1()).toHaveLength(0)
    expect(mockCanceledEmail).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to cancel subscription'),
      expect.objectContaining({ error: 'socket hang up' }),
    )
  })

  it('la cancelación truena y la relectura también: no toca nada y el error que se grita es el de la cancelación', async () => {
    soloSuspendida()
    mockSubCancel.mockRejectedValueOnce(new Error('socket hang up'))
    mockSubRetrieve.mockRejectedValueOnce(new Error('ETIMEDOUT'))
    const logger = (await import('@/config/logger')).default

    await new SubscriptionCancellationJob().runNow()

    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('no se pudo releer'),
      expect.objectContaining({ subscriptionId: 'sub_vieja', errorDeLaRelectura: 'ETIMEDOUT' }),
    )
    expect(casos()).not.toHaveBeenCalled()
    expect(limpiezaDeVf1()).toHaveLength(0)
    expect(mockCanceledEmail).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Failed to cancel subscription'),
      expect.objectContaining({ error: 'socket hang up' }),
    )
  })

  it('🔴 noche siguiente: Stripe ya la tenía cancelada → no se vuelve a cancelar; se relee, caso, limpieza y SIN correo', async () => {
    soloSuspendida()
    ;(await estadoFresco()).mockResolvedValueOnce('canceled')
    mockSubRetrieve.mockResolvedValueOnce(pagadaTrasSuspender())

    await new SubscriptionCancellationJob().runNow()

    expect(mockSubCancel).not.toHaveBeenCalled()
    expect(mockSubRetrieve).toHaveBeenCalledWith('sub_vieja', { expand: ['latest_invoice'] })
    expect(casos()).toHaveBeenCalledTimes(1)
    expect(limpiezaDeVf1()).toHaveLength(1)
    // Ya estaba cancelada antes de esta noche (una pasada que perdió la respuesta, o Stripe por su cuenta): el correo no sale atrasado.
    expect(mockCanceledEmail).not.toHaveBeenCalled()
  })

  it('ya cancelada y su última factura sin pagar: sólo se limpia la fila (sin caso ni correo), y deja de tronar cada noche', async () => {
    soloSuspendida()
    ;(await estadoFresco()).mockResolvedValueOnce('canceled')
    mockSubRetrieve.mockResolvedValueOnce(canceladaCon('sub_vieja', { status: 'open' }))
    const logger = (await import('@/config/logger')).default

    await new SubscriptionCancellationJob().runNow()

    expect(casos()).not.toHaveBeenCalled()
    expect(limpiezaDeVf1()).toHaveLength(1)
    expect(mockCanceledEmail).not.toHaveBeenCalled()
    expect(logger.error).not.toHaveBeenCalledWith(expect.stringContaining('Failed to cancel subscription'), expect.anything())
  })

  it('Codex D1 r1 #3: factura «pagada» sin dinero (una nota de crédito la saldó): ningún caso; la fila sí se limpia', async () => {
    soloSuspendida()
    ;(await estadoFresco()).mockResolvedValueOnce('canceled')
    const condonada = pagadaTrasSuspender()
    condonada.latest_invoice.amount_paid = 0
    mockSubRetrieve.mockResolvedValueOnce(condonada)

    await new SubscriptionCancellationJob().runNow()

    expect(casos()).not.toHaveBeenCalled()
    expect(limpiezaDeVf1()).toHaveLength(1)
  })

  it('Codex D1 código r1 #3: pagada y devuelta toda con nota de crédito: ningún caso; devuelta en parte: caso por lo que sigue cobrado', async () => {
    soloSuspendida()
    const devuelta = pagadaTrasSuspender() as any
    devuelta.latest_invoice.post_payment_credit_notes_amount = 99_950
    mockSubCancel.mockResolvedValueOnce(devuelta)
    await new SubscriptionCancellationJob().runNow()
    expect(casos()).not.toHaveBeenCalled()

    const enParte = pagadaTrasSuspender() as any
    enParte.latest_invoice.post_payment_credit_notes_amount = 49_950
    mockSubCancel.mockResolvedValueOnce(enParte)
    await new SubscriptionCancellationJob().runNow()
    expect(casos()).toHaveBeenCalledTimes(1)
    expect(casos().mock.calls[0][0].data[0].amount).toEqual(new Prisma.Decimal(500))
  })

  it('Codex D1 r1 #1: un corte de conexión de la base al abrir el caso (las 2:00, cuando arrancan todos los trabajos) se reintenta', async () => {
    soloSuspendida()
    mockSubCancel.mockResolvedValueOnce(pagadaTrasSuspender())
    casos().mockRejectedValueOnce(Object.assign(new Error("Can't reach database server"), { code: 'P1001' }))

    await new SubscriptionCancellationJob().runNow()

    expect(casos()).toHaveBeenCalledTimes(2)
    expect(limpiezaDeVf1()).toHaveLength(1)
  })

  it('🔴 si la base no deja abrir el caso, la fila NO se limpia ni sale el correo: la noche siguiente lo vuelve a intentar', async () => {
    soloSuspendida()
    mockSubCancel.mockResolvedValueOnce(pagadaTrasSuspender())
    casos().mockRejectedValueOnce(new Error('la base no contesta'))

    await new SubscriptionCancellationJob().runNow()

    expect(limpiezaDeVf1()).toHaveLength(0)
    expect(mockCanceledEmail).not.toHaveBeenCalled()

    // La noche siguiente: Stripe ya la tiene cancelada y la base contesta.
    ;(await estadoFresco()).mockResolvedValueOnce('canceled')
    mockSubRetrieve.mockResolvedValueOnce(pagadaTrasSuspender())
    await new SubscriptionCancellationJob().runNow()

    expect(casos()).toHaveBeenCalledTimes(2)
    expect(limpiezaDeVf1()).toHaveLength(1)
    expect(mockCanceledEmail).not.toHaveBeenCalled()
  })
})

describe('B4 · el correo de «tu suscripción se canceló» dice el plan con el nombre del editor', () => {
  const comoPlan = (code: 'PLAN_PRO', name: string) => ({ ...suspendida, feature: { id: 'f9', code, name } })
  const conPlan = () =>
    (prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) =>
      args?.where?.suspendedAt ? [comoPlan('PLAN_PRO', 'Plan Avoqado Pro')] : [],
    )
  afterEach(() => mockVersionQueCobra.mockResolvedValue(null))

  it('con la v2 «Plus»: «Plan Avoqado Plus»', async () => {
    mockVersionQueCobra.mockResolvedValue({
      definition: { FREE: { displayName: 'Gratis' }, PRO: { displayName: 'Plus' }, PREMIUM: { displayName: 'Premium' } },
    })
    conPlan()
    await new SubscriptionCancellationJob().runNow()
    expect(mockCanceledEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ featureName: 'Plan Avoqado Plus' }))
  })

  it('M6: el correo de «tu prueba terminó» de un plan también lleva «Plan Avoqado Plus»; sin versión, el de hoy', async () => {
    mockVersionQueCobra.mockResolvedValue({
      definition: { FREE: { displayName: 'Gratis' }, PRO: { displayName: 'Plus' }, PREMIUM: { displayName: 'Premium' } },
    })
    ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) =>
      args?.where?.stripeSubscriptionId === null
        ? [{ ...trialVencido, feature: { id: 'f8', code: 'PLAN_PRO', name: 'Plan Avoqado Pro' } }]
        : [],
    )
    await new SubscriptionCancellationJob().runNow()
    expect(mockTrialEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ featureName: 'Plan Avoqado Plus' }))
    mockTrialEmail.mockClear()
    mockVersionQueCobra.mockResolvedValue(null)
    await new SubscriptionCancellationJob().runNow()
    expect(mockTrialEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ featureName: 'Plan Avoqado Pro' }))
  })

  it('sin versión: el Feature.name de hoy; y una función que no es plan nunca cambia', async () => {
    conPlan()
    await new SubscriptionCancellationJob().runNow()
    expect(mockCanceledEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ featureName: 'Plan Avoqado Pro' }))
    mockCanceledEmail.mockClear()
    mockVersionQueCobra.mockResolvedValue({
      definition: { FREE: { displayName: 'Gratis' }, PRO: { displayName: 'Plus' }, PREMIUM: { displayName: 'Premium' } },
    })
    ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) => (args?.where?.suspendedAt ? [suspendida] : []))
    await new SubscriptionCancellationJob().runNow()
    expect(mockCanceledEmail).toHaveBeenCalledWith('dueno@cafe.mx', expect.objectContaining({ featureName: 'Inventario' }))
  })
})

describe('hz:e0fc2249:D2 · al cancelar un plan, el job aplica el tope de usuarios de Gratis antes de limpiar la fila', () => {
  const planPro = { ...suspendida, id: 'vfp', feature: { id: 'fp', code: 'PLAN_PRO', name: 'Plan Avoqado Pro' } }
  const soloElPlan = (fila: typeof planPro = planPro) =>
    (prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) => (args?.where?.suspendedAt ? [fila] : []))
  const limpiezaDe = (id: string) => updateMany().mock.calls.filter(([args]: any[]) => args?.where?.id === id)
  const estadoFresco = async () => (await import('@/services/stripe.service')).estadoDeLaSuscripcion as jest.Mock
  const corteDeConexion = () => Object.assign(new Error("Can't reach database server"), { code: 'P1001' })

  it('🔴 cancela un Pro: ajusta el tope del negocio (con su suscripción) ANTES de limpiar la fila, y manda el correo', async () => {
    soloElPlan()

    await new SubscriptionCancellationJob().runNow()

    expect(mockAjusteDelTope).toHaveBeenCalledTimes(1)
    expect(mockAjusteDelTope).toHaveBeenCalledWith('v1', 'sub_vieja')
    expect(limpiezaDe('vfp')).toHaveLength(1)
    const limpieza = updateMany().mock.invocationCallOrder[updateMany().mock.calls.findIndex(([a]: any[]) => a?.where?.id === 'vfp')]
    expect(mockAjusteDelTope.mock.invocationCallOrder[0]).toBeLessThan(limpieza)
    expect(mockCanceledEmail).toHaveBeenCalledTimes(1)
  })

  it('también un Premium', async () => {
    soloElPlan({ ...planPro, feature: { id: 'fq', code: 'PLAN_PREMIUM' as 'PLAN_PRO', name: 'Plan Avoqado Premium' } })

    await new SubscriptionCancellationJob().runNow()

    expect(mockAjusteDelTope).toHaveBeenCalledWith('v1', 'sub_vieja')
  })

  it('una función suelta que no es plan (Inventario) no toca el tope', async () => {
    soloSuspendida()

    await new SubscriptionCancellationJob().runNow()

    expect(mockAjusteDelTope).not.toHaveBeenCalled()
    expect(limpiezaDe('vf1')).toHaveLength(1)
  })

  it('🔴 si el ajuste falla, la fila NO se limpia ni sale el correo (la noche siguiente se repite) y el job sigue con las demás', async () => {
    ;(prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) =>
      args?.where?.suspendedAt ? [planPro, suspendida] : [],
    )
    mockAjusteDelTope.mockRejectedValueOnce(new Error('la selección pendiente no se pudo leer'))
    const logger = (await import('@/config/logger')).default

    await new SubscriptionCancellationJob().runNow()

    expect(limpiezaDe('vfp')).toHaveLength(0)
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('tope de usuarios'),
      expect.objectContaining({ venueFeatureId: 'vfp', venueId: 'v1', subscriptionId: 'sub_vieja' }),
    )
    // La otra fila (Inventario) sí se procesa: un correo, el suyo.
    expect(limpiezaDe('vf1')).toHaveLength(1)
    expect(mockCanceledEmail).toHaveBeenCalledTimes(1)
  })

  it('🔴 noche siguiente (Stripe ya la tenía cancelada): se ajusta el tope, se limpia y SIN correo atrasado', async () => {
    soloElPlan()
    ;(await estadoFresco()).mockResolvedValueOnce('canceled')
    mockSubRetrieve.mockResolvedValueOnce(canceladaCon('sub_vieja', { status: 'open' }))

    await new SubscriptionCancellationJob().runNow()

    expect(mockSubCancel).not.toHaveBeenCalled()
    expect(mockAjusteDelTope).toHaveBeenCalledWith('v1', 'sub_vieja')
    expect(limpiezaDe('vfp')).toHaveLength(1)
    expect(mockCanceledEmail).not.toHaveBeenCalled()
  })

  it('un corte de conexión de la base en el ajuste se reintenta', async () => {
    soloElPlan()
    mockAjusteDelTope.mockRejectedValueOnce(corteDeConexion())

    await new SubscriptionCancellationJob().runNow()

    expect(mockAjusteDelTope).toHaveBeenCalledTimes(2)
    expect(limpiezaDe('vfp')).toHaveLength(1)
  }, 15_000)

  it('si la base no deja abrir el caso de dinero, tampoco se ajusta (la fila entera queda para la noche siguiente)', async () => {
    soloElPlan()
    mockSubCancel.mockResolvedValueOnce(canceladaCon('sub_vieja', { status: 'paid', paidAt: '2026-12-18T08:00:00Z' }))
    casos().mockRejectedValue(new Error('la base no contesta'))

    await new SubscriptionCancellationJob().runNow()

    expect(mockAjusteDelTope).not.toHaveBeenCalled()
    expect(limpiezaDe('vfp')).toHaveLength(0)
  })

  it('la cancelación truena y la relectura no dice cancelada: no se ajusta nada', async () => {
    soloElPlan()
    mockSubCancel.mockRejectedValueOnce(new Error('socket hang up'))
    mockSubRetrieve.mockResolvedValueOnce({ id: 'sub_vieja', status: 'unpaid', latest_invoice: null })

    await new SubscriptionCancellationJob().runNow()

    expect(mockAjusteDelTope).not.toHaveBeenCalled()
    expect(limpiezaDe('vfp')).toHaveLength(0)
  })
})

describe('hz:e0fc2249:D3 · una prueba de plan sin Stripe que vence (la que dio Soporte) recorta al equipo al tope de Gratis', () => {
  const pruebaDePlan = { ...trialVencido, feature: { id: 'f8', code: 'PLAN_PRO', name: 'Plan Avoqado Pro' } }
  const conVencidas = (filas: unknown[]) =>
    (prisma.venueFeature.findMany as jest.Mock).mockImplementation(async (args: any) =>
      args?.where?.stripeSubscriptionId === null && !args?.where?.updatedAt ? filas : [],
    )

  it('🔴 apaga la fila JUNTO con la marca «falta revisar el equipo», y recorta después, antes del correo', async () => {
    conVencidas([pruebaDePlan])

    await new SubscriptionCancellationJob().runNow()

    expect(prisma.venue.update).toHaveBeenCalledWith({ where: { id: 'v1' }, data: { revisarEquipoDesde: expect.any(Date) } })
    expect(mockRecorte.mock.calls).toEqual([['v1']])
    const apagado = updateMany().mock.invocationCallOrder[updateMany().mock.calls.findIndex(([a]: any[]) => a?.data?.active === false)]
    const marcado = (prisma.venue.update as jest.Mock).mock.invocationCallOrder[0]
    expect(apagado).toBeLessThan(marcado)
    expect(marcado).toBeLessThan(mockRecorte.mock.invocationCallOrder[0])
    expect(mockRecorte.mock.invocationCallOrder[0]).toBeLessThan(mockTrialEmail.mock.invocationCallOrder[0])
  })

  it('una prueba de otra función (no un plan) no toca al equipo ni deja marca', async () => {
    conVencidas([trialVencido])

    await new SubscriptionCancellationJob().runNow()

    expect(mockRecorte).not.toHaveBeenCalled()
    expect(prisma.venue.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { revisarEquipoDesde: expect.anything() } }))
  })

  it('si el recorte falla, se registra y el correo sale igual', async () => {
    conVencidas([pruebaDePlan])
    mockRecorte.mockRejectedValueOnce(new Error('la base no contesta'))
    const logger = (await import('@/config/logger')).default

    await new SubscriptionCancellationJob().runNow()

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('tope de usuarios'), expect.objectContaining({ venueId: 'v1' }))
    expect(mockTrialEmail).toHaveBeenCalled()
  })

  it('si la fila cambió desde la lectura (¿se compró?), no recorta', async () => {
    conVencidas([pruebaDePlan])
    updateMany().mockResolvedValue({ count: 0 })

    await new SubscriptionCancellationJob().runNow()

    expect(mockRecorte).not.toHaveBeenCalled()
  })

  // La red: la revisión de las 2:00 repasa cada marca hasta resolverla (vigilante.service.test.ts prueba qué hace con cada una).
  it('🔴 la revisión de los equipos pendientes corre cada noche, después de vencer las pruebas', async () => {
    conVencidas([pruebaDePlan])

    await new SubscriptionCancellationJob().runNow()

    expect(mockRevision).toHaveBeenCalledTimes(1)
    expect(mockRecorte.mock.invocationCallOrder[0]).toBeLessThan(mockRevision.mock.invocationCallOrder[0])
  })

  it('si la revisión truena, se registra y el job termina', async () => {
    mockRevision.mockRejectedValueOnce(new Error('la base no contesta'))
    const logger = (await import('@/config/logger')).default

    await new SubscriptionCancellationJob().runNow()

    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('equipos pendientes'), expect.anything())
  })
})

// 21-dic-2026: Stripe hace el 4.º intento a las ~3 semanas; con la gracia vencida hacía más de 7 días, suspendía y cancelaba la misma noche.
it('🔴 sólo cancela lo que lleva 7 días suspendido, además de 7 desde que venció la gracia', async () => {
  ;(prisma.venueFeature.findMany as jest.Mock).mockReset().mockResolvedValue([])
  await new SubscriptionCancellationJob().runNow()
  const { where } = (prisma.venueFeature.findMany as jest.Mock).mock.calls.map(([q]) => q).find(q => q?.where?.suspendedAt)
  const hace7dias = Date.now() - 7 * 86_400_000
  expect(Math.abs(where.suspendedAt.lt.getTime() - hace7dias)).toBeLessThan(5000)
  expect(where.gracePeriodEndsAt.lt).toEqual(where.suspendedAt.lt)
})

describe('lo que quedó sin pagar se anula al cancelar (Codex cobranza r1 #1)', () => {
  beforeEach(() => {
    ;(prisma.venueFeature.findMany as jest.Mock)
      .mockReset()
      .mockImplementation(async (args: any) => (args?.where?.suspendedAt ? [suspendida] : []))
    mockSubCancel.mockReset().mockResolvedValue({ id: 'sub_vieja', status: 'canceled', latest_invoice: null })
    updateMany().mockReset().mockResolvedValue({ count: 1 })
    mockCanceledEmail.mockClear()
    mockAnular.mockReset().mockResolvedValue(undefined)
  })

  it('🔴 después de cancelar, nunca antes (anularla con la suscripción viva la dejaba al corriente sin pagar)', async () => {
    await new SubscriptionCancellationJob().runNow()
    expect(mockAnular).toHaveBeenCalledWith('sub_vieja')
    expect(mockSubCancel.mock.invocationCallOrder[0]).toBeLessThan(mockAnular.mock.invocationCallOrder[0])
  })

  it('si Stripe no la deja anular, la fila se queda ligada y sin correo: la noche siguiente se repite', async () => {
    mockAnular.mockRejectedValue(new Error('Stripe 503'))
    await new SubscriptionCancellationJob().runNow()
    expect(updateMany()).not.toHaveBeenCalled()
    expect(mockCanceledEmail).not.toHaveBeenCalled()
  })
})

// Medido en Stripe de prueba (24-dic): `canceled_at` conserva la hora en que ELLA la canceló; si la cancela este job, es igual a `ended_at`.
describe('hz:126035cb:D25 · quien ya la había cancelado no recibe «cancelada… por problemas de pago»', () => {
  const FIN = 1798156088
  beforeEach(() => {
    ;(prisma.venueFeature.findMany as jest.Mock)
      .mockReset()
      .mockImplementation(async (args: any) => (args?.where?.suspendedAt ? [suspendida] : []))
    updateMany().mockReset().mockResolvedValue({ count: 1 })
    mockCanceledEmail.mockClear()
    mockAnular.mockReset().mockResolvedValue(undefined)
  })

  it.each([
    ['🔴 la canceló ella hace 10 días → se limpia sin correo', FIN - 10 * 86_400, 0],
    ['no la había cancelado → le llega, como hoy', FIN, 1],
  ])('%s', async (_caso, canceled_at, correos) => {
    mockSubCancel.mockReset().mockResolvedValue({ id: 'sub_vieja', status: 'canceled', canceled_at, ended_at: FIN, latest_invoice: null })
    await new SubscriptionCancellationJob().runNow()
    expect(updateMany()).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ stripeSubscriptionId: null }) }))
    expect(mockCanceledEmail).toHaveBeenCalledTimes(correos)
  })
})
