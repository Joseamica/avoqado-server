/**
 * hz:0f02ba7c:D5: la reserva que se paga en línea y se quedó sin respuesta. La clienta vuelve a tocar con el MISMO número y debe recibir
 * la MISMA reserva y la MISMA liga: nunca dos reservas por pagar de un solo intento.
 * Stripe va simulado con sus reglas de la llave repetida; la base es real.
 */
import bcrypt from 'bcryptjs'
import request from 'supertest'
import { Prisma } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import { MOTIVO_PLAZO_VENCIDO, vencerDepositoSinPagar } from '@/services/payments/cobroDelDeposito'
import { processStripeConnectWebhookEvent } from '@/services/payments/reservation-deposit-webhook.service'
import { vencerCitaPorPagar } from '@/services/reservation/citaPorPagar.service'
import { reservationDepositReconciliationJob as tareaDeCadaHora } from '@/jobs/reservation-deposit-reconciliation.job'

type Liga = { id: string; url: string; status: 'open' | 'expired' | 'paid'; metadata: Record<string, string>; amount: number }
/** Lo que contesta Stripe: la misma llave da la misma sesión sólo con los MISMOS parámetros; con otros, o todavía en vuelo, es un error. */
const enStripe = {
  ligas: [] as Liga[],
  llaves: new Map<string, { parametros: string; liga?: Liga }>(),
  /** La siguiente petición espera a que la prueba la suelte. */
  detener: null as Promise<void> | null,
  /** La siguiente petición falla. */
  falla: false,
  /** No dice cómo va una liga ya hecha. */
  mudo: false,
}
/** Correos y mensajes que salieron. */
const mockAvisos: string[] = []
/** El correo y el WhatsApp no contestan hasta que la prueba los suelte. */
const mockCorreo = { detener: null as Promise<void> | null }
const provider = {
  createCheckoutSession: jest.fn(async (_comercio: unknown, { idempotencyKey, ...resto }: any) => {
    const parametros = JSON.stringify(resto)
    const previa = enStripe.llaves.get(idempotencyKey)
    if (previa) {
      if (previa.parametros !== parametros) throw new Error('Stripe: esa llave ya se usó con otros parámetros')
      if (!previa.liga) throw new Error('Stripe: hay otra petición en curso con esa llave')
      return previa.liga
    }
    const nueva: { parametros: string; liga?: Liga } = { parametros }
    enStripe.llaves.set(idempotencyKey, nueva)
    if (enStripe.falla) {
      enStripe.falla = false
      throw new Error('Stripe: no contesta')
    }
    const espera = enStripe.detener
    enStripe.detener = null
    await (espera ?? new Promise(listo => setTimeout(listo, 50)))
    const id = `cs_itest_${enStripe.ligas.length + 1}_${Date.now()}`
    nueva.liga = { id, url: `https://checkout.stripe.test/${id}`, status: 'open', metadata: resto.metadata, amount: resto.amount }
    enStripe.ligas.push(nueva.liga)
    return nueva.liga
  }),
  getPaymentStatus: jest.fn(async (_comercio: unknown, id: string) => {
    if (enStripe.mudo) throw new Error('Stripe: no contesta')
    const { status, url, amount } = enStripe.ligas.find(l => l.id === id)!
    if (status === 'paid') return { status: 'PAID', pagado: true, paymentIntentId: `pi_${id}`, amountPaid: amount / 100, url: null }
    return { status: status === 'open' ? 'PENDING' : 'EXPIRED', pagado: false, url: status === 'open' ? url : null }
  }),
  expireAuthorizationCheckout: jest.fn(async (_comercio: unknown, id: string) => {
    enStripe.ligas.find(l => l.id === id)!.status = 'expired'
  }),
}
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
const mockAviso = (cual: unknown) => async () => {
  await mockCorreo.detener
  mockAvisos.push(String(cual))
  return true
}
jest.mock('@/services/email.service', () => ({ __esModule: true, default: new Proxy({}, { get: (_o, k) => mockAviso(k) }) }))
jest.mock('@/services/whatsapp.service', () => new Proxy({ __esModule: true }, { get: (o: any, k) => o[k] ?? mockAviso(k) }))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

const RUN = Date.now()
const slug = `itest-llave-${RUN}`
let orgId: string | undefined
let venueId: string | undefined
let citaId: string
let masajeId: string
let eventoId: string
let claseId: string
let n = 0

/** Como los hace la página: cuid v1. */
const miNumero = () => `c${Date.now().toString(36)}${String(++n).padStart(16, '0')}`
const hora = (h: number) => {
  const d = new Date(Date.now() + 7 * 86_400_000)
  d.setUTCHours(h, 0, 0, 0)
  return { startsAt: d.toISOString(), endsAt: new Date(d.getTime() + 3_600_000).toISOString() }
}
// Cada petición, otro visitante: el tope público (5 reservas por minuto) es por IP real.
const visitante = () => `10.81.${Math.floor(++n / 250)}.${n % 250}`
/** Un toque en «Reservar». La página pone una marca NUEVA en sus direcciones de regreso en cada envío. */
const reservar = (body: object) => {
  const regreso = `http://localhost:5174/${slug}?avq_ref=${++n}`
  return request(app)
    .post(`/api/v1/public/venues/${slug}/reservations`)
    .set('cf-connecting-ip', visitante())
    .send({
      guestName: 'Ana',
      guestPhone: '5500000000',
      guestEmail: `ana-${RUN}@ejemplo.mx`,
      partySize: 1,
      cobroPorServicio: true,
      successUrl: `${regreso}&ok=1`,
      cancelUrl: regreso,
      ...body,
    })
}
const conLugares = (pacingMaxPerSlot: number) => prisma.reservationSettings.update({ where: { venueId }, data: { pacingMaxPerSlot } })

/** Lo que ocupa lugar por este intento: reservas guardadas y citas por pagar. */
const porPagar = async () => {
  const [reservas, citas] = await Promise.all([
    prisma.reservation.findMany({ where: { venueId, status: { not: 'CANCELLED' } }, select: { confirmationCode: true } }),
    prisma.reservationCheckout.findMany({ where: { venueId, status: 'ESPERANDO_PAGO' }, select: { confirmationCode: true } }),
  ])
  return [...reservas, ...citas].map(r => r.confirmationCode)
}
const ligasAbiertas = () => enStripe.ligas.filter(l => l.status === 'open').map(l => l.url)
/** Lo que recibió la clienta y lo que quedó guardado, en una sola foto: se compara completa para que la falla diga todo. */
const foto = async (...respuestas: Array<{ status: number; body: any }>) => {
  // La liga que perdió se vence sin que nadie la espere.
  for (let i = 0; i < 40 && ligasAbiertas().length > 1; i++) await new Promise(listo => setTimeout(listo, 50))
  return {
    respuestas: respuestas.map(r => [r.status, r.body.confirmationCode ?? r.body.code ?? r.body.message, r.body.checkoutUrl ?? null]),
    quedaron: await porPagar(),
    ligasAbiertas: ligasAbiertas(),
  }
}
/** Los dos envíos con lo mismo, una sola reserva y una sola liga que se pueda pagar. */
const laMisma = (r: { body: any }) => ({
  respuestas: [
    [201, r.body.confirmationCode, r.body.checkoutUrl],
    [201, r.body.confirmationCode, r.body.checkoutUrl],
  ],
  quedaron: [r.body.confirmationCode],
  ligasAbiertas: [r.body.checkoutUrl],
})

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: slug, phone: '5550000000', email: `${slug}@test.mx` } })
  orgId = org.id
  venueId = (
    await prisma.venue.create({
      data: { name: slug, slug, organizationId: org.id, timezone: 'UTC', status: 'ACTIVE', seatCapExempt: true },
    })
  ).id
  await prisma.reservationSettings.create({
    data: {
      venueId,
      publicBookingEnabled: true,
      minNoticeMin: 0,
      maxAdvanceDays: 60,
      capacityMode: 'pacing',
      pacingMaxPerSlot: 5,
      // La mesa y el evento piden $200 de anticipo; la cita y la clase se pagan completas.
      depositMode: 'deposit',
      depositFixedAmount: 200,
    },
  })
  // El proveedor se comparte con otras pruebas (código único): se reusa y no se borra.
  const { id: providerId } = await prisma.paymentProvider.upsert({
    where: { code: 'STRIPE_CONNECT' },
    create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
    update: {},
  })
  await prisma.ecommerceMerchant.create({
    data: {
      venueId,
      businessName: 'Pagos en línea de prueba',
      contactEmail: `${slug}@example.test`,
      publicKey: `pk_test_llave_${RUN}`,
      secretKeyHash: `hash-llave-${RUN}`,
      providerId,
      providerCredentials: {},
      chargesEnabled: true,
    },
  })
  const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `servicios-${RUN}` } })
  const producto = async (sku: string, type: 'APPOINTMENTS_SERVICE' | 'EVENT' | 'CLASS', upfrontPolicy: string) =>
    (
      await prisma.product.create({
        data: {
          venueId: venueId!,
          categoryId: cat.id,
          name: sku,
          sku: `${sku}-${RUN}`,
          price: 400,
          availableOnline: true,
          type,
          duration: 60,
          upfrontPolicy,
        },
      })
    ).id
  citaId = await producto('FACIAL', 'APPOINTMENTS_SERVICE', 'required')
  masajeId = await producto('MASAJE', 'APPOINTMENTS_SERVICE', 'at_venue')
  eventoId = await producto('CATA', 'EVENT', 'inherit')
  claseId = await producto('YOGA', 'CLASS', 'required')
})
afterEach(async () => {
  enStripe.ligas = []
  enStripe.llaves.clear()
  enStripe.detener = null
  enStripe.falla = false
  enStripe.mudo = false
  mockCorreo.detener = null
  if (!venueId) return
  await prisma.reservationCheckout.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
  await prisma.classSession.deleteMany({ where: { venueId } })
  await prisma.reservationSettings.update({
    where: { venueId },
    data: { pacingMaxPerSlot: 5, depositMode: 'deposit', depositFixedAmount: 200 },
  })
  await prisma.table.deleteMany({ where: { venueId } })
  await prisma.product.updateMany({ where: { venueId }, data: { price: 400, active: true } })
  await prisma.ecommerceMerchant.updateMany({ where: { venueId }, data: { chargesEnabled: true } })
})
afterAll(async () => {
  if (venueId) {
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.ecommerceMerchant.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

/** Lo que manda la página por cada tipo de reserva, con su número. */
const PEDIDOS: Record<string, (numero: string) => Promise<object>> = {
  // Lo normal en una cita: la página apartó la hora antes, y su número es el del apartado.
  'cita con su apartado': async numero => {
    const cita = { ...hora(15), productIds: [citaId], partySize: 1, holdId: numero }
    const apartado = await request(app)
      .post(`/api/v1/public/venues/${slug}/reservations/hold`)
      .set('cf-connecting-ip', visitante())
      .send(cita)
    expect([apartado.status, apartado.body.holdId]).toEqual([201, numero])
    return { ...hora(15), duration: 60, productId: citaId, holdId: numero }
  },
  // La respuesta del apartado también se perdió, o nunca llegó.
  'cita sin apartado, cabe una por horario': async numero => {
    await conLugares(1)
    return { ...hora(15), duration: 60, productId: citaId, holdIdSinConfirmar: numero }
  },
  'cita sin apartado, caben varias': async numero => ({ ...hora(15), duration: 60, productId: citaId, holdIdSinConfirmar: numero }),
  // Un restaurante sin citas a la venta y con UNA mesa (hz:dfe25992:D22): al volver a tocar ya no queda otra, y tiene que ser la suya.
  mesa: async numero => {
    await prisma.product.updateMany({ where: { venueId }, data: { active: false } })
    if (!(await prisma.table.count({ where: { venueId } })))
      await prisma.table.create({ data: { venueId: venueId!, number: '1', capacity: 4, qrCode: `llave-${RUN}` } })
    return { ...hora(15), duration: 60, holdIdSinConfirmar: numero }
  },
  evento: async numero => ({ ...hora(15), duration: 60, productId: eventoId, holdIdSinConfirmar: numero }),
  // La página publicada no manda número en una clase; lo mandará la siguiente.
  clase: async numero => ({ ...(await unaClase()), holdIdSinConfirmar: numero }),
}
const unaClase = async () => {
  const { startsAt, endsAt } = hora(15)
  const sesion = await prisma.classSession.create({
    data: { venueId: venueId!, productId: claseId, startsAt, endsAt, duration: 60, capacity: 10 },
  })
  return { startsAt, endsAt, duration: 60, productId: claseId, classSessionId: sesion.id }
}
const TIPOS = Object.keys(PEDIDOS)
/** Las que se guardan como reserva antes de pagar; la cita nace al pagarse. */
const DE_RESERVA = ['mesa', 'evento', 'clase']
/** Llega el aviso de Stripe de que se pagó. */
const avisoDePago = ({ id, metadata }: Liga) =>
  processStripeConnectWebhookEvent({
    id: `evt_${id}`,
    type: 'checkout.session.completed',
    livemode: false,
    data: { id, metadata, payment_status: 'paid', payment_intent: `pi_${id}` },
  })
/** Los avisos salen sin que nadie los espere. */
const esperar = () => new Promise(listo => setTimeout(listo, 300))

describe('se perdió la respuesta de una reserva que se paga en línea', () => {
  it.each(TIPOS)('%s · vuelve a tocar: la misma reserva y la misma liga', async tipo => {
    const pedido = await PEDIDOS[tipo](miNumero())
    const primera = await reservar(pedido)
    const segunda = await reservar(pedido)
    expect(await foto(primera, segunda)).toEqual(laMisma(primera))
    expect(segunda.body).toEqual(primera.body)
  })

  const UNA_POR_HORARIO = 'cita sin apartado, cabe una por horario'
  it.each(TIPOS.filter(tipo => tipo !== UNA_POR_HORARIO))('%s · los dos envíos a la vez: la misma reserva y la misma liga', async tipo => {
    const pedido = await PEDIDOS[tipo](miNumero())
    const [a, b] = await Promise.all([reservar(pedido), reservar(pedido)])
    expect(await foto(a, b)).toEqual(laMisma(a.status === 201 ? a : b))
  })

  // Sin apartado, cada envío pide el suyo: el segundo puede chocar con ese apartado antes de que exista la cita por pagar.
  it(`${UNA_POR_HORARIO} · los dos envíos a la vez: uno recibe su liga y el otro la misma o un 409, nunca dos`, async () => {
    const pedido = await PEDIDOS[UNA_POR_HORARIO](miNumero())
    const dos = await Promise.all([reservar(pedido), reservar(pedido)])
    const buenas = dos.filter(r => r.status === 201)
    expect(dos.every(r => r.status === 201 || r.status === 409)).toBe(true)
    const una = laMisma(buenas[0])
    expect(await foto(...buenas)).toEqual({ ...una, respuestas: una.respuestas.slice(0, buenas.length) })
  })

  it.each(TIPOS)('%s · el primero ya se guardó y sigue esperando a Stripe: una sola liga que se pueda pagar', async tipo => {
    const pedido = await PEDIDOS[tipo](miNumero())
    let soltar!: () => void
    enStripe.detener = new Promise(listo => (soltar = listo))
    const primera = Promise.resolve(reservar(pedido))
    while (enStripe.llaves.size === 0) await new Promise(listo => setTimeout(listo, 20))
    const segunda = await reservar(pedido)
    soltar()
    expect(await foto(await primera, segunda)).toEqual(laMisma(segunda))
  })

  // La clase no va aquí: la que no pudo abrir su pago se suelta sola (hz:0e9fdf20:D3).
  it.each(TIPOS.filter(tipo => tipo !== 'clase'))(
    '%s · Stripe falló en el primero: el segundo recibe con qué pagar esa misma',
    async tipo => {
      const pedido = await PEDIDOS[tipo](miNumero())
      enStripe.falla = true
      const primera = await reservar(pedido)
      expect(primera.status).toBeGreaterThanOrEqual(500)
      const guardada = await porPagar()
      const segunda = await reservar(pedido)
      expect({ segunda: segunda.status, ...(await foto()) }).toEqual({
        segunda: 201,
        respuestas: [],
        quedaron: guardada,
        ligasAbiertas: [segunda.body.checkoutUrl],
      })
      expect(guardada).toEqual([segunda.body.confirmationCode])
    },
  )

  it('clase sin número (página de antes): dos envíos son dos reservas, como hoy', async () => {
    const pedido = await unaClase()
    const dos = [await reservar(pedido), await reservar(pedido)]
    expect(dos.map(r => r.status)).toEqual([201, 201])
    expect(await porPagar()).toHaveLength(2)
  })
})

const VENCIDA = 'APPOINTMENT_DEPOSIT_EXPIRED'
const SIN_PAGO = 'DEPOSIT_LINK_UNAVAILABLE'
const OCUPADO = 'Este horario ya no está disponible. Por favor elige otro horario.'
/** Rechazada: sin otra reserva y sin otra liga que se pueda pagar. */
const rechazada = async (r: { status: number; body: any }, como: [number, string], abiertas: string[] = []) =>
  expect(await foto(r)).toEqual({ respuestas: [[...como, null]], quedaron: expect.any(Array), ligasAbiertas: abiertas })

describe('lo que pudo pasar entre los dos envíos', () => {
  const laReserva = () => prisma.reservation.findFirstOrThrow({ where: { venueId } })
  const cambiar = (data: object) => prisma.reservation.updateMany({ where: { venueId }, data })
  const vencerPlazo = () => vencerDepositoSinPagar(prisma, { venueId }, MOTIVO_PLAZO_VENCIDO)
  /** El primer envío, con la reserva guardada y su liga por pagar (o sin liga, si Stripe falló). */
  const primerEnvio = async (tipo: string, { sinLiga = false } = {}) => {
    const pedido = await PEDIDOS[tipo](miNumero())
    enStripe.falla = sinLiga
    const primera = await reservar(pedido)
    expect([primera.status, primera.body.checkoutUrl ?? null]).toEqual(sinLiga ? [503, null] : [201, enStripe.ligas[0].url])
    return { pedido, primera }
  }

  const CON_PLAZO = DE_RESERVA.filter(tipo => tipo !== 'clase')

  it.each(DE_RESERVA)('%s · ya la pagó: su reserva confirmada, sin liga y sin otro aviso', async tipo => {
    const { pedido, primera } = await primerEnvio(tipo)
    enStripe.ligas[0].status = 'paid'
    // El aviso de Stripe todavía no llega: la registra este envío.
    const segunda = await reservar(pedido)
    expect([segunda.status, segunda.body]).toEqual([
      201,
      {
        ...primera.body,
        status: 'CONFIRMED',
        depositRequired: false,
        checkoutUrl: null,
        ...(primera.body.cobro ? { cobro: { ...primera.body.cobro, forma: 'EN_LINEA' } } : {}),
      },
    ])
    expect([segunda.body.owesAtVenue, segunda.body.depositAmount]).toEqual([false, primera.body.depositAmount])
    expect((await laReserva()).depositStatus).toBe('PAID')
    await esperar()
    const avisos = mockAvisos.length
    // Llega el aviso, y la clienta toca otra vez.
    await avisoDePago(enStripe.ligas[0])
    const tercera = await reservar(pedido)
    expect([tercera.status, tercera.body]).toEqual([201, segunda.body])
    await esperar()
    expect(mockAvisos).toHaveLength(avisos)
    expect(enStripe.ligas).toHaveLength(1)
  })

  it.each(DE_RESERVA)('%s · ya la pagó y el correo no contesta: su respuesta no lo espera', async tipo => {
    const { pedido } = await primerEnvio(tipo)
    enStripe.ligas[0].status = 'paid'
    let soltar!: () => void
    mockCorreo.detener = new Promise(listo => (soltar = listo))
    const segunda = await Promise.race([reservar(pedido), new Promise<null>(listo => setTimeout(() => listo(null), 4_000))])
    soltar()
    await esperar()
    expect([segunda?.status, segunda?.body.status]).toEqual([201, 'CONFIRMED'])
    expect(mockAvisos).toContain('sendReservationConfirmedEmail')
  })

  // El aviso de Stripe se perdió y ya pasó su plazo: con liga sólo decide Stripe; por reloj, únicamente la que nunca tuvo una.
  describe('pasó su plazo y corre la tarea de cada hora', () => {
    const haceHoras = (h: number) => cambiar({ depositExpiresAt: new Date(Date.now() - h * 3_600_000) })
    const quedo = async () => {
      const { status, depositStatus } = await laReserva()
      return [status, depositStatus]
    }

    it.each(CON_PLAZO)('%s · sí la había pagado: queda confirmada, y su reintento la recibe', async tipo => {
      const { pedido } = await primerEnvio(tipo)
      enStripe.ligas[0].status = 'paid'
      await haceHoras(1)
      await tareaDeCadaHora.reconcileNow()
      expect(await quedo()).toEqual(['CONFIRMED', 'PAID'])
      const segunda = await reservar(pedido)
      expect([segunda.status, segunda.body.status]).toEqual([201, 'CONFIRMED'])
    })

    it.each(CON_PLAZO)('%s · nunca la pagó, o se quedó sin liga: la vence', async tipo => {
      for (const sinLiga of [false, true]) {
        await primerEnvio(tipo, { sinLiga })
        if (!sinLiga) enStripe.ligas[0].status = 'expired'
        await haceHoras(1)
        await tareaDeCadaHora.reconcileNow()
        expect(await quedo()).toEqual(['CANCELLED', 'EXPIRED'])
        await prisma.reservation.deleteMany({ where: { venueId } })
      }
    })

    it('Stripe no contesta, aunque pasen días: sigue por pagar, y en cuanto contesta queda como fue', async () => {
      await primerEnvio('mesa')
      enStripe.ligas[0].status = 'paid'
      enStripe.mudo = true
      await haceHoras(50)
      await tareaDeCadaHora.reconcileNow()
      expect(await quedo()).toEqual(['PENDING', 'PENDING'])
      enStripe.mudo = false
      await tareaDeCadaHora.reconcileNow()
      expect(await quedo()).toEqual(['CONFIRMED', 'PAID'])
    })

    // Codex r2 #1 y r4 #2: la tarea consulta de 100 en 100, y 100 que nunca se resuelven dejaban fuera a la suya para siempre.
    it.each([
      ['más viejas', '0', 48],
      ['más nuevas', 'z', 0],
    ])('hay otras 100 %s que nunca se resuelven: la suya se consulta igual', async (_cuales, prefijo, horas) => {
      await primerEnvio('mesa')
      enStripe.ligas[0].status = 'paid'
      await haceHoras(1)
      const suya = await laReserva()
      await prisma.reservation.createMany({
        data: Array.from({ length: 100 }, (_, i) => ({
          id: `c${prefijo}${String(i).padStart(23, '0')}`,
          venueId: venueId!,
          confirmationCode: `ITEST-${RUN}-${i}`,
          startsAt: suya.startsAt,
          endsAt: suya.endsAt,
          blockedEndsAt: suya.endsAt,
          duration: 60,
          depositStatus: 'PENDING' as const,
          depositAmount: 100,
          createdAt: new Date(Date.now() - horas * 3_600_000),
          depositExpiresAt: new Date(Date.now() - (horas - 1) * 3_600_000),
          checkoutSessionId: `cs_desconocida_${RUN}_${i}`,
        })),
      })
      await tareaDeCadaHora.reconcileNow()
      expect(await prisma.reservation.findUniqueOrThrow({ where: { id: suya.id } })).toMatchObject({
        status: 'CONFIRMED',
        depositStatus: 'PAID',
      })
    })
  })

  it('mesa · la tarea le hace una liga mientras la clienta reintenta: sólo queda abierta la de ella', async () => {
    const { pedido } = await primerEnvio('mesa', { sinLiga: true })
    enStripe.llaves.clear() // el primer envío nunca llegó a Stripe
    await cambiar({ createdAt: new Date(Date.now() - 10 * 60_000) })
    let soltar!: () => void
    enStripe.detener = new Promise(listo => (soltar = listo))
    const tarea = tareaDeCadaHora.reconcileNow()
    while (enStripe.llaves.size === 0) await new Promise(listo => setTimeout(listo, 20))
    const segunda = await reservar(pedido)
    soltar()
    await tarea
    expect(enStripe.ligas).toHaveLength(2)
    expect(await foto(segunda)).toEqual({
      ...laMisma(segunda),
      respuestas: [[201, segunda.body.confirmationCode, segunda.body.checkoutUrl]],
    })
  })

  it.each(DE_RESERVA)('%s · Stripe no dice cómo va su liga: 503 y ninguna otra; al volver, la misma', async tipo => {
    const { pedido, primera } = await primerEnvio(tipo)
    enStripe.mudo = true
    await rechazada(await reservar(pedido), [503, SIN_PAGO], [primera.body.checkoutUrl])
    expect(enStripe.ligas).toHaveLength(1)
    enStripe.mudo = false
    expect((await reservar(pedido)).body).toEqual(primera.body)
  })

  it.each(DE_RESERVA)('%s · se le pasó el tiempo de pagar, en Stripe o ya también aquí: 409 y elige otra vez', async tipo => {
    const { pedido } = await primerEnvio(tipo)
    enStripe.ligas[0].status = 'expired'
    await rechazada(await reservar(pedido), [409, VENCIDA])
    await vencerPlazo()
    await rechazada(await reservar(pedido), [409, VENCIDA])
  })

  it.each(DE_RESERVA)('%s · la canceló desde su liga, o no asistió: 409', async tipo => {
    const { pedido, primera } = await primerEnvio(tipo)
    const cancelar = await request(app)
      .post(`/api/v1/public/venues/${slug}/reservations/${primera.body.cancelSecret}/cancel`)
      .set('cf-connecting-ip', visitante())
      .send({})
    expect(cancelar.status).toBe(200)
    expect((await reservar(pedido)).body.message).toBe(OCUPADO)
    await cambiar({ status: 'NO_SHOW', cancelledAt: null, cancelledBy: null })
    expect((await reservar(pedido)).body.message).toBe(OCUPADO)
  })

  it.each(DE_RESERVA)(
    '%s · el dueño cambió el precio y luego dejó de pedir anticipo: la misma liga, con lo del primer toque',
    async tipo => {
      const { pedido, primera } = await primerEnvio(tipo)
      const visto = { ...pedido, aPagarHoyEsperado: Number(primera.body.depositAmount) }
      await prisma.reservationSettings.update({ where: { venueId }, data: { depositFixedAmount: 300 } })
      await prisma.product.updateMany({ where: { venueId }, data: { price: 500 } })
      expect((await reservar(visto)).body).toEqual(primera.body)
      // Volvió a cotizar y ya vio el precio nuevo: esa liga cobra otra cosa.
      await rechazada(await reservar({ ...pedido, aPagarHoyEsperado: 300 }), [409, OCUPADO], [primera.body.checkoutUrl])
      await prisma.reservationSettings.update({ where: { venueId }, data: { depositMode: 'none', depositFixedAmount: null } })
      expect((await reservar(visto)).body).toEqual(primera.body)
    },
  )

  it.each(DE_RESERVA)('%s · corrigió su nombre y su teléfono: la misma, con los datos del primero', async tipo => {
    const { pedido, primera } = await primerEnvio(tipo)
    expect((await reservar({ ...pedido, guestName: 'Ana María', guestPhone: '5511111111' })).body).toEqual(primera.body)
    expect((await laReserva()).guestName).toBe('Ana')
  })

  it.each(DE_RESERVA)('%s · pidió otra cosa: 409 y no se le da una liga que cobra lo de antes', async tipo => {
    const { pedido, primera } = await primerEnvio(tipo)
    await rechazada(await reservar({ ...pedido, partySize: 2 }), [409, OCUPADO], [primera.body.checkoutUrl])
    expect((await reservar(pedido)).body).toEqual(primera.body)
  })

  it.each(DE_RESERVA)('%s · RECEPCIÓN la confirmó o ya registró su llegada, y sigue por pagar: la misma liga', async tipo => {
    const { pedido, primera } = await primerEnvio(tipo)
    for (const status of ['CONFIRMED', 'CHECKED_IN']) {
      await cambiar({ status })
      expect((await reservar(pedido)).body).toEqual({ ...primera.body, status })
    }
  })

  it.each(DE_RESERVA)('%s · ya llegó y su anticipo venció sin pagar: la misma, sin esa liga', async tipo => {
    const { pedido, primera } = await primerEnvio(tipo)
    await cambiar({ status: 'CHECKED_IN' })
    expect(await vencerPlazo()).toEqual({ canceladas: 0, soloSuDeposito: 1 })
    const segunda = await reservar(pedido)
    expect([segunda.status, segunda.body]).toEqual([
      201,
      {
        ...primera.body,
        status: 'CHECKED_IN',
        depositRequired: false,
        depositAmount: null,
        checkoutUrl: null,
        owesAtVenue: false,
        ...(primera.body.cobro ? { cobro: { ...primera.body.cobro, forma: 'SIN_COBRO' } } : {}),
      },
    ])
  })

  it.each(DE_RESERVA)('%s · el plazo venció mientras Stripe hacía la liga: 409 y nada que pagar', async tipo => {
    const pedido = await PEDIDOS[tipo](miNumero())
    let soltar!: () => void
    enStripe.detener = new Promise(listo => (soltar = listo))
    const primera = Promise.resolve(reservar(pedido))
    while (enStripe.llaves.size === 0) await new Promise(listo => setTimeout(listo, 20))
    await vencerPlazo()
    soltar()
    const r = await primera
    for (let i = 0; i < 40 && ligasAbiertas().length > 0; i++) await new Promise(listo => setTimeout(listo, 50))
    await rechazada(r, [409, VENCIDA])
  })

  // La clase no: la que no pudo abrir su pago se suelta sola.
  it.each(CON_PLAZO)('%s · sin liga y Stripe sigue sin contestar: 503 las dos veces, y se puede volver a intentar', async tipo => {
    const { pedido } = await primerEnvio(tipo, { sinLiga: true })
    enStripe.falla = true
    await rechazada(await reservar(pedido), [503, SIN_PAGO])
    expect(await porPagar()).toHaveLength(1)
    expect((await reservar(pedido)).status).toBe(201)
  })

  it.each(CON_PLAZO)('%s · sin liga y le quedan menos de 30 min: 409, Stripe no haría otra', async tipo => {
    const { pedido } = await primerEnvio(tipo, { sinLiga: true })
    await cambiar({ depositExpiresAt: new Date(Date.now() + 29 * 60_000) })
    await rechazada(await reservar(pedido), [409, VENCIDA])
  })

  it.each(CON_PLAZO)('%s · sin liga: si dejó de pedir anticipo la pide igual; si ya no cobra en línea, 409', async tipo => {
    const { pedido } = await primerEnvio(tipo, { sinLiga: true })
    await prisma.reservationSettings.update({ where: { venueId }, data: { depositMode: 'none', depositFixedAmount: null } })
    await prisma.ecommerceMerchant.updateMany({ where: { venueId }, data: { chargesEnabled: false } })
    await rechazada(await reservar(pedido), [409, OCUPADO])
    await prisma.ecommerceMerchant.updateMany({ where: { venueId }, data: { chargesEnabled: true } })
    const segunda = await reservar(pedido)
    expect([segunda.status, segunda.body.checkoutUrl]).toEqual([201, enStripe.ligas[0].url])
  })

  it.each(CON_PLAZO)('%s · otra hora, o RECEPCIÓN la movió: 409', async tipo => {
    const { pedido, primera } = await primerEnvio(tipo)
    const abierta = [primera.body.checkoutUrl]
    await rechazada(await reservar({ ...pedido, ...hora(18) }), [409, OCUPADO], abierta)
    await cambiar({ startsAt: hora(18).startsAt, endsAt: hora(18).endsAt })
    await rechazada(await reservar(pedido), [409, OCUPADO], abierta)
  })

  it('mesa · Stripe tarda más de 10 s: 503 antes de que la página se rinda, y la liga que nace tarde se vence', async () => {
    const pedido = await PEDIDOS.mesa(miNumero())
    let soltar!: () => void
    enStripe.detener = new Promise(listo => (soltar = listo))
    const desde = Date.now()
    const primera = await reservar(pedido)
    expect([primera.status, primera.body.code]).toEqual([503, SIN_PAGO])
    expect(Date.now() - desde).toBeLessThan(15_000)
    const segunda = await reservar(pedido)
    soltar()
    await esperar()
    expect(enStripe.ligas).toHaveLength(2)
    expect(await foto(segunda)).toEqual({ ...laMisma(segunda), respuestas: [laMisma(segunda).respuestas[0]] })
  }, 30_000)

  it('mesa · el aviso de que venció la liga que perdió no toca su reserva', async () => {
    const { pedido, primera } = await primerEnvio('mesa', { sinLiga: true })
    expect(primera.status).toBe(503)
    const dos = await Promise.all([reservar(pedido), reservar(pedido)])
    const buena = await foto(...dos)
    expect(buena).toEqual(laMisma(dos[0]))
    for (const { id, metadata } of enStripe.ligas.filter(l => l.status === 'expired')) {
      await processStripeConnectWebhookEvent({
        id: `evt_${id}`,
        type: 'checkout.session.expired',
        livemode: false,
        data: { id, metadata },
      })
    }
    expect(await foto(...dos)).toEqual(buena)
    expect((await laReserva()).depositStatus).toBe('PENDING')
  })

  it('evento · otro producto, un extra o una profesionista que no pidió: 409', async () => {
    const { pedido, primera } = await primerEnvio('evento')
    const abierta = [primera.body.checkoutUrl]
    const otra = { ...pedido, productId: undefined, productIds: [eventoId, citaId] }
    await rechazada(await reservar(otra), [409, OCUPADO], abierta)
    const conExtra = { ...pedido, modifierSelections: [{ productId: eventoId, modifierId: miNumero(), quantity: 1 }] }
    await rechazada(await reservar(conExtra), [409, OCUPADO], abierta)
    await rechazada(await reservar({ ...pedido, staffId: miNumero() }), [409, OCUPADO], abierta)
  })
})

// hz:ea4f509b:D7: la cita que se paga en línea nace al pagarse; antes sólo existe su cita por pagar, con el número como id.
describe('una cita: lo que pudo pasar entre los dos envíos', () => {
  const laCita = () => prisma.reservationCheckout.findFirstOrThrow({ where: { venueId } })
  const primerEnvio = async ({ sinLiga = false, ...mas }: { sinLiga?: boolean; staffId?: string } = {}) => {
    const numero = miNumero()
    const pedido = { ...(await PEDIDOS['cita con su apartado'](numero)), ...mas }
    enStripe.falla = sinLiga
    const primera = await reservar(pedido)
    expect([primera.status, primera.body.checkoutUrl ?? null]).toEqual(sinLiga ? [503, null] : [201, enStripe.ligas[0].url])
    expect((await laCita()).id).toBe(numero)
    return { numero, pedido, primera, abierta: sinLiga ? [] : [primera.body.checkoutUrl] }
  }

  it('ya la pagó y el aviso no ha llegado: 503 y aquí no se crea; al llegar, su cita confirmada sin otro aviso', async () => {
    const { pedido, primera } = await primerEnvio()
    enStripe.ligas[0].status = 'paid'
    await rechazada(await reservar(pedido), [503, SIN_PAGO])
    expect(await prisma.reservation.count({ where: { venueId } })).toBe(0)
    await avisoDePago(enStripe.ligas[0])
    await esperar()
    const avisos = mockAvisos.length
    const tercera = await reservar(pedido)
    expect([tercera.status, tercera.body]).toEqual([
      201,
      { ...primera.body, status: 'CONFIRMED', depositRequired: false, checkoutUrl: null },
    ])
    expect([tercera.body.owesAtVenue, tercera.body.depositAmount, tercera.body.cobro.forma]).toEqual([
      false,
      primera.body.depositAmount,
      'EN_LINEA',
    ])
    await esperar()
    expect(mockAvisos).toHaveLength(avisos)
    expect(await prisma.reservation.count({ where: { venueId } })).toBe(1)
  })

  it('Stripe no dice cómo va su liga: 503 y ninguna otra; al volver, la misma', async () => {
    const { pedido, primera, abierta } = await primerEnvio()
    enStripe.mudo = true
    await rechazada(await reservar(pedido), [503, SIN_PAGO], abierta)
    enStripe.mudo = false
    expect((await reservar(pedido)).body).toEqual(primera.body)
    expect(enStripe.ligas).toHaveLength(1)
  })

  it('se le pasó el tiempo de pagar, en Stripe o ya también aquí: 409 y elige otra vez', async () => {
    const { numero, pedido } = await primerEnvio()
    enStripe.ligas[0].status = 'expired'
    await rechazada(await reservar(pedido), [409, VENCIDA])
    expect(await vencerCitaPorPagar(numero, { checkoutSessionId: enStripe.ligas[0].id })).toBe(true)
    await rechazada(await reservar(pedido), [409, VENCIDA])
  })

  it('la canceló desde su liga: 409', async () => {
    const { pedido, primera } = await primerEnvio()
    const cancelar = await request(app)
      .post(`/api/v1/public/venues/${slug}/reservations/${primera.body.cancelSecret}/cancel`)
      .set('cf-connecting-ip', visitante())
      .send({})
    expect(cancelar.status).toBe(200)
    await rechazada(await reservar(pedido), [409, OCUPADO])
  })

  it('el dueño cambió el precio, o corrigió su nombre: la misma liga; si ya vio el precio nuevo, 409', async () => {
    const { pedido, primera, abierta } = await primerEnvio()
    await prisma.product.updateMany({ where: { venueId }, data: { price: 500 } })
    expect((await reservar({ ...pedido, aPagarHoyEsperado: 400, guestName: 'Ana María' })).body).toEqual(primera.body)
    await rechazada(await reservar({ ...pedido, aPagarHoyEsperado: 500 }), [409, OCUPADO], abierta)
  })

  it('dos servicios, uno se paga en la cita: si ya vio otro saldo, 409; con el que vio al reservar, la misma liga', async () => {
    await prisma.product.update({ where: { id: masajeId }, data: { price: 250 } })
    const visto = { aPagarHoyEsperado: 400, aPagarEnLaCitaEsperado: 250 }
    const { startsAt } = hora(15)
    const pedido = {
      startsAt,
      endsAt: new Date(Date.parse(startsAt) + 7_200_000).toISOString(),
      duration: 120,
      productId: citaId,
      productIds: [citaId, masajeId],
      holdIdSinConfirmar: miNumero(),
    }
    const primera = await reservar({ ...pedido, ...visto })
    expect([primera.status, primera.body.cobro]).toEqual([201, expect.objectContaining({ aPagarHoy: 400, aPagarEnLaCita: 250 })])
    await prisma.product.update({ where: { id: masajeId }, data: { price: 300 } })
    await rechazada(await reservar({ ...pedido, ...visto, aPagarEnLaCitaEsperado: 300 }), [409, OCUPADO], [primera.body.checkoutUrl])
    expect((await reservar({ ...pedido, ...visto })).body).toEqual(primera.body)
  })

  it('pidió otra cosa u otra hora: 409', async () => {
    const { pedido, abierta } = await primerEnvio()
    const extra = { productId: citaId, modifierId: miNumero(), quantity: 1 }
    for (const otra of [{ partySize: 2 }, { productId: eventoId }, { staffId: miNumero() }, { modifierSelections: [extra] }, hora(18)])
      await rechazada(await reservar({ ...pedido, ...otra }), [409, OCUPADO], abierta)
  })

  it('entró a su cuenta y ahora quiere usar un paquete: 409, y su liga sigue', async () => {
    const { pedido, abierta } = await primerEnvio()
    const cuenta = { email: `cuenta-${RUN}@ejemplo.mx`, password: 'una-clave-de-prueba' }
    const { id } = await prisma.customer.create({
      data: { venueId: venueId!, email: cuenta.email, password: await bcrypt.hash(cuenta.password, 4), firstName: 'Ana', active: true },
    })
    try {
      const entrar = await request(app)
        .post(`/api/v1/public/venues/${slug}/customer/login`)
        .set('cf-connecting-ip', visitante())
        .send(cuenta)
      const conPaquete = reservar({ ...pedido, creditItemBalanceId: miNumero() }).set('Authorization', `Bearer ${entrar.body.token}`)
      await rechazada(await conPaquete, [409, OCUPADO], abierta)
    } finally {
      await prisma.customer.delete({ where: { id } })
    }
  })

  it('sin liga: si Stripe sigue sin contestar, 503; con menos de 30 min o sin cobro en línea, 409; si no, la suya', async () => {
    const { pedido } = await primerEnvio({ sinLiga: true })
    enStripe.falla = true
    await rechazada(await reservar(pedido), [503, SIN_PAGO])
    await prisma.ecommerceMerchant.updateMany({ where: { venueId }, data: { chargesEnabled: false } })
    await rechazada(await reservar(pedido), [409, OCUPADO])
    await prisma.ecommerceMerchant.updateMany({ where: { venueId }, data: { chargesEnabled: true } })
    const { expiresAt } = await laCita()
    await prisma.reservationCheckout.updateMany({ where: { venueId }, data: { expiresAt: new Date(Date.now() + 29 * 60_000) } })
    await rechazada(await reservar(pedido), [409, VENCIDA])
    await prisma.reservationCheckout.updateMany({ where: { venueId }, data: { expiresAt } })
    const segunda = await reservar(pedido)
    expect([segunda.status, segunda.body.checkoutUrl]).toEqual([201, enStripe.ligas[0].url])
    expect((await laCita()).checkoutSessionId).toBe(enStripe.ligas[0].id)
  })

  it('el aviso de que venció la liga que perdió no toca su cita', async () => {
    const { pedido } = await primerEnvio({ sinLiga: true })
    const dos = await Promise.all([reservar(pedido), reservar(pedido)])
    const buena = await foto(...dos)
    expect(buena).toEqual(laMisma(dos[0]))
    for (const { id, metadata } of enStripe.ligas.filter(l => l.status === 'expired'))
      await processStripeConnectWebhookEvent({ id: `evt_${id}`, type: 'checkout.session.expired', livemode: false, data: { id, metadata } })
    expect(await foto(...dos)).toEqual(buena)
  })

  it('negocio con personal y ella no eligió profesionista: la que le tocó no la hace otra', async () => {
    const todoElDia = Object.fromEntries(
      ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'].map(dia => [
        dia,
        { enabled: true, ranges: [{ open: '00:00', close: '23:59' }] },
      ]),
    )
    const lupe = await prisma.staff.create({ data: { email: `lupe-${RUN}@example.test`, firstName: 'Lupe', lastName: 'QA', active: true } })
    try {
      const { id: staffVenueId } = await prisma.staffVenue.create({
        data: { staffId: lupe.id, venueId: venueId!, role: 'MANAGER', active: true },
      })
      await prisma.productStaff.create({ data: { venueId: venueId!, productId: citaId, staffVenueId } })
      await prisma.staffSchedule.create({ data: { venueId: venueId!, staffVenueId, weekly: todoElDia } })
      await prisma.reservationSettings.update({ where: { venueId }, data: { capacityMode: 'per_staff', operatingHours: todoElDia } })
      const { pedido, primera } = await primerEnvio()
      expect((await laCita()).bloqueAceptado).toMatchObject({ assignedStaffId: lupe.id })
      expect((await reservar(pedido)).body).toEqual(primera.body)
    } finally {
      await prisma.reservationSettings.update({ where: { venueId }, data: { capacityMode: 'pacing', operatingHours: Prisma.DbNull } })
      await prisma.reservationCheckout.deleteMany({ where: { venueId } })
      await prisma.slotHold.deleteMany({ where: { venueId } })
      await prisma.staffVenue.deleteMany({ where: { staffId: lupe.id } })
      await prisma.staff.delete({ where: { id: lupe.id } })
    }
  })

  it('un número que ya es de otro negocio: 409 y nada queda; uno sin la forma de los nuestros: reserva como hoy', async () => {
    const otro = await prisma.venue.create({
      data: { name: `${slug}-otro`, slug: `${slug}-otro`, organizationId: orgId!, timezone: 'UTC' },
    })
    try {
      const numero = miNumero()
      await prisma.reservationCheckout.create({
        data: {
          id: numero,
          venueId: otro.id,
          reservationId: miNumero(),
          confirmationCode: 'OTRO01',
          cancelSecret: miNumero(),
          solicitud: {},
          bloqueAceptado: {},
          depositAmount: 100,
          ecommerceMerchantId: 'otro-comercio',
          expiresAt: new Date(Date.now() + 3_600_000),
        },
      })
      const ajeno = await reservar({ ...hora(15), duration: 60, productId: citaId, holdIdSinConfirmar: numero })
      expect([ajeno.status, ajeno.body.confirmationCode, await porPagar(), enStripe.ligas]).toEqual([409, undefined, [], []])
      expect(await prisma.slotHold.count({ where: { venueId } })).toBe(0)

      const raro = { ...hora(15), duration: 60, productId: citaId, holdIdSinConfirmar: 'numero-raro' }
      expect((await reservar(raro)).status).toBe(201)
      expect((await laCita()).id).toMatch(/^c[a-z0-9]{24}$/)
    } finally {
      await prisma.venue.delete({ where: { id: otro.id } })
    }
  })
})

describe('una clase: lo que pudo pasar entre los dos envíos', () => {
  it('Stripe falló: se suelta su lugar y su número queda libre; vuelve a tocar y es otra reserva', async () => {
    const pedido = await PEDIDOS.clase(miNumero())
    enStripe.falla = true
    const primera = await reservar(pedido)
    expect([primera.status, primera.body.code]).toEqual([400, 'CLASS_PAYMENT_UNAVAILABLE'])
    expect(await porPagar()).toEqual([])
    const segunda = await reservar(pedido)
    expect(await foto(segunda)).toEqual({ ...laMisma(segunda), respuestas: [laMisma(segunda).respuestas[0]] })
  })

  it('el primero sigue esperando a Stripe y al segundo le falla: se suelta, y al primero no se le da nada que pagar', async () => {
    const pedido = await PEDIDOS.clase(miNumero())
    let soltar!: () => void
    enStripe.detener = new Promise(listo => (soltar = listo))
    const primera = Promise.resolve(reservar(pedido))
    while (enStripe.llaves.size === 0) await new Promise(listo => setTimeout(listo, 20))
    enStripe.falla = true
    const segunda = await reservar(pedido)
    expect([segunda.status, segunda.body.code]).toEqual([400, 'CLASS_PAYMENT_UNAVAILABLE'])
    soltar()
    const r = await primera
    await esperar()
    await rechazada(r, [409, VENCIDA])
    expect(await porPagar()).toEqual([])
  })

  it('el estudio le movió la hora: la misma, con su hora nueva', async () => {
    const pedido = (await PEDIDOS.clase(miNumero())) as { startsAt: string; classSessionId: string }
    const primera = await reservar({ ...pedido, expectedStartsAt: pedido.startsAt })
    await prisma.classSession.update({ where: { id: pedido.classSessionId }, data: hora(18) })
    await prisma.reservation.updateMany({ where: { venueId }, data: hora(18) })
    const segunda = await reservar({ ...pedido, expectedStartsAt: pedido.startsAt })
    expect([segunda.status, segunda.body]).toEqual([201, { ...primera.body, ...hora(18) }])
  })

  it('otra clase, otros lugares, o una cita con ese número: 409', async () => {
    const pedido = await PEDIDOS.clase(miNumero())
    const primera = await reservar(pedido)
    const { classSessionId } = await unaClase()
    for (const otra of [{ classSessionId }, { spotIds: ['A1'] }, { classSessionId: undefined, productId: citaId }])
      await rechazada(await reservar({ ...pedido, ...otra }), [409, OCUPADO], [primera.body.checkoutUrl])
  })

  it.each([
    ['gratis', () => prisma.product.updateMany({ where: { venueId }, data: { price: 0 } })],
    ['se paga en el estudio', () => prisma.ecommerceMerchant.updateMany({ where: { venueId }, data: { chargesEnabled: false } })],
  ])('%s: la misma respuesta, sin otra reserva ni otro aviso', async (_como, preparar) => {
    await preparar()
    const pedido = await PEDIDOS.clase(miNumero())
    const primera = await reservar(pedido)
    expect([primera.status, primera.body.status, primera.body.checkoutUrl]).toEqual([201, 'CONFIRMED', null])
    await esperar()
    const avisos = mockAvisos.length
    const segunda = await reservar(pedido)
    expect([segunda.status, segunda.body]).toEqual([201, primera.body])
    await esperar()
    expect(mockAvisos).toHaveLength(avisos)
    expect(await porPagar()).toHaveLength(1)
  })
})

// Rumbo A del founder (26-dic): la página no adivina ni recuerda la dirección de pago; se la pide al SERVIDOR con la clave de su reserva.
// Codex r6 #1: el horario se quedó abierto en el celular y la clase acabó antes del primer toque.
it('clase que ya terminó: no se aparta ni se cobra, aunque el negocio no pida anticipación', async () => {
  const pedido = await PEDIDOS.clase(miNumero())
  await prisma.classSession.updateMany({
    where: { venueId },
    data: { startsAt: new Date(Date.now() - 900_000), endsAt: new Date(Date.now() - 1000) },
  })
  const { status, body } = await reservar(pedido)
  expect([status, body.message]).toEqual([400, 'Esta sesión de clase ya no acepta reservaciones'])
  expect([await prisma.reservation.count({ where: { venueId } }), enStripe.ligas]).toEqual([0, []])
})

describe('«Pagar» en «Tu Reservación» de una reservada en línea', () => {
  const NO_SE_PAGA = expect.objectContaining({ ok: false })
  const ruta = (secreto: string) => `/api/v1/public/venues/${slug}/reservations/${secreto}`
  const ficha = async (secreto: string) => (await request(app).get(ruta(secreto)).set('cf-connecting-ip', visitante())).body.depositPayable
  const pagar = async (secreto: string) => {
    const r = await request(app)
      .post(`${ruta(secreto)}/deposit/checkout`)
      .set('cf-connecting-ip', visitante())
      .send({ cancelUrl: `http://localhost:5174/${slug}?avq_ref=otra` })
    return [r.status, r.status === 200 ? r.body : r.body.code]
  }
  const reservada = async (tipo: string) => {
    const numero = miNumero()
    const pedido = await PEDIDOS[tipo](numero)
    const { body, status } = await reservar(pedido)
    expect([status, body.checkoutUrl]).toEqual([201, enStripe.ligas[0].url])
    return { numero, pedido, secreto: body.cancelSecret as string }
  }
  const soloUna = () => expect(enStripe.ligas).toHaveLength(1)

  it.each(TIPOS)('%s · su misma página de pago, con la marca de su envío; nunca se hace otra', async tipo => {
    const { numero, secreto } = await reservada(tipo)
    expect(await ficha(secreto)).toEqual({ ok: true, motivo: null })
    expect(await pagar(secreto)).toEqual([200, { checkoutUrl: enStripe.ligas[0].url, envio: numero.slice(-10) }])
    soloUna()
  })

  it.each(TIPOS)('%s · ya la pagó y el aviso no ha llegado: se le dice que ya está pagada', async tipo => {
    const { secreto } = await reservada(tipo)
    enStripe.ligas[0].status = 'paid'
    expect(await pagar(secreto)).toEqual([200, { paid: true }])
    await avisoDePago(enStripe.ligas[0])
    expect(await ficha(secreto)).toEqual(NO_SE_PAGA)
    expect(await pagar(secreto)).toEqual([409, 'DEPOSIT_NOT_PAYABLE'])
  })

  it.each(TIPOS)('%s · Stripe no dice cómo va: 503, y al volver la misma', async tipo => {
    const { secreto } = await reservada(tipo)
    enStripe.mudo = true
    expect(await pagar(secreto)).toEqual([503, 'DEPOSIT_LINK_UNAVAILABLE'])
    enStripe.mudo = false
    expect((await pagar(secreto))[0]).toBe(200)
    soloUna()
  })

  it.each(TIPOS)('%s · se le pasó el tiempo, o la canceló: ya no se paga', async tipo => {
    const { secreto } = await reservada(tipo)
    enStripe.ligas[0].status = 'expired'
    expect(await pagar(secreto)).toEqual([409, 'DEPOSIT_NOT_PAYABLE'])
    enStripe.ligas[0].status = 'open'
    const cancelar = await request(app)
      .post(`${ruta(secreto)}/cancel`)
      .set('cf-connecting-ip', visitante())
      .send({})
    expect(cancelar.status).toBe(200)
    expect(await ficha(secreto)).toEqual(NO_SE_PAGA)
    expect(await pagar(secreto)).toEqual([409, 'DEPOSIT_NOT_PAYABLE'])
    soloUna()
  })

  const yaTermino = async () => {
    await prisma.reservation.updateMany({ where: { venueId }, data: { endsAt: new Date(Date.now() - 1000) } })
    await prisma.$executeRaw`UPDATE "ReservationCheckout" SET "bloqueAceptado" = jsonb_set("bloqueAceptado", '{finalEndsAt}', to_jsonb(${new Date(Date.now() - 1000).toISOString()}::text)) WHERE "venueId" = ${venueId}`
  }

  // Codex r4 #1 y r5 #1: Stripe todavía la cobraría, y el negocio ya no puede cumplirla. Ni en su ficha ni volviendo a tocar «Reservar».
  it.each(TIPOS)('%s · ya terminó y su página de pago sigue abierta: ya no se paga', async tipo => {
    const { secreto, pedido } = await reservada(tipo)
    await yaTermino()
    expect(await ficha(secreto)).toEqual(NO_SE_PAGA)
    expect(await pagar(secreto)).toEqual([409, 'DEPOSIT_NOT_PAYABLE'])
    await rechazada(await reservar(pedido), [409, VENCIDA], [enStripe.ligas[0].url])
    soloUna()
  })

  it.each(DE_RESERVA)('%s · ya terminó, pero la había pagado y el aviso no llegó: volver a tocar la reconoce', async tipo => {
    const { pedido } = await reservada(tipo)
    enStripe.ligas[0].status = 'paid'
    await yaTermino()
    const { status, body } = await reservar(pedido)
    const { depositStatus } = await prisma.reservation.findFirstOrThrow({ where: { venueId } })
    expect([status, body.checkoutUrl ?? null, depositStatus]).toEqual([201, null, 'PAID'])
  })

  it('mesa que se quedó sin página de pago y ya terminó: volver a tocar no hace una', async () => {
    enStripe.falla = true
    const pedido = await PEDIDOS.mesa(miNumero())
    await reservar(pedido)
    enStripe.falla = false
    await yaTermino()
    await rechazada(await reservar(pedido), [409, VENCIDA])
    expect(enStripe.ligas).toHaveLength(0)
  })

  // Codex r4 #6: sin número, la llave es otra; su final no es la marca con que regresa.
  it('mesa reservada sin número (la página de antes): se paga, y sin marca', async () => {
    const { body } = await reservar(await PEDIDOS.mesa(undefined as unknown as string))
    expect(await pagar(body.cancelSecret)).toEqual([200, { checkoutUrl: enStripe.ligas[0].url, envio: null }])
  })

  // hz:0f02ba7c:D7: con RECEPCIÓN de por medio ya no se paga desde su liga.
  it.each(DE_RESERVA)('%s · RECEPCIÓN la confirmó o registró su llegada: no se ofrece', async tipo => {
    const { secreto } = await reservada(tipo)
    for (const status of ['CONFIRMED', 'CHECKED_IN'] as const) {
      await prisma.reservation.updateMany({ where: { venueId }, data: { status } })
      expect(await ficha(secreto)).toEqual(NO_SE_PAGA)
      expect(await pagar(secreto)).toEqual([409, 'DEPOSIT_NOT_PAYABLE'])
    }
  })

  it('mesa sin página de pago (Stripe falló): no se ofrece y no se hace una aquí', async () => {
    enStripe.falla = true
    await reservar(await PEDIDOS.mesa(miNumero()))
    const { cancelSecret } = await prisma.reservation.findFirstOrThrow({ where: { venueId } })
    expect(await ficha(cancelSecret)).toEqual(NO_SE_PAGA)
    expect(await pagar(cancelSecret)).toEqual([409, 'DEPOSIT_NOT_PAYABLE'])
    expect(enStripe.ligas).toHaveLength(0)
  })
})
