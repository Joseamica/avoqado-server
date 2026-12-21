/**
 * Planes libres E3: la entrega de un plan v2 (un contrato con `planId`) por la conciliación de hoy.
 *
 * - Sus concesiones duran el periodo + GRACIA_DIAS; las de un contrato sin `planId` no cambian.
 * - Suscripción cancelada por Stripe (decisión 5): el contrato no termina ni se revocan sus concesiones; con la factura pagada se entrega
 *   su periodo aunque Stripe ya la haya cancelado (R21). El corte lo hace el barrido.
 * - La primera factura de la compra: los candados del plan antes de la fila de la compra, y el cambio de plan en la misma transacción
 *   (`entregarElCambioDePlan`, probado contra Postgres en `tests/integration/planesLibres/entregaV2.integration.test.ts`).
 * - Los contratos v2 de origen cuya suscripción Stripe ya canceló (`contratosV2DeOrigenTerminados`), leídos antes de la transacción.
 */
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'

const retrieveSub = jest.fn()
const retrieveInvoice = jest.fn()
jest.mock('@/services/billing/planesLibresListos', () => ({ PLANES_LIBRES_LISTOS: false }))
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    subscriptions: { retrieve: (...a: unknown[]) => retrieveSub(...a) },
    invoices: { retrieve: (...a: unknown[]) => retrieveInvoice(...a) },
  },
  STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
  stripeAfirmaQueNoExiste: (e: { code?: string } | null) => e?.code === 'resource_missing',
}))
const funding = jest.fn()
jest.mock('@/services/launchCampaigns/hybridFundingGraph', () => ({
  hybridFundingReader: () => ({ invoice: (...a: unknown[]) => funding(...a) }),
}))
const execute = jest.fn()
jest.mock('@/services/dashboard/seatReconciliation.service', () => ({
  ...jest.requireActual('@/services/dashboard/seatReconciliation.service'),
  executeSeatReconciliation: (...a: unknown[]) => execute(...a),
}))
const settle = jest.fn()
jest.mock('@/services/launchCampaigns/hybridSeats', () => ({
  settleSeatsAfterHybridDelivery: (...a: unknown[]) => settle(...a),
  unsettledCheckoutSeatChoice: jest.fn().mockResolvedValue(undefined),
  settleBasicSeats: jest.fn(),
}))
jest.mock('@/services/billing/pagadaAparteQueElPlanDa', () => ({ detectarPagadaAparteDespues: jest.fn() }))
const antes = jest.fn()
const cambio = jest.fn()
jest.mock('@/services/planesLibres/entregaDePlan', () => ({
  ...jest.requireActual('@/services/planesLibres/entregaDePlan'),
  antesDeEntregarUnPlan: (...a: unknown[]) => antes(...a),
  entregarElCambioDePlan: (...a: unknown[]) => cambio(...a),
}))
const finGracia = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  finDeLaGraciaPagada: (...a: unknown[]) => finGracia(...a),
}))
const terminarAlta = jest.fn()
jest.mock('@/services/onboarding/terminarAltaCobrada', () => ({
  terminarAltaConSuCompra: (...a: unknown[]) => terminarAlta(...a),
}))
import { reconcileHybridInvoice } from '@/services/launchCampaigns/hybridDelivery.service'
import { contratosV2DeOrigenTerminados } from '@/services/planesLibres/entregaDePlan'

const DIA_MS = 86_400_000
const start = 1_790_000_000
const end = start + 30 * 86400
const terms = {
  currency: 'MXN',
  interval: 'MONTHLY',
  price: 578.84,
  taxIncluded: true,
  promotionCycles: null,
  renewal: { kind: 'SAME_PRICE' },
}
const planDefinition = { schemaVersion: 1, kind: 'PLAN', planId: 'BASICO_2', usuarios: 3, terms }

/** Una compra de UN contrato: v2 (`planId`) o clásico (sin él). */
function compra(o: { status?: string; planId?: string | null; cobroAlVencerId?: string | null } = {}) {
  const planId = o.planId === undefined ? 'BASICO_2' : o.planId
  return {
    id: 'purchase',
    venueId: 'venue',
    quotedById: 'staff',
    status: o.status ?? 'COMPLETED',
    stripeSubscriptionId: 'sub',
    stripeCustomerId: 'cus',
    initialInvoiceId: 'in_first',
    quoteHash: 'qh',
    lastIssue: null,
    cobroAlVencerId: o.cobroAlVencerId === undefined ? 'apunte' : o.cobroAlVencerId,
    quote: {
      replaces: [],
      sources: [],
      lines: [
        { publicationId: 'pub', featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'], planTier: null, terms, ...(planId ? { planId } : {}) },
      ],
      input: { keepStaffVenueIds: ['sv_ana'] },
    },
    contracts: [
      {
        id: 'c1',
        planTier: null,
        planId,
        endedAt: null,
        revision: 1,
        publicationId: 'pub',
        stripeSubscriptionId: 'sub',
        startsAt: new Date(start * 1000),
        pendingEffectiveAt: null,
        publication: { stripePriceId: 'price_1', stripeRenewalPriceId: null, definition: planDefinition },
      },
    ],
  }
}
const sub = (status: string) => ({
  id: 'sub',
  customer: 'cus',
  status,
  metadata: { hybridPurchaseId: 'purchase', venueId: 'venue', quoteHash: 'qh' },
  items: { has_more: false },
})
const factura = (id: string, status = 'paid') => ({
  id,
  customer: 'cus',
  currency: 'mxn',
  status,
  amount_remaining: status === 'paid' ? 0 : 57884,
  parent: { subscription_details: { subscription: 'sub' } },
  lines: {
    has_more: false,
    data: [
      {
        parent: { subscription_item_details: { subscription_item: 'si_1', proration: false } },
        quantity: 1,
        amount: 57884,
        period: { start, end },
        pricing: { price_details: { price: 'price_1' } },
      },
    ],
  },
})
const periodo = (invoiceId: string) => ({
  id: 'period',
  stripeInvoiceId: invoiceId,
  startsAt: new Date(start * 1000),
  endsAt: new Date(end * 1000),
  disputed: false,
  revertidoAt: null,
  fundedAmount: new Prisma.Decimal('578.84'),
  composition: [
    { contractId: 'c1', itemId: 'si_1', featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'], priceId: 'price_1', amount: '578.84' },
  ],
})

function arrange(purchase: ReturnType<typeof compra>, invoiceId = 'in_renewal', estado = 'paid') {
  prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock))
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.hybridPurchase.findUnique.mockResolvedValue(purchase)
  prismaMock.hybridPurchase.findUniqueOrThrow.mockResolvedValue(purchase)
  prismaMock.hybridPurchase.update.mockResolvedValue({})
  prismaMock.hybridContract.updateMany.mockResolvedValue({ count: 1 })
  // La compra (sus contratos) y, para la lectura de orígenes, ningún otro contrato v2 vivo.
  prismaMock.hybridContract.findMany.mockImplementation(async ({ where }: any) => (where?.purchaseId?.not ? [] : purchase.contracts))
  prismaMock.capabilityGrant.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.capabilityGrant.createMany.mockResolvedValue({ count: 2 })
  prismaMock.hybridPaymentPeriod.findUnique.mockResolvedValue(periodo(invoiceId))
  prismaMock.hybridPaymentPeriod.upsert.mockResolvedValue(periodo(invoiceId))
  prismaMock.hybridCreditAllocation.updateMany.mockResolvedValue({ count: 0 })
  prismaMock.hybridRedemption.findMany.mockResolvedValue([])
  prismaMock.venueFeature.updateMany.mockResolvedValue({ count: 0 })
  prismaMock.activityLog.create.mockResolvedValue({})
  prismaMock.hybridBillingOperation.createMany.mockResolvedValue({ count: 1 })
  prismaMock.hybridBillingOperation.updateMany.mockResolvedValue({ count: 0 })
  retrieveInvoice.mockResolvedValue(factura(invoiceId, estado))
  finGracia.mockReset().mockResolvedValue(null)
  funding.mockResolvedValue({ funded: '578.84', refunded: '0', disputed: false, impaired: false, creditLoss: '0' })
  execute.mockReset().mockResolvedValue(0)
  settle.mockReset().mockResolvedValue(undefined)
  antes.mockReset().mockResolvedValue({ topeAntes: 5 })
  cambio.mockReset().mockResolvedValue(undefined)
}
const terminoContratos = () =>
  (prismaMock.hybridContract.updateMany as jest.Mock).mock.calls.some(([args]) => args?.data && 'endedAt' in args.data)
const concesiones = () => (prismaMock.capabilityGrant.createMany as jest.Mock).mock.calls[0][0].data as Array<{ endsAt: Date }>

describe('E3 · las concesiones de un plan v2 duran el periodo + la gracia', () => {
  it('un contrato con planId: cada concesión termina en el fin del periodo + 3 días', async () => {
    arrange(compra())
    retrieveSub.mockResolvedValue(sub('active'))
    await expect(reconcileHybridInvoice('venue', 'purchase', 'in_renewal')).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(concesiones()).toHaveLength(2)
    for (const g of concesiones()) expect(g.endsAt).toEqual(new Date(end * 1000 + 3 * DIA_MS))
  })

  it('regresión: un contrato sin planId sigue terminando en el fin del periodo', async () => {
    arrange(compra({ planId: null }))
    retrieveSub.mockResolvedValue(sub('active'))
    await reconcileHybridInvoice('venue', 'purchase', 'in_renewal')
    for (const g of concesiones()) expect(g.endsAt).toEqual(new Date(end * 1000))
  })
})

describe('E3 · suscripción cancelada por Stripe (decisión 5, R21)', () => {
  it('plan v2 ya entregado y la renovación sin pagar: no termina el contrato ni revoca; el corte es del barrido; dice hasta cuándo sigue', async () => {
    arrange(compra(), 'in_renewal', 'open')
    retrieveSub.mockResolvedValue(sub('canceled'))
    const hasta = new Date(Date.now() + 2 * 86_400_000)
    finGracia.mockResolvedValue(hasta)
    // Menor 1 de la revisión: sigue hasta el fin de la gracia, así que no es ENDED. Ola r8 (B) y r9 (B): la gracia la dan sus periodos
    // pagados (el lector común), con el interruptor apagado o prendido.
    await expect(reconcileHybridInvoice('venue', 'purchase', 'in_renewal')).resolves.toEqual({
      status: 'GRACE_PERIOD',
      accessUntil: hasta.toISOString(),
    })
    expect(finGracia).toHaveBeenCalledWith('venue', 'sub', expect.any(Date))
    expect(terminoContratos()).toBe(false)
    expect(prismaMock.capabilityGrant.updateMany).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
  })

  it('la misma renovación sin pagar cuando la gracia ya pasó: ENDED (ya no da acceso), sin tocar nada', async () => {
    arrange(compra(), 'in_renewal', 'open')
    retrieveSub.mockResolvedValue(sub('canceled'))
    await expect(reconcileHybridInvoice('venue', 'purchase', 'in_renewal')).resolves.toEqual({ status: 'ENDED' })
    expect(terminoContratos()).toBe(false)
    expect(prismaMock.capabilityGrant.updateMany).not.toHaveBeenCalled()
  })

  it('la factura está pagada aunque Stripe ya canceló: se entrega su periodo', async () => {
    arrange(compra(), 'in_renewal', 'paid')
    retrieveSub.mockResolvedValue(sub('canceled'))
    await expect(reconcileHybridInvoice('venue', 'purchase', 'in_renewal')).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(prismaMock.capabilityGrant.createMany).toHaveBeenCalled()
    expect(terminoContratos()).toBe(false)
  })

  it('una compra v2 que nunca se entregó y Stripe canceló sin pago: termina como hoy', async () => {
    arrange(compra({ status: 'PAYMENT_PENDING' }), 'in_first', 'open')
    retrieveSub.mockResolvedValue(sub('canceled'))
    await expect(reconcileHybridInvoice('venue', 'purchase', 'in_first')).resolves.toEqual({ status: 'ENDED' })
    expect(prismaMock.hybridContract.updateMany).toHaveBeenCalledWith({
      where: { purchaseId: 'purchase', venueId: 'venue', endedAt: null },
      data: { endedAt: expect.any(Date) },
    })
  })

  it('incomplete_expired (nunca se pagó): termina como hoy, también con planId', async () => {
    arrange(compra(), 'in_renewal', 'open')
    retrieveSub.mockResolvedValue(sub('incomplete_expired'))
    await expect(reconcileHybridInvoice('venue', 'purchase', 'in_renewal')).resolves.toEqual({ status: 'ENDED' })
    expect(terminoContratos()).toBe(true)
    expect(prismaMock.capabilityGrant.updateMany).toHaveBeenCalled()
  })

  it('regresión: un contrato clásico (sin planId) cancelado termina y revoca como hoy', async () => {
    arrange(compra({ planId: null }), 'in_renewal', 'paid')
    retrieveSub.mockResolvedValue(sub('canceled'))
    await expect(reconcileHybridInvoice('venue', 'purchase', 'in_renewal')).resolves.toEqual({ status: 'ENDED' })
    expect(terminoContratos()).toBe(true)
    expect(prismaMock.capabilityGrant.createMany).not.toHaveBeenCalled()
  })
})

describe('E3 · la primera factura de un plan v2 cambia el plan en la misma transacción', () => {
  // Ola r9 (C): «quién se queda» ya no viaja en el cambio: lo lee la entrega del contrato que manda (`seleccionPorAplicar`).
  it('los candados del plan van antes de la fila de la compra; el cambio recibe plan, apunte y el tope de antes', async () => {
    arrange(compra({ status: 'PAID' }), 'in_first')
    retrieveSub.mockResolvedValue(sub('active'))
    await expect(reconcileHybridInvoice('venue', 'purchase', 'in_first')).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(antes).toHaveBeenCalledWith(prismaMock, 'venue')
    expect(antes.mock.invocationCallOrder[0]).toBeLessThan(
      (prismaMock.hybridPurchase.findUniqueOrThrow as jest.Mock).mock.invocationCallOrder[0],
    )
    expect(cambio).toHaveBeenCalledWith(prismaMock, {
      venueId: 'venue',
      purchaseId: 'purchase',
      planId: 'BASICO_2',
      staffId: 'staff',
      cobroAlVencerId: 'apunte',
      origenes: [],
      topeAntes: 5,
    })
    // Antes de marcar la compra COMPLETED.
    expect(cambio.mock.invocationCallOrder[0]).toBeLessThan((prismaMock.hybridPurchase.update as jest.Mock).mock.invocationCallOrder[0])
    // El equipo ya se ajustó dentro: después del commit, sin la elección de la compra (sólo limpia lo de un plan clásico reemplazado).
    expect(settle).toHaveBeenCalledWith('venue', 'purchase', expect.objectContaining({ replaces: [] }))
    expect(settle.mock.calls[0][2].input.keepStaffVenueIds).toBeUndefined()
  })

  it('el webhook repetido (la compra ya COMPLETED) no vuelve a cambiar el plan', async () => {
    arrange(compra({ status: 'COMPLETED' }), 'in_first')
    retrieveSub.mockResolvedValue(sub('active'))
    await reconcileHybridInvoice('venue', 'purchase', 'in_first')
    expect(antes).not.toHaveBeenCalled()
    expect(cambio).not.toHaveBeenCalled()
  })

  it('una renovación no cambia el plan', async () => {
    arrange(compra({ status: 'PAID' }), 'in_renewal')
    retrieveSub.mockResolvedValue(sub('active'))
    await reconcileHybridInvoice('venue', 'purchase', 'in_renewal')
    expect(antes).not.toHaveBeenCalled()
    expect(cambio).not.toHaveBeenCalled()
    expect(terminarAlta).not.toHaveBeenCalled()
  })

  // Planes libres D2 (Codex código r1 #1): la compra que pagó el plan del alta la termina, después del commit (como H0 con el cobro).
  it('la primera factura entregada intenta terminar el alta de su negocio, después del commit', async () => {
    arrange(compra({ status: 'PAID' }), 'in_first')
    retrieveSub.mockResolvedValue(sub('active'))
    await expect(reconcileHybridInvoice('venue', 'purchase', 'in_first')).resolves.toMatchObject({ status: 'ACTIVE' })
    expect(terminarAlta).toHaveBeenCalledTimes(1)
    expect(terminarAlta).toHaveBeenCalledWith('venue', 'purchase')
    expect(terminarAlta.mock.invocationCallOrder[0]).toBeGreaterThan(
      (prismaMock.hybridPurchase.update as jest.Mock).mock.invocationCallOrder[0],
    )
  })

  it('regresión: la primera factura de una compra clásica no toca nada del plan v2 y conserva la elección de la compra', async () => {
    const clasica = compra({ status: 'PAID', planId: null })
    arrange(clasica, 'in_first')
    retrieveSub.mockResolvedValue(sub('active'))
    await reconcileHybridInvoice('venue', 'purchase', 'in_first')
    expect(antes).not.toHaveBeenCalled()
    expect(cambio).not.toHaveBeenCalled()
    expect(settle).toHaveBeenCalledWith('venue', 'purchase', clasica.quote)
  })
})

describe('E3 · contratosV2DeOrigenTerminados: los contratos v2 cuya suscripción Stripe ya canceló', () => {
  const vivos = [
    { id: 'hc_terminal', stripeSubscriptionId: 'sub_terminal' },
    { id: 'hc_viva', stripeSubscriptionId: 'sub_viva' },
    { id: 'hc_borrada', stripeSubscriptionId: 'sub_borrada' },
    { id: 'hc_reemplazada', stripeSubscriptionId: 'sub_reemplazada' },
  ]
  beforeEach(() => {
    prismaMock.hybridContract.findMany.mockReset().mockResolvedValue(vivos)
    retrieveSub.mockReset().mockImplementation(async (id: string) => {
      if (id === 'sub_borrada') throw Object.assign(new Error('no existe'), { code: 'resource_missing' })
      return { id, status: id === 'sub_terminal' ? 'canceled' : 'active' }
    })
  })

  it('terminal o borrada → se termina; viva → no; la que la compra reemplaza ni se consulta', async () => {
    await expect(contratosV2DeOrigenTerminados('venue', 'purchase', ['sub_reemplazada'])).resolves.toEqual(['hc_terminal', 'hc_borrada'])
    expect(prismaMock.hybridContract.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId: 'venue', planId: { not: null }, endedAt: null, purchaseId: { not: 'purchase' } },
        take: 9,
      }),
    )
    expect(retrieveSub).not.toHaveBeenCalledWith('sub_reemplazada', expect.anything(), expect.anything())
    expect(retrieveSub).toHaveBeenCalledWith('sub_terminal', {}, { timeout: 15000, maxNetworkRetries: 0 })
  })

  it('un error de Stripe que no es «no existe» detiene la entrega (se reintenta)', async () => {
    retrieveSub.mockRejectedValue(Object.assign(new Error('timeout'), { type: 'StripeConnectionError' }))
    await expect(contratosV2DeOrigenTerminados('venue', 'purchase', [])).rejects.toThrow('timeout')
  })
})
