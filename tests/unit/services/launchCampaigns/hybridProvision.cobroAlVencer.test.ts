/**
 * Planes libres E6 (R38, R40, R41, R43, R45): el paso que cobra la compra de un apunte (`cobroSinLaDuena`) respeta el tope
 * (`importeMaximoCents`) y el plazo (fin de la cobertura + 3 días). Stripe es una falsa en memoria (una suscripción y su factura) y el
 * diario de pasos (`HybridBillingOperation`) sobrevive entre llamadas, como las filas: así se prueba retomar después del corte.
 * La cobertura (`loQueVence`) y el reloj se simulan; los correos sólo se registran.
 */
import { prismaMock } from '../../../__helpers__/setup'

const s = {
  subsList: jest.fn(),
  subsCreate: jest.fn(),
  subsRetrieve: jest.fn(),
  subsCancel: jest.fn(),
  invoicePay: jest.fn(),
  invoiceRetrieve: jest.fn(),
  invoiceList: jest.fn(),
  invoiceUpdate: jest.fn(),
  invoiceFinalize: jest.fn(),
  invoiceVoid: jest.fn(),
}
jest.mock('@/services/stripe.service', () => ({
  stripe: {
    customers: { listBalanceTransactions: jest.fn().mockResolvedValue({ data: [], has_more: false }) },
    subscriptions: {
      list: (...a: unknown[]) => s.subsList(...a),
      create: (...a: unknown[]) => s.subsCreate(...a),
      retrieve: (...a: unknown[]) => s.subsRetrieve(...a),
      cancel: (...a: unknown[]) => s.subsCancel(...a),
    },
    invoices: {
      pay: (...a: unknown[]) => s.invoicePay(...a),
      retrieve: (...a: unknown[]) => s.invoiceRetrieve(...a),
      list: (...a: unknown[]) => s.invoiceList(...a),
      update: (...a: unknown[]) => s.invoiceUpdate(...a),
      finalizeInvoice: (...a: unknown[]) => s.invoiceFinalize(...a),
      voidInvoice: (...a: unknown[]) => s.invoiceVoid(...a),
    },
  },
  STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
}))
const mockLoQueVence = jest.fn()
const mockCandados = jest.fn()
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  loQueVence: (...a: unknown[]) => mockLoQueVence(...a),
  tomarCandadosDelPlan: (...a: unknown[]) => mockCandados(...a),
}))
const mockMandar = jest.fn()
const mockRegistrar = jest.fn()
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({
  ...jest.requireActual('@/services/planesLibres/avisosDelPlan.service'),
  mandarAviso: (...a: unknown[]) => mockMandar(...a),
  registrarAviso: (...a: unknown[]) => mockRegistrar(...a),
}))
const mockReconcile = jest.fn()
jest.mock('@/services/launchCampaigns/hybridDelivery.service', () => ({
  reconcileHybridInvoice: (...a: unknown[]) => mockReconcile(...a),
}))
jest.mock('@/services/launchCampaigns/hybridSources', () => ({ readHybridCreditSource: jest.fn() }))

import { cerrarCompraDeApunte, cerrarFacturasSinPagar, provisionHybridPurchase } from '@/services/launchCampaigns/hybridProvision.service'
import { reconcileHybridPurchase } from '@/services/launchCampaigns/hybridLifecycle.service'

const CODES = ['ADVANCED_REPORTS', 'CFDI']
const PUB = 'cm123456789012345678901234'
/** El plan termina el 4-ene a las 23:59 de Ciudad de México; el plazo, 3 días después. */
const FIN = new Date('2027-01-05T05:59:00.000Z')
const CORTE = FIN.getTime() + 3 * 86_400_000
const EN_PLAZO = new Date(FIN.getTime() + 4 * 60_000)
const ANTES_DEL_CORTE = new Date(CORTE - 60_000)
const DESPUES_DEL_CORTE = new Date(CORTE + 60_000)
const EL_4_ENE = new Date('2027-01-04T00:00:00.000Z')
/** Un prepago confirmado alarga la cobertura un mes. */
const NUEVO_FIN = new Date(FIN.getTime() + 30 * 86_400_000)
const conCobertura = (fin: Date) => mockLoQueVence.mockResolvedValue({ fin, manda: null, alFin: null, quedaClasico: false })

type Row = Record<string, any>
let compra: Row
let apunte: Row
let ops: Record<string, Row>
let sub: Row
let inv: Row

const line = { publicationId: PUB, definitionHash: 'b'.repeat(64), planTier: null, featureCodes: CODES }
const nuevaCompra = (extra: Row = {}): Row => ({
  id: 'purchase',
  venueId: 'venue',
  status: 'ACCEPTED',
  acceptedAt: new Date('2027-01-05T06:00:00.000Z'),
  quotedById: 'SYSTEM',
  stripeCustomerId: 'cus_test',
  stripeSubscriptionId: null,
  initialInvoiceId: null,
  paymentExpiresAt: null,
  quoteHash: 'quote-hash',
  cobroSinLaDuena: true,
  importeMaximoCents: 57884,
  cobroAlVencerId: 'apunte',
  quote: {
    schemaVersion: 1,
    total: '578.84',
    credit: '0.00',
    dueNow: '578.84',
    sources: [],
    lines: [line],
    paymentMethodId: 'pm_saved',
  },
  ...extra,
})

const conFactura = () => ({ ...sub, latest_invoice: { ...inv } })
const coincide = (where: Row, row: Row) =>
  Object.entries(where).every(([k, v]) => {
    if (v && typeof v === 'object' && 'in' in v) return (v.in as unknown[]).includes(row[k])
    return row[k] === v
  })

/** El objeto sin una de sus llaves. */
const sin = (o: any, llave: string) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== llave)) as any

beforeEach(() => {
  jest.useFakeTimers({ now: EN_PLAZO, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] })
  compra = nuevaCompra()
  apunte = { id: 'apunte', venueId: 'venue', purchaseId: 'purchase', estado: 'COBRANDO', revision: 2, importeCents: 57884 }
  ops = {}
  sub = {
    id: 'sub_basic',
    customer: 'cus_test',
    status: 'incomplete',
    metadata: { kind: 'HYBRID_PURCHASE', hybridPurchaseId: 'purchase', venueId: 'venue', quoteHash: 'quote-hash' },
    items: { has_more: false, data: [{ id: 'si_basic', quantity: 1, price: { id: 'price_basic' }, current_period_start: 100 }] },
  }
  inv = {
    id: 'in_basic',
    customer: 'cus_test',
    currency: 'mxn',
    total: 57884,
    amount_due: 57884,
    status: 'open',
    attempted: false,
    auto_advance: false,
    hosted_invoice_url: 'https://invoice.stripe.com/i/basic',
    parent: { subscription_details: { subscription: 'sub_basic' } },
  }

  mockLoQueVence.mockReset().mockResolvedValue({ fin: FIN, manda: null, alFin: null, quedaClasico: false })
  mockCandados.mockReset().mockResolvedValue(true)
  mockMandar.mockReset().mockResolvedValue(true)
  mockRegistrar.mockReset().mockResolvedValue(undefined)
  mockReconcile.mockReset().mockResolvedValue({ status: 'ACTIVE' })

  prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock))
  // Ola r5 (C): la compra sigue abierta bajo su candado de fila.
  prismaMock.$queryRaw.mockResolvedValue([{ status: 'ACCEPTED' }] as never)
  prismaMock.hybridPurchase.findUnique.mockImplementation(async () => ({ ...compra }))
  prismaMock.hybridPurchase.findUniqueOrThrow.mockImplementation(async () => ({ ...compra }))
  prismaMock.hybridPurchase.updateMany.mockImplementation(async ({ where, data }: any) => {
    if (!coincide(sin(where, 'venueId'), compra)) return { count: 0 }
    Object.assign(compra, data)
    return { count: 1 }
  })
  prismaMock.hybridPurchase.update.mockImplementation(async ({ data }: any) => Object.assign(compra, data))
  prismaMock.hybridBillingOperation.upsert.mockImplementation(async ({ create: data }: any) => {
    ops[data.step] ??= { id: `op-${data.step}`, ...data, createdAt: new Date(), providerId: null }
    return ops[data.step]
  })
  prismaMock.hybridBillingOperation.findUnique.mockImplementation(async ({ where }: any) => ops[where.purchaseId_step.step] ?? null)
  prismaMock.hybridBillingOperation.update.mockImplementation(async ({ where, data }: any) => {
    const hit = Object.values(ops).find(o => o.id === where.id)
    if (hit) Object.assign(hit, data)
    return hit
  })
  prismaMock.hybridOfferPublication.findMany.mockResolvedValue([
    { id: PUB, definitionHash: line.definitionHash, stripePriceId: 'price_basic', stripeProductId: 'prod_basic', definition: {} },
  ] as any)
  prismaMock.hybridContract.createMany.mockResolvedValue({ count: 1 })
  prismaMock.hybridContract.findMany.mockResolvedValue([
    { publicationId: PUB, stripeItemId: 'si_basic', featureCodes: CODES, planTier: null },
  ] as any)
  prismaMock.hybridRedemption.findMany.mockResolvedValue([])
  prismaMock.activityLog.create.mockResolvedValue({} as any)
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
  prismaMock.cobroAlVencer.findFirst.mockImplementation(async () => ({ ...apunte }))
  prismaMock.cobroAlVencer.updateMany.mockImplementation(async ({ where, data }: any) => {
    if (!coincide(sin(where, 'venueId'), apunte)) return { count: 0 }
    Object.assign(apunte, sin(data, 'revision'))
    apunte.revision += 1
    return { count: 1 }
  })

  // Stripe en memoria: la suscripción nace `incomplete` con su factura abierta y SIN cobrar (`default_incomplete`).
  s.subsList.mockReset().mockImplementation(async () => ({ data: ops.SUBSCRIPTION?.providerId ? [sub] : [], has_more: false }))
  s.subsCreate.mockReset().mockImplementation(async () => conFactura())
  s.subsRetrieve
    .mockReset()
    .mockImplementation(async (_id: string, params?: { expand?: string[] }) =>
      params?.expand ? conFactura() : { ...sub, latest_invoice: inv.id },
    )
  s.subsCancel.mockReset().mockImplementation(async () => Object.assign(sub, { status: 'canceled' }) && { ...sub })
  s.invoiceRetrieve.mockReset().mockImplementation(async () => ({ ...inv }))
  s.invoiceList.mockReset().mockImplementation(async () => ({ data: [{ ...inv }], has_more: false }))
  s.invoiceUpdate.mockReset().mockImplementation(async (_id: string, body: Row) => Object.assign(inv, body) && { ...inv })
  s.invoiceFinalize.mockReset().mockImplementation(async () => Object.assign(inv, { status: 'open' }) && { ...inv })
  s.invoiceVoid.mockReset().mockImplementation(async () => Object.assign(inv, { status: 'void' }) && { ...inv })
  s.invoicePay.mockReset().mockImplementation(async () => Object.assign(inv, { status: 'paid', attempted: true }) && { ...inv })
})

afterEach(() => jest.useRealTimers())

const pagosEnviados = () => s.invoicePay.mock.calls.length

describe('E6 · el paso que cobra la compra de un apunte', () => {
  it('interrumpido ANTES de enviar invoices.pay y retomado después del corte: no cobra, anula y VENCIDO', async () => {
    jest.setSystemTime(ANTES_DEL_CORTE)
    // El proceso muere al releer la factura dentro de `perform`, justo antes de `invoices.pay`.
    s.invoiceRetrieve.mockImplementationOnce(async () => ({ ...inv })).mockRejectedValueOnce(new Error('ECONNRESET'))
    await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    expect(ops.PAY_INVOICE).toBeDefined()
    expect(pagosEnviados()).toBe(0)

    jest.setSystemTime(DESPUES_DEL_CORTE)
    mockLoQueVence.mockResolvedValue({ fin: FIN, manda: null, alFin: null, quedaClasico: false })
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'CANCELLED', paymentUrl: null })
    expect(pagosEnviados()).toBe(0)
    expect(inv.status).toBe('void')
    expect(s.subsCancel).toHaveBeenCalledWith('sub_basic', { invoice_now: false, prorate: false }, expect.anything())
    expect(compra.status).toBe('CANCELLED')
    expect(apunte.estado).toBe('VENCIDO')
    expect(mockMandar).not.toHaveBeenCalled()
  })

  it('respuesta perdida DESPUÉS de que Stripe aceptó el cargo, retomado después del corte: lee pagada y entrega', async () => {
    jest.setSystemTime(ANTES_DEL_CORTE)
    s.invoicePay.mockImplementationOnce(async () => {
      Object.assign(inv, { status: 'paid', attempted: true })
      throw Object.assign(new Error('socket hang up'), { type: 'StripeConnectionError' })
    })
    await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    expect(compra.stripeSubscriptionId).toBe('sub_basic')
    expect(compra.initialInvoiceId).toBeNull()

    jest.setSystemTime(DESPUES_DEL_CORTE)
    await provisionHybridPurchase('venue', 'purchase')
    expect(pagosEnviados()).toBe(1) // sólo el de antes del corte: pasado el plazo sólo se lee
    expect(s.invoiceVoid).not.toHaveBeenCalled()
    expect(s.subsCancel).not.toHaveBeenCalled()
    expect(mockReconcile).toHaveBeenCalledWith('venue', 'purchase', 'in_basic', expect.any(Function))
    expect(compra).toMatchObject({ status: 'PAID', initialInvoiceId: 'in_basic' })
    expect(apunte.estado).toBe('COBRANDO') // la entrega lo pasa a HECHO
  })

  it('amount_due mayor al tope: no paga, REVISAR y correo con el importe nuevo', async () => {
    compra = nuevaCompra({ importeMaximoCents: 49900 })
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'CANCELLED' })
    expect(pagosEnviados()).toBe(0)
    expect(inv.status).toBe('void')
    expect(compra.status).toBe('CANCELLED')
    expect(apunte.estado).toBe('REVISAR')
    expect(mockRegistrar).toHaveBeenCalledWith('venue', 'IMPORTE_CAMBIO', EL_4_ENE, prismaMock, 57884)
    expect(mockMandar).toHaveBeenCalledWith('venue', 'IMPORTE_CAMBIO', EL_4_ENE, { importeCents: 57884 })
  })

  it('certificación que no cuadra en una compra de apunte: REVISAR, no «Aún no pudimos confirmar el resultado»', async () => {
    inv.total = 60000
    inv.amount_due = 60000
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'CANCELLED' })
    expect(pagosEnviados()).toBe(0)
    expect(compra.stripeSubscriptionId).toBe('sub_basic')
    expect(inv.status).toBe('void')
    expect(apunte.estado).toBe('REVISAR')
    expect(mockMandar).toHaveBeenCalledWith('venue', 'IMPORTE_CAMBIO', EL_4_ENE, { importeCents: 60000 })
  })

  it('rechazo del banco: factura abierta, FALLO y correo de cobro fallido', async () => {
    s.invoicePay.mockImplementationOnce(async () => {
      Object.assign(inv, { attempted: true })
      throw Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError' })
    })
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'PAYMENT_PENDING' })
    expect(s.invoicePay).toHaveBeenCalledWith(
      'in_basic',
      { payment_method: 'pm_saved', off_session: true },
      expect.objectContaining({ idempotencyKey: 'hybrid:op-PAY_INVOICE' }),
    )
    expect(inv.status).toBe('open')
    expect(s.invoiceVoid).not.toHaveBeenCalled()
    expect(compra.status).toBe('PAYMENT_PENDING')
    expect(apunte.estado).toBe('FALLO')
    expect(mockRegistrar).toHaveBeenCalledWith('venue', 'COBRO_FALLIDO', EL_4_ENE, prismaMock, undefined)
    expect(mockMandar).toHaveBeenCalledWith('venue', 'COBRO_FALLIDO', EL_4_ENE, { importeCents: undefined })
  })

  // Revisión de la ola r1, M5: la versión de la oferta se lee del apunte DEL NEGOCIO de la compra (filtro de tenant); el de otro
  // negocio con el mismo id no aporta su versión.
  it('M5: la versión guardada del apunte se lee con el negocio de la compra', async () => {
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'ACTIVATION_PENDING' })
    const deLaVersion = [
      ...(prismaMock.cobroAlVencer.findUnique as jest.Mock).mock.calls,
      ...(prismaMock.cobroAlVencer.findFirst as jest.Mock).mock.calls,
    ].filter(([a]: any) => a?.select?.ofertaNumero)
    expect(deLaVersion).toEqual([[{ where: { id: 'apunte', venueId: 'venue' }, select: { ofertaNumero: true } }]])
  })

  it('el plazo pasa DENTRO de la llamada, mientras recover espera: perform no llama invoices.pay', async () => {
    jest.setSystemTime(ANTES_DEL_CORTE)
    // `recover` lee la factura (lento): cuando contesta ya pasó el corte. `perform` vuelve a mirar el reloj.
    s.invoiceRetrieve.mockImplementationOnce(async () => {
      jest.setSystemTime(DESPUES_DEL_CORTE)
      return { ...inv }
    })
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'CANCELLED' })
    expect(pagosEnviados()).toBe(0)
    expect(inv.status).toBe('void')
    expect(apunte.estado).toBe('VENCIDO')
  })

  it('la base no puede anotar la suscripción que Stripe ya creó: cerrarCompraDeApunte la encuentra por el vínculo y la cierra', async () => {
    // Stripe creó la suscripción y la respuesta se pierde al anotarla: el diario queda sin su id, pero el vínculo ya se guardó.
    prismaMock.hybridBillingOperation.update.mockImplementationOnce(async () => {
      throw new Error('P1001')
    })
    await expect(provisionHybridPurchase('venue', 'purchase')).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    expect(ops.SUBSCRIPTION.providerId).toBeNull()
    expect(compra.stripeSubscriptionId).toBe('sub_basic')

    s.subsList.mockClear()
    await expect(cerrarCompraDeApunte('venue', 'purchase', null)).resolves.toBe('CERRADA')
    expect(s.subsList).not.toHaveBeenCalled() // la encontró por el vínculo
    expect(inv.status).toBe('void')
    expect(s.subsCancel).toHaveBeenCalledWith('sub_basic', { invoice_now: false, prorate: false }, expect.anything())
    expect(compra.status).toBe('CANCELLED')
    // Ya cerrada, contesta lo mismo sin tocar Stripe (la ventana de gracia de E4 cuenta con esto).
    s.subsCancel.mockClear()
    await expect(cerrarCompraDeApunte('venue', 'purchase', null)).resolves.toBe('CERRADA')
    expect(s.subsCancel).not.toHaveBeenCalled()
  })

  it('fuera del plazo, REVISAR es VENCIDO y no registra el correo del importe', async () => {
    // La factura no cuadra y, mientras Stripe contestaba, pasó el corte.
    inv.total = 60000
    inv.amount_due = 60000
    s.subsCreate.mockImplementationOnce(async () => {
      jest.setSystemTime(DESPUES_DEL_CORTE)
      return conFactura()
    })
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'CANCELLED' })
    expect(pagosEnviados()).toBe(0)
    expect(inv.status).toBe('void')
    expect(compra.status).toBe('CANCELLED')
    expect(apunte.estado).toBe('VENCIDO')
    expect(mockRegistrar).not.toHaveBeenCalled()
    expect(mockMandar).not.toHaveBeenCalled()
  })

  it('una compra nueva a la que se le pasa el corte esperando los candados: no crea la suscripción y el apunte queda VENCIDO', async () => {
    mockCandados.mockImplementationOnce(async () => {
      jest.setSystemTime(DESPUES_DEL_CORTE)
      return true
    })
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'CANCELLED' })
    expect(mockCandados).toHaveBeenCalledWith(prismaMock, 'venue', { esperar: true })
    expect(s.subsCreate).not.toHaveBeenCalled()
    expect(ops.SUBSCRIPTION).toBeUndefined()
    expect(compra.status).toBe('CANCELLED')
    expect(apunte.estado).toBe('VENCIDO')
  })

  describe('un prepago confirmado mientras la compra esperaba (⚠️3): no cobra y el apunte se cobra al nuevo fin', () => {
    const vuelveAPendiente = () => {
      expect(pagosEnviados()).toBe(0)
      expect(compra.status).toBe('CANCELLED')
      expect(apunte).toMatchObject({ estado: 'PENDIENTE', revision: 3, purchaseId: null })
      expect(mockRegistrar).not.toHaveBeenCalled()
      expect(mockMandar).not.toHaveBeenCalled()
      expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: 'COBRO_AL_VENCER_PENDIENTE',
          entityId: 'apunte',
          data: { motivo: 'COBERTURA_ALARGADA', purchaseId: 'purchase' },
        }),
      })
    }

    it('antes de crear la suscripción: nada en Stripe', async () => {
      conCobertura(NUEVO_FIN)
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'CANCELLED' })
      expect(s.subsCreate).not.toHaveBeenCalled()
      expect(ops.SUBSCRIPTION).toBeUndefined()
      vuelveAPendiente()
    })

    it('entre la aceptación y PAY_INVOICE: no llama invoices.pay, anula la factura y cancela la suscripción', async () => {
      s.subsCreate.mockImplementationOnce(async () => {
        conCobertura(NUEVO_FIN) // el founder confirma el depósito mientras Stripe crea la suscripción
        return conFactura()
      })
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'CANCELLED' })
      expect(ops.PAY_INVOICE).toBeUndefined()
      expect(inv.status).toBe('void')
      expect(s.subsCancel).toHaveBeenCalledWith('sub_basic', { invoice_now: false, prorate: false }, expect.anything())
      vuelveAPendiente()
    })

    it('la compra que no se cobró en sus 23 h cierra con la cobertura ya alargada: PENDIENTE, no FALLO ni su correo', async () => {
      compra = nuevaCompra({ paymentExpiresAt: new Date(Date.now() - 60_000) })
      conCobertura(NUEVO_FIN)
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'CANCELLED' })
      expect(s.subsCreate).not.toHaveBeenCalled()
      vuelveAPendiente()
    })

    it('ya anotado PAY_INVOICE: perform vuelve a leer la cobertura justo antes de invoices.pay', async () => {
      // El depósito se confirma mientras `recover` lee la factura (después de anotar el paso bajo los candados).
      s.invoiceRetrieve.mockImplementationOnce(async () => {
        conCobertura(NUEVO_FIN)
        return { ...inv }
      })
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'CANCELLED' })
      expect(ops.PAY_INVOICE).toBeDefined()
      expect(inv.status).toBe('void')
      vuelveAPendiente()
    })
  })

  describe('las 23 h sin cobrarse', () => {
    const vencidaHace = (ms: number) => new Date(Date.now() - ms)

    it('sin suscripción (el bloque de arriba): se cierra sin tocar Stripe y, en el plazo, FALLO con su correo', async () => {
      compra = nuevaCompra({ paymentExpiresAt: vencidaHace(60_000) })
      await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toMatchObject({ status: 'CANCELLED' })
      expect(s.subsCreate).not.toHaveBeenCalled()
      expect(compra.status).toBe('CANCELLED')
      expect(apunte.estado).toBe('FALLO')
      expect(mockRegistrar).toHaveBeenCalledWith('venue', 'COBRO_FALLIDO', EL_4_ENE, prismaMock, undefined)
      expect(mockMandar).toHaveBeenCalledWith('venue', 'COBRO_FALLIDO', EL_4_ENE, { importeCents: undefined })
    })

    it('con su factura (el conciliador → cerrarCompraVencidaDeApunte): anula, cancela y, en el plazo, FALLO', async () => {
      compra = nuevaCompra({
        status: 'PAYMENT_PENDING',
        stripeSubscriptionId: 'sub_basic',
        initialInvoiceId: 'in_basic',
        paymentExpiresAt: vencidaHace(60_000),
      })
      mockReconcile.mockResolvedValue({ status: 'PAYMENT_PENDING' })
      await expect(reconcileHybridPurchase('venue', 'purchase')).resolves.toEqual({ status: 'CANCELLED' })
      expect(pagosEnviados()).toBe(0)
      expect(inv.status).toBe('void')
      expect(compra.status).toBe('CANCELLED')
      expect(apunte.estado).toBe('FALLO')
      expect(mockMandar).toHaveBeenCalledWith('venue', 'COBRO_FALLIDO', EL_4_ENE, { importeCents: undefined })
    })

    it('⚠️2: la de un apunte en FALLO que cierra después del corte deja el apunte VENCIDO, sin correo', async () => {
      jest.setSystemTime(DESPUES_DEL_CORTE)
      apunte.estado = 'FALLO'
      inv.attempted = true
      compra = nuevaCompra({
        status: 'PAYMENT_PENDING',
        stripeSubscriptionId: 'sub_basic',
        initialInvoiceId: 'in_basic',
        paymentExpiresAt: vencidaHace(60_000),
      })
      mockReconcile.mockResolvedValue({ status: 'PAYMENT_PENDING' })
      await expect(reconcileHybridPurchase('venue', 'purchase')).resolves.toEqual({ status: 'CANCELLED' })
      expect(pagosEnviados()).toBe(0)
      expect(inv.status).toBe('void')
      expect(apunte).toMatchObject({ estado: 'VENCIDO', revision: 3 })
      expect(mockRegistrar).not.toHaveBeenCalled()
      expect(mockMandar).not.toHaveBeenCalled()
    })
  })

  it('cerrarFacturasSinPagar: borrador (tres pasos), abierta e incobrable quedan anuladas; pagada devuelve su id', async () => {
    const facturas: Row[] = [
      { id: 'in_draft', status: 'draft', auto_advance: true },
      { id: 'in_open', status: 'open' },
      { id: 'in_unc', status: 'uncollectible' },
      { id: 'in_void', status: 'void' },
    ]
    const porId = (id: string) => facturas.find(f => f.id === id)!
    s.invoiceList.mockImplementation(async () => ({ data: facturas.map(f => ({ ...f })), has_more: false }))
    s.invoiceUpdate.mockImplementation(async (id: string, body: Row) => ({ ...Object.assign(porId(id), body) }))
    s.invoiceFinalize.mockImplementation(async (id: string) => ({ ...Object.assign(porId(id), { status: 'open' }) }))
    s.invoiceVoid.mockImplementation(async (id: string) => ({ ...Object.assign(porId(id), { status: 'void' }) }))

    await expect(cerrarFacturasSinPagar('sub_basic')).resolves.toBe('CERRADAS')
    expect(s.invoiceList).toHaveBeenCalledWith(expect.objectContaining({ subscription: 'sub_basic' }), expect.anything())
    expect(s.invoiceUpdate).toHaveBeenCalledWith('in_draft', { auto_advance: false }, expect.anything())
    expect(s.invoiceFinalize).toHaveBeenCalledWith('in_draft', { auto_advance: false }, expect.anything())
    expect(s.invoiceUpdate.mock.invocationCallOrder[0]).toBeLessThan(s.invoiceFinalize.mock.invocationCallOrder[0])
    expect(s.invoiceVoid.mock.calls.map(c => c[0]).sort()).toEqual(['in_draft', 'in_open', 'in_unc'])
    expect(facturas.every(f => f.status === 'void')).toBe(true)

    // Otra vez: todo ya está hecho, no se toca nada.
    s.invoiceUpdate.mockClear()
    s.invoiceFinalize.mockClear()
    s.invoiceVoid.mockClear()
    await expect(cerrarFacturasSinPagar('sub_basic')).resolves.toBe('CERRADAS')
    expect(s.invoiceUpdate).not.toHaveBeenCalled()
    expect(s.invoiceFinalize).not.toHaveBeenCalled()
    expect(s.invoiceVoid).not.toHaveBeenCalled()

    // Una pagada: se entrega, no se anula nada.
    facturas.push({ id: 'in_paid', status: 'paid' }, { id: 'in_open2', status: 'open' })
    await expect(cerrarFacturasSinPagar('sub_basic')).resolves.toEqual({ pagada: 'in_paid' })
    expect(s.invoiceVoid).not.toHaveBeenCalled()

    // Stripe no deja anular mientras el cobro está en proceso.
    facturas.splice(0, facturas.length, { id: 'in_proc', status: 'open' })
    s.invoiceVoid.mockRejectedValueOnce(Object.assign(new Error('payment processing'), { type: 'StripeInvalidRequestError' }))
    s.invoiceRetrieve.mockImplementationOnce(async () => ({ id: 'in_proc', status: 'open' }))
    await expect(cerrarFacturasSinPagar('sub_basic')).resolves.toBe('EN_PROCESO')
  })

  it('una compra sin apunte y una de «Pagar ahora» se comportan igual que hoy', async () => {
    // El Básico de un clic (sin apunte): cobra con su tarjeta, SIN off_session, sin leer plazo ni candados.
    compra = nuevaCompra({ cobroSinLaDuena: false, importeMaximoCents: null, cobroAlVencerId: null })
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toEqual({
      purchaseId: 'purchase',
      status: 'ACTIVATION_PENDING',
      paymentUrl: null,
    })
    expect(s.invoicePay).toHaveBeenCalledWith(
      'in_basic',
      { payment_method: 'pm_saved' },
      expect.objectContaining({ idempotencyKey: 'hybrid:op-PAY_INVOICE' }),
    )
    expect(ops.PAY_INVOICE.request).toEqual({ invoice: 'in_basic', payment_method: 'pm_saved' })
    expect(mockLoQueVence).not.toHaveBeenCalled()
    expect(mockCandados).not.toHaveBeenCalled()
    expect(mockMandar).not.toHaveBeenCalled()
    expect(prismaMock.cobroAlVencer.updateMany).not.toHaveBeenCalled()

    // «Pagar ahora» (sin tarjeta congelada): la liga de siempre, nada se cobra.
    jest.clearAllMocks()
    ops = {}
    inv.status = 'open'
    const sinTarjeta = sin(nuevaCompra().quote, 'paymentMethodId')
    compra = nuevaCompra({ cobroSinLaDuena: false, importeMaximoCents: null, cobroAlVencerId: null, quote: sinTarjeta })
    await expect(provisionHybridPurchase('venue', 'purchase')).resolves.toEqual({
      purchaseId: 'purchase',
      status: 'PAYMENT_PENDING',
      paymentUrl: 'https://invoice.stripe.com/i/basic',
    })
    expect(s.invoicePay).not.toHaveBeenCalled()
    expect(mockLoQueVence).not.toHaveBeenCalled()
    expect(compra).toMatchObject({ status: 'PAYMENT_PENDING', stripeSubscriptionId: 'sub_basic', initialInvoiceId: 'in_basic' })
  })
})
