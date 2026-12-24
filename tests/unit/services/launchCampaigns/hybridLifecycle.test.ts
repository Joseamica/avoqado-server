import { prismaMock } from '../../../__helpers__/setup'
const retrieveSub = jest.fn(),
  retrieveInvoice = jest.fn(),
  cancelSub = jest.fn(),
  voidInvoice = jest.fn(),
  listSubs = jest.fn()
const deliver = jest.fn(),
  provision = jest.fn()
const invoicePayments = jest.fn(),
  chargeRetrieve = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    subscriptions: {
      retrieve: (...args: unknown[]) => retrieveSub(...args),
      cancel: (...args: unknown[]) => cancelSub(...args),
      list: (...args: unknown[]) => listSubs(...args),
    },
    invoices: { retrieve: (...args: unknown[]) => retrieveInvoice(...args), voidInvoice: (...args: unknown[]) => voidInvoice(...args) },
    invoicePayments: { list: (...args: unknown[]) => invoicePayments(...args) },
    charges: { retrieve: (...args: unknown[]) => chargeRetrieve(...args) },
  },
  STRIPE_DENTRO_DEL_CANDADO: {},
}))
// El apunte se prueba con la base en `planesLibres/entregaV2.integration`: estas compras no traen ninguno.
jest.mock('@/services/launchCampaigns/hybridDelivery.service', () => ({
  reconcileHybridInvoice: (...args: unknown[]) => deliver(...args),
  vencerSuApunte: () => async () => {},
}))
jest.mock('@/services/launchCampaigns/hybridProvision.service', () => ({
  provisionHybridPurchase: (...args: unknown[]) => provision(...args),
}))
const endLapsed = jest.fn()
// Ola r5, seguimiento: terminar contratos bajo una compra cerrada es sólo de planes libres (prendido) y de contratos v2.
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
jest.mock('@/services/launchCampaigns/hybridSeats', () => ({ endLapsedHybridContracts: (...args: unknown[]) => endLapsed(...args) }))
const mockAvisar = jest.fn()
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({
  avisarRenovacionFallida: (...args: unknown[]) => mockAvisar(...args),
}))
import logger from '@/config/logger'
import {
  cancelHybridPurchase,
  reconcileHybridPurchase,
  handleHybridStripeEvent,
  reconcileHybridBatch,
} from '@/services/launchCampaigns/hybridLifecycle.service'
const purchase = {
  id: 'purchase',
  venueId: 'venue',
  quotedById: 'staff',
  status: 'ACCEPTED',
  stripeCustomerId: 'cus',
  stripeSubscriptionId: null,
  initialInvoiceId: null,
}
beforeEach(() => {
  mockListos = false
  prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock))
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.hybridPurchase.findUnique.mockResolvedValue(purchase)
  prismaMock.hybridPurchase.findUniqueOrThrow.mockResolvedValue(purchase)
  prismaMock.hybridBillingOperation.findUnique.mockResolvedValue(null)
  prismaMock.hybridRedemption.findMany.mockResolvedValue([{ id: 'redemption', campaignId: 'campaign' }])
  prismaMock.hybridCampaign.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.hybridBillingOperation.upsert.mockImplementation(async ({ create: data }: any) => ({
    id: data.step,
    ...data,
    createdAt: new Date(),
    providerId: null,
  }))
  retrieveSub.mockReset()
  retrieveInvoice.mockReset()
  cancelSub.mockReset()
  voidInvoice.mockReset()
  deliver.mockReset()
  provision.mockReset()
  invoicePayments.mockReset()
  chargeRetrieve.mockReset()
  endLapsed.mockReset().mockResolvedValue(0)
  mockAvisar.mockReset().mockResolvedValue(true)
  // Ola r13 (B): las pruebas de antes corren con un negocio con la marca (con contratos v2 posibles); las nuevas la quitan.
  prismaMock.venue.findFirst.mockResolvedValue({ id: 'venue_con_marca' })
})
/** Ola r13 (C): una compra v2 se reconoce por su cotización (sus líneas traen `planId`); de ahí copia su contrato el `planId`. */
const COTIZACION_V2 = { lines: [{ kind: 'PLAN', planId: 'BASICO_2' }] }
describe('safe purchase recovery and abandonment', () => {
  it('after reconciling a completed purchase, ends contracts whose cancellation took effect', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({
      ...purchase,
      status: 'COMPLETED',
      stripeSubscriptionId: 'sub',
      initialInvoiceId: 'in_first',
    })
    retrieveSub.mockResolvedValue({ latest_invoice: 'in_renewal' })
    const order: string[] = []
    deliver.mockImplementation(async () => {
      order.push('deliver')
      return { status: 'ACTIVE' }
    })
    endLapsed.mockImplementation(async () => {
      order.push('lapsed')
      return 1
    })
    await reconcileHybridPurchase('venue', 'purchase')
    expect(endLapsed).toHaveBeenCalledWith('venue', 'purchase')
    expect(order).toEqual(['deliver', 'lapsed'])
  })

  // hz:126035cb:D19 (juicio r1 #1): sin el candado de sus cobros (`$queryRaw` vacío), retomar la baja falla.
  it.each([
    ['de funciones aparte: se anota y la entrega sigue', { lines: [{ kind: 'FEATURES' }] }, true],
    ['de un plan nuevo: frena la entrega, como siempre', COTIZACION_V2, false],
  ])('una baja a medias que no se pudo retomar, %s', async (_caso, quote, entrega) => {
    const completa = { ...purchase, quote, status: 'COMPLETED', stripeSubscriptionId: 'sub', initialInvoiceId: 'in_first' }
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(completa)
    prismaMock.hybridBillingOperation.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ step: 'SCHEDULE_CANCEL_CREATE:contrato:1' })
    retrieveSub.mockResolvedValue({ latest_invoice: 'in_renewal' })
    deliver.mockResolvedValue({ status: 'COMPLETED' })
    ;(logger.warn as jest.Mock).mockClear()
    const vuelta = reconcileHybridPurchase('venue', 'purchase')
    if (!entrega) {
      await expect(vuelta).rejects.toMatchObject({ code: 'HYBRID_CONTRACT_STALE' })
      return expect(deliver).not.toHaveBeenCalled()
    }
    await expect(vuelta).resolves.toEqual({ status: 'COMPLETED', issue: 'HYBRID_CONTRACT_STALE' })
    expect(deliver).toHaveBeenCalledWith('venue', 'purchase', 'in_renewal')
    expect(logger.warn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ venueId: 'venue', purchaseId: 'purchase', contractId: 'contrato' }),
    )
  })

  it('🔴 (ola r5, C) una compra cancelada o vencida con contratos v2 vivos (el cruce con aprovisionar): los termina, sin tocar la compra', async () => {
    mockListos = true
    for (const status of ['CANCELLED', 'EXPIRED']) {
      prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...purchase, status, quote: COTIZACION_V2 })
      prismaMock.hybridContract.updateMany.mockReset().mockResolvedValue({ count: 1 })
      await expect(reconcileHybridPurchase('venue', 'purchase')).resolves.toEqual({ status })
      // Sólo los v2 (`planId`): un contrato v1 bajo una compra cerrada se queda como en develop.
      expect(prismaMock.hybridContract.updateMany).toHaveBeenCalledWith({
        where: { purchaseId: 'purchase', venueId: 'venue', endedAt: null, planId: { not: null } },
        data: { endedAt: expect.any(Date) },
      })
      // Ola r6 (L): el cierre correctivo deja su rastro en la bitácora.
      expect(prismaMock.activityLog.create).toHaveBeenLastCalledWith({
        data: expect.objectContaining({
          venueId: 'venue',
          action: 'HYBRID_CONTRACT_ENDED_UNDER_CLOSED_PURCHASE',
          entity: 'HybridPurchase',
          entityId: 'purchase',
          data: { contratos: 1, estadoDeLaCompra: status },
        }),
      })
      expect(provision).not.toHaveBeenCalled()
      expect(prismaMock.hybridPurchase.update).not.toHaveBeenCalled()
    }
  })

  it('(ola r6, L) sin contratos vivos que terminar no escribe en la bitácora', async () => {
    mockListos = true
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...purchase, status: 'CANCELLED', quote: COTIZACION_V2 })
    prismaMock.hybridContract.updateMany.mockReset().mockResolvedValue({ count: 0 })
    prismaMock.activityLog.create.mockClear()
    await reconcileHybridPurchase('venue', 'purchase')
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  // Ola r9 (B, Codex r7 #2): lo decide el contrato v2, no el interruptor. Apagado, termina sólo los v2 (`planId`); sin ninguno (como
  // develop) no cambia nada ni escribe en la bitácora.
  it('(ola r9, B) con el interruptor apagado, una compra cerrada termina sus contratos v2 vivos; sin contratos v2, como develop', async () => {
    for (const status of ['CANCELLED', 'EXPIRED']) {
      prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...purchase, status, quote: COTIZACION_V2 })
      prismaMock.hybridContract.updateMany.mockReset().mockResolvedValue({ count: 1 })
      prismaMock.activityLog.create.mockClear()
      await expect(reconcileHybridPurchase('venue', 'purchase')).resolves.toEqual({ status })
      expect(prismaMock.hybridContract.updateMany).toHaveBeenCalledWith({
        where: { purchaseId: 'purchase', venueId: 'venue', endedAt: null, planId: { not: null } },
        data: { endedAt: expect.any(Date) },
      })
      expect(prismaMock.activityLog.create).toHaveBeenCalledTimes(1)
      prismaMock.hybridContract.updateMany.mockReset().mockResolvedValue({ count: 0 })
      prismaMock.activityLog.create.mockClear()
      await expect(reconcileHybridPurchase('venue', 'purchase')).resolves.toEqual({ status })
      expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
    }
    expect(provision).not.toHaveBeenCalled()
  })

  // Ola r13 (C, coherencia r11 #3): en develop, «Retomar» una compra cancelada o vencida contestaba su estado sin abrir nada. Una compra
  // clásica (ninguna línea de su cotización trae `planId`, de donde su contrato lo copiaría) vuelve a contestar así: sin transacción.
  it('🔴 (ola r13, C) «Retomar» una compra CLÁSICA cancelada o vencida contesta al momento: ni transacción ni consulta nueva', async () => {
    for (const status of ['CANCELLED', 'EXPIRED'])
      for (const quote of [{ lines: [{ kind: 'FEATURES', planTier: null, featureCodes: ['CFDI'] }] }, { lines: [] }, null]) {
        prismaMock.hybridPurchase.findUnique.mockClear().mockResolvedValue({ ...purchase, status, quote })
        prismaMock.$transaction.mockClear()
        prismaMock.hybridContract.updateMany.mockClear()
        await expect(reconcileHybridPurchase('venue', 'purchase')).resolves.toEqual({ status })
        expect(prismaMock.hybridPurchase.findUnique).toHaveBeenCalledTimes(1) // la misma lectura de develop
        expect(prismaMock.$transaction).not.toHaveBeenCalled()
        expect(prismaMock.hybridContract.updateMany).not.toHaveBeenCalled()
      }
    expect(provision).not.toHaveBeenCalled()
  })

  it('a purchase still being paid never ends contracts', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...purchase, status: 'PAYMENT_PENDING', initialInvoiceId: 'in_first' })
    deliver.mockResolvedValue({ status: 'PAYMENT_PENDING' })
    await reconcileHybridPurchase('venue', 'purchase')
    expect(endLapsed).not.toHaveBeenCalled()
  })

  it('keeps an unpaid renewal separate from provisioning the already completed first purchase', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({
      ...purchase,
      status: 'COMPLETED',
      stripeSubscriptionId: 'sub',
      initialInvoiceId: 'in_first',
    })
    retrieveSub.mockResolvedValue({ latest_invoice: 'in_renewal' })
    deliver.mockResolvedValue({ status: 'PAYMENT_PENDING' })
    await expect(reconcileHybridPurchase('venue', 'purchase')).resolves.toEqual({ status: 'RENEWAL_PENDING' })
    expect(provision).not.toHaveBeenCalled()
  })
  it('resolves direct refunds and disputes through all invoices actually funded by the charge', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({
      ...purchase,
      status: 'COMPLETED',
      stripeSubscriptionId: 'sub',
      initialInvoiceId: 'in_first',
    })
    chargeRetrieve.mockResolvedValue({ id: 'ch', payment_intent: 'pi' })
    invoicePayments.mockResolvedValue({ data: [{ invoice: 'in_first' }, { invoice: 'in_second' }], has_more: false })
    retrieveInvoice.mockImplementation(async (id: string) => ({ id, parent: { subscription_details: { subscription: 'sub' } } }))
    for (const type of ['charge.refunded', 'charge.dispute.created', 'charge.dispute.closed']) {
      await expect(
        handleHybridStripeEvent({ type, data: { object: type === 'charge.refunded' ? { id: 'ch' } : { charge: 'ch' } } } as any),
      ).resolves.toBe(true)
    }
    expect(deliver).toHaveBeenCalledWith('venue', 'purchase', 'in_first')
    expect(deliver).toHaveBeenCalledWith('venue', 'purchase', 'in_second')
    invoicePayments.mockResolvedValue({ data: [], has_more: true })
    await expect(handleHybridStripeEvent({ type: 'charge.refunded', data: { object: { id: 'ch' } } } as any)).rejects.toMatchObject({
      code: 'HYBRID_PROVIDER_UNKNOWN',
    })
  })
  it('queues customers whose transferred legacy payment was refunded without swallowing the legacy webhook', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(null)
    chargeRetrieve.mockResolvedValue({ id: 'ch_legacy', payment_intent: 'pi_legacy' })
    invoicePayments.mockResolvedValue({ data: [{ invoice: 'in_legacy' }], has_more: false })
    retrieveInvoice.mockResolvedValue({
      id: 'in_legacy',
      customer: 'cus',
      parent: { subscription_details: { subscription: 'sub_legacy' } },
    })
    await expect(handleHybridStripeEvent({ type: 'charge.refunded', data: { object: { id: 'ch_legacy' } } } as any)).resolves.toBe(false)
    expect(prismaMock.hybridPurchase.updateMany).toHaveBeenCalledWith({
      where: { stripeCustomerId: 'cus', status: 'COMPLETED', contracts: { some: { endedAt: null } } },
      data: { nextAttemptAt: expect.any(Date) },
    })
  })
  it('releases an accepted intent only while no provider operation has been prepared', async () => {
    await expect(cancelHybridPurchase('venue', 'purchase', 'staff')).resolves.toMatchObject({ status: 'CANCELLED' })
    expect(prismaMock.$queryRaw).toHaveBeenCalled()
    expect(prismaMock.hybridCreditAllocation.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'RELEASED' } }))
    expect(prismaMock.hybridCampaign.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { reservedCount: { decrement: 1 } } }),
    )
  })
  it('never frees a prepared unknown request or creates a subscription while cancelling', async () => {
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN' })
    await expect(cancelHybridPurchase('venue', 'purchase', 'staff')).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    expect(prismaMock.hybridRedemption.updateMany).not.toHaveBeenCalled()
    expect(provision).not.toHaveBeenCalled()
  })
  it('🔴 Task 24: una operación anotada sin nada en Stripe y con su ventana vencida se cancela y libera el lugar, sin tocar Stripe', async () => {
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({
      providerId: null,
      status: 'UNKNOWN',
      createdAt: new Date(Date.now() - 25 * 3600000),
    })
    listSubs.mockResolvedValue({ data: [], has_more: false })
    await expect(cancelHybridPurchase('venue', 'purchase', 'staff')).resolves.toEqual({ status: 'CANCELLED' })
    expect(cancelSub).not.toHaveBeenCalled()
    expect(prismaMock.hybridRedemption.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'RELEASED' } }))
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ data: { providerClosed: false, sinNadaEnStripe: true } }) }),
    )
  })
  it('Task 24: con la ventana vencida pero la suscripción en Stripe, no libera nada', async () => {
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({
      providerId: null,
      status: 'UNKNOWN',
      createdAt: new Date(Date.now() - 25 * 3600000),
    })
    listSubs.mockResolvedValue({ data: [{ id: 'sub', metadata: { hybridPurchaseId: 'purchase' } }], has_more: false })
    await expect(cancelHybridPurchase('venue', 'purchase', 'staff')).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    expect(prismaMock.hybridRedemption.updateMany).not.toHaveBeenCalled()
  })
  it('Codex r1 #2: una suscripción del cliente creada desde la operación, aunque le cambiaran la marca, tampoco libera nada', async () => {
    const anotada = new Date(Date.now() - 25 * 3600000)
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN', createdAt: anotada })
    listSubs.mockResolvedValue({
      data: [{ id: 'sub', metadata: {}, created: Math.floor(anotada.getTime() / 1000) + 60 }],
      has_more: false,
    })
    await expect(cancelHybridPurchase('venue', 'purchase', 'staff')).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    expect(prismaMock.hybridRedemption.updateMany).not.toHaveBeenCalled()
  })
  it('una suscripción del cliente creada días después de la ventana (otra compra) no deja atorado el intento', async () => {
    const anotada = new Date(Date.now() - 72 * 3600000)
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN', createdAt: anotada })
    listSubs.mockResolvedValue({
      data: [{ id: 'otra', metadata: {}, created: Math.floor(anotada.getTime() / 1000) + 48 * 3600 }],
      has_more: false,
    })
    await expect(cancelHybridPurchase('venue', 'purchase', 'staff')).resolves.toEqual({ status: 'CANCELLED' })
  })
  it('Codex r2 #1: si bajo el candado ya hay una suscripción guardada (otro proceso la encontró), no se libera nada', async () => {
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({
      providerId: null,
      status: 'UNKNOWN',
      createdAt: new Date(Date.now() - 25 * 3600000),
    })
    listSubs.mockResolvedValue({ data: [], has_more: false })
    prismaMock.hybridPurchase.findUniqueOrThrow.mockResolvedValue({ ...purchase, stripeSubscriptionId: 'sub', status: 'PAYMENT_PENDING' })
    await expect(cancelHybridPurchase('venue', 'purchase', 'staff')).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    expect(prismaMock.hybridRedemption.updateMany).not.toHaveBeenCalled()
  })
  it('Codex r2 #2: un plan creado 30 s antes de anotar la operación no atora el intento', async () => {
    const anotada = new Date(Date.now() - 25 * 3600000)
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN', createdAt: anotada })
    listSubs.mockResolvedValue({
      data: [{ id: 'plan', metadata: {}, created: Math.floor(anotada.getTime() / 1000) - 30 }],
      has_more: false,
    })
    await expect(cancelHybridPurchase('venue', 'purchase', 'staff')).resolves.toEqual({ status: 'CANCELLED' })
  })
  it('voids the unpaid invoice before cancelling its subscription and freeing the place', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...purchase, stripeSubscriptionId: 'sub', initialInvoiceId: 'in' })
    const invoice = { id: 'in', status: 'open', customer: 'cus', parent: { subscription_details: { subscription: 'sub' } } }
    let canceled = false,
      voided = false
    retrieveSub.mockImplementation(async () => ({
      id: 'sub',
      customer: 'cus',
      status: canceled ? 'canceled' : 'incomplete',
      metadata: { hybridPurchaseId: 'purchase', venueId: 'venue' },
      latest_invoice: 'in',
    }))
    retrieveInvoice.mockImplementation(async () => ({ ...invoice, status: voided ? 'void' : 'open' }))
    voidInvoice.mockImplementation(async () => {
      voided = true
      return { ...invoice, status: 'void' }
    })
    cancelSub.mockImplementation(async () => {
      canceled = true
      return { id: 'sub', status: 'canceled' }
    })
    await cancelHybridPurchase('venue', 'purchase', 'staff')
    expect(voidInvoice.mock.invocationCallOrder[0]).toBeLessThan(cancelSub.mock.invocationCallOrder[0])
    expect(cancelSub.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.hybridCampaign.updateMany.mock.invocationCallOrder[0])
  })
  it('does not cancel a paid invoice; it resumes paid access delivery instead', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...purchase, stripeSubscriptionId: 'sub', initialInvoiceId: 'in' })
    retrieveSub.mockResolvedValue({
      id: 'sub',
      customer: 'cus',
      metadata: { hybridPurchaseId: 'purchase', venueId: 'venue' },
      latest_invoice: 'in',
    })
    retrieveInvoice.mockResolvedValue({
      id: 'in',
      customer: 'cus',
      status: 'paid',
      parent: { subscription_details: { subscription: 'sub' } },
    })
    deliver.mockResolvedValue({ status: 'ACTIVE' })
    await expect(cancelHybridPurchase('venue', 'purchase', 'staff')).rejects.toMatchObject({ code: 'HYBRID_ALREADY_PAID' })
    expect(deliver).toHaveBeenCalledWith('venue', 'purchase', 'in')
    expect(cancelSub).not.toHaveBeenCalled()
  })
  it('recovers a saved initial invoice rather than starting a second checkout', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...purchase, stripeSubscriptionId: 'sub', initialInvoiceId: 'in' })
    deliver.mockResolvedValue({ status: 'ACTIVE' })
    await expect(reconcileHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(provision).not.toHaveBeenCalled()
  })
  it('routes modern invoice events by their saved subscription, preserving legacy events', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValueOnce({ ...purchase, stripeSubscriptionId: 'sub' }).mockResolvedValueOnce(null)
    await expect(
      handleHybridStripeEvent({
        type: 'invoice.paid',
        data: { object: { id: 'in', parent: { subscription_details: { subscription: 'sub' } } } },
      } as any),
    ).resolves.toBe(true)
    expect(deliver).toHaveBeenCalledWith('venue', 'purchase', 'in')
    await expect(
      handleHybridStripeEvent({
        type: 'invoice.paid',
        data: { object: { id: 'in_legacy', parent: { subscription_details: { subscription: 'sub_legacy' } } } },
      } as any),
    ).resolves.toBe(false)
  })
})

// B4 P6: el banco no completó una devolución (`refund.failed`): el dinero volvió a Avoqado y la dueña lo sigue esperando. Sólo en una compra
// con un plan nuevo abre su caso de dinero, y ANTES de conciliar: si conciliar falla, el aviso se repite y el caso ya está.
describe('(B4 P6) refund.failed: una devolución que no se completó', () => {
  const fallida = (mas: Record<string, unknown> = {}) =>
    ({
      type: 'refund.failed',
      data: { object: { id: 're_1', amount: 20_000, status: 'failed', payment_intent: 'pi', charge: 'ch', ...mas } },
    }) as any
  const compra = (mas: Record<string, unknown> = {}) => ({
    ...purchase,
    status: 'COMPLETED',
    stripeSubscriptionId: 'sub',
    initialInvoiceId: 'in_first',
    quote: COTIZACION_V2,
    ...mas,
  })
  const CAMPANA = compra({ id: 'campana', quote: { lines: [{ kind: 'PLAN', planTier: 'PRO' }] } })
  /** Lo que el aviso escribió o concilió, en orden. */
  let pasos: string[]
  const anota = (paso: string, valor: unknown) => async () => {
    pasos.push(paso)
    return valor
  }
  beforeEach(() => {
    pasos = []
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(compra())
    chargeRetrieve.mockResolvedValue({ id: 'ch', payment_intent: 'pi' })
    invoicePayments.mockResolvedValue({ data: [{ invoice: 'in_first' }], has_more: false })
    retrieveInvoice.mockImplementation(async (id: string) => ({
      id,
      customer: 'cus',
      parent: { subscription_details: { subscription: id === 'in_campana' ? 'sub_campana' : 'sub' } },
    }))
    prismaMock.moneyAnomaly.createMany.mockReset().mockImplementation(anota('caso', { count: 1 }))
    prismaMock.hybridPurchase.updateMany.mockReset().mockImplementation(anota('revisar', { count: 1 }))
    deliver.mockImplementation(anota('conciliar', { status: 'ACTIVE' }))
  })

  // La marca la pone quien escribe el contrato, en su misma transacción: sin ella no hay plan nuevo y el aviso se contesta como en develop.
  // Sin `payment_intent`, de no mirarla primero leería Stripe las tres veces.
  it.each([
    ['un plan clásico (sin compra)', null],
    ['la primera compra de todas, sin su contrato todavía (techo aceptado)', compra()],
  ])('sin ningún negocio con la marca, la de %s: `false` sin leer Stripe, sin caso y sin escribir', async (_caso, encontrada) => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(encontrada)
    const respuesta = await handleHybridStripeEvent(fallida({ payment_intent: null }))
    const [cobro, pagos, factura] = [chargeRetrieve, invoicePayments, retrieveInvoice].map(lectura => lectura.mock.calls.length)
    expect({ respuesta, cobro, pagos, factura, pasos }).toEqual({ respuesta: false, cobro: 0, pagos: 0, factura: 0, pasos: [] })
    expect(prismaMock.venue.findFirst).toHaveBeenCalledWith({ where: { conContratosNuevos: true }, select: { id: true } })
  })

  it.each(['charge.refunded', 'charge.dispute.created', 'charge.dispute.closed'])(
    '(REGRESIÓN) %s de una campaña sin ningún negocio con la marca: ni la lee, y concilia como en develop',
    async type => {
      prismaMock.venue.findFirst.mockResolvedValue(null)
      prismaMock.hybridPurchase.findUnique.mockResolvedValue(CAMPANA)
      const object = type === 'charge.refunded' ? { id: 'ch' } : { charge: 'ch' }
      await expect(handleHybridStripeEvent({ type, data: { object } } as any)).resolves.toBe(true)
      expect(prismaMock.venue.findFirst).not.toHaveBeenCalled()
      expect(pasos).toEqual(['revisar', 'conciliar'])
    },
  )

  it.each<[string, Record<string, unknown>, string[]]>([
    ['sin `charge`, por su pago', { charge: null }, []],
    ['sin `payment_intent`, por su cobro', { payment_intent: null }, ['ch']],
  ])('llega a la factura %s, y nunca por el id de la devolución', async (_caso, mas, cobrosLeidos) => {
    await expect(handleHybridStripeEvent(fallida(mas))).resolves.toBe(true)
    expect(chargeRetrieve.mock.calls.map(([id]) => id)).toEqual(cobrosLeidos)
    expect(invoicePayments).toHaveBeenCalledWith({ payment: { type: 'payment_intent', payment_intent: 'pi' }, limit: 100 }, {})
    expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledWith({
      data: [
        {
          category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
          stripeEventId: 'devolucion-fallida:re_1',
          venueId: 'venue',
          amount: '200.00',
          expectedState: { texto: 'Una devolución llega completa a la tarjeta', compra: 'purchase', suscripcion: 'sub' },
          observedState: {
            texto:
              'La devolución no se completó y el dinero volvió a Avoqado. Revisa en Stripe la disputa y las demás devoluciones antes de decidir cuánto falta devolver.',
            factura: 'in_first',
            devolucion: 're_1',
          },
          reservationId: null,
        },
      ],
      skipDuplicates: true,
    })
    expect(deliver).toHaveBeenCalledWith('venue', 'purchase', 'in_first')
  })

  it('sin pago ni cobro: 🚨, `false` y nada escrito', async () => {
    await expect(handleHybridStripeEvent(fallida({ payment_intent: null, charge: null }))).resolves.toBe(false)
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('🚨'), expect.objectContaining({ devolucion: 're_1' }))
    expect(chargeRetrieve).not.toHaveBeenCalled()
    expect(pasos).toEqual([])
  })

  it.each([
    ['un plan clásico (sin compra)', null],
    ['una compra de campaña (cotización sin `planId`)', CAMPANA],
  ])('de %s: `false`, sin caso, sin revisar otras compras y sin conciliar', async (_caso, encontrada) => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(encontrada)
    await expect(handleHybridStripeEvent(fallida())).resolves.toBe(false)
    expect(retrieveInvoice).toHaveBeenCalledTimes(1) // Con la marca sí llegó a su factura: la descarta su compra, no la marca.
    expect(pasos).toEqual([])
  })

  it('un pago que cubrió la factura de una campaña y la de un plan nuevo: sigue con la siguiente', async () => {
    invoicePayments.mockResolvedValue({ data: [{ invoice: 'in_campana' }, { invoice: 'in_first' }], has_more: false })
    prismaMock.hybridPurchase.findUnique.mockImplementation(async ({ where }: any) =>
      where.stripeSubscriptionId === 'sub_campana' ? CAMPANA : compra(),
    )
    await expect(handleHybridStripeEvent(fallida())).resolves.toBe(true)
    expect(pasos).toEqual(['caso', 'revisar', 'conciliar'])
    expect(deliver).toHaveBeenCalledWith('venue', 'purchase', 'in_first')
  })

  it('si conciliar truena, el error sale y el caso ya se había abierto', async () => {
    deliver.mockImplementation(async () => {
      pasos.push('conciliar')
      throw new Error('Stripe no contesta')
    })
    await expect(handleHybridStripeEvent(fallida())).rejects.toThrow('Stripe no contesta')
    expect(pasos).toEqual(['caso', 'revisar', 'conciliar'])
  })

  it('con la compra cancelada: abre el caso y no concilia', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(compra({ status: 'CANCELLED' }))
    await expect(handleHybridStripeEvent(fallida())).resolves.toBe(true)
    expect(pasos).toEqual(['caso', 'revisar'])
  })
})

describe('bounded intent recovery', () => {
  // Ola r9 (B, Codex r7 #2): las dos búsquedas sólo eligen compras con un contrato v2, con el interruptor apagado o prendido; sin
  // contratos v2 no encuentran ninguna y el lote es el de develop.
  it.each([false, true])(
    '(ola r5, seguimiento) interruptor %s: el lote busca compras cerradas sólo con un contrato v2 vivo',
    async listos => {
      mockListos = listos
      prismaMock.hybridPurchase.findMany.mockResolvedValue([])
      const cerradas = () =>
        (prismaMock.hybridPurchase.findMany.mock.calls.at(-1)![0] as { where: { OR: Array<{ status: unknown }> } }).where.OR.filter(o =>
          JSON.stringify(o.status).includes('CANCELLED'),
        )
      await reconcileHybridBatch()
      expect(cerradas()).toEqual([
        { status: { in: ['CANCELLED', 'EXPIRED'] }, contracts: { some: { endedAt: null, planId: { not: null } } } },
      ])
    },
  )

  it.each([false, true])(
    '(ola r8, A) interruptor %s: el lote también busca las entregadas cuyo contrato v2 terminó hace menos que la gracia',
    async listos => {
      mockListos = listos
      prismaMock.hybridPurchase.findMany.mockResolvedValue([])
      const recienTerminadas = () =>
        (prismaMock.hybridPurchase.findMany.mock.calls.at(-1)![0] as { where: { OR: Array<Record<string, any>> } }).where.OR.filter(
          o => o.status === 'COMPLETED' && o.contracts.some.endedAt !== null,
        )
      const antes = Date.now()
      await reconcileHybridBatch()
      const [r] = recienTerminadas()
      expect(r.contracts.some.planId).toEqual({ not: null })
      const desde = r.contracts.some.endedAt.gte as Date
      expect(antes - desde.getTime()).toBeGreaterThanOrEqual(3 * 86_400_000 - 1000)
      expect(antes - desde.getTime()).toBeLessThanOrEqual(3 * 86_400_000 + 1000)
    },
  )

  // Ola r13 (B, Codex r11 #2 en las dos series): sin ningún negocio con la marca no existe ningún contrato v2 (la pone su escritor en la
  // misma transacción): el lote es el de develop, más UNA lectura de la marca (la misma de la r12 C en el vigilante y el barrido).
  it('🔴 (ola r13, B) sin ningún negocio con la marca, el lote es el de develop: no busca compras con contratos v2', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    prismaMock.hybridPurchase.findMany.mockResolvedValue([])
    await reconcileHybridBatch()
    expect(prismaMock.venue.findFirst).toHaveBeenCalledWith({ where: { conContratosNuevos: true }, select: { id: true } })
    expect((prismaMock.hybridPurchase.findMany.mock.calls.at(-1)![0] as { where: unknown }).where).toEqual({
      nextAttemptAt: { lte: expect.any(Date) },
      OR: [
        { status: { in: ['ACCEPTED', 'PROVISIONING', 'PAYMENT_PENDING', 'PAID', 'DELIVERING', 'REQUIRES_REVIEW'] } },
        { status: 'COMPLETED', contracts: { some: { endedAt: null } } },
      ],
    })
  })

  // Un corte de Stripe trae `code` indefinido (StripeConnectionError): antes guardaba el texto «undefined».
  it.each([
    ['sin la propiedad code', new Error('Provider unavailable')],
    ['con code indefinido', Object.assign(new Error('Provider unavailable'), { code: undefined })],
  ])('claims only a bounded due batch and schedules the next observation without clearing unknown intents (%s)', async (_, falla) => {
    prismaMock.hybridPurchase.findMany.mockResolvedValue([
      { id: 'purchase', venueId: 'venue', status: 'PAYMENT_PENDING', nextAttemptAt: new Date(0), attemptCount: 1 },
    ])
    prismaMock.hybridPurchase.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({
      ...purchase,
      status: 'PAYMENT_PENDING',
      stripeSubscriptionId: 'sub',
      initialInvoiceId: 'in',
    })
    deliver.mockRejectedValue(falla)
    await reconcileHybridBatch()
    expect(prismaMock.hybridPurchase.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ take: 10, orderBy: [{ nextAttemptAt: 'asc' }, { id: 'asc' }] }),
    )
    expect(prismaMock.hybridPurchase.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ lastIssue: 'HYBRID_RECONCILIATION_PENDING', nextAttemptAt: expect.any(Date) }),
      }),
    )
    expect(prismaMock.hybridRedemption.updateMany).not.toHaveBeenCalled()
  })

  // La devolución o disputa sigue abierta aunque una vuelta truene: es lo que ven la dueña y el bot.
  it.each(['HYBRID_PAYMENT_REVERSED', 'HYBRID_TRANSFER_REVERSED'])('una vuelta que truena conserva %s', async lastIssue => {
    prismaMock.hybridPurchase.findMany.mockResolvedValue([
      { id: 'purchase', venueId: 'venue', status: 'PAYMENT_PENDING', nextAttemptAt: new Date(0), attemptCount: 1 },
    ])
    prismaMock.hybridPurchase.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({
      ...purchase,
      status: 'PAYMENT_PENDING',
      stripeSubscriptionId: 'sub',
      initialInvoiceId: 'in',
      lastIssue,
    })
    deliver.mockRejectedValue(new Error('Stripe no contesta'))
    await reconcileHybridBatch()
    expect(prismaMock.hybridPurchase.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lastIssue, nextAttemptAt: expect.any(Date) }) }),
    )
  })
})

// Codex b1e r1 #4: la primera factura de un plan v2 que Stripe cobró y que la entrega no puede verificar abre su caso de dinero (la
// misma categoría y llave por factura que la renovación pagada sin entregar), pasado su plazo de pago + 1 h. Antes, sólo reintentaba.
describe('(Codex b1e r1 #4) la primera factura pagada de un plan v2 que no se entrega', () => {
  const HORA = 3_600_000
  const noCuadra = () => Object.assign(new Error('no cuadra'), { code: 'HYBRID_DELIVERY_UNVERIFIED' })
  const compraV2 = (o: Record<string, unknown> = {}) => ({
    ...purchase,
    status: 'PAID',
    stripeSubscriptionId: 'sub',
    initialInvoiceId: 'in_primera',
    paymentExpiresAt: new Date(Date.now() - 2 * HORA),
    contracts: [{ id: 'contrato', planId: 'PRO' }],
    quote: { lines: [{ publicationId: 'pub', planId: 'PRO' }] },
    ...o,
  })
  beforeEach(() => {
    prismaMock.hybridPurchase.findMany.mockResolvedValue([
      { id: 'purchase', venueId: 'venue', status: 'PAID', nextAttemptAt: new Date(0), attemptCount: 3 },
    ])
    prismaMock.hybridPurchase.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(compraV2())
    prismaMock.moneyAnomaly.findFirst.mockReset().mockResolvedValue(null)
    prismaMock.moneyAnomaly.createMany.mockReset().mockResolvedValue({ count: 1 })
    retrieveInvoice.mockResolvedValue({ id: 'in_primera', status: 'paid', amount_paid: 57884 })
    deliver.mockRejectedValue(noCuadra())
  })

  it('pasado su plazo + 1 h, con la factura pagada → caso de dinero por lo pagado, con la llave de la factura', async () => {
    await reconcileHybridBatch()
    expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
          stripeEventId: 'factura-pagada-sin-entregar:in_primera',
          venueId: 'venue',
          amount: '578.84',
        }),
      ],
      skipDuplicates: true,
    })
    // El reintento sigue igual: el caso no cierra la compra.
    expect(prismaMock.hybridPurchase.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lastIssue: 'HYBRID_DELIVERY_UNVERIFIED' }) }),
    )
  })

  it('REGRESIÓN: antes de su plazo + 1 h, con la factura sin pagar, en una campaña v1 o con el caso ya abierto → no abre otro', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(compraV2({ paymentExpiresAt: new Date(Date.now() - HORA / 2) }))
    await reconcileHybridBatch()
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(
      compraV2({ contracts: [{ id: 'contrato', planId: null }], quote: { lines: [{ publicationId: 'pub', planId: null }] } }),
    )
    await reconcileHybridBatch()
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(compraV2())
    retrieveInvoice.mockResolvedValue({ id: 'in_primera', status: 'open', amount_paid: 0 })
    await reconcileHybridBatch()
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
    retrieveInvoice.mockClear()
    prismaMock.moneyAnomaly.findFirst.mockResolvedValue({ id: 'caso' })
    await reconcileHybridBatch()
    expect(retrieveInvoice).not.toHaveBeenCalled()
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })

  // Ola r3 #2a (Codex b1e r2): la entrega nunca guardó sus datos (ni la factura ni los contratos; p. ej. la tarjeta guardada se cobró y
  // la transacción de los contratos falló): la factura se encuentra por la suscripción que anotó el paso de Stripe.
  it('(ola r3 #2a) pagada y sin los datos de la entrega guardados: la encuentra por la suscripción anotada y abre el mismo caso', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(
      compraV2({ status: 'PROVISIONING', initialInvoiceId: null, stripeSubscriptionId: null, contracts: [] }),
    )
    provision.mockRejectedValue(Object.assign(new Error('no coinciden'), { code: 'HYBRID_CONTRACT_MISMATCH' }))
    prismaMock.hybridBillingOperation.findUnique.mockImplementation((async ({ where }: any) =>
      where.purchaseId_step?.purchaseId === 'purchase' && where.purchaseId_step?.step === 'SUBSCRIPTION'
        ? { providerId: 'sub_x' }
        : null) as never)
    retrieveSub.mockResolvedValue({ id: 'sub_x', latest_invoice: 'in_primera' })
    await reconcileHybridBatch()
    expect(retrieveSub).toHaveBeenCalledWith('sub_x', {}, expect.anything())
    expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
          stripeEventId: 'factura-pagada-sin-entregar:in_primera',
          amount: '578.84',
        }),
      ],
      skipDuplicates: true,
    })
  })

  it('(ola r3 #2a) REGRESIÓN: sin datos guardados pero dentro de su plazo, o sin suscripción anotada → no abre caso', async () => {
    provision.mockRejectedValue(Object.assign(new Error('no coinciden'), { code: 'HYBRID_CONTRACT_MISMATCH' }))
    retrieveSub.mockResolvedValue({ id: 'sub_x', latest_invoice: 'in_primera' })
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: 'sub_x' } as never)
    const sinDatos = { status: 'PROVISIONING', initialInvoiceId: null, stripeSubscriptionId: null, contracts: [] }
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(compraV2({ ...sinDatos, paymentExpiresAt: new Date(Date.now() - HORA / 2) }))
    await reconcileHybridBatch()
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue(null)
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(compraV2(sinDatos))
    await reconcileHybridBatch()
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })

  // Ola r8 (A, Codex b1e r6 #1): Stripe cobró la renovación, el aviso se perdió y otro plan terminó el contrato en esa ventana: la entrega
  // ya no la puede entregar (contrato terminado) y, pasada 1 h desde que Stripe la cobró, queda su caso de dinero (la llave de la factura).
  // Ola r9 (B, Codex r7 #2): lo decide el contrato v2, con el interruptor apagado o prendido.
  it.each([false, true])(
    '(ola r8, A) interruptor %s: la renovación cobrada de una compra ya entregada que no se puede entregar: pasada 1 h, su caso de dinero',
    async listos => {
      mockListos = listos
      prismaMock.hybridPurchase.findUnique.mockResolvedValue(compraV2({ status: 'COMPLETED' }))
      prismaMock.hybridContract.findFirst.mockResolvedValue({ id: 'contrato' } as never)
      prismaMock.hybridPaymentPeriod.findUnique.mockResolvedValue(null)
      retrieveSub.mockResolvedValue({ id: 'sub', latest_invoice: 'in_renovacion' })
      const pagada = (haceMs: number) => ({
        id: 'in_renovacion',
        status: 'paid',
        amount_paid: 57884,
        status_transitions: { paid_at: Math.floor((Date.now() - haceMs) / 1000) },
      })
      retrieveInvoice.mockResolvedValue(pagada(2 * HORA))
      await reconcileHybridBatch()
      expect(retrieveInvoice).toHaveBeenCalledWith('in_renovacion', {}, expect.anything())
      expect(prismaMock.moneyAnomaly.createMany).toHaveBeenCalledWith({
        data: [
          expect.objectContaining({
            category: 'PLAN_FACTURA_PAGADA_SIN_ENTREGAR',
            stripeEventId: 'factura-pagada-sin-entregar:in_renovacion',
            venueId: 'venue',
            amount: '578.84',
          }),
        ],
        skipDuplicates: true,
      })
    },
  )

  it('(ola r8, A) REGRESIÓN: cobrada hace menos de 1 h, ya entregada (tiene su periodo), sin pagar o con el caso abierto → no abre caso', async () => {
    mockListos = true
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(compraV2({ status: 'COMPLETED' }))
    prismaMock.hybridContract.findFirst.mockResolvedValue({ id: 'contrato' } as never)
    retrieveSub.mockResolvedValue({ id: 'sub', latest_invoice: 'in_renovacion' })
    const factura = (o: Record<string, unknown>) => ({ id: 'in_renovacion', status: 'paid', amount_paid: 57884, ...o })
    retrieveInvoice.mockResolvedValue(factura({ status_transitions: { paid_at: Math.floor((Date.now() - HORA / 2) / 1000) } }))
    prismaMock.hybridPaymentPeriod.findUnique.mockResolvedValue(null)
    await reconcileHybridBatch()
    retrieveInvoice.mockResolvedValue(factura({ status: 'open', status_transitions: { paid_at: null } }))
    await reconcileHybridBatch()
    retrieveInvoice.mockResolvedValue(factura({ status_transitions: { paid_at: Math.floor((Date.now() - 2 * HORA) / 1000) } }))
    prismaMock.hybridPaymentPeriod.findUnique.mockResolvedValue({ id: 'periodo' } as never)
    await reconcileHybridBatch()
    prismaMock.hybridPaymentPeriod.findUnique.mockResolvedValue(null)
    prismaMock.moneyAnomaly.findFirst.mockResolvedValue({ id: 'caso' })
    await reconcileHybridBatch()
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
    // Un contrato v1 (sin `planId`) tampoco: el detector ni lee Stripe (la única lectura es la del conciliador).
    prismaMock.hybridContract.findFirst.mockResolvedValue(null)
    retrieveSub.mockClear()
    await reconcileHybridBatch()
    expect(retrieveSub).toHaveBeenCalledTimes(1)
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })

  it('REGRESIÓN: una compra ya entregada (COMPLETED) no abre caso por su primera factura; si el detector falla, el lote sigue', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(compraV2({ status: 'COMPLETED' }))
    retrieveSub.mockResolvedValue({ id: 'sub', latest_invoice: 'in_renovacion' })
    await reconcileHybridBatch()
    expect(prismaMock.moneyAnomaly.createMany).not.toHaveBeenCalled()

    prismaMock.hybridPurchase.findMany.mockResolvedValue([
      { id: 'purchase', venueId: 'venue', status: 'PAID', nextAttemptAt: new Date(0), attemptCount: 3 },
      { id: 'otra', venueId: 'venue', status: 'PAID', nextAttemptAt: new Date(0), attemptCount: 3 },
    ])
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(compraV2())
    retrieveInvoice.mockRejectedValue(new Error('Stripe caído'))
    await expect(reconcileHybridBatch()).resolves.toBeUndefined()
    expect(deliver).toHaveBeenCalledWith('venue', 'otra', 'in_primera')
  })
})

// Ola r13 (B): la renovación pagada sin entregar de una compra YA entregada sólo existe con un contrato v2 (y la marca): sin ningún negocio
// con la marca, que el reintento de una compra entregada falle no lee nada más, como develop.
it('🔴 (ola r13, B) sin la marca, el reintento fallido de una compra ENTREGADA no busca su contrato v2; con la marca, sí', async () => {
  const lote = () => {
    prismaMock.hybridPurchase.findMany.mockResolvedValue([
      { id: 'purchase', venueId: 'venue', status: 'COMPLETED', nextAttemptAt: new Date(0), attemptCount: 1 },
    ])
    prismaMock.hybridPurchase.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.hybridPurchase.findUnique
      .mockClear()
      .mockResolvedValue({ ...purchase, status: 'COMPLETED', stripeSubscriptionId: 'sub', initialInvoiceId: 'in_first' })
    retrieveSub.mockResolvedValue({ latest_invoice: 'in_renewal' })
    deliver.mockRejectedValue(new Error('Stripe caído'))
    prismaMock.hybridContract.findFirst.mockClear().mockResolvedValue(null)
  }
  prismaMock.venue.findFirst.mockResolvedValue(null)
  lote()
  await reconcileHybridBatch()
  // La de develop (conciliar la compra) y la relectura de su `lastIssue` al fallar (no pisar una devolución o disputa).
  expect(prismaMock.hybridPurchase.findUnique).toHaveBeenCalledTimes(2)
  expect(prismaMock.hybridContract.findFirst).not.toHaveBeenCalled()

  prismaMock.venue.findFirst.mockResolvedValue({ id: 'venue_con_marca' })
  lote()
  await reconcileHybridBatch()
  await new Promise(r => setImmediate(r))
  expect(prismaMock.hybridContract.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({ where: { purchaseId: 'purchase', venueId: 'venue', planId: { not: null } } }),
  )
})

// Ola r6 (A, revisión r5 Important = Codex b1e r4 #2): el aviso `invoice.payment_failed` de una renovación v2 se perdió; el conciliador de
// cada 15 min ve la factura de ciclo abierta con un intento rechazado y deja el mismo aviso (idempotente) para que salga «Pagar ahora».
describe('(ola r6, A) la renovación rechazada con el aviso de Stripe perdido', () => {
  const lote = () => {
    prismaMock.hybridPurchase.findMany.mockResolvedValue([
      { id: 'purchase', venueId: 'venue', status: 'COMPLETED', nextAttemptAt: new Date(0), attemptCount: 1 },
    ])
    prismaMock.hybridPurchase.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({
      ...purchase,
      status: 'COMPLETED',
      stripeSubscriptionId: 'sub',
      initialInvoiceId: 'in_first',
    })
    deliver.mockResolvedValue({ status: 'PAYMENT_PENDING' })
  }
  /** El inicio del ciclo que no se pudo cobrar (su renglón de la suscripción). */
  const CICLO = 1_798_000_000
  const renglon = (o: Record<string, unknown> = {}) => ({
    parent: { subscription_item_details: { subscription_item: 'si_1', proration: false } },
    period: { start: CICLO, end: CICLO + 30 * 86_400 },
    quantity: 1,
    amount: 58_000,
    ...o,
  })
  const factura = (extra: Record<string, unknown> = {}) =>
    retrieveSub.mockResolvedValue({
      id: 'sub',
      latest_invoice: {
        id: 'in_ren',
        status: 'open',
        billing_reason: 'subscription_cycle',
        attempted: true,
        attempt_count: 1,
        lines: { data: [renglon()] },
        ...extra,
      },
    })

  it('🔴 factura de ciclo abierta con un intento rechazado + contrato v2: manda el aviso del rechazo de esa suscripción', async () => {
    lote()
    factura()
    prismaMock.hybridContract.findFirst.mockResolvedValue({ stripeSubscriptionId: 'sub', planId: 'PRO_2' })
    await reconcileHybridBatch()
    expect(prismaMock.hybridContract.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { purchaseId: 'purchase', venueId: 'venue', endedAt: null } }),
    )
    // Ola r7 (B, Astra): con el ciclo de ESA factura, para que el aviso sólo salga por la renovación que la obligación espera.
    expect(mockAvisar).toHaveBeenCalledWith('sub', expect.any(Date), new Date(CICLO * 1000))
  })

  it('🔴 ola r7 (B): Stripe ya canceló la suscripción en sus 3 días (GRACE_PERIOD) y la factura quedó incobrable: también avisa', async () => {
    lote()
    deliver.mockResolvedValue({ status: 'GRACE_PERIOD', accessUntil: new Date(Date.now() + 86_400_000).toISOString() })
    factura({ status: 'uncollectible' })
    prismaMock.hybridContract.findFirst.mockResolvedValue({ stripeSubscriptionId: 'sub', planId: 'PRO_2' })
    await reconcileHybridBatch()
    expect(mockAvisar).toHaveBeenCalledWith('sub', expect.any(Date), new Date(CICLO * 1000))
  })

  it('sin intento todavía (Stripe no ha cobrado), con otro motivo de factura, ya pagada o anulada: no avisa', async () => {
    prismaMock.hybridContract.findFirst.mockResolvedValue({ stripeSubscriptionId: 'sub', planId: 'PRO_2' })
    for (const extra of [
      { attempt_count: 0 },
      { attempted: false },
      { billing_reason: 'subscription_create' },
      { status: 'paid' },
      { status: 'void' },
    ]) {
      lote()
      factura(extra)
      await reconcileHybridBatch()
    }
    expect(mockAvisar).not.toHaveBeenCalled()
  })

  it('ola r7 (B, Astra): sin el ciclo como lo lee la entrega (prorrateo, dos periodos, renglones de más o ninguno) no avisa', async () => {
    prismaMock.hybridContract.findFirst.mockResolvedValue({ stripeSubscriptionId: 'sub', planId: 'PRO_2' })
    const prorrateo = renglon({ parent: { subscription_item_details: { subscription_item: 'si_1', proration: true } } })
    const otroPeriodo = renglon({ period: { start: CICLO - 86_400, end: CICLO + 29 * 86_400 } })
    for (const lines of [
      { data: [renglon(), prorrateo] },
      { data: [renglon(), otroPeriodo] },
      { data: [renglon()], has_more: true },
      { data: [] },
      undefined,
    ]) {
      lote()
      factura({ lines })
      await reconcileHybridBatch()
    }
    expect(mockAvisar).not.toHaveBeenCalled()
  })

  it('ola r7 (ronda 1, B): con el mismo lector que la entrega, tampoco con otra cantidad, importe en cero o más de 8 renglones', async () => {
    prismaMock.hybridContract.findFirst.mockResolvedValue({ stripeSubscriptionId: 'sub', planId: 'PRO_2' })
    for (const lines of [
      { data: [renglon({ quantity: 2 })] },
      { data: [renglon({ amount: 0 })] },
      { data: Array.from({ length: 9 }, () => renglon()) },
    ]) {
      lote()
      factura({ lines })
      await reconcileHybridBatch()
    }
    expect(mockAvisar).not.toHaveBeenCalled()
  })

  it('REGRESIÓN: sin ningún contrato vivo no avisa ni pide a Stripe nada de más', async () => {
    lote()
    factura()
    prismaMock.hybridContract.findFirst.mockResolvedValue(null)
    await reconcileHybridBatch()
    expect(retrieveSub).toHaveBeenCalledTimes(1)
    expect(mockAvisar).not.toHaveBeenCalled()
  })

  it('hz:126035cb:D20: sin ningún negocio con la marca también se revisa: la de una función aparte se avisa igual', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    lote()
    factura()
    prismaMock.avisoDelPlan.findFirst.mockResolvedValue(null)
    const suya = {
      id: 'contrato',
      planId: null,
      cancelAt: null,
      endedAt: null,
      startsAt: new Date(Date.now() - 31 * 86_400_000),
      paidThrough: new Date(Date.now() - 86_400_000),
      publication: { definition: { terms: { promotionCycles: null, renewal: { kind: 'SAME_PRICE' } } } },
    }
    prismaMock.hybridContract.findFirst.mockResolvedValue({ stripeSubscriptionId: 'sub', planId: null, purchase: { contracts: [suya] } })
    await reconcileHybridBatch()
    expect(mockAvisar).toHaveBeenCalledWith('sub', expect.any(Date), new Date(CICLO * 1000))
  })

  it('si el aviso falla, el lote programa el siguiente intento igual (no tumba la conciliación)', async () => {
    lote()
    factura()
    prismaMock.hybridContract.findFirst.mockResolvedValue({ stripeSubscriptionId: 'sub', planId: 'PRO_2' })
    mockAvisar.mockRejectedValue(new Error('correo caído'))
    await reconcileHybridBatch()
    expect(prismaMock.hybridPurchase.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ lastIssue: null }) }),
    )
  })
})
