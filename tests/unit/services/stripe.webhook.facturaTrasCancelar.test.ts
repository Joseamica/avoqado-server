/**
 * hz:e0fc2249:D1 — la DUEÑA paga la factura de un plan clásico DESPUÉS de que su suscripción terminó.
 *
 * La cancelación automática (2:00) cancela en Stripe la suscripción suspendida con su factura todavía abierta y limpia el vínculo
 * de la fila. Stripe deja pagar esa factura después de cancelar. Antes, el aviso `invoice.payment_succeeded` no encontraba la fila,
 * escribía un `warn` y nada más: pagó, siguió sin plan y no había caso en la bandeja. Regla de dinero: el caso queda REGISTRADO.
 *
 * El manejador real y el `abrirCasos` real; se simulan la base y Stripe.
 */
jest.mock('@/services/dashboard/creditPack.public.service', () => ({ __esModule: true, fulfillPurchase: jest.fn() }))
jest.mock('@/services/stripe.service', () => ({
  __esModule: true,
  default: jest.fn(),
  handlePaymentFailure: jest.fn(),
  generateBillingPortalUrl: jest.fn(),
  asegurarAccesoDelPlan: jest.fn(),
  estadoDeLaSuscripcion: jest.fn(),
  suscripcionVendeElPlan: jest.fn().mockResolvedValue(true),
  entregarSuscripcionDePlan: jest.fn().mockResolvedValue(null),
  suscripcionVigente: jest.fn(),
  stripe: { invoices: { list: jest.fn() } },
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    webhookEvent: { findUnique: jest.fn(), create: jest.fn(), update: jest.fn() },
    venueFeature: { findFirst: jest.fn(), findMany: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
    staffVenue: { findMany: jest.fn() },
    venue: { findUnique: jest.fn(), findFirst: jest.fn(), update: jest.fn() },
    hybridBillingOperation: { findFirst: jest.fn().mockResolvedValue(null) },
    onboardingProgress: { findFirst: jest.fn().mockResolvedValue(null), findUnique: jest.fn(), updateMany: jest.fn() },
    moneyAnomaly: { createMany: jest.fn() },
  },
}))
jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getServer: jest.fn(() => ({})), broadcastToVenue: jest.fn() },
}))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendTrialEndingEmail: jest.fn() } }))
jest.mock('@/services/dashboard/notification.dashboard.service', () => ({ createNotification: jest.fn() }))
jest.mock('@/services/launchCampaigns/hybridLifecycle.service', () => ({ handleHybridStripeEvent: jest.fn().mockResolvedValue(false) }))
jest.mock('@/services/billing/avisosDelBasico', () => ({ avisarPlanTerminado: jest.fn(), ofertaDelBasico: jest.fn() }))
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({ __esModule: true, executeSeatReconciliation: jest.fn() }))

import Stripe from 'stripe'
import prisma from '@/utils/prismaClient'
import { suscripcionVigente, stripe } from '@/services/stripe.service'
import { handleInvoicePaymentSucceeded, handleStripeWebhookEvent, handleSubscriptionDeleted } from '@/services/stripe.webhook.service'
import { CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO } from '@/jobs/subscription-cancellation.job'

const TERMINO = 1_766_200_000 // segundos de Stripe: cuando la cancelación automática la terminó
const factura = {
  id: 'in_abierta',
  subscription: 'sub_cancelada',
  customer: 'cus_dueña',
  amount_paid: 115884,
  currency: 'mxn',
  billing_reason: 'subscription_cycle',
  status_transitions: { paid_at: TERMINO + 3600 }, // la pagó una hora después
} as unknown as Stripe.Invoice
const cancelada = {
  status: 'canceled',
  trialEnd: null,
  terminadaEn: new Date(TERMINO * 1000),
  ultimaFactura: 'in_abierta', // la renovación que la cancelación automática dejó abierta
  metadata: { venueId: 'v1' },
}

const vf = prisma.venueFeature.findFirst as jest.Mock
const venueUnico = prisma.venue.findUnique as jest.Mock
const venuePrimero = prisma.venue.findFirst as jest.Mock
const createMany = prisma.moneyAnomaly.createMany as jest.Mock
const vigente = suscripcionVigente as jest.Mock

/** El manejador espera 2 s a la fila antes de rendirse: se adelanta el reloj. */
async function correr(f: Stripe.Invoice = factura) {
  const p = handleInvoicePaymentSucceeded(f)
  p.catch(() => undefined) // un rechazo se revisa afuera; aquí sólo no debe quedar suelto mientras corre el reloj
  await jest.advanceTimersByTimeAsync(2_000)
  return p
}
const casoAbierto = () => createMany.mock.calls[0]?.[0]

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers()
  vf.mockResolvedValue(null) // la cancelación automática ya limpió el vínculo
  vigente.mockResolvedValue(cancelada)
  venueUnico.mockImplementation(({ where }: { where: { id?: string } }) => Promise.resolve(where.id === 'v1' ? { id: 'v1' } : null))
  venuePrimero.mockResolvedValue(null)
  createMany.mockResolvedValue({ count: 1 })
})
afterEach(() => jest.useRealTimers())

describe('🔴 pagó la factura de una suscripción ya terminada y no hay fila: caso en la bandeja', () => {
  it('abre UN caso con la categoría de la cancelación automática, la suscripción de llave y el monto en pesos', async () => {
    await correr()

    expect(createMany).toHaveBeenCalledTimes(1)
    const { data, skipDuplicates } = casoAbierto()
    expect(skipDuplicates).toBe(true) // otra pasada del mismo aviso (o el caso que ya abrió el trabajo) no duplica
    expect(data).toHaveLength(1)
    expect(data[0]).toMatchObject({ category: CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO, stripeEventId: 'sub_cancelada', venueId: 'v1' })
    expect(data[0].amount.toString()).toBe('1158.84')
    expect(data[0].observedState).toMatchObject({ estadoEnStripe: 'canceled', facturaId: 'in_abierta', moneda: 'mxn' })
    expect(vigente).toHaveBeenCalledWith('sub_cancelada') // el estado se lee fresco en Stripe, no del aviso
  })

  it('sin `venueId` en la metadata: el negocio sale del cliente de Stripe', async () => {
    vigente.mockResolvedValue({ ...cancelada, metadata: {} })
    venueUnico.mockImplementation(({ where }: { where: { stripeCustomerId?: string } }) =>
      Promise.resolve(where.stripeCustomerId === 'cus_dueña' ? { id: 'v2' } : null),
    )

    await correr()

    expect(casoAbierto().data[0].venueId).toBe('v2')
  })

  it('un `venueId` de la metadata que no existe no se usa: cae al cliente retirado del negocio', async () => {
    vigente.mockResolvedValue({ ...cancelada, metadata: { venueId: 'v-borrado' } })
    venuePrimero.mockImplementation(({ where }: { where: { stripeCustomerIdsAnteriores?: { has: string } } }) =>
      Promise.resolve(where.stripeCustomerIdsAnteriores?.has === 'cus_dueña' ? { id: 'v3' } : null),
    )

    await correr()

    expect(casoAbierto().data[0].venueId).toBe('v3')
  })

  it('sin forma de saber el negocio, el caso se abre igual (sin negocio) en vez de perderse', async () => {
    vigente.mockResolvedValue({ ...cancelada, metadata: {} })

    await correr()

    expect(casoAbierto().data[0]).toMatchObject({ venueId: null, stripeEventId: 'sub_cancelada' })
  })

  it('si la base no puede abrir el caso, el aviso falla (no se traga): el cron lo vuelve a correr', async () => {
    createMany.mockRejectedValue(new Error('base caída'))

    await expect(correr()).rejects.toThrow('base caída')
  })
})

describe('lo que NO es este caso no abre nada', () => {
  it('una factura sin dinero (nota de crédito que la saldó) ni consulta a Stripe', async () => {
    await correr({ ...factura, amount_paid: 0 } as Stripe.Invoice)

    expect(vigente).not.toHaveBeenCalled()
    expect(createMany).not.toHaveBeenCalled()
  })

  it.each(['active', 'trialing', 'past_due', 'incomplete'])('una suscripción `%s` (viva): lo de hoy, sin caso', async status => {
    vigente.mockResolvedValue({ ...cancelada, status, terminadaEn: null })

    await correr()

    expect(createMany).not.toHaveBeenCalled()
  })

  it('una factura que se pagó ANTES de que terminara (aviso viejo, repetido o fuera de orden): sin caso', async () => {
    await correr({ ...factura, status_transitions: { paid_at: TERMINO - 86_400 } } as unknown as Stripe.Invoice)

    expect(createMany).not.toHaveBeenCalled()
  })

  it('una suscripción de compra híbrida (su flujo lleva sus casos): sin caso', async () => {
    vigente.mockResolvedValue({ ...cancelada, metadata: { venueId: 'v1', hybridPurchaseId: 'hp_1' } })

    await correr()

    expect(createMany).not.toHaveBeenCalled()
  })
})

describe('con la fila todavía ligada (aviso antes de que el trabajo la limpie, o cancelada por otro camino)', () => {
  const filaSuspendida = {
    id: 'vf1',
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    venueId: 'v-fila',
    featureId: 'feat_pro',
    active: false,
    suspendedAt: new Date('2026-12-01T00:00:00Z'),
    paymentFailureCount: 3,
    gracePeriodEndsAt: new Date('2026-12-05T00:00:00Z'),
    stripeSubscriptionId: 'sub_cancelada',
    feature: { id: 'feat_pro', code: 'PLAN_PRO', name: 'Plan Pro' },
    venue: { id: 'v-fila', name: 'Test Venue', status: 'ACTIVE', conContratosNuevos: false },
  }

  it('🔴 no reactiva nada y abre el mismo caso, con el negocio de la fila', async () => {
    vf.mockResolvedValue(filaSuspendida)

    await correr()

    expect(prisma.venueFeature.updateMany).not.toHaveBeenCalled()
    expect(prisma.venueFeature.update).not.toHaveBeenCalled()
    expect(casoAbierto().data[0]).toMatchObject({
      category: CATEGORIA_CANCELADA_CON_PAGO_RECUPERADO,
      stripeEventId: 'sub_cancelada',
      venueId: 'v-fila',
    })
  })

  it('🔴 negocio que ya no opera (suspendido o cerrado): no reactiva y abre el caso igual (Codex r1 #1)', async () => {
    vf.mockResolvedValue({ ...filaSuspendida, venue: { ...filaSuspendida.venue, status: 'SUSPENDED' } })

    await correr()

    expect(prisma.venueFeature.updateMany).not.toHaveBeenCalled()
    expect(casoAbierto().data[0]).toMatchObject({ stripeEventId: 'sub_cancelada', venueId: 'v-fila' })
  })

  it('fila sana (la renovación de cada mes): como siempre, ni consulta a Stripe ni abre caso', async () => {
    vf.mockResolvedValue({
      ...filaSuspendida,
      active: true,
      suspendedAt: null,
      gracePeriodEndsAt: null,
      paymentFailureCount: 0,
      endDate: null,
    })

    await correr()

    expect(vigente).not.toHaveBeenCalled()
    expect(prisma.venueFeature.updateMany).not.toHaveBeenCalled()
    expect(createMany).not.toHaveBeenCalled()
  })

  it('con la suscripción viva, sigue reactivando como hoy y sin caso', async () => {
    vf.mockResolvedValue(filaSuspendida)
    vigente.mockResolvedValue({ status: 'active', trialEnd: null, items: [], itemsCompletos: true })
    ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValue({ count: 1 })

    await correr()

    expect(prisma.venueFeature.updateMany).toHaveBeenCalled()
    expect(createMany).not.toHaveBeenCalled()
  })
})

describe('el otro orden: el pago se procesó con la fila «sana» y el borrado llega después (Codex r1 #2 y r2 #1)', () => {
  const borrada = {
    id: 'sub_cancelada',
    status: 'canceled',
    ended_at: TERMINO,
    latest_invoice: 'in_abierta',
    metadata: { venueId: 'v1' },
  } as unknown as Stripe.Subscription
  const lista = stripe.invoices.list as jest.Mock
  // Lo que devuelve el SDK: se recorre con `for await` (todas las páginas).
  const pagadasEnStripe = (data: unknown[]) => ({
    async *[Symbol.asyncIterator]() {
      yield* data
    },
  })
  const pagadaAntes = { ...factura, id: 'in_del_mes', status: 'paid', status_transitions: { paid_at: TERMINO - 86_400 } }

  beforeEach(() => {
    ;(prisma.venueFeature.findMany as jest.Mock).mockResolvedValue([
      { id: 'vf1', venueId: 'v-fila', feature: { code: 'PLAN_PRO' }, venue: { conContratosNuevos: false } },
    ])
    ;(prisma.venueFeature.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
  })

  it('🔴 al aplicar el borrado, una factura pagada DESPUÉS de terminar abre el caso, con el negocio de la fila', async () => {
    lista.mockReturnValue(pagadasEnStripe([{ ...factura, status: 'paid' }, pagadaAntes]))

    await handleSubscriptionDeleted(borrada)

    expect(lista).toHaveBeenCalledWith({ subscription: 'sub_cancelada', status: 'paid', limit: 100 })
    expect(prisma.venueFeature.updateMany).toHaveBeenCalled() // el borrado sigue apagando la fila
    expect(createMany).toHaveBeenCalledTimes(1) // la del mes (pagada antes) no
    expect(casoAbierto().data[0]).toMatchObject({ stripeEventId: 'sub_cancelada', venueId: 'v-fila' })
  })

  it('🔴 una factura ANTERIOR a la última, pagada después de terminar, también abre el suyo (Codex r2 #1)', async () => {
    lista.mockReturnValue(pagadasEnStripe([{ ...factura, id: 'in_vieja', status: 'paid' }]))

    await handleSubscriptionDeleted(borrada)

    expect(casoAbierto().data[0]).toMatchObject({ stripeEventId: 'sub_cancelada:in_vieja', venueId: 'v-fila' })
  })

  it('🔴 la factura vieja detrás de más de 100 pagadas también abre el suyo: se recorren todas las páginas (Codex r3 #1)', async () => {
    const cien = Array.from({ length: 100 }, (_, i) => ({ ...pagadaAntes, id: `in_mes_${i}` }))
    lista.mockReturnValue(pagadasEnStripe([...cien, { ...factura, id: 'in_vieja', status: 'paid' }]))

    await handleSubscriptionDeleted(borrada)

    expect(createMany).toHaveBeenCalledTimes(1)
    expect(casoAbierto().data[0]).toMatchObject({ stripeEventId: 'sub_cancelada:in_vieja' })
  })

  it('🔴 devuelta toda con nota de crédito antes del borrado: sin caso; devuelta en parte: caso por lo que sigue cobrado (hz:e5b93316:D1)', async () => {
    lista.mockReturnValue(
      pagadasEnStripe([
        { ...factura, id: 'in_devuelta', status: 'paid', post_payment_credit_notes_amount: 115884 },
        { ...factura, id: 'in_en_parte', status: 'paid', post_payment_credit_notes_amount: 15884 },
      ]),
    )

    await handleSubscriptionDeleted(borrada)

    expect(createMany).toHaveBeenCalledTimes(1)
    expect(casoAbierto().data[0]).toMatchObject({ stripeEventId: 'sub_cancelada:in_en_parte' })
    expect(casoAbierto().data[0].amount.toString()).toBe('1000')
  })

  it('sólo facturas pagadas antes de terminar (cancelar tras pagar el mes, o la cancelación automática con la suya abierta): sin caso', async () => {
    lista.mockReturnValue(pagadasEnStripe([pagadaAntes]))

    await handleSubscriptionDeleted(borrada)

    expect(vigente).not.toHaveBeenCalled()
    expect(createMany).not.toHaveBeenCalled()
  })

  it('un borrado sin ninguna factura: ni pregunta a Stripe', async () => {
    await handleSubscriptionDeleted({ ...borrada, latest_invoice: null } as unknown as Stripe.Subscription)

    expect(lista).not.toHaveBeenCalled()
    expect(createMany).not.toHaveBeenCalled()
  })
})

describe('la llave: la de la suscripción para su ÚLTIMA factura (la del job); una anterior lleva la suya (Codex r1 #3 y r2 #2)', () => {
  it('la última factura usa la llave de la suscripción: la misma que el caso de la cancelación automática, no se duplica', async () => {
    await correr()

    expect(casoAbierto().data[0].stripeEventId).toBe('sub_cancelada')
  })

  it('🔴 una factura anterior lleva `suscripción:factura`: no le gana la llave al caso que sólo el job puede abrir', async () => {
    await correr({ ...factura, id: 'in_vieja' } as Stripe.Invoice)

    expect(casoAbierto().data[0]).toMatchObject({ stripeEventId: 'sub_cancelada:in_vieja', venueId: 'v1' })
    expect(casoAbierto().data[0].amount.toString()).toBe('1158.84')
  })
})

describe('por el aviso completo: si el caso no se pudo abrir, queda FAILED para el reintento', () => {
  it('🔴 marca el aviso FAILED y lo deja para `stripe-webhook-reconciliation`', async () => {
    ;(prisma.webhookEvent.create as jest.Mock).mockResolvedValue({ id: 'wh_1' })
    createMany.mockRejectedValue(new Error('base caída'))
    const evento = { id: 'evt_1', type: 'invoice.payment_succeeded', created: TERMINO + 3601, data: { object: factura } }

    const p = handleStripeWebhookEvent(evento as unknown as Stripe.Event)
    const resultado = expect(p).rejects.toThrow('base caída')
    await jest.advanceTimersByTimeAsync(2_000)
    await resultado

    expect(prisma.webhookEvent.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'wh_1' }, data: expect.objectContaining({ status: 'FAILED' }) }),
    )
  })
})
