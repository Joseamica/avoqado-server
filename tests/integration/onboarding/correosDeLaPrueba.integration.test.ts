/**
 * Correos de los 30 días de prueba (hz:7ec64f51:D3) contra Postgres de verdad: qué hechos lee, a quién nunca le escribe, y que cada correo
 * sale UNA vez y a lo más uno al día, también con dos corridas a la vez o si el proceso muere a medio envío. Sólo se simula Resend.
 */
import prisma from '@/utils/prismaClient'
import emailService, { type EmailSendResult } from '@/services/email.service'
import { getPlanState } from '@/services/dashboard/planState.service'
import { postUnsubscribe } from '@/controllers/public/unsubscribe.public.controller'
import { mandarCorreosDeLaPrueba } from '@/services/onboarding/correosDeLaPrueba.service'

jest.mock('@/config/env', () => {
  const real = jest.requireActual('@/config/env')
  return { ...real, env: { ...real.env, BASE_URL: 'https://api.d3.test', CORREOS_DE_LA_PRUEBA_DESDE: undefined } }
})
jest.mock('@/services/dashboard/planState.service', () => {
  const real = jest.requireActual('@/services/dashboard/planState.service')
  return { ...real, getPlanState: jest.fn() }
})

const DIA = 86_400_000
const AHORA = new Date()
const enDias = (n: number) => new Date(AHORA.getTime() + n * DIA)
const DESDE = enDias(-60).toISOString().slice(0, 10)
const stamp = `${Date.now().toString(36)}${process.pid}`
let n = 0
const ids = { orgs: [] as string[], venues: [] as string[], staff: [] as string[], feature: '', provider: '', cuenta: '' }

type Envio = { to: string; subject: string; html: string; text: string; headers?: Record<string, string>; idempotencyKey?: string }
let envios: Envio[] = []
let resultado: (e: Envio) => EmailSendResult | Promise<EmailSendResult>

beforeAll(async () => {
  ids.feature = (
    await prisma.feature.upsert({
      where: { code: 'PLAN_PRO' },
      update: {},
      create: { code: 'PLAN_PRO', name: 'Pro', description: 'Pro', category: 'OPERATIONS', monthlyPrice: 999 },
    })
  ).id
  ids.provider = (
    await prisma.paymentProvider.create({
      data: { code: `D3-${stamp}`, name: 'Proveedor de prueba', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    })
  ).id
  ids.cuenta = (
    await prisma.merchantAccount.create({
      data: { providerId: ids.provider, externalMerchantId: `d3-${stamp}`, displayName: 'Cuenta', credentialsEncrypted: {} },
    })
  ).id
})

beforeEach(() => {
  envios = []
  resultado = () => ({ ok: true, resendId: 're_1', transient: false })
  ;(getPlanState as jest.Mock).mockImplementation(jest.requireActual('@/services/dashboard/planState.service').getPlanState)
  jest.spyOn(emailService, 'sendEmailWithResult').mockImplementation(async (o: any) => {
    envios.push(o)
    // Resend tarda un poco: dos corridas simultáneas quedan en vuelo a la vez.
    await new Promise(r => setTimeout(r, 50))
    return resultado(o)
  })
})

afterEach(async () => {
  jest.restoreAllMocks()
  if (ids.venues.length) {
    const deEstos = { venueId: { in: ids.venues } }
    await prisma.correoDeLaPrueba.deleteMany({ where: deEstos })
    await prisma.notification.deleteMany({ where: { recipientId: { in: ids.staff } } })
    await prisma.activityLog.deleteMany({ where: deEstos })
    await prisma.payment.deleteMany({ where: deEstos })
    await prisma.order.deleteMany({ where: deEstos })
    await prisma.terminalOrder.deleteMany({ where: deEstos })
    await prisma.terminal.deleteMany({ where: deEstos })
    await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  }
  if (ids.staff.length) {
    await prisma.mcpRefreshToken.deleteMany({ where: { staffId: { in: ids.staff } } })
    await prisma.staff.deleteMany({ where: { id: { in: ids.staff } } })
  }
  if (ids.orgs.length) await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  ids.venues = []
  ids.staff = []
  ids.orgs = []
})

afterAll(async () => {
  if (ids.cuenta) await prisma.merchantAccount.delete({ where: { id: ids.cuenta } })
  if (ids.provider) await prisma.paymentProvider.delete({ where: { id: ids.provider } })
  await prisma.$disconnect()
})

async function dueno(email = `duena-${stamp}-${++n}@correo-de-prueba.mx`) {
  const s = await prisma.staff.create({ data: { email, firstName: 'Ana Sofía', lastName: 'Prueba' } })
  ids.staff.push(s.id)
  return { id: s.id, email }
}

type OpcionesDeNegocio = {
  /** Días desde el alta (en 24 h). */
  dias?: number
  alta?: Date | null
  venue?: Record<string, unknown>
  de?: { id: string; email: string }
  /** Fin de su prueba de Pro; null = Pro pagado; sin ella, sin plan. */
  prueba?: Date | null
}
async function negocio(o: OpcionesDeNegocio = {}) {
  const id = `d3${stamp}x${++n}`
  const alta = o.alta === undefined ? enDias(-(o.dias ?? 1)) : o.alta
  const quien = o.de ?? (await dueno())
  const org = await prisma.organization.create({
    data: { name: `Org ${id}`, email: `${id}@correo-de-prueba.mx`, phone: '5550000000', onboardingCompletedAt: alta },
  })
  ids.orgs.push(org.id)
  const venue = await prisma.venue.create({
    data: {
      organizationId: org.id,
      name: `Negocio ${id}`,
      slug: id,
      type: 'SALON',
      status: 'ACTIVE',
      timezone: 'America/Mexico_City',
      onboardingCompletedAt: alta,
      ...o.venue,
    },
  })
  ids.venues.push(venue.id)
  await prisma.staffVenue.create({ data: { staffId: quien.id, venueId: venue.id, role: 'OWNER', active: true } })
  if (o.prueba !== undefined) {
    await prisma.venueFeature.create({
      data: { venueId: venue.id, featureId: ids.feature, active: true, monthlyPrice: 999, endDate: o.prueba },
    })
  }
  return { venueId: venue.id, orgId: org.id, ...quien }
}
const correr = (dias = 0, desde: string | undefined = DESDE) => mandarCorreosDeLaPrueba({ desde, ahora: enDias(dias), pausaMs: 0 })
const asuntosDe = (email: string) => envios.filter(e => e.to === email).map(e => e.subject)
const filasDe = (venueId: string) => prisma.correoDeLaPrueba.findMany({ where: { venueId }, orderBy: { creadoEn: 'asc' } })

const EL_2 = 'Dónde sacar cada documento'
const EL_3C = 'Empieza sólo con tu INE'
const EL_7B = 'Sólo te falta la terminal para cobrar con tarjeta'
const EL_8 = 'Tu terminal está lista para su primer cobro'
const EL_9 = 'Pregúntale a tu IA cuánto vendiste hoy'

async function cobro(venueId: string, data: Record<string, unknown> = {}) {
  const orden = await prisma.order.create({
    data: { venueId, orderNumber: `D3-${++n}`, subtotal: 100, taxAmount: 0, total: 100, status: 'COMPLETED', paymentStatus: 'PAID' },
  })
  await prisma.payment.create({
    data: {
      venueId,
      orderId: orden.id,
      amount: 100,
      method: 'CASH',
      status: 'COMPLETED',
      source: 'POS',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: 100,
      ...data,
    },
  })
}

/** El plan de UN negocio, simulado; el de los demás se lee de verdad. */
const planDe = (venueId: string, plan: () => Promise<unknown>) => {
  const real = jest.requireActual('@/services/dashboard/planState.service').getPlanState
  ;(getPlanState as jest.Mock).mockImplementation((id: string, ...resto: unknown[]) => (id === venueId ? plan() : real(id, ...resto)))
}

describe('una sola vez', () => {
  it('dos corridas seguidas mandan uno; el día 3 le toca el siguiente', async () => {
    const v = await negocio({ dias: 1 })
    await correr()
    await correr()
    await correr(1)
    expect(asuntosDe(v.email)).toEqual([EL_2])
    await correr(2)
    expect(asuntosDe(v.email)).toEqual([EL_2, EL_3C])
    const filas = await filasDe(v.venueId)
    expect(filas.map(f => [f.etapa, f.correo, !!f.enviadoEn])).toEqual([
      ['2', '2', true],
      ['3', '3C', true],
    ])
    expect(envios[0].idempotencyKey).toBe(`correo-de-la-prueba-${filas[0].id}`)
    expect(envios[0].text).toContain('Hola, Ana:')
  })

  it('tres corridas a la vez mandan uno', async () => {
    const v = await negocio({ dias: 1 })
    await Promise.all([correr(), correr(), correr()])
    expect(asuntosDe(v.email)).toEqual([EL_2])
    expect(await filasDe(v.venueId)).toHaveLength(1)
  })

  it('si el proceso muere a medio envío, ese correo no se repite y el siguiente sí sale', async () => {
    const v = await negocio({ dias: 1 })
    // Lo que deja un proceso muerto entre apartar y mandar (o justo después de mandar): la fila sin `enviadoEn`.
    await prisma.correoDeLaPrueba.create({
      data: { venueId: v.venueId, etapa: '2', correo: '2', email: v.email, dia: '2000-01-01', creadoEn: enDias(-0.01) },
    })
    await correr()
    await correr(1)
    expect(asuntosDe(v.email)).toEqual([])
    await correr(2)
    expect(asuntosDe(v.email)).toEqual([EL_3C])
  })

  it.each<[string, () => EmailSendResult | Promise<EmailSendResult>]>([
    ['Resend no contestó', () => ({ ok: false, transient: true })],
    ['Resend contestó 500', () => ({ ok: false, transient: true, statusCode: 500, errorCode: 'internal_server_error' })],
    ['el envío lanzó', () => Promise.reject(new Error('conexión rota'))],
  ])('si no se sabe si salió no se repite (%s)', async (_caso, r) => {
    const v = await negocio({ dias: 1 })
    resultado = r
    await correr()
    resultado = () => ({ ok: true, transient: false })
    await correr()
    await correr(1)
    expect(asuntosDe(v.email)).toEqual([EL_2])
    expect((await filasDe(v.venueId)).map(f => f.enviadoEn)).toEqual([null])
  })

  it.each<[string, EmailSendResult]>([
    ['sin cupo del día', { ok: false, transient: true, statusCode: 429, errorCode: 'daily_quota_exceeded' }],
    ['Resend rechazó la llave', { ok: false, transient: false, statusCode: 403, errorCode: 'validation_error' }],
    ['nunca se llamó a Resend', { ok: false, transient: true, notSent: true, errorCode: 'EMAIL_SERVICE_UNAVAILABLE' }],
  ])('si seguro que no salió se intenta al día siguiente (%s)', async (_caso, r) => {
    const v = await negocio({ dias: 1 })
    resultado = () => r
    await correr()
    expect(await filasDe(v.venueId)).toHaveLength(0)
    resultado = () => ({ ok: true, transient: false })
    await correr(1)
    expect(asuntosDe(v.email)).toEqual([EL_2, EL_2])
    expect((await filasDe(v.venueId)).map(f => !!f.enviadoEn)).toEqual([true])
  })
})

describe('nunca dos el mismo día', () => {
  it('quien tiene dos negocios recibe uno hoy y el otro mañana, también con dos corridas a la vez', async () => {
    const de = await dueno()
    await negocio({ dias: 1, de })
    await negocio({ dias: 1, de, venue: { timezone: 'America/Tijuana' } })
    await Promise.all([correr(), correr()])
    await correr()
    expect(asuntosDe(de.email)).toEqual([EL_2])
    await correr(1)
    expect(asuntosDe(de.email)).toEqual([EL_2, EL_2])
  })

  const aviso =
    (type: 'KYC_IN_REVIEW' | 'KYC_APPROVED' | 'SUBSCRIPTION_TRIAL_ENDING' | 'PAYMENT_FAILED', channels: Array<'IN_APP' | 'EMAIL'>) =>
    (v: { id: string; venueId: string }) =>
      prisma.notification.create({
        data: { recipientId: v.id, venueId: v.venueId, type, title: 't', message: 'm', channels, createdAt: AHORA },
      })
  const sello = (data: Record<string, unknown>) => (v: { venueId: string }) =>
    prisma.venueFeature.create({
      data: { venueId: v.venueId, featureId: ids.feature, active: true, monthlyPrice: 999, endDate: enDias(20), ...data },
    })
  type Ocupa = (v: { id: string; venueId: string }) => Promise<unknown>
  it.each<[string, Ocupa]>([
    ['un aviso de sus documentos', aviso('KYC_APPROVED', ['IN_APP', 'EMAIL'])],
    // Stripe guarda sólo la campana y manda el correo aparte.
    ['«tu prueba termina» de Stripe', aviso('SUBSCRIPTION_TRIAL_ENDING', ['IN_APP'])],
    ['«tu pago fue rechazado»', aviso('PAYMENT_FAILED', ['IN_APP'])],
    ['el recordatorio de cobro de su plan', sello({ renewalReminderSentAt: AHORA })],
    [
      'el fin de su prueba hace menos de una hora: falta que el banco conteste',
      sello({ endDate: null, trialEndDate: AHORA, stripeSubscriptionId: `sub_d3f_${stamp}` }),
    ],
    ['«Tu prueba termina», con Stripe', sello({ freeTrialNoticeFor: AHORA, stripeSubscriptionId: `sub_d3_${stamp}` })],
    ['«Tu prueba termina» de una regalada (guarda la fecha anunciada)', sello({ freeTrialNoticeFor: enDias(20) })],
    ['«Regresa a Pro»', sello({ winbackSentAt: AHORA })],
    [
      'un aviso del plan nuevo ya enviado',
      v =>
        prisma.avisoDelPlan.create({
          data: { venueId: v.venueId, tipo: 'VENCE_7D', paraFecha: new Date('2030-01-01'), estado: 'ENVIADO', enviadoEn: AHORA },
        }),
    ],
    [
      '«Tu prueba terminó»',
      v => prisma.activityLog.create({ data: { venueId: v.venueId, action: 'PLAN_ENDED_NOTICE_SENT', createdAt: AHORA } }),
    ],
  ])('el día en que ya le llegó %s espera al siguiente', async (_caso, ocupa) => {
    const v = await negocio({ dias: 1 })
    await ocupa(v)
    await correr()
    expect(asuntosDe(v.email)).toEqual([])
    await correr(1)
    expect(asuntosDe(v.email)).toEqual([EL_2])
  })

  it.each([
    ['tres días antes de que termine su prueba: avisa Stripe', 3],
    ['el día en que termina: Stripe cobra, o no puede', 0],
  ])('%s, a veces después de esta corrida', async (_caso, dias) => {
    const v = await negocio({ dias: 1, prueba: enDias(dias) })
    // También si es la prueba de OTRO de sus negocios.
    const de = await dueno()
    await negocio({ alta: null, de, prueba: enDias(dias) })
    await negocio({ dias: 1, de })
    await correr()
    expect([...asuntosDe(v.email), ...asuntosDe(de.email)]).toEqual([])
    await correr(1)
    expect([...asuntosDe(v.email), ...asuntosDe(de.email)]).toEqual([EL_2, EL_2])
  })

  it('un aviso del plan nuevo por mandarse también ocupa el día, hasta que sale', async () => {
    const v = await negocio({ dias: 1 })
    const a = await prisma.avisoDelPlan.create({ data: { venueId: v.venueId, tipo: 'VENCE_7D', paraFecha: new Date('2030-01-01') } })
    await correr()
    expect(asuntosDe(v.email)).toEqual([])
    await prisma.avisoDelPlan.update({ where: { id: a.id }, data: { estado: 'DESCARTADO' } })
    await correr()
    expect(asuntosDe(v.email)).toEqual([EL_2])
  })

  it('el aviso del plan de OTRO de sus negocios también lo ocupa; uno que sólo salió en la campana, no', async () => {
    const de = await dueno()
    const otro = await negocio({ alta: null, de })
    await sello({ renewalReminderSentAt: AHORA })(otro)
    await negocio({ dias: 1, de })
    const v = await negocio({ dias: 1 })
    await aviso('KYC_IN_REVIEW', ['IN_APP'])(v)
    await correr()
    expect(asuntosDe(de.email)).toEqual([])
    expect(asuntosDe(v.email)).toEqual([EL_2])
  })
})

describe('a quién no', () => {
  it('sin fecha de arranque no sale nada', async () => {
    const v = await negocio({ dias: 1 })
    await mandarCorreosDeLaPrueba({ ahora: AHORA, pausaMs: 0 })
    expect(asuntosDe(v.email)).toEqual([])
  })

  it('un negocio anterior a la fecha no recibe nada: cuenta el día en SU zona', async () => {
    // 05:30 UTC del 10 de enero: en CDMX todavía es el 9 a las 23:30; en Cancún ya es el 10 a las 00:30.
    const alta = new Date('2027-01-10T05:30:00Z')
    const ahora = new Date('2027-01-11T17:41:00Z')
    const cdmx = await negocio({ alta })
    const cancun = await negocio({ alta, venue: { timezone: 'America/Cancun' } })
    await mandarCorreosDeLaPrueba({ desde: '2027-01-10', ahora, pausaMs: 0 })
    expect(asuntosDe(cdmx.email)).toEqual([])
    expect(asuntosDe(cancun.email)).toEqual([EL_2])
  })

  it.each<[string, OpcionesDeNegocio]>([
    ['demo', { venue: { status: 'LIVE_DEMO' } }],
    ['demo de prueba', { venue: { status: 'TRIAL' } }],
    ['demo con vencimiento', { venue: { demoExpiresAt: enDias(5) } }],
    ['suspendido', { venue: { status: 'SUSPENDED' } }],
    ['suspendido por Avoqado', { venue: { status: 'ADMIN_SUSPENDED' } }],
    ['cerrado', { venue: { status: 'CLOSED' } }],
    ['creado sin pasar por el alta', { alta: null }],
  ])('%s: nada', async (_caso, o) => {
    const v = await negocio(o)
    await correr()
    expect(asuntosDe(v.email)).toEqual([])
  })

  it('un alta a medias (su organización no la terminó) no recibe nada', async () => {
    const v = await negocio({ dias: 1 })
    await prisma.organization.update({ where: { id: v.orgId }, data: { onboardingCompletedAt: null } })
    await correr()
    expect(asuntosDe(v.email)).toEqual([])
  })

  it('quien ya puede cobrar con la cuenta de su organización no recibe los de documentos', async () => {
    const v = await negocio({ dias: 1 })
    await prisma.organizationPaymentConfig.create({ data: { organizationId: v.orgId, primaryAccountId: ids.cuenta } })
    await correr()
    expect(asuntosDe(v.email)).toEqual([])
  })

  it('una dirección suprimida o de seed no recibe nada, ni queda apartado', async () => {
    const v = await negocio({ dias: 1 })
    await prisma.emailSuppression.create({ data: { email: v.email, reason: 'HARD_BOUNCE' } })
    const seed = await negocio({ dias: 1, de: await dueno(`duena-${stamp}@seed.test`) })
    await correr()
    expect([...asuntosDe(v.email), ...asuntosDe(seed.email)]).toEqual([])
    expect(await filasDe(v.venueId)).toHaveLength(0)
    await prisma.emailSuppression.delete({ where: { email: v.email } })
  })

  it('un negocio que falla no detiene a los demás', async () => {
    const v1 = await negocio({ dias: 1 })
    const falla = await negocio({ dias: 14, prueba: enDias(16) })
    const v = await negocio({ dias: 1 })
    planDe(falla.venueId, () => Promise.reject(new Error('lectura incompleta')))
    await correr()
    expect(asuntosDe(falla.email)).toEqual([])
    expect([...asuntosDe(v.email), ...asuntosDe(v1.email)]).toEqual([EL_2, EL_2])
  })
})

describe('se detiene por lo que ya hizo', () => {
  it('documentos: 3A con lo que falta de verdad; nada en cuanto los envía', async () => {
    const v = await negocio({ dias: 3, venue: { idDocumentUrl: 'x', rfcDocumentUrl: 'x', comprobanteDomicilioUrl: 'x' } })
    const listo = await negocio({ dias: 3, venue: { kycStatus: 'PENDING_REVIEW' } })
    await correr()
    expect(asuntosDe(v.email)).toEqual(['Sólo te falta la carátula de tu banco'])
    expect(asuntosDe(listo.email)).toEqual([])
  })

  it('sin tipo de persona avisa qué agregar si es una empresa; con su acta arriba ya la cuenta como empresa', async () => {
    const cuatro = { idDocumentUrl: 'x', rfcDocumentUrl: 'x', comprobanteDomicilioUrl: 'x', caratulaBancariaUrl: 'x' }
    const sinDecir = await negocio({ dias: 3, venue: cuatro })
    const fisica = await negocio({ dias: 3, venue: { ...cuatro, entityType: 'PERSONA_FISICA' } })
    const conActa = await negocio({ dias: 3, venue: { ...cuatro, actaDocumentUrl: 'x' } })
    await correr()
    const texto = (email: string) => envios.find(e => e.to === email)!.text
    expect(asuntosDe(sinDecir.email)).toEqual(['Ya subiste todo: sólo falta enviarlo'])
    expect(texto(sinDecir.email)).toContain('Si tu negocio es una empresa')
    expect(texto(fisica.email)).not.toContain('empresa')
    expect(asuntosDe(conActa.email)).toEqual(['Sólo te falta el poder de quien firma'])
  })

  it('documentos enviados por la liga del equipo: ya no se los pide', async () => {
    const v = await negocio({ dias: 1 })
    const solicitud = await prisma.documentRequest.create({
      data: {
        organizationId: v.orgId,
        provider: 'BLUMON',
        entityType: 'PERSONA_FISICA',
        businessName: 'x',
        tokenHash: `d3-${stamp}-${++n}`,
        status: 'SUBMITTED',
        submissionVersion: 1,
        expiresAt: enDias(5),
      },
    })
    const entrega = await prisma.documentRequestSubmission.create({
      data: { requestId: solicitud.id, submissionVersion: 1, snapshot: {}, submittedAt: AHORA },
    })
    await prisma.documentRequestVenueLink.create({
      data: { requestId: solicitud.id, organizationId: v.orgId, submissionId: entrega.id, venueId: v.venueId, actorId: v.id },
    })
    await correr()
    expect(asuntosDe(v.email)).toEqual([])
    await prisma.documentRequestVenueLink.deleteMany({ where: { requestId: solicitud.id } })
    await prisma.documentRequestSubmission.deleteMany({ where: { requestId: solicitud.id } })
    await prisma.documentRequest.delete({ where: { id: solicitud.id } })
  })

  const aprobado = { kycStatus: 'VERIFIED', kycCompletedAt: enDias(-3) }
  const pedido = (v: { id: string; venueId: string }, paymentStatus: any, fulfillmentStatus: any = 'NEW') =>
    prisma.terminalOrder.create({
      data: {
        orderNumber: `D3-${stamp}-${++n}`,
        venueId: v.venueId,
        createdById: v.id,
        contactName: 'x',
        contactEmail: 'x@correo-de-prueba.mx',
        contactPhone: '5550000000',
        shippingAddress: 'x',
        shippingCity: 'x',
        shippingState: 'x',
        shippingZip: '01000',
        paymentMethod: 'SPEI',
        paymentStatus,
        fulfillmentStatus,
        subtotalCents: 1,
        taxCents: 0,
        totalCents: 1,
      },
    })
  it.each<[string, string, string | undefined, boolean]>([
    ['sin pagar', 'AWAITING_PAYMENT', undefined, true],
    ['devuelto', 'REFUNDED', undefined, true],
    ['cancelado', 'PAID', 'CANCELLED', true],
    ['pagado', 'PAID', undefined, false],
    ['con su comprobante arriba', 'PROOF_UPLOADED', undefined, false],
    ['por SPEI sin comprobante', 'AWAITING_PROOF', undefined, false],
    ['por SPEI con su comprobante rechazado', 'REJECTED', undefined, false],
    ['vencido', 'EXPIRED', undefined, true],
  ])('terminal: pedido %s', async (_caso, pago, entrega, sale) => {
    const v = await negocio({ dias: 8, venue: aprobado })
    await pedido(v, pago, entrega)
    await correr()
    expect(asuntosDe(v.email)).toEqual(sale ? [EL_7B] : [])
  })
  it('terminal: ya tiene una de cobro; una caja (POS) o una retirada no cuentan', async () => {
    const conTpv = await negocio({ dias: 8, venue: aprobado })
    const conCaja = await negocio({ dias: 8, venue: aprobado })
    await prisma.terminal.create({ data: { venueId: conTpv.venueId, name: 'T', type: 'TPV_ANDROID', status: 'INACTIVE' } })
    await prisma.terminal.create({ data: { venueId: conCaja.venueId, name: 'T', type: 'POS_ANDROID', status: 'ACTIVE' } })
    await prisma.terminal.create({ data: { venueId: conCaja.venueId, name: 'T2', type: 'TPV_ANDROID', status: 'RETIRED' } })
    await correr()
    expect(asuntosDe(conTpv.email)).toEqual([])
    expect(asuntosDe(conCaja.email)).toEqual([EL_7B])
  })

  async function conTerminalLista() {
    const v = await negocio({ dias: 8, venue: aprobado })
    await prisma.terminal.create({
      data: { venueId: v.venueId, name: 'T', type: 'TPV_ANDROID', status: 'ACTIVE', activatedAt: enDias(-2) },
    })
    await prisma.venuePaymentConfig.create({ data: { venueId: v.venueId, primaryAccountId: ids.cuenta, createdAt: enDias(-3) } })
    return v
  }
  it('primer cobro: el efectivo y una tarjeta de OTRA terminal no lo detienen; una cobrada con la suya, sí', async () => {
    const sinCobrar = await conTerminalLista()
    await cobro(sinCobrar.venueId)
    await cobro(sinCobrar.venueId, { method: 'DEBIT_CARD', fundsFlow: 'EXTERNAL_RECORDED' })
    const yaCobro = await conTerminalLista()
    await cobro(yaCobro.venueId, { method: 'DEBIT_CARD', source: 'TPV' })
    await correr()
    expect(asuntosDe(sinCobrar.email)).toEqual([EL_8])
    expect(asuntosDe(yaCobro.email)).toEqual([])
  })
})

describe('la prueba', () => {
  it('4B dice cuándo termina SU prueba; con un plan pagado o sin plan no sale', async () => {
    const fin = enDias(16)
    const v = await negocio({ dias: 14, prueba: fin })
    const pagado = await negocio({ dias: 14, prueba: null })
    const sinPlan = await negocio({ dias: 14 })
    await correr()
    expect(asuntosDe(v.email)).toEqual(['Te quedan 16 días de prueba y no cobras con tarjeta'])
    const dia = fin.toLocaleDateString('es-MX', { day: 'numeric', month: 'long', timeZone: 'America/Mexico_City' })
    expect(envios.find(e => e.to === v.email)!.text).toContain(`Tu prueba gratis termina el ${dia}.`)
    expect([...asuntosDe(pagado.email), ...asuntosDe(sinPlan.email)]).toEqual([])
  })

  it('en un negocio con contratos nuevos manda SU contrato de prueba', async () => {
    const v = await negocio({ dias: 14 })
    planDe(v.venueId, async () => ({
      grandfathered: false,
      state: 'none',
      trialEndsAt: null,
      planId: 'BASICO_2',
      planLocal: { tipo: 'PRUEBA', planId: 'BASICO_2', planName: 'Básico', hasta: enDias(9).toISOString() },
    }))
    const cortesia = await negocio({ dias: 14 })
    await correr()
    expect(asuntosDe(v.email)).toEqual(['Te quedan 9 días de prueba y no cobras con tarjeta'])
    expect(asuntosDe(cortesia.email)).toEqual([])
  })
})

describe('9 · conecta tu IA', () => {
  const vende = async (o: OpcionesDeNegocio = {}) => {
    const v = await negocio({ dias: 10, prueba: enDias(20), venue: { kycStatus: 'PENDING_REVIEW' }, ...o })
    await cobro(v.venueId)
    return v
  }
  it('lleva una liga de baja que funciona: después ya no recibe otro', async () => {
    const de = await dueno()
    const v = await vende({ de })
    await correr()
    expect(asuntosDe(v.email)).toEqual([EL_9])
    const e = envios.find(x => x.to === v.email)!
    expect(e.headers!['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click')
    const liga = new URL(e.headers!['List-Unsubscribe'].slice(1, -1))
    expect(`${liga.origin}${liga.pathname}`).toBe('https://api.d3.test/api/v1/public/unsubscribe')
    expect(e.html).toContain(liga.href)

    // La misma ruta que abre el botón del correo.
    const estado = await new Promise<number>((resolve, reject) => {
      const res: any = { status: (codigo: number) => ({ type: () => ({ send: () => resolve(codigo) }) }) }
      ;(postUnsubscribe as any)({ query: { token: liga.searchParams.get('token') }, headers: {}, ip: '::1' }, res, reject)
    })
    expect(estado).toBe(200)
    await vende({ de })
    // Un aviso de su cuenta sigue saliendo aunque se haya dado de baja de los consejos.
    await correr(1)
    expect(asuntosDe(v.email)).toEqual([EL_9])
    await negocio({ dias: 0, de })
    await correr(2)
    expect(asuntosDe(v.email)).toEqual([EL_9, EL_2])
  })

  it('no sale si alguien de su organización ya conectó Claude o ChatGPT, si se dio de baja de las campañas, sin ventas o sin prueba', async () => {
    const conectada = await vende()
    await prisma.mcpRefreshToken.create({
      data: {
        tokenHash: `d3-${stamp}-${++n}`,
        clientId: 'c',
        staffId: conectada.id,
        activeOrg: conectada.orgId,
        expiresAt: AHORA,
        revokedAt: AHORA,
      },
    })
    const deBaja = await vende()
    await prisma.crmEmailOptOut.create({ data: { email: deBaja.email, source: 'UN_CLIC' } as any })
    const sinVentas = await negocio({ dias: 10, prueba: enDias(20), venue: { kycStatus: 'PENDING_REVIEW' } })
    const pagado = await vende({ prueba: null })
    await correr()
    for (const v of [conectada, deBaja, sinVentas, pagado]) expect(asuntosDe(v.email)).toEqual([])
    await prisma.crmEmailOptOut.deleteMany({ where: { email: deBaja.email } })
  })
})
