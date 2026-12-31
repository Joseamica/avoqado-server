/**
 * Meta Conversions API (hz:456f47b2:D2) contra Postgres REAL: qué altas salen, con qué datos, una sola vez, y qué pasa si Meta
 * falla. El `fetch` a Meta es siempre de mentira: nunca sale nada.
 *
 * Todo vive en 2091 (las altas, los cobros, los avisos y el «ahora» que se pasa) y `META_CAPI_DESDE` es el 1-ene-2091: ninguna
 * fila de otra suite cae en sus ventanas. Al terminar borra lo que creó, por sus ids.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern "metaConversions" --ci
 */
import { createHash } from 'crypto'
import request from 'supertest'
import { Prisma, VenueStatus } from '@prisma/client'
import app from '@/app'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { runMetaConversions, MAX_ATTEMPTS } from '@/services/marketing/metaConversions.service'
import { archivoDeGoogleAds } from '@/services/marketing/googleAdsFeed.service'

const suffix = `meta${Date.now()}`
const HORA = 3_600_000
const DIA = 24 * HORA
const NOW = new Date(Date.UTC(2091, 2, 1, 12))
const hace = (ms: number, desde = NOW) => new Date(desde.getTime() - ms)
const env = { META_CAPI_ACCESS_TOKEN: 'TOKEN-DE-PRUEBA', META_CAPI_DESDE: '2091-01-01T00:00:00Z' }
const sha = (s: string) => createHash('sha256').update(s).digest('hex')

const ids = { org: [] as string[], venue: [] as string[], staff: [] as string[], order: [] as string[], payment: [] as string[] }
const extra = { webhook: [] as string[], charge: [] as string[], compra: [] as string[] }
let n = 0

type Enviado = { event_name: string; event_id: string; event_time: number; user_data: Record<string, unknown>; custom_data?: unknown }

/** Un `fetch` de mentira que contesta como Meta y guarda lo que se le mandó. */
function metaFalsa(
  responder: (eventos: Enviado[]) => Response = () => new Response(JSON.stringify({ events_received: 1 }), { status: 200 }),
) {
  const enviados: Enviado[] = []
  const bodies: string[] = []
  const fetchImpl = jest.fn(async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body))
    const data = new URLSearchParams(String(init.body)).get('data')
    const eventos = JSON.parse(data as string) as Enviado[]
    enviados.push(...eventos)
    return responder(eventos)
  })
  return { fetchImpl: fetchImpl as unknown as typeof fetch, enviados, bodies }
}
const deLaOrg = (enviados: Enviado[], orgId: string) =>
  enviados
    .filter(e => e.event_id.endsWith(`:${orgId}`))
    .map(e => e.event_name)
    .sort()

interface Alta {
  createdAt?: Date
  source?: string
  /** `startedAt` del progreso; por default, el mismo instante que la organización (alta propia). */
  startedAt?: Date
  utm?: Record<string, string>
  verificado?: boolean
  password?: string | null
  googleId?: string | null
  emailCodeLogin?: boolean
  email?: string
  orgEmail?: string
  phone?: string
}

/** Una alta propia que llegó por un anuncio de Meta, con su dueño verificado y con contraseña (cada cosa se puede cambiar). */
async function alta(a: Alta = {}) {
  const key = `${suffix}-${++n}`
  const createdAt = a.createdAt ?? hace(DIA)
  const { id } = await prisma.organization.create({
    data: { name: `Org ${key}`, email: a.orgEmail ?? `org-${key}@test.mx`, phone: '', createdAt },
  })
  ids.org.push(id)
  await prisma.onboardingProgress.create({
    data: {
      organizationId: id,
      completedSteps: [],
      acquisitionSource: a.source ?? 'landing_contacto',
      acquisitionUtm: (a.utm ?? { utm_source: 'meta', fbclid: `IwAR_${key}` }) as Prisma.InputJsonValue,
      startedAt: a.startedAt ?? createdAt,
    },
  })
  const staff = await prisma.staff.create({
    data: {
      email: a.email ?? `duena-${key}@test.mx`,
      firstName: 'Paola',
      lastName: 'Prueba',
      phone: a.phone ?? '5512345678',
      emailVerified: a.verificado ?? true,
      password: a.password === undefined ? 'hash' : a.password,
      googleId: a.googleId ?? null,
      emailCodeLogin: a.emailCodeLogin ?? false,
    },
  })
  ids.staff.push(staff.id)
  await prisma.staffOrganization.create({ data: { staffId: staff.id, organizationId: id, role: 'OWNER', isActive: true, isPrimary: true } })
  return id
}

async function sucursal(organizationId: string, o: { status?: VenueStatus; stripeCustomerId?: string; createdAt?: Date } = {}) {
  const key = `${suffix}-${++n}`
  const { id } = await prisma.venue.create({
    data: {
      organizationId,
      name: `Negocio ${key}`,
      slug: `v-${key}`,
      status: o.status ?? VenueStatus.ACTIVE,
      stripeCustomerId: o.stripeCustomerId,
      // En 2091 como todo lo demás: con el reloj real sería más vieja que su organización (una sucursal «movida»).
      createdAt: o.createdAt ?? NOW,
    },
  })
  ids.venue.push(id)
  return id
}

async function cobro(venueId: string, amount: number, createdAt: Date, status: 'COMPLETED' | 'PENDING' = 'COMPLETED') {
  const D = (x: number) => new Prisma.Decimal(x)
  const order = await prisma.order.create({
    data: { venueId, orderNumber: `${suffix}-${++n}`, subtotal: D(amount), taxAmount: D(0), total: D(amount) },
  })
  ids.order.push(order.id)
  const p = await prisma.payment.create({
    data: {
      venueId,
      orderId: order.id,
      amount: D(amount),
      method: 'CASH',
      status,
      feePercentage: D(0),
      feeAmount: D(0),
      netAmount: D(amount),
      createdAt,
    },
  })
  ids.payment.push(p.id)
}

/** Un aviso de Stripe de factura pagada, con la forma nueva (`parent.subscription_details`) o la vieja (`subscription`). */
async function avisoStripe(o: {
  venueId?: string | null
  customer: string
  amountPaid: number
  createdAt: Date
  formaVieja?: boolean
  subscription?: string
}) {
  const sub = o.subscription ?? `sub_${suffix}${++n}`
  const invoice = {
    object: 'invoice',
    customer: o.customer,
    amount_paid: o.amountPaid,
    currency: 'mxn',
    ...(o.formaVieja ? { subscription: sub } : { parent: { subscription_details: { subscription: sub } } }),
  }
  const w = await prisma.webhookEvent.create({
    data: {
      stripeEventId: `evt_${suffix}_${++n}`,
      eventType: 'invoice.payment_succeeded',
      payload: { type: 'invoice.payment_succeeded', data: { object: invoice } } as Prisma.InputJsonValue,
      venueId: o.venueId ?? null,
      createdAt: o.createdAt,
    },
  })
  extra.webhook.push(w.id)
}

async function porCobrarPagado(organizationId: string, totalCents: number, paidAt: Date) {
  const c = await prisma.platformCharge.create({
    data: {
      customerType: 'ORGANIZATION',
      organizationId,
      customerName: 'Un negocio',
      frequency: 'ONE_TIME',
      anchorDate: paidAt,
      concepts: [],
      invoiceMode: 'NONE',
      createdById: ids.staff[0],
    },
  })
  extra.charge.push(c.id)
  await prisma.platformChargeOccurrence.create({
    data: {
      chargeId: c.id,
      dueDate: paidAt,
      concepts: [],
      subtotalCents: totalCents,
      taxCents: 0,
      totalCents,
      invoiceMode: 'NONE',
      status: 'PAID',
      paidAt,
    },
  })
}

afterAll(async () => {
  const borra = (sql: Prisma.Sql) => prisma.$executeRaw(sql).catch(() => undefined)
  await borra(Prisma.sql`DELETE FROM "PlatformChargeOccurrence" WHERE "chargeId" IN (${Prisma.join([...extra.charge, ''])})`)
  await borra(Prisma.sql`DELETE FROM "PlatformCharge" WHERE "id" IN (${Prisma.join([...extra.charge, ''])})`)
  await borra(Prisma.sql`DELETE FROM "WebhookEvent" WHERE "id" IN (${Prisma.join([...extra.webhook, ''])})`)
  await borra(Prisma.sql`DELETE FROM "Payment" WHERE "id" IN (${Prisma.join([...ids.payment, ''])})`)
  await borra(Prisma.sql`DELETE FROM "Order" WHERE "id" IN (${Prisma.join([...ids.order, ''])})`)
  // Un trigger no deja borrar la compra cotizada: sin apagarlo (sólo aquí) se quedan su sucursal y TODAS las organizaciones, en 2091,
  // y las cuentan las pruebas de otros.
  await prisma.$transaction(async tx => {
    await tx.$executeRaw`SET LOCAL session_replication_role = replica`
    await tx.hybridPurchase.deleteMany({ where: { id: { in: extra.compra } } })
  })
  await borra(Prisma.sql`DELETE FROM "Venue" WHERE "id" IN (${Prisma.join([...ids.venue, ''])})`)
  await borra(Prisma.sql`DELETE FROM "CrmHiddenClient" WHERE "organizationId" IN (${Prisma.join([...ids.org, ''])})`)
  await borra(Prisma.sql`DELETE FROM "StaffOrganization" WHERE "organizationId" IN (${Prisma.join([...ids.org, ''])})`)
  await borra(Prisma.sql`DELETE FROM "Staff" WHERE "id" IN (${Prisma.join([...ids.staff, ''])})`)
  await borra(Prisma.sql`DELETE FROM "Organization" WHERE "id" IN (${Prisma.join([...ids.org, ''])})`)
  expect(await prisma.organization.count({ where: { id: { in: ids.org } } })).toBe(0)
})

describe('qué altas salen y con qué', () => {
  const o: Record<string, string> = {}
  const meta = metaFalsa()

  beforeAll(async () => {
    // Cuenta creada por cada camino de alta propia que llegó de Meta.
    o.landing = await alta()
    o.google = await alta({ source: 'dashboard_signup_google', password: null, googleId: `g-${suffix}` })
    o.codigo = await alta({ source: 'dashboard_signup', password: null, emailCodeLogin: true })
    o.codigoSinVerificar = await alta({ source: 'dashboard_signup', password: null, emailCodeLogin: true, verificado: false })
    o.utmSinFbclid = await alta({ utm: { utm_source: 'facebook_ads' } })
    // Las que NO salen.
    o.sinVerificar = await alta({ verificado: false })
    o.sinContrasena = await alta({ password: null })
    o.deGoogleAds = await alta({ utm: { utm_source: 'google', utm_medium: 'cpc' } })
    o.metaverso = await alta({ utm: { utm_source: 'metaverso' } })
    o.pruebaInterna = await alta({ email: `prueba-${suffix}@avoqado.io` })
    o.orgDePrueba = await alta({ orgEmail: `org-${suffix}@avoqado.io` })
    o.oculta = await alta()
    await prisma.crmHiddenClient.create({ data: { organizationId: o.oculta } })
    o.antesDeArrancar = await alta({ createdAt: new Date(Date.UTC(2090, 11, 31)) })
    o.hechaAMano = await alta({ source: 'dashboard_attach', startedAt: hace(DIA - HORA) })
    o.negocioDemo = await alta()
    await sucursal(o.negocioDemo, { status: VenueStatus.LIVE_DEMO })
    o.verificoTarde = await alta({ createdAt: hace(10 * DIA) })
    // Una sucursal que se movió de otra organización trae sus ventas de antes: no son de esta alta.
    o.sucursalMovida = await alta({ createdAt: hace(20 * DIA) })
    await cobro(await sucursal(o.sucursalMovida, { createdAt: hace(60 * DIA) }), 150, hace(DIA))

    // Primera venta.
    o.vende = await alta({ createdAt: hace(20 * DIA) })
    const v1 = await sucursal(o.vende)
    await cobro(v1, 150, hace(2 * DIA))
    await cobro(v1, 300, hace(DIA))
    o.ventaVieja = await alta({ createdAt: hace(20 * DIA) })
    await cobro(await sucursal(o.ventaVieja), 150, hace(8 * DIA))
    o.ventaDemo = await alta({ createdAt: hace(20 * DIA) })
    await cobro(await sucursal(o.ventaDemo, { status: VenueStatus.TRIAL }), 150, hace(DIA))
    o.ventaPendiente = await alta({ createdAt: hace(20 * DIA) })
    await cobro(await sucursal(o.ventaPendiente), 150, hace(DIA), 'PENDING')

    // Primer pago a Avoqado.
    o.pagaStripe = await alta({ createdAt: hace(40 * DIA) })
    await sucursal(o.pagaStripe, { stripeCustomerId: `cus_${suffix}_a` })
    await avisoStripe({ customer: `cus_${suffix}_a`, amountPaid: 115884, createdAt: hace(2 * DIA) })
    await avisoStripe({ customer: `cus_${suffix}_a`, amountPaid: 115884, createdAt: hace(HORA) })
    o.pagaStripeVieja = await alta({ createdAt: hace(40 * DIA) })
    const vVieja = await sucursal(o.pagaStripeVieja)
    await avisoStripe({ venueId: vVieja, customer: `cus_${suffix}_otro`, amountPaid: 99900, createdAt: hace(DIA), formaVieja: true })
    o.yaPagabaAntes = await alta({ createdAt: hace(40 * DIA) })
    const vAntes = await sucursal(o.yaPagabaAntes, { stripeCustomerId: `cus_${suffix}_b` })
    await avisoStripe({ venueId: vAntes, customer: `cus_${suffix}_b`, amountPaid: 99900, createdAt: hace(30 * DIA) })
    await avisoStripe({ venueId: vAntes, customer: `cus_${suffix}_b`, amountPaid: 99900, createdAt: hace(DIA) })
    o.facturaEnCero = await alta({ createdAt: hace(40 * DIA) })
    await sucursal(o.facturaEnCero, { stripeCustomerId: `cus_${suffix}_c` })
    await avisoStripe({ customer: `cus_${suffix}_c`, amountPaid: 0, createdAt: hace(DIA) })
    o.pagaPorCompra = await alta({ createdAt: hace(40 * DIA) })
    const vCompra = await sucursal(o.pagaPorCompra)
    const compra = await prisma.hybridPurchase.create({
      data: {
        venueId: vCompra,
        quotedById: 'qa',
        quote: {},
        quoteHash: `q-${suffix}`,
        quoteExpiresAt: NOW,
        stripeSubscriptionId: `sub_${suffix}_compra`,
      },
    })
    extra.compra.push(compra.id)
    await avisoStripe({
      customer: `cus_${suffix}_sin_sucursal`,
      subscription: `sub_${suffix}_compra`,
      amountPaid: 59900,
      createdAt: hace(DIA),
    })
    o.pagaPorCobrar = await alta({ createdAt: hace(40 * DIA) })
    await porCobrarPagado(o.pagaPorCobrar, 34800, hace(3 * DIA))

    await runMetaConversions({ now: NOW, env, fetchImpl: meta.fetchImpl })
  })

  it('cuenta creada: landing, Google y un utm_source de Meta sin fbclid; cada una una vez', () => {
    for (const k of ['landing', 'google', 'utmSinFbclid']) expect(deLaOrg(meta.enviados, o[k])).toContain('CompleteRegistration')
  })

  it('cuenta nueva del panel con código: una conversión sólo después de verificar el correo', () => {
    expect(deLaOrg(meta.enviados, o.codigo)).toEqual(['CompleteRegistration'])
  })

  it('no salen: sin verificar, sin acceso al panel, otra fuente, prueba interna, oculta, antes de arrancar, hecha a mano, demo o con una sucursal movida', () => {
    for (const k of [
      'sinVerificar',
      'codigoSinVerificar',
      'sinContrasena',
      'deGoogleAds',
      'metaverso',
      'pruebaInterna',
      'orgDePrueba',
      'oculta',
      'antesDeArrancar',
      'hechaAMano',
      'negocioDemo',
      'sucursalMovida',
    ]) {
      expect([k, deLaOrg(meta.enviados, o[k])]).toEqual([k, []])
    }
  })

  it('quien confirma su correo días después cuenta, con la hora en que se vio lista', () => {
    expect(meta.enviados.find(x => x.event_id === `CompleteRegistration:${o.verificoTarde}`)?.event_time).toBe(
      Math.floor(NOW.getTime() / 1000),
    )
  })

  it('el evento lleva el id fijo, el fbc del anuncio y el correo y el teléfono sólo en hash; nunca nombres ni el token', () => {
    const e = meta.enviados.find(x => x.event_id === `CompleteRegistration:${o.landing}`)!
    expect(e.user_data).toMatchObject({
      em: expect.arrayContaining([sha(`duena-${suffix}-1@test.mx`)]),
      ph: [sha('525512345678')],
      external_id: sha(o.landing),
      fbc: expect.stringMatching(new RegExp(`^fb\\.1\\.${hace(DIA).getTime()}\\.IwAR_${suffix}-1$`)),
    })
    expect(e.event_time).toBe(Math.floor(NOW.getTime() / 1000))
    const todo = meta.bodies.join('\n')
    expect(todo).not.toMatch(/Paola|Prueba|test\.mx|5512345678|Negocio /)
    expect(new URLSearchParams(meta.bodies[0]).get('access_token')).toBe('TOKEN-DE-PRUEBA')
  })

  it('primera venta: el cobro real más viejo, con su hora; no el de una demo, uno pendiente o uno de hace más de 7 días', () => {
    const e = meta.enviados.find(x => x.event_id === `PrimeraVenta:${o.vende}`)!
    expect(e.event_time).toBe(Math.floor(hace(2 * DIA).getTime() / 1000))
    expect(meta.enviados.filter(x => x.event_name === 'PrimeraVenta' && x.event_id.endsWith(o.vende))).toHaveLength(1)
    for (const k of ['ventaVieja', 'ventaDemo', 'ventaPendiente']) expect(deLaOrg(meta.enviados, o[k])).not.toContain('PrimeraVenta')
  })

  it('primer pago: Stripe por su cliente (sin sucursal en el aviso) o por su sucursal (forma vieja), y «Por cobrar», en pesos', () => {
    const stripe = meta.enviados.find(x => x.event_id === `Subscribe:${o.pagaStripe}`)!
    expect(stripe.custom_data).toEqual({ value: 1158.84, currency: 'MXN' })
    expect(stripe.event_time).toBe(Math.floor(hace(2 * DIA).getTime() / 1000))
    expect(meta.enviados.find(x => x.event_id === `Subscribe:${o.pagaStripeVieja}`)?.custom_data).toEqual({ value: 999, currency: 'MXN' })
    expect(meta.enviados.find(x => x.event_id === `Subscribe:${o.pagaPorCobrar}`)?.custom_data).toEqual({ value: 348, currency: 'MXN' })
    // Por la compra del plan: ni el aviso ni el cliente de Stripe apuntan a la sucursal, la suscripción sí.
    expect(meta.enviados.find(x => x.event_id === `Subscribe:${o.pagaPorCompra}`)?.custom_data).toEqual({ value: 599, currency: 'MXN' })
  })

  it('no sale como primer pago: una renovación (ya había pagado antes) ni una factura en $0', () => {
    expect(deLaOrg(meta.enviados, o.yaPagabaAntes)).not.toContain('Subscribe')
    expect(deLaOrg(meta.enviados, o.facturaEnCero)).not.toContain('Subscribe')
  })

  it('una segunda vuelta no manda nada otra vez', async () => {
    const otra = metaFalsa()
    await runMetaConversions({ now: new Date(NOW.getTime() + 15 * 60_000), env, fetchImpl: otra.fetchImpl })
    expect(otra.enviados).toEqual([])
    const marcas = await prisma.metaConversion.findMany({ where: { organizationId: { in: ids.org } }, take: 100 })
    expect(marcas.every(m => m.sentAt && m.attempts === 1)).toBe(true)
    expect(marcas).toHaveLength(meta.enviados.length)
  })
})

describe('si Meta falla', () => {
  it('guarda el motivo sin el token, no lo repite mientras otro proceso lo trae y sale en la siguiente vuelta', async () => {
    const orgId = await alta({ createdAt: hace(HORA) })
    const caida = metaFalsa(() => new Response(JSON.stringify({ error: { message: 'Invalid token TOKEN-DE-PRUEBA' } }), { status: 400 }))
    await runMetaConversions({ now: NOW, env, fetchImpl: caida.fetchImpl })
    expect(deLaOrg(caida.enviados, orgId)).toEqual(['CompleteRegistration'])
    const marca = await prisma.metaConversion.findUniqueOrThrow({
      where: { organizationId_event: { organizationId: orgId, event: 'CompleteRegistration' } },
    })
    expect(marca).toMatchObject({ sentAt: null, attempts: 1 })
    expect(marca.lastError).toMatch(/400.*Invalid token <token>/)

    // Recién apartada (otro proceso la podría traer): la vuelta inmediata no la toca.
    const pronto = metaFalsa()
    await runMetaConversions({ now: NOW, env, fetchImpl: pronto.fetchImpl })
    expect(deLaOrg(pronto.enviados, orgId)).toEqual([])

    // Pasado el plazo del envío en curso, sale con la MISMA hora y el mismo event_id.
    await prisma.$executeRaw`UPDATE "MetaConversion" SET "updatedAt" = "updatedAt" - interval '10 minutes' WHERE "id" = ${marca.id}`
    const despues = metaFalsa()
    await runMetaConversions({ now: new Date(NOW.getTime() + 15 * 60_000), env, fetchImpl: despues.fetchImpl })
    const e = despues.enviados.find(x => x.event_id === `CompleteRegistration:${orgId}`)!
    expect(e.event_time).toBe(Math.floor(NOW.getTime() / 1000))
    expect(await prisma.metaConversion.findUniqueOrThrow({ where: { id: marca.id } })).toMatchObject({ attempts: 2, lastError: null })
  })

  it('dos vueltas a la vez mandan cada hito una sola vez', async () => {
    const orgId = await alta({ createdAt: hace(HORA) })
    const meta = metaFalsa()
    await Promise.all([1, 2, 3].map(() => runMetaConversions({ now: NOW, env, fetchImpl: meta.fetchImpl })))
    expect(deLaOrg(meta.enviados, orgId)).toEqual(['CompleteRegistration'])
  })

  it('el intento 20 que falla lo dice como error y ya no se repite', async () => {
    const orgId = await alta({ createdAt: hace(HORA) })
    await prisma.metaConversion.create({
      data: { organizationId: orgId, event: 'CompleteRegistration', eventTime: NOW, attempts: MAX_ATTEMPTS - 1, lastError: 'x' },
    })
    await prisma.$executeRaw`UPDATE "MetaConversion" SET "updatedAt" = "updatedAt" - interval '1 hour' WHERE "organizationId" = ${orgId}`
    jest.mocked(logger.error).mockClear()
    const caida = metaFalsa(() => new Response(JSON.stringify({ error: { message: 'caída' } }), { status: 500 }))
    await runMetaConversions({ now: NOW, env, fetchImpl: caida.fetchImpl })
    expect(deLaOrg(caida.enviados, orgId)).toEqual(['CompleteRegistration'])
    const avisos = jest
      .mocked(logger.error)
      .mock.calls.filter(c => ((c as unknown[])[1] as { organizationId?: string } | undefined)?.organizationId === orgId)
    expect(avisos.map(c => c[0])).toEqual([expect.stringMatching(/se deja de intentar tras 20 intentos/)])
    await prisma.$executeRaw`UPDATE "MetaConversion" SET "updatedAt" = "updatedAt" - interval '1 hour' WHERE "organizationId" = ${orgId}`
    const otra = metaFalsa()
    await runMetaConversions({ now: NOW, env, fetchImpl: otra.fetchImpl })
    expect(deLaOrg(otra.enviados, orgId)).toEqual([])
  })

  it('100 cuentas que se vieron hace más de 7 días y no salieron no tapan una nueva (Meta ya no las acepta)', async () => {
    const viejas: string[] = []
    for (let i = 0; i < 100; i++) viejas.push(await alta({ createdAt: hace(9 * DIA) }))
    await prisma.metaConversion.createMany({
      data: viejas.map(organizationId => ({ organizationId, event: 'CompleteRegistration', eventTime: hace(8 * DIA), attempts: 1 })),
    })
    await prisma.$executeRaw`UPDATE "MetaConversion" SET "updatedAt" = "updatedAt" - interval '1 hour' WHERE "organizationId" IN (${Prisma.join(viejas)})`
    // La nueva ya falló una vez (mismos intentos que las viejas, y más joven): sólo sale si las viejas no ocupan el lote.
    const nueva = await alta({ createdAt: hace(HORA) })
    await prisma.metaConversion.create({ data: { organizationId: nueva, event: 'CompleteRegistration', eventTime: NOW, attempts: 1 } })
    await prisma.$executeRaw`UPDATE "MetaConversion" SET "updatedAt" = "updatedAt" - interval '1 hour' WHERE "organizationId" = ${nueva}`
    // Si el autovacuum midió estas tablas vacías (entre un archivo y otro), Postgres las cree en 0 filas, cruza todas contra todas y esta vuelta
    // pasa de 0.2 a más de 60 s. Se miden ya sembradas, como `medirTablasDeVentas` (exchanges/seedExchange.ts).
    await prisma.$executeRawUnsafe('ANALYZE "Organization", "OnboardingProgress", "Staff", "StaffOrganization", "MetaConversion"')
    const meta = metaFalsa()
    await runMetaConversions({ now: NOW, env, fetchImpl: meta.fetchImpl })
    expect(deLaOrg(meta.enviados, nueva)).toEqual(['CompleteRegistration'])
    expect(meta.enviados.filter(e => viejas.some(id => e.event_id.endsWith(`:${id}`)))).toEqual([])
  })

  it('tres hitos que Meta rechaza siempre no frenan a uno nuevo ni a los otros eventos', async () => {
    const rechazadas = [await alta({ createdAt: hace(2 * HORA) }), await alta({ createdAt: hace(2 * HORA) })]
    rechazadas.push(await alta({ createdAt: hace(2 * HORA) }))
    await prisma.metaConversion.createMany({
      data: rechazadas.map(organizationId => ({ organizationId, event: 'CompleteRegistration', eventTime: NOW, attempts: 3 })),
    })
    await prisma.$executeRaw`UPDATE "MetaConversion" SET "updatedAt" = "updatedAt" - interval '1 hour' WHERE "organizationId" IN (${Prisma.join(rechazadas)})`
    const nueva = await alta({ createdAt: hace(HORA) })
    const vende = await alta({ createdAt: hace(3 * HORA) })
    await cobro(await sucursal(vende), 120, hace(HORA))
    await prisma.metaConversion.create({
      data: { organizationId: vende, event: 'CompleteRegistration', eventTime: NOW, sentAt: NOW, attempts: 1 },
    })
    const meta = metaFalsa(eventos =>
      rechazadas.some(id => eventos[0].event_id.endsWith(`:${id}`))
        ? new Response(JSON.stringify({ error: { message: 'Invalid parameter' } }), { status: 400 })
        : new Response(JSON.stringify({ events_received: 1 }), { status: 200 }),
    )
    await runMetaConversions({ now: NOW, env, fetchImpl: meta.fetchImpl })
    expect(deLaOrg(meta.enviados, nueva)).toEqual(['CompleteRegistration'])
    expect(deLaOrg(meta.enviados, vende)).toEqual(['PrimeraVenta'])
  })

  it('con Meta caída corta tras 3 fallas seguidas: no gasta los intentos de todos', async () => {
    const orgs = [await alta({ createdAt: hace(HORA) }), await alta({ createdAt: hace(HORA) }), await alta({ createdAt: hace(HORA) })]
    orgs.push(await alta({ createdAt: hace(HORA) }))
    const caida = metaFalsa(() => new Response('', { status: 503 }))
    await runMetaConversions({ now: NOW, env, fetchImpl: caida.fetchImpl })
    expect(caida.enviados).toHaveLength(3)
    const marcas = await Promise.all(orgs.map(id => prisma.metaConversion.count({ where: { organizationId: id } })))
    expect(marcas.sort()).toEqual([0, 1, 1, 1])
    // Vuelve Meta: la siguiente vuelta los manda (los tres primeros, pasado el plazo del envío en curso).
    await prisma.$executeRaw`UPDATE "MetaConversion" SET "updatedAt" = "updatedAt" - interval '10 minutes' WHERE "organizationId" IN (${Prisma.join(orgs)})`
    const bien = metaFalsa()
    await runMetaConversions({ now: NOW, env, fetchImpl: bien.fetchImpl })
    for (const id of orgs) expect(deLaOrg(bien.enviados, id)).toEqual(['CompleteRegistration'])
  })

  it('a los 20 intentos se deja', async () => {
    const orgId = await alta({ createdAt: hace(HORA) })
    await prisma.metaConversion.create({
      data: { organizationId: orgId, event: 'CompleteRegistration', eventTime: NOW, attempts: MAX_ATTEMPTS, lastError: 'x' },
    })
    await prisma.$executeRaw`UPDATE "MetaConversion" SET "updatedAt" = "updatedAt" - interval '1 hour' WHERE "organizationId" = ${orgId}`
    const meta = metaFalsa()
    await runMetaConversions({ now: NOW, env, fetchImpl: meta.fetchImpl })
    expect(deLaOrg(meta.enviados, orgId)).toEqual([])
  })

  it('sin token no manda ni escribe nada', async () => {
    const orgId = await alta({ createdAt: hace(HORA) })
    const meta = metaFalsa()
    expect(await runMetaConversions({ now: NOW, env: {}, fetchImpl: meta.fetchImpl })).toEqual({ mandados: 0 })
    expect(meta.enviados).toEqual([])
    expect(await prisma.metaConversion.count({ where: { organizationId: orgId } })).toBe(0)
  })
})

// Vive en este archivo para usar las mismas altas, avisos de Stripe y «Por cobrar»: es la MISMA definición de «primer pago».
describe('el archivo de primeros cobros para Google Ads', () => {
  const o: Record<string, string> = {}
  let filas: string[][] = []
  const de = (orgId: string) => filas.filter(f => f[7] === orgId)

  beforeAll(async () => {
    const paga = async (utm: Record<string, string>, pagos: number[], createdAt = hace(40 * DIA)) => {
      const org = await alta({ createdAt, utm })
      const cus = `cus_${suffix}_g${++n}`
      await sucursal(org, { stripeCustomerId: cus })
      for (const antiguedad of pagos) await avisoStripe({ customer: cus, amountPaid: 115884, createdAt: hace(antiguedad) })
      return org
    }
    o.conGclid = await paga({ gclid: 'Cj0-uno' }, [2 * DIA, HORA])
    o.conWbraid = await paga({ wbraid: 'W-dos' }, [30 * DIA])
    o.sinMarca = await paga({ utm_source: 'google' }, [DIA])
    o.sinPago = await paga({ gclid: 'Cj0-tres' }, [])
    o.pagoViejo = await paga({ gclid: 'Cj0-cuatro' }, [100 * DIA], hace(120 * DIA))
    // Renueva dentro de la ventana, pero su primer pago es de antes: no vuelve a salir como «primero».
    o.renovacion = await paga({ gclid: 'Cj0-cinco' }, [100 * DIA, DIA], hace(120 * DIA))
    // Pagó más de 90 días después de registrarse: su clic ya caducó para Google.
    o.clicCaducado = await paga({ gclid: 'Cj0-siete' }, [DIA], hace(100 * DIA))
    o.porCobrar = await alta({ createdAt: hace(40 * DIA), utm: { gclid: 'Cj0-seis' } })
    await porCobrarPagado(o.porCobrar, 34800, hace(3 * DIA))

    filas = (await archivoDeGoogleAds(NOW))
      .trim()
      .split('\n')
      .slice(1)
      .map(l => l.split(','))
  })

  it('sale el primer pago de quien llegó con marca de Google, una vez, con su hora e importe', () => {
    expect(de(o.conGclid)).toEqual([
      [
        'Cj0-uno',
        '',
        '',
        'Primer cobro',
        hace(2 * DIA)
          .toISOString()
          .replace('.000Z', 'Z'),
        '1158.84',
        'MXN',
        o.conGclid,
      ],
    ])
    expect(de(o.conWbraid)).toHaveLength(1)
    expect(de(o.porCobrar)[0]?.slice(5, 7)).toEqual(['348.00', 'MXN'])
  })

  it('no salen: sin marca, sin pago, con el primer pago de hace más de 90 días (aunque renueve)', () => {
    for (const k of ['sinMarca', 'sinPago', 'pagoViejo', 'renovacion', 'clicCaducado']) expect(de(o[k])).toEqual([])
  })

  it('leerlo otra vez da el mismo archivo: Google descarta el repetido por Order ID', async () => {
    expect(await archivoDeGoogleAds(NOW)).toBe(await archivoDeGoogleAds(NOW))
  })

  it('por la ruta de verdad: apagada 404, sin contraseña 401, con ella el CSV', async () => {
    const ruta = '/api/v1/public/conversiones/google-ads.csv'
    const antes = { ...process.env }
    try {
      delete process.env.GOOGLE_ADS_FEED_USER
      expect((await request(app).get(ruta)).status).toBe(404)
      process.env.GOOGLE_ADS_FEED_USER = 'google'
      process.env.GOOGLE_ADS_FEED_PASSWORD = 'clave-de-prueba'
      expect((await request(app).get(ruta)).status).toBe(401)
      const r = await request(app).get(ruta).auth('google', 'clave-de-prueba')
      expect(r.status).toBe(200)
      expect(r.headers['cache-control']).toBe('no-store')
      expect(r.text.startsWith('Google Click ID,')).toBe(true)
    } finally {
      process.env = antes
    }
  })
})
