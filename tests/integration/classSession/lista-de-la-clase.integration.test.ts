/**
 * La lista de una clase dice quién llegó y con qué entró cada persona (hz:99e19f75:D14), contra Postgres de verdad: una clase con una persona
 * de cada tipo. Lo que no quedó ligado a la reserva no se adivina: dice «nada registrado», nunca «debe».
 *
 * 🔴 Las cuentas se hacen con los caminos de verdad (llegada, cobro, cortesía, reembolso, separar, juntar): una devolución no cambia
 * `paymentStatus` y una cortesía deja la cuenta PAID, así que sembrar el estado a mano prueba algo que nunca pasa.
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import { getClassSession } from '@/services/dashboard/classSession.dashboard.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import { updateProduct } from '@/services/dashboard/product.dashboard.service'
import { rescheduleClassReservation } from '@/services/dashboard/reservation.dashboard.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { compOrderItem, compWholeOrder } from '@/services/mobile/comp-item.mobile.service'
import { createOrderWithItems, mergeOrders, payCashOrder, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { checkInReservationAndOpenOrder, deshacerLlegada } from '@/services/reservation/checkIn.service'
import { previewUndoNoShow, undoNoShow } from '@/services/reservation/undoNoShow.service'
import { addItemsToOrder, compItems } from '@/services/tpv/order.tpv.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

const RUN = `lista-${Date.now()}-${process.pid}`
const EMPIEZA = new Date('2026-12-02T15:00:00Z')
const TERMINA = new Date('2026-12-02T16:00:00Z')
const LLEGO = new Date('2026-12-02T14:52:00Z')

let orgId: string
let venueId: string
let clase: string
let yoga: string
let agua: string
let staffId: string
let conexion: string
const saldos: Record<'ocho' | 'ilimitado', { customerId: string; creditPackPurchaseId: string; creditItemBalanceId: string }> = {} as any

async function persona(guestName: string, extra: Partial<Prisma.ReservationUncheckedCreateInput> = {}) {
  const r = await prisma.reservation.create({
    data: {
      venueId,
      classSessionId: clase,
      productId: yoga,
      startsAt: EMPIEZA,
      endsAt: TERMINA,
      blockedEndsAt: TERMINA,
      duration: 60,
      status: 'CONFIRMED',
      confirmationCode: randomUUID().slice(0, 12),
      guestName,
      ...extra,
    },
  })
  return r.id
}
const movimiento = (reservationId: string, paquete: keyof typeof saldos, type: 'REDEEM' | 'REFUND', quantity: number) =>
  prisma.creditTransaction.create({ data: { venueId, reservationId, ...saldos[paquete], type, quantity } })

/** RECEPCIÓN marca su llegada y nace su cuenta de $250. */
const llega = async (reservationId: string) => {
  const actor = { type: 'HUMAN' as const, staffId }
  const { orderId } = await checkInReservationAndOpenOrder({ reservationId, venueId, actor, source: 'DASHBOARD', now: LLEGO })
  return orderId!
}
const cobra = (orderId: string, pesos: number, propina = 0) =>
  payCashOrder(venueId, orderId, { amount: pesos * 100, tip: propina * 100, staffId, idempotencyKey: randomUUID() } as any)
/** Por importe («Incluir propina» desmarcada, o marcada, que es como viene) o por artículo. */
const devuelve = async (orderId: string, que: { pesos: number; conPropina?: boolean } | { items: string[] }) => {
  // El primer cobro: con dos y sin orden, a ratos tomaba la copia de $250 y no alcanzaba para devolver $300.
  const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId, type: { not: 'REFUND' } }, orderBy: { id: 'asc' } })
  const parte =
    'pesos' in que
      ? { amount: que.pesos * 100, ...(que.conPropina ? {} : { tipRefundCents: 0 }) }
      : { items: que.items.map(orderItemId => ({ orderItemId })) }
  await issueRefund({ venueId, paymentId, ...parte, reason: 'RETURNED_GOODS', staffId })
}
const version = async (orderId: string) => (await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).version
const renglon = async (orderId: string, productId: string) =>
  (await prisma.orderItem.findFirstOrThrow({ where: { orderId, productId }, select: { id: true } })).id
/** Su cuenta de la llegada con la clase ($250) y además un agua ($50). */
const llegaYPideAgua = async (guestName: string) => {
  const orderId = await llega(await persona(guestName))
  await addItemsToOrder(venueId, orderId, [{ productId: agua, quantity: 1 }] as any, await version(orderId), true)
  return orderId
}
/** «Inscribir y cobrar» en la caja: la venta nace ligada a la reserva, con su clase y un agua. */
const inscribeYCobra = async (guestName: string, clase: object, reserva: object = {}) => {
  const items = [
    { productId: yoga, quantity: 1, ...clase },
    { productId: agua, quantity: 1 },
  ]
  const venta = {
    staffId,
    performedBy: staffId,
    canCompItems: true,
    source: 'AVOQADO_ANDROID',
    orderType: 'TAKEOUT',
    items,
    externalId: randomUUID(),
    reservationId: await persona(guestName, reserva),
  }
  return (await createOrderWithItems(venueId, venta as any)).id
}
const enLinea = {
  depositAmount: 250,
  depositStatus: 'PAID',
  depositPaidAt: new Date('2026-12-01T15:00:00Z'),
} satisfies Partial<Prisma.ReservationUncheckedCreateInput>

async function paquete(clave: keyof typeof saldos, name: string, cantidad: number, unlimited: boolean) {
  const customerId = (await prisma.customer.create({ data: { venueId, firstName: clave } })).id
  const pack = await prisma.creditPack.create({ data: { venueId, name, price: 1500 } })
  const compra = await prisma.creditPackPurchase.create({
    data: {
      venueId,
      customerId,
      creditPackId: pack.id,
      amountPaid: 1500,
      itemBalances: { create: { productId: yoga, originalQuantity: cantidad, remainingQuantity: cantidad, unlimited } },
    },
    include: { itemBalances: true },
  })
  saldos[clave] = { customerId, creditPackPurchaseId: compra.id, creditItemBalanceId: compra.itemBalances[0].id }
}

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: RUN, email: `${RUN}@example.test`, phone: '5550000000' } })).id
  venueId = (await prisma.venue.create({ data: { name: RUN, slug: RUN, organizationId: orgId, timezone: 'America/Mexico_City' } })).id
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Clases', slug: `clases-${RUN}` } })
  yoga = (
    await prisma.product.create({
      data: { venueId, sku: `yoga-${RUN}`, name: 'Yoga', type: 'CLASS', price: 250, categoryId: categoria.id },
    })
  ).id
  agua = (await prisma.product.create({ data: { venueId, sku: `agua-${RUN}`, name: 'Agua', price: 50, categoryId: categoria.id } })).id
  staffId = (
    await prisma.staff.create({
      data: {
        email: `${RUN}@staff.test`,
        firstName: 'Recepción',
        lastName: 'ITEST',
        venues: { create: { venueId, role: 'MANAGER', active: true } },
      },
    })
  ).id
  clase = (
    await prisma.classSession.create({ data: { venueId, productId: yoga, startsAt: EMPIEZA, endsAt: TERMINA, duration: 60, capacity: 30 } })
  ).id
  conexion = (await prisma.aggregatorConnection.create({ data: { venueId, provider: 'TOTALPASS', webhookToken: `tok-${RUN}` } })).id
  await paquete('ocho', 'Paquete 8 clases', 8, false)
  await paquete('ilimitado', 'Ilimitado mensual', 99_999, true)

  await movimiento(await persona('Paquete', { status: 'CHECKED_IN', checkedInAt: LLEGO }), 'ocho', 'REDEEM', -1)
  await movimiento(await persona('Ilimitado'), 'ilimitado', 'REDEEM', -1)
  await movimiento(await persona('Dos lugares, un crédito', { partySize: 2 }), 'ocho', 'REDEEM', -1)
  const devuelta = await persona('Crédito devuelto')
  await movimiento(devuelta, 'ocho', 'REDEEM', -1)
  await movimiento(devuelta, 'ocho', 'REFUND', 1)
  const tardia = await persona('Cancelación tardía de otra vez')
  await movimiento(tardia, 'ocho', 'REDEEM', -1)
  await movimiento(tardia, 'ocho', 'REFUND', 0) // marca, no devolución
  // Paquete y además su cuenta de la llegada abierta en $0: manda el paquete.
  const conCuentaEnCero = await persona('Paquete con cuenta en cero')
  await movimiento(conCuentaEnCero, 'ocho', 'REDEEM', -1)
  await llega(conCuentaEnCero)

  await cobra(await llega(await persona('Cuenta pagada')), 250)
  await cobra(await llega(await persona('Cuenta con abono')), 100)
  await llega(await persona('Cuenta sin cobrar'))

  const devueltaToda = await llega(await persona('Pagó y se le devolvió todo'))
  await cobra(devueltaToda, 250)
  await devuelve(devueltaToda, { pesos: 250 })
  const abonoDevuelto = await llega(await persona('Abono devuelto'))
  await cobra(abonoDevuelto, 100)
  await devuelve(abonoDevuelto, { pesos: 100 })
  const abonoConPropina = await llega(await persona('Abono con propina, devuelto con «Incluir propina» marcada'))
  await cobra(abonoConPropina, 100, 10)
  await devuelve(abonoConPropina, { pesos: 100, conPropina: true })
  const devueltaLaClase = await llegaYPideAgua('Se le devolvió la clase, no el agua')
  await cobra(devueltaLaClase, 300)
  await devuelve(devueltaLaClase, { items: [await renglon(devueltaLaClase, yoga)] })
  const devueltaElAgua = await llegaYPideAgua('Se le devolvió el agua, no la clase')
  await cobra(devueltaElAgua, 300)
  await devuelve(devueltaElAgua, { items: [await renglon(devueltaElAgua, agua)] })

  const cortesia = await llega(await persona('Cortesía en toda la cuenta'))
  await compWholeOrder({ venueId, orderId: cortesia, reason: 'Cortesía', staffId })
  await cobra(cortesia, 0)
  const cortesiaDeLaClase = await llegaYPideAgua('Cortesía sólo en la clase, pagó el agua')
  await compOrderItem({ venueId, orderId: cortesiaDeLaClase, itemId: await renglon(cortesiaDeLaClase, yoga), reason: 'Cortesía', staffId })
  await cobra(cortesiaDeLaClase, 50)

  await cobra(await inscribeYCobra('Cortesía de la clase desde la caja, pagó el agua', { isCortesia: true, cortesiaReason: 'Prueba' }), 50)
  await cobra(await inscribeYCobra('Clase y agua cobradas en la caja', {}), 300)
  const enTerminal = await llegaYPideAgua('Cortesía de la clase desde la terminal, pagó el agua')
  await compItems(venueId, enTerminal, {
    itemIds: [await renglon(enTerminal, yoga)],
    reason: 'Prueba',
    staffId,
    expectedVersion: await version(enTerminal),
  } as any)
  await cobra(enTerminal, 50)

  const conPropina = await llega(await persona('Se le devolvió la clase, no la propina'))
  await cobra(conPropina, 250, 25)
  await devuelve(conPropina, { pesos: 250 })
  const propinaMarcada = await llega(await persona('Le devolvieron $250 con «Incluir propina» marcada'))
  await cobra(propinaMarcada, 250, 25)
  await devuelve(propinaMarcada, { pesos: 250, conPropina: true })
  const porError = await persona('Llegada marcada por error, con cortesía, y deshecha')
  const suelta = await llega(porError)
  await compWholeOrder({ venueId, orderId: suelta, reason: 'Cortesía', staffId })
  await cobra(suelta, 0)
  await deshacerLlegada({ reservationId: porError, venueId, actor: { type: 'HUMAN', staffId }, source: 'DASHBOARD', now: LLEGO })
  const porImporte = await llegaYPideAgua('Se le devolvió la clase por importe, no el agua')
  await cobra(porImporte, 300)
  await devuelve(porImporte, { pesos: 250 })
  const aguaPorImporte = await llegaYPideAgua('Se le devolvió el agua por importe, no la clase')
  await cobra(aguaPorImporte, 300)
  await devuelve(aguaPorImporte, { pesos: 50 })

  const separada = await llegaYPideAgua('La clase se pasó a otra cuenta sin cobrar')
  await splitOrderItems(venueId, separada, [await renglon(separada, yoga)], staffId)
  await cobra(separada, 50)
  const separadaYPagada = await llegaYPideAgua('La clase se pasó a otra cuenta y ahí se pagó')
  const { created } = await splitOrderItems(venueId, separadaYPagada, [await renglon(separadaYPagada, yoga)], staffId)
  await cobra(created.id, 250)
  const [juntada, destino] = [
    await llega(await persona('Cuenta juntada con otra')),
    await llega(await persona('La que la recibió, de cortesía')),
  ]
  const regalada = await renglon(destino, yoga)
  await mergeOrders(venueId, destino, juntada, staffId)
  await compOrderItem({ venueId, orderId: destino, itemId: regalada, reason: 'Cortesía', staffId })
  await cobra(destino, 250)

  await persona('Pagó en línea', enLinea)
  await llega(await persona('Pagó en línea y ya llegó', enLinea))
  await persona('Anticipo que cubre una parte', { ...enLinea, depositAmount: 100 })
  await llega(await persona('Anticipo de una parte y ya llegó', { ...enLinea, depositAmount: 100 }))
  // hz:0e9fdf20:D1: el anticipo que pidió el personal, devolviéndose con la reserva viva.
  const anticipo = { ...enLinea, depositAmount: 100, depositRequestedAt: enLinea.depositPaidAt }
  await persona('Anticipo que ya le devuelven', { ...anticipo, refundStatus: 'PENDING' })
  // Y ya contestaron que en la caja se cobró: todo (el anticipo se devuelve) o sólo lo que faltaba.
  const contestada = { status: 'CHECKED_IN', checkedInAt: LLEGO, depositSettledAt: LLEGO } as const
  await persona('En la caja le cobraron todo', { ...anticipo, ...contestada, refundStatus: 'SUCCEEDED' })
  await persona('En la caja le cobraron lo que faltaba', { ...anticipo, ...contestada })
  const conAbono = await persona('Le cobraron lo que faltaba en su cuenta, que nació por el total')
  await cobra(await llega(conAbono), 150)
  await prisma.reservation.update({ where: { id: conAbono }, data: { ...anticipo, depositSettledAt: LLEGO } })
  const cobradaYDevuelta = await persona('Le cobraron todo y luego se lo devolvieron')
  const suCuenta = await llega(cobradaYDevuelta)
  await cobra(suCuenta, 250)
  await devuelve(suCuenta, { pesos: 250 })
  await prisma.reservation.update({
    where: { id: cobradaYDevuelta },
    data: { ...anticipo, depositSettledAt: LLEGO, refundStatus: 'SUCCEEDED' },
  })
  await persona('Tarjeta apartada', { depositStatus: 'CARD_HOLD', depositAmount: 250 })
  await persona('Gratis', { depositAmount: 0 })
  await persona('Nada', { status: 'PENDING' })
  const pase = await persona('Pase')
  await prisma.aggregatorBooking.create({
    data: {
      connectionId: conexion,
      venueId,
      provider: 'TOTALPASS',
      externalBookingId: `b-${RUN}`,
      externalUserId: 'u',
      decision: 'ACCEPTED',
      reservationId: pase,
    },
  })

  await movimiento(await persona('Completada', { status: 'COMPLETED', checkedInAt: LLEGO }), 'ocho', 'REDEEM', -1)
  await movimiento(await persona('Faltó y perdió su clase', { status: 'NO_SHOW', noShowAt: TERMINA }), 'ocho', 'REDEEM', -1)
  await persona('Canceló', { status: 'CANCELLED' })
})

afterAll(async () => {
  // 🔴 Sin fixture no se limpia NADA. Cada paso aparte: un residuo no debe tapar el resultado de la prueba.
  const paso = (fn: () => Promise<unknown>) => fn().catch(() => {})
  if (venueId) {
    await paso(() => prisma.paymentEffect.deleteMany({ where: { venueId } }))
    await paso(() => prisma.paymentAllocation.deleteMany({ where: { order: { venueId } } }))
    await paso(() => prisma.payment.deleteMany({ where: { venueId } }))
    await paso(() => prisma.orderItem.deleteMany({ where: { order: { venueId } } }))
    await paso(() => prisma.order.deleteMany({ where: { venueId } }))
    await paso(() => prisma.creditTransaction.deleteMany({ where: { venueId } }))
    await paso(() => prisma.creditPackPurchase.deleteMany({ where: { venueId } }))
    await paso(() => prisma.creditPack.deleteMany({ where: { venueId } }))
    await paso(() => prisma.aggregatorBooking.deleteMany({ where: { venueId } }))
    await paso(() => prisma.aggregatorConnection.deleteMany({ where: { venueId } }))
    await paso(() => prisma.activityLog.deleteMany({ where: { venueId } }))
    await paso(() => prisma.idempotencyRequest.deleteMany({ where: { organizationId: orgId } }))
    await paso(() => prisma.reservation.deleteMany({ where: { venueId } }))
    await paso(() => prisma.classSession.deleteMany({ where: { venueId } }))
    await paso(() => prisma.venueTenderTypeRevision.deleteMany({ where: { tenderType: { venueId } } }))
    await paso(() => prisma.venueTenderType.deleteMany({ where: { venueId } }))
    await paso(() => prisma.product.deleteMany({ where: { venueId } }))
    await paso(() => prisma.menuCategory.deleteMany({ where: { venueId } }))
    await paso(() => prisma.customer.deleteMany({ where: { venueId } }))
    await paso(() => prisma.staffVenue.deleteMany({ where: { venueId } }))
    await paso(() => prisma.venue.deleteMany({ where: { id: venueId } }))
  }
  if (staffId) await paso(() => prisma.staff.deleteMany({ where: { id: staffId } }))
  if (orgId) await paso(() => prisma.organization.deleteMany({ where: { id: orgId } }))
  await prisma.$disconnect()
})

const PAQUETE = (packName: string, coveredSeats = 1) => ({ kind: 'CREDIT_PACK', packName, coveredSeats })

describe('la lista de una clase', () => {
  it('dice con qué entró cada persona, y no adivina lo que no quedó ligado', async () => {
    const { reservations } = await getClassSession(venueId, clase)
    expect(Object.fromEntries(reservations.map(r => [r.guestName, r.access]))).toEqual({
      Paquete: PAQUETE('Paquete 8 clases'),
      Ilimitado: PAQUETE('Ilimitado mensual'),
      'Dos lugares, un crédito': PAQUETE('Paquete 8 clases'),
      'Crédito devuelto': { kind: 'NONE' },
      'Cancelación tardía de otra vez': PAQUETE('Paquete 8 clases'),
      'Paquete con cuenta en cero': PAQUETE('Paquete 8 clases'),
      'Cuenta pagada': { kind: 'PAID_ORDER' },
      'Cuenta con abono': { kind: 'PARTIAL_ORDER' },
      'Cuenta sin cobrar': { kind: 'NONE' },
      'Pagó y se le devolvió todo': { kind: 'REFUNDED' },
      'Abono devuelto': { kind: 'REFUNDED' },
      'Abono con propina, devuelto con «Incluir propina» marcada': { kind: 'REFUNDED' },
      'Se le devolvió la clase, no el agua': { kind: 'REFUNDED' },
      'Se le devolvió el agua, no la clase': { kind: 'PAID_ORDER' },
      'Cortesía en toda la cuenta': { kind: 'NO_CHARGE' },
      'Cortesía sólo en la clase, pagó el agua': { kind: 'NO_CHARGE' },
      'Cortesía de la clase desde la caja, pagó el agua': { kind: 'NO_CHARGE' },
      'Clase y agua cobradas en la caja': { kind: 'PAID_ORDER' },
      'Cortesía de la clase desde la terminal, pagó el agua': { kind: 'NO_CHARGE' },
      'Se le devolvió la clase, no la propina': { kind: 'REFUNDED' },
      'Le devolvieron $250 con «Incluir propina» marcada': { kind: 'REFUNDED' },
      'Llegada marcada por error, con cortesía, y deshecha': { kind: 'NONE' },
      'Se le devolvió la clase por importe, no el agua': { kind: 'REFUNDED' },
      'Se le devolvió el agua por importe, no la clase': { kind: 'PAID_ORDER' },
      'La clase se pasó a otra cuenta sin cobrar': { kind: 'NONE' },
      'La clase se pasó a otra cuenta y ahí se pagó': { kind: 'PAID_ORDER' },
      'Cuenta juntada con otra': { kind: 'PAID_ORDER' },
      'La que la recibió, de cortesía': { kind: 'NO_CHARGE' },
      'Pagó en línea': { kind: 'ONLINE_PAYMENT', amount: 250 },
      'Pagó en línea y ya llegó': { kind: 'ONLINE_PAYMENT', amount: 250 },
      'Anticipo que cubre una parte': { kind: 'ONLINE_PAYMENT', amount: 100 },
      'Anticipo de una parte y ya llegó': { kind: 'PARTIAL_ORDER' },
      'Anticipo que ya le devuelven': { kind: 'NONE' },
      'En la caja le cobraron todo': { kind: 'PAID_ORDER' },
      'En la caja le cobraron lo que faltaba': { kind: 'PAID_ORDER' },
      'Le cobraron lo que faltaba en su cuenta, que nació por el total': { kind: 'PAID_ORDER' },
      'Le cobraron todo y luego se lo devolvieron': { kind: 'REFUNDED' },
      'Tarjeta apartada': { kind: 'NONE' },
      Gratis: { kind: 'FREE' },
      Nada: { kind: 'NONE' },
      Pase: { kind: 'PASS', provider: 'TOTALPASS' },
    })
    // Lo que sólo sirve para decidirlo no sale en la respuesta.
    expect(reservations.flatMap(r => Object.keys(r).filter(k => /^(deposit|refund)/.test(k)))).toEqual([])
  })

  it('trae a qué hora llegó, y a quien ya se marcó «Completada» aparte: el cupo de las apps viejas no cambia', async () => {
    const s = await getClassSession(venueId, clase)
    expect(s.reservations.find(r => r.guestName === 'Paquete')).toMatchObject({ status: 'CHECKED_IN', arrivedAt: LLEGO })
    expect(s.reservations.find(r => r.guestName === 'Ilimitado')).toMatchObject({ status: 'CONFIRMED', arrivedAt: null })
    expect(s.enrolled).toBe(s.reservations.length + 1) // una persona con dos lugares; ni completada, ni falta, ni cancelada
    expect(s.completed).toEqual([
      expect.objectContaining({ guestName: 'Completada', status: 'COMPLETED', arrivedAt: LLEGO, access: PAQUETE('Paquete 8 clases') }),
    ])
    expect(s.completedTotal).toBe(1)
  })

  it('🔴 una llegada corregida después no inventa la hora; la del kiosco sí es la de la persona', async () => {
    const corregida = await prisma.classSession.create({
      data: { venueId, productId: yoga, startsAt: EMPIEZA, endsAt: TERMINA, duration: 60, capacity: 5 },
    })
    const falta = { classSessionId: corregida.id, status: 'NO_SHOW', noShowAt: TERMINA } as const
    const now = new Date('2026-12-02T15:30:00Z') // a media clase: la falta automática ya cayó
    const actor = { type: 'HUMAN' as const, staffId }
    const siLlego = (reservationId: string, extra: object) =>
      prisma.$transaction(tx => undoNoShow(tx, { reservationId, venueId, actor, now, ...extra } as any))
    await siLlego(await persona('Sí llegó, a mano', falta), { source: 'DASHBOARD' })
    await siLlego(await persona('Sí llegó, desde el kiosco', falta), { source: 'KIOSK', arrivedAt: LLEGO })
    await persona('Marcada con la clase terminada', {
      classSessionId: corregida.id,
      status: 'CHECKED_IN',
      checkedInAt: new Date('2026-12-03T16:15:00Z'),
    })

    const { reservations } = await getClassSession(venueId, corregida.id)
    expect(Object.fromEntries(reservations.map(r => [r.guestName, [r.status, r.arrivedAt]]))).toEqual({
      'Sí llegó, a mano': ['CHECKED_IN', null],
      'Sí llegó, desde el kiosco': ['CHECKED_IN', LLEGO],
      'Marcada con la clase terminada': ['CHECKED_IN', null],
    })
  })

  it('🔴 «Sí llegó» avisa «clase sin pagar» si ya se le devolvió la clase, y sólo entonces (hz:2d212ea6:D5)', async () => {
    const { id: classSessionId } = await prisma.classSession.create({
      data: { venueId, productId: yoga, startsAt: EMPIEZA, endsAt: TERMINA, duration: 60, capacity: 9 },
    })
    // CAJERA la inscribe y le cobra la clase y un agua → no llega («No asistió») → según el caso, se le devuelve algo → «Sí llegó».
    const siLlego = async (guestName: string, clase: object, antes: (orderId: string) => Promise<unknown>) => {
      const orderId = await inscribeYCobra(guestName, clase, { classSessionId })
      await antes(orderId)
      const { reservationId } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      await prisma.reservation.update({ where: { id: reservationId! }, data: { status: 'NO_SHOW', noShowAt: TERMINA } })
      const ventana = await previewUndoNoShow(prisma, venueId, reservationId!, TERMINA)
      const { plan, correction } = await prisma.$transaction(tx =>
        undoNoShow(tx, { reservationId: reservationId!, venueId, actor: { type: 'HUMAN', staffId }, source: 'DASHBOARD', now: TERMINA }),
      )
      expect([plan.pending, correction.pending]).toEqual([ventana.pending, ventana.pending])
      return ventana.pending
    }
    const pagaY =
      (que: (orderId: string) => Parameters<typeof devuelve>[1] | Promise<Parameters<typeof devuelve>[1]>) => async (id: string) => {
        await cobra(id, 300)
        await devuelve(id, await que(id))
      }

    expect(
      await siLlego(
        'Todo devuelto',
        {},
        pagaY(() => ({ pesos: 300 })),
      ),
    ).toEqual(['CLASS_UNPAID'])
    expect(
      await siLlego(
        'Clase devuelta',
        {},
        pagaY(async id => ({ items: [await renglon(id, yoga)] })),
      ),
    ).toEqual(['CLASS_UNPAID'])
    expect(
      await siLlego(
        'Clase devuelta por importe',
        {},
        pagaY(() => ({ pesos: 250 })),
      ),
    ).toEqual(['CLASS_UNPAID'])
    expect(
      await siLlego(
        'Agua devuelta',
        {},
        pagaY(async id => ({ items: [await renglon(id, agua)] })),
      ),
    ).toEqual([])
    expect(await siLlego('Sin devolución', {}, id => cobra(id, 300))).toEqual([])
    // 🔴 Cobrada dos veces y devuelto un cobro: la clase sigue pagada; pedir cobrarla sería un tercer cobro. La terminal registra siempre el
    // cobro que ya hizo, aunque la cuenta ya estuviera pagada: aquí se copia el primero.
    const cobradaDosVeces = (propina: number, que: (id: string) => Parameters<typeof devuelve>[1] | Promise<any>) => async (id: string) => {
      await cobra(id, 300, propina)
      const cobro = await prisma.payment.findFirstOrThrow({ where: { orderId: id } })
      await prisma.payment.create({ data: { ...cobro, id: undefined, idempotencyKey: randomUUID() } as any })
      await devuelve(id, await que(id))
    }
    const laClase = async (id: string) => ({ items: [await renglon(id, yoga)] })
    expect(await siLlego('Cobrada dos veces, un cobro devuelto', {}, cobradaDosVeces(0, laClase))).toEqual([])
    const conSuPropina = cobradaDosVeces(60, () => ({ pesos: 360, conPropina: true }))
    expect(await siLlego('Cobrada dos veces, un cobro devuelto con su propina', {}, conSuPropina)).toEqual([])
    // Y con dos devoluciones de distinto modo: cada una cuenta por lo que fue.
    const aguaYClase = async (id: string) => {
      await cobra(id, 300, 30)
      await devuelve(id, { items: [await renglon(id, agua)] })
      await devuelve(id, { pesos: 250, conPropina: true })
    }
    expect(await siLlego('El agua por artículo y la clase por importe', {}, aguaYClase)).toEqual(['CLASS_UNPAID'])
    const soloLaClaseOtraVez = async (id: string) => {
      await cobra(id, 300)
      const cobro = await prisma.payment.findFirstOrThrow({ where: { orderId: id } })
      await prisma.payment.create({ data: { ...cobro, id: undefined, amount: 250, idempotencyKey: randomUUID() } as any })
      await devuelve(id, { items: [await renglon(id, yoga), await renglon(id, agua)] })
    }
    expect(await siLlego('La clase cobrada otra vez, y clase y agua devueltas', {}, soloLaClaseOtraVez)).toEqual([])
    const abonoReabierto = async (id: string) => {
      await addItemsToOrder(venueId, id, [{ productId: agua, quantity: 8 }] as any, await version(id), true) // $700
      await cobra(id, 300)
      await devuelve(id, { pesos: 300 })
      await cobra(id, 700)
      const { id: paymentId } = await prisma.payment.findFirstOrThrow({ where: { orderId: id, amount: 700 } })
      await issueRefund({ venueId, paymentId, items: [{ orderItemId: await renglon(id, yoga) }], reason: 'RETURNED_GOODS', staffId })
    }
    expect(await siLlego('Abono devuelto, todo cobrado otra vez y la clase devuelta', {}, abonoReabierto)).toEqual(['CLASS_UNPAID'])
    const tapete = async (id: string) => {
      await prisma.product.update({ where: { id: agua }, data: { price: 600 } })
      await addItemsToOrder(venueId, id, [{ productId: agua, quantity: 1 }] as any, await version(id), true)
      await prisma.product.update({ where: { id: agua }, data: { price: 50 } })
      await cobra(id, 900, 90)
      await devuelve(id, { pesos: 660, conPropina: true })
    }
    expect(await siLlego('Otro producto caro devuelto con su propina', {}, tapete)).toEqual([])
    // Una cortesía es una decisión del negocio: no se pide cobrarla.
    expect(await siLlego('Clase de cortesía', { isCortesia: true, cortesiaReason: 'Prueba' }, id => cobra(id, 50))).toEqual([])
  })

  it('🔴 una clase en $0 «sólo con paquete» no es gratis para quien entró sin paquete', async () => {
    const enCero = async (requireCreditForBooking: boolean) => {
      const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: yoga } })
      const p = await prisma.product.create({
        data: { venueId, sku: randomUUID(), name: 'En cero', type: 'CLASS', price: 0, categoryId, requireCreditForBooking },
      })
      const s = await prisma.classSession.create({
        data: { venueId, productId: p.id, startsAt: EMPIEZA, endsAt: TERMINA, duration: 60, capacity: 5 },
      })
      await persona('Sin paquete', { classSessionId: s.id, productId: p.id })
      return (await getClassSession(venueId, s.id)).reservations[0].access
    }
    expect(await enCero(false)).toEqual({ kind: 'FREE' })
    expect(await enCero(true)).toEqual({ kind: 'NONE' })
  })

  it('🔴 quien la apartó cuando era gratis no sale «Sin pago» porque hoy cueste; quien la apartó después, sí (hz:2790c379:D3)', async () => {
    const respiro = () => new Promise(r => setTimeout(r, 15)) // el historial de precios se fecha en milisegundos
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: yoga } })
    const p = await prisma.product.create({
      data: { venueId, sku: randomUUID(), name: 'Clase muestra', type: 'CLASS', price: 0, categoryId },
    })
    await respiro()
    const clases = await Promise.all(
      [0, 1].map(() =>
        prisma.classSession.create({
          data: { venueId, productId: p.id, startsAt: EMPIEZA, endsAt: TERMINA, duration: 60, capacity: 5 },
        }),
      ),
    )
    const aparta = (nombre: string, extra: Parameters<typeof persona>[1] = {}, cual = 0) =>
      persona(nombre, { classSessionId: clases[cual].id, productId: p.id, ...extra })
    const gratis = await aparta('La apartó gratis')
    await prisma.reservation.update({ where: { id: gratis }, data: { status: 'NO_SHOW' } })
    await aparta('Otra que la apartó gratis')
    // La apartó gratis en otro horario y se cambió a éste cuando ya costaba: sigue siendo la misma clase gratis.
    const deAntes = await aparta('La vieja', {}, 1)
    await respiro()
    await prisma.product.update({ where: { id: p.id }, data: { price: 250 } })
    await respiro()
    const cambiada = await aparta('Se cambió de horario')
    await prisma.reservation.update({ where: { id: deAntes }, data: { status: 'CANCELLED', changedToReservationId: cambiada } })
    const pagando = await aparta('La apartó cuando ya costaba')
    await prisma.reservation.update({ where: { id: pagando }, data: { status: 'NO_SHOW' } })

    const { reservations, noShows } = await getClassSession(venueId, clases[0].id)
    expect(Object.fromEntries([...reservations, ...noShows].map(r => [r.guestName, r.access.kind]))).toEqual({
      'La apartó gratis': 'FREE',
      'Otra que la apartó gratis': 'FREE',
      'Se cambió de horario': 'FREE',
      'La apartó cuando ya costaba': 'NONE',
    })
    // «Sí llegó» tampoco pide cobrársela.
    expect((await previewUndoNoShow(prisma, venueId, gratis, new Date())).pending).toEqual([])
    expect((await previewUndoNoShow(prisma, venueId, pagando, new Date())).pending).toEqual(['CLASS_UNPAID'])
    const actor = { type: 'HUMAN' as const, staffId }
    const alGuardar = await prisma.$transaction(tx =>
      undoNoShow(tx, { reservationId: gratis, venueId, actor, source: 'DASHBOARD', now: new Date() }),
    )
    expect(alGuardar.plan.pending).toEqual([])
  })

  it.each([
    ['era gratis y pasa a $300 «sólo con paquete»', false, { price: 300, requireCreditForBooking: true }, 'FREE'],
    ['era gratis y sólo la hacen «sólo con paquete»', false, { requireCreditForBooking: true }, 'FREE'],
    ['era «sólo con paquete» en $0 y ahora se compra suelta en $300', true, { price: 300, requireCreditForBooking: false }, 'NONE'],
  ] as const)('🔴 vale lo que la clase pedía al apartarla: %s', async (_caso, soloConPaquete, cambio, esperado) => {
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: yoga } })
    const p = await prisma.product.create({
      data: { venueId, sku: randomUUID(), name: 'Cambia', type: 'CLASS', price: 0, requireCreditForBooking: soloConPaquete, categoryId },
    })
    const c = await prisma.classSession.create({
      data: { venueId, productId: p.id, startsAt: EMPIEZA, endsAt: TERMINA, duration: 60, capacity: 5 },
    })
    const respiro = () => new Promise(r => setTimeout(r, 15))
    await respiro()
    const deAntes = await persona('Entró antes', { classSessionId: c.id, productId: p.id })
    await respiro()
    // La bitácora de verdad (aquí viene simulada): de ella sale qué pedía la clase.
    jest.mocked(logAction).mockImplementationOnce(jest.requireActual('@/services/dashboard/activity-log.service').logAction)
    await updateProduct(venueId, p.id, cambio, { type: 'HUMAN', staffId, impersonating: false })
    const enLaBitacora = { entity: 'Product', entityId: p.id, action: 'PRODUCT_UPDATED' }
    for (let i = 0; i < 40 && !(await prisma.activityLog.count({ where: enLaBitacora })); i++) await respiro() // no espera a la bitácora
    await respiro()
    await persona('Entró después', { classSessionId: c.id, productId: p.id })

    const { reservations } = await getClassSession(venueId, c.id)
    expect(Object.fromEntries(reservations.map(r => [r.guestName, r.access.kind]))).toEqual({
      'Entró antes': esperado,
      'Entró después': 'NONE',
    })
    await prisma.reservation.update({ where: { id: deAntes }, data: { status: 'NO_SHOW' } })
    expect((await previewUndoNoShow(prisma, venueId, deAntes, new Date())).pending).toEqual(esperado === 'FREE' ? [] : ['CLASS_UNPAID'])
  })

  it('🔴 quien se inscribe justo entre el cambio y su renglón en la bitácora entra con lo que ya vale (Codex D3 r4 #1)', async () => {
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: yoga } })
    const p = await prisma.product.create({
      data: { venueId, sku: randomUUID(), name: 'Ya no lo pide', type: 'CLASS', price: 0, requireCreditForBooking: true, categoryId },
    })
    const c = await prisma.classSession.create({
      data: { venueId, productId: p.id, startsAt: EMPIEZA, endsAt: TERMINA, duration: 60, capacity: 5 },
    })
    const respiro = () => new Promise(r => setTimeout(r, 15))
    const deVerdad = jest.requireActual('@/services/dashboard/activity-log.service').logAction
    let escrita: Promise<void> = Promise.resolve()
    jest.mocked(logAction).mockImplementationOnce(datos => {
      escrita = respiro()
        .then(() => persona('Entró en medio', { classSessionId: c.id, productId: p.id }))
        .then(respiro)
        .then(() => deVerdad(datos))
      return escrita
    })
    await updateProduct(venueId, p.id, { requireCreditForBooking: false }, { type: 'HUMAN', staffId, impersonating: false })
    await escrita
    await respiro()
    await prisma.product.update({ where: { id: p.id }, data: { price: 300 } })

    const { reservations } = await getClassSession(venueId, c.id)
    expect(reservations.map(r => r.access.kind)).toEqual(['FREE'])
  })

  it('🔴 un cambio de antes de esta versión no dice de qué a qué: no se salta para creerle al siguiente (Codex D3 r4 #2)', async () => {
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: yoga } })
    const p = await prisma.product.create({
      data: { venueId, sku: randomUUID(), name: 'Cambio viejo', type: 'CLASS', price: 0, categoryId },
    })
    const c = await prisma.classSession.create({
      data: { venueId, productId: p.id, startsAt: EMPIEZA, endsAt: TERMINA, duration: 60, capacity: 5 },
    })
    const respiro = () => new Promise(r => setTimeout(r, 15))
    await respiro()
    await persona('La apartó gratis', { classSessionId: c.id, productId: p.id })
    await respiro()
    const renglon = { venueId, entity: 'Product', entityId: p.id, action: 'PRODUCT_UPDATED' }
    await prisma.product.update({ where: { id: p.id }, data: { requireCreditForBooking: true } })
    await prisma.activityLog.create({ data: { ...renglon, data: { changes: ['price', 'requireCreditForBooking'] } } })
    await respiro()
    jest.mocked(logAction).mockImplementationOnce(jest.requireActual('@/services/dashboard/activity-log.service').logAction)
    await updateProduct(venueId, p.id, { price: 300, requireCreditForBooking: false }, { type: 'HUMAN', staffId, impersonating: false })
    for (let i = 0; i < 40 && (await prisma.activityLog.count({ where: renglon })) < 2; i++) await respiro()

    const { reservations } = await getClassSession(venueId, c.id)
    expect(reservations.map(r => r.access.kind)).toEqual(['FREE'])
  })

  it('🔴 una clase de $0 «sólo con paquete» no era gratis: si después cuesta, a quien entró sin paquete «Sí llegó» se lo sigue diciendo', async () => {
    const respiro = () => new Promise(r => setTimeout(r, 15))
    const { categoryId } = await prisma.product.findUniqueOrThrow({ where: { id: yoga } })
    const p = await prisma.product.create({
      data: { venueId, sku: randomUUID(), name: 'Sólo con paquete', type: 'CLASS', price: 0, requireCreditForBooking: true, categoryId },
    })
    await respiro()
    const c = await prisma.classSession.create({
      data: { venueId, productId: p.id, startsAt: EMPIEZA, endsAt: TERMINA, duration: 60, capacity: 5 },
    })
    const sinPaquete = await persona('Entró sin paquete', { classSessionId: c.id, productId: p.id })
    await prisma.reservation.update({ where: { id: sinPaquete }, data: { status: 'NO_SHOW' } })
    await respiro()
    await prisma.product.update({ where: { id: p.id }, data: { price: 300 } })

    const { noShows } = await getClassSession(venueId, c.id)
    expect(noShows.map(r => r.access.kind)).toEqual(['NONE'])
    expect((await previewUndoNoShow(prisma, venueId, sinPaquete, new Date())).pending).toEqual(['CLASS_UNPAID'])
  })

  it('quien ya pagó y se cambia de clase sigue pagada en la nueva', async () => {
    const otraClase = async (dias: number) => {
      const startsAt = new Date(Date.now() + dias * 86_400_000)
      const endsAt = new Date(+startsAt + 3_600_000)
      return prisma.classSession.create({ data: { venueId, productId: yoga, startsAt, endsAt, duration: 60, capacity: 5 } })
    }
    const [vieja, nueva] = [await otraClase(1), await otraClase(2)]
    const orderId = await inscribeYCobra(
      'Se cambió de clase',
      {},
      { classSessionId: vieja.id, startsAt: vieja.startsAt, endsAt: vieja.endsAt },
    )
    await cobra(orderId, 300)
    const { reservationId } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    await rescheduleClassReservation({
      venueId,
      reservationId: reservationId!,
      newClassSessionId: nueva.id,
      rescheduledBy: staffId,
      audiencia: 'PERSONAL',
    })
    const { reservations } = await getClassSession(venueId, nueva.id)
    expect(reservations.map(r => [r.guestName, r.access])).toEqual([['Se cambió de clase', { kind: 'PAID_ORDER' }]])
    expect((await getClassSession(venueId, vieja.id)).reservations).toEqual([])
  })

  it('una falta dice qué perdió', async () => {
    const { noShows } = await getClassSession(venueId, clase)
    expect(noShows).toEqual([expect.objectContaining({ guestName: 'Faltó y perdió su clase', access: PAQUETE('Paquete 8 clases') })])
  })

  it('una clase vacía no pregunta nada de pagos', async () => {
    const vacia = await prisma.classSession.create({
      data: { venueId, productId: yoga, startsAt: TERMINA, endsAt: new Date('2026-12-02T17:00:00Z'), duration: 60, capacity: 5 },
    })
    expect(await getClassSession(venueId, vacia.id)).toMatchObject({ reservations: [], noShows: [], completed: [], enrolled: 0 })
  })
})
