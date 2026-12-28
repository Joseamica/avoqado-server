/** hz:39ee10e9:D9 · `attach_customer_to_sale` y `assign_customer_to_paid_sale`: a nombre de quién queda la venta y qué gana con ella. */
// Ningún correo ni aviso al teléfono de verdad: aquí se comprueba a quién se le mandó su tarjeta.
const correo = jest.fn(async (..._a: unknown[]) => true)
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_t, que) => (que === 'then' ? undefined : (a: string) => correo(que, a)) }),
}))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn(async () => undefined) }))

import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import { registerLateStampTools } from '@/mcp/tools/lateStamp'
import prisma from '@/utils/prismaClient'
import { type Caso, type Efecto, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { cobro, orden } from '../../commission/_mundoComisiones'
import { conDireccion, mundoDelAsistente, porDentro } from './_mundo'

afterAll(async () => {
  if (!mundo.m) return
  const where = { venueId: mundo.m.venueId }
  await prisma.walletPassOutbox.deleteMany({ where })
  await prisma.stampReward.deleteMany({ where })
  await prisma.stampEvent.deleteMany({ where })
  await prisma.stampCard.deleteMany({ where })
  await prisma.loyaltyConfig.deleteMany({ where })
})
const mundo = mundoDelAsistente('cliente-en-venta', registerLateStampTools)
beforeAll(() => void conDireccion())
beforeEach(() => correo.mockClear())

type Clienta = Awaited<ReturnType<typeof clienta>>
let n = 0
const clienta = (nombre: string, mas: object = {}) =>
  prisma.customer.create({
    data: {
      venueId: mundo.m.venueId,
      firstName: nombre,
      lastName: 'Prueba',
      email: `d9-${nombre}-${++n}-${Date.now()}@ejemplo.test`,
      ...mas,
    },
  })
const programa = (mas: object) => {
  const datos = {
    active: false,
    stampsEnabled: false,
    pointsPerDollar: 2,
    pointsPerVisit: 5,
    maxStampsPerDay: 0,
    stampsRequired: 10,
    ...mas,
  }
  return prisma.loyaltyConfig.upsert({
    where: { venueId: mundo.m.venueId },
    create: { venueId: mundo.m.venueId, stampRewardLabel: 'Un café gratis', ...datos },
    update: datos,
  })
}
/** Una venta de $300 que cobró la dueña, sin cliente. */
async function venta({ hace = 0, abono, ...mas }: { hace?: number; abono?: number; customerName?: string; customerPhone?: string } = {}) {
  const id = await orden(mundo.m, { subtotal: 300 })
  const paymentId = await cobro(mundo.m, id, abono ?? 300, { staffId: mundo.m.owner, createdAt: new Date(Date.now() - hace) })
  const v = await prisma.order.update({
    where: { id },
    data: { ...mas, ...(abono && { status: 'CONFIRMED', paymentStatus: 'PARTIAL', paidAmount: abono, remainingBalance: 300 - abono }) },
  })
  const { timezone } = await prisma.venue.findUniqueOrThrow({ where: { id: mundo.m.venueId } })
  const cuando = formatInTimeZone(v.createdAt, timezone, "d 'de' MMMM 'de' yyyy 'a las' HH:mm", { locale: es })
  return { id, paymentId, folio: v.orderNumber, es: `La venta ${v.orderNumber} de $300.00, del ${cuando}, queda a nombre de` }
}
const quedaSuya = (v: { id: string }, ana: Clienta, antes: object = {}): Efecto[] => [
  {
    tabla: 'Order',
    es: { id: v.id, total: 300 },
    de: { customerId: null, customerName: null, customerEmail: null, ...antes },
    a: { customerId: ana.id, customerName: `${ana.firstName} Prueba`, customerEmail: ana.email },
  },
  { tabla: 'OrderCustomer', es: { orderId: v.id, customerId: ana.id }, a: { isPrimary: true } },
]
const suVisita = (v: { id: string }, ana: Clienta): Efecto[] => [
  { tabla: 'Customer', es: { id: ana.id }, de: { totalVisits: 0, totalSpent: 0 }, a: { totalVisits: 1, totalSpent: 300 } },
  { tabla: 'CustomerOrderMetric', es: { customerId: ana.id, orderId: v.id }, a: { amount: 300 } },
]
/** El rastro: los puntos y el sello quedan a nombre de quien confirma. */
const interno = async (ana: Clienta): Promise<NonNullable<Caso['interno']>> => {
  const { venueId, owner } = mundo.m
  const puesto = await prisma.staffVenue.findFirstOrThrow({ where: { venueId, staffId: owner }, select: { id: true } })
  return {
    ...porDentro('Order', ['loyaltyEligibleAt', 'loyaltyProcessedAt', 'loyaltyLastError'], 'la marca de que ya se le acreditó'),
    'Order.loyaltyStaffId': [owner, 'quien lo confirma'],
    'OrderCustomer.addedAt': 'la hora en que se le puso',
    ...porDentro('Customer', ['averageOrderValue', 'firstVisitAt', 'lastVisitAt'], 'las cuentas de su visita'),
    'LoyaltyTransaction.reason': 'la cuenta de esos puntos',
    'LoyaltyTransaction.visitBonusPoints': [5, 'los puntos por visita, ya sumados'],
    'LoyaltyTransaction.createdById': [puesto.id, 'quien lo confirma'],
    'StampEvent.createdById': [puesto.id, 'quien lo confirma'],
    WalletPassOutbox: 'el encargo de poner al día su tarjeta en el celular',
    'WalletPassOutbox.customerId': [ana.id, 'la tarjeta es suya'],
  }
}
/** Lo demás que trae la vista previa: el pedido repetido con su `confirm` y el sello en una palabra. */
const datos = (
  pedir: object,
  v: { folio: string },
  quien: string,
  sumaSello: string,
  motivo: string,
  minutosDesdeElCobro: number | null = 0,
) => ({
  confirmationArgs: { ...pedir, confirm: true },
  preview: { venta: v.folio, cliente: quien, cambioCliente: `Sin cliente → ${quien}`, sumaSello, motivo, minutosDesdeElCobro },
})
const ELEGIBLE = 'está pagada, dentro de las 24 h y sin otro cliente'
/** De cuántos sellos es su tarjeta: lo dice la respuesta aunque no haya ganado ninguno. */
const META = 10
const SIN_SELLOS = 'el negocio no tiene activa la tarjeta de sellos'
/** Lo que se contesta del sello, como lo lee también la caja. */
const loyalty = (mas: object = {}) => ({
  ...{ stampsEnabled: false, stamped: false, reason: null, stampsEarned: 0, stampsRequired: 10, rewardReady: false, saleCard: null },
  ...mas,
})
const listo = (v: { folio: string }, quien: string, comoQuedo: string, sello: object | null) => ({
  ...{ ok: true, venta: v.folio, cliente: quien, loyalty: sello },
  message: `Listo: la venta ${v.folio} quedó a nombre de ${quien}. ${comoQuedo}`,
})
const suSello = (v: { id: string }, ana: Clienta, van: number): Efecto[] => [
  { tabla: 'StampEvent', es: { orderId: v.id }, a: { type: 'EARN', quantity: 1 } },
  van > 1
    ? { tabla: 'StampCard', es: { customerId: ana.id }, de: { stampsEarned: van - 1 }, a: { stampsEarned: van } }
    : { tabla: 'StampCard', es: { customerId: ana.id }, a: { stampsEarned: 1, stampsRequired: 10 } },
]
const pedirCon = (v: { folio: string }, ana: Clienta) => ({ venueId: mundo.m.venueId, orderNumber: v.folio, customerId: ana.id })

ensena(
  'attach_customer_to_sale',
  'gana puntos y su primer sello; la venta traía otro nombre',
  ['venueId', 'orderNumber', 'customerId'],
  async () => {
    await programa({ active: true, stampsEnabled: true })
    const ana = await clienta('Ana')
    const v = await venta({ customerName: 'Mesa de Juan' })
    const [cabecera, suLiga] = quedaSuya(v, ana, { customerName: 'Mesa de Juan' })
    const pedir = pedirCon(v, ana)
    return {
      c: mundo.c,
      interno: await interno(ana),
      conocidos: [mundo.m.venueId, META],
      pedir,
      mensaje: [
        { dice: `${v.es} Ana Prueba.`, guarda: [cabecera, suLiga] },
        { dice: 'Hoy dice «Mesa de Juan»: se cambia por su nombre, su teléfono y su correo.', guarda: cabecera },
        { dice: 'Le cuenta como visita y como compra de $300.00.', guarda: suVisita(v, ana) },
        {
          dice: 'Hoy gana, como mínimo, 605 puntos y 1 sello; con una promoción activa puede ganar más.',
          guarda: [
            { tabla: 'LoyaltyTransaction', es: { orderId: v.id, customerId: ana.id }, a: { type: 'EARN', points: 605 } },
            { tabla: 'Customer', es: { id: ana.id }, de: { loyaltyPoints: 0 }, a: { loyaltyPoints: 605 } },
            suSello(v, ana, 1)[0],
          ],
        },
        { dice: 'Con ese sello su tarjeta llega al menos a 1 de 10.', guarda: suSello(v, ana, 1)[1] },
        {
          dice: 'Es su primer sello: se le manda un correo con su tarjeta, y aquí no se confirma que le llegue.',
          regla: 'sale después de guardar; se comprueba en `mandado`',
        },
      ],
      datos: datos(pedir, v, 'Ana Prueba', 'sí', ELEGIBLE),
      mandado: { leer: () => correo.mock.calls, es: [['sendWalletPassEmail', ana.email]] },
      contesta: listo(
        v,
        'Ana Prueba',
        'Le contó como visita. Ganó 605 puntos y 1 sello. Su tarjeta va en 1 de 10.',
        loyalty({
          ...{ stampsEnabled: true, stamped: true, stampsEarned: 1, stampsAdded: 1, promotionName: null },
          saleCard: { stampsEarned: 1, stampsRequired: 10, completed: false, rewardLabel: 'Un café gratis', rewardPending: false },
        }),
      ),
    }
  },
)

ensena(
  'assign_customer_to_paid_sale',
  'el sello completa su tarjeta y gana el premio; ya la acompañaba otra persona',
  ['venueId', 'orderNumber', 'customerId'],
  async () => {
    const { venueId } = mundo.m
    await programa({ stampsEnabled: true })
    const [ana, beto] = [await clienta('Ana'), await clienta('Beto')]
    const antes = await venta()
    const tarjeta = await prisma.stampCard.create({ data: { venueId, customerId: ana.id, cycle: 1, stampsEarned: 9, stampsRequired: 10 } })
    await prisma.stampEvent.create({
      data: {
        venueId,
        stampCardId: tarjeta.id,
        orderId: antes.id,
        type: 'EARN',
        quantity: 9,
        createdAt: new Date(Date.now() - 40 * 3_600_000),
      },
    })
    const v = await venta()
    await prisma.orderCustomer.create({ data: { orderId: v.id, customerId: beto.id, isPrimary: false } })
    const pedir = pedirCon(v, ana)
    return {
      c: mundo.c,
      interno: {
        ...(await interno(ana)),
        'StampReward.status': ['PENDING', 'todavía no lo usa'],
        'StampReward.rewardType': 'cómo se entrega ese premio',
        'StampCard.completedAt': 'la hora en que la completó',
      },
      conocidos: [venueId, tarjeta.id],
      pedir,
      mensaje: [
        { dice: `${v.es} Ana Prueba.`, guarda: quedaSuya(v, ana) },
        { dice: 'Le cuenta como visita y como compra de $300.00.', guarda: suVisita(v, ana) },
        { dice: 'Hoy gana, como mínimo, 1 sello; con una promoción activa puede ganar más.', guarda: suSello(v, ana, 10) },
        {
          dice: 'Con ese sello completa su tarjeta y gana «Un café gratis».',
          guarda: [
            { tabla: 'StampReward', es: { customerId: ana.id }, a: { rewardLabel: 'Un café gratis' } },
            // La siguiente empieza de cero.
            { tabla: 'StampCard', es: { customerId: ana.id, cycle: 2 }, a: { stampsRequired: 10 } },
          ],
        },
        { dice: 'También le cuenta como visita a 1 persona más que ya estaba en la venta.', guarda: suVisita(v, beto) },
      ],
      datos: datos(pedir, v, 'Ana Prueba', 'sí', ELEGIBLE),
      mandado: { leer: () => correo.mock.calls, es: [] },
      contesta: listo(
        v,
        'Ana Prueba',
        'Le contó como visita. Ganó 1 sello. Completó su tarjeta: ganó «Un café gratis».',
        loyalty({
          ...{ stampsEnabled: true, stamped: true, rewardReady: true, stampsAdded: 1, promotionName: null },
          saleCard: { stampsEarned: 10, stampsRequired: 10, completed: true, rewardLabel: 'Un café gratis', rewardPending: true },
        }),
      ),
    }
  },
)

ensena('assign_customer_to_paid_sale', 'se cobró hace dos días, buscada por su pago', ['venueId', 'paymentId', 'customerId'], async () => {
  await programa({ active: true, stampsEnabled: true })
  const ana = await clienta('Ana', { phone: '5512345678' })
  const v = await venta({ hace: 48 * 3_600_000, customerPhone: '5587654321' })
  const pedir = { venueId: mundo.m.venueId, paymentId: v.paymentId, customerId: ana.id }
  const suya = quedaSuya(v, ana)
  return {
    c: mundo.c,
    interno: await interno(ana),
    conocidos: [mundo.m.venueId, META],
    pedir,
    mensaje: [
      { dice: `${v.es} Ana Prueba.`, guarda: suya },
      {
        dice: 'El teléfono y el correo que hoy trae se cambian por los suyos.',
        guarda: { tabla: 'Order', es: { id: v.id }, de: { customerPhone: '5587654321' }, a: { customerPhone: '5512345678' } },
      },
      {
        dice: 'No le cuenta como visita ni gana puntos ni sellos: pasaron más de 24 h desde el cobro.',
        sigueIgual: { tabla: 'Customer', es: { id: ana.id, totalVisits: 0, loyaltyPoints: 0 } },
      },
    ],
    datos: datos(pedir, v, 'Ana Prueba', 'no', 'pasaron más de 24 h desde el cobro', 48 * 60),
    contesta: listo(
      v,
      'Ana Prueba',
      'No le contó como visita ni ganó puntos ni sellos.',
      loyalty({ stampsEnabled: true, reason: 'WINDOW_EXPIRED' }),
    ),
  }
})

ensena('attach_customer_to_sale', 'cuenta con un abono, sin cobrar completa', ['venueId', 'orderNumber', 'customerId'], async () => {
  await programa({ active: true })
  const ana = await clienta('Ana')
  const v = await venta({ abono: 100 })
  const pedir = pedirCon(v, ana)
  return {
    c: mundo.c,
    interno: await interno(ana),
    conocidos: [mundo.m.venueId, META],
    pedir,
    mensaje: [
      { dice: `${v.es} Ana Prueba.`, guarda: quedaSuya(v, ana) },
      { dice: 'Su visita y lo que gane se acreditan cuando se cobre completa.', regla: 'lo acredita el cobro que la salde' },
    ],
    datos: datos(pedir, v, 'Ana Prueba', 'no', SIN_SELLOS),
    contesta: listo(v, 'Ana Prueba', 'Su visita y lo que gane se acreditan cuando se cobre completa.', null),
  }
})

ensena('attach_customer_to_sale', 'el negocio no tiene puntos ni sellos', ['venueId', 'paymentId', 'customerId'], async () => {
  await programa({})
  const ana = await clienta('Ana')
  const v = await venta()
  const pedir = { venueId: mundo.m.venueId, paymentId: v.paymentId, customerId: ana.id }
  return {
    c: mundo.c,
    interno: await interno(ana),
    conocidos: [mundo.m.venueId, META],
    pedir,
    mensaje: [
      { dice: `${v.es} Ana Prueba.`, guarda: quedaSuya(v, ana) },
      { dice: 'Le cuenta como visita y como compra de $300.00.', guarda: suVisita(v, ana) },
    ],
    datos: datos(pedir, v, 'Ana Prueba', 'no', SIN_SELLOS),
    contesta: listo(v, 'Ana Prueba', 'Le contó como visita.', loyalty()),
  }
})

ensena(
  'attach_customer_to_sale',
  'ya era suya, pero sus puntos no se le acreditaron: se completan',
  ['venueId', 'orderNumber', 'customerId'],
  async () => {
    await programa({ active: true })
    const ana = await clienta('Ana')
    const v = await venta()
    await prisma.orderCustomer.create({ data: { orderId: v.id, customerId: ana.id, isPrimary: true } })
    await prisma.order.update({ where: { id: v.id }, data: { customerId: ana.id, customerName: 'Ana Prueba', customerEmail: ana.email } })
    const pedir = pedirCon(v, ana)
    const suyos = datos(pedir, v, 'Ana Prueba', 'no', SIN_SELLOS)
    return {
      c: mundo.c,
      interno: await interno(ana),
      conocidos: [mundo.m.venueId, META],
      pedir,
      mensaje: [
        {
          dice: v.es.replace('queda a nombre de', 'ya está a nombre de Ana Prueba.'),
          sigueIgual: { tabla: 'Order', es: { id: v.id, customerId: ana.id, total: 300 } },
        },
        { dice: 'No le contó como visita ni ganó puntos ni sellos.', regla: 'cómo está hoy' },
        {
          dice: 'Hoy le falta, como mínimo, su visita y 605 puntos: al confirmar se le acredita lo que todavía le toque, sin repetir lo que ya ganó.',
          guarda: [
            suVisita(v, ana)[1],
            { tabla: 'LoyaltyTransaction', es: { orderId: v.id, customerId: ana.id }, a: { type: 'EARN', points: 605 } },
            {
              ...{ tabla: 'Customer', es: { id: ana.id } },
              ...{ de: { loyaltyPoints: 0, totalVisits: 0, totalSpent: 0 }, a: { loyaltyPoints: 605, totalVisits: 1, totalSpent: 300 } },
            },
          ],
        },
      ],
      datos: { ...suyos, preview: { ...suyos.preview, cambioCliente: 'Ana Prueba → Ana Prueba' } },
      contesta: listo(v, 'Ana Prueba', 'Le contó como visita. Ganó 605 puntos.', loyalty()),
    }
  },
)

ensena(
  'attach_customer_to_sale',
  'ya era suya y ya ganó sus puntos; le falta su primer sello',
  ['venueId', 'orderNumber', 'customerId'],
  async () => {
    // Ganó 300 puntos con la regla de antes; hoy esa venta daría 605 (Codex dinero r3 #5).
    await programa({ active: true, stampsEnabled: true })
    const ana = await clienta('Ana')
    const v = await venta()
    await prisma.orderCustomer.create({ data: { orderId: v.id, customerId: ana.id, isPrimary: true } })
    await prisma.order.update({ where: { id: v.id }, data: { customerId: ana.id, customerName: 'Ana Prueba', customerEmail: ana.email } })
    await prisma.customerOrderMetric.create({ data: { customerId: ana.id, orderId: v.id, venueId: mundo.m.venueId, amount: 300 } })
    await prisma.loyaltyTransaction.create({ data: { customerId: ana.id, orderId: v.id, type: 'EARN', points: 300 } })
    await prisma.customer.update({ where: { id: ana.id }, data: { loyaltyPoints: 300, totalVisits: 1, totalSpent: 300 } })
    const pedir = pedirCon(v, ana)
    const suyos = datos(pedir, v, 'Ana Prueba', 'sí', ELEGIBLE)
    return {
      c: mundo.c,
      interno: await interno(ana),
      conocidos: [mundo.m.venueId, META],
      pedir,
      mensaje: [
        {
          dice: v.es.replace('queda a nombre de', 'ya está a nombre de Ana Prueba.'),
          sigueIgual: { tabla: 'Order', es: { id: v.id, customerId: ana.id, total: 300 } },
        },
        { dice: 'Le contó como visita. Ganó 300 puntos.', sigueIgual: { tabla: 'Customer', es: { id: ana.id, loyaltyPoints: 300 } } },
        {
          dice: 'Hoy le falta, como mínimo, 1 sello: al confirmar se le acredita lo que todavía le toque, sin repetir lo que ya ganó.',
          guarda: suSello(v, ana, 1)[0],
        },
        { dice: 'Con ese sello su tarjeta llega al menos a 1 de 10.', guarda: suSello(v, ana, 1)[1] },
        {
          dice: 'Es su primer sello: se le manda un correo con su tarjeta, y aquí no se confirma que le llegue.',
          regla: 'sale después de guardar; se comprueba en `mandado`',
        },
      ],
      datos: { ...suyos, preview: { ...suyos.preview, cambioCliente: 'Ana Prueba → Ana Prueba' } },
      mandado: { leer: () => correo.mock.calls, es: [['sendWalletPassEmail', ana.email]] },
      contesta: listo(
        v,
        'Ana Prueba',
        'Le contó como visita. Ganó 300 puntos y 1 sello. Su tarjeta va en 1 de 10.',
        loyalty({
          ...{ stampsEnabled: true, stamped: true, stampsEarned: 1, stampsAdded: 1, promotionName: null },
          saleCard: { stampsEarned: 1, stampsRequired: 10, completed: false, rewardLabel: 'Un café gratis', rewardPending: false },
        }),
      ),
    }
  },
)

describe('lo que no se puede o ya no es', () => {
  const HERRAMIENTA = 'attach_customer_to_sale'
  const deQuienEs = (id: string) => prisma.order.findUniqueOrThrow({ where: { id }, select: { customerId: true } })

  it('🔴 ya es suya y ya ganó lo suyo: conserva sus dos pasos y no le da nada dos veces', async () => {
    await programa({ active: true })
    const ana = await clienta('Ana')
    const v = await venta()
    const vista = await mundo.c.call(HERRAMIENTA, pedirCon(v, ana))
    await mundo.c.call(HERRAMIENTA, { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken })
    const otra = await mundo.c.call(HERRAMIENTA, pedirCon(v, ana))
    expect(otra).toMatchObject({ ok: false, requiresConfirmation: true, preview: { cambioCliente: 'Ana Prueba → Ana Prueba' } })
    expect(otra.message).toContain('ya está a nombre de Ana Prueba. Le contó como visita. Ganó 605 puntos. No encontré que le falte nada.')
    expect(otra.message).not.toMatch(/Hoy gana|le falta,/)
    const si = { ...otra.confirmationArguments, confirm: true, confirmationToken: otra.confirmationToken }
    expect(await mundo.c.call(HERRAMIENTA, si)).toMatchObject({ ok: true })
    expect(await prisma.customer.findUniqueOrThrow({ where: { id: ana.id } })).toMatchObject({ totalVisits: 1, loyaltyPoints: 605 })
  })

  it('🔴 la venta nueva de un cambio, sin sus compras al día: dice que faltan, y se le suman sin contarle otra visita', async () => {
    const { venueId, owner } = mundo.m
    await programa({})
    const ana = await clienta('Ana')
    const [vieja, v] = [await venta(), await venta()]
    await prisma.exchange.create({
      data: {
        ...{ venueId, idempotencyKey: `d9-${++n}-${Date.now()}`, requestHash: 'x', status: 'NEEDS_REVIEW', settlementKind: 'COLLECT' },
        ...{ originalOrderId: vieja.id, originalPaymentId: vieja.paymentId, newOrderId: v.id, lines: {}, staffId: owner },
        ...{ returnedAmount: 0, takenAmount: 300, differenceAmount: 300 },
      },
    })
    await prisma.orderCustomer.create({ data: { orderId: v.id, customerId: ana.id, isPrimary: true } })
    await prisma.order.update({ where: { id: v.id }, data: { customerId: ana.id, customerName: 'Ana Prueba', customerEmail: ana.email } })
    const vista = await mundo.c.call(HERRAMIENTA, pedirCon(v, ana))
    expect(vista.message).toContain('Hoy le falta $300.00 en sus compras: al confirmar se le acredita lo que todavía le toque')
    const si = { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken }
    expect(await mundo.c.call(HERRAMIENTA, si)).toMatchObject({ ok: true })
    const quedo = await prisma.customer.findUniqueOrThrow({ where: { id: ana.id } })
    expect([quedo.totalVisits, Number(quedo.totalSpent)]).toEqual([0, 300])
    // Con lo suyo todavía pendiente tampoco le promete la visita (Codex dinero r5).
    await prisma.customerOrderMetric.deleteMany({ where: { orderId: v.id } })
    await prisma.order.update({ where: { id: v.id }, data: { loyaltyEligibleAt: new Date(), loyaltyProcessedAt: null } })
    const pendiente = (await mundo.c.call(HERRAMIENTA, pedirCon(v, ana))).message
    expect(pendiente).toContain('Lo que gane se acredita solo en unos minutos.')
    expect(pendiente).not.toMatch(/su visita/i)
    await prisma.exchange.deleteMany({ where: { newOrderId: v.id } })
  })

  it.each([
    ['ya cobrada', {}],
    ['sin cobrar completa', { abono: 100 }],
  ])('🔴 otra persona quedó en la venta mientras confirmaba (%s): no se le quita', async (_caso, mas) => {
    const [ana, beto] = [await clienta('Ana'), await clienta('Beto')]
    const v = await venta(mas)
    const vista = await mundo.c.call(HERRAMIENTA, pedirCon(v, ana))
    await prisma.orderCustomer.create({ data: { orderId: v.id, customerId: beto.id, isPrimary: true } })
    await prisma.order.update({ where: { id: v.id }, data: { customerId: beto.id } })
    expect(
      await mundo.c.call(HERRAMIENTA, { ...vista.confirmationArguments, confirm: true, confirmationToken: vista.confirmationToken }),
    ).toEqual({ ok: false, error: 'Esta venta ya tiene un cliente asignado y no se puede reemplazar.' })
    expect(await deQuienEs(v.id)).toEqual({ customerId: beto.id })
  })
})
