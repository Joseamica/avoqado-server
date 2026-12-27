/** hz:39ee10e9:D9 · `cancel_reservation`: qué clases regresan a su paquete, qué pasa con lo que pagó y por dónde se le avisa. */
const stripe = {
  refund: jest.fn(),
  listRefunds: jest.fn(),
  getRefund: jest.fn(),
  listAccountRefunds: jest.fn(async () => []),
  expireAuthorizationCheckout: jest.fn(),
}
jest.mock('@/services/payments/provider-registry', () => ({ __esModule: true, getProvider: () => stripe }))
jest.mock('@/communication/rabbitmq/gcal-push-consumer', () => ({
  __esModule: true,
  publishPushNotification: jest.fn(async () => undefined),
}))
// Ningún correo ni WhatsApp de verdad: aquí se comprueba por dónde se le avisó.
const correo = jest.fn(async (..._a: unknown[]) => true)
const whats = jest.fn(async (..._a: unknown[]) => true)
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_t, que) => (que === 'then' ? undefined : (a: string) => correo(que, a)) }),
}))
jest.mock('@/services/whatsapp.service', () => ({
  ...jest.requireActual('@/services/whatsapp.service'),
  sendReservationCancelledWhatsApp: (a: string) => whats(a),
}))

import type { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import { registerReservationTools } from '@/mcp/tools/reservations'
import { applySalePosting } from '@/services/inventory/inventoryPosting.service'
import { redeemPointsToOrder } from '@/services/mobile/loyalty.mobile.service'
import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'
import prisma from '@/utils/prismaClient'
import { type Caso, comprobarQueSeDetiene, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { checkInReservationAndOpenOrder, deshacerLlegada } from '@/services/reservation/checkIn.service'
import { categoria } from '../../commission/_mundoComisiones'
import type { Cambio } from '../../../__helpers__/loQueCambio'
import { confirmarMientras, laFichaDe, mundoDelAsistente, porDentro } from './_mundo'

// Antes que el mundo: lo de las citas se borra primero, y el negocio al final.
afterAll(async () => {
  if (!mundo.m) return
  const where = { venueId: mundo.m.venueId }
  await prisma.creditTransaction.deleteMany({ where })
  await prisma.walletPassOutbox.deleteMany({ where })
  await prisma.stampReward.deleteMany({ where })
  await prisma.stampEvent.deleteMany({ where })
  await prisma.stampCard.deleteMany({ where })
  await prisma.loyaltyConfig.deleteMany({ where })
  await prisma.reservation.deleteMany({ where })
  await prisma.classSession.deleteMany({ where })
  await prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: where } })
  await prisma.creditPackPurchase.deleteMany({ where })
  await prisma.creditPack.deleteMany({ where })
  await prisma.reservationSettings.deleteMany({ where })
})
const mundo = mundoDelAsistente('citas', registerReservationTools)
beforeAll(async () => {
  await prisma.reservationSettings.create({ data: { venueId: mundo.m.venueId } })
})
beforeEach(() => {
  correo.mockClear()
  whats.mockClear()
  stripe.refund.mockReset().mockImplementation(async () => ({ refundId: `re_${++n}`, status: 'SUCCEEDED', metadata: {} }))
  stripe.listRefunds.mockReset().mockResolvedValue([])
})

const HORA = 3_600_000
let n = 0
const enHoras = (h: number) => new Date(Date.now() + h * HORA)
const cuando = (d: Date) => formatInTimeZone(d, 'America/Mexico_City', "EEEE d 'de' MMMM 'de' yyyy 'a las' HH:mm", { locale: es })
const ajustar = (data: Prisma.ReservationSettingsUncheckedUpdateInput) =>
  prisma.reservationSettings.update({ where: { venueId: mundo.m.venueId }, data })

async function clienta(contacto: { email?: string; phone?: string } = {}) {
  const firstName = `Ana${++n}`
  const c = await prisma.customer.create({ data: { venueId: mundo.m.venueId, firstName, lastName: 'Prueba', ...contacto } })
  const { id, lastName, phone, email } = c
  return { ...c, nombre: `${firstName} Prueba`, ficha: { id, firstName, lastName, phone, email } }
}
const servicio = async (name: string, type: 'CLASS' | 'APPOINTMENTS_SERVICE', price = 0) =>
  prisma.product.create({
    data: { venueId: mundo.m.venueId, sku: `cita-${++n}`, name, price, type, duration: 60, categoryId: await categoria(mundo.m) },
  })
/** Su reserva, confirmada, para dentro de `horas`. */
async function reserva(customerId: string | null, horas: number, datos: Partial<Prisma.ReservationUncheckedCreateInput> = {}) {
  const startsAt = enHoras(horas)
  const endsAt = new Date(+startsAt + HORA)
  return prisma.reservation.create({
    data: {
      venueId: mundo.m.venueId,
      confirmationCode: `RES-${++n}`,
      status: 'CONFIRMED',
      channel: 'WEB',
      confirmedAt: new Date(Date.now() - 48 * HORA),
      ...{ startsAt, endsAt, blockedEndsAt: endsAt, duration: 60, customerId },
      ...datos,
    },
  })
}
/** Una clase dentro de `horas`, reservada con `usadas` créditos de un paquete al que le quedan `quedan`. */
async function claseConPaquete(
  customerId: string,
  horas: number,
  {
    usadas = 1,
    quedan = 4,
    unlimited = false,
    compra = {},
  }: { usadas?: number; quedan?: number; unlimited?: boolean; compra?: object } = {},
) {
  const yoga = await servicio('Yoga', 'CLASS')
  const startsAt = enHoras(horas)
  const sesion = await prisma.classSession.create({
    data: { venueId: mundo.m.venueId, productId: yoga.id, startsAt, endsAt: new Date(+startsAt + HORA), duration: 60, capacity: 20 },
  })
  const r = await reserva(customerId, horas, { productId: yoga.id, classSessionId: sesion.id, startsAt, partySize: usadas })
  const pack = await prisma.creditPack.create({ data: { venueId: mundo.m.venueId, name: `Paquete ${++n}`, price: 800, currency: 'MXN' } })
  const renglon = await prisma.creditPackItem.create({
    data: { creditPackId: pack.id, productId: yoga.id, quantity: usadas + quedan, unlimited },
  })
  const { id: compraId } = await prisma.creditPackPurchase.create({
    data: { venueId: mundo.m.venueId, customerId, creditPackId: pack.id, amountPaid: 800, status: 'ACTIVE', ...compra },
  })
  const saldo = await prisma.creditItemBalance.create({
    data: {
      ...{ creditPackPurchaseId: compraId, creditPackItemId: renglon.id, productId: yoga.id, unlimited },
      ...{ originalQuantity: usadas + quedan, remainingQuantity: quedan },
    },
  })
  const canje = await prisma.creditTransaction.create({
    data: {
      ...{ venueId: mundo.m.venueId, customerId, creditPackPurchaseId: compraId, creditItemBalanceId: saldo.id },
      ...{ type: 'REDEEM', quantity: -usadas, reservationId: r.id },
    },
  })
  const ligado = {
    product: { id: yoga.id, name: 'Yoga', price: '0', layoutConfig: null },
    classSession: { id: sesion.id, capacity: 20, assignedStaff: null, product: { id: yoga.id, name: 'Yoga' } },
  }
  return { r, pack, compraId, saldo, canje, ligado }
}

const cancelada = (r: { id: string }, de: object = {}, a: object = {}, es: object = {}) => ({
  tabla: 'Reservation',
  es: { id: r.id, ...es },
  de: { status: 'CONFIRMED', ...de },
  a: { status: 'CANCELLED', ...a },
})
const regreso = (x: Awaited<ReturnType<typeof claseConPaquete>>, cuantos: number, a: object = {}) => [
  {
    tabla: 'CreditItemBalance',
    es: { id: x.saldo.id, creditPackPurchaseId: x.compraId },
    de: { remainingQuantity: x.saldo.remainingQuantity },
    a: { remainingQuantity: x.saldo.remainingQuantity + cuantos },
  },
  {
    tabla: 'CreditTransaction',
    es: { reservationId: x.r.id, creditPackPurchaseId: x.compraId, creditItemBalanceId: x.saldo.id, customerId: x.r.customerId },
    a: { type: 'REFUND', quantity: cuantos, ...a },
  },
]
const INTERNO = (): Caso['interno'] => ({
  ...porDentro('Reservation', ['statusLog', 'cancelledAt', 'cancellationReason'], 'el historial de su estado'),
  'Reservation.cancelledBy': [mundo.m.owner, 'quien confirma'],
  ...porDentro('Reservation', ['refundRequestedAt', 'depositRefundedAt', 'refundProcessorRef'], 'el rastro de la devolución en Stripe'),
  'Reservation.refundRetryCount': [1, 'el primer intento'],
  'CreditTransaction.reason': 'la política con que regresó',
})
const pedir = (r: { confirmationCode: string }, mas = {}) => ({ venueId: mundo.m.venueId, confirmationCode: r.confirmationCode, ...mas })
const datos = (r: { confirmationCode: string; startsAt: Date }, reason: string | null = null) => ({
  preview: { confirmationCode: r.confirmationCode, currentStatus: 'CONFIRMED', reason },
  expectedStartsAt: r.startsAt.toISOString(),
})
const SIN_LIGAR = {
  ...{ table: null, product: null, assignedStaff: null, classSession: null, createdBy: null, checkedInBy: null, modifiers: [] },
}
/** La ficha entera como quedó, con lo que trae ligado. */
const contesta =
  (
    r: { classSessionId?: string | null },
    ligado: object,
    message: string,
    creditsRefunded = 0,
    policyApplied: unknown = 'no-credits-used',
  ) =>
  (guardado: Cambio[]) => ({
    ok: true,
    reservation: {
      ...laFichaDe(guardado, 'Reservation'),
      ...SIN_LIGAR,
      ...ligado,
      ...{ creditsRefunded, policyApplied, yaEstabaCancelada: false },
    },
    message,
  })
const repetidaDe = (r: { confirmationCode: string }, comoQuedo: string, dinero: object) => {
  const dice: Record<string, unknown> = { ok: true, ...repetida(r, comoQuedo, dinero) }
  delete dice.reservation
  return dice
}
const repetida = (r: { confirmationCode: string }, comoQuedo = '', dinero: object = {}) => ({
  ...{ reservation: undefined, alreadyCancelled: true, confirmationCode: r.confirmationCode, depositStatus: null, refundStatus: null },
  ...dinero,
  message: `La reservación ${r.confirmationCode} ya estaba cancelada; no se canceló otra vez.${comoQuedo && ` ${comoQuedo}`}`,
})
const avisado = (...es: string[]) => ({
  leer: () => [...correo.mock.calls.map(a => String(a[1])), ...whats.mock.calls.map(a => String(a[0]))],
  es,
})
const comun = () => ({ c: mundo.c, conocidos: [mundo.m.venueId, mundo.m.owner, 20], interno: INTERNO() })

ensena('cancel_reservation', 'clase a tiempo: regresa a un paquete que se había acabado', ['venueId', 'confirmationCode'], async () => {
  const ana = await clienta({ email: `ana${n}@example.test`, phone: `+52155${String(n).padStart(8, '0')}` })
  const x = await claseConPaquete(ana.id, 48, { quedan: 0, compra: { status: 'EXHAUSTED' } })
  return {
    ...comun(),
    pedir: pedir(x.r),
    mensaje: [
      {
        dice: `Se cancela la reserva ${x.r.confirmationCode} de ${ana.nombre}: «Yoga», el ${cuando(x.r.startsAt)}.`,
        guarda: cancelada(x.r),
      },
      {
        dice: `Regresa 1 crédito a su paquete «${x.pack.name}», que vuelve a servir.`,
        guarda: [
          ...regreso(x, 1),
          { tabla: 'CreditPackPurchase', es: { id: x.compraId }, de: { status: 'EXHAUSTED' }, a: { status: 'ACTIVE' } },
        ],
      },
      { dice: 'Se le avisa por correo y WhatsApp.', regla: 'el aviso sale después de guardar; se comprueba en `mandado`' },
    ],
    datos: datos(x.r),
    contesta: contesta(
      x.r,
      { customer: ana.ficha, ...x.ligado },
      `La reserva ${x.r.confirmationCode} de ${ana.nombre} quedó cancelada. Regresó 1 crédito a su paquete «${x.pack.name}», que vuelve a servir.`,
      1,
      'TIME_BASED:free (≥12h)',
    ),
    alRepetir: repetida(x.r),
    mandado: avisado(ana.email!, ana.phone!),
  }
})

ensena('cancel_reservation', 'clase tarde, de dos lugares, y sin a dónde avisarle', ['venueId', 'confirmationCode', 'reason'], async () => {
  const ana = await clienta()
  const x = await claseConPaquete(ana.id, 5, { usadas: 2 })
  return {
    ...comun(),
    pedir: pedir(x.r, { reason: 'Se enfermó' }),
    mensaje: [
      {
        dice: `Se cancela la reserva ${x.r.confirmationCode} de ${ana.nombre}: «Yoga» para 2 personas, el ${cuando(x.r.startsAt)}.`,
        guarda: cancelada(x.r),
      },
      {
        dice: `No regresa ninguno de los 2 créditos de su paquete «${x.pack.name}»: se cancela con menos de 12 horas.`,
        sigueIgual: { tabla: 'CreditItemBalance', es: { id: x.saldo.id, remainingQuantity: 4 } },
      },
      { dice: 'Se anota: «Se enfermó».', guarda: cancelada(x.r, {}, { cancellationReason: 'Se enfermó' }) },
      { dice: 'No se le avisa: no dejó correo ni teléfono.', regla: 'se comprueba en `mandado`' },
    ],
    datos: datos(x.r, 'Se enfermó'),
    contesta: contesta(
      x.r,
      { customer: ana.ficha, ...x.ligado },
      `La reserva ${x.r.confirmationCode} de ${ana.nombre} quedó cancelada. No regresó ninguno de los 2 créditos de su paquete «${x.pack.name}»: se canceló con menos de 12 horas.`,
      0,
      'TIME_BASED:late (0%)',
    ),
    alRepetir: repetida(x.r),
    mandado: avisado(),
  }
})

ensena('cancel_reservation', 'clase tarde con la mitad de regreso', ['venueId', 'confirmationCode'], async () => {
  await ajustar({ creditLateRefundPercent: 50 })
  const ana = await clienta({ phone: '+5215500000001' })
  const x = await claseConPaquete(ana.id, 5, { usadas: 2 })
  return {
    ...comun(),
    pedir: pedir(x.r),
    mensaje: [
      {
        dice: `Se cancela la reserva ${x.r.confirmationCode} de ${ana.nombre}: «Yoga» para 2 personas, el ${cuando(x.r.startsAt)}.`,
        guarda: cancelada(x.r),
      },
      {
        dice: `De los 2 créditos que usó de su paquete «${x.pack.name}» sólo regresa 1, porque se cancela con menos de 12 horas.`,
        guarda: regreso(x, 1),
      },
      { dice: 'Se le avisa por WhatsApp.', regla: 'se comprueba en `mandado`' },
    ],
    datos: datos(x.r),
    contesta: contesta(
      x.r,
      { customer: ana.ficha, ...x.ligado },
      `La reserva ${x.r.confirmationCode} de ${ana.nombre} quedó cancelada. De los 2 créditos que usó de su paquete «${x.pack.name}» sólo regresó 1, porque se canceló con menos de 12 horas.`,
      1,
      'TIME_BASED:late (50%)',
    ),
    alRepetir: repetida(x.r),
    mandado: avisado(ana.phone!),
  }
})

ensena('cancel_reservation', 'clase tarde con paquete ilimitado', ['venueId', 'confirmationCode'], async () => {
  await ajustar({ creditLateRefundPercent: 0 })
  const ana = await clienta({ email: `ana${n}@example.test` })
  const x = await claseConPaquete(ana.id, 5, { unlimited: true, quedan: 99_000 })
  return {
    ...comun(),
    pedir: pedir(x.r),
    mensaje: [
      {
        dice: `Se cancela la reserva ${x.r.confirmationCode} de ${ana.nombre}: «Yoga», el ${cuando(x.r.startsAt)}.`,
        guarda: cancelada(x.r),
      },
      {
        dice: `Su paquete ilimitado «${x.pack.name}» no pierde nada, pero queda anotado que canceló tarde.`,
        guarda: regreso(x, 1, { reason: expect.stringContaining('TIME_BASED:late · ') }),
      },
      { dice: 'Se le avisa por correo.', regla: 'se comprueba en `mandado`' },
    ],
    datos: datos(x.r),
    contesta: contesta(
      x.r,
      { customer: ana.ficha, ...x.ligado },
      `La reserva ${x.r.confirmationCode} de ${ana.nombre} quedó cancelada. Su paquete ilimitado «${x.pack.name}» no pierde nada, pero queda anotado que canceló tarde.`,
      1,
      'TIME_BASED:late (0%)',
    ),
    alRepetir: repetida(x.r),
    mandado: avisado(ana.email!),
  }
})

ensena('cancel_reservation', 'era su primera clase: los días del paquete vuelven a empezar', ['venueId', 'confirmationCode'], async () => {
  const ana = await clienta({ email: `ana${n}@example.test` })
  const x = await claseConPaquete(ana.id, 48, { compra: { daysFromFirstClass: 30, expiresAt: enHoras(24 * 32) } })
  return {
    ...comun(),
    pedir: pedir(x.r),
    mensaje: [
      {
        dice: `Se cancela la reserva ${x.r.confirmationCode} de ${ana.nombre}: «Yoga», el ${cuando(x.r.startsAt)}.`,
        guarda: cancelada(x.r),
      },
      {
        dice: `Regresa 1 crédito a su paquete «${x.pack.name}»; sus 30 días vuelven a empezar con su próxima reserva.`,
        guarda: [
          ...regreso(x, 1),
          { tabla: 'CreditPackPurchase', es: { id: x.compraId }, de: { expiresAt: expect.any(String) }, a: { expiresAt: null } },
        ],
      },
      { dice: 'Se le avisa por correo.', regla: 'se comprueba en `mandado`' },
    ],
    datos: datos(x.r),
    contesta: contesta(
      x.r,
      { customer: ana.ficha, ...x.ligado },
      `La reserva ${x.r.confirmationCode} de ${ana.nombre} quedó cancelada. Regresó 1 crédito a su paquete «${x.pack.name}»; sus 30 días vuelven a empezar con su próxima reserva.`,
      1,
      'TIME_BASED:free (≥12h)',
    ),
    alRepetir: repetida(x.r),
    mandado: avisado(ana.email!),
  }
})

let comercio: string | undefined
/** Lo que ya pagó en línea al reservar: $300 de su cita. */
async function pagado(): Promise<Partial<Prisma.ReservationUncheckedCreateInput>> {
  if (!comercio) {
    const provider = await prisma.paymentProvider.upsert({
      where: { code: 'STRIPE_CONNECT' },
      create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR', countryCode: ['MX'] },
      update: {},
    })
    const llave = `ensena-citas-${Date.now()}`
    comercio = (
      await prisma.ecommerceMerchant.create({
        data: {
          ...{
            venueId: mundo.m.venueId,
            businessName: 'Pagos en línea',
            contactEmail: `${llave}@example.test`,
            publicKey: `pk_test_${llave}`,
          },
          ...{
            secretKeyHash: llave,
            providerId: provider.id,
            providerMerchantId: `acct_${llave}`,
            providerCredentials: {},
            chargesEnabled: true,
          },
        },
      })
    ).id
  }
  return {
    ...{ depositAmount: 300, depositStatus: 'PAID', depositPaidAt: enHoras(-24), depositProcessorRef: `pi_citas_${++n}` },
    ...{
      ecommerceMerchantId: comercio,
      cobroAceptado: { v: 1, total: '800.00', hoy: '300.00', enLaCita: '500.00', precioVariable: false },
    },
  }
}
const suServicio = (p: { id: string; name: string; price: unknown }) => ({
  product: { id: p.id, name: p.name, price: String(p.price), layoutConfig: null },
})

ensena('cancel_reservation', 'cita de dos servicios a tiempo: su depósito se le devuelve', ['venueId', 'confirmationCode'], async () => {
  const ana = await clienta({ email: `ana${n}@example.test` })
  const [corte, tinte] = [await servicio('Corte', 'APPOINTMENTS_SERVICE', 800), await servicio('Tinte', 'APPOINTMENTS_SERVICE', 800)]
  const r = await reserva(ana.id, 48, { productId: corte.id, productIds: [corte.id, tinte.id], ...(await pagado()) })
  return {
    ...comun(),
    pedir: pedir(r),
    mensaje: [
      {
        dice: `Se cancela la reserva ${r.confirmationCode} de ${ana.nombre}: «Corte» y «Tinte», el ${cuando(r.startsAt)}.`,
        guarda: cancelada(r),
      },
      {
        dice: 'Se le devuelven $300 a su tarjeta.',
        guarda: cancelada(r, { depositStatus: 'PAID' }, { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }, { depositAmount: 300 }),
      },
      { dice: 'Se le avisa por correo.', regla: 'se comprueba en `mandado`' },
    ],
    datos: datos(r),
    contesta: contesta(
      r,
      // La cuenta de intentos y su hora se anotan otra vez al llegar la respuesta de Stripe.
      { customer: ana.ficha, ...suServicio(corte), refundRetryCount: 0, refundRequestedAt: expect.any(String) },
      `La reserva ${r.confirmationCode} de ${ana.nombre} quedó cancelada. Su depósito ya se devolvió.`,
    ),
    alRepetir: repetida(r, 'Su depósito ya se devolvió.', { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }),
    mandado: { leer: () => [stripe.refund.mock.calls.length, ...avisado().leer()], es: [1, ana.email!] },
  }
})

ensena(
  'cancel_reservation',
  'cita tarde: el negocio se queda con su depósito',
  ['venueId', 'confirmationCode', 'deposit=keep', 'expectedStartsAt'],
  async () => {
    await ajustar({ forfeitDeposit: true })
    const ana = await clienta({ email: `ana${n}@example.test`, phone: '+5215500000002' })
    const corte = await servicio('Corte', 'APPOINTMENTS_SERVICE', 800)
    const r = await reserva(ana.id, 1, { productId: corte.id, ...(await pagado()) })
    return {
      ...comun(),
      pedir: pedir(r, { deposit: 'keep', expectedStartsAt: r.startsAt.toISOString() }),
      mensaje: [
        { dice: `Se cancela la reserva ${r.confirmationCode} de ${ana.nombre}: «Corte», el ${cuando(r.startsAt)}.`, guarda: cancelada(r) },
        {
          dice: 'El negocio se queda con sus $300: no se le devuelven.',
          guarda: cancelada(r, { depositStatus: 'PAID' }, { depositStatus: 'FORFEITED' }, { depositAmount: 300 }),
        },
        { dice: 'Se le avisa por correo.', regla: 'el WhatsApp no puede decir que se lo queda; se comprueba en `mandado`' },
      ],
      datos: datos(r),
      contesta: contesta(
        r,
        { customer: ana.ficha, ...suServicio(corte) },
        `La reserva ${r.confirmationCode} de ${ana.nombre} quedó cancelada. El negocio se quedó con su depósito.`,
      ),
      alRepetir: repetida(r, 'El negocio se quedó con su depósito.', { depositStatus: 'FORFEITED' }),
      mandado: avisado(ana.email!),
    }
  },
)

ensena(
  'cancel_reservation',
  'cita ya empezada que sí se cobró en la caja',
  ['venueId', 'confirmationCode', 'deposit=settled', 'expectedStartsAt'],
  async () => {
    const ana = await clienta({ email: `ana${n}@example.test` })
    const corte = await servicio('Corte', 'APPOINTMENTS_SERVICE', 800)
    const r = await reserva(ana.id, -0.5, { productId: corte.id, ...(await pagado()) })
    return {
      ...comun(),
      pedir: pedir(r, { deposit: 'settled', expectedStartsAt: r.startsAt.toISOString() }),
      mensaje: [
        { dice: `Se cancela la reserva ${r.confirmationCode} de ${ana.nombre}: «Corte», el ${cuando(r.startsAt)}.`, guarda: cancelada(r) },
        {
          dice: 'Sus $300 ya se le descontaron en la caja: no se le devuelve nada.',
          guarda: cancelada(
            r,
            { depositSettledAt: null },
            { depositSettledAt: expect.any(String) },
            { depositStatus: 'PAID', depositAmount: 300 },
          ),
        },
      ],
      datos: datos(r),
      contesta: contesta(
        r,
        { customer: ana.ficha, ...suServicio(corte) },
        `La reserva ${r.confirmationCode} de ${ana.nombre} quedó cancelada. Su depósito ya se le descontó en la caja.`,
      ),
      alRepetir: repetida(r, 'Su depósito ya se le descontó en la caja.', { depositStatus: 'PAID' }),
      mandado: avisado(),
    }
  },
)

ensena('cancel_reservation', 'mesa con anticipo por pagar', ['venueId', 'confirmationCode'], async () => {
  const r = await reserva(null, 48, {
    ...{ guestName: 'Luis', guestEmail: 'luis@example.test', partySize: 4 },
    ...{ depositAmount: 200, depositStatus: 'PENDING', depositRequestedAt: enHoras(-1) },
  })
  return {
    ...comun(),
    pedir: pedir(r),
    mensaje: [
      { dice: `Se cancela la reserva ${r.confirmationCode} de Luis para 4 personas, el ${cuando(r.startsAt)}.`, guarda: cancelada(r) },
      {
        dice: 'La liga para pagar sus $200 de anticipo deja de servir.',
        guarda: cancelada(r, { depositStatus: 'PENDING' }, { depositStatus: 'EXPIRED' }, { depositAmount: 200 }),
      },
      { dice: 'Se le avisa por correo.', regla: 'se comprueba en `mandado`' },
    ],
    datos: datos(r),
    contesta: contesta(r, { customer: null }, `La reserva ${r.confirmationCode} de Luis quedó cancelada.`),
    alRepetir: repetida(r, '', { depositStatus: 'EXPIRED' }),
    mandado: avisado('luis@example.test'),
  }
})

ensena(
  'cancel_reservation',
  'ya cancelada, sólo faltaba decidir su dinero',
  ['venueId', 'confirmationCode', 'deposit=refund', 'expectedStartsAt'],
  async () => {
    const corte = await servicio('Corte', 'APPOINTMENTS_SERVICE', 800)
    const r = await reserva(null, -1, {
      ...{ guestName: 'Luis', productId: corte.id, status: 'CANCELLED', cancelledAt: enHoras(-0.5), ...(await pagado()) },
    })
    return {
      ...comun(),
      pedir: pedir(r, { deposit: 'refund', expectedStartsAt: r.startsAt.toISOString() }),
      mensaje: [
        {
          dice: `Ya está cancelada la reserva ${r.confirmationCode} de Luis: «Corte», el ${cuando(r.startsAt)}; sólo falta su dinero.`,
          sigueIgual: { tabla: 'Reservation', es: { id: r.id, status: 'CANCELLED' } },
        },
        {
          dice: 'Se le devuelven $300 a su tarjeta.',
          guarda: {
            ...{ tabla: 'Reservation', es: { id: r.id, depositAmount: 300 }, de: { depositStatus: 'PAID' } },
            a: { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' },
          },
        },
        { dice: 'No se le avisa: no dejó correo.', regla: 'se comprueba en `mandado`' },
      ],
      datos: { ...datos(r), preview: { confirmationCode: r.confirmationCode, currentStatus: 'CANCELLED', reason: null } },
      contesta: repetidaDe(r, 'Su depósito ya se devolvió.', { depositStatus: 'REFUNDED', refundStatus: 'SUCCEEDED' }),
      mandado: { leer: () => [stripe.refund.mock.calls.length, ...avisado().leer()], es: [1] },
    }
  },
)

describe('cancel_reservation · el «sí» de algo que ya no es', () => {
  const sigue = async (x: Awaited<ReturnType<typeof claseConPaquete>>) =>
    expect(await prisma.reservation.findUnique({ where: { id: x.r.id }, include: { creditTransactions: true } })).toMatchObject({
      status: 'CONFIRMED',
      creditTransactions: [{ id: x.canje.id }],
    })

  it('el negocio cambió cuánto regresa al cancelar tarde', async () => {
    await ajustar({ creditLateRefundPercent: 0 })
    const x = await claseConPaquete((await clienta()).id, 5)
    await comprobarQueSeDetiene(mundo.c, 'cancel_reservation', {
      pedir: pedir(x.r),
      entretanto: () => ajustar({ creditLateRefundPercent: 100 }),
    })
    await sigue(x)
    await ajustar({ creditLateRefundPercent: 0 })
  })

  it('en ese instante le devuelven el paquete: ya no le regresa el crédito que se dijo', async () => {
    const x = await claseConPaquete((await clienta()).id, 48)
    const vista = await mundo.c.call('cancel_reservation', pedir(x.r))
    expect(vista.message).toContain('Regresa 1 crédito')
    const r = await confirmarMientras(mundo.c, 'cancel_reservation', vista, tx =>
      tx.creditPackPurchase.update({ where: { id: x.compraId }, data: { status: 'REFUNDED' } }),
    )
    expect(r).toEqual(expect.objectContaining({ ok: false, stale: true }))
    await sigue(x)
    expect([...correo.mock.calls, ...whats.mock.calls]).toEqual([])
    expect((await mundo.c.call('cancel_reservation', pedir(x.r))).message).toContain(
      `No regresa el crédito de su paquete «${x.pack.name}»: ese paquete ya se le devolvió.`,
    )
  })

  it.each([
    ['CHECKED_IN', 'la cita ya está marcada como «Llegó»'],
    ['NO_SHOW', 'la cita está marcada como «No se presentó»'],
  ] as const)('%s: lo dice sin pedir un «sí» que se iba a rechazar', async (status, porque) => {
    const r = await reserva((await clienta()).id, -1, { status })
    const vista = await mundo.c.call('cancel_reservation', pedir(r))
    expect(vista).toMatchObject({ ok: false, code: 'RESERVATION_INVALID_TRANSITION', error: `No se puede cancelar: ${porque}.` })
    expect(vista.confirmationToken).toBeUndefined()
  })
})

const actor = () => ({ type: 'HUMAN' as const, staffId: mundo.m.owner })
/** Llegó: con su cuenta abierta, como la marca RECEPCIÓN. */
async function llego(r: { id: string }) {
  await checkInReservationAndOpenOrder({
    ...{ reservationId: r.id, venueId: mundo.m.venueId, actor: actor(), source: 'DASHBOARD', now: new Date() },
  })
  const [ahora, cuenta] = await Promise.all([
    prisma.reservation.findUniqueOrThrow({ where: { id: r.id } }),
    prisma.order.findFirst({ where: { reservationId: r.id } }),
  ])
  return { r: ahora, cuenta }
}

type Llegada = Awaited<ReturnType<typeof llego>>
const YA_DESHECHA = (r: { confirmationCode: string }) => ({
  ...{ outcome: 'ALREADY_UNDONE', cancelledOrder: null },
  message: `La llegada de la reserva ${r.confirmationCode} ya estaba deshecha: no se cambió nada.`,
})
/** Lo que contesta al terminar, con la ficha como quedó. */
const yaDeshecha =
  (x: Llegada, ligado: object, message: string, cancelada = true) =>
  (guardado: Cambio[]) => ({
    ...{ ok: true, outcome: 'UNDONE', message },
    reservation: { ...laFichaDe(guardado, 'Reservation'), ...SIN_LIGAR, ...ligado },
    cancelledOrder: cancelada ? { id: x.cuenta!.id, orderNumber: x.cuenta!.orderNumber } : null,
  })
/** La tarjeta de sellos que llenó con esta llegada, y su premio sin usar. */
async function llenoSuTarjeta(r: { id: string; customerId: string | null }) {
  const { venueId } = mundo.m
  const customerId = r.customerId!
  const tarjeta = await prisma.stampCard.create({
    data: { venueId, customerId, stampsRequired: 10, stampsEarned: 10, completedAt: new Date() },
  })
  await prisma.stampEvent.create({ data: { venueId, stampCardId: tarjeta.id, reservationId: r.id, type: 'EARN', quantity: 1 } })
  const premio = await prisma.stampReward.create({
    data: { venueId, customerId, stampCardId: tarjeta.id, rewardType: 'FREE_PRODUCT', rewardLabel: 'Una clase gratis' },
  })
  return { tarjeta, premio }
}
const deshecha = (r: { id: string }, a: object = {}) => ({
  tabla: 'Reservation',
  es: { id: r.id },
  de: { status: 'CHECKED_IN' },
  a: { status: 'CONFIRMED', ...a },
})
/** Lo que comparte cada caso de deshacer: qué llegada es y en qué queda su reserva. */
const alDeshacer = ({ r, cuenta }: Llegada, quien: string, que: string) => ({
  ...comun(),
  copia: ['confirmationToken'],
  interno: {
    ...porDentro('Reservation', ['statusLog', 'checkInMethod', 'checkedInAt', 'stampEligibleAt'], 'la marca de su llegada'),
    ...porDentro(
      'Order',
      ['tags', 'version', 'cancelledAt', 'cancelledBy', 'completedAt', 'specialRequests'],
      'la marca de su cancelación',
    ),
    'Reservation.checkedInByStaffId': [null, 'ya nadie la marcó'],
  } as Caso['interno'],
  cual: [
    {
      dice: `Se deshace la llegada de la reserva ${r.confirmationCode} de ${quien}: «${que}», el ${cuando(r.startsAt)}.`,
      guarda: deshecha(r),
    },
    { dice: 'Queda otra vez «Confirmada».', guarda: deshecha(r) },
  ],
  datos: {
    preview: {
      confirmationCode: r.confirmationCode,
      checkedInAtLocal: formatInTimeZone(r.checkedInAt!, 'America/Mexico_City', 'yyyy-MM-dd HH:mm'),
      order: cuenta && { orderNumber: cuenta.orderNumber, total: Number(cuenta.total), paymentStatus: cuenta.paymentStatus },
    },
  },
})

ensena('undo_check_in', 'cita con su cuenta sin cobrar', ['venueId', 'confirmationCode', 'reason'], async () => {
  const ana = await clienta()
  const corte = await servicio('Corte', 'APPOINTMENTS_SERVICE', 800)
  const x = await llego(await reserva(ana.id, 1, { productId: corte.id }))
  const { cual, ...caso } = alDeshacer(x, ana.nombre, 'Corte')
  return {
    ...caso,
    pedir: pedir(x.r, { reason: 'Era la otra Ana' }),
    mensaje: [
      ...cual,
      {
        dice: `Su cuenta ${x.cuenta!.orderNumber} de $800 se cancela.`,
        guarda: { tabla: 'Order', es: { id: x.cuenta!.id, total: 800 }, de: { status: 'PENDING' }, a: { status: 'CANCELLED' } },
      },
      {
        dice: 'Se anota: «Era la otra Ana».',
        guarda: deshecha(x.r, { statusLog: expect.arrayContaining([expect.objectContaining({ reason: 'Era la otra Ana' })]) }),
      },
    ],
    contesta: yaDeshecha(
      x,
      { customer: ana.ficha, ...suServicio(corte) },
      `Se deshizo la llegada de ${ana.nombre}: su reserva ${x.r.confirmationCode} quedó otra vez «Confirmada». Su cuenta ${x.cuenta!.orderNumber} de $800 se canceló.`,
    ),
    alRepetir: YA_DESHECHA(x.r),
  }
})

ensena('undo_check_in', 'clase con paquete: se va el sello y el premio que llenó', ['venueId', 'confirmationCode'], async () => {
  const ana = await clienta()
  const clase = await claseConPaquete(ana.id, 1)
  const x = await llego(clase.r)
  const { tarjeta, premio } = await llenoSuTarjeta(x.r)
  const { cual, ...caso } = alDeshacer(x, ana.nombre, 'Yoga')
  const { venueId, owner } = mundo.m
  const suPuesto = await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId: owner } })
  return {
    ...caso,
    interno: {
      ...caso.interno,
      'StampEvent.createdById': [suPuesto.id, 'quien la deshace es quien confirma'],
      'WalletPassOutbox.customerId': [ana.id, 'de quien llegó'],
      WalletPassOutbox: 'el aviso para que su tarjeta digital se ponga al día',
    },
    pedir: pedir(x.r),
    mensaje: [
      ...cual,
      {
        dice: `Su cuenta ${x.cuenta!.orderNumber} de $0 se cancela.`,
        guarda: { tabla: 'Order', es: { id: x.cuenta!.id, total: 0 }, de: { status: 'PENDING' }, a: { status: 'CANCELLED' } },
      },
      {
        dice: 'Se le quita el sello que ganó al llegar, y con él su premio «Una clase gratis», que no había usado.',
        guarda: [
          {
            tabla: 'StampCard',
            es: { id: tarjeta.id, customerId: ana.id },
            de: { stampsEarned: 10, completedAt: expect.any(String) },
            a: { stampsEarned: 9, completedAt: null },
          },
          {
            tabla: 'StampEvent',
            es: { stampCardId: tarjeta.id, reservationId: x.r.id },
            a: { type: 'REVERSAL', quantity: -1 },
          },
          {
            tabla: 'StampReward',
            es: { id: premio.id, customerId: ana.id, rewardLabel: 'Una clase gratis' },
            de: { status: 'PENDING' },
            a: { status: 'CANCELLED' },
          },
        ],
      },
    ],
    contesta: yaDeshecha(
      x,
      { customer: ana.ficha, ...clase.ligado },
      `Se deshizo la llegada de ${ana.nombre}: su reserva ${x.r.confirmationCode} quedó otra vez «Confirmada». Su cuenta ${x.cuenta!.orderNumber} de $0 se canceló. Se le quitó el sello que ganó al llegar, y con él su premio «Una clase gratis», que no había usado.`,
    ),
    alRepetir: YA_DESHECHA(x.r),
  }
})

ensena('undo_check_in', 'cita pagada en línea: su cuenta se anula con lo que ya descontó', ['venueId', 'confirmationCode'], async () => {
  const { venueId, owner } = mundo.m
  const ana = await clienta()
  const { id: corteId } = await servicio('Corte', 'APPOINTMENTS_SERVICE', 300)
  // Lleva existencias: la cuenta que se pagó sola al llegar ya las descontó.
  const corte = await prisma.product.update({
    where: { id: corteId },
    data: { trackInventory: true, inventoryMethod: 'QUANTITY', inventory: { create: { venueId, currentStock: 5, minimumStock: 0 } } },
  })
  const x = await llego(await reserva(ana.id, 1, { productId: corte.id, ...(await pagado()) }))
  const vale = await prisma.inventoryPosting.findFirstOrThrow({ where: { venueId, sourceId: x.cuenta!.id } })
  await applySalePosting(vale.id)
  const cobro = await prisma.payment.findFirstOrThrow({ where: { orderId: x.cuenta!.id } })
  const { cual, ...caso } = alDeshacer(x, ana.nombre, 'Corte')
  const encargos: Efecto[] = ['REFERRAL', 'LOYALTY_POINTS_REVERSAL', 'STAMP_REVERSAL'].map(kind => ({
    ...{ tabla: 'PaymentEffect', es: { orderId: x.cuenta!.id, kind }, a: { status: 'PENDING' } },
  }))
  return {
    ...caso,
    interno: {
      ...caso.interno,
      ...porDentro(
        'Payment',
        ['processorData', 'posRawData', 'idempotencyKey', 'tenderRevision', 'tenderLabel'],
        'cómo se anota que se anuló',
      ),
      ...porDentro(
        'Payment',
        ['netAmount', 'fundsFlow', 'processor', 'reopenedAmount', 'venueId', 'status', 'method'],
        'cómo se anota que se anuló',
      ),
      ...porDentro('Payment', ['tenderCaptureTip', 'tenderCountsAsCash'], 'cómo se anota que se anuló'),
      'Payment.tenderTypeId': [cobro.tenderTypeId, 'el mismo medio con que se pagó en línea'],
      'Payment.status': ['COMPLETED', 'la anotación ya quedó hecha'],
      'Payment.feeAmount': [0, 'anular no cobra comisión'],
      'Payment.feePercentage': [0, 'anular no cobra comisión'],
      ...porDentro('PaymentEffect', ['payload', 'dedupeKey', 'nextAttemptAt'], 'el encargo de ese ajuste'),
      'Payment.processedById': [owner, 'quien la deshace es quien confirma'],
      'Order.paidAmount': 'lo pagado vuelve a su reserva',
      InventoryPosting: 'el vale de lo que regresa',
      'InventoryPosting.status': ['APPLIED', 'ya regresó'],
      InventoryPostingLine: 'ese renglón, en el vale',
      'InventoryPostingLine.status': ['APPLIED', 'ya regresó'],
      ...porDentro('InventoryMovement', ['type', 'reason', 'reference', 'createdBy', 'inventoryId'], 'de qué cuenta regresa'),
    } as Caso['interno'],
    pedir: pedir(x.r),
    mensaje: [
      ...cual,
      {
        dice: `Su cuenta ${x.cuenta!.orderNumber} de $300 se cancela.`,
        guarda: {
          tabla: 'Order',
          es: { id: x.cuenta!.id, total: 300 },
          de: { status: x.cuenta!.status },
          a: { status: 'CANCELLED' },
        },
      },
      {
        dice: 'Los $300 que pagó en línea siguen pagados en la reserva.',
        sigueIgual: { tabla: 'Reservation', es: { id: x.r.id, depositStatus: 'PAID', depositAmount: 300 } },
      },
      {
        dice: 'Regresa a existencias 1 Corte.',
        guarda: [
          { tabla: 'Inventory', es: { productId: corte.id }, de: { currentStock: 4 }, a: { currentStock: 5 } },
          { tabla: 'InventoryMovement', es: {}, a: { quantity: 1, previousStock: 4, newStock: 5 } },
        ],
      },
      {
        dice: 'También baja lo que esa venta haya dado de comisión, puntos, sellos o referidos, en la parte que le toque.',
        guarda: [
          { tabla: 'Payment', es: { orderId: x.cuenta!.id, type: 'REFUND' }, a: { amount: -300 } },
          {
            tabla: 'Payment',
            es: { id: cobro.id },
            de: { processorData: expect.not.objectContaining({ refundedAmount: 300 }) },
            a: { processorData: expect.objectContaining({ refundedAmount: 300 }) },
          },
          ...encargos,
        ],
      },
    ],
    contesta: yaDeshecha(
      x,
      { customer: ana.ficha, ...suServicio(corte) },
      `Se deshizo la llegada de ${ana.nombre}: su reserva ${x.r.confirmationCode} quedó otra vez «Confirmada». Su cuenta ${x.cuenta!.orderNumber} de $300 se canceló. Los $300 que pagó en línea siguen pagados en la reserva. Regresó a existencias 1 Corte. Lo que haya dado de comisión, puntos, sellos o referidos se ajusta solo en unos minutos.`,
    ),
    alRepetir: YA_DESHECHA(x.r),
  }
})

ensena('undo_check_in', 'cuenta donde ya usó puntos y un premio', ['venueId', 'confirmationCode'], async () => {
  const { venueId, owner } = mundo.m
  await prisma.loyaltyConfig.upsert({
    where: { venueId },
    create: { venueId, active: true, redemptionRate: 1, minPointsRedeem: 1, stampsEnabled: true },
    update: { active: true, stampsEnabled: true },
  })
  const ana = await clienta()
  await prisma.customer.update({ where: { id: ana.id }, data: { loyaltyPoints: 80 } })
  const corte = await servicio('Corte', 'APPOINTMENTS_SERVICE', 800)
  const x = await llego(await reserva(ana.id, 1, { productId: corte.id }))
  const tarjeta = await prisma.stampCard.create({ data: { venueId, customerId: ana.id, stampsRequired: 10, stampsEarned: 10 } })
  const premio = await prisma.stampReward.create({
    data: { venueId, customerId: ana.id, stampCardId: tarjeta.id, rewardType: 'FIXED_AMOUNT', rewardValue: 100, rewardLabel: '$100 menos' },
  })
  await redeemStampReward(venueId, x.cuenta!.id, premio.id, { origen: 'pos', staffId: owner } as never)
  await redeemPointsToOrder(venueId, x.cuenta!.id, ana.id, 50, owner)
  x.cuenta = await prisma.order.findUniqueOrThrow({ where: { id: x.cuenta!.id } })
  const { cual, ...caso } = alDeshacer(x, ana.nombre, 'Corte')
  const suPuesto = await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId: owner } })
  return {
    ...caso,
    interno: {
      ...caso.interno,
      'Order.total': [800, 'la cuenta ya cancelada, sin lo que regresó'],
      'Order.remainingBalance': [800, 'la cuenta ya cancelada, sin lo que regresó'],
      'Order.discountAmount': [0, 'la cuenta ya cancelada, sin lo que regresó'],
      ...porDentro('LoyaltyTransaction', ['type', 'reason', 'orderId'], 'el movimiento de esos puntos'),
      'LoyaltyTransaction.points': [50, 'el movimiento de esos puntos'],
      'LoyaltyTransaction.customerId': [ana.id, 'de quien llegó'],
      'LoyaltyTransaction.createdById': [suPuesto.id, 'quien la deshace es quien confirma'],
      'StampReward.redeemedAt': 'ya no está en ninguna cuenta',
      'StampReward.orderDiscountId': [null, 'ya no está en ninguna cuenta'],
      'WalletPassOutbox.customerId': [ana.id, 'de quien llegó'],
      WalletPassOutbox: 'el aviso para que su tarjeta digital se ponga al día',
    } as Caso['interno'],
    pedir: pedir(x.r),
    mensaje: [
      ...cual,
      {
        dice: `Su cuenta ${x.cuenta.orderNumber} de $650 se cancela.`,
        guarda: [
          { tabla: 'Order', es: { id: x.cuenta.id }, de: { total: 650, status: 'PENDING' }, a: { status: 'CANCELLED' } },
          { tabla: 'OrderDiscount', es: { orderId: x.cuenta.id }, a: null, cuantas: 2 },
        ],
      },
      {
        dice: 'Le regresan 50 puntos que había usado en esa cuenta.',
        guarda: { tabla: 'Customer', es: { id: ana.id }, de: { loyaltyPoints: 30 }, a: { loyaltyPoints: 80 } },
      },
      {
        dice: 'Vuelve a tener su premio «$100 menos», que estaba en esa cuenta.',
        guarda: {
          tabla: 'StampReward',
          es: { id: premio.id, rewardLabel: '$100 menos' },
          de: { status: 'REDEEMED' },
          a: { status: 'PENDING' },
        },
      },
    ],
    contesta: yaDeshecha(
      x,
      { customer: ana.ficha, ...suServicio(corte) },
      `Se deshizo la llegada de ${ana.nombre}: su reserva ${x.r.confirmationCode} quedó otra vez «Confirmada». Su cuenta ${x.cuenta.orderNumber} de $650 se canceló. Le regresaron 50 puntos que había usado en esa cuenta. Volvió a tener su premio «$100 menos», que estaba en esa cuenta.`,
    ),
    alRepetir: YA_DESHECHA(x.r),
  }
})

ensena('undo_check_in', 'reserva sin confirmar y con su cuenta ya cerrada', ['venueId', 'confirmationCode'], async () => {
  const ana = await clienta()
  const clase = await claseConPaquete(ana.id, 1)
  const pendiente = await prisma.reservation.update({
    where: { id: clase.r.id },
    data: { status: 'PENDING', confirmedAt: null, statusLog: [{ status: 'PENDING', at: new Date().toISOString(), by: null }] },
  })
  const x = await llego(pendiente)
  x.cuenta = await prisma.order.update({ where: { id: x.cuenta!.id }, data: { status: 'COMPLETED', paymentStatus: 'PAID' } })
  const { cual, ...caso } = alDeshacer(x, ana.nombre, 'Yoga')
  const quedaPendiente = { ...deshecha(x.r), a: { status: 'PENDING' } }
  return {
    ...caso,
    pedir: pedir(x.r),
    mensaje: [
      { ...cual[0], guarda: quedaPendiente },
      { dice: 'Queda otra vez «Pendiente».', guarda: quedaPendiente },
      {
        dice: `Su cuenta ${x.cuenta.orderNumber} de $0, ya cerrada, no se cancela.`,
        guarda: {
          tabla: 'Order',
          es: { id: x.cuenta.id, total: 0, status: 'COMPLETED' },
          de: { reservationId: x.r.id },
          a: { reservationId: null },
        },
      },
    ],
    contesta: yaDeshecha(
      x,
      { customer: ana.ficha, ...clase.ligado },
      `Se deshizo la llegada de ${ana.nombre}: su reserva ${x.r.confirmationCode} quedó otra vez «Pendiente». Su cuenta ${x.cuenta.orderNumber} de $0, ya cerrada, no se cancela.`,
      false,
    ),
    alRepetir: YA_DESHECHA(x.r),
  }
})

describe('undo_check_in · lo que no se puede o ya no es', () => {
  const cita = async () =>
    llego(await reserva((await clienta()).id, 1, { productId: (await servicio('Corte', 'APPOINTMENTS_SERVICE', 800)).id }))
  const sigue = async (r: { id: string }) =>
    expect(await prisma.reservation.findUnique({ where: { id: r.id } })).toMatchObject({ status: 'CHECKED_IN' })

  it('su cuenta ya se cobró: lo dice sin pedir un «sí»', async () => {
    const { r, cuenta } = await cita()
    await prisma.payment.create({
      data: {
        ...{ venueId: mundo.m.venueId, orderId: cuenta!.id, amount: 800, tipAmount: 0, method: 'CASH', status: 'COMPLETED' },
        ...{ feePercentage: 0, feeAmount: 0, netAmount: 800 },
      },
    })
    expect(await mundo.c.call('undo_check_in', pedir(r))).toEqual({
      ok: false,
      error: 'Esta reserva ya tiene un cobro: mientras lo tenga, la llegada no se puede deshacer.',
    })
    await sigue(r)
  })

  it('🔴 ganó su sello después de la vista previa: el «sí» ya no vale y la nueva lo dice', async () => {
    const { r } = await cita()
    const vista = await mundo.c.call('undo_check_in', pedir(r))
    expect(vista.message).not.toContain('sello')
    await llenoSuTarjeta(r)
    expect(await mundo.c.call('undo_check_in', { ...pedir(r), confirmationToken: vista.confirmationToken })).toMatchObject({
      ok: false,
      code: 'CHECK_IN_UNDO_CONFIRMATION_INVALID',
    })
    await sigue(r)
    expect((await mundo.c.call('undo_check_in', pedir(r))).message).toContain('Se le quita el sello')
  })

  it('🔴 y si cambia ya con todo tomado, el servicio no guarda nada', async () => {
    const { r } = await cita()
    const antes = await prisma.order.findFirst({ where: { reservationId: r.id } })
    await expect(
      deshacerLlegada({
        ...{ reservationId: r.id, venueId: mundo.m.venueId, actor: actor(), source: 'MCP', now: new Date(), visto: 'otra cosa' },
      }),
    ).rejects.toMatchObject({ code: 'LO_VISTO_CAMBIO' })
    await sigue(r)
    expect(await prisma.order.findFirst({ where: { reservationId: r.id } })).toEqual(antes)
  })
})
