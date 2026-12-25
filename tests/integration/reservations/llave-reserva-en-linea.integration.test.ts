/**
 * hz:0f02ba7c:D5: la reserva que se paga en línea y se quedó sin respuesta. La clienta vuelve a tocar con el MISMO número y debe recibir
 * la MISMA reserva y la MISMA liga: nunca dos reservas por pagar de un solo intento.
 *
 * PENDIENTE: el arreglo todavía no existe. `it.failing` pasa mientras la prueba falle y se pone rojo cuando deje de fallar: al construirlo,
 * se cambia por `it`. Stripe va simulado con sus reglas de la llave repetida; la base es real.
 */
import request from 'supertest'
import app from '@/app'
import prisma from '@/utils/prismaClient'

type Liga = { id: string; url: string; status: 'open' | 'expired' }
/** Lo que contesta Stripe: la misma llave da la misma sesión sólo con los MISMOS parámetros; con otros, o todavía en vuelo, es un error. */
const enStripe = {
  ligas: [] as Liga[],
  llaves: new Map<string, { parametros: string; liga?: Liga }>(),
  /** La siguiente petición espera a que la prueba la suelte. */
  detener: null as Promise<void> | null,
  /** La siguiente petición falla. */
  falla: false,
}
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
    nueva.liga = { id, url: `https://checkout.stripe.test/${id}`, status: 'open' }
    enStripe.ligas.push(nueva.liga)
    return nueva.liga
  }),
  getPaymentStatus: jest.fn(async (_comercio: unknown, id: string) => {
    const liga = enStripe.ligas.find(l => l.id === id)!
    return { status: liga.status === 'open' ? 'PENDING' : 'EXPIRED', url: liga.status === 'open' ? liga.url : null }
  }),
  expireAuthorizationCheckout: jest.fn(async (_comercio: unknown, id: string) => {
    enStripe.ligas.find(l => l.id === id)!.status = 'expired'
  }),
}
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => provider }))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: new Proxy({}, { get: () => jest.fn(async () => true) }) }))
jest.mock(
  '@/services/whatsapp.service',
  () => new Proxy({ __esModule: true }, { get: (o: any, k) => o[k] ?? jest.fn(async () => undefined) }),
)
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn().mockResolvedValue(undefined),
}))

const RUN = Date.now()
const slug = `itest-llave-${RUN}`
let orgId: string | undefined
let venueId: string | undefined
let citaId: string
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
/** Lo que recibió la clienta y lo que quedó guardado, en una sola foto: se compara completa para que la falla diga todo. */
const foto = async (...respuestas: Array<{ status: number; body: any }>) => ({
  respuestas: respuestas.map(r => [r.status, r.body.confirmationCode ?? r.body.code ?? r.body.message, r.body.checkoutUrl ?? null]),
  quedaron: await porPagar(),
  ligasAbiertas: enStripe.ligas.filter(l => l.status === 'open').map(l => l.url),
})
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
  eventoId = await producto('CATA', 'EVENT', 'inherit')
  claseId = await producto('YOGA', 'CLASS', 'required')
})
afterEach(async () => {
  enStripe.ligas = []
  enStripe.llaves.clear()
  enStripe.detener = null
  enStripe.falla = false
  if (!venueId) return
  await prisma.reservationCheckout.deleteMany({ where: { venueId } })
  await prisma.reservation.deleteMany({ where: { venueId } })
  await prisma.slotHold.deleteMany({ where: { venueId } })
  await prisma.classSession.deleteMany({ where: { venueId } })
  await conLugares(5)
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
  mesa: async numero => ({ ...hora(15), duration: 60, holdIdSinConfirmar: numero }),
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

describe('se perdió la respuesta de una reserva que se paga en línea', () => {
  it.failing.each(TIPOS)('%s · vuelve a tocar: la misma reserva y la misma liga', async tipo => {
    const pedido = await PEDIDOS[tipo](miNumero())
    const primera = await reservar(pedido)
    const segunda = await reservar(pedido)
    expect(await foto(primera, segunda)).toEqual(laMisma(primera))
    expect(segunda.body).toEqual(primera.body)
  })

  it.failing.each(TIPOS)('%s · los dos envíos a la vez: la misma reserva y la misma liga', async tipo => {
    const pedido = await PEDIDOS[tipo](miNumero())
    const [a, b] = await Promise.all([reservar(pedido), reservar(pedido)])
    expect(await foto(a, b)).toEqual(laMisma(a.status === 201 ? a : b))
  })

  it.failing.each(TIPOS)('%s · el primero ya se guardó y sigue esperando a Stripe: una sola liga que se pueda pagar', async tipo => {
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
  it.failing.each(TIPOS.filter(tipo => tipo !== 'clase'))(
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
