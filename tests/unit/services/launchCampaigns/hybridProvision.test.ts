import { prismaMock } from '../../../__helpers__/setup'
const create = jest.fn()
const list = jest.fn()
const retrieve = jest.fn()
const productsCreate = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    products: { create: (...args: unknown[]) => productsCreate(...args) },
    subscriptions: {
      create: (...args: unknown[]) => create(...args),
      list: (...args: unknown[]) => list(...args),
      retrieve: (...args: unknown[]) => retrieve(...args),
    },
  },
  STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
}))
// El interruptor de la Task 24: apagado como en el código; el bloque de la revisión de versiones lo prende.
const mockInterruptor = { FUNCIONES_EDITABLES_LISTAS: false }
jest.mock('@/services/billing/funcionesListas', () => mockInterruptor)
const mockRepartos = jest.fn()
// Ola r5, seguimiento: el candado de la compra abierta es sólo de planes libres (prendido) y de una compra v2.
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
jest.mock('@/services/access/repartosDeLaOferta', () => ({ repartosPublicados: (...a: unknown[]) => mockRepartos(...a) }))
import { provisionHybridPurchase } from '@/services/launchCampaigns/hybridProvision.service'
import { funcionesClasicas, REPARTOS_V1, REPARTO_V1, type Repartos } from '@/services/access/repartoDePlanes'
const pub = { id: 'pub', definitionHash: 'pub-hash', stripePriceId: 'price_test', stripeProductId: 'prod_test' }
const purchase = {
  id: 'purchase',
  venueId: 'venue',
  status: 'ACCEPTED',
  acceptedAt: new Date(),
  stripeCustomerId: 'cus_test',
  stripeSubscriptionId: null,
  quoteHash: 'quote-hash',
  quote: {
    schemaVersion: 1,
    total: '379.50',
    credit: '0.00',
    dueNow: '379.50',
    sources: [],
    lines: [{ publicationId: 'pub', definitionHash: 'pub-hash', planTier: null, featureCodes: ['CFDI', 'LOYALTY_PROGRAM'] }],
  },
}
const sub = {
  id: 'sub_test',
  customer: 'cus_test',
  status: 'incomplete',
  metadata: { kind: 'HYBRID_PURCHASE', hybridPurchaseId: 'purchase', venueId: 'venue', quoteHash: 'quote-hash' },
  items: {
    has_more: false,
    data: [{ id: 'si_test', quantity: 1, price: { id: 'price_test' }, current_period_start: 100, current_period_end: 200 }],
  },
  latest_invoice: {
    id: 'in_test',
    customer: 'cus_test',
    currency: 'mxn',
    total: 37950,
    amount_due: 37950,
    status: 'open',
    auto_advance: false,
    attempted: false,
    hosted_invoice_url: 'https://invoice.stripe.com/i/test',
  },
}
beforeEach(() => {
  mockListos = false
  mockRepartos.mockReset().mockResolvedValue(REPARTOS_V1)
  prismaMock.hybridPurchase.findUnique.mockResolvedValue(purchase)
  prismaMock.hybridPurchase.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.hybridOfferPublication.findMany.mockResolvedValue([pub])
  prismaMock.hybridBillingOperation.upsert.mockImplementation(async ({ create: data }: any) => ({
    id: 'op',
    ...data,
    createdAt: new Date(),
    providerId: null,
  }))
  prismaMock.hybridBillingOperation.update.mockResolvedValue({})
  prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock))
  prismaMock.hybridContract.createMany.mockResolvedValue({ count: 1 })
  // Ola r5 (C): la compra sigue abierta bajo su candado de fila.
  prismaMock.$queryRaw.mockResolvedValue([{ status: 'ACCEPTED' }] as never)
  prismaMock.hybridContract.findMany.mockResolvedValue([
    { publicationId: 'pub', stripeItemId: 'si_test', featureCodes: ['CFDI', 'LOYALTY_PROGRAM'], planTier: null },
  ])
  prismaMock.activityLog.create.mockResolvedValue({})
  list.mockReset().mockResolvedValue({ data: [], has_more: false })
  retrieve.mockReset().mockResolvedValue(sub)
  create.mockReset().mockResolvedValue(sub)
})
describe('provisioning the accepted intent', () => {
  describe('hz:e5b93316:D6: el renglón de lo que se descuenta en la factura', () => {
    const PRODUCTO = 'avoqado_descuento_no_usado'
    const conCredito = { ...purchase, quote: { ...purchase.quote, credit: '100.00', dueNow: '279.50' } }
    const producto = () => create.mock.calls[0][0].add_invoice_items[0].price_data.product
    beforeEach(() => {
      productsCreate.mockReset().mockResolvedValue({ id: PRODUCTO })
      prismaMock.hybridPurchase.findUnique.mockResolvedValue(conCredito)
      prismaMock.hybridBillingOperation.findUnique.mockResolvedValue(null)
      create.mockResolvedValue({ ...sub, latest_invoice: { ...sub.latest_invoice, total: 27950, amount_due: 27950 } })
    })
    it('dice qué es, y no el nombre de una de las funciones que compró', async () => {
      await provisionHybridPurchase('venue', 'purchase')
      expect(productsCreate).toHaveBeenCalledWith(
        { id: PRODUCTO, name: 'Descuento por lo que ya habías pagado y no usaste' },
        { timeout: 15000, maxNetworkRetries: 0 },
      )
      expect(producto()).toBe(PRODUCTO)
    })
    it('si el producto ya estaba en Stripe, sigue; con otro error, no crea la suscripción', async () => {
      productsCreate.mockRejectedValue(Object.assign(new Error('ya existe'), { code: 'resource_already_exists' }))
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'PAYMENT_PENDING' })
      create.mockClear()
      productsCreate.mockRejectedValue(new Error('sin red'))
      await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
      expect(create).not.toHaveBeenCalled()
    })
    it('una compra que ya había empezado manda lo mismo que la primera vez', async () => {
      const guardada = { add_invoice_items: [{ price_data: { product: 'prod_test' } }] }
      prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN', request: guardada })
      await provisionHybridPurchase('venue', 'purchase')
      expect(producto()).toBe('prod_test')
      expect(productsCreate).not.toHaveBeenCalled()
    })
    it('sin nada que descontar no crea el producto ni lee la operación', async () => {
      prismaMock.hybridPurchase.findUnique.mockResolvedValue(purchase)
      create.mockResolvedValue(sub)
      prismaMock.hybridBillingOperation.findUnique.mockClear()
      await provisionHybridPurchase('venue', 'purchase')
      expect(create.mock.calls[0][0].add_invoice_items).toBeUndefined()
      expect(productsCreate).not.toHaveBeenCalled()
      expect(prismaMock.hybridBillingOperation.findUnique).not.toHaveBeenCalled()
    })
  })
  it('expires an untouched accepted purchase before recording any provider operation', async () => {
    const expired = { ...purchase, quotedById: 'staff', paymentExpiresAt: new Date(Date.now() - 1) }
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(expired)
    prismaMock.hybridPurchase.findUniqueOrThrow.mockResolvedValue(expired)
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue(null)
    prismaMock.hybridRedemption.findMany.mockResolvedValue([{ campaignId: 'campaign' }])
    prismaMock.hybridCampaign.updateMany.mockResolvedValue({ count: 1 })
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ purchaseId: 'purchase', status: 'EXPIRED' })
    expect(prismaMock.hybridBillingOperation.upsert).not.toHaveBeenCalled()
    expect(create).not.toHaveBeenCalled()
    expect(prismaMock.hybridRedemption.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'RELEASED' } }))
  })
  describe('🔴 Codex b23 r2 #2 y r3: la oferta cambió entre aceptar y abrir el pago', () => {
    const conPlan = {
      ...purchase,
      quotedById: 'staff',
      quote: { ...purchase.quote, offerVersion: 2, lines: [{ ...purchase.quote.lines[0], planTier: 'PRO' }] },
    }
    const version = (numero: number, pro: readonly string[] = REPARTO_V1.PRO) => ({
      numero,
      publicadaEn: new Date(2026, 10, numero),
      ...funcionesClasicas({ ...REPARTO_V1, PRO: pro }),
    })
    /** v3 mete CFDI a Pro y v4 lo saca: la vigente vuelve a ser igual a la aceptada, pero una intermedia cambió el plan. */
    const metioYSaco: Repartos = { vigente: 4, versiones: [version(1), version(2), version(3, [...REPARTO_V1.PRO, 'X_NUEVA']), version(4)] }
    const soloPrecio: Repartos = { vigente: 3, versiones: [version(1), version(2), version(3)] }
    beforeEach(() => {
      mockInterruptor.FUNCIONES_EDITABLES_LISTAS = true
      prismaMock.hybridPurchase.findUnique.mockResolvedValue(conPlan)
      prismaMock.hybridPurchase.findUniqueOrThrow.mockResolvedValue(conPlan)
      prismaMock.hybridBillingOperation.findUnique.mockResolvedValue(null)
      prismaMock.hybridRedemption.findMany.mockResolvedValue([])
      prismaMock.hybridContract.findMany.mockResolvedValue([
        { publicationId: 'pub', stripeItemId: 'si_test', featureCodes: ['CFDI', 'LOYALTY_PROGRAM'], planTier: 'PRO' },
      ])
    })
    afterEach(() => {
      mockInterruptor.FUNCIONES_EDITABLES_LISTAS = false
    })
    it('r4: con el interruptor apagado la revisión duerme: no lee la operación ni las versiones y sigue como antes', async () => {
      mockInterruptor.FUNCIONES_EDITABLES_LISTAS = false
      mockRepartos.mockResolvedValue(metioYSaco)
      prismaMock.hybridBillingOperation.findUnique.mockClear()
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'PAYMENT_PENDING' })
      expect(mockRepartos).not.toHaveBeenCalled()
      expect(prismaMock.hybridBillingOperation.findUnique).not.toHaveBeenCalled()
    })
    it('una versión posterior cambió las funciones del plan y no hay intento en Stripe: se vence, sin abrir ningún cobro', async () => {
      mockRepartos.mockResolvedValue(metioYSaco)
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ purchaseId: 'purchase', status: 'EXPIRED' })
      expect(prismaMock.hybridBillingOperation.upsert).not.toHaveBeenCalled()
      expect(create).not.toHaveBeenCalled()
    })
    it('r3: una publicación que deja igual las funciones del plan (precio, prueba) NO vence la compra aceptada', async () => {
      mockRepartos.mockResolvedValue(soloPrecio)
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'PAYMENT_PENDING' })
      expect(create).toHaveBeenCalledTimes(1)
    })
    it('r3: una operación anotada que nunca creó nada en Stripe tampoco abre el primer cobro', async () => {
      mockRepartos.mockResolvedValue(metioYSaco)
      prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN' })
      await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toBeDefined()
      expect(create).not.toHaveBeenCalled()
    })
    it('r3: con el intento ya en Stripe se recupera sin leer las versiones, aunque esa lectura falle', async () => {
      mockRepartos.mockRejectedValue(new Error('sin base'))
      prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN' })
      list.mockResolvedValue({ data: [sub], has_more: false })
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'PAYMENT_PENDING' })
      expect(create).not.toHaveBeenCalled()
    })
    it('Codex r1 #1: si la revisión previa tarda y la llave pasa sus 23 h, no se crea la suscripción', async () => {
      const ahora = Date.now()
      const reloj = jest.spyOn(Date, 'now').mockReturnValue(ahora)
      prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN', createdAt: new Date(ahora) })
      mockRepartos.mockImplementation(async () => {
        reloj.mockReturnValue(ahora + 23.5 * 3600000)
        return soloPrecio
      })
      try {
        await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
        expect(create).not.toHaveBeenCalled()
      } finally {
        reloj.mockRestore()
      }
    })
    it('un carrito sin plan sigue aunque el plan haya cambiado', async () => {
      mockRepartos.mockResolvedValue(metioYSaco)
      prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...purchase, quote: { ...purchase.quote, offerVersion: 2 } })
      prismaMock.hybridContract.findMany.mockResolvedValue([
        { publicationId: 'pub', stripeItemId: 'si_test', featureCodes: ['CFDI', 'LOYALTY_PROGRAM'], planTier: null },
      ])
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'PAYMENT_PENDING' })
    })
  })
  describe('🔴 Task 24 (Codex b23 r4 #1): una operación anotada que nunca dejó nada en Stripe', () => {
    const hace = (horas: number) => new Date(Date.now() - horas * 3600000)
    const vencida = { ...purchase, quotedById: 'staff', paymentExpiresAt: hace(30) }
    beforeEach(() => {
      prismaMock.hybridPurchase.findUnique.mockResolvedValue(vencida)
      prismaMock.hybridPurchase.findUniqueOrThrow.mockResolvedValue(vencida)
      prismaMock.hybridRedemption.findMany.mockResolvedValue([{ campaignId: 'campaign' }])
      prismaMock.hybridCampaign.updateMany.mockResolvedValue({ count: 1 })
    })
    it('pasada la ventana en que Stripe aún podía crearla (24 h) y sin nada en Stripe: se vence y libera su lugar de campaña', async () => {
      prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN', createdAt: hace(25) })
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ purchaseId: 'purchase', status: 'EXPIRED' })
      expect(list).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_test', status: 'all' }), expect.anything())
      expect(create).not.toHaveBeenCalled()
      expect(prismaMock.hybridBillingOperation.upsert).not.toHaveBeenCalled()
      expect(prismaMock.hybridRedemption.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: 'RELEASED' } }))
    })
    it('Codex r1 #3: si Stripe no contesta al revisar, no se libera nada y el dueño ve el aviso de siempre (409), no un 500', async () => {
      prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN', createdAt: hace(25) })
      list.mockRejectedValue(new Error('timeout'))
      await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
      expect(prismaMock.hybridRedemption.updateMany).not.toHaveBeenCalled()
    })
    it('dentro de la ventana todavía puede crearse con su llave: no se vence', async () => {
      prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN', createdAt: hace(22) })
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'PAYMENT_PENDING' })
      expect(prismaMock.hybridRedemption.updateMany).not.toHaveBeenCalled()
    })
    it('pasada la ventana, si Stripe sí tiene la suscripción de este intento, se recupera y no se libera nada', async () => {
      prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN', createdAt: hace(25) })
      list.mockResolvedValue({ data: [sub], has_more: false })
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'PAYMENT_PENDING' })
      expect(create).not.toHaveBeenCalled()
      expect(prismaMock.hybridRedemption.updateMany).not.toHaveBeenCalled()
    })
  })
  it('recovers a provider operation after the payment window instead of freeing uncertain payment', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...purchase, paymentExpiresAt: new Date(Date.now() - 1) })
    prismaMock.hybridBillingOperation.findUnique.mockResolvedValue({ providerId: null, status: 'UNKNOWN' })
    list.mockResolvedValue({ data: [sub], has_more: false })
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'PAYMENT_PENDING' })
    expect(create).not.toHaveBeenCalled()
    expect(prismaMock.hybridRedemption.updateMany).not.toHaveBeenCalled()
  })
  it('Codex r2 #1: si el intento se cerró mientras tanto, no se enseña la liga de pago', async () => {
    prismaMock.hybridPurchase.updateMany.mockResolvedValue({ count: 0 })
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ paymentUrl: null })
  })
  it('🔴 (hz:e5b93316:D3) una compra v1 (Plan Básico) que se canceló o venció mientras se preparaba no recibe contratos, con el interruptor prendido o apagado', async () => {
    for (const listos of [false, true])
      for (const status of ['CANCELLED', 'EXPIRED']) {
        mockListos = listos
        prismaMock.hybridContract.createMany.mockClear()
        prismaMock.$queryRaw.mockClear().mockResolvedValue([{ status }] as never)
        await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ paymentUrl: null })
        expect(prismaMock.hybridContract.createMany).not.toHaveBeenCalled()
        expect((prismaMock.$queryRaw.mock.calls[0][0] as string[]).join('?')).toContain('FOR UPDATE')
      }
  })
  it('opens one human-confirmed invoice for N grants without enabling them before payment', async () => {
    const result = await provisionHybridPurchase('venue', 'purchase')
    expect(result).toMatchObject({ status: 'PAYMENT_PENDING', paymentUrl: sub.latest_invoice.hosted_invoice_url })
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        payment_behavior: 'default_incomplete',
        customer: 'cus_test',
        payment_settings: { save_default_payment_method: 'on_subscription', payment_method_types: ['card'] },
      }),
      expect.objectContaining({ idempotencyKey: 'hybrid:op' }),
    )
    expect(prismaMock.hybridBillingOperation.upsert.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0])
    expect(prismaMock.capabilityGrant.createMany).not.toHaveBeenCalled()
  })
  it('🔴 Codex b23 #4: the contract is dated at the acceptance (checked under the offer lock), not at its insertion', async () => {
    const acceptedAt = new Date('2026-11-20T10:00:00.000Z')
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...purchase, acceptedAt })
    await provisionHybridPurchase('venue', 'purchase')
    const rows = (prismaMock.hybridContract.createMany.mock.calls[0][0] as { data: Array<{ createdAt?: Date }> }).data
    expect(rows.map(row => row.createdAt)).toEqual([acceptedAt])
  })
  it('without an acceptance date the contract keeps the insertion date', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...purchase, acceptedAt: null })
    await provisionHybridPurchase('venue', 'purchase')
    const rows = (prismaMock.hybridContract.createMany.mock.calls[0][0] as { data: Array<{ createdAt?: Date }> }).data
    expect(rows[0]).not.toHaveProperty('createdAt')
  })
  it('recovers the same subscription after a lost create response', async () => {
    list.mockResolvedValue({ data: [sub], has_more: false })
    await provisionHybridPurchase('venue', 'purchase')
    expect(create).not.toHaveBeenCalled()
    expect(retrieve).toHaveBeenCalledWith('sub_test', expect.anything(), expect.anything())
  })
  it('does not expose a payable link if Stripe changed the total or customer', async () => {
    create.mockResolvedValueOnce({ ...sub, latest_invoice: { ...sub.latest_invoice, amount_due: 37951 } })
    await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toThrow()
    expect(prismaMock.hybridContract.createMany).not.toHaveBeenCalled()
  })
  it('does not start a subscription for a quote that was never accepted', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValueOnce({ ...purchase, status: 'QUOTED' })
    await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toThrow()
    expect(create).not.toHaveBeenCalled()
  })
  it('continues an accepted purchase even when new sales are paused', async () => {
    process.env.HYBRID_BILLING_ENABLED = 'false'
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ purchaseId: 'purchase' })
    delete process.env.HYBRID_BILLING_ENABLED
  })
  it('rejects duplicated provider prices that omit another purchased offer', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({
      ...purchase,
      quote: {
        ...purchase.quote,
        lines: [...purchase.quote.lines, { ...purchase.quote.lines[0], publicationId: 'pub2', definitionHash: 'pub2-hash' }],
      },
    })
    prismaMock.hybridOfferPublication.findMany.mockResolvedValue([
      pub,
      { ...pub, id: 'pub2', definitionHash: 'pub2-hash', stripePriceId: 'price_second' },
    ])
    create.mockResolvedValue({
      ...sub,
      items: { has_more: false, data: [...sub.items.data, { ...sub.items.data[0], id: 'si_duplicate' }] },
    })
    await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toMatchObject({ cause: { code: 'HYBRID_INVOICE_MISMATCH' } })
    expect(prismaMock.hybridContract.createMany).not.toHaveBeenCalled()
  })
  it('does not silently accept a conflicting contract after an idempotent insert', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([])
    await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toThrow()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })
  it('does not audit unchanged payment-status polling', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({
      ...purchase,
      status: 'PAYMENT_PENDING',
      stripeSubscriptionId: sub.id,
      initialInvoiceId: sub.latest_invoice.id,
    })
    await provisionHybridPurchase('venue', 'purchase')
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })
})

describe('Planes libres E3: los contratos de un plan v2 (línea PLAN:<id>)', () => {
  const planTerms = { ...purchase.quote.lines[0], planTier: null }
  const definicion = (o: Record<string, unknown> = {}) => ({
    schemaVersion: 1,
    kind: 'PLAN',
    planId: 'BASICO_2',
    usuarios: 3,
    terms: {
      currency: 'MXN',
      interval: 'MONTHLY',
      price: 578.84,
      taxIncluded: true,
      promotionCycles: null,
      renewal: { kind: 'SAME_PRICE' },
    },
    ...o,
  })
  const conPlan = (offerVersion?: number) => ({
    ...purchase,
    quotedById: 'staff',
    quote: {
      ...purchase.quote,
      ...(offerVersion ? { offerVersion } : {}),
      lines: [{ ...planTerms, planId: 'BASICO_2', featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'] }],
    },
  })
  const guardado = { publicationId: 'pub', stripeItemId: 'si_test', featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'], planTier: null }
  beforeEach(() => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(conPlan())
    prismaMock.hybridOfferPublication.findMany.mockResolvedValue([{ ...pub, definition: definicion() }])
    prismaMock.planOfferVersion.findMany.mockResolvedValue([{ number: 4 }, { number: 3 }])
    prismaMock.hybridContract.findMany.mockResolvedValue([{ ...guardado, planId: 'BASICO_2', ofertaNumero: 4, seatCap: 3 }])
    prismaMock.venue.updateMany.mockResolvedValue({ count: 1 })
  })
  const filas = () => (prismaMock.hybridContract.createMany.mock.calls[0][0] as { data: Array<Record<string, unknown>> }).data

  it('🔴 (ola r5, C) una compra v2 que se canceló o venció mientras tanto no recibe contratos (candado de fila primero), ni enseña la liga', async () => {
    mockListos = true
    for (const status of ['CANCELLED', 'EXPIRED']) {
      prismaMock.hybridContract.createMany.mockClear()
      prismaMock.$queryRaw.mockResolvedValue([{ status }] as never)
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ paymentUrl: null })
      expect(prismaMock.hybridContract.createMany).not.toHaveBeenCalled()
    }
    const sql = (prismaMock.$queryRaw.mock.calls[0][0] as string[]).join('?')
    expect(sql).toContain('FOR UPDATE')
  })

  it('(hz:e5b93316:D3) con planes libres apagado, una compra v2 cancelada mientras tanto tampoco recibe contratos', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ status: 'CANCELLED' }] as never)
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ paymentUrl: null })
    expect(prismaMock.hybridContract.createMany).not.toHaveBeenCalled()
  })

  it('cada contrato copia planId, ofertaNumero (la versión más nueva que lista la publicación) y seatCap; planTier null', async () => {
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'PAYMENT_PENDING' })
    expect(filas()[0]).toMatchObject({ planId: 'BASICO_2', ofertaNumero: 4, seatCap: 3, planTier: null })
    expect(prismaMock.planOfferVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: { in: ['PUBLISHED', 'SUPERSEDED'] },
          number: { not: null },
          hybridPublicationIds: { path: ['BASICO_2'], equals: 'pub' },
        },
      }),
    )
  })

  it('con la versión aceptada en la cotización (y que la lista), ésa', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(conPlan(3))
    prismaMock.hybridContract.findMany.mockResolvedValue([{ ...guardado, planId: 'BASICO_2', ofertaNumero: 3, seatCap: 3 }])
    await provisionHybridPurchase('venue', 'purchase')
    expect(filas()[0]).toMatchObject({ ofertaNumero: 3 })
  })

  it('(Codex b1e r1 #3) la compra de un apunte: la versión que guardó el apunte, aunque una más nueva liste la misma publicación', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...conPlan(), cobroAlVencerId: 'cav_1' })
    // M5: el apunte se lee con el negocio de la compra (el de otro negocio con el mismo id no cuenta).
    prismaMock.cobroAlVencer.findFirst.mockImplementation((async ({ where }: any) =>
      where.id === 'cav_1' && where.venueId === 'venue' ? { ofertaNumero: 3 } : null) as never)
    prismaMock.hybridContract.findMany.mockResolvedValue([{ ...guardado, planId: 'BASICO_2', ofertaNumero: 3, seatCap: 3 }])
    await provisionHybridPurchase('venue', 'purchase')
    expect(filas()[0]).toMatchObject({ ofertaNumero: 3 })
  })

  // Ola r3 #1 (Codex b1e r2): la titular que recompra sin apunte lleva SU versión en la cotización; su contrato nuevo la conserva aunque
  // una versión más nueva liste la misma publicación («Paga 12 meses» cotiza después con la versión del contrato).
  it('(ola r3 #1) la compra de la titular: la versión de su contrato, aunque una más nueva liste la misma publicación', async () => {
    const titular = conPlan()
    prismaMock.hybridPurchase.findUnique.mockResolvedValue({ ...titular, quote: { ...titular.quote, versionDeLaTitular: 3 } })
    prismaMock.hybridContract.findMany.mockResolvedValue([{ ...guardado, planId: 'BASICO_2', ofertaNumero: 3, seatCap: 3 }])
    await provisionHybridPurchase('venue', 'purchase')
    expect(filas()[0]).toMatchObject({ ofertaNumero: 3 })
    expect(prismaMock.planOfferVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ number: 3, hybridPublicationIds: { path: ['BASICO_2'], equals: 'pub' } }),
      }),
    )
  })

  it('(ola r3 #1) la compra conoce su versión y ésa no lista la publicación: no se abre ningún cobro (nunca «la más nueva»)', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(conPlan(2))
    prismaMock.planOfferVersion.findMany.mockResolvedValue([{ number: 4 }, { number: 3 }])
    await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toMatchObject({ code: 'HYBRID_PRICE_MISMATCH' })
    expect(create).not.toHaveBeenCalled()
  })

  it('por año busca la lista anual; sin tope de usuarios, seatCap null', async () => {
    prismaMock.hybridOfferPublication.findMany.mockResolvedValue([
      { ...pub, definition: definicion({ usuarios: null, terms: { ...definicion().terms, interval: 'YEARLY' } }) },
    ])
    prismaMock.hybridContract.findMany.mockResolvedValue([{ ...guardado, planId: 'BASICO_2', ofertaNumero: 4, seatCap: null }])
    await provisionHybridPurchase('venue', 'purchase')
    expect(filas()[0]).toMatchObject({ seatCap: null })
    expect(prismaMock.planOfferVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ hybridPublicationIds: { path: ['BASICO_2:YEARLY'], equals: 'pub' } }) }),
    )
  })

  it('marca el negocio con contratos nuevos en la misma transacción (D8)', async () => {
    await provisionHybridPurchase('venue', 'purchase')
    expect(prismaMock.venue.updateMany).toHaveBeenCalledWith({
      where: { id: 'venue', conContratosNuevos: false },
      data: { conContratosNuevos: true },
    })
  })

  it('ninguna versión lista la publicación: no se abre ningún cobro', async () => {
    prismaMock.planOfferVersion.findMany.mockResolvedValue([])
    await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toMatchObject({ code: 'HYBRID_PRICE_MISMATCH' })
    expect(create).not.toHaveBeenCalled()
  })

  it('la publicación no es de ese plan: no se abre ningún cobro', async () => {
    prismaMock.hybridOfferPublication.findMany.mockResolvedValue([{ ...pub, definition: definicion({ planId: 'PRO' }) }])
    await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toMatchObject({ code: 'HYBRID_PRICE_MISMATCH' })
    expect(create).not.toHaveBeenCalled()
  })

  it('un contrato guardado con otro tope no pasa la verificación', async () => {
    prismaMock.hybridContract.findMany.mockResolvedValue([{ ...guardado, planId: 'BASICO_2', ofertaNumero: 4, seatCap: 5 }])
    await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toMatchObject({ code: 'HYBRID_CONTRACT_MISMATCH' })
  })

  it('regresión: un carrito sin plan v2 no lee versiones ni marca el negocio', async () => {
    prismaMock.hybridPurchase.findUnique.mockResolvedValue(purchase)
    prismaMock.hybridOfferPublication.findMany.mockResolvedValue([pub])
    prismaMock.hybridContract.findMany.mockResolvedValue([{ ...guardado, featureCodes: ['CFDI', 'LOYALTY_PROGRAM'] }])
    await provisionHybridPurchase('venue', 'purchase')
    expect(prismaMock.planOfferVersion.findMany).not.toHaveBeenCalled()
    expect(prismaMock.venue.updateMany).not.toHaveBeenCalled()
    expect(filas()[0]).not.toHaveProperty('planId')
  })
})
