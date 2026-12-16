// tests/integration/commission/abonoDevuelto.integration.test.ts
/**
 * 🔴 DINERO, contra Postgres REAL y por el camino de siempre (`issueRefund` + efecto durable + worker) · hz:b315a89d:D3.
 *
 * Una cuenta de $100 con un abono de $50: si el abono se devuelve, esos $50 vuelven a deberse (`Payment.reopenedAmount`, D19). Cuando el
 * cliente paga por fin los $100, la comisión viva de la venta es la de $100. Antes el abono devuelto seguía contando como cobrado: al cobro
 * siguiente sólo le tocaba la mitad y la venta terminaba comisionando $5 en vez de $10.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --testPathPattern tests/integration/commission/abonoDevuelto.integration.test.ts --ci
 */
import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import * as commissionUtils from '@/services/dashboard/commission/commission-utils'
import { anularComision, createSplitCommissionForPayment } from '@/services/dashboard/commission/commission-calculation.service'
import { recordRefund } from '@/services/tpv/refund.tpv.service'
import {
  agregarRenglon,
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
  esquemaPorCategorias,
  MundoComisiones,
  netoVivo,
  orden,
  otroEsquema,
  planear,
  procesarEfectos,
  type VentaDePrueba,
} from './_mundoComisiones'

jest.mock('@/services/shared/cashDrawerPosting', () => ({
  postCashRefundToDrawer: jest.fn().mockResolvedValue(undefined),
  marcaDeLaCajaAlGuardar: jest.fn(async () => ({ cajaAlGuardar: 'NINGUNA' })),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

let m: MundoComisiones

beforeAll(asegurarBaseDePrueba)
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  await borrarMundoComisiones(mundo)
})

/** Una cuenta abierta: todavía no le cobran nada. */
async function cuentaAbierta(v: VentaDePrueba): Promise<string> {
  const id = await orden(m, v)
  const { total } = await prisma.order.findUniqueOrThrow({ where: { id }, select: { total: true } })
  await prisma.order.update({
    where: { id },
    data: { paidAmount: 0, remainingBalance: total, status: 'CONFIRMED', paymentStatus: 'PENDING' },
  })
  return id
}
async function cobrar(orderId: string, monto: number, o: Parameters<typeof cobro>[3] = {}) {
  const pago = await cobro(m, orderId, monto, o)
  await planear(pago)
  await procesarEfectos(m)
  return pago
}
/** GERENTE devuelve por importe (en pesos) o por artículos, por el servicio real. Comprueba que el abono volvió a deberse. */
async function devolver(pago: string, que: number | Array<{ orderItemId: string; quantity?: number }>, procesar = true) {
  const r = await issueRefund({
    venueId: m.venueId,
    paymentId: pago,
    ...(typeof que === 'number' ? { amount: Math.round(que * 100) } : { items: que }),
    reason: 'RETURNED_GOODS',
    staffId: m.owner,
  })
  const fila = await prisma.payment.findUniqueOrThrow({ where: { id: r.refundId }, select: { amount: true, reopenedAmount: true } })
  expect(fila.reopenedAmount?.toFixed(2)).toBe(fila.amount.abs().toFixed(2))
  if (procesar) await procesarEfectos(m)
  return r.refundId
}
const queda = (orderId: string, ...configs: string[]) =>
  Promise.all(configs.map(configId => netoVivo({ venueId: m.venueId, orderId, configId })))
const idsDe = async (orderId: string) =>
  (await prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' }, select: { id: true }, take: 20 })).map(i => i.id)

describe('D3 · un abono devuelto vuelve a deberse y vuelve a comisionar (hz:b315a89d:D3)', () => {
  it('🔴 por categoría: $100, abono de $50 devuelto y se cobran los $100 ⇒ $10.00 (la ficha)', async () => {
    m = await crearMundoComisiones('d3-cat')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    const abono = await cobrar(orderId, 50)
    expect(await queda(orderId, m.configId)).toEqual(['5.00'])
    await devolver(abono, 50)
    expect(await queda(orderId, m.configId)).toEqual(['0.00'])
    await cobrar(orderId, 100)
    expect(await queda(orderId, m.configId)).toEqual(['10.00'])
  })

  it('🔴 general a «precio de lista», con descuento de la cuenta: la venta entera comisiona', async () => {
    m = await crearMundoComisiones('d3-lista', { includeDiscount: true })
    const cafe = await categoria(m)
    const orderId = await cuentaAbierta({ subtotal: 120, discountAmount: 20, renglones: [{ categoryId: cafe, precio: 120 }] })
    const abono = await cobrar(orderId, 50)
    await devolver(abono, 50)
    const pago = await cobrar(orderId, 100)
    expect(await queda(orderId, m.configId)).toEqual(['12.00'])
    // Su parte del descuento de la cuenta también es la de todo lo que cobró.
    const fila = await prisma.commissionCalculation.findFirstOrThrow({ where: { venueId: m.venueId, paymentId: pago } })
    expect(fila.discountAmount.toFixed(2)).toBe('20.00')
  })

  it('🔴 dos categorías y lo que ninguna cobra: cada esquema queda con lo suyo', async () => {
    m = await crearMundoComisiones('d3-dos')
    const [cafe, postre, ropa] = [await categoria(m), await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe])
    const delPostre = await otroEsquema(m, [postre])
    const general = await otroEsquema(m, [])
    const orderId = await cuentaAbierta({
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 50 },
        { categoryId: ropa, precio: 50 },
      ],
    })
    const abono = await cobrar(orderId, 80)
    await devolver(abono, 80)
    await cobrar(orderId, 200)
    expect(await queda(orderId, m.configId, delPostre, general)).toEqual(['10.00', '5.00', '5.00'])
  })

  it('🔴 se devuelve sólo una parte del abono ($20 de $50) y se cobran los $70 que faltan ⇒ $10.00', async () => {
    m = await crearMundoComisiones('d3-parcial')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    const abono = await cobrar(orderId, 50)
    await devolver(abono, 20)
    expect(await queda(orderId, m.configId)).toEqual(['3.00'])
    await cobrar(orderId, 70)
    expect(await queda(orderId, m.configId)).toEqual(['10.00'])
  })

  it('🔴 tras devolver el abono se paga en dos partes iguales: cada quien se lleva la mitad', async () => {
    m = await crearMundoComisiones('d3-mitades')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    await devolver(await cobrar(orderId, 50), 50)
    await cobrar(orderId, 50, { staffId: m.ana })
    await cobrar(orderId, 50, { staffId: m.bea })
    expect(await netoVivo({ venueId: m.venueId, orderId, staffId: m.ana })).toBe('5.00')
    expect(await netoVivo({ venueId: m.venueId, orderId, staffId: m.bea })).toBe('5.00')
  })

  it('🔴 el reverso del abono todavía está en cola cuando entra el otro cobro: mismo resultado', async () => {
    m = await crearMundoComisiones('d3-cola')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    const abono = await cobrar(orderId, 50)
    await devolver(abono, 50, false)
    const pago = await cobro(m, orderId, 100)
    await planear(pago)
    await procesarEfectos(m)
    expect(await queda(orderId, m.configId)).toEqual(['10.00'])
  })

  it('🔴 comisión repartida entre dos personas: el segundo cobro vuelve a repartir la venta entera', async () => {
    m = await crearMundoComisiones('d3-liga')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    const abono = await cobro(m, orderId, 50)
    await createSplitCommissionForPayment(abono, [m.ana, m.bea])
    await devolver(abono, 50)
    expect(await queda(orderId, m.configId)).toEqual(['0.00'])
    const pago = await cobro(m, orderId, 100)
    await createSplitCommissionForPayment(pago, [m.ana, m.bea])
    expect(await queda(orderId, m.configId)).toEqual(['10.00'])
  })

  it('🔴 la TERMINAL devuelve el abono: igual que el panel', async () => {
    m = await crearMundoComisiones('d3-tpv')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    const abono = await cobrar(orderId, 50)
    await recordRefund(
      m.venueId,
      {
        venueId: m.venueId,
        originalPaymentId: abono,
        amount: 5000,
        reason: 'CUSTOMER_REQUEST',
        isPartialRefund: false,
        currency: 'MXN',
        idempotencyKey: `${m.key}-devuelve`,
      } as never,
      m.owner,
    )
    await procesarEfectos(m)
    expect(await queda(orderId, m.configId)).toEqual(['0.00'])
    await cobrar(orderId, 100)
    expect(await queda(orderId, m.configId)).toEqual(['10.00'])
  })

  it('🔴 dos abonos con centavos, devueltos al revés y en partes: cada esquema cobra EXACTO lo suyo', async () => {
    m = await crearMundoComisiones('d3-centavos', { includeTips: true })
    const [cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe])
    const delPostre = await otroEsquema(m, [postre], { includeTips: true })
    const orderId = await cuentaAbierta({
      subtotal: 100,
      renglones: [
        { categoryId: cafe, precio: 33.33 },
        { categoryId: postre, precio: 33.34 },
        { categoryId: cafe, precio: 33.33 },
      ],
    })
    const uno = await cobrar(orderId, 19.99, { propina: 3 })
    const dos = await cobrar(orderId, 30.01, { staffId: m.bea })
    await devolver(dos, 30.01)
    await devolver(uno, 7.01)
    await cobrar(orderId, 44.45, { staffId: m.bea, propina: 5 })
    await cobrar(orderId, 42.57)
    const bases = await Promise.all(
      [m.configId, delPostre].map(configId =>
        prisma.commissionCalculation.aggregate({
          where: { venueId: m.venueId, orderId, configId, voidedAt: null },
          _sum: { baseAmount: true, tipAmount: true },
        }),
      ),
    )
    expect(bases.map(b => b._sum.baseAmount!.minus(b._sum.tipAmount!).toFixed(2))).toEqual(['66.66', '33.34'])
  })

  it('🔴 después del abono devuelto, el cobro bueno devuelve un artículo: sólo pierde comisión SU categoría', async () => {
    m = await crearMundoComisiones('d3-luego-articulo')
    const [cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe])
    const delPostre = await otroEsquema(m, [postre])
    const orderId = await cuentaAbierta({
      subtotal: 120,
      renglones: [
        { categoryId: cafe, precio: 20 },
        { categoryId: postre, precio: 100 },
      ],
    })
    await devolver(await cobrar(orderId, 60), 60)
    const pago = await cobrar(orderId, 120)
    const [, idPostre] = await idsDe(orderId)
    await issueRefund({
      venueId: m.venueId,
      paymentId: pago,
      items: [{ orderItemId: idPostre }],
      reason: 'RETURNED_GOODS',
      staffId: m.owner,
    })
    await procesarEfectos(m)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['2.00', '0.00'])
  })

  it('🔴 un producto agregado después de devolver el abono también comisiona completo', async () => {
    m = await crearMundoComisiones('d3-agrega')
    const [cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe])
    const delPostre = await otroEsquema(m, [postre])
    const orderId = await cuentaAbierta({ subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    await devolver(await cobrar(orderId, 50), 50)
    await agregarRenglon(m, orderId, { categoryId: postre, precio: 40 })
    await cobrar(orderId, 140)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['10.00', '4.00'])
  })

  it('un abono con la comisión anulada a mano y luego devuelto: su comisión no revive y la venta comisiona una vez', async () => {
    m = await crearMundoComisiones('d3-anulada')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    const abono = await cobrar(orderId, 50)
    const { id } = await prisma.commissionCalculation.findFirstOrThrow({ where: { venueId: m.venueId, paymentId: abono } })
    await anularComision({ calculationId: id, venueId: m.venueId, actorId: m.owner, motivo: 'prueba' })
    await devolver(abono, 50)
    await cobrar(orderId, 100)
    expect(await queda(orderId, m.configId)).toEqual(['10.00'])
  })
})

describe('D3 · lo que no vuelve a deberse no cambia', () => {
  it('devolver un ARTÍCULO de una cuenta con abono no reabre saldo: la venta comisiona lo que el cliente se quedó', async () => {
    m = await crearMundoComisiones('d3-articulo')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({
      subtotal: 100,
      renglones: [
        { categoryId: cafe, precio: 30 },
        { categoryId: cafe, precio: 70 },
      ],
    })
    const abono = await cobrar(orderId, 50)
    const [primero] = await idsDe(orderId)
    const { refundId } = await issueRefund({
      venueId: m.venueId,
      paymentId: abono,
      items: [{ orderItemId: primero }],
      reason: 'RETURNED_GOODS',
      staffId: m.owner,
    })
    await procesarEfectos(m)
    expect((await prisma.payment.findUniqueOrThrow({ where: { id: refundId } })).reopenedAmount).toBeNull()
    await cobrar(orderId, 50)
    expect(await queda(orderId, m.configId)).toEqual(['7.00'])
  })

  it('un artículo y luego lo demás del abono por importe: el artículo no vuelve a comisionar y el resto sí', async () => {
    m = await crearMundoComisiones('d3-mixta')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({
      subtotal: 100,
      renglones: [
        { categoryId: cafe, precio: 30 },
        { categoryId: cafe, precio: 70 },
      ],
    })
    const abono = await cobrar(orderId, 50)
    const [primero] = await idsDe(orderId)
    await issueRefund({
      venueId: m.venueId,
      paymentId: abono,
      items: [{ orderItemId: primero }],
      reason: 'RETURNED_GOODS',
      staffId: m.owner,
    })
    await devolver(abono, 20)
    await cobrar(orderId, 70)
    expect(await queda(orderId, m.configId)).toEqual(['7.00'])
  })

  it('devolver parte de una venta YA PAGADA no reabre nada: su comisión sólo baja', async () => {
    m = await crearMundoComisiones('d3-pagada')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await orden(m, { subtotal: 100, renglones: [{ categoryId: cafe, precio: 100 }] })
    const pago = await cobrar(orderId, 100)
    await issueRefund({ venueId: m.venueId, paymentId: pago, amount: 4000, reason: 'RETURNED_GOODS', staffId: m.owner })
    await procesarEfectos(m)
    expect(await queda(orderId, m.configId)).toEqual(['6.00'])
  })

  it('🔴 Codex r1: con la cuenta bloqueada, los otros cobros se leen una vez por esquema, no una por cada abono devuelto', async () => {
    m = await crearMundoComisiones('d3-lecturas')
    const [cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe])
    const delPostre = await otroEsquema(m, [postre])
    const orderId = await cuentaAbierta({
      subtotal: 100,
      renglones: [
        { categoryId: cafe, precio: 60 },
        { categoryId: postre, precio: 40 },
      ],
    })
    for (const monto of [10, 20, 30]) await devolver(await cobrar(orderId, monto), monto / 2)
    const pago = await cobro(m, orderId, 70)
    const lecturas = jest.spyOn(commissionUtils, 'otrosCobros')
    await planear(pago)
    const esquemas = lecturas.mock.calls.map(([, , configId]) => configId)
    lecturas.mockRestore()
    expect(esquemas.sort()).toEqual(['', m.configId, delPostre].sort())
    await procesarEfectos(m)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['6.00', '4.00'])
  })
})

describe('con la propina en la comisión (hz:97eaf58b:D1)', () => {
  it.each([
    ['10 % de lo suyo y de la propina', {}, '7.00'],
    ['monto fijo', { calcType: 'FIXED', defaultRate: 10 } as const, '10.00'],
  ])('🔴 un abono con propina se devuelve entero y la cuenta se vuelve a cobrar: «Postres» gana una vez, %s', async (_, esquema, paga) => {
    m = await crearMundoComisiones('d3-propina', { ...esquema, includeTips: true })
    const [postres, cafes] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [postres])
    const orderId = await cuentaAbierta({
      subtotal: 100,
      renglones: [
        { categoryId: postres, precio: 50 },
        { categoryId: cafes, precio: 50 },
      ],
    })
    const abono = await cobrar(orderId, 50, { propina: 10 })
    await issueRefund({
      venueId: m.venueId,
      paymentId: abono,
      salesRefundCents: 5000,
      tipRefundCents: 1000,
      amount: 6000,
      reason: 'RETURNED_GOODS',
      staffId: m.owner,
    } as never)
    await procesarEfectos(m)
    expect(await queda(orderId, m.configId)).toEqual(['0.00'])
    await cobrar(orderId, 100, { propina: 20 })
    expect(await queda(orderId, m.configId)).toEqual([paga])
  })

  it.each([
    ['juntas', [[5000, 1000]]],
    [
      'por separado',
      [
        [5000, 0],
        [0, 1000],
      ],
    ],
  ])('🔴 Codex r3: venta y propina devueltas %s: el cobro final se queda con todo el descuento de la cuenta', async (_, devoluciones) => {
    m = await crearMundoComisiones('d3-descuento', { includeTips: true })
    const cafe = await categoria(m)
    const orderId = await cuentaAbierta({ subtotal: 124, discountAmount: 24, renglones: [{ categoryId: cafe, precio: 124 }] })
    const abono = await cobrar(orderId, 50, { propina: 10 })
    for (const [venta, propina] of devoluciones) {
      await issueRefund({
        venueId: m.venueId,
        paymentId: abono,
        salesRefundCents: venta,
        tipRefundCents: propina,
        amount: venta + propina,
        reason: 'RETURNED_GOODS',
        staffId: m.owner,
      } as never)
      await procesarEfectos(m)
    }
    const final = await cobrar(orderId, 100)
    const fila = await prisma.commissionCalculation.findFirstOrThrow({ where: { paymentId: final, configId: m.configId } })
    expect([fila.discountAmount.toFixed(2), ...(await queda(orderId, m.configId))]).toEqual(['24.00', '10.00'])
  })
})
