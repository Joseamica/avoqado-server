// tests/integration/dashboard/ligaUnSoloUso.integration.test.ts
/**
 * Liga de UN SOLO USO que abren dos personas (hz:57ef22f9:D4): un solo pago abierto a la vez, y si aun así entrara un segundo cobro,
 * se registra y abre su caso de dinero. Postgres REAL; Stripe, Mercado Pago y Blumon simulados con la regla que importa: un intento
 * cancelado ya no se puede pagar, y uno cobrado ya no se puede cancelar.
 *
 * Correr: TEST_DATABASE_URL=<base desechable> npx jest --selectProjects integration --runInBand \
 *   --runTestsByPath tests/integration/dashboard/ligaUnSoloUso.integration.test.ts --ci
 */
jest.mock('@/services/venueSalesGuard', () => ({
  __esModule: true,
  assertVenueSalesEnabled: jest.fn(),
  assertVenueTakesOnlinePayments: jest.fn(),
}))
jest.mock('@/services/superadmin/platformSettings.service', () => ({
  ...jest.requireActual('@/services/superadmin/platformSettings.service'),
  getVatRateBps: jest.fn().mockResolvedValue(1600),
}))

type Intento = { id: string; status: string; next_action?: { type: string } | null }
const mockIntentos = new Map<string, Intento>()
const mockAlojadas = new Map<string, { id: string; status: string; payment_status: string }>()
/** Lo que cobró otra cuenta de Stripe: a la de ahora le contesta que no existe. */
const mockDeOtraCuenta = new Set<string>()
const mockEnStripe = <T>(mapa: Map<string, T>, id: string): T => {
  const suyo = mockDeOtraCuenta.has(id) ? undefined : mapa.get(id)
  if (!suyo) throw Object.assign(new Error(`No such object: '${id}'`), { type: 'StripeInvalidRequestError', code: 'resource_missing' })
  return suyo
}
let mockN = 0
/** Si está puesta, la SIGUIENTE creación de un pago en Stripe espera a que se resuelva. */
let mockDemora: Promise<void> | null = null
/** Corre justo antes de que Stripe conteste una cancelación: ahí cabe que el cliente esté pagando. */
let mockAntesDeCancelar: ((id: string) => void) | null = null
const noCancelable = () =>
  Object.assign(new Error('cannot cancel'), { type: 'StripeInvalidRequestError', code: 'payment_intent_unexpected_state' })
const mockCancelar = jest.fn(async (id: string) => {
  mockAntesDeCancelar?.(id)
  const pi = mockIntentos.get(id)!
  if (!pi.status.startsWith('requires_')) throw noCancelable()
  pi.status = 'canceled'
  return { ...pi }
})
jest.mock('stripe', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation(() => ({
    paymentIntents: {
      create: jest.fn(async () => {
        const demora = mockDemora
        mockDemora = null
        await demora
        const id = `pi_uso_${process.pid}_${++mockN}`
        mockIntentos.set(id, { id, status: 'requires_payment_method' })
        return { id, client_secret: `secreto_${id}`, status: 'requires_payment_method' }
      }),
      retrieve: jest.fn(async (id: string) => ({ ...mockEnStripe(mockIntentos, id), latest_charge: null })),
      cancel: (id: string) => mockCancelar(id),
    },
    checkout: {
      sessions: {
        create: jest.fn(async () => {
          const id = `cs_uso_${process.pid}_${++mockN}`
          mockAlojadas.set(id, { id, status: 'open', payment_status: 'unpaid' })
          return { id, url: `https://stripe.test/${id}`, expires_at: Math.floor(Date.now() / 1000) + 1800 }
        }),
        retrieve: jest.fn(async (id: string) => ({ ...mockEnStripe(mockAlojadas, id) })),
        expire: jest.fn(async (id: string) => {
          const s = mockAlojadas.get(id)!
          if (s.status !== 'open') throw Object.assign(new Error('not open'), { type: 'StripeInvalidRequestError' })
          s.status = 'expired'
          return { ...s }
        }),
      },
    },
  })),
}))

const mockMpCrear = jest.fn()
const mockMpBuscar = jest.fn()
const mockMpConsultar = jest.fn()
jest.mock('@/services/mercado-pago/payment.service', () => ({
  ...jest.requireActual('@/services/mercado-pago/payment.service'),
  createPayment: (...a: unknown[]) => mockMpCrear(...a),
  buscarPagoPorReferencia: (...a: unknown[]) => mockMpBuscar(...a),
  getPayment: (...a: unknown[]) => mockMpConsultar(...a),
}))
let mockCuentaMp = '1'
jest.mock('@/services/mercado-pago/connection.service', () => ({
  loadCredentials: jest.fn(async () => ({
    accessToken: 'prueba',
    publicKey: 'pk',
    mpUserId: mockCuentaMp,
    expiresAt: new Date(Date.now() + 86_400_000),
  })),
}))
/** La cuenta que pregunta no tiene ese pago. */
const noLoTiene = () => Object.assign(new Error('MP getPayment failed: 404'), { mpStatus: 404 })
const mockAutorizar = jest.fn()
jest.mock('@/services/payments/provider-registry', () => {
  const real = jest.requireActual('@/services/payments/provider-registry')
  return {
    getProvider: (c: { provider?: { code: string } }) =>
      c.provider?.code === 'BLUMON'
        ? {
            tokenizeCard: async () => ({ token: 'tok', maskedPan: '411111******1111', cardBrand: 'VISA' }),
            authorizeCardPayment: (...a: unknown[]) => mockAutorizar(...a),
          }
        : real.getProvider(c),
  }
})

import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  archivePaymentLink,
  completeCharge,
  createCheckoutSession,
  createMercadoPagoPaymentIntentForPaymentLink,
  createStripeCheckoutForPaymentLink,
  createStripePaymentIntentForPaymentLink,
  executeMercadoPagoPaymentForPaymentLink,
  finalizeMercadoPagoCheckout,
  finalizePaymentLinkCheckout,
  updatePaymentLink,
} from '@/services/dashboard/paymentLink.service'
import { codigoDeMpPay } from '@/controllers/public/paymentLink.public.controller'
import { deleteEcommerceMerchant, toggleEcommerceMerchantStatus } from '@/services/dashboard/ecommerceMerchant.service'
import { assertVenueTakesOnlinePayments } from '@/services/venueSalesGuard'
import {
  createMercadoPagoPaymentIntentForVenue,
  executeMercadoPagoPaymentForVenue,
  getVenueCheckoutSessionStatus,
} from '@/services/dashboard/venueCheckout.service'
import { PaymentOutcomeUnknownError } from '@/errors/AppError'
import { cerrarPagosAbiertos, LIGA_YA_USADA, PAGO_EN_PROCESO } from '@/services/dashboard/ligaDeUnSoloUso.service'
import { loadCredentials } from '@/services/mercado-pago/connection.service'
import { escribirDesenlaceDeMercadoPago, handleIpn } from '@/services/mercado-pago/payment-flow.service'
import { MercadoPagoCierrePerdidoJob } from '@/jobs/mercadopago-cierre-perdido.job'
import * as posting from '@/services/inventory/inventoryPosting.service'
import { cancelCheckoutSession } from '@/services/sdk/checkout-session.service'
import { borrarMundoComisiones, crearMundoComisiones, MundoComisiones } from '../commission/_mundoComisiones'

let m: MundoComisiones

beforeEach(async () => {
  m = await crearMundoComisiones('liga-uso')
  process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_fixture'
  mockCancelar.mockClear()
  mockMpCrear
    .mockReset()
    .mockImplementation(async () => ({ id: 9_000_000 + ++mockN, status: 'approved', status_detail: 'ok', payment_type_id: 'credit_card' }))
  mockMpBuscar.mockReset()
  mockMpConsultar.mockReset().mockRejectedValue(noLoTiene())
  mockAutorizar.mockReset().mockImplementation(async () => ({ transactionId: `tx_${m.key}_${++mockN}`, authorizationCode: 'A1' }))
})
afterEach(async () => {
  mockAntesDeCancelar = null
  mockDemora = null
  mockCuentaMp = '1'
  mockDeOtraCuenta.clear()
  await prisma.moneyAnomaly.deleteMany({ where: { venueId: m.venueId } })
  await prisma.mercadoPagoWebhookEvent.deleteMany({ where: { mpUserId: `mp-${m.key}` } })
  await borrarMundoComisiones(m)
})

type Proveedor = 'STRIPE_CONNECT' | 'MERCADO_PAGO' | 'BLUMON'
async function crearLiga(proveedor: Proveedor, cambios: Record<string, unknown> = {}) {
  const p = await prisma.paymentProvider.upsert({
    where: { code: proveedor },
    create: { code: proveedor, name: proveedor, type: 'PAYMENT_PROCESSOR' },
    update: {},
  })
  const previo = await prisma.ecommerceMerchant.findFirst({ where: { venueId: m.venueId, providerId: p.id } })
  const canal =
    previo ??
    (await prisma.ecommerceMerchant.create({
      data: {
        venueId: m.venueId,
        businessName: 'Un solo uso',
        contactEmail: `${m.key}-${++mockN}@example.test`,
        publicKey: `pk_test_${m.key}_${mockN}`,
        secretKeyHash: `hash-${m.key}-${mockN}`,
        providerId: p.id,
        providerCredentials: { connectAccountId: 'acct_uso' },
        chargesEnabled: true,
        providerMerchantId: `mp-${m.key}`,
      } as any,
    }))
  return prisma.paymentLink.create({
    data: {
      shortCode: `${Math.random().toString(36).slice(2, 10)}${mockN}`,
      venueId: m.venueId,
      ecommerceMerchantId: canal.id,
      createdById: m.owner,
      title: 'Cena para dos',
      amountType: 'FIXED',
      amount: new Prisma.Decimal(500),
      purpose: 'PAYMENT',
      isReusable: false,
      ...cambios,
    },
  })
}

/** El cliente toca «Pagar» en su navegador: Stripe sólo cobra un intento que siga abierto, y luego avisa al SERVIDOR. */
async function pagarEnStripe(id: string): Promise<boolean> {
  const pi = mockIntentos.get(id)!
  if (!pi.status.startsWith('requires_')) return false
  pi.status = 'succeeded'
  await finalizePaymentLinkCheckout({ stripeSessionId: id, paymentIntentId: id, stripePaymentMethodType: 'card' })
  return true
}
const ventas = () => prisma.order.count({ where: { venueId: m.venueId, source: 'PAYMENT_LINK' } })
const casos = () => prisma.moneyAnomaly.findMany({ where: { venueId: m.venueId, category: 'SINGLE_USE_LINK_PAID_TWICE' } })
const sesion = (sessionId: string) => prisma.checkoutSession.findUniqueOrThrow({ where: { sessionId } })
const codigo = (r: PromiseSettledResult<unknown>) => (r.status === 'rejected' ? r.reason?.code : 'ok')

/** Como si ya hubieran pasado esos minutos, para TODO el SERVIDOR (no sólo el repaso): sólo se cambia la fecha, no los temporizadores. */
const alMinuto = async <T>(minutos: number, hacer: () => Promise<T>): Promise<T> => {
  const doNotFake = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate'] as const
  jest.useFakeTimers({
    now: Date.now() + minutos * 60_000,
    doNotFake: [...doNotFake, 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  })
  return hacer().finally(() => jest.useRealTimers())
}
/** El repaso de cada 5 min. */
const barrer = (minutos = 16) =>
  alMinuto(minutos, () => new MercadoPagoCierrePerdidoJob({ cron: { start: jest.fn(), stop: jest.fn() } }).runNow())
/** El dinero entró y la transacción de la venta se cae a la mitad. */
const sinPoderGuardarVentas = async (hacer: () => Promise<unknown>) => {
  const falla = jest.spyOn(posting, 'createSalePostingInTx').mockRejectedValue(new Error('la base no contestó'))
  await hacer().finally(() => falla.mockRestore())
}
const ABIERTO = { category: 'PAYMENT_LINK_CHARGE_UNCONFIRMED', resolvedBy: null as string | null }
const sinConfirmar = () => prisma.moneyAnomaly.findMany({ where: { venueId: m.venueId }, select: { category: true, resolvedBy: true } })
/** Alguien cierra el caso en el SUPERADMIN, a ese minuto. */
const cerrarCaso = (minuto: number, quien = 'staff', data: object = {}) =>
  alMinuto(minuto, () =>
    prisma.moneyAnomaly.updateMany({ where: { venueId: m.venueId }, data: { resolvedAt: new Date(), resolvedBy: quien, ...data } }),
  )

describe('Stripe: dos personas con la misma liga de un solo uso', () => {
  it('🔴 las dos la abren y las dos pagan: se cobra UNA vez (la última que la abrió) y a la otra no se le cobra nada', async () => {
    const liga = await crearLiga('STRIPE_CONNECT')
    const una = await createStripePaymentIntentForPaymentLink(liga.shortCode, {})
    const otra = await createStripePaymentIntentForPaymentLink(liga.shortCode, {})

    expect(await pagarEnStripe((una as any).paymentIntentId)).toBe(false)
    expect(await pagarEnStripe((otra as any).paymentIntentId)).toBe(true)

    expect(await ventas()).toBe(1)
    expect(await casos()).toHaveLength(0)
    expect((await sesion((una as any).paymentIntentId)).status).toBe('CANCELLED')
  })

  it('🔴 la abren en el mismo segundo: de los intentos entregados, a lo más uno se puede pagar', async () => {
    const liga = await crearLiga('STRIPE_CONNECT')
    const r = await Promise.allSettled([1, 2, 3].map(() => createStripePaymentIntentForPaymentLink(liga.shortCode, {})))
    const entregados = r.flatMap(x => (x.status === 'fulfilled' ? [(x.value as any).paymentIntentId as string] : []))
    const pagados = [] as boolean[]
    for (const id of entregados) pagados.push(await pagarEnStripe(id))
    expect(pagados.filter(Boolean)).toHaveLength(1)
    expect(await ventas()).toBe(1)
  })

  it('🔴 la primera ya pagó y su aviso no llega: a la segunda se le dice que ya se usó, y su intento nuevo queda cancelado', async () => {
    const liga = await crearLiga('STRIPE_CONNECT')
    const una = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    mockIntentos.get(una.paymentIntentId)!.status = 'succeeded'

    await expect(createStripePaymentIntentForPaymentLink(liga.shortCode, {})).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAYMENT_LINK_ALREADY_PAID',
    })
    const abiertos = [...mockIntentos.values()].filter(p => p.status.startsWith('requires_'))
    expect(abiertos).toHaveLength(0)
    expect((await sesion(una.paymentIntentId)).status).toBe('PENDING') // la cierra su aviso, no la segunda persona
  })

  it('🔴 la primera paga justo cuando se le iba a cancelar: gana ella', async () => {
    const liga = await crearLiga('STRIPE_CONNECT')
    const una = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    mockAntesDeCancelar = id => {
      if (id === una.paymentIntentId) mockIntentos.get(id)!.status = 'succeeded'
    }
    await expect(createStripePaymentIntentForPaymentLink(liga.shortCode, {})).rejects.toMatchObject({ code: 'PAYMENT_LINK_ALREADY_PAID' })
    await finalizePaymentLinkCheckout({ stripeSessionId: una.paymentIntentId, paymentIntentId: una.paymentIntentId })
    expect(await ventas()).toBe(1)
  })

  it('el pago de la primera se está procesando, o ya tiene su ficha de OXXO: la segunda espera y no se cancela nada de la primera', async () => {
    for (const estado of [{ status: 'processing' }, { status: 'requires_action', next_action: { type: 'oxxo_display_details' } }]) {
      const liga = await crearLiga('STRIPE_CONNECT')
      const una = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
      Object.assign(mockIntentos.get(una.paymentIntentId)!, estado)
      await expect(createStripePaymentIntentForPaymentLink(liga.shortCode, {})).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' })
      expect(mockIntentos.get(una.paymentIntentId)!.status).toBe(estado.status)
    }
  })

  it('🔴 tarjeta rechazada (la sesión queda FAILED, pero Stripe deja reintentar ese intento): también se cierra', async () => {
    const liga = await crearLiga('STRIPE_CONNECT')
    const una = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    await prisma.checkoutSession.update({ where: { sessionId: una.paymentIntentId }, data: { status: 'FAILED' } })
    await createStripePaymentIntentForPaymentLink(liga.shortCode, {})
    expect(await pagarEnStripe(una.paymentIntentId)).toBe(false)
  })

  it('la página alojada de Stripe también cuenta: se vence al abrir otro pago, y si ya cobró gana', async () => {
    const liga = await crearLiga('STRIPE_CONNECT')
    const alojada = await createStripeCheckoutForPaymentLink(liga.shortCode, {})
    await createStripePaymentIntentForPaymentLink(liga.shortCode, {})
    expect(mockAlojadas.get(alojada.sessionId)!.status).toBe('expired')
    expect((await sesion(alojada.sessionId)).status).toBe('CANCELLED')

    const otraLiga = await crearLiga('STRIPE_CONNECT')
    const pagada = await createStripeCheckoutForPaymentLink(otraLiga.shortCode, {})
    Object.assign(mockAlojadas.get(pagada.sessionId)!, { status: 'complete', payment_status: 'paid' })
    await expect(createStripePaymentIntentForPaymentLink(otraLiga.shortCode, {})).rejects.toMatchObject({
      code: 'PAYMENT_LINK_ALREADY_PAID',
    })
  })

  it('🔴 el cliente toca «Regresar» y vuelve a abrir mientras Stripe tarda: vale el formulario que tiene enfrente, no el abandonado', async () => {
    const liga = await crearLiga('STRIPE_CONNECT')
    let soltar = () => {}
    mockDemora = new Promise(res => (soltar = res))
    const abandonada = createStripePaymentIntentForPaymentLink(liga.shortCode, {})
    await new Promise(res => setTimeout(res, 60))
    const visible = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    soltar()
    await expect(abandonada).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' })
    expect([...mockIntentos.values()].filter(p => p.status.startsWith('requires_')).map(p => p.id)).toContain(visible.paymentIntentId)
    expect(await pagarEnStripe(visible.paymentIntentId)).toBe(true)
    expect(await ventas()).toBe(1)
  })

  it('regresión: una liga reutilizable deja pagar a las dos', async () => {
    const liga = await crearLiga('STRIPE_CONNECT', { isReusable: true })
    const una = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    const otra = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    expect(await pagarEnStripe(una.paymentIntentId)).toBe(true)
    expect(await pagarEnStripe(otra.paymentIntentId)).toBe(true)
    expect(await ventas()).toBe(2)
    expect(await casos()).toHaveLength(0)
    expect(mockCancelar).not.toHaveBeenCalled()
  })

  it('🔴 si aun así entran dos cobros (dos pestañas de antes del cambio): las dos ventas quedan y nace UN caso de dinero', async () => {
    const liga = await crearLiga('STRIPE_CONNECT')
    const viejas = ['a', 'b'].map(x => `pi_vieja_${m.key}_${x}`)
    for (const id of viejas) {
      mockIntentos.set(id, { id, status: 'requires_payment_method' })
      await prisma.checkoutSession.create({
        data: {
          sessionId: id,
          ecommerceMerchantId: liga.ecommerceMerchantId,
          paymentLinkId: liga.id,
          amount: new Prisma.Decimal(500),
          expiresAt: new Date(Date.now() + 86_400_000),
        },
      })
    }
    for (const id of viejas) await pagarEnStripe(id)
    await finalizePaymentLinkCheckout({ stripeSessionId: viejas[1], paymentIntentId: viejas[1] }) // aviso repetido
    expect(await ventas()).toBe(2)
    const [caso, ...mas] = await casos()
    expect(mas).toHaveLength(0)
    expect(caso.amount?.toFixed(2)).toBe('500.00')
    expect(caso.observedState).toMatchObject({ paymentLinkId: liga.id, sessionId: viejas[1] })
  })
})

describe('Pausar o archivar con un pago abierto', () => {
  it.each(['archivar', 'pausar'] as const)(
    '🔴 %s cierra en Stripe el pago que estaba abierto, también en una liga reutilizable',
    async como => {
      for (const isReusable of [false, true]) {
        const liga = await crearLiga('STRIPE_CONNECT', { isReusable })
        const una = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
        if (como === 'archivar') await archivePaymentLink(m.venueId, liga.id)
        else await updatePaymentLink(m.venueId, liga.id, { status: 'PAUSED' } as any)
        expect(await pagarEnStripe(una.paymentIntentId)).toBe(false)
        expect((await sesion(una.paymentIntentId)).status).toBe('CANCELLED')
      }
      expect(await ventas()).toBe(0)
    },
  )

  it('Stripe no contesta: la liga se archiva igual y la sesión no miente (sigue abierta); si la pagan, es una venta normal', async () => {
    const liga = await crearLiga('STRIPE_CONNECT')
    const una = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    mockAntesDeCancelar = () => {
      throw Object.assign(new Error('sin red'), { type: 'StripeConnectionError' })
    }
    await expect(archivePaymentLink(m.venueId, liga.id)).resolves.toEqual({ success: true })
    expect((await prisma.paymentLink.findUniqueOrThrow({ where: { id: liga.id } })).status).toBe('ARCHIVED')
    expect((await sesion(una.paymentIntentId)).status).toBe('PENDING')
  })

  it.each([
    ['archivarla', (id: string) => archivePaymentLink(m.venueId, id)],
    ['pausarla', (id: string) => updatePaymentLink(m.venueId, id, { status: 'PAUSED' } as any)],
    ['volverla de un solo uso', (id: string) => updatePaymentLink(m.venueId, id, { isReusable: false } as any)],
  ])('🔴 una reutilizable con 45 pagos abiertos: %s los cierra todos', async (_n, cambio) => {
    const liga = await crearLiga('STRIPE_CONNECT', { isReusable: true })
    const ids: string[] = []
    for (let i = 0; i < 45; i++) ids.push(((await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any).paymentIntentId)
    await cambio(liga.id)
    expect(ids.filter(id => mockIntentos.get(id)!.status !== 'canceled')).toEqual([])
  })

  it('🔴 una pausa que se atrasó no cancela el pago de quien abrió la liga después de reactivarla', async () => {
    const liga = await crearLiga('STRIPE_CONNECT', { isReusable: true })
    const vieja = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    const pausada = await prisma.paymentLink.update({ where: { id: liga.id }, data: { status: 'PAUSED' } })
    await updatePaymentLink(m.venueId, liga.id, { status: 'ACTIVE' } as any)
    const nueva = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    await cerrarPagosAbiertos(liga.id, pausada.updatedAt)
    expect(await pagarEnStripe(vieja.paymentIntentId)).toBe(false)
    expect(await pagarEnStripe(nueva.paymentIntentId)).toBe(true)
  })

  it('🔴 el gerente reactiva una liga pausada justo cuando el dueño la archiva: sigue archivada', async () => {
    const liga = await crearLiga('STRIPE_CONNECT', { status: 'PAUSED' })
    const leer = prisma.paymentLink.findUnique.bind(prisma.paymentLink)
    const espia = jest.spyOn(prisma.paymentLink, 'findUnique').mockImplementationOnce((async (args: any) => {
      const leida = await leer(args)
      await archivePaymentLink(m.venueId, liga.id)
      return leida
    }) as any)
    await expect(updatePaymentLink(m.venueId, liga.id, { status: 'ACTIVE' } as any)).rejects.toThrow('archivada')
    espia.mockRestore()
    expect((await prisma.paymentLink.findUniqueOrThrow({ where: { id: liga.id } })).status).toBe('ARCHIVED')
  })

  it('🔴 vence justo cuando el dueño la archiva: una visita atrasada no la regresa a «vencida» (una vencida sí deja terminar un pago)', async () => {
    const liga = await crearLiga('STRIPE_CONNECT', { expiresAt: new Date(Date.now() - 1000) })
    const leer = prisma.paymentLink.findUnique.bind(prisma.paymentLink)
    const espia = jest.spyOn(prisma.paymentLink, 'findUnique').mockImplementationOnce((async (args: any) => {
      const leida = await leer(args)
      await archivePaymentLink(m.venueId, liga.id)
      return leida
    }) as any)
    await expect(createStripePaymentIntentForPaymentLink(liga.shortCode, {})).rejects.toThrow('ha expirado')
    espia.mockRestore()
    expect((await prisma.paymentLink.findUniqueOrThrow({ where: { id: liga.id } })).status).toBe('ARCHIVED')
  })
})

const TARJETA_MP = { token: 't', paymentMethodId: 'visa', installments: 1, payer: { email: 'c@example.test' } }
describe('El negocio cambia su cuenta de cobro a medio pago: que Stripe no lo encuentre no prueba que no se cobró', () => {
  /** El mismo canal pasa a cobrar con Stripe. */
  const pasarAStripe = async (ligaId: string) => {
    const { ecommerceMerchantId } = await prisma.paymentLink.findUniqueOrThrow({ where: { id: ligaId } })
    const p = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      create: { code: 'STRIPE_CONNECT', name: 'STRIPE_CONNECT', type: 'PAYMENT_PROCESSOR' },
      update: {},
    })
    await prisma.ecommerceMerchant.update({ where: { id: ecommerceMerchantId! }, data: { providerId: p.id } })
  }
  const enDudaConMp = async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const { sessionId } = await createMercadoPagoPaymentIntentForPaymentLink(liga.shortCode, {})
    mockMpCrear.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'))
    await expect(executeMercadoPagoPaymentForPaymentLink(liga.shortCode, sessionId, TARJETA_MP)).rejects.toThrow('timeout')
    return { liga, sessionId }
  }

  it('🔴 cobro en duda de Mercado Pago, el canal pasa a Stripe y archivan la liga: el pago sigue en duda y su caso, abierto', async () => {
    const { liga, sessionId } = await enDudaConMp()
    await barrer(16)
    expect(await sinConfirmar()).toEqual([ABIERTO])
    await pasarAStripe(liga.id)
    await archivePaymentLink(m.venueId, liga.id)
    expect((await sesion(sessionId)).status).toBe('CHARGING')
    await barrer(32)
    expect(await sinConfirmar()).toEqual([ABIERTO])
  })

  it('🔴 su caso nace después del cambio: dice dónde buscarlo de verdad', async () => {
    const { liga } = await enDudaConMp()
    await pasarAStripe(liga.id)
    await barrer(16)
    const caso = await prisma.moneyAnomaly.findFirstOrThrow({ where: { venueId: m.venueId } })
    expect(caso.observedState).toMatchObject({ proveedor: 'Mercado Pago' })
  })

  it('🔴 con ese cobro en duda, a la segunda persona no se le entrega un pago de Stripe', async () => {
    const { liga, sessionId } = await enDudaConMp()
    await pasarAStripe(liga.id)
    await expect(createStripePaymentIntentForPaymentLink(liga.shortCode, {})).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' })
    expect([...mockIntentos.values()].at(-1)!.status).toBe('canceled')
    expect((await sesion(sessionId)).status).toBe('CHARGING')
  })

  it('🔴 pagó en la cuenta de Stripe anterior y archivan antes de su aviso: no se le dice «cancelado», y su venta entra', async () => {
    const liga = await crearLiga('STRIPE_CONNECT')
    const { paymentIntentId } = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    mockDeOtraCuenta.add(paymentIntentId)
    await archivePaymentLink(m.venueId, liga.id)
    expect((await sesion(paymentIntentId)).status).toBe('PENDING')
    expect(await pagarEnStripe(paymentIntentId)).toBe(true)
    expect(await ventas()).toBe(1)
  })

  it('🔴 los de la cuenta anterior no traban la liga, aunque sean 50; si uno sí cobró, queda su caso', async () => {
    const liga = await crearLiga('STRIPE_CONNECT')
    const { paymentIntentId: vieja } = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    const { metadata, ...base } = await sesion(vieja)
    await prisma.checkoutSession.createMany({
      data: Array.from({ length: 50 }, (_, i) => ({
        ...base,
        id: undefined,
        metadata: metadata as object,
        sessionId: `pi_ajeno_${m.key}_${i}`,
      })),
    })
    mockDeOtraCuenta.add(vieja)
    const { paymentIntentId: nueva } = (await createStripePaymentIntentForPaymentLink(liga.shortCode, {})) as any
    expect(await pagarEnStripe(nueva)).toBe(true)
    expect(await pagarEnStripe(vieja)).toBe(true)
    expect(await ventas()).toBe(2)
    expect(await casos()).toHaveLength(1)
  })
})

describe('Mercado Pago: el SERVIDOR cobra una vez', () => {
  const abrir = async (shortCode: string) => (await createMercadoPagoPaymentIntentForPaymentLink(shortCode, {})).sessionId
  const pagar = (shortCode: string, id: string) => executeMercadoPagoPaymentForPaymentLink(shortCode, id, TARJETA_MP)
  /** Un envío que ya leyó la sesión y se queda esperando las llaves; al llegarle, el negocio ya había cambiado de cuenta. */
  const llegaTardeConLaCuenta = async (mpUserId: string, shortCode: string, id: string) => {
    let seguir!: () => void
    jest
      .mocked(loadCredentials)
      .mockImplementationOnce(
        () =>
          new Promise(
            si => (seguir = () => si({ accessToken: 'x', publicKey: 'pk', mpUserId, expiresAt: new Date(Date.now() + 1e8) } as never)),
          ),
      )
    const tarde = pagar(shortCode, id).then(
      () => 'cobró',
      e => e.code ?? 'en proceso',
    )
    while (!seguir) await new Promise(r => setTimeout(r, 5))
    return { tarde, seguir }
  }
  /** MP encuentra un pago con esa referencia. */
  const siCobro = (external_reference: string, status = 'approved') => {
    const pago = { id: 7_000_000 + ++mockN, status, external_reference, payment_type_id: 'credit_card' }
    mockMpBuscar.mockResolvedValue(pago)
    mockMpConsultar.mockResolvedValue(pago)
    return pago
  }

  it('🔴 dos personas mandan su tarjeta a la vez: sale un solo cobro y a la otra se le dice que no se cobró', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    const r = await Promise.allSettled([pagar(liga.shortCode, a), pagar(liga.shortCode, b)])
    expect(r.map(codigo).sort()).toEqual(['PAYMENT_NOT_CHARGED', 'ok'])
    expect(mockMpCrear).toHaveBeenCalledTimes(1)
    expect(await ventas()).toBe(1)
  })

  it('🔴 la primera quedó pendiente (OXXO, SPEI o el banco la está validando): la segunda no se cobra', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    mockMpCrear.mockResolvedValueOnce({ id: 8_000_000 + ++mockN, status: 'pending', status_detail: 'x' })
    await pagar(liga.shortCode, a)
    await expect(pagar(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED' })
    await expect(pagar(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED' }) // se perdió esa respuesta y repite
    expect(mockMpCrear).toHaveBeenCalledTimes(1)
  })

  // hz:3e3883b6:D5: ese intento se cierra (MP no recuerda su 4xx: con la misma llave todavía cobraría) y la página abre otro.
  it.each(['ella, en otro intento,', 'otra persona'])('MP rechaza los datos (4xx): no se cobró, y %s puede pagar', async quien => {
    const liga = await crearLiga('MERCADO_PAGO')
    const [a, deOtra] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    mockMpCrear.mockRejectedValueOnce(Object.assign(new Error('MP createPayment failed: 400'), { mpStatus: 400, mpCausas: ['4050'] }))
    await expect(pagar(liga.shortCode, a)).rejects.toMatchObject({ code: 'PAYMENT_DATA_REJECTED' })
    expect(await sesion(a)).toMatchObject({ status: 'CANCELLED', chargeReviewAt: null })
    await expect(pagar(liga.shortCode, a)).rejects.toMatchObject({ code: 'PAYMENT_DATA_REJECTED' }) // repetirlo dice lo mismo y no sale
    const b = quien === 'otra persona' ? deOtra : await abrir(liga.shortCode)
    await pagar(liga.shortCode, b)
    expect(mockMpCrear.mock.calls.map(c => c[0].idempotencyKey)).toEqual([a, b])
    expect(await ventas()).toBe(1)
  })

  it('🔴 se pierde la respuesta de MP: la misma persona reintenta el MISMO envío; otra no puede pagar mientras tanto', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    mockMpCrear.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'))
    await expect(pagar(liga.shortCode, a)).rejects.toThrow('timeout')
    await expect(pagar(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED' })
    await pagar(liga.shortCode, a)
    expect(mockMpCrear.mock.calls.map(c => c[0].idempotencyKey)).toEqual([a, a])
    expect(await ventas()).toBe(1)
  })

  it('🔴 el rechazo de un REINTENTO no prueba que el primer envío no cobró: la liga sigue apartada', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    mockMpCrear.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'))
    await expect(pagar(liga.shortCode, a)).rejects.toThrow('timeout')
    mockMpCrear.mockRejectedValueOnce(Object.assign(new Error('MP createPayment failed: 429'), { mpStatus: 429 }))
    await expect(pagar(liga.shortCode, a)).rejects.toThrow('429')
    expect((await sesion(a)).status).toBe('CHARGING')
    await expect(pagar(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED' })
    expect(mockMpCrear).toHaveBeenCalledTimes(2)
  })

  it('🔴 el rechazo del PRIMER envío llega con su reintento en camino: no suelta la liga', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    let rechazar!: (e: Error) => void
    let aprobar!: () => void
    mockMpCrear.mockImplementationOnce(() => new Promise((_, no) => (rechazar = no)))
    const primero = pagar(liga.shortCode, a)
    primero.catch(() => undefined)
    while (!rechazar) await new Promise(r => setTimeout(r, 5))
    const pago = { id: 6_000_000 + ++mockN, status: 'approved', status_detail: 'ok', payment_type_id: 'credit_card' }
    mockMpCrear.mockImplementationOnce(() => new Promise(si => (aprobar = () => si(pago))))
    const reintento = pagar(liga.shortCode, a)
    while (!aprobar) await new Promise(r => setTimeout(r, 5))
    rechazar(Object.assign(new Error('MP createPayment failed: 429'), { mpStatus: 429 }))
    await expect(primero).rejects.toThrow('429')
    await expect(pagar(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED' })
    aprobar()
    await reintento
    expect(mockMpCrear).toHaveBeenCalledTimes(2)
    expect(await ventas()).toBe(1)
  })

  it('🔴 el negocio cambió su cuenta de Mercado Pago: el envío en duda no se repite en la cuenta nueva', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    mockMpCrear.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'))
    await expect(pagar(liga.shortCode, a)).rejects.toThrow('timeout')
    mockCuentaMp = '2'
    await expect(pagar(liga.shortCode, a)).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' })
    await expect(pagar(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED' })
    expect(mockMpCrear).toHaveBeenCalledTimes(1)
  })

  it('🔴 su pago ya está pendiente en Mercado Pago y el negocio cambia de cuenta: no se le dice que «no se cobró»', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const a = await abrir(liga.shortCode)
    mockMpCrear.mockResolvedValueOnce({ id: 6_000_000 + ++mockN, status: 'in_process', status_detail: 'x', payment_type_id: 'credit_card' })
    await pagar(liga.shortCode, a)
    mockCuentaMp = '2'
    await expect(pagar(liga.shortCode, a)).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' })
    mockCuentaMp = '1'
    await archivePaymentLink(m.venueId, liga.id)
    await expect(pagar(liga.shortCode, a)).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' })
    expect((await sesion(a)).status).toBe('PENDING')
    expect(mockMpCrear).toHaveBeenCalledTimes(1)
  })

  it('🔴 el negocio cambia de cuenta antes del primer envío: no se manda a la cuenta nueva y la anotada no cambia', async () => {
    const liga = await crearLiga('MERCADO_PAGO', { isReusable: true })
    const a = await abrir(liga.shortCode)
    mockCuentaMp = '2'
    await expect(pagar(liga.shortCode, a)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED' })
    expect(mockMpCrear).not.toHaveBeenCalled()
    expect(await sesion(a)).toMatchObject({ status: 'CANCELLED', metadata: { mpUserId: '1' } })
  })

  it('🔴 un formulario abierto hace más de un año cobra igual, y si se pierde la respuesta el barrido también lo encuentra', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const a = await abrir(liga.shortCode)
    await prisma.checkoutSession.update({ where: { sessionId: a }, data: { createdAt: new Date(Date.now() - 400 * 24 * 60 * 60_000) } })
    mockMpCrear.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'))
    await expect(pagar(liga.shortCode, a)).rejects.toThrow('timeout')
    siCobro(a)
    await barrer()
    expect((await sesion(a)).status).toBe('COMPLETED')
    expect(await ventas()).toBe(1)
  })

  it('🔴 dos envíos del mismo formulario: al que llegó tarde nunca se le dice «no se cobró» si el otro cobró', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const a = await abrir(liga.shortCode)
    const { tarde, seguir } = await llegaTardeConLaCuenta('2', liga.shortCode, a)
    await pagar(liga.shortCode, a)
    seguir()
    expect(await tarde).toBe('en proceso')
    expect((await sesion(a)).status).toBe('COMPLETED')
    expect(mockMpCrear).toHaveBeenCalledTimes(1)
  })

  describe('página abierta antes de publicar (sin cuenta anotada)', () => {
    const abrirDeAntes = async (shortCode: string) => {
      const sessionId = await abrir(shortCode)
      const { mpUserId: _, ...metadata } = (await sesion(sessionId)).metadata as Prisma.JsonObject
      await prisma.checkoutSession.update({ where: { sessionId }, data: { metadata } })
      return sessionId
    }

    it('paga normal; y a la otra, que pudo cobrar con el SERVIDOR anterior, no se le dice «no se cobró» ni se cancela', async () => {
      const liga = await crearLiga('MERCADO_PAGO')
      const [a, b] = [await abrirDeAntes(liga.shortCode), await abrirDeAntes(liga.shortCode)]
      await pagar(liga.shortCode, a)
      expect(await sesion(a)).toMatchObject({ status: 'COMPLETED', metadata: { mpUserId: '1' } })
      for (const _toque of [1, 2]) await expect(pagar(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' })
      expect((await sesion(b)).status).toBe('PENDING')
    })

    it('🔴 dos envíos que se cruzan con un cambio de cuenta: el atrasado no se manda a la cuenta nueva ni pisa la anotada', async () => {
      const liga = await crearLiga('MERCADO_PAGO')
      const a = await abrirDeAntes(liga.shortCode)
      const { tarde, seguir } = await llegaTardeConLaCuenta('2', liga.shortCode, a)
      mockMpCrear.mockResolvedValueOnce({ id: 6_500_000, status: 'in_process', status_detail: 'x', payment_type_id: 'credit_card' })
      await pagar(liga.shortCode, a)
      seguir()
      expect(await tarde).toBe('en proceso')
      expect(await sesion(a)).toMatchObject({ status: 'PENDING', mpPaymentId: '6500000', metadata: { mpUserId: '1' } })
      expect(mockMpCrear).toHaveBeenCalledTimes(1)
    })

    it('🔴 su cuenta queda anotada al apartar la liga: un reintento tras cambiar de cuenta no la pisa ni se manda a la nueva', async () => {
      const liga = await crearLiga('MERCADO_PAGO')
      const a = await abrirDeAntes(liga.shortCode)
      let alCobrar: unknown
      mockMpCrear.mockImplementationOnce(async () => {
        alCobrar = await sesion(a) // si el proceso muriera aquí, ya están las dos cosas
        throw new Error('timeout of 30000ms exceeded')
      })
      await expect(pagar(liga.shortCode, a)).rejects.toThrow('timeout')
      expect(alCobrar).toMatchObject({ status: 'CHARGING', metadata: { mpUserId: '1' } })
      mockCuentaMp = '2'
      await expect(pagar(liga.shortCode, a)).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' })
      expect(await sesion(a)).toMatchObject({ status: 'CHARGING', metadata: { mpUserId: '1' } })
      expect(mockMpCrear).toHaveBeenCalledTimes(1)
    })
  })

  it('🔴 a quien se le frenó su primer envío, su sesión queda cancelada: la página no le dice «pago pendiente»', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    await pagar(liga.shortCode, a)
    await expect(pagar(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED' })
    expect((await sesion(b)).status).toBe('CANCELLED')
  })

  it('🔴 el cobro directo del negocio no acepta el pago de una liga', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const a = await abrir(liga.shortCode)
    const { slug } = await prisma.venue.findUniqueOrThrow({ where: { id: m.venueId }, select: { slug: true } })
    await expect(executeMercadoPagoPaymentForVenue(slug, a, TARJETA_MP)).rejects.toMatchObject({ statusCode: 400 })
    expect(mockMpCrear).not.toHaveBeenCalled()
  })

  it('🔴 un «pendiente» viejo no revive un rechazo del MISMO pago (dejaría la liga apartada para siempre)', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const { id } = await sesion(await abrir(liga.shortCode))
    const estado = async () => (await prisma.checkoutSession.findUniqueOrThrow({ where: { id } })).status
    await escribirDesenlaceDeMercadoPago({ sessionDbId: id, mpPaymentId: '77', status: 'CANCELLED', motivo: null })
    await escribirDesenlaceDeMercadoPago({ sessionDbId: id, mpPaymentId: '77', status: 'PENDING', motivo: null })
    expect(await estado()).toBe('CANCELLED')
    // Cancelada sólo aquí (sin número de pago): su «pendiente» sí se escribe, para que el barrido la siga.
    await prisma.checkoutSession.update({ where: { id }, data: { mpPaymentId: null } })
    await escribirDesenlaceDeMercadoPago({ sessionDbId: id, mpPaymentId: '77', status: 'PENDING', motivo: null })
    expect(await estado()).toBe('PENDING')
  })

  describe('sin respuesta de MP y sin su aviso: la liga se queda apartada hasta saber', () => {
    const enDuda = async () => {
      const liga = await crearLiga('MERCADO_PAGO')
      const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
      mockMpCrear.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'))
      await expect(pagar(liga.shortCode, a)).rejects.toThrow('timeout')
      return { liga, a, b }
    }

    it('antes de 15 min no se pregunta ni nace un caso: su respuesta puede venir en camino', async () => {
      await enDuda()
      await barrer(14)
      expect(mockMpBuscar).not.toHaveBeenCalled()
      expect(await sinConfirmar()).toEqual([])
    })

    it('🔴 MP dice que sí cobró: nace su venta, sin caso, y la otra persona ya no paga', async () => {
      const { liga, a, b } = await enDuda()
      siCobro(a)
      await barrer()
      expect((await sesion(a)).status).toBe('COMPLETED')
      expect([await ventas(), await sinConfirmar()]).toEqual([1, []])
      await expect(pagar(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED', message: LIGA_YA_USADA })
    })

    it('MP dice que lo rechazó: la liga queda libre', async () => {
      const { liga, a, b } = await enDuda()
      siCobro(a, 'rejected')
      await barrer()
      expect((await sesion(a)).status).toBe('CANCELLED')
      await pagar(liga.shortCode, b)
      expect([await ventas(), await sinConfirmar()]).toEqual([1, []])
    })

    it.each([
      ['contesta que no encuentra ese pago', () => mockMpBuscar.mockResolvedValue(null)],
      ['no contesta', () => mockMpBuscar.mockRejectedValue(new Error('sin red'))],
      ['es de otra cuenta: el negocio la cambió', () => ((mockCuentaMp = '2'), mockMpBuscar.mockResolvedValue(null))],
    ])('🔴 MP %s: nadie más paga y nace UN caso; si después llega su aviso, el caso se cierra solo', async (_, comoEsta) => {
      const { liga, a, b } = await enDuda()
      comoEsta()
      await barrer(16)
      await barrer(32)
      expect((await sesion(a)).status).toBe('CHARGING')
      await expect(pagar(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED', message: PAGO_EN_PROCESO })
      expect(await sinConfirmar()).toEqual([ABIERTO])
      const mpPaymentId = String(7_000_000 + ++mockN)
      await escribirDesenlaceDeMercadoPago({ sessionDbId: (await sesion(a)).id, mpPaymentId, status: 'COMPLETED', motivo: null })
      await finalizeMercadoPagoCheckout({ sessionId: a, mpPaymentId })
      await barrer(48)
      expect(await sinConfirmar()).toEqual([{ ...ABIERTO, resolvedBy: 'SYSTEM' }])
      expect(await ventas()).toBe(1)
    })

    it('🔴 MP dice que sí cobró y al guardar la venta algo falla: el caso sigue abierto hasta que hay venta', async () => {
      const { a } = await enDuda()
      await barrer(16) // MP todavía no sabe: nace el caso
      siCobro(a)
      await sinPoderGuardarVentas(() => barrer(32))
      expect((await sesion(a)).status).toBe('COMPLETED')
      expect([await ventas(), await sinConfirmar()]).toEqual([0, [ABIERTO]])
      await barrer(48)
      expect([await ventas(), await sinConfirmar()]).toEqual([1, [{ ...ABIERTO, resolvedBy: 'SYSTEM' }]])
    })

    it('🔴 la aprobación llegó al momento pero su venta no se pudo guardar: a los 15 min también nace el caso', async () => {
      const liga = await crearLiga('MERCADO_PAGO')
      const a = await abrir(liga.shortCode)
      await sinPoderGuardarVentas(async () => {
        const { paymentId } = await pagar(liga.shortCode, a)
        mockMpConsultar.mockResolvedValue({ id: paymentId, status: 'approved', external_reference: a, payment_type_id: 'credit_card' })
        await barrer(14)
        expect(await sinConfirmar()).toEqual([])
        await barrer(16)
      })
      expect([await ventas(), await sinConfirmar()]).toEqual([0, [ABIERTO]])
      await barrer(32)
      expect([await ventas(), await sinConfirmar()]).toEqual([1, [{ ...ABIERTO, resolvedBy: 'SYSTEM' }]])
    })

    it('🔴 MP contesta «en revisión» en un formulario de hace más de un año: el caso no se cierra', async () => {
      const { a } = await enDuda()
      await prisma.checkoutSession.update({ where: { sessionId: a }, data: { createdAt: new Date(Date.now() - 400 * 24 * 60 * 60_000) } })
      await barrer(16)
      siCobro(a, 'in_process')
      await barrer(32)
      await barrer(48)
      expect((await sesion(a)).status).toBe('PENDING')
      expect(await sinConfirmar()).toEqual([ABIERTO])
    })

    it('🔴 cada vuelta que falla cuenta: encontrar otra vez el pago no regresa el contador a cero', async () => {
      const { a } = await enDuda()
      siCobro(a)
      mockMpConsultar.mockRejectedValue(new Error('MP getPayment failed: 500'))
      for (const min of [16, 32, 48]) await barrer(min)
      const eventos = await prisma.mercadoPagoWebhookEvent.findMany({
        where: { requestId: `barrido:${a}` },
        select: { errorMessage: true },
      })
      expect(eventos).toEqual([{ errorMessage: expect.stringMatching(/^\[barrido 3\//) }])
      expect(await sinConfirmar()).toEqual([ABIERTO])
    })

    it('🔴 un caso que alguien ya cerró no se vuelve a abrir', async () => {
      await enDuda()
      mockMpBuscar.mockResolvedValue(null)
      await barrer(16)
      await cerrarCaso(17)
      await barrer(32)
      expect(await sinConfirmar()).toEqual([{ ...ABIERTO, resolvedBy: 'staff' }])
    })

    it('🔴 una persona cerró el caso porque no entró: ese formulario ya no manda otro cobro', async () => {
      const { liga, a } = await enDuda()
      await barrer(16)
      await cerrarCaso(17)
      await alMinuto(18, () => expect(pagar(liga.shortCode, a)).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' }))
      expect(mockMpCrear).toHaveBeenCalledTimes(1)
      expect((await sesion(a)).status).toBe('CHARGING')
      // Un aviso tardío del cobro anterior sí se registra.
      siCobro(a)
      await barrer(32)
      expect(await ventas()).toBe(1)
    })

    describe('el caso sale de cómo está el pago, no de lo que pase con los avisos de MP', () => {
      const UN_DIA = 24 * 60
      /** «En revisión»: MP le dio número pero todavía no dice si cobró. */
      const enRevision = async () => {
        const { liga, a, b } = await enDuda()
        const s = await sesion(a)
        await escribirDesenlaceDeMercadoPago({ sessionDbId: s.id, mpPaymentId: '88', status: 'PENDING', motivo: null })
        return { liga, a, b, s }
      }
      const aviso = (data: object) => prisma.mercadoPagoWebhookEvent.updateMany({ where: { mpUserId: `mp-${m.key}` }, data })
      const deMp = (sessionId: string, status: string) => ({ id: 88, status, external_reference: sessionId, order: null })

      it.each(['staff', 'SYSTEM'])(
        '🔴 lo había cerrado %s y el cobro entró después: el mismo caso se vuelve a abrir, con plazo nuevo',
        async quien => {
          const { a } = await enDuda()
          await barrer(16)
          await cerrarCaso(17, quien, { resolution: 'x', dueAt: new Date(0), escalatedAt: new Date(0) })
          siCobro(a)
          await sinPoderGuardarVentas(async () => {
            await barrer(32)
            await barrer(48)
          })
          expect([await ventas(), await sinConfirmar()]).toEqual([0, [ABIERTO]])
          const caso = await prisma.moneyAnomaly.findFirstOrThrow({ where: { venueId: m.venueId } })
          expect(caso).toMatchObject({ resolvedAt: null, resolution: null, resolutionKind: null, escalatedAt: null })
          expect(caso.dueAt!.getTime()).toBeGreaterThan(Date.now())
        },
      )

      it('regresión: lo cerró una persona DESPUÉS de que entró (ya lo devolvió o lo registró aparte): no se reabre', async () => {
        const liga = await crearLiga('MERCADO_PAGO')
        const a = await abrir(liga.shortCode)
        await sinPoderGuardarVentas(async () => {
          await pagar(liga.shortCode, a)
          await barrer(16)
          expect(await sinConfirmar()).toEqual([ABIERTO])
          await cerrarCaso(17)
          await barrer(32)
        })
        expect(await sinConfirmar()).toEqual([{ ...ABIERTO, resolvedBy: 'staff' }])
      })

      it('🔴 cerrado por una persona, el cobro entró después y el negocio desconectó su cuenta: también se reabre', async () => {
        const { a } = await enDuda()
        await barrer(16)
        await cerrarCaso(17)
        const { id, ecommerceMerchantId } = await sesion(a)
        await alMinuto(20, () => escribirDesenlaceDeMercadoPago({ sessionDbId: id, mpPaymentId: '88', status: 'COMPLETED', motivo: null }))
        await prisma.ecommerceMerchant.update({ where: { id: ecommerceMerchantId }, data: { providerMerchantId: null } })
        await barrer(32)
        expect(await sinConfirmar()).toEqual([ABIERTO])
      })

      describe('un caso y un envío en camino nunca coinciden: el envío se repite hasta el minuto 13 y el caso nace al 15', () => {
        const repetir = (min: number, liga: { shortCode: string }, a: string) => alMinuto(min, () => pagar(liga.shortCode, a))
        const CERRADO = { ...ABIERTO, resolvedBy: 'staff' }

        it('🔴 al minuto 12 todavía se repite; desde el 13 ya no sale otro cobro, haya caso o no', async () => {
          const { liga, a } = await enDuda()
          mockMpCrear.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'))
          await expect(repetir(12, liga, a)).rejects.toThrow('timeout')
          for (const min of [13.5, 14.9, 15.1, 20, 22]) {
            await expect(repetir(min, liga, a)).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT', message: PAGO_EN_PROCESO })
          }
          expect([mockMpCrear.mock.calls.length, (await sesion(a)).status]).toEqual([2, 'CHARGING'])
        })

        it('🔴 el cliente toca «Reintentar» cada cinco minutos: el caso nace igual y nada lo aplaza', async () => {
          const { liga, a } = await enDuda()
          for (const min of [5, 10, 15.1, 20.1, 25.1]) {
            mockMpCrear.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'))
            await repetir(min, liga, a).catch(() => undefined)
            await barrer(min + 1)
          }
          expect(await sinConfirmar()).toEqual([ABIERTO])
        })

        it('🔴 repite cada cinco minutos y MP ya tiene el cobro: el repaso lo encuentra igual', async () => {
          const { liga, a } = await enDuda()
          siCobro(a)
          for (const min of [15.1, 20.1]) {
            mockMpCrear.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'))
            await repetir(min, liga, a).catch(() => undefined)
            await barrer(min + 1)
          }
          expect(await ventas()).toBe(1)
        })

        it('🔴 soporte lo cierra a los segundos de que el cliente quiso repetir: se queda cerrado y ese formulario no cobra', async () => {
          const { liga, a } = await enDuda()
          await barrer(16)
          await repetir(20, liga, a).catch(() => undefined)
          await cerrarCaso(20.5)
          for (const min of [26, 60, UN_DIA + 60]) await barrer(min)
          await expect(repetir(27, liga, a)).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' })
          expect([await sinConfirmar(), mockMpCrear.mock.calls.length]).toEqual([[CERRADO], 1])
        })

        it('🔴 ya cerrado, MP avisa que lo tiene «en revisión» y deja de contestar: al día sin noticias se vuelve a abrir', async () => {
          const { a } = await enDuda()
          await barrer(16)
          await cerrarCaso(17)
          const { id } = await sesion(a)
          await alMinuto(20, () => escribirDesenlaceDeMercadoPago({ sessionDbId: id, mpPaymentId: '88', status: 'PENDING', motivo: null }))
          mockMpConsultar.mockRejectedValue(new Error('MP getPayment failed: 500'))
          await barrer(20 + UN_DIA - 5)
          expect(await sinConfirmar()).toEqual([CERRADO])
          await barrer(20 + UN_DIA + 1)
          expect(await sinConfirmar()).toEqual([ABIERTO])
        })

        it('regresión: con una ficha de OXXO o SPEI ya emitida, repetir su envío le devuelve LA MISMA ficha, sin mandar otro', async () => {
          const { liga, a } = await enRevision()
          const { mpPaymentId } = await sesion(a)
          const suFicha = { id: Number(mpPaymentId), status: 'pending', status_detail: 'pending_waiting_payment', external_reference: a }
          mockMpConsultar.mockResolvedValue(suFicha)
          await expect(repetir(40, liga, a)).resolves.toMatchObject({ paymentId: suFicha.id, status: 'pending' })
          expect(mockMpCrear).toHaveBeenCalledTimes(1)
        })
      })

      it('🔴 en revisión y MP deja de contestar: al día sin noticias nace, aunque sus 72 intentos ya se hayan acabado', async () => {
        await enRevision()
        mockMpConsultar.mockRejectedValue(new Error('MP getPayment failed: 500'))
        await barrer(16)
        await aviso({ errorMessage: '[barrido 71/72] x' })
        expect((await barrer(21)).abandonados).toBe(1)
        await barrer(UN_DIA - 5)
        expect(await sinConfirmar()).toEqual([])
        await barrer(UN_DIA + 1)
        expect(await sinConfirmar()).toEqual([ABIERTO])
      })

      it.each([
        ['quedó ignorado (la cuenta estuvo en otra sucursal)', { processingStatus: 'ignored', errorMessage: 'session_not_found' }],
        ['cumplió 30 días con sólo 5 intentos', { errorMessage: '[barrido 5/72] x', createdAt: new Date(Date.now() - 31 * 86_400_000) }],
      ])('🔴 en revisión y su aviso %s: nadie más pregunta, así que al día nace', async (_que, data) => {
        await enRevision()
        mockMpConsultar.mockRejectedValue(new Error('MP getPayment failed: 500'))
        await barrer(16)
        await aviso(data)
        await barrer(UN_DIA + 1)
        expect(await sinConfirmar()).toEqual([ABIERTO])
      })

      it('🔴 en revisión y el barrido toca la sesión sin que MP diga nada: eso no es una noticia', async () => {
        const { s } = await enRevision()
        await alMinuto(UN_DIA - 20, () => prisma.checkoutSession.update({ where: { id: s.id }, data: { updatedAt: new Date() } }))
        await prisma.ecommerceMerchant.update({ where: { id: s.ecommerceMerchantId }, data: { providerMerchantId: null } })
        await barrer(UN_DIA + 1)
        expect(await sinConfirmar()).toEqual([ABIERTO])
      })

      it('🔴 en revisión, al otro día se aprueba y su venta no se guarda: el caso nace a los 15 min, no al día', async () => {
        const { s } = await enRevision()
        await alMinuto(60, () =>
          escribirDesenlaceDeMercadoPago({ sessionDbId: s.id, mpPaymentId: '88', status: 'COMPLETED', motivo: null }),
        )
        mockMpConsultar.mockRejectedValue(new Error('MP getPayment failed: 500'))
        await barrer(70)
        expect(await sinConfirmar()).toEqual([])
        await barrer(76)
        expect(await sinConfirmar()).toEqual([ABIERTO])
      })

      it('🔴 …y si la base falló justo al adelantar esa fecha, la siguiente vez que MP dice «aprobado» la adelanta', async () => {
        const { s } = await enRevision()
        const aprobar = () => escribirDesenlaceDeMercadoPago({ sessionDbId: s.id, mpPaymentId: '88', status: 'COMPLETED', motivo: null })
        const { chargeReviewAt } = await sesion(s.sessionId)
        await alMinuto(60, aprobar)
        await prisma.checkoutSession.update({ where: { id: s.id }, data: { chargeReviewAt } }) // como si no se hubiera escrito
        await alMinuto(65, aprobar)
        mockMpConsultar.mockRejectedValue(new Error('MP getPayment failed: 500'))
        await barrer(82)
        expect(await sinConfirmar()).toEqual([ABIERTO])
      })

      it('🔴 aprobado y sin venta, una persona cierra su caso antes de que venza el plazo nuevo: no se reabre sin noticias', async () => {
        const { a } = await enDuda()
        const s = await sesion(a)
        await barrer(16)
        expect(await sinConfirmar()).toEqual([ABIERTO])
        await alMinuto(20, () => escribirDesenlaceDeMercadoPago({ sessionDbId: s.id, mpPaymentId: '88', status: 'PENDING', motivo: null }))
        await alMinuto(60, () =>
          escribirDesenlaceDeMercadoPago({ sessionDbId: s.id, mpPaymentId: '88', status: 'COMPLETED', motivo: null }),
        )
        await cerrarCaso(70)
        mockMpConsultar.mockRejectedValue(new Error('MP getPayment failed: 500'))
        await barrer(81)
        expect(await sinConfirmar()).toEqual([{ ...ABIERTO, resolvedBy: 'staff' }])
      })

      it('🔴 en revisión y el negocio desconectó su cuenta: al día nace', async () => {
        const { s } = await enRevision()
        await prisma.ecommerceMerchant.update({ where: { id: s.ecommerceMerchantId }, data: { providerMerchantId: null } })
        await barrer(UN_DIA + 1)
        expect(await sinConfirmar()).toEqual([ABIERTO])
      })

      it('regresión: una ficha de OXXO o SPEI que MP sigue diciendo «pendiente» no abre caso ni a los tres días', async () => {
        const { a } = await enRevision()
        mockMpConsultar.mockResolvedValue(deMp(a, 'pending'))
        for (const dia of [1, 2, 3]) await barrer(dia * UN_DIA + 1)
        expect(mockMpConsultar.mock.calls.length).toBeGreaterThanOrEqual(3)
        expect(await sinConfirmar()).toEqual([])
      })

      it('🔴 no poder escribir en la bandeja no le quita a los demás negocios su vuelta', async () => {
        const { s } = await enRevision()
        mockMpConsultar.mockRejectedValue(new Error('MP getPayment failed: 500'))
        await barrer(16)
        await aviso({ errorMessage: '[barrido 71/72] x', createdAt: new Date(Date.now() - 86_400_000) })
        const otra = await crearLiga('MERCADO_PAGO')
        const b = await abrir(otra.shortCode)
        await sinPoderGuardarVentas(() => pagar(otra.shortCode, b))
        mockMpConsultar.mockImplementation(async (_t, id) => {
          if (String(id) === '88') throw new Error('MP getPayment failed: 500')
          return { ...deMp(b, 'approved'), id }
        })
        await prisma.checkoutSession.update({ where: { id: s.id }, data: { chargeReviewAt: new Date() } }) // ya le toca caso
        const sinBandeja = jest.spyOn(prisma.moneyAnomaly, 'createMany').mockRejectedValue(new Error('base ocupada'))
        try {
          expect(await barrer(32)).toMatchObject({ abandonados: 1, recuperados: 1 })
          expect(sinBandeja).toHaveBeenCalled()
        } finally {
          sinBandeja.mockRestore()
        }
        expect([await ventas(), (await sesion(s.sessionId)).paymentId]).toEqual([1, null])
      })
    })

    it('🔴 cada reintento vuelve a anotar la aprobación: el caso cuenta sus 15 min desde la primera', async () => {
      const liga = await crearLiga('MERCADO_PAGO')
      const a = await abrir(liga.shortCode)
      await sinPoderGuardarVentas(() => pagar(liga.shortCode, a))
      const { id, mpPaymentId } = await sesion(a)
      await alMinuto(10, () =>
        escribirDesenlaceDeMercadoPago({ sessionDbId: id, mpPaymentId: mpPaymentId!, status: 'COMPLETED', motivo: null }),
      )
      await sinPoderGuardarVentas(() => barrer(16))
      expect(await sinConfirmar()).toEqual([ABIERTO])
    })

    it('🔴 sin respuesta, y al minuto 16 MP dice que sí cobró pero la venta no se guarda: el caso nace en ESA vuelta', async () => {
      const { a } = await enDuda()
      siCobro(a)
      await sinPoderGuardarVentas(() => barrer(16))
      expect((await sesion(a)).status).toBe('COMPLETED')
      expect([await ventas(), await sinConfirmar()]).toEqual([0, [ABIERTO]])
    })

    it('🔴 el cliente repite su envío cada rato y ninguno contesta: los 15 min se cuentan desde el primero', async () => {
      const { liga, a } = await enDuda()
      mockMpCrear.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'))
      await alMinuto(12, () => expect(pagar(liga.shortCode, a)).rejects.toThrow('timeout'))
      await barrer(16)
      expect(await sinConfirmar()).toEqual([ABIERTO])
    })

    it('MP contestó que no a su primer envío: no hay nada que revisar', async () => {
      const liga = await crearLiga('MERCADO_PAGO')
      const a = await abrir(liga.shortCode)
      mockMpCrear.mockRejectedValueOnce(Object.assign(new Error('MP createPayment failed: 429'), { mpStatus: 429 }))
      await expect(pagar(liga.shortCode, a)).rejects.toMatchObject({ code: 'PAYMENT_DATA_REJECTED' })
      await barrer(20)
      expect(await sinConfirmar()).toEqual([])
    })

    it('🔴 el negocio no puede cancelar desde su sistema un pago que MP tiene en revisión: la liga sigue apartada', async () => {
      const { liga, a, b } = await enDuda()
      const { id, ecommerceMerchantId } = await sesion(a)
      await escribirDesenlaceDeMercadoPago({ sessionDbId: id, mpPaymentId: '88', status: 'PENDING', motivo: null })
      await expect(cancelCheckoutSession(a, ecommerceMerchantId)).rejects.toMatchObject({ statusCode: 400 })
      expect((await sesion(a)).status).toBe('PENDING')
      await expect(pagar(liga.shortCode, b)).rejects.toMatchObject({ message: PAGO_EN_PROCESO })
      // Una que nunca se mandó sí se cancela.
      const c = await abrir((await crearLiga('MERCADO_PAGO')).shortCode)
      expect((await cancelCheckoutSession(c, (await sesion(c)).ecommerceMerchantId)).status).toBe('CANCELLED')
    })

    it('🔴 el barrido pasa por la sesión mientras el cliente reintenta: su envío sale igual', async () => {
      const { liga, a } = await enDuda()
      const { tarde, seguir } = await llegaTardeConLaCuenta('1', liga.shortCode, a)
      await barrer(16)
      seguir()
      expect(await tarde).toBe('cobró')
      expect([mockMpCrear.mock.calls.length, await ventas()]).toEqual([2, 1])
    })

    it('regresión: a los pocos minutos, el mismo cliente sí puede repetir su mismo envío', async () => {
      const { liga, a } = await enDuda()
      await alMinuto(5, () => pagar(liga.shortCode, a))
      expect([mockMpCrear.mock.calls.length, await ventas()]).toEqual([2, 1])
    })

    it('🔴 «en revisión» al momento en un formulario de hace más de un mes: el barrido lo sigue y registra la venta', async () => {
      const liga = await crearLiga('MERCADO_PAGO')
      const a = await abrir(liga.shortCode)
      await prisma.checkoutSession.update({ where: { sessionId: a }, data: { createdAt: new Date(Date.now() - 45 * 24 * 60 * 60_000) } })
      const pago = siCobro(a)
      mockMpCrear.mockResolvedValueOnce({ ...pago, status: 'in_process', status_detail: 'x' })
      await pagar(liga.shortCode, a)
      expect(await ventas()).toBe(0)
      await barrer(16)
      expect(await ventas()).toBe(1)
    })

    it('🔴 muchas que MP no contesta no le quitan su turno a las demás', async () => {
      const { a } = await enDuda()
      const { ecommerceMerchantId, paymentLinkId, amount, expiresAt } = await sesion(a)
      const hace = (min: number) => new Date(Date.now() - min * 60_000)
      const ultima = `cs_mp_${m.key}_29`
      await prisma.checkoutSession.createMany({
        data: Array.from({ length: 30 }, (_, i) => ({
          ecommerceMerchantId,
          paymentLinkId,
          amount,
          expiresAt,
          status: 'CHARGING' as const,
          metadata: { mpUserId: '1' },
          sessionId: `cs_mp_${m.key}_${i}`,
          createdAt: hace(120 - i),
          updatedAt: hace(120 - i),
          chargeReviewAt: hace(100 - i),
        })),
      })
      let aLaVez = 0
      let maximo = 0
      const pago = siCobro(ultima)
      mockMpBuscar.mockImplementation(async (_t: string, ref: string) => {
        maximo = Math.max(maximo, ++aLaVez)
        await new Promise(r => setTimeout(r, 5))
        aLaVez--
        if (ref === ultima) return pago
        throw new Error('sin red')
      })
      await barrer(16)
      await barrer(21)
      expect((await sesion(ultima)).status).toBe('COMPLETED')
      expect((await sesion(a)).status).toBe('CHARGING')
      expect(maximo).toBe(5)
    })
  })

  it('🔴 archivada con el formulario abierto: no se manda el cobro', async () => {
    const liga = await crearLiga('MERCADO_PAGO')
    const a = await abrir(liga.shortCode)
    await archivePaymentLink(m.venueId, liga.id)
    await expect(pagar(liga.shortCode, a)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED' })
    expect(mockMpCrear).not.toHaveBeenCalled()
  })

  it('regresión: una liga reutilizable cobra a las dos', async () => {
    const liga = await crearLiga('MERCADO_PAGO', { isReusable: true })
    const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    await Promise.all([pagar(liga.shortCode, a), pagar(liga.shortCode, b)])
    expect(await ventas()).toBe(2)
  })
})

describe('Blumon: el SERVIDOR cobra una vez', () => {
  const TARJETA = { pan: '4111111111111111', cvv: '123', expMonth: '12', expYear: '2030', holderName: 'Ana' }
  const abrir = async (shortCode: string) => (await createCheckoutSession(shortCode, TARJETA)).sessionId

  it('🔴 dos personas con su tarjeta ya capturada confirman a la vez: se autoriza una sola', async () => {
    const liga = await crearLiga('BLUMON')
    const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    const r = await Promise.allSettled([completeCharge(liga.shortCode, a), completeCharge(liga.shortCode, b)])
    expect(r.map(codigo).sort()).toEqual(['PAYMENT_NOT_CHARGED', 'ok'])
    expect(mockAutorizar).toHaveBeenCalledTimes(1)
    expect(await ventas()).toBe(1)
  })

  it('🔴 la primera ya pagó: a la segunda no se le autoriza y su sesión queda como estaba', async () => {
    const liga = await crearLiga('BLUMON')
    const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    await completeCharge(liga.shortCode, a)
    await expect(completeCharge(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED' })
    expect((await sesion(b)).status).toBe('PROCESSING')
  })

  it('🔴 se pierde la respuesta de Blumon: nadie más paga esa liga y a los 15 min nace un caso (Blumon no avisa después)', async () => {
    const liga = await crearLiga('BLUMON')
    const [a, b] = [await abrir(liga.shortCode), await abrir(liga.shortCode)]
    mockAutorizar.mockRejectedValueOnce(new PaymentOutcomeUnknownError('timeout'))
    await expect(completeCharge(liga.shortCode, a)).rejects.toThrow()
    await expect(completeCharge(liga.shortCode, b)).rejects.toMatchObject({ code: 'PAYMENT_NOT_CHARGED' })
    await barrer(16)
    await barrer(32)
    expect((await sesion(a)).status).toBe('CHARGING')
    expect(await sinConfirmar()).toEqual([ABIERTO])
    expect(mockAutorizar).toHaveBeenCalledTimes(1)
  })

  // El SERVIDOR anterior la rechaza cuando el nuevo ya le puso fecha: vuelve a PROCESSING con la fecha de un envío que ya terminó.
  describe('un rechazo que conserva la fecha del envío anterior (Codex r10)', () => {
    const rechazadaConFecha = async () => {
      const liga = await crearLiga('BLUMON')
      const a = await abrir(liga.shortCode)
      await prisma.checkoutSession.update({ where: { sessionId: a }, data: { chargeReviewAt: new Date() } })
      return { liga, a }
    }

    it('🔴 Blumon ya dijo que no: no nace un caso', async () => {
      await rechazadaConFecha()
      await barrer(1)
      expect(await sinConfirmar()).toEqual([])
    })

    it('🔴 su caso ya se había cerrado y el siguiente envío se pierde: el caso vuelve a abrir a los 15 min', async () => {
      const { liga, a } = await rechazadaConFecha()
      await prisma.moneyAnomaly.create({
        data: {
          stripeEventId: `liga-sin-confirmar:${a}`,
          category: ABIERTO.category,
          venueId: m.venueId,
          expectedState: {},
          observedState: {},
        },
      })
      await cerrarCaso(1)
      mockAutorizar.mockRejectedValueOnce(new PaymentOutcomeUnknownError('timeout'))
      await expect(alMinuto(2, () => completeCharge(liga.shortCode, a))).rejects.toThrow()
      await barrer(16)
      expect(await sinConfirmar()).toEqual([{ ...ABIERTO, resolvedBy: 'staff' }])
      await barrer(18)
      expect(await sinConfirmar()).toEqual([ABIERTO])
    })
  })
})

describe('lo que dejó mandado el SERVIDOR anterior al publicar (sin fecha de revisión)', () => {
  /** Como la dejaba el SERVIDOR anterior: no conocía `chargeReviewAt`. */
  const heredada = async (proveedor: Proveedor, data: object) => {
    const liga = await crearLiga(proveedor)
    const { ecommerceMerchantId } = liga
    const s = await prisma.checkoutSession.create({
      data: {
        sessionId: `${proveedor === 'BLUMON' ? 'cs_pl' : proveedor === 'MERCADO_PAGO' ? 'cs_mp' : 'pi'}_vieja_${m.key}_${++mockN}`,
        ecommerceMerchantId,
        paymentLinkId: liga.id,
        amount: 500,
        expiresAt: new Date(Date.now() + 1e8),
        updatedAt: new Date(Date.now() - 3 * 60_000),
        ...data,
      } as any,
    })
    return { liga, s }
  }

  it.each([
    ['Blumon la cobraba y se perdió la respuesta', 'BLUMON', { status: 'CHARGING' }, 16],
    [
      'Mercado Pago la aprobó y su venta no se guardó',
      'MERCADO_PAGO',
      { status: 'COMPLETED', mpPaymentId: '88', completedAt: new Date() },
      16,
    ],
    ['Mercado Pago la tenía en revisión', 'MERCADO_PAGO', { status: 'PENDING', mpPaymentId: '88' }, 24 * 60 + 1],
  ] as const)('🔴 %s: el repaso le pone fecha y, si nadie sabe, nace su caso', async (_que, proveedor, data, cuando) => {
    mockMpConsultar.mockRejectedValue(new Error('MP getPayment failed: 500'))
    const { s } = await heredada(proveedor, data)
    await barrer(0)
    await barrer(cuando - 5)
    expect(await sinConfirmar()).toEqual([])
    await barrer(cuando)
    expect(await sinConfirmar()).toEqual([ABIERTO])
    expect((await sesion(s.sessionId)).paymentId).toBeNull()
  })

  // Todo lo que aparta una liga vigente termina con un caso, sin importar su edad; lo viejo que ya no estorba a nadie no llena la bandeja.
  describe('de hace más de 30 días', () => {
    const hace31 = () => ({ updatedAt: new Date(Date.now() - 31 * 24 * 60 * 60_000) })
    const alDia = 24 * 60 + 1

    it.each([
      ['Mercado Pago en revisión', 'MERCADO_PAGO', { status: 'PENDING', mpPaymentId: '88' }],
      ['Mercado Pago aprobado sin venta', 'MERCADO_PAGO', { status: 'COMPLETED', mpPaymentId: '88' }],
      ['Blumon sin respuesta', 'BLUMON', { status: 'CHARGING' }],
    ] as const)('🔴 %s: aparta la liga vigente, y nace su caso', async (_que, proveedor, data) => {
      mockMpConsultar.mockRejectedValue(new Error('MP getPayment failed: 401'))
      await heredada(proveedor, { ...data, ...hace31() })
      for (const min of [0, alDia]) await barrer(min)
      expect(await sinConfirmar()).toEqual([ABIERTO])
    })

    it('🔴 Mercado Pago contesta que lo rechazó: la liga se suelta sola y otra persona la paga', async () => {
      const { liga, s } = await heredada('MERCADO_PAGO', { status: 'PENDING', mpPaymentId: '88', ...hace31() })
      const { sessionId } = await createMercadoPagoPaymentIntentForPaymentLink(liga.shortCode, {})
      await expect(executeMercadoPagoPaymentForPaymentLink(liga.shortCode, sessionId, TARJETA_MP)).rejects.toThrow()
      mockMpConsultar.mockResolvedValue({ id: '88', status: 'rejected', external_reference: s.sessionId, payment_type_id: 'credit_card' })
      for (const min of [0, 16]) await barrer(min)
      const otra = await createMercadoPagoPaymentIntentForPaymentLink(liga.shortCode, {})
      await executeMercadoPagoPaymentForPaymentLink(liga.shortCode, otra.sessionId, TARJETA_MP)
      expect(await ventas()).toBe(1)
      expect(await sinConfirmar()).toEqual([])
    })

    it.each([
      ['reutilizable', { isReusable: true }],
      ['archivada', { status: 'ARCHIVED' }],
      ['ya cobrada', { paymentCount: 1 }],
    ] as const)('regresión: en una liga %s no abre caso', async (_que, cambio) => {
      const { liga } = await heredada('MERCADO_PAGO', { status: 'PENDING', mpPaymentId: '88', ...hace31() })
      await prisma.paymentLink.update({ where: { id: liga.id }, data: cambio })
      for (const min of [0, alDia]) await barrer(min)
      expect(await sinConfirmar()).toEqual([])
    })
  })

  it('🔴 el SERVIDOR anterior todavía la cobra y Blumon la rechaza: no se adopta a medias ni abre caso', async () => {
    const { s } = await heredada('BLUMON', { status: 'CHARGING', updatedAt: new Date() })
    await barrer(1)
    await prisma.checkoutSession.update({ where: { id: s.id }, data: { status: 'PROCESSING' } }) // el SERVIDOR anterior no conoce la fecha
    for (const min of [16, 24 * 60 + 1]) await barrer(min)
    expect(await sinConfirmar()).toEqual([])
  })

  it.each([
    ['un formulario que nadie mandó', 'MERCADO_PAGO', { status: 'PENDING' }],
    ['una tarjeta de Blumon capturada sin confirmar', 'BLUMON', { status: 'PROCESSING' }],
    ['un pago de Stripe abierto', 'STRIPE_CONNECT', { status: 'PENDING' }],
    ['un pago de Stripe ya cobrado', 'STRIPE_CONNECT', { status: 'COMPLETED', completedAt: new Date() }],
    ['uno de Mercado Pago rechazado', 'MERCADO_PAGO', { status: 'CANCELLED', mpPaymentId: '88' }],
  ] as const)('regresión: %s no abre caso', async (_que, proveedor, data) => {
    const { s } = await heredada(proveedor, data)
    for (const min of [0, 16, 24 * 60 + 1]) await barrer(min)
    expect((await sesion(s.sessionId)).chargeReviewAt).toBeNull()
    expect(await sinConfirmar()).toEqual([])
  })
})

// hz:3e3883b6:D4: la página de cobro del negocio (`?venue=`) manda su pago con el MISMO envío que una liga.
describe('Página de cobro del negocio, sin liga: un pago nunca se queda sin venta ni sin caso', () => {
  let slug: string
  let canal: string
  beforeEach(async () => {
    canal = (await crearLiga('MERCADO_PAGO')).ecommerceMerchantId
    slug = (await prisma.venue.findUniqueOrThrow({ where: { id: m.venueId } })).slug
    mockMpBuscar.mockResolvedValue(null)
  })
  const abrir = async () => (await createMercadoPagoPaymentIntentForVenue(slug, { amount: 350 })).sessionId
  const pagar = (id: string) => executeMercadoPagoPaymentForVenue(slug, id, TARJETA_MP)
  const cobradas = () => prisma.payment.count({ where: { venueId: m.venueId } })
  const seCorta = () => mockMpCrear.mockRejectedValueOnce(new Error('timeout of 30000ms exceeded'))
  const enDuda = async () => {
    const id = await abrir()
    seCorta()
    await expect(pagar(id)).rejects.toThrow('timeout')
    return id
  }
  const mpLoTiene = (external_reference: string, status = 'approved') => {
    const pago = { id: 7_000_000 + ++mockN, status, external_reference, payment_type_id: 'credit_card' }
    mockMpBuscar.mockImplementation(async (_t: string, ref: string) => (ref === external_reference ? pago : null))
    mockMpConsultar.mockResolvedValue(pago)
    return pago
  }
  const llegaElAviso = (pago: number) =>
    handleIpn({
      payload: { type: 'payment', action: 'payment.updated', user_id: `mp-${m.key}`, data: { id: String(pago) } } as never,
      requestId: `aviso-${++mockN}`,
    })

  it('🔴 se pierden la respuesta y el aviso, y MP sí cobró: el repaso lo encuentra y nace su venta, sin caso', async () => {
    const id = await enDuda()
    mpLoTiene(id)
    await barrer(14)
    expect([await cobradas(), mockMpBuscar.mock.calls.length]).toEqual([0, 0]) // su respuesta puede venir en camino
    await barrer(16)
    expect((await sesion(id)).status).toBe('COMPLETED')
    expect([await cobradas(), await sinConfirmar()]).toEqual([1, []])
  })

  it.each([
    ['contesta que no encuentra ese pago', () => mockMpBuscar.mockResolvedValue(null)],
    ['no contesta', () => mockMpBuscar.mockRejectedValue(new Error('sin red'))],
    ['es de otra cuenta: el negocio la cambió y luego la regresa', () => (mockCuentaMp = '2')],
  ])('🔴 MP %s: nace UN caso; si después llega su aviso, se cierra solo', async (_, comoEsta) => {
    const id = await enDuda()
    comoEsta()
    await barrer(16)
    await barrer(32)
    expect(await sinConfirmar()).toEqual([ABIERTO])
    mockCuentaMp = '1'
    await expect(llegaElAviso(mpLoTiene(id).id)).resolves.toMatchObject({ status: 'processed' })
    await barrer(48)
    expect([await cobradas(), await sinConfirmar()]).toEqual([1, [{ ...ABIERTO, resolvedBy: 'SYSTEM' }]])
  })

  it('🔴 su caso dice de qué negocio es, dónde se cobró y con qué referencia buscarlo; no habla de una liga', async () => {
    const id = await enDuda()
    await barrer(16)
    const caso = await prisma.moneyAnomaly.findFirstOrThrow({ where: { venueId: m.venueId } })
    expect(Number(caso.amount)).toBe(350)
    expect(caso.observedState).toEqual({
      origen: 'Página de cobro del negocio',
      sessionId: id,
      proveedor: 'Mercado Pago',
      cuentaDelProveedor: '1',
      formularioAbierto: expect.any(String),
    })
    expect((caso.expectedState as { motivo: string }).motivo).not.toMatch(/liga/)
  })

  it('🔴 cobrado y su venta no se puede guardar: caso a los 15 min, y se cierra cuando la venta entra', async () => {
    const id = await abrir()
    await sinPoderGuardarVentas(async () => {
      const { paymentId } = await pagar(id)
      mockMpConsultar.mockResolvedValue({ id: paymentId, status: 'approved', external_reference: id, payment_type_id: 'credit_card' })
      await barrer(14)
      expect(await sinConfirmar()).toEqual([])
      await barrer(16)
    })
    expect([await cobradas(), await sinConfirmar()]).toEqual([0, [ABIERTO]])
    await barrer(32)
    expect([await cobradas(), await sinConfirmar()]).toEqual([1, [{ ...ABIERTO, resolvedBy: 'SYSTEM' }]])
  })

  it('🔴 el dueño mueve su cuenta de Mercado Pago a otra sucursal antes del repaso: nace su caso, y si la regresa entra la venta', async () => {
    const id = await enDuda()
    const pago = mpLoTiene(id)
    const de = (providerMerchantId: string | null) =>
      prisma.ecommerceMerchant.update({ where: { id: canal }, data: { providerMerchantId } })
    const cuenta = `mp-${m.key}`
    await de(null)
    const otro = await prisma.ecommerceMerchant.findUniqueOrThrow({ where: { id: canal }, include: { venue: true } })
    const sucursal = await prisma.venue.create({
      data: { organizationId: otro.venue.organizationId, name: 'Otra sucursal', slug: `${slug}-otra` },
    })
    await prisma.ecommerceMerchant.create({
      data: {
        venueId: sucursal.id,
        providerId: otro.providerId,
        channelName: 'Otra',
        businessName: 'Otra sucursal',
        contactEmail: `${m.key}-otra@example.test`,
        publicKey: `pk_test_${m.key}_otra`,
        secretKeyHash: `hash-${m.key}-otra`,
        providerCredentials: {},
        providerMerchantId: cuenta,
      } as any,
    })
    await expect(llegaElAviso(pago.id)).resolves.toMatchObject({ reason: 'session_not_found' })
    await barrer(16)
    expect([await cobradas(), await sinConfirmar()]).toEqual([0, [ABIERTO]])
    expect(await prisma.payment.count({ where: { venueId: sucursal.id } })).toBe(0)
    await prisma.venue.delete({ where: { id: sucursal.id } }) // con su canal
    await de(cuenta)
    await barrer(32)
    expect([await cobradas(), await sinConfirmar()]).toEqual([1, [{ ...ABIERTO, resolvedBy: 'SYSTEM' }]])
  })

  describe('repetir el mismo envío', () => {
    it('🔴 a los pocos minutos sale con la misma llave y queda UNA venta; pasados los 13:07 ya no sale otro', async () => {
      const id = await enDuda()
      await alMinuto(12.9, () => pagar(id))
      expect(mockMpCrear.mock.calls.map(([p]) => p.idempotencyKey)).toEqual([id, id])
      expect(await cobradas()).toBe(1)

      const otro = await enDuda()
      mockMpCrear.mockClear()
      await expect(alMinuto(13.2, () => pagar(otro))).rejects.toMatchObject({
        code: 'PAYMENT_IN_FLIGHT',
        message: /^Tu pago sigue en proceso/,
      })
      expect(mockMpCrear).not.toHaveBeenCalled()
    })

    it('MP rechaza los datos (4xx) en su primer envío: no se cobró, puede volver a pagar y no nace un caso', async () => {
      const id = await abrir()
      mockMpCrear.mockRejectedValueOnce(Object.assign(new Error('datos'), { mpStatus: 400 }))
      await expect(pagar(id)).rejects.toMatchObject({ code: 'PAYMENT_DATA_REJECTED' })
      expect(await sesion(id)).toMatchObject({ status: 'CANCELLED', chargeReviewAt: null })
      await barrer(16)
      expect(await sinConfirmar()).toEqual([])
      await pagar(await abrir())
      expect(await cobradas()).toBe(1)
    })

    it('🔴 el rechazo de un REINTENTO no prueba que el primero no cobró: sigue en duda y nace su caso', async () => {
      const id = await enDuda()
      mockMpCrear.mockRejectedValueOnce(Object.assign(new Error('datos'), { mpStatus: 400 }))
      await expect(pagar(id)).rejects.toThrow('datos')
      await barrer(16)
      expect(await sinConfirmar()).toEqual([ABIERTO])
    })

    it('🔴 el negocio cambió su cuenta: el envío en duda no se repite en la cuenta nueva', async () => {
      const id = await enDuda()
      mockMpCrear.mockClear()
      mockCuentaMp = '2'
      await expect(pagar(id)).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' })
      expect(mockMpCrear).not.toHaveBeenCalled()
    })

    it.each([
      ['MP contestó «en revisión» y esa respuesta no llegó a la página', 16],
      ['su caso ya nació y luego MP avisa que sigue «en revisión»', 40],
    ])('🔴 %s: repetir ya no manda otro cobro, sólo le pregunta a MP cómo va', async (_, minuto) => {
      const id = minuto === 16 ? await abrir() : await enDuda()
      if (minuto === 16) {
        mockMpCrear.mockResolvedValueOnce({ id: 88, status: 'in_process', status_detail: 'x', payment_type_id: 'credit_card' })
        await pagar(id)
      } else {
        await barrer(16)
        const db = (await sesion(id)).id
        await alMinuto(17, () => escribirDesenlaceDeMercadoPago({ sessionDbId: db, mpPaymentId: '88', status: 'PENDING', motivo: null }))
      }
      mockMpCrear.mockClear()
      const estado = (status: string) =>
        mockMpConsultar.mockResolvedValue({ id: 88, status, status_detail: 'x', external_reference: id, payment_type_id: 'credit_card' })
      estado('in_process')
      await expect(alMinuto(minuto, () => pagar(id))).resolves.toMatchObject({ paymentId: 88, status: 'in_process' })
      expect([(await sesion(id)).status, await cobradas()]).toEqual(['PENDING', 0])
      estado('approved')
      await expect(alMinuto(minuto + 1, () => pagar(id))).resolves.toMatchObject({ paymentId: 88, status: 'approved' })
      expect([(await sesion(id)).status, await cobradas()]).toEqual(['COMPLETED', 1])
      expect(mockMpCrear).not.toHaveBeenCalled()
    })

    it.each([
      ['no contesta', new Error('sin red')],
      ['contesta que está caído', Object.assign(new Error('MP getPayment failed: 503'), { mpStatus: 503 })],
      ['contesta que son demasiadas preguntas', Object.assign(new Error('MP getPayment failed: 429'), { mpStatus: 429 })],
    ])('🔴 se le pregunta y MP %s: la página conserva su botón, y al volver a tocarlo ve su ficha', async (_, error) => {
      const id = await abrir()
      const ficha = { id: 88, status: 'pending', status_detail: 'pending_waiting_payment', payment_type_id: 'ticket' }
      mockMpCrear.mockResolvedValueOnce(ficha)
      await pagar(id)
      mockMpCrear.mockClear()
      const antes = await sesion(id)
      mockMpConsultar.mockRejectedValueOnce(error)
      const fallo = await pagar(id).catch(e => e)
      expect([fallo.statusCode, codigoDeMpPay(fallo)]).toEqual([503, {}]) // con código, la página esconde «Reintentar»
      expect(await sesion(id)).toEqual(antes)
      mockMpConsultar.mockResolvedValueOnce({ ...ficha, external_reference: id })
      await expect(pagar(id)).resolves.toMatchObject({ paymentId: 88, status: 'pending' })
      expect(mockMpCrear).not.toHaveBeenCalled()
    })

    it.each([
      ['contesta que esa cuenta no lo tiene', () => mockMpConsultar.mockRejectedValue(noLoTiene())],
      ['contesta otro pago', () => mockMpConsultar.mockResolvedValue({ id: 88, status: 'approved', external_reference: 'de-otro' })],
    ])('🔴 se le pregunta y MP %s: «sigue en proceso», sin cobrar ni tocar nada', async (_, comoEsta) => {
      const id = await abrir()
      mockMpCrear.mockResolvedValueOnce({ id: 88, status: 'in_process', status_detail: 'x', payment_type_id: 'credit_card' })
      await pagar(id)
      const antes = await sesion(id)
      mockMpCrear.mockClear()
      comoEsta()
      await expect(pagar(id)).rejects.toMatchObject({ statusCode: 409, code: 'PAYMENT_IN_FLIGHT' })
      expect(mockMpCrear).not.toHaveBeenCalled()
      expect(await sesion(id)).toEqual(antes)
    })

    it('🔴 un pago del SERVIDOR anterior que MP ya tiene, sin su cuenta anotada: no se repite, porque puede salir en otra', async () => {
      const id = await abrir()
      await prisma.checkoutSession.update({ where: { sessionId: id }, data: { mpPaymentId: '88', metadata: {} } })
      mockMpCrear.mockClear()
      await expect(pagar(id)).rejects.toMatchObject({ code: 'PAYMENT_IN_FLIGHT' })
      expect(mockMpCrear).not.toHaveBeenCalled()
      expect(await sesion(id)).toMatchObject({ status: 'PENDING', mpPaymentId: '88', metadata: {} })
    })
  })

  it('🔴 ya pagó: la página le da su recibo, el mismo cada vez que consulta (hz:3e3883b6:D6)', async () => {
    const antes = process.env.FRONTEND_URL
    process.env.FRONTEND_URL = 'https://dashboard.test'
    try {
      const id = await abrir()
      await pagar(id)
      const recibos = [await getVenueCheckoutSessionStatus(slug, id), await getVenueCheckoutSessionStatus(slug, id)].map(
        r => r.payment?.receiptUrl,
      )
      const { accessKey } = await prisma.digitalReceipt.findFirstOrThrow({ where: { paymentId: (await sesion(id)).paymentId! } })
      expect(recibos).toEqual(Array(2).fill(`https://dashboard.test/receipts/public/${accessKey}`))
    } finally {
      process.env.FRONTEND_URL = antes
    }
  })

  it('🔴 al consultar su pago, el cliente recupera la ficha que el SERVIDOR encontró después; ya cobrado, no se enseña el número', async () => {
    const id = await enDuda()
    const consultar = async () => (await getVenueCheckoutSessionStatus(slug, id)) as { status: string; mpPaymentId?: string | null }
    expect(await consultar()).toMatchObject({ status: 'CHARGING', mpPaymentId: null })
    await escribirDesenlaceDeMercadoPago({ sessionDbId: (await sesion(id)).id, mpPaymentId: '88', status: 'PENDING', motivo: null })
    expect(await consultar()).toMatchObject({ status: 'PENDING', mpPaymentId: '88' })
    await escribirDesenlaceDeMercadoPago({ sessionDbId: (await sesion(id)).id, mpPaymentId: '88', status: 'COMPLETED', motivo: null })
    expect(await consultar()).toMatchObject({ status: 'COMPLETED', mpPaymentId: null })
  })

  describe('el dueño desactiva su canal con un cobro en duda', () => {
    // Aquí, el candado de verdad: el resto del archivo lo simula abierto.
    const candado = assertVenueTakesOnlinePayments as jest.Mock
    beforeEach(() => candado.mockImplementation(jest.requireActual('@/services/venueSalesGuard').assertVenueTakesOnlinePayments))
    afterEach(() => candado.mockReset())
    const apagar = () => toggleEcommerceMerchantStatus(canal, false, m.venueId)

    // La página conserva «No sabemos todavía si tu pago entró» y su botón: el texto de aquí no puede invitarlo a pagar otra vez.
    it('🔴 el cliente repite el envío: no sale otro, no se le dice que vuelva a empezar, y el repaso encuentra el suyo', async () => {
      const id = await enDuda()
      await apagar()
      mockMpCrear.mockClear()
      await expect(pagar(id)).rejects.toMatchObject({
        code: 'VENUE_NOT_OPERATIONAL',
        message: 'Este pago ya no está disponible. Comunícate con el negocio.',
      })
      expect(mockMpCrear).not.toHaveBeenCalled()
      mpLoTiene(id)
      await barrer(16)
      expect([await cobradas(), await sinConfirmar()]).toEqual([1, []])
    })

    it('🔴 igual en una liga de pago', async () => {
      const { shortCode } = await prisma.paymentLink.findFirstOrThrow({ where: { ecommerceMerchantId: canal } })
      const { sessionId } = await createMercadoPagoPaymentIntentForPaymentLink(shortCode, {})
      const pagarLiga = () => executeMercadoPagoPaymentForPaymentLink(shortCode, sessionId, TARJETA_MP)
      seCorta()
      await expect(pagarLiga()).rejects.toThrow('timeout')
      await apagar()
      mockMpCrear.mockClear()
      await expect(pagarLiga()).rejects.toMatchObject({ code: 'VENUE_NOT_OPERATIONAL', message: 'Esta liga de pago no está disponible' })
      expect(mockMpCrear).not.toHaveBeenCalled()
    })

    it('🔴 su ficha ya existe: se la enseña, porque preguntar no cobra', async () => {
      const id = await abrir()
      const ficha = { id: 88, status: 'pending', status_detail: 'pending_waiting_payment', payment_type_id: 'ticket' }
      mockMpCrear.mockResolvedValueOnce(ficha)
      await pagar(id)
      await apagar()
      mockMpConsultar.mockResolvedValueOnce({ ...ficha, external_reference: id })
      await expect(pagar(id)).resolves.toMatchObject({ paymentId: 88, status: 'pending' })
    })

    it('🔴 además desconectó su cuenta: el primer envío sabe que no se cobró, y no se queda en duda para siempre', async () => {
      const id = await abrir()
      await apagar()
      const deSiempre = jest.mocked(loadCredentials).getMockImplementation()!
      jest.mocked(loadCredentials).mockImplementation(async () => null)
      try {
        await expect(pagar(id)).rejects.toMatchObject({ code: 'VENUE_NOT_OPERATIONAL' })
      } finally {
        jest.mocked(loadCredentials).mockImplementation(deSiempre)
      }
    })

    it('regresión: un formulario que nadie mandó sí se niega, y ahí no hay ninguna duda', async () => {
      const id = await abrir()
      await apagar()
      await expect(pagar(id)).rejects.toMatchObject({ statusCode: 400, code: 'VENUE_NOT_OPERATIONAL' })
      expect(mockMpCrear).not.toHaveBeenCalled()
      expect(await sesion(id)).toMatchObject({ status: 'PENDING', chargeReviewAt: null })
    })
  })

  describe('el dueño elimina su canal de cobro', () => {
    beforeEach(() => prisma.paymentLink.deleteMany({ where: { ecommerceMerchantId: canal } })) // sin otra cosa que lo impida
    const eliminar = () => deleteEcommerceMerchant(canal, m.venueId)

    it('🔴 con un cobro en duda no se puede: se iría lo único con qué encontrarlo', async () => {
      const id = await enDuda()
      await expect(eliminar()).rejects.toMatchObject({ statusCode: 409, code: 'ECOMMERCE_MERCHANT_HAS_UNCONFIRMED_CHARGES' })
      mpLoTiene(id)
      await barrer(16)
      expect([await cobradas(), await sinConfirmar()]).toEqual([1, []])
    })

    it('🔴 con uno cobrado cuya venta no se pudo guardar, tampoco', async () => {
      const id = await abrir()
      await sinPoderGuardarVentas(() => pagar(id))
      expect((await sesion(id)).status).toBe('COMPLETED')
      await expect(eliminar()).rejects.toMatchObject({ code: 'ECOMMERCE_MERCHANT_HAS_UNCONFIRMED_CHARGES' })
    })

    it('🔴 un pago que se empieza a cobrar MIENTRAS se elimina: gana el pago, y el canal se queda', async () => {
      let soltar = () => {}
      let empezo = () => {}
      const yaEmpezo = new Promise<void>(r => (empezo = r))
      // Otra petición abre su formulario y aparta su cobro; todavía no confirma cuando el dueño toca «Eliminar».
      const cobrando = prisma.$transaction(
        async tx => {
          await tx.checkoutSession.create({
            data: {
              sessionId: `cs_mp_${m.key}_a_la_vez`,
              ecommerceMerchantId: canal,
              amount: 350,
              status: 'CHARGING',
              chargeReviewAt: new Date(Date.now() + 15 * 60_000),
              expiresAt: new Date(Date.now() + 86_400_000),
            },
          })
          empezo()
          await new Promise<void>(r => (soltar = r))
        },
        { timeout: 20_000 },
      )
      await yaEmpezo
      const borrado = eliminar().then(
        () => 'eliminado',
        e => e.code ?? e.message,
      )
      await new Promise(r => setTimeout(r, 700)) // el borrado ya contó lo que alcanza a ver
      soltar()
      await cobrando
      await expect(borrado).resolves.toBe('ECOMMERCE_MERCHANT_HAS_UNCONFIRMED_CHARGES')
      expect(await prisma.checkoutSession.count({ where: { ecommerceMerchantId: canal } })).toBe(1)
    })

    it('🔴 y si el borrado va primero, el formulario que estaba abierto ya no cobra', async () => {
      const id = await abrir()
      await prisma.checkoutSession.update({ where: { sessionId: id }, data: { status: 'FAILED' } })
      await eliminar()
      await expect(pagar(id)).rejects.toMatchObject({ statusCode: 404 })
      expect(mockMpCrear).not.toHaveBeenCalled()
    })

    it('🔴 una ficha que el sistema del negocio dejó «vencida» (EXPIRED) todavía se puede pagar: no se elimina, y pagada nace su venta', async () => {
      const id = await enDuda()
      await escribirDesenlaceDeMercadoPago({ sessionDbId: (await sesion(id)).id, mpPaymentId: '88', status: 'PENDING', motivo: null })
      await prisma.checkoutSession.update({ where: { sessionId: id }, data: { status: 'EXPIRED' } }) // lo que escribe tokenize.sdk a las 24 h
      await expect(eliminar()).rejects.toMatchObject({ code: 'ECOMMERCE_MERCHANT_HAS_UNCONFIRMED_CHARGES' })
      const pago = mpLoTiene(id)
      mockMpConsultar.mockImplementation(async (_t: string, numero: string) => ({ ...pago, id: Number(numero) })) // contesta por el que le preguntan
      await barrer(24 * 60 + 1)
      expect([await cobradas(), await sinConfirmar()]).toEqual([1, []])
      expect(await prisma.payment.count({ where: { venueId: m.venueId, idempotencyKey: '88' } })).toBe(1) // la venta es de ESA ficha
    })

    it.each([
      ['un cobro sin respuesta', undefined],
      ['una ficha de OXXO todavía vigente', '88'],
    ])('🔴 soporte cerró el caso de %s: no se elimina, porque todavía puede entrar; sí se desactiva', async (_, mpPaymentId) => {
      const id = await enDuda()
      if (mpPaymentId)
        await escribirDesenlaceDeMercadoPago({ sessionDbId: (await sesion(id)).id, mpPaymentId, status: 'PENDING', motivo: null })
      const nace = mpPaymentId ? 24 * 60 + 1 : 16
      await barrer(nace)
      await cerrarCaso(nace + 5)
      expect(await sinConfirmar()).toEqual([{ ...ABIERTO, resolvedBy: 'staff' }])
      await expect(eliminar()).rejects.toMatchObject({
        code: 'ECOMMERCE_MERCHANT_HAS_UNCONFIRMED_CHARGES',
        message: expect.stringContaining('Usa "Desactivar"'),
      })
      await expect(toggleEcommerceMerchantStatus(canal, false, m.venueId)).resolves.toMatchObject({ active: false })
    })

    it('regresión: con un pago rechazado sí se elimina', async () => {
      const id = await abrir()
      mockMpCrear.mockResolvedValueOnce({ id: 90, status: 'rejected', status_detail: 'x', payment_type_id: 'credit_card' })
      await pagar(id)
      await expect(eliminar()).resolves.toMatchObject({ success: true })
    })
  })

  it('🔴 si la sesión de un caso desaparece, el caso NO se cierra solo: que falte no prueba nada', async () => {
    const id = await enDuda()
    await barrer(16)
    await prisma.checkoutSession.delete({ where: { sessionId: id } })
    await barrer(32)
    expect(await sinConfirmar()).toEqual([ABIERTO])
  })

  it('🔴 el negocio no puede cancelar desde su sistema un pago que MP tiene en revisión; uno que nunca se mandó, sí', async () => {
    const id = await abrir()
    mockMpCrear.mockResolvedValueOnce({ id: 88, status: 'in_process', status_detail: 'x', payment_type_id: 'credit_card' })
    await pagar(id)
    await expect(cancelCheckoutSession(id, canal)).rejects.toMatchObject({ statusCode: 400 })
    expect((await sesion(id)).status).toBe('PENDING')
    expect((await cancelCheckoutSession(await abrir(), canal)).status).toBe('CANCELLED')
  })

  it('regresión: aprobado, rechazado y un formulario que nadie mandó no dejan caso', async () => {
    const [aprobado, rechazado, sinMandar] = [await abrir(), await abrir(), await abrir()]
    await pagar(aprobado)
    mockMpCrear.mockResolvedValueOnce({ id: 89, status: 'rejected', status_detail: 'x', payment_type_id: 'credit_card' })
    await pagar(rechazado)
    for (const min of [0, 16, 24 * 60 + 1]) await barrer(min)
    expect(await Promise.all([aprobado, rechazado, sinMandar].map(async id => (await sesion(id)).status))).toEqual([
      'COMPLETED',
      'CANCELLED',
      'PENDING',
    ])
    expect([await cobradas(), await sinConfirmar()]).toEqual([1, []])
  })
})
