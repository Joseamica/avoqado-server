/**
 * hz:126035cb:D19: cancelar una función suelta cuya renovación no se cobró. Con la base de verdad y un Stripe en memoria que contesta con la
 * forma medida el 24-dic en Stripe de prueba (estados, errores y la llave de idempotencia en uso). La factura «en proceso» no se pudo
 * provocar con una tarjeta de prueba: se simula como la lee `cerrarFacturasSinPagar` (no deja anularla y sigue abierta).
 */
import prisma from '@/utils/prismaClient'

const mockSubs = new Map<string, any>()
const mockFacturas = new Map<string, any>()
const mockCalendarios = new Map<string, any>()
const mockCargos: string[] = []
/** Qué se le pidió a Stripe, en orden; `falla` corta una llamada (antes o después de hacerla), como una red que se cae o un proceso que muere. */
const mockStripe: {
  llamadas: string[]
  falla: { en: number; hecha: boolean } | null
  alTerminar: Record<string, () => Promise<void> | void>
} = {
  llamadas: [],
  falla: null,
  alTerminar: {},
}

jest.mock('@/services/stripe.service', () => {
  const copia = (x: any) => structuredClone(x)
  const invalida = (message: string, statusCode = 400, code?: string) =>
    Object.assign(new Error(message), { type: 'StripeInvalidRequestError', statusCode, ...(code ? { code } : {}) })
  const enVuelo = new Set<string>()
  const llamar = async (nombre: string, hacer: () => any, llave?: string) => {
    mockStripe.llamadas.push(nombre)
    const corta = mockStripe.falla?.en === mockStripe.llamadas.length ? mockStripe.falla : null
    const caida = () => Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' })
    if (corta && !corta.hecha) throw caida()
    if (llave && enVuelo.has(llave)) throw invalida('There is currently another in-progress request', 409, 'idempotency_key_in_use')
    if (llave) enVuelo.add(llave)
    try {
      await new Promise(r => setTimeout(r, 15))
      const respuesta = copia(hacer())
      await mockStripe.alTerminar[nombre]?.()
      if (corta) throw caida()
      return respuesta
    } finally {
      if (llave) enVuelo.delete(llave)
    }
  }
  const sub = (id: string) => mockSubs.get(id)
  const factura = (id: string) => mockFacturas.get(id)
  return {
    STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
    stripe: {
      subscriptions: {
        retrieve: (id: string, params: any = {}) =>
          llamar('leer suscripción', () => ({
            ...sub(id),
            latest_invoice: params?.expand?.includes('latest_invoice') ? factura(sub(id).latest_invoice) : sub(id).latest_invoice,
          })),
        update: (id: string, params: any) => llamar('cambiar suscripción', () => Object.assign(sub(id), params)),
        cancel: (id: string, _params: any, { idempotencyKey }: any) =>
          llamar(
            'cancelar',
            () => {
              if (sub(id).status === 'canceled') throw invalida(`No such subscription: '${id}'`, 404, 'resource_missing')
              return Object.assign(sub(id), { status: 'canceled', schedule: null })
            },
            idempotencyKey,
          ),
      },
      subscriptionSchedules: {
        retrieve: (id: string) => llamar('leer calendario', () => mockCalendarios.get(id)),
        create: ({ from_subscription }: any) =>
          llamar('crear calendario', () => {
            const s = sub(from_subscription)
            if (s.schedule) throw invalida('You cannot migrate a subscription that is already attached to a schedule')
            const [item] = s.items.data
            const calendario = {
              id: `sub_sched_${from_subscription}`,
              customer: s.customer,
              subscription: s.id,
              released_subscription: null,
              end_behavior: 'release',
              metadata: {},
              phases: [
                {
                  start_date: item.current_period_start,
                  end_date: item.current_period_end,
                  items: s.items.data.map((i: any) => ({ price: i.price.id, quantity: i.quantity, discounts: [], tax_rates: [] })),
                  discounts: [],
                  default_tax_rates: [],
                  automatic_tax: { enabled: false },
                },
              ],
            }
            mockCalendarios.set(calendario.id, calendario)
            s.schedule = calendario.id
            return calendario
          }),
        update: (id: string, params: any) =>
          llamar('cambiar calendario', () => {
            let corte: number
            const phases = params.phases.map(({ duration, ...fase }: any) => {
              const start_date = fase.start_date ?? corte
              corte = fase.end_date ?? start_date + (duration?.interval_count ?? 1) * 30 * 86400
              return { ...fase, start_date, end_date: corte, discounts: [], default_tax_rates: [] }
            })
            mockCalendarios.set(id, { ...mockCalendarios.get(id), ...params, phases })
            return mockCalendarios.get(id)
          }),
      },
      invoices: {
        list: ({ subscription }: any) =>
          llamar('listar facturas', () => ({
            has_more: false,
            data: [...mockFacturas.values()].filter(f => f.parent.subscription_details.subscription === subscription).reverse(),
          })),
        retrieve: (id: string) => llamar('leer factura', () => factura(id)),
        update: (id: string, params: any) => llamar('cambiar factura', () => Object.assign(factura(id), params)),
        finalizeInvoice: (id: string) =>
          llamar('finalizar', () => {
            if (factura(id).status !== 'draft') throw invalida('This invoice is not a draft and cannot be finalized again.')
            return Object.assign(factura(id), { status: 'open' })
          }),
        voidInvoice: (id: string) =>
          llamar('anular', () => {
            const f = factura(id)
            if (f.status === 'paid') throw invalida('Invoices with `paid` payments cannot be voided.')
            if (f.status !== 'open') throw invalida("You can only pass in open invoices. This invoice isn't open.")
            if (f.enProceso) throw invalida('This invoice has a payment that is processing.')
            // Medido: al anular la rechazada, Stripe regresa la suscripción a `active`.
            const s = sub(f.parent.subscription_details.subscription)
            if (s.status === 'past_due') s.status = 'active'
            return Object.assign(f, { status: 'void', auto_advance: false, next_payment_attempt: null })
          }),
      },
      invoicePayments: {
        list: ({ invoice }: any) =>
          llamar('leer pagos', () => {
            const f = factura(invoice)
            const charge = {
              id: `ch_${invoice}`,
              amount: f.total,
              amount_refunded: f.devuelto ?? 0,
              currency: 'mxn',
              paid: true,
              disputed: false,
            }
            return {
              has_more: false,
              data:
                f.status === 'paid' ? [{ status: 'paid', currency: 'mxn', amount_paid: f.total, payment: { type: 'charge', charge } }] : [],
            }
          }),
      },
      disputes: { list: async () => ({ has_more: false, data: [] }) },
      creditNotes: { list: async () => ({ has_more: false, data: [] }) },
    },
  }
})

import { grantedCapabilityCodes } from '@/services/access/capabilityGrants.service'
import { reconcileHybridInvoice } from '@/services/launchCampaigns/hybridDelivery.service'
import { handleHybridStripeEvent, reconcileHybridPurchase } from '@/services/launchCampaigns/hybridLifecycle.service'
import { cancelHybridContract, getHybridContract, listHybridContracts } from '@/services/launchCampaigns/hybridManagement.service'
import { cerrarLaSuscripcion } from '@/services/planesLibres/barrido.service'

const sello = `${Date.now()}${process.pid}`
const DIA = 86400
let n = 0
let organizationId: string
let staffId: string

beforeAll(async () => {
  if (!/^\/(avq_hybrid_|avoqado_h1a_test_)/.test(new URL(process.env.TEST_DATABASE_URL!).pathname))
    throw new Error('Disposable DB required')
  organizationId = (await prisma.organization.create({ data: { name: sello, email: `${sello}@example.test`, phone: '5550000000' } })).id
  staffId = (await prisma.staff.create({ data: { email: `${sello}@example.test`, firstName: 'Dueña', lastName: 'Prueba' } })).id
})
beforeEach(() => {
  mockStripe.falla = null
  mockStripe.alTerminar = {}
  mockCargos.length = 0
})

type Funcion = { name: string; code: string; price: number; soloMeses?: number }
/** Con su lugar en la compra: de ahí salen sus ids de Stripe, aunque una factura no las traiga todas. */
type Comprada = Funcion & { i: number }
const COMISIONES: Funcion = { name: 'Comisiones', code: 'COMMISSIONS', price: 230 }
const LEALTAD: Funcion = { name: 'Lealtad', code: 'LOYALTY_PROGRAM', price: 290 }

const renglones = (key: string, funciones: Comprada[], desde: number, hasta: number) =>
  funciones.map(f => ({
    id: `il_${key}_${f.i}_${desde}`,
    amount: f.price * 100,
    quantity: 1,
    pricing: { price_details: { price: `price_${key}_${f.i}` } },
    parent: { subscription_item_details: { subscription_item: `si_${key}_${f.i}`, proration: false } },
    period: { start: desde, end: hasta },
  }))

/** Una factura de Stripe por esas funciones y ese periodo. */
function facturar(key: string, subId: string, metadata: object, funciones: Comprada[], desde: number, hasta: number, status: string) {
  const total = funciones.reduce((s, f) => s + f.price * 100, 0)
  const factura = {
    id: `in_${key}_${desde}`,
    customer: `cus_${key}`,
    parent: { type: 'subscription_details', subscription_details: { subscription: subId, metadata } },
    status,
    billing_reason: 'subscription_cycle',
    attempted: status !== 'draft',
    attempt_count: status === 'draft' ? 0 : 1,
    auto_advance: status !== 'paid',
    currency: 'mxn',
    total,
    amount_due: total,
    amount_paid: status === 'paid' ? total : 0,
    amount_remaining: status === 'paid' ? 0 : total,
    starting_balance: 0,
    ending_balance: 0,
    post_payment_credit_notes_amount: 0,
    lines: { has_more: false, data: renglones(key, funciones, desde, hasta) },
  }
  mockFacturas.set(factura.id, factura)
  return factura
}

/**
 * Funciones compradas juntas (una suscripción), con su primer mes pagado y ENTREGADO por la entrega de siempre, y su renovación en
 * `renovacion` (`ninguna`: Stripe todavía no la abre). Lo pagado terminó hace una hora; con `vigente`, le queda una.
 */
async function compra(funciones: Funcion[], renovacion: 'open' | 'draft' | 'paid' | 'vigente' | 'ninguna' = 'open') {
  const key = `d19${sello}n${++n}`
  const fin = Math.floor(Date.now() / 1000) + (renovacion === 'vigente' ? 3600 : -3600)
  // 31 días: el mes más largo, para que una promoción de un mes siempre acabe aquí, caiga cuando caiga la corrida.
  const inicio = fin - 31 * DIA
  const venueId = (await prisma.venue.create({ data: { name: key, slug: key, organizationId } })).id
  const lines = []
  for (const [i, f] of funciones.entries()) {
    const definition = {
      schemaVersion: 1,
      kind: 'FEATURES',
      featureCodes: [f.code],
      terms: {
        currency: 'MXN',
        interval: 'MONTHLY',
        price: f.price,
        taxIncluded: true,
        promotionCycles: f.soloMeses ?? null,
        renewal: { kind: f.soloMeses ? 'END' : 'SAME_PRICE' },
      },
    }
    const campaign = await prisma.hybridCampaign.create({
      data: {
        code: `${key}${i}`,
        slug: `${key}${i}`,
        name: f.name,
        draftDefinition: definition,
        startsAt: new Date(),
        endsAt: new Date(Date.now() + 86400000),
        capacity: 1,
        audience: 'ALL',
        createdById: staffId,
      },
    })
    const publication = await prisma.hybridOfferPublication.create({
      data: {
        campaignId: campaign.id,
        version: 1,
        name: f.name,
        definition,
        definitionHash: 'a'.repeat(64),
        includedFeatureCodes: [f.code],
        createdById: staffId,
        stripePriceId: `price_${key}_${i}`,
        stripeProductId: `prod_${key}_${i}`,
      },
    })
    lines.push({
      publicationId: publication.id,
      name: f.name,
      definitionHash: 'a'.repeat(64),
      kind: 'FEATURES',
      planTier: null,
      featureCodes: [f.code],
      terms: definition.terms,
    })
  }
  const total = funciones.reduce((s, f) => s + f.price, 0).toFixed(2)
  const purchase = await prisma.hybridPurchase.create({
    data: {
      venueId,
      quotedById: staffId,
      quote: {
        schemaVersion: 1,
        lines,
        featureCodes: funciones.map(f => f.code),
        total,
        credit: '0.00',
        dueNow: total,
        sources: [],
        replaces: [],
        effectiveAt: inicio,
      },
      quoteHash: key,
      quoteExpiresAt: new Date(Date.now() + 300000),
      status: 'PAYMENT_PENDING',
      stripeCustomerId: `cus_${key}`,
      stripeSubscriptionId: `sub_${key}`,
      initialInvoiceId: `in_${key}_${inicio}`,
    },
  })
  const contratos: Array<{ id: string }> = []
  for (const [i, f] of funciones.entries())
    contratos.push(
      await prisma.hybridContract.create({
        data: {
          venueId,
          purchaseId: purchase.id,
          publicationId: lines[i].publicationId,
          stripeSubscriptionId: `sub_${key}`,
          stripeItemId: `si_${key}_${i}`,
          featureCodes: [f.code],
          startsAt: new Date(inicio * 1000),
        },
      }),
    )
  const metadata = { kind: 'HYBRID_PURCHASE', hybridPurchaseId: purchase.id, venueId, quoteHash: key }
  const compradas: Comprada[] = funciones.map((f, i) => ({ ...f, i }))
  const items = (desde: number, hasta: number, de = compradas) => ({
    has_more: false,
    data: de.map(({ i }) => ({
      id: `si_${key}_${i}`,
      price: { id: `price_${key}_${i}` },
      quantity: 1,
      current_period_start: desde,
      current_period_end: hasta,
    })),
  })
  const sub: any = {
    id: `sub_${key}`,
    customer: `cus_${key}`,
    status: 'active',
    metadata,
    schedule: null,
    pending_update: null,
    cancel_at: null,
    default_payment_method: null,
    items: items(inicio, fin),
    latest_invoice: `in_${key}_${inicio}`,
  }
  mockSubs.set(sub.id, sub)
  facturar(key, sub.id, metadata, compradas, inicio, fin, 'paid')
  await reconcileHybridInvoice(venueId, purchase.id, sub.latest_invoice)
  /** Stripe empieza otro mes y abre su factura. */
  const renueva = (status: string, solo = funciones) => {
    const de = compradas.filter(c => solo.some(f => f.code === c.code))
    const desde = sub.items.data[0].current_period_end
    const factura = facturar(key, sub.id, metadata, de, desde, desde + 30 * DIA, status)
    sub.items = items(desde, desde + 30 * DIA, de)
    sub.latest_invoice = factura.id
    sub.status = status === 'open' ? 'past_due' : 'active'
    // Terminada su última fase, Stripe suelta el calendario.
    if (sub.schedule && mockCalendarios.get(sub.schedule).phases.at(-1).end_date <= desde) sub.schedule = null
    return factura
  }
  const factura: any = renovacion === 'vigente' || renovacion === 'ninguna' ? null : renueva(renovacion)
  if (renovacion === 'paid') mockCargos.push(factura.id)
  mockStripe.llamadas.length = 0
  const ids = contratos.map(c => c.id)
  return {
    venueId,
    purchaseId: purchase.id,
    ids,
    sub,
    factura,
    fin: new Date(fin * 1000),
    finSiguiente: new Date((fin + 30 * DIA) * 1000),
    renueva,
    pasos: () => prisma.hybridBillingOperation.findMany({ where: { purchaseId: purchase.id, step: { startsWith: 'CLOSE_UNPAID:' } } }),
    contratos: () => prisma.hybridContract.findMany({ where: { purchaseId: purchase.id }, orderBy: { createdAt: 'asc' } }),
    bajas: () => prisma.activityLog.findMany({ where: { venueId, action: 'HYBRID_RENEWAL_CANCELLED' }, orderBy: { createdAt: 'asc' } }),
    /** El banco cobra la renovación que estaba rechazada. */
    elBancoCobra: () => {
      if (factura.status !== 'open') throw new Error(`Una factura ${factura.status} no se cobra`)
      mockCargos.push(factura.id)
      Object.assign(factura, { status: 'paid', amount_paid: factura.total, amount_remaining: 0, auto_advance: false })
      sub.status = 'active'
    },
    /** Lo que Stripe cobraría al terminar el mes que corre: los precios de esa hora según su calendario. */
    cobroSiguiente: (): string[] => {
      if (sub.status === 'canceled') return []
      const corte = sub.items.data[0].current_period_end
      const calendario = sub.schedule && mockCalendarios.get(sub.schedule)
      if (!calendario) return sub.items.data.map((i: any) => i.price.id)
      const fase = calendario.phases.find((f: any) => f.start_date <= corte && corte < f.end_date)
      if (!fase) return calendario.end_behavior === 'cancel' ? [] : calendario.phases.at(-1).items.map((i: any) => i.price)
      return fase.items.map((i: any) => i.price)
    },
  }
}
type Compra = Awaited<ReturnType<typeof compra>>
const cancelar = (c: Compra, i = 0, mas: object = {}) => cancelHybridContract(c.venueId, c.ids[i], staffId, { expectedRevision: 1, ...mas })
const juntas = (c: Compra) => ({ alsoCancelContractIds: c.ids.slice(1) })

/** Lo que tiene que quedar siempre que el banco NO cobró: nada vivo, nada por cobrar y un solo rastro por función. */
async function quedoCancelada(c: Compra) {
  expect(c.sub.status).toBe('canceled')
  expect(c.factura.status).toBe('void')
  expect(mockCargos).toEqual([])
  const contratos = await c.contratos()
  expect(contratos.every(k => k.endedAt)).toBe(true)
  expect(await grantedCapabilityCodes(c.venueId)).toEqual([])
  const bajas = await c.bajas()
  expect(bajas.map(b => b.entityId).sort()).toEqual([...c.ids].sort())
  for (const b of bajas)
    expect(b).toMatchObject({
      staffId,
      entity: 'HybridContract',
      data: { voidedInvoiceId: c.factura.id, featureCodes: [expect.any(String)] },
    })
  expect(await c.pasos()).toEqual([expect.objectContaining({ status: 'OBSERVED', providerId: c.sub.id })])
}
/** Lo que tiene que quedar siempre que el banco SÍ cobró: conserva el mes que pagó y Stripe no le vuelve a cobrar nada. */
async function conservaSuMes(c: Compra) {
  expect(c.sub.status).toBe('active')
  expect(mockCargos).toEqual([c.factura.id])
  for (const k of await c.contratos()) expect(k).toMatchObject({ endedAt: null, cancelAt: c.finSiguiente, paidThrough: c.finSiguiente })
  expect((await grantedCapabilityCodes(c.venueId)).length).toBe(c.ids.length)
  expect(c.cobroSiguiente()).toEqual([])
  expect((await c.bajas()).map(b => b.entityId).sort()).toEqual([...c.ids].sort())
  expect(await c.pasos()).toEqual([expect.objectContaining({ status: 'OBSERVED', providerId: null })])
}

describe('la dueña cancela una función cuya renovación rechazó el banco', () => {
  it.each(['open', 'draft'] as const)('una función, con su factura en «%s»: se anula, se cancela y se quita', async estado => {
    const c = await compra([COMISIONES], estado)
    const antes = Date.now()
    const r = await cancelar(c, 0, { reason: 'TOO_EXPENSIVE', comment: 'Muy cara' })
    expect(r).toMatchObject({ contractId: c.ids[0], revision: 1 })
    expect(new Date(r.cancelAt).getTime()).toBeGreaterThanOrEqual(antes - 1000)
    expect(new Date(r.cancelAt).getTime()).toBeLessThanOrEqual(Date.now() + 1000)
    await quedoCancelada(c)
    expect((await c.bajas())[0].data).toMatchObject({ reason: 'TOO_EXPENSIVE', comment: 'Muy cara', featureCodes: ['COMMISSIONS'] })
  })

  it('dos juntas: sin confirmar la lista no se toca nada y se dicen sus nombres; confirmada, se quitan las dos', async () => {
    const c = await compra([COMISIONES, LEALTAD])
    await expect(cancelar(c)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_CANCEL_TOGETHER',
      message: 'Comisiones y Lealtad se cobran juntas y se cancelan juntas. Recarga la página y cancélalas en «Tus contratos».',
    })
    await expect(cancelar(c, 0, { alsoCancelContractIds: [c.ids[0]] })).rejects.toMatchObject({ code: 'HYBRID_CANCEL_TOGETHER' })
    expect(mockStripe.llamadas).toEqual([])
    expect(await c.pasos()).toEqual([])
    await cancelar(c, 0, juntas(c))
    await quedoCancelada(c)
  })

  it('lo que ve antes de tocar: cuál no se ha cobrado y con quién se cancela', async () => {
    const c = await compra([COMISIONES, LEALTAD])
    expect(await getHybridContract(c.venueId, c.ids[0])).toMatchObject({
      unpaidRenewal: { cancelsWith: [{ id: c.ids[1], name: 'Lealtad' }] },
    })
    const { items } = await listHybridContracts(c.venueId, {})
    expect(items.map(i => i.unpaidRenewal?.cancelsWith.map(o => o.name)).sort()).toEqual([['Comisiones'], ['Lealtad']])
    const vigente = await compra([COMISIONES], 'vigente')
    expect(await getHybridContract(vigente.venueId, vigente.ids[0])).toMatchObject({ unpaidRenewal: null })
  })
})

describe('el banco sí cobró', () => {
  it.each([
    ['una función', [COMISIONES]],
    ['dos juntas: las dos dejan de renovarse', [COMISIONES, LEALTAD]],
  ])('justo antes, y el aviso no ha llegado · %s', async (_caso, funciones) => {
    const c = await compra(funciones, 'paid')
    await expect(cancelar(c, 0, juntas(c))).resolves.toMatchObject({ cancelAt: c.finSiguiente.toISOString() })
    await conservaSuMes(c)
  })

  it('en medio del cierre, entre leer sus facturas y anularlas', async () => {
    const c = await compra([COMISIONES])
    mockStripe.alTerminar['listar facturas'] = () => {
      mockStripe.alTerminar = {}
      c.elBancoCobra()
    }
    await expect(cancelar(c)).resolves.toMatchObject({ cancelAt: c.finSiguiente.toISOString() })
    await conservaSuMes(c)
  })

  it('en medio del cierre, y el conciliador ya lo entregó: no se cancela un mes pagado', async () => {
    const c = await compra([COMISIONES])
    // Justo después de que el cierre leyó hasta cuándo estaba pagado y antes de que lea qué facturas ya se entregaron.
    const periodos = prisma.hybridPaymentPeriod.findMany.bind(prisma.hybridPaymentPeriod)
    const espia = jest.spyOn(prisma.hybridPaymentPeriod, 'findMany').mockImplementationOnce((async (args: any) => {
      c.elBancoCobra()
      await reconcileHybridInvoice(c.venueId, c.purchaseId, c.factura.id)
      return periodos(args)
    }) as any)
    await expect(cancelar(c)).resolves.toMatchObject({ cancelAt: c.finSiguiente.toISOString() })
    expect(espia).toHaveBeenCalled()
    espia.mockRestore()
    await conservaSuMes(c)
  })

  it('el cierre con el mes ya entregado: sin `hasta` lo daba por cerrado; con él, contesta que se entregó', async () => {
    const c = await compra([COMISIONES], 'paid')
    await reconcileHybridInvoice(c.venueId, c.purchaseId, c.factura.id)
    const h = { id: c.ids[0], purchaseId: c.purchaseId, stripeSubscriptionId: c.sub.id }
    await expect(cerrarLaSuscripcion(c.venueId, h, c.fin)).resolves.toBe('ENTREGADA')
    expect(c.sub.status).toBe('active')
  })

  it('y ya se le devolvió: no hay mes que conservar, se cancela', async () => {
    const c = await compra([COMISIONES], 'paid')
    c.factura.devuelto = c.factura.total
    const r = await cancelar(c)
    expect(new Date(r.cancelAt).getTime()).toBeLessThanOrEqual(Date.now() + 1000)
    expect(c.sub.status).toBe('canceled')
    expect((await c.contratos())[0].endedAt).toBeInstanceOf(Date)
    // No se anuló ninguna factura: la bitácora no lo dice.
    expect((await c.bajas())[0].data).not.toHaveProperty('voidedInvoiceId')
  })
})

describe('el banco todavía procesa', () => {
  it('se le pide esperar, no se toca nada y nadie la cancela después por su cuenta', async () => {
    const c = await compra([COMISIONES])
    c.factura.enProceso = true
    await expect(cancelar(c)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_RENEWAL_PROCESSING',
      message: 'El banco todavía está procesando tu pago. No cancelamos nada: espera unos minutos y vuelve a intentarlo.',
    })
    expect(await c.pasos()).toEqual([expect.objectContaining({ status: 'OBSERVED', providerId: null })])
    // El banco cobra, llega el aviso, y al mes siguiente vuelve a fallar: esa intención vieja no cancela nada.
    c.factura.enProceso = false
    c.elBancoCobra()
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect((await c.contratos())[0]).toMatchObject({ cancelAt: null, endedAt: null, paidThrough: c.finSiguiente })
    expect(c.cobroSiguiente()).toHaveLength(1)
    c.renueva('open')
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect(c.sub.status).toBe('past_due')
  })

  it('si al final lo rechaza y ella vuelve a tocar, el mismo paso se reabre y termina', async () => {
    const c = await compra([COMISIONES])
    c.factura.enProceso = true
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_RENEWAL_PROCESSING' })
    c.factura.enProceso = false
    await cancelar(c)
    await quedoCancelada(c)
  })
})

describe('se corta a media baja', () => {
  // Cuántas llamadas a Stripe hace una baja completa: se corta en cada una, antes de que llegue y después de hecha.
  const LLAMADAS = 9
  const cortes = Array.from({ length: LLAMADAS }, (_, i) => i + 1).flatMap(en => [
    [en, false],
    [en, true],
  ]) as Array<[number, boolean]>

  it(`la baja más larga son ${LLAMADAS} llamadas a Stripe (si cambia, los cortes de abajo ya no las cubren todas)`, async () => {
    const cuantas: number[] = []
    for (const estado of ['open', 'draft'] as const) {
      const c = await compra([COMISIONES, LEALTAD], estado)
      await cancelar(c, 0, juntas(c))
      cuantas.push(mockStripe.llamadas.length)
      expect(mockStripe.llamadas).toContain('anular')
    }
    expect(Math.max(...cuantas)).toBe(LLAMADAS)
  })

  it.each(cortes)('en la llamada %i (¿Stripe la alcanzó a hacer? %s): el conciliador la termina igual', async (en, hecha) => {
    const c = await compra([COMISIONES, LEALTAD], 'draft')
    mockStripe.falla = { en, hecha }
    const respuesta = await cancelar(c, 0, juntas(c)).then(
      () => 'LISTO',
      e => e.code,
    )
    // Ni un 500 ni un «Listo» con algo pendiente.
    expect(['LISTO', 'HYBRID_PROVIDER_UNKNOWN']).toContain(respuesta)
    if (respuesta === 'LISTO') return quedoCancelada(c)
    mockStripe.falla = null
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await quedoCancelada(c)
  })

  it.each(cortes)('en la llamada %i (hecha: %s) y el banco cobra antes de retomarla: conserva su mes y no paga otro', async (en, hecha) => {
    const c = await compra([COMISIONES, LEALTAD])
    mockStripe.falla = { en, hecha }
    const respuesta = await cancelar(c, 0, juntas(c)).then(
      () => 'LISTO',
      e => e.code,
    )
    mockStripe.falla = null
    if (respuesta === 'LISTO' || c.factura.status !== 'open') {
      // Ya estaba anulada: el banco no puede cobrarla.
      await reconcileHybridPurchase(c.venueId, c.purchaseId)
      return quedoCancelada(c)
    }
    c.elBancoCobra()
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    await conservaSuMes(c)
  })

  it('el banco cobró y se corta entre la baja de una y la de la otra: «Listo» sólo con las dos', async () => {
    for (let en = 1; en <= 30; en++) {
      const c = await compra([COMISIONES, LEALTAD], 'paid')
      mockStripe.falla = { en, hecha: false }
      const primera = await cancelar(c, 0, juntas(c)).then(
        () => 'LISTO',
        e => e.code,
      )
      mockStripe.falla = null
      if (primera !== 'LISTO') {
        expect(primera).toBe('HYBRID_PROVIDER_UNKNOWN')
        // Ella vuelve a tocar la misma, aunque la suya ya haya quedado.
        const segunda = await cancelar(c, 0, juntas(c))
        expect(segunda.cancelAt).toBe(c.finSiguiente.toISOString())
      }
      await conservaSuMes(c)
      if (primera === 'LISTO') return
      mockCargos.length = 0
    }
    throw new Error('La baja nunca terminó: hay más de 30 llamadas a Stripe')
  })

  it('ella vuelve a tocar en lugar de esperar al conciliador: termina y contesta «Listo»', async () => {
    const c = await compra([COMISIONES])
    mockStripe.falla = { en: 2, hecha: true }
    await expect(cancelar(c)).rejects.toMatchObject({
      statusCode: 409,
      code: 'HYBRID_PROVIDER_UNKNOWN',
      message: 'No pudimos confirmar la cancelación. Seguimos intentándolo: revisa «Tus contratos» en unos minutos.',
    })
    mockStripe.falla = null
    await cancelar(c)
    await quedoCancelada(c)
  })
})

describe('dos veces', () => {
  it('dos toques a la vez dan lo mismo que uno', async () => {
    const c = await compra([COMISIONES, LEALTAD])
    const [a, b] = await Promise.all([cancelar(c, 0, juntas(c)), cancelar(c, 0, juntas(c))])
    expect(a).toEqual(b)
    await quedoCancelada(c)
    expect(mockStripe.llamadas.filter(l => l === 'cancelar')).toHaveLength(1)
    expect(mockStripe.llamadas.filter(l => l === 'anular')).toHaveLength(1)
  })

  it('se perdió la respuesta y el panel la repite: la misma respuesta', async () => {
    const c = await compra([COMISIONES])
    const primera = await cancelar(c)
    await expect(cancelar(c)).resolves.toEqual(primera)
    await quedoCancelada(c)
  })

  it('el aviso que Stripe manda al anular llega a media baja: no estorba', async () => {
    const c = await compra([COMISIONES])
    let aviso: Promise<unknown> | undefined
    mockStripe.alTerminar.anular = () => {
      aviso ??= handleHybridStripeEvent({ type: 'customer.subscription.updated', data: { object: structuredClone(c.sub) } } as any)
    }
    await cancelar(c)
    await expect(aviso).resolves.toBe(true)
    await quedoCancelada(c)
    expect(mockStripe.llamadas.filter(l => l === 'cancelar')).toHaveLength(1)
  })
})

describe('lo que no cambia', () => {
  it('con el mes pagado y vigente: termina al final de lo pagado, sin pasar por el cierre', async () => {
    const c = await compra([COMISIONES, LEALTAD], 'vigente')
    await expect(cancelar(c)).resolves.toEqual({ contractId: c.ids[0], revision: 2, cancelAt: c.fin.toISOString() })
    expect(await c.pasos()).toEqual([])
    expect(c.cobroSiguiente()).toEqual([c.sub.items.data[1].price.id])
    expect((await c.contratos())[1]).toMatchObject({ cancelAt: null, endedAt: null })
  })

  it('un plan nuevo con la renovación sin cobrar: el mismo 409 de hoy', async () => {
    const c = await compra([COMISIONES])
    await prisma.hybridContract.update({ where: { id: c.ids[0] }, data: { planId: 'PRO' } })
    expect(await getHybridContract(c.venueId, c.ids[0])).toMatchObject({ unpaidRenewal: null })
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_RENEWAL_PENDING' })
    expect(await c.pasos()).toEqual([])
  })

  it('una que ya se reemplazó, desde una pestaña vieja: «El contrato cambió», no «Listo»', async () => {
    const c = await compra([COMISIONES])
    // Un intento que se soltó (el banco procesaba) no vuelve suya la terminación de otro.
    c.factura.enProceso = true
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_RENEWAL_PROCESSING' })
    await prisma.hybridContract.update({ where: { id: c.ids[0] }, data: { endedAt: new Date() } })
    await expect(cancelar(c)).rejects.toMatchObject({ code: 'HYBRID_CONTRACT_STALE' })
    await expect(cancelHybridContract(c.venueId, c.ids[0], staffId, { expectedRevision: 9 })).rejects.toMatchObject({
      code: 'HYBRID_CONTRACT_STALE',
    })
  })

  it('una promoción que terminó sola y la otra sin cobrarse: sólo se cancela la que se renovaba, y no pide confirmar la otra', async () => {
    const c = await compra([{ ...LEALTAD, soloMeses: 1 }, COMISIONES], 'ninguna')
    c.renueva('open', [COMISIONES])
    expect((await c.contratos()).map(k => k.paidThrough)).toEqual([c.fin, c.fin])
    expect(await getHybridContract(c.venueId, c.ids[0])).toMatchObject({ endedAt: null, unpaidRenewal: null })
    expect(await getHybridContract(c.venueId, c.ids[1])).toMatchObject({ unpaidRenewal: { cancelsWith: [] } })
    await cancelar(c, 1)
    expect((await c.bajas()).map(b => b.entityId)).toEqual([c.ids[1]])
    expect(c.sub.status).toBe('canceled')
    for (const k of await c.contratos()) expect(k.endedAt).not.toBeNull()
  })

  it('una promoción a la que le quedan meses sí se renueva: se cancela con la otra', async () => {
    const c = await compra([{ ...LEALTAD, soloMeses: 2 }, COMISIONES])
    expect(await getHybridContract(c.venueId, c.ids[1])).toMatchObject({
      unpaidRenewal: { cancelsWith: [{ id: c.ids[0], name: 'Lealtad' }] },
    })
    await cancelar(c, 1, { alsoCancelContractIds: [c.ids[0]] })
    await quedoCancelada(c)
  })

  it('una promoción que terminó sola junto a otra viva: no se da por impaga ni arrastra a la que sí se paga', async () => {
    const c = await compra([{ ...LEALTAD, soloMeses: 1 }, COMISIONES], 'ninguna')
    const mes = c.renueva('paid', [COMISIONES])
    await reconcileHybridInvoice(c.venueId, c.purchaseId, mes.id)
    expect((await c.contratos()).map(k => k.paidThrough)).toEqual([c.fin, c.finSiguiente])
    expect(await getHybridContract(c.venueId, c.ids[0])).toMatchObject({ endedAt: null, unpaidRenewal: null })
    expect(await getHybridContract(c.venueId, c.ids[1])).toMatchObject({ unpaidRenewal: null })
    await expect(cancelar(c, 0)).rejects.toMatchObject({ code: 'HYBRID_RENEWAL_PENDING' })
    await expect(cancelar(c, 1)).resolves.toMatchObject({ cancelAt: c.finSiguiente.toISOString() })
    expect(await c.pasos()).toEqual([])
  })
})

describe('una baja normal que se quedó a medias antes del corte', () => {
  afterEach(() => jest.useRealTimers())
  /** Sólo el reloj: los temporizadores siguen de verdad (Prisma y los candados los usan). */
  const pasa = (fecha: Date) =>
    jest.useFakeTimers({
      now: fecha.getTime() + 3600_000,
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    })
  /**
   * Con el mes pagado, la baja de una se corta (antes de que Stripe la guarde, o ya guardada y sin que el SERVIDOR lo sepa) y termina lo
   * pagado. Sus llamadas: 1 y 2 leen, 3 crea el calendario, 4 lo lee y 5 lo cambia.
   */
  async function aMedias(funciones: Funcion[], stripeLaGuardo: boolean, i = 0) {
    const c = await compra(funciones, 'vigente')
    mockStripe.falla = stripeLaGuardo ? { en: 5, hecha: true } : { en: 3, hecha: false }
    await expect(cancelar(c, i)).rejects.toMatchObject({ code: 'HYBRID_PROVIDER_UNKNOWN' })
    expect(mockStripe.llamadas.at(-1)).toBe(stripeLaGuardo ? 'cambiar calendario' : 'crear calendario')
    mockStripe.falla = null
    pasa(c.fin)
    return c
  }

  it('una sola, y Stripe ya terminó la suscripción: el conciliador la cierra sin dar vueltas', async () => {
    const c = await aMedias([COMISIONES], true)
    expect(c.cobroSiguiente()).toEqual([])
    Object.assign(c.sub, { status: 'canceled', schedule: null })
    mockStripe.llamadas.length = 0
    for (let vuelta = 0; vuelta < 2; vuelta++) await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect((await c.contratos())[0].endedAt).toBeInstanceOf(Date)
    expect(mockStripe.llamadas.length).toBeLessThan(20)
    expect(await c.bajas()).toHaveLength(1)
  })

  it('una sola, sin que Stripe la guardara, y la renovación se rechaza: el conciliador anula el cobro y la cierra', async () => {
    const c = await aMedias([COMISIONES], false)
    const factura = c.renueva('open')
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    expect(factura.status).toBe('void')
    expect(c.sub.status).toBe('canceled')
    expect((await c.contratos())[0].endedAt).toBeInstanceOf(Date)
  })

  it('una de dos: se termina sólo ésa, como hoy, y la otra sigue por cobrarse', async () => {
    const c = await aMedias([COMISIONES, LEALTAD], true)
    expect(c.cobroSiguiente()).toEqual([c.sub.items.data[1].price.id])
    const factura = c.renueva('open', [LEALTAD])
    await reconcileHybridPurchase(c.venueId, c.purchaseId)
    const [comisiones, lealtad] = await c.contratos()
    expect(comisiones).toMatchObject({ cancelAt: c.fin, endedAt: expect.any(Date) })
    expect(lealtad).toMatchObject({ cancelAt: null, endedAt: null })
    expect(factura.status).toBe('open')
    expect(await c.pasos()).toEqual([])
  })

  it('una de dos, luego cancela las dos y el banco cobró: se dan de baja las dos, primero la que ya iba', async () => {
    const c = await aMedias([COMISIONES, LEALTAD], false, 1)
    const factura = c.renueva('paid')
    await expect(cancelar(c, 0, juntas(c))).resolves.toMatchObject({ cancelAt: c.finSiguiente.toISOString() })
    for (const k of await c.contratos()) expect(k).toMatchObject({ endedAt: null, cancelAt: c.finSiguiente })
    expect(factura.status).toBe('paid')
    expect(c.cobroSiguiente()).toEqual([])
  })
})
