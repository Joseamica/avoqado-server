// tests/integration/payments/devolverEnVariosCobros.terminal.integration.test.ts
/**
 * 🔴 DINERO, contra Postgres REAL · hz:801a9cf9:D2, fase 2: parte del producto se pagó con tarjeta en NUESTRA terminal. La terminal devuelve
 * la tarjeta (con el camino de siempre, `recordRefund`) y la devolución por productos descuenta lo que ya regresó, una sola vez.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --testPathPattern tests/integration/payments/devolverEnVariosCobros.terminal.integration.test.ts --ci
 */
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { previewRefund, refundPayment } from '@/services/dashboard/reembolsoEnVariosCobros.service'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import { getTransactionDetail } from '@/services/mobile/transaction.mobile.service'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
  MundoComisiones,
  orden,
} from '../commission/_mundoComisiones'

jest.mock('@/services/shared/cashDrawerPosting', () => ({
  ...jest.requireActual('@/services/shared/cashDrawerPosting'),
  postCashRefundToDrawer: jest.fn().mockResolvedValue(undefined),
  marcaDeLaCajaAlGuardar: jest.fn(async () => ({ cajaAlGuardar: 'NINGUNA' })),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

let m: MundoComisiones
beforeAll(asegurarBaseDePrueba)
beforeEach(() => jest.clearAllMocks())
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  await borrarMundoComisiones(mundo)
})

type Pago = { monto: number; propina?: number } & Prisma.PaymentUncheckedUpdateInput
const TARJETA = { method: 'CREDIT_CARD' as const, source: 'TPV' as const, maskedPan: '411111******4242' }

async function cuenta(precios: number[], cobros: Pago[]) {
  const general = await categoria(m)
  const orderId = await orden(m, {
    subtotal: precios.reduce((s, p) => s + p, 0),
    renglones: precios.map(precio => ({ precio, categoryId: general })),
  })
  const pagos: string[] = []
  for (const { monto, propina, ...otro } of cobros) {
    const id = await cobro(m, orderId, monto, { propina })
    if (Object.keys(otro).length) await prisma.payment.update({ where: { id }, data: otro })
    pagos.push(id)
  }
  const items = await prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' }, select: { id: true }, take: 20 })
  return { orderId, pagos, ids: items.map(i => i.id) }
}

let intento = 0
/** La terminal devuelve esa tarjeta, como hoy: por importe, sin decir de qué producto. Contesta el id de su devolución. */
async function enLaTerminal(paymentId: string, pesos: number, tipRefundCents?: number): Promise<string> {
  const idempotencyKey = `${m.key}-terminal-${++intento}`
  const { id } = await recordRefund(
    m.venueId,
    {
      venueId: m.venueId,
      originalPaymentId: paymentId,
      amount: Math.round(pesos * 100),
      reason: 'CUSTOMER_REQUEST',
      isPartialRefund: false,
      currency: 'MXN',
      idempotencyKey,
      ...(tipRefundCents === undefined ? {} : { tipRefundCents }),
    } as never,
    m.owner,
  )
  return id
}

type Opciones = { covers?: string[]; includeTip?: boolean; toStoreCredit?: boolean }
const ver = (paymentId: string, ids: string[], o: Opciones = {}) =>
  previewRefund({ venueId: m.venueId, paymentId, items: ids.map(orderItemId => ({ orderItemId })), ...o })
type Vista = Awaited<ReturnType<typeof previewRefund>>
const confirmar = (
  paymentId: string,
  ids: string[],
  parts: NonNullable<Vista['parts']>,
  covers: string[],
  llave = 'llave-de-prueba-0001',
) =>
  refundPayment({
    venueId: m.venueId,
    paymentId,
    items: ids.map(orderItemId => ({ orderItemId })),
    parts: parts.map(({ paymentId, saleCents, tipCents }) => ({ paymentId, saleCents, tipCents })),
    covers,
    idempotencyKey: llave,
    reason: 'RETURNED_GOODS',
    staffId: m.owner,
  })
const devoluciones = (orderId: string) =>
  prisma.payment.findMany({ where: { orderId, type: 'REFUND' }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 20 })
const datos = (p: { processorData: Prisma.JsonValue }) => p.processorData as any
const tarjetas = (v: Vista) => v.terminalCards.map(t => [t.paymentId, t.state, t.saleCents])

describe('un producto pagado en parte con tarjeta de la terminal', () => {
  it('🔴 $800 en $300 de efectivo + $500 de tarjeta: abrir la terminal, decir que fue por él, y salen sólo los $300', async () => {
    m = await crearMundoComisiones('terminal-basico')
    const { orderId, pagos, ids } = await cuenta([800], [{ monto: 300 }, { monto: 500, propina: 50, ...TARJETA }])

    // 1. No alcanza sin la tarjeta: la ofrece para abrirla.
    expect(await ver(pagos[0], ids)).toMatchObject({
      parts: null,
      reason: 'NEEDS_TERMINAL',
      missingCents: 50000,
      terminalCards: [{ paymentId: pagos[1], state: 'OPEN', saleCents: 50000, tipCents: 5000, last4: '4242', fits: true }],
    })

    // 2. Ya devuelta, la hoja la sigue viendo y pregunta (r3 #1); no entra sola.
    const deTerminal = await enLaTerminal(pagos[1], 550)
    const sinContestar = await ver(pagos[0], ids)
    // Ya no hay tarjeta por abrir: mandarla otra vez a la terminal sería mentira.
    expect(sinContestar).toMatchObject({ parts: null, reason: 'NOT_ENOUGH', coveredCents: 0 })
    expect(sinContestar.terminalCards).toMatchObject([
      {
        paymentId: pagos[1],
        state: 'RETURNED',
        refundPaymentId: deTerminal,
        saleCents: 50000,
        covered: false,
        returnedAt: expect.any(String),
      },
    ])

    // 3. Con «Sí»: salen los $300 del efectivo.
    const vista = await ver(pagos[0], ids, { covers: [deTerminal] })
    expect(vista).toMatchObject({
      totalCents: 30000,
      coveredCents: 50000,
      parts: [{ paymentId: pagos[0], method: 'CASH', saleCents: 30000, tipCents: 0 }],
      terminalCards: [{ refundPaymentId: deTerminal, covered: true }],
    })
    const r = await confirmar(pagos[0], ids, vista.parts!, [deTerminal])
    expect(r).toMatchObject({ amount: 300, status: 'COMPLETED' })

    const filas = await devoluciones(orderId)
    expect(filas.map(f => Number(f.amount))).toEqual([-500, -300])
    expect(datos(filas[1]).refundedItems).toMatchObject([{ orderItemId: ids[0], quantity: 1, amountCents: 30000, coveredCents: 50000 }])
    expect(datos(filas[1]).refundGroup.covers).toEqual([deTerminal])
    for (const pago of pagos) {
      const detalle = await getTransactionDetail(m.venueId, pago)
      expect(detalle.items[0]).toMatchObject({ refundedQty: 1, refundedAmount: 800, remainingQty: 0 })
    }
    // 4. El reenvío contesta lo mismo; la misma llave sin decir que la terminal ya devolvió, no.
    expect(await confirmar(pagos[0], ids, vista.parts!, [deTerminal])).toEqual(r)
    await expect(confirmar(pagos[0], ids, vista.parts!, [])).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED' })
    expect(await devoluciones(orderId)).toHaveLength(2)
  })

  it('🔴 regresa uno de dos productos: la tarjeta se ofrece aunque el efectivo ponga lo demás (r3 #2)', async () => {
    m = await crearMundoComisiones('terminal-uno-de-dos')
    const { pagos, ids } = await cuenta([800, 400], [{ monto: 500, ...TARJETA }, { monto: 700 }])
    expect(tarjetas(await ver(pagos[1], [ids[0]]))).toEqual([[pagos[0], 'OPEN', 50000]])
    // El pantalón de $400 cabe en el efectivo: nada que abrir.
    expect(await ver(pagos[1], [ids[1]])).toMatchObject({ parts: [{ paymentId: pagos[1], saleCents: 40000 }], terminalCards: [] })

    const deTerminal = await enLaTerminal(pagos[0], 500)
    const vista = await ver(pagos[1], [ids[0]], { covers: [deTerminal] })
    expect(vista).toMatchObject({ parts: [{ paymentId: pagos[1], saleCents: 30000 }], coveredCents: 50000 })
    await confirmar(pagos[1], [ids[0]], vista.parts!, [deTerminal])
    // El otro producto todavía se puede devolver, y la devolución de la terminal ya no se ofrece.
    const elOtro = await ver(pagos[1], [ids[1]])
    expect(elOtro).toMatchObject({ parts: [{ paymentId: pagos[1], saleCents: 40000 }], terminalCards: [] })
  })

  it('🔴 dos tarjetas y sólo una sirve: no ofrece la que dejaría dinero fuera sin salida (r3 #2)', async () => {
    m = await crearMundoComisiones('terminal-combina')
    const { pagos, ids } = await cuenta([700, 400], [{ monto: 400, ...TARJETA }, { monto: 600, ...TARJETA }, { monto: 100 }])
    expect(tarjetas(await ver(pagos[2], [ids[0]]))).toEqual([[pagos[1], 'OPEN', 60000]])
  })

  it('🔴 una devolución de la terminal más grande que lo elegido no se pregunta, y no se puede forzar', async () => {
    m = await crearMundoComisiones('terminal-no-cabe')
    const { orderId, pagos, ids } = await cuenta([500, 700], [{ monto: 700, ...TARJETA }, { monto: 500 }])
    const deTerminal = await enLaTerminal(pagos[0], 700)
    const vista = await ver(pagos[1], [ids[0]], { covers: [deTerminal] })
    expect(vista).toMatchObject({
      parts: [{ paymentId: pagos[1], saleCents: 50000 }],
      coveredCents: 0,
      terminalCards: [{ refundPaymentId: deTerminal, state: 'RETURNED', fits: false, covered: false }],
    })
    await expect(confirmar(pagos[1], [ids[0]], vista.parts!, [deTerminal])).rejects.toMatchObject({ code: 'REFUND_SPLIT_CHANGED' })
    expect(await devoluciones(orderId)).toHaveLength(1)
  })

  it('🔴 sin propina o en dos partes también cuenta: se mide la venta de cada devolución (r3 #4)', async () => {
    m = await crearMundoComisiones('terminal-partes')
    const { pagos, ids } = await cuenta([800], [{ monto: 300 }, { monto: 500, propina: 50, ...TARJETA }])
    const una = await enLaTerminal(pagos[1], 200, 0)
    const otra = await enLaTerminal(pagos[1], 300, 0)
    expect(tarjetas(await ver(pagos[0], ids))).toEqual([
      [pagos[1], 'RETURNED', 20000],
      [pagos[1], 'RETURNED', 30000],
    ])
    const vista = await ver(pagos[0], ids, { covers: [una, otra] })
    expect(vista).toMatchObject({ parts: [{ paymentId: pagos[0], saleCents: 30000 }], coveredCents: 50000 })
    expect(await confirmar(pagos[0], ids, vista.parts!, [una, otra])).toMatchObject({ amount: 300 })
  })

  it('🔴 «Incluir propina» no se marca sola si sólo sale una parte de lo que queda (r3 #5)', async () => {
    m = await crearMundoComisiones('terminal-propina')
    const { pagos, ids } = await cuenta(
      [800, 200],
      [
        { monto: 500, ...TARJETA },
        { monto: 500, propina: 50 },
      ],
    )
    const deTerminal = await enLaTerminal(pagos[0], 500)
    expect(await ver(pagos[1], [ids[0]], { covers: [deTerminal] })).toMatchObject({
      parts: [{ saleCents: 30000 }],
      tipAvailableCents: 5000,
      tipDefault: false,
    })
    expect(await ver(pagos[1], ids, { covers: [deTerminal] })).toMatchObject({ parts: [{ saleCents: 50000 }], tipDefault: true })
  })

  it('🔴 aunque el efectivo alcance solo, avisa de lo que la terminal ya devolvió (r3 #9)', async () => {
    m = await crearMundoComisiones('terminal-ya-salio')
    const { pagos, ids } = await cuenta([500, 600], [{ monto: 500, ...TARJETA }, { monto: 600 }])
    const deTerminal = await enLaTerminal(pagos[0], 500)
    // La camisa de $500 que la terminal ya devolvió entera: no hay fila que escribir por ella (D16), pero se avisa antes de sacar efectivo.
    expect(await ver(pagos[1], [ids[0]])).toMatchObject({
      parts: [{ paymentId: pagos[1], saleCents: 50000 }],
      terminalCards: [{ refundPaymentId: deTerminal, state: 'RETURNED', fits: false, covered: false }],
    })
    // El pantalón de $600 cabe en el efectivo, pero la devolución de la terminal pudo ser por él.
    expect(await ver(pagos[1], [ids[1]])).toMatchObject({
      parts: [{ paymentId: pagos[1], saleCents: 60000 }],
      terminalCards: [{ refundPaymentId: deTerminal, state: 'RETURNED', fits: true, covered: false }],
    })
  })
})

describe('pagado sólo con tarjetas de la terminal', () => {
  it('🔴 dos tarjetas: ofrece las dos y, devueltas, ya no hay nada que confirmar', async () => {
    m = await crearMundoComisiones('terminal-solo-tarjetas')
    const { orderId, pagos, ids } = await cuenta(
      [800],
      [
        { monto: 500, ...TARJETA },
        { monto: 300, ...TARJETA },
      ],
    )
    expect(tarjetas(await ver(pagos[0], ids))).toEqual([
      [pagos[0], 'OPEN', 50000],
      [pagos[1], 'OPEN', 30000],
    ])
    const una = await enLaTerminal(pagos[0], 500)
    expect(tarjetas(await ver(pagos[0], ids, { covers: [una] }))).toEqual([
      [pagos[0], 'RETURNED', 50000],
      [pagos[1], 'OPEN', 30000],
    ])
    await enLaTerminal(pagos[1], 300)
    expect(await ver(pagos[0], ids, { covers: [una] })).toMatchObject({ parts: null, reason: 'ALL_RETURNED', terminalCards: [] })
    expect(await devoluciones(orderId)).toHaveLength(2)
  })
})

describe('lo que no sirve para cubrir', () => {
  it('🔴 dos cajas con la misma devolución de la terminal: una gana y la otra no escribe', async () => {
    m = await crearMundoComisiones('terminal-dos-cajas')
    const { orderId, pagos, ids } = await cuenta([800, 800], [{ monto: 500, ...TARJETA }, { monto: 1100 }])
    const deTerminal = await enLaTerminal(pagos[0], 500)
    const [a, b] = await Promise.all(ids.map(id => ver(pagos[1], [id], { covers: [deTerminal] })))
    const r = await Promise.allSettled([
      confirmar(pagos[1], [ids[0]], a.parts!, [deTerminal], 'caja-uno-0001'),
      confirmar(pagos[1], [ids[1]], b.parts!, [deTerminal], 'caja-dos-0001'),
    ])
    expect(r.map(x => x.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect((r.find(x => x.status === 'rejected') as PromiseRejectedResult).reason).toMatchObject({ code: 'REFUND_SPLIT_CHANGED' })
    expect(await devoluciones(orderId)).toHaveLength(2)
  })

  it('🔴 no cuenta la que devolvió productos, la que reabrió la cuenta, la de un cambio ni la de otra cuenta', async () => {
    m = await crearMundoComisiones('terminal-no-sirven')
    const { orderId, pagos, ids } = await cuenta([800, 100], [{ monto: 400 }, { monto: 500, ...TARJETA }])
    const deTerminal = await enLaTerminal(pagos[1], 500)
    const original = await prisma.payment.findUniqueOrThrow({ where: { id: deTerminal }, select: { processorData: true } })
    const conDatos = (extra: object) =>
      prisma.payment.update({
        where: { id: deTerminal },
        data: { reopenedAmount: null, processorData: { ...(original.processorData as object), ...extra } },
      })
    expect((await ver(pagos[0], [ids[0]])).terminalCards).toHaveLength(1)

    await conDatos({ refundedItems: [{ orderItemId: ids[1], quantity: 1, amountCents: 10000 }] })
    expect((await ver(pagos[0], [ids[0]])).terminalCards).toEqual([])
    await conDatos({ exchangeId: 'cambio' })
    expect((await ver(pagos[0], [ids[0]])).terminalCards).toEqual([])
    await conDatos({})
    await prisma.payment.update({ where: { id: deTerminal }, data: { reopenedAmount: 500 } })
    expect((await ver(pagos[0], [ids[0]])).terminalCards).toEqual([])
    await conDatos({})

    const otra = await cuenta([500], [{ monto: 500, ...TARJETA }])
    const ajena = await enLaTerminal(otra.pagos[0], 500)
    const vista = await ver(pagos[0], [ids[0]], { covers: [deTerminal] })
    await expect(confirmar(pagos[0], [ids[0]], vista.parts!, [ajena])).rejects.toMatchObject({ code: 'REFUND_SPLIT_CHANGED' })
    expect(await devoluciones(orderId)).toHaveLength(1)
  })

  it('una devolución por importe de un cobro que no es de la terminal no se pregunta', async () => {
    m = await crearMundoComisiones('terminal-otro-medio')
    const { pagos, ids } = await cuenta([800], [{ monto: 300 }, { monto: 500, method: 'BANK_TRANSFER' }])
    await issueRefund({ venueId: m.venueId, paymentId: pagos[1], amount: 50000, reason: 'OTHER', staffId: m.owner })
    expect(await ver(pagos[0], ids)).toMatchObject({ parts: null, reason: 'NOT_ENOUGH', terminalCards: [] })
  })

  it('una cuenta que todavía debe no ofrece tarjetas', async () => {
    m = await crearMundoComisiones('terminal-debe')
    const { orderId, pagos, ids } = await cuenta([800], [{ monto: 300 }, { monto: 200, ...TARJETA }])
    await prisma.order.update({
      where: { id: orderId },
      data: { status: 'CONFIRMED', paymentStatus: 'PARTIAL', paidAmount: 500, remainingBalance: 300 },
    })
    expect(await ver(pagos[0], ids)).toMatchObject({ parts: null, terminalCards: [] })
  })

  it('a saldo a favor también se ve lo que la terminal ya devolvió (r3 #7), y no pide abrir nada', async () => {
    m = await crearMundoComisiones('terminal-saldo')
    const { pagos, ids } = await cuenta([800], [{ monto: 300 }, { monto: 500, ...TARJETA }])
    expect((await ver(pagos[0], ids, { toStoreCredit: true })).terminalCards).toEqual([])
    const deTerminal = await enLaTerminal(pagos[1], 500)
    expect(await ver(pagos[0], ids, { toStoreCredit: true, covers: [deTerminal] })).toMatchObject({
      parts: [{ paymentId: pagos[0], saleCents: 30000 }],
      coveredCents: 50000,
    })
  })
})
