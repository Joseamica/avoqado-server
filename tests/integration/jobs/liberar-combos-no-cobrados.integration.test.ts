/**
 * S3 (hz:ca384958:D3) contra Postgres REAL: la venta con combo que nadie cobra.
 *  - la fila del combo: UNA fila dirigida a sus renglones;
 *  - la vuelta propia de la limpieza la cancela tras 10 min sin intentos (último cobro «no se cobró», o de tarjeta sin ningún cobro) y
 *    el premio vuelve a PENDING; lo demás no se toca;
 *  - antes de cancelar, toda puerta cruza la comprobación de Cobro simple (`aprobacionPorRegistrarDeLaOrdenEnTx`): una aprobación
 *    conocida sin registrar o una solicitud ocupada dan 409, sin esperar candados y sin abortar la transacción (SKIP LOCKED).
 *
 * Correr (base desechable; nunca av-db-25): en la nube, con el comando de integración del CI (docs/agentes/verificacion.md, «La nube»).
 */
import '../../__helpers__/integration-setup'
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { AbandonedOrdersCleanupJob, liberarComboNoCobrado } from '@/jobs/abandoned-orders-cleanup.job'
import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'
import { aprobacionPorRegistrarDeLaOrdenEnTx, terminalPaymentService } from '@/services/terminal-payment.service'
import { cancelOrder } from '@/services/mobile/order.mobile.service'
import { cancelarCuentaSinCobrar } from '@/services/dashboard/order.dashboard.service'
import { NS_CANDADO_INTENTO } from '@/services/tpv/candadoDeIntento'
import { utcTs } from '@/utils/sqlDates'

jest.mock('@/communication/rabbitmq/publisher', () => ({ publishCommand: jest.fn() }))
jest.setTimeout(120_000)

// Anula ventas reales: sólo corre en una base de prueba local y desechable.
const url = new URL(process.env.TEST_DATABASE_URL ?? '')
if (
  !['localhost', '127.0.0.1'].includes(url.hostname) ||
  !/^\/(codex_testarudo_test_|avoqado_(?:[a-z0-9]+|cambio_r5)_test_)/.test(url.pathname)
) {
  throw new Error('Exige una base de prueba local y desechable (nunca av-db-25).')
}

const SUF = `combo-${process.pid}-${Date.now()}`
const hace = (min: number) => new Date(Date.now() - min * 60_000)
let venueId: string
let organizationId: string
let staffId: string
let pan: string
let cafe: string
let jugo: string
let n = 0

beforeAll(async () => {
  organizationId = (await prisma.organization.create({ data: { name: SUF, email: `${SUF}@example.test`, phone: '5500000000' } })).id
  venueId = (await prisma.venue.create({ data: { organizationId, name: SUF, slug: SUF } })).id
  staffId = (await prisma.staff.create({ data: { email: `${SUF}@staff.test`, firstName: 'Caja', lastName: 'Combo', active: true } })).id
  await prisma.staffVenue.create({ data: { staffId, venueId, role: 'CASHIER', active: true } })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Menú', slug: `menu-${SUF}` } })
  const producto = async (nombre: string, precio: number) =>
    (await prisma.product.create({ data: { venueId, categoryId: categoria.id, name: nombre, sku: `${nombre}-${SUF}`, price: precio } })).id
  pan = await producto('Pan', 90)
  cafe = await producto('Cafe', 45)
  jugo = await producto('Jugo', 50)
})

afterAll(async () => {
  if (!venueId) return
  await prisma.providerEventLog.deleteMany({ where: { venueId } })
  await prisma.terminalPaymentRequest.deleteMany({ where: { venueId } })
  await prisma.walletPassOutbox.deleteMany({ where: { venueId } })
  await prisma.paymentEffect.deleteMany({ where: { venueId } })
  await prisma.order.deleteMany({ where: { venueId } })
  await prisma.$disconnect()
})

/**
 * Una venta con su combo (pan + café) ya canjeado. `conJugo` deja $50 por cobrar; sin él, el combo la deja en $0. `metodo` es la
 * petición guardada (`stampRewardRequest`) de S5; `null` = sin petición. Las fechas se regresan `minutos` atrás.
 */
async function venta(o: { metodo?: 'CARD' | 'CASH' | null; conJugo?: boolean; minutos?: number } = {}) {
  const customerId = (await prisma.customer.create({ data: { venueId, firstName: `C${++n}` } })).id
  const cartilla = await prisma.stampCard.create({
    data: { customerId, venueId, cycle: 1, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
  })
  const premio = await prisma.stampReward.create({
    data: {
      stampCardId: cartilla.id,
      customerId,
      venueId,
      rewardType: 'FREE_PRODUCT',
      rewardLabel: 'Pan y café',
      parts: [
        { tipo: 'PRODUCTO', productId: pan, nombre: 'Pan' },
        { tipo: 'PRODUCTO', productId: cafe, nombre: 'Café' },
      ],
    },
  })
  const renglones = [
    { productId: pan, productName: 'Pan', quantity: 1, unitPrice: 90, taxAmount: 0, total: 90 },
    { productId: cafe, productName: 'Café', quantity: 1, unitPrice: 45, taxAmount: 0, total: 45 },
    ...(o.conJugo === false ? [] : [{ productId: jugo, productName: 'Jugo', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50 }]),
  ]
  const subtotal = renglones.reduce((s, r) => s + r.total, 0)
  const metodo = o.metodo === undefined ? 'CARD' : o.metodo
  const orden = await prisma.order.create({
    data: {
      venueId,
      orderNumber: `${SUF}-${n}`,
      type: 'TAKEOUT',
      customerId,
      status: 'PENDING',
      paymentStatus: 'PENDING',
      subtotal,
      taxAmount: 0,
      total: subtotal,
      remainingBalance: subtotal,
      ...(metodo ? { stampRewardRequest: { metodo, rewardId: premio.id } } : {}),
      items: { create: renglones },
    },
  })
  // S4: el combo sólo lo canjea la caja que lo declara, al cobrar, con la versión que leyó.
  await redeemStampReward(venueId, orden.id, premio.id, {
    staffId,
    origen: { tipo: 'CAJA', partesAware: true, comboAware: true, replica: false, cobroDelMomento: true },
    generacionEsperada: premio.createdAt,
  })
  const minutos = o.minutos ?? 11
  await prisma.$executeRaw`UPDATE "Order" SET "createdAt" = ${utcTs(hace(minutos))}, "updatedAt" = ${utcTs(hace(minutos))} WHERE id = ${orden.id}`
  return { orderId: orden.id, rewardId: premio.id }
}

let terminal = 0
async function solicitud(
  orderId: string,
  o: { status?: string; failureCode?: string | null; minutos?: number; resultJson?: Prisma.InputJsonValue; intento?: string } = {},
) {
  const requestId = randomUUID()
  const fila = await prisma.terminalPaymentRequest.create({
    data: {
      requestId,
      venueId,
      terminalId: `t-${SUF}-${++terminal}`,
      orderId,
      amountCents: 5000,
      expiresAt: new Date(Date.now() + 60_000),
      status: (o.status ?? 'FAILED') as any,
      failureCode: o.failureCode === undefined ? 'BANK_DECLINED' : o.failureCode,
      ...(o.resultJson ? { resultJson: o.resultJson } : {}),
    },
  })
  const m = o.minutos ?? 11
  await prisma.$executeRaw`UPDATE "TerminalPaymentRequest" SET "createdAt" = ${utcTs(hace(m))}, "updatedAt" = ${utcTs(hace(m))} WHERE id = ${fila.id}`
  if (o.intento) {
    await prisma.terminalPaymentAttemptLink.create({ data: { attemptId: o.intento, requestId, venueId, terminalId: fila.terminalId } })
  }
  return { id: fila.id, requestId }
}

const aprobado = (attemptId: string) =>
  prisma.providerEventLog.create({
    data: {
      provider: 'PAYMENT_PROCESSOR',
      type: 'send_transaction',
      eventId: `ev-${randomUUID()}`,
      venueId,
      attemptId,
      payload: { event_type: 'send_transaction', payload: { status: 'approved', description: 'APROBADA', integratorReference: attemptId } },
    } as any,
  })

const estado = async (orderId: string) =>
  (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true } })).status
const premio = async (rewardId: string) =>
  prisma.stampReward.findUniqueOrThrow({ where: { id: rewardId }, select: { status: true, orderDiscountId: true, createdAt: true } })

const candidata = async (v: { orderId: string; rewardId: string }, version?: number) => ({
  id: v.orderId,
  venueId,
  orderNumber: 'x',
  version: version ?? (await prisma.order.findUniqueOrThrow({ where: { id: v.orderId } })).version,
  createdAt: hace(11),
  rewardId: v.rewardId,
  causa: 'NOT_CHARGED' as const,
})
const es409 = (requestId: string) => ({
  statusCode: 409,
  code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
  details: expect.objectContaining({ requestId }),
})

/** Una vuelta de la limpieza, sólo sobre las ventas de esta prueba (el cursor empieza de cero en cada instancia). */
const vuelta = () => new AbandonedOrdersCleanupJob().liberarCombosNoCobrados()

describe('la fila del combo', () => {
  it('UNA fila dirigida a los dos renglones del combo, sin campos nuevos', async () => {
    const { orderId } = await venta({ minutos: 0 })
    const filas = await prisma.orderDiscount.findMany({ where: { orderId }, select: { amount: true, reparto: true }, take: 5 })
    expect(filas).toHaveLength(1)
    expect(Number(filas[0].amount)).toBe(135)
    const reparto = filas[0].reparto as any
    expect(reparto).toMatchObject({ alcance: 'DIRIGIDO', regalo: true })
    expect(Object.values(reparto.renglones).sort()).toEqual([4500, 9000])
    expect(reparto).not.toHaveProperty('unidades')
  })
})

describe('la vuelta propia de la limpieza', () => {
  it('último cobro rechazado por el banco hace 11 min: la cancela, el premio vuelve a PENDING y queda su bitácora; hace 2 min: no', async () => {
    const vieja = await venta()
    await solicitud(vieja.orderId, { minutos: 11 })
    const reciente = await venta()
    await solicitud(reciente.orderId, { minutos: 2 })
    const antes = await premio(vieja.rewardId)

    await vuelta()

    expect(await estado(vieja.orderId)).toBe('CANCELLED')
    const despues = await premio(vieja.rewardId)
    expect(despues).toMatchObject({ status: 'PENDING', orderDiscountId: null })
    expect(despues.createdAt.getTime()).toBe(antes.createdAt.getTime())
    const bitacora = await prisma.activityLog.findFirst({
      where: { venueId, action: 'STAMP_COMBO_SALE_RELEASED', entityId: vieja.orderId },
    })
    expect(bitacora).toMatchObject({
      staffId: null,
      data: expect.objectContaining({ orderId: vieja.orderId, rewardId: vieja.rewardId, causa: 'NOT_CHARGED' }),
    })
    expect(await estado(reciente.orderId)).not.toBe('CANCELLED')
  })

  it('rechazada hace 11 min y un «Reintentar» nuevo hace 1 min (sin desenlace): no la toca', async () => {
    const v = await venta()
    await solicitud(v.orderId, { minutos: 11 })
    await solicitud(v.orderId, { status: 'PENDING', failureCode: null, minutos: 1 })
    await vuelta()
    expect(await estado(v.orderId)).not.toBe('CANCELLED')
  })

  it('hz:8095744c:D14 · un pedido en línea con combo y la tarjeta rechazada hace 11 min: no la toca (tiene su plazo); la de mostrador sí', async () => {
    const enLinea = await venta({ metodo: null })
    await solicitud(enLinea.orderId, { minutos: 11 })
    await prisma.onlineOrder.create({
      data: {
        venueId,
        orderId: enLinea.orderId,
        trackingToken: `tt-${randomUUID()}`,
        requestHash: 'h',
        status: 'ACCEPTED',
        paymentMode: 'PAY_AT_PICKUP',
        acceptDeadlineAt: hace(5),
      },
    })
    const mostrador = await venta()
    await solicitud(mostrador.orderId, { minutos: 11 })

    await vuelta()

    expect(await estado(enLinea.orderId)).toBe('PENDING')
    expect((await premio(enLinea.rewardId)).status).toBe('REDEEMED')
    expect(await estado(mostrador.orderId)).toBe('CANCELLED')
    // Y elegida antes de ser pedido en línea (o a mano), tampoco: la misma regla se relee bajo el candado.
    await expect(liberarComboNoCobrado(await candidata(enLinea), hace(10))).resolves.toBe('seQueda')
  })

  it('sin ningún cobro, de tarjeta, con 11 min: la cancela (SIN_COBRO_10_MIN); con 9 min: no', async () => {
    const vieja = await venta({ minutos: 11 })
    const nueva = await venta({ minutos: 9 })
    await vuelta()
    expect(await estado(vieja.orderId)).toBe('CANCELLED')
    expect((await premio(vieja.rewardId)).status).toBe('PENDING')
    const bitacora = await prisma.activityLog.findFirst({
      where: { venueId, action: 'STAMP_COMBO_SALE_RELEASED', entityId: vieja.orderId },
    })
    expect(bitacora?.data).toMatchObject({ causa: 'SIN_COBRO_10_MIN' })
    expect(await estado(nueva.orderId)).not.toBe('CANCELLED')
  })

  it('en efectivo sin cobro de terminal: no la toca; en efectivo con un cobro de terminal «no se cobró»: la cancela', async () => {
    const sinTerminal = await venta({ metodo: 'CASH' })
    const conTerminal = await venta({ metodo: 'CASH' })
    await solicitud(conTerminal.orderId, { minutos: 11 })
    await vuelta()
    expect(await estado(sinTerminal.orderId)).not.toBe('CANCELLED')
    expect(await estado(conTerminal.orderId)).toBe('CANCELLED')
  })

  it('con un pago de $0, o en efectivo con total $0 y sin pago: no la toca', async () => {
    const conPago = await venta({ conJugo: false })
    await prisma.payment.create({
      data: {
        venueId,
        orderId: conPago.orderId,
        amount: 0,
        method: 'CASH',
        status: 'COMPLETED',
        type: 'REGULAR',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 0,
      },
    })
    const efectivoCero = await venta({ metodo: 'CASH', conJugo: false })
    await vuelta()
    expect(await estado(conPago.orderId)).not.toBe('CANCELLED')
    expect(await estado(efectivoCero.orderId)).not.toBe('CANCELLED')
  })

  it('de tarjeta con total $0, sin pago ni solicitudes, con 11 min: la cancela; con 2 min: no', async () => {
    const vieja = await venta({ conJugo: false, minutos: 11 })
    const nueva = await venta({ conJugo: false, minutos: 2 })
    await vuelta()
    expect(await estado(vieja.orderId)).toBe('CANCELLED')
    expect((await premio(vieja.rewardId)).status).toBe('PENDING')
    expect(await estado(nueva.orderId)).not.toBe('CANCELLED')
  })

  it('con un cobro en duda (UNKNOWN, TIMED_OUT, COMPLETED sin pago): no la toca', async () => {
    const ventas = []
    for (const status of ['UNKNOWN', 'TIMED_OUT', 'COMPLETED']) {
      const v = await venta()
      await solicitud(v.orderId, { status, failureCode: null, minutos: 30 })
      ventas.push(v)
    }
    await vuelta()
    for (const v of ventas) expect(await estado(v.orderId)).not.toBe('CANCELLED')
  })

  it('una venta vetada (afirmación de la terminal o aprobación conocida) no la cancela y la de atrás sí', async () => {
    const conAfirmacion = await venta()
    await solicitud(conAfirmacion.orderId, { resultJson: { claimedSuccess: { authCode: '1' } } })
    const conAprobado = await venta()
    const a = `att-${randomUUID()}`
    await solicitud(conAprobado.orderId, { intento: a })
    await aprobado(a)
    const libre = await venta()
    await solicitud(libre.orderId)
    await vuelta()
    expect(await estado(conAfirmacion.orderId)).not.toBe('CANCELLED')
    expect(await estado(conAprobado.orderId)).not.toBe('CANCELLED')
    expect(await estado(libre.orderId)).toBe('CANCELLED')
  })

  it('51 solicitudes «nunca se entregó» en una venta de tarjeta: la limpieza la cancela y el premio vuelve', async () => {
    const v = await venta()
    for (let i = 0; i < 51; i++) await solicitud(v.orderId, { failureCode: 'TPV_NEVER_RECEIVED', intento: `att-${randomUUID()}` })
    await vuelta()
    expect(await estado(v.orderId)).toBe('CANCELLED')
    expect((await premio(v.rewardId)).status).toBe('PENDING')
  })

  it('1000 solicitudes limpias: la limpieza la cancela dentro de su tiempo', async () => {
    const v = await venta()
    await prisma.terminalPaymentRequest.createMany({
      data: Array.from({ length: 1000 }, (_, i) => ({
        requestId: randomUUID(),
        venueId,
        terminalId: `t-${SUF}-mil-${i}`,
        orderId: v.orderId,
        amountCents: 5000,
        expiresAt: new Date(),
        status: 'FAILED' as const,
        failureCode: 'TPV_NEVER_RECEIVED',
        createdAt: hace(30),
        updatedAt: hace(30),
      })),
    })
    const inicio = Date.now()
    await vuelta()
    expect(await estado(v.orderId)).toBe('CANCELLED')
    expect(Date.now() - inicio).toBeLessThan(60_000)
  })

  it('60 lápidas de admisión y 2 «no se cobró»: cancela; las lápidas no se toman ni cuentan', async () => {
    const v = await venta()
    for (let i = 0; i < 60; i++) await solicitud(v.orderId, { failureCode: 'REJECTED_TERMINAL_BUSY', minutos: 1 })
    await solicitud(v.orderId, { minutos: 12 })
    await solicitud(v.orderId, { minutos: 11 })
    await vuelta()
    expect(await estado(v.orderId)).toBe('CANCELLED')
  })

  it('el desenlace «no se cobró» escrito por el cierre real de Cobro simple mueve la marca que mide los 10 min', async () => {
    const v = await venta()
    const s = await solicitud(v.orderId, { status: 'UNKNOWN', failureCode: null, minutos: 60 })
    await prisma.$executeRaw`UPDATE "TerminalPaymentRequest" SET "noResponseAt" = ${utcTs(hace(1))} WHERE id = ${s.id}`
    expect(await terminalPaymentService.cerrarSinRespuesta(s.requestId, venueId)).toBe('NO_COBRADO')
    const fila = await prisma.terminalPaymentRequest.findUniqueOrThrow({ where: { id: s.id }, select: { updatedAt: true } })
    expect(Date.now() - fila.updatedAt.getTime()).toBeLessThan(60_000)
    await vuelta()
    expect(await estado(v.orderId)).not.toBe('CANCELLED')
  })

  it('de tarjeta rechazada y bajada a $0 después por un descuento, sin pago, con 11 min: la cancela', async () => {
    const v = await venta()
    await solicitud(v.orderId, { minutos: 11 })
    await prisma.$executeRaw`UPDATE "Order" SET total = 0, "remainingBalance" = 0 WHERE id = ${v.orderId}`
    await vuelta()
    expect(await estado(v.orderId)).toBe('CANCELLED')
    expect((await premio(v.rewardId)).status).toBe('PENDING')
  })

  it('una venta de hace más de 7 días ya no la recorre (la consulta se acota a ventas recientes)', async () => {
    const v = await venta({ minutos: 8 * 24 * 60 })
    await vuelta()
    expect(await estado(v.orderId)).not.toBe('CANCELLED')
  })

  it('una página llena de ventas vetadas seguida de una cancelable: cancela la cancelable en la misma vuelta', async () => {
    const vetadas = []
    for (let i = 0; i < 4; i++) {
      const v = await venta({ minutos: 40 + i })
      if (i === 0) await solicitud(v.orderId, { resultJson: { claimedSuccess: { authCode: '1' } }, minutos: 40 })
      else {
        const a = `att-${randomUUID()}`
        await solicitud(v.orderId, { intento: a, minutos: 40 })
        await aprobado(a)
      }
      vetadas.push(v)
    }
    const libre = await venta({ minutos: 11 })
    await solicitud(libre.orderId)
    await new AbandonedOrdersCleanupJob({ lote: 2 }).liberarCombosNoCobrados()
    for (const v of vetadas) expect(await estado(v.orderId)).not.toBe('CANCELLED')
    expect(await estado(libre.orderId)).toBe('CANCELLED')
  })

  it('una venta que cambió entre la consulta y el candado se conserva', async () => {
    const v = await venta()
    await solicitud(v.orderId)
    const leida = await candidata(v)
    await prisma.order.update({ where: { id: v.orderId }, data: { version: { increment: 1 } } })
    expect(await liberarComboNoCobrado(leida, hace(10))).toBe('seQueda')
    expect(await estado(v.orderId)).not.toBe('CANCELLED')
    expect((await premio(v.rewardId)).status).toBe('REDEEMED')
  })

  it('una candidata que pasa de 5 s (candado ocupado) y otra detrás: la primera se revierte, el cursor avanza y la segunda se cancela', async () => {
    const lenta = await venta({ minutos: 50 })
    await solicitud(lenta.orderId, { minutos: 50 })
    const detras = await venta({ minutos: 49 })
    await solicitud(detras.orderId, { minutos: 49 })
    let soltar!: () => void
    const espera = new Promise<void>(r => (soltar = r))
    let tomada!: () => void
    const yaTomada = new Promise<void>(r => (tomada = r))
    const ocupa = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "Order" WHERE id = ${lenta.orderId} FOR UPDATE`
        tomada()
        await espera
      },
      { timeout: 40_000 },
    )
    await yaTomada
    const inicio = Date.now()
    const r = await vuelta()
    const tardo = Date.now() - inicio
    soltar()
    await ocupa
    expect(r.fallaron).toBeGreaterThanOrEqual(1)
    expect(tardo).toBeLessThan(20_000)
    expect(await estado(lenta.orderId)).not.toBe('CANCELLED')
    expect((await premio(lenta.rewardId)).status).toBe('REDEEMED')
    expect(await estado(detras.orderId)).toBe('CANCELLED')
  })

  it('la caja cancela al mismo tiempo que la limpieza: una sola cancelación y el premio regresa una vez', async () => {
    const v = await venta()
    await solicitud(v.orderId)
    await Promise.allSettled([vuelta(), cancelOrder(venueId, v.orderId, 'cliente se fue', staffId)])
    expect(await estado(v.orderId)).toBe('CANCELLED')
    expect((await premio(v.rewardId)).status).toBe('PENDING')
    const devoluciones = await prisma.activityLog.count({
      where: { venueId, action: 'ORDER_CANCEL_LOYALTY_RETURNED', entityId: v.orderId },
    })
    expect(devoluciones).toBe(1)
  })
})

describe('la comprobación de Cobro simple en toda puerta', () => {
  it('una aprobación bancaria conocida sin registrar: la caja da 409 con su requestId y el premio no se mueve', async () => {
    const v = await venta()
    const a = `att-${randomUUID()}`
    const s = await solicitud(v.orderId, { intento: a })
    await aprobado(a)
    await expect(cancelOrder(venueId, v.orderId, 'x', staffId)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ORDER_CANCEL_BLOCKED_BY_TERMINAL_CHARGE',
      details: expect.objectContaining({ requestId: s.requestId }),
    })
    expect((await premio(v.rewardId)).status).toBe('REDEEMED')
  })

  it('sin nada de eso: la caja la cancela y el premio vuelve a PENDING', async () => {
    const v = await venta()
    await solicitud(v.orderId)
    await cancelOrder(venueId, v.orderId, 'x', staffId)
    expect(await estado(v.orderId)).toBe('CANCELLED')
    expect((await premio(v.rewardId)).status).toBe('PENDING')
    // La cancelación repetida (ya la canceló alguien) responde como hoy.
    await expect(cancelOrder(venueId, v.orderId, 'x', staffId)).resolves.toBeUndefined()
  })

  it('51 solicitudes y una aprobación conocida en la segunda página: 409 con su requestId', async () => {
    const v = await venta()
    for (let i = 0; i < 50; i++) await solicitud(v.orderId, { failureCode: 'TPV_NEVER_RECEIVED', minutos: 20 })
    const a = `att-${randomUUID()}`
    const s = await solicitud(v.orderId, { failureCode: 'TPV_NEVER_RECEIVED', intento: a, minutos: 11 })
    await aprobado(a)
    const r = await prisma.$transaction(tx => aprobacionPorRegistrarDeLaOrdenEnTx(tx, { venueId, orderId: v.orderId }))
    expect(r).toEqual({ requestId: s.requestId, ocupada: false })
  })

  it('con la fila de la solicitud tomada por otra escritura sin terminar: ocupada, sin esperar y sin abortar la transacción', async () => {
    const v = await venta()
    const s = await solicitud(v.orderId)
    let soltar!: () => void
    const espera = new Promise<void>(r => (soltar = r))
    let tomada!: () => void
    const yaTomada = new Promise<void>(r => (tomada = r))
    const otra = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT id FROM "TerminalPaymentRequest" WHERE id = ${s.id} FOR UPDATE`
        tomada()
        await espera
      },
      { timeout: 30_000 },
    )
    await yaTomada
    const inicio = Date.now()
    const r = await prisma.$transaction(async tx => {
      const res = await aprobacionPorRegistrarDeLaOrdenEnTx(tx, { venueId, orderId: v.orderId })
      // La transacción sigue viva (SKIP LOCKED no aborta, a diferencia de NOWAIT).
      await tx.$queryRaw`SELECT 1`
      return res
    })
    soltar()
    await otra
    expect(r).toEqual({ requestId: s.requestId, ocupada: true })
    expect(Date.now() - inicio).toBeLessThan(5_000)
  })

  it('con el registrador reteniendo el intento: no espera, ocupada, y el registro termina', async () => {
    const v = await venta()
    const a = `att-${randomUUID()}`
    const s = await solicitud(v.orderId, { intento: a })
    let soltar!: () => void
    const espera = new Promise<void>(r => (soltar = r))
    let tomado!: () => void
    const yaTomado = new Promise<void>(r => (tomado = r))
    const registrador = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(${NS_CANDADO_INTENTO}::int, hashtext(${a}))::text`
        tomado()
        await espera
        return 'registrado'
      },
      { timeout: 30_000 },
    )
    await yaTomado
    const r = await liberarComboNoCobrado(
      {
        id: v.orderId,
        venueId,
        orderNumber: 'x',
        version: (await prisma.order.findUniqueOrThrow({ where: { id: v.orderId } })).version,
        createdAt: hace(11),
        rewardId: v.rewardId,
        causa: 'NOT_CHARGED',
      },
      hace(10),
    )
    soltar()
    expect(r).toBe('seQueda')
    await expect(registrador).resolves.toBe('registrado')
    expect(await estado(v.orderId)).not.toBe('CANCELLED')
    void s
  })

  it('el panel («Cancelar orden» de Cuentas por cobrar): 409 con la aprobación conocida; sin ella, la cancela y el premio vuelve', async () => {
    const vetada = await venta()
    const a = `att-${randomUUID()}`
    const s = await solicitud(vetada.orderId, { intento: a })
    await aprobado(a)
    await expect(cancelarCuentaSinCobrar(venueId, vetada.orderId, 'x', staffId)).rejects.toMatchObject(es409(s.requestId))
    expect((await premio(vetada.rewardId)).status).toBe('REDEEMED')

    const libre = await venta()
    await solicitud(libre.orderId)
    await cancelarCuentaSinCobrar(venueId, libre.orderId, 'x', staffId)
    expect(await estado(libre.orderId)).toBe('CANCELLED')
    expect((await premio(libre.rewardId)).status).toBe('PENDING')
  })

  it('60 lápidas y una solicitud con aprobación conocida: 409 con su requestId por la caja, y la limpieza no la cancela', async () => {
    const v = await venta()
    for (let i = 0; i < 60; i++) await solicitud(v.orderId, { failureCode: 'REJECTED_TERMINAL_BUSY', minutos: 1 })
    const a = `att-${randomUUID()}`
    const s = await solicitud(v.orderId, { intento: a, minutos: 11 })
    await aprobado(a)
    await expect(cancelOrder(venueId, v.orderId, 'x', staffId)).rejects.toMatchObject(es409(s.requestId))
    expect(await liberarComboNoCobrado(await candidata(v), hace(10))).toBe('seQueda')
    await vuelta()
    expect(await estado(v.orderId)).not.toBe('CANCELLED')
    expect((await premio(v.rewardId)).status).toBe('REDEEMED')
  })

  it('con la re-retención de Cobro simple corriendo a la vez: ninguna se interbloquea y gana una sola', async () => {
    const v = await venta()
    const a = `att-${randomUUID()}`
    const s = await solicitud(v.orderId, { intento: a })
    const evento = await aprobado(a)
    const inicio = Date.now()
    const [reten, cancela] = await Promise.allSettled([
      terminalPaymentService.retenerSolicitudLiberadaPorAprobacion({
        requestId: s.requestId,
        venueId,
        attemptId: a,
        eventLogId: evento.id,
        motivo: 'PROCESSING_ERROR',
      }),
      cancelOrder(venueId, v.orderId, 'x', staffId),
    ])
    expect(Date.now() - inicio).toBeLessThan(20_000)
    for (const r of [reten, cancela]) {
      if (r.status === 'rejected') expect(JSON.stringify(r.reason)).not.toMatch(/40P01|deadlock/i)
    }
    // Gana la re-retención: con la aprobación conocida la cancelación da 409 y la venta y su premio siguen.
    expect(reten.status).toBe('fulfilled')
    expect(cancela).toMatchObject({ status: 'rejected', reason: es409(s.requestId) })
    expect(await estado(v.orderId)).not.toBe('CANCELLED')
    expect((await premio(v.rewardId)).status).toBe('REDEEMED')
  })
})
