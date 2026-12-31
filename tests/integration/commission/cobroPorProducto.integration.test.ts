// tests/integration/commission/cobroPorProducto.integration.test.ts
/**
 * 🔴 DINERO, contra Postgres REAL · hz:b315a89d:D5 (founder «a», 15-dic): cuando la cuenta se divide «Por producto», la comisión por categoría
 * de cada cobro sale de los productos que ESE cobro pagó. Antes cada cobro comisionaba un pedazo de toda la cuenta: quien sólo cobró el pan se
 * llevaba comisión del postre, y un «Monto fijo» se pagaba una vez por cada cobro de la mesa.
 *
 * Qué pagó un cobro lo dicen sus `PaymentAllocation.orderItemId`, nunca `splitType` ni el `amount` de la asignación.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --testPathPattern tests/integration/commission/cobroPorProducto.integration.test.ts --ci
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { createSplitCommissionForPayment } from '@/services/dashboard/commission/commission-calculation.service'
import { recordOrderPayment } from '@/services/tpv/payment.tpv.service'
import { COMISION_POR_RENGLON } from '@/services/dashboard/commission/repartoPorCobro'
import { crearFixture } from '../payments/webhookCheckpoint.fixture'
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

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null) }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/shared/cashDrawerPosting', () => ({
  ...jest.requireActual('@/services/shared/cashDrawerPosting'),
  postCashRefundToDrawer: jest.fn().mockResolvedValue(undefined),
  marcaDeLaCajaAlGuardar: jest.fn(async () => ({ cajaAlGuardar: 'NINGUNA' })),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

let m: MundoComisiones
let [cafe, postre, pan] = ['', '', '']
let [delPostre, delPan] = ['', '']

beforeAll(asegurarBaseDePrueba)
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  if (mundo) await borrarMundoComisiones(mundo)
})

type Cambios = NonNullable<Parameters<typeof otroEsquema>[2]>
/** Un esquema por categoría: café (el del mundo), postre y pan. Sin `tasas`, los tres al 10 %. */
async function mundoDeTres(nombre: string, cambios: Cambios = {}, tasas: [number, number, number] = [0.1, 0.1, 0.1]) {
  const con = (i: number) => ({ ...cambios, defaultRate: tasas[i] })
  m = await crearMundoComisiones(nombre, con(0))
  ;[cafe, postre, pan] = [await categoria(m), await categoria(m), await categoria(m)]
  await esquemaPorCategorias(m, [cafe])
  delPostre = await otroEsquema(m, [postre], con(1))
  delPan = await otroEsquema(m, [pan], con(2))
}
const idsDe = async (orderId: string) =>
  (await prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' }, select: { id: true }, take: 20 })).map(i => i.id)

type Cobro = Parameters<typeof cobro>[3]
/** El cobro con los productos que pagó, como los guarda la terminal: un reparto por renglón, a su `total` entero. Sin comisionar todavía. */
async function guardarPorProducto(orderId: string, monto: number, productos: string[], o: Cobro = {}) {
  const pago = await cobro(m, orderId, monto, o)
  for (const orderItemId of productos) {
    const { total } = await prisma.orderItem.findUniqueOrThrow({ where: { id: orderItemId } })
    await prisma.paymentAllocation.create({ data: { paymentId: pago, orderId, orderItemId, amount: total } })
  }
  return pago
}
async function comisionar(pago: string) {
  await planear(pago)
  await procesarEfectos(m)
  return pago
}
const porProducto = async (orderId: string, monto: number, productos: string[], o: Cobro = {}) =>
  comisionar(await guardarPorProducto(orderId, monto, productos, o))
const porImporte = async (orderId: string, monto: number, o: Cobro = {}) => comisionar(await cobro(m, orderId, monto, o))

/** La base de cada cobro en los esquemas de café, postre y pan. `null` = ese cobro no le pagó a ese esquema. */
const bases = (pago: string) =>
  Promise.all(
    [m.configId, delPostre, delPan].map(
      async configId =>
        (await prisma.commissionCalculation.findFirst({ where: { venueId: m.venueId, paymentId: pago, configId } }))?.baseAmount.toFixed(
          2,
        ) ?? null,
    ),
  )
const neto = (where: Prisma.CommissionCalculationWhereInput) => netoVivo({ venueId: m.venueId, ...where })
const quedaPorEsquema = (orderId: string) => Promise.all([m.configId, delPostre, delPan].map(configId => neto({ orderId, configId })))

const TRES_DE_90 = (): VentaDePrueba => ({
  subtotal: 270,
  renglones: [cafe, postre, pan].map(categoryId => ({ categoryId, precio: 90 })),
})

describe('D5 · la comisión sigue a los productos que pagó cada cobro (hz:b315a89d:D5)', () => {
  it('🔴 la ficha: Ana cobra café y postre, Bea el pan ⇒ cada quien la comisión de lo suyo', async () => {
    await mundoDeTres('d5-ficha', {}, [0.1, 0.15, 0.05])
    const orderId = await orden(m, TRES_DE_90())
    const [idCafe, idPostre, idPan] = await idsDe(orderId)
    const deAna = await porProducto(orderId, 180, [idCafe, idPostre])
    const deBea = await porProducto(orderId, 90, [idPan], { staffId: m.bea })
    expect([await bases(deAna), await bases(deBea)]).toEqual([
      ['90.00', '90.00', null],
      [null, null, '90.00'],
    ])
    expect([await neto({ orderId, staffId: m.ana }), await neto({ orderId, staffId: m.bea })]).toEqual(['22.50', '4.50'])
  })

  it('🔴 «Monto fijo»: $10 por categoría se pagan una vez cada uno, no una por cobro ($30, antes $60)', async () => {
    await mundoDeTres('d5-fijo', { calcType: 'FIXED' }, [10, 10, 10])
    const orderId = await orden(m, TRES_DE_90())
    const [idCafe, idPostre, idPan] = await idsDe(orderId)
    await porProducto(orderId, 180, [idCafe, idPostre])
    await porProducto(orderId, 90, [idPan], { staffId: m.bea })
    expect([await neto({ orderId, staffId: m.ana }), await neto({ orderId, staffId: m.bea })]).toEqual(['20.00', '10.00'])
  })

  it('🔴 devolver el café del cobro de Ana le quita sólo la comisión del café', async () => {
    await mundoDeTres('d5-devuelve', {}, [0.1, 0.15, 0.05])
    const orderId = await orden(m, TRES_DE_90())
    const [idCafe, idPostre, idPan] = await idsDe(orderId)
    const deAna = await porProducto(orderId, 180, [idCafe, idPostre])
    await porProducto(orderId, 90, [idPan], { staffId: m.bea })
    await issueRefund({
      venueId: m.venueId,
      paymentId: deAna,
      items: [{ orderItemId: idCafe }],
      reason: 'RETURNED_GOODS',
      staffId: m.owner,
    })
    await procesarEfectos(m)
    expect(await quedaPorEsquema(orderId)).toEqual(['0.00', '13.50', '4.50'])
  })

  it('🔴 por producto y luego el resto en un solo cobro: el resto no vuelve a comisionar el café', async () => {
    await mundoDeTres('d5-resto')
    const orderId = await orden(m, TRES_DE_90())
    const [idCafe] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 90, [idCafe])
    const p2 = await porImporte(orderId, 180)
    expect([await bases(p1), await bases(p2)]).toEqual([
      ['90.00', null, null],
      [null, '90.00', '90.00'],
    ])
  })

  it('🔴 un abono por importe y luego por producto: primero lo que falta de SU producto; lo que sobra, a los demás', async () => {
    await mundoDeTres('d5-abono')
    const orderId = await orden(m, TRES_DE_90())
    const [idCafe] = await idsDe(orderId)
    const p1 = await porImporte(orderId, 60)
    const p2 = await porProducto(orderId, 90, [idCafe])
    const p3 = await porImporte(orderId, 120)
    expect([await bases(p1), await bases(p2), await bases(p3)]).toEqual([
      ['20.00', '20.00', '20.00'],
      ['70.00', '10.00', '10.00'],
      [null, '60.00', '60.00'],
    ])
  })

  it('la asignación guarda el precio lleno, pero comisiona el dinero del cobro: mesa de $120 con $60 pagados, uno de $90 cobra $60', async () => {
    await mundoDeTres('d5-lleno')
    const orderId = await orden(m, {
      subtotal: 120,
      renglones: [
        { categoryId: cafe, precio: 90 },
        { categoryId: postre, precio: 30 },
      ],
    })
    const [idCafe] = await idsDe(orderId)
    const p1 = await porImporte(orderId, 60)
    const p2 = await porProducto(orderId, 60, [idCafe])
    expect([await bases(p1), await bases(p2)]).toEqual([
      ['45.00', '15.00', null],
      ['45.00', '15.00', null],
    ])
  })

  it('🔴 descuento de toda la cuenta: la terminal cobra el café a su precio; lo que sobra comisiona sobre lo demás y el total cuadra', async () => {
    await mundoDeTres('d5-descuento')
    const orderId = await orden(m, {
      subtotal: 200,
      discountAmount: 40,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    const [idCafe, idPostre] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 100, [idCafe])
    const p2 = await porProducto(orderId, 60, [idPostre], { staffId: m.bea })
    expect([await bases(p1), await bases(p2)]).toEqual([
      ['80.00', '20.00', null],
      [null, '60.00', null],
    ])
  })

  it('🔴 cargo por servicio: no es de ningún producto; la cuenta saldada comisiona exactamente lo vendido', async () => {
    await mundoDeTres('d5-cargo')
    const orderId = await orden(m, {
      subtotal: 200,
      cargo: 20,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    const [idCafe, idPostre] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 100, [idCafe])
    const p2 = await porProducto(orderId, 120, [idPostre])
    expect([await bases(p1), await bases(p2)]).toEqual([
      ['90.91', null, null],
      ['9.09', '100.00', null],
    ])
  })

  it('🔴 «precio de lista» con un postre regalado: cada cobro se lleva la parte de la cuenta que pagó', async () => {
    await mundoDeTres('d5-regalo', { includeDiscount: true })
    const orderId = await orden(m, {
      subtotal: 250,
      discountAmount: 50,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 50, descuento: 50 },
        { categoryId: pan, precio: 100 },
      ],
    })
    const [idCafe, , idPan] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 100, [idCafe])
    const p2 = await porProducto(orderId, 100, [idPan], { staffId: m.bea })
    expect([await bases(p1), await bases(p2)]).toEqual([
      ['100.00', '25.00', null],
      [null, '25.00', '100.00'],
    ])
  })

  it('🔴 «precio de lista» con descuento en el renglón: pagar el postre entero comisiona su precio entero', async () => {
    await mundoDeTres('d5-lista', { includeDiscount: true })
    const orderId = await orden(m, {
      subtotal: 200,
      discountAmount: 40,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100, descuento: 40 },
      ],
    })
    const [idCafe, idPostre] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 60, [idPostre])
    const p2 = await porProducto(orderId, 100, [idCafe], { staffId: m.bea })
    expect([await bases(p1), await bases(p2)]).toEqual([
      [null, '100.00', null],
      ['100.00', null, null],
    ])
  })

  it.each([
    ['por producto', true],
    ['por importe', false],
  ])(
    '🔴 «precio de lista» y un descuento de la cuenta después del primer cobro: quien la salda (%s) completa la lista',
    async (_, dice) => {
      await mundoDeTres(`d5-lista-desc-${dice}`, { includeDiscount: true })
      const orderId = await orden(m, {
        subtotal: 300,
        renglones: [cafe, postre, pan].map(categoryId => ({ categoryId, precio: 100 })),
      })
      const [idCafe, idPostre, idPan] = await idsDe(orderId)
      const p1 = await porProducto(orderId, 100, [idCafe])
      // El café pagó $100 y con el descuento vale $90: a lo demás le faltan $180 y sólo se deben $170. La cuenta queda saldada igual.
      await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 30, total: 270 } })
      const p2 = dice ? await porProducto(orderId, 170, [idPostre, idPan]) : await porImporte(orderId, 170)
      expect([await bases(p1), await bases(p2)]).toEqual([
        ['100.00', null, null],
        [null, '100.00', '100.00'],
      ])
    },
  )

  it('🔴 un descuento de la cuenta después del primer cobro: el segundo sigue comisionando los $170 que cobró, aunque su categoría ya llevara de más', async () => {
    await mundoDeTres('d5-desc-despues')
    const orderId = await orden(m, {
      subtotal: 300,
      renglones: [cafe, cafe, postre].map(categoryId => ({ categoryId, precio: 100 })),
    })
    const [idCafe, idOtroCafe, idPostre] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 100, [idCafe])
    await prisma.order.update({ where: { id: orderId }, data: { discountAmount: 30, total: 270 } })
    const p2 = await porProducto(orderId, 170, [idOtroCafe, idPostre])
    expect([await bases(p1), await bases(p2)]).toEqual([
      ['100.00', null, null],
      ['85.00', '85.00', null],
    ])
  })

  it('🔴 diez regalos de $10.01 a «precio de lista»: se redondea una vez por esquema, no por renglón (Codex diseño r1 #5)', async () => {
    await mundoDeTres('d5-redondeo', { includeDiscount: true })
    const orderId = await orden(m, {
      subtotal: 300.1,
      discountAmount: 100.1,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: pan, precio: 100 },
        ...Array.from({ length: 10 }, () => ({ categoryId: postre, precio: 10.01, descuento: 10.01 })),
      ],
    })
    const [idCafe, idPan] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 100, [idCafe])
    const p2 = await porProducto(orderId, 100, [idPan])
    expect([await bases(p1), await bases(p2)]).toEqual([
      ['100.00', '50.05', null],
      [null, '50.05', '100.00'],
    ])
  })

  it('🔴 dos terminales cobran el mismo café: no se comisiona dos veces; el segundo va a lo que falta', async () => {
    await mundoDeTres('d5-mismo')
    const orderId = await orden(m, TRES_DE_90())
    const [idCafe] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 90, [idCafe])
    const p2 = await porProducto(orderId, 90, [idCafe], { staffId: m.bea })
    const p3 = await porImporte(orderId, 90)
    expect([await bases(p1), await bases(p2), await bases(p3)]).toEqual([
      ['90.00', null, null],
      [null, '45.00', '45.00'],
      [null, '45.00', '45.00'],
    ])
  })

  it('un cobro por producto que llega con la cuenta ya pagada no comisiona nada', async () => {
    await mundoDeTres('d5-demas')
    const orderId = await orden(m, TRES_DE_90())
    const [idCafe] = await idsDe(orderId)
    await porImporte(orderId, 270)
    const deMas = await porProducto(orderId, 90, [idCafe], { staffId: m.bea })
    expect(await bases(deMas)).toEqual([null, null, null])
    expect(await quedaPorEsquema(orderId)).toEqual(['9.00', '9.00', '9.00'])
  })

  it('🔴 un pan agregado después de un cobro por producto: quien paga el pan comisiona sólo el pan', async () => {
    await mundoDeTres('d5-agrega')
    const orderId = await orden(m, {
      subtotal: 180,
      renglones: [
        { categoryId: cafe, precio: 90 },
        { categoryId: postre, precio: 90 },
      ],
    })
    const [idCafe] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 90, [idCafe])
    const idPan = await agregarRenglon(m, orderId, { categoryId: pan, precio: 40 })
    const p2 = await porProducto(orderId, 40, [idPan], { staffId: m.bea })
    const p3 = await porImporte(orderId, 90)
    expect([await bases(p1), await bases(p2), await bases(p3)]).toEqual([
      ['90.00', null, null],
      [null, null, '40.00'],
      [null, '90.00', null],
    ])
  })

  it('🔴 el café sube de precio después de pagarse: quien paga el postre no comisiona lo que falta del café', async () => {
    await mundoDeTres('d5-sube')
    const orderId = await orden(m, {
      subtotal: 200,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 100 },
      ],
    })
    const [idCafe, idPostre] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 100, [idCafe])
    await prisma.orderItem.update({ where: { id: idCafe }, data: { unitPrice: 120, total: 120 } })
    await prisma.order.update({ where: { id: orderId }, data: { subtotal: 220, total: 220 } })
    const p2 = await porProducto(orderId, 100, [idPostre], { staffId: m.bea })
    const p3 = await porImporte(orderId, 20)
    expect([await bases(p1), await bases(p2), await bases(p3)]).toEqual([
      ['100.00', null, null],
      [null, '100.00', null],
      ['20.00', null, null],
    ])
  })

  it('🔴 el esquema pasa de «precio de lista» a «lo cobrado» y el café creció: lo nuevo comisiona completo (Codex diseño r1 #2)', async () => {
    await mundoDeTres('d5-terminos', { includeDiscount: true })
    const orderId = await orden(m, { subtotal: 100, discountAmount: 50, renglones: [{ categoryId: cafe, precio: 100, descuento: 50 }] })
    const [idCafe] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 50, [idCafe])
    await prisma.orderItem.update({ where: { id: idCafe }, data: { quantity: 2, total: 200 } })
    await prisma.order.update({ where: { id: orderId }, data: { subtotal: 200, total: 150 } })
    await prisma.commissionConfig.update({ where: { id: m.configId }, data: { includeDiscount: false } })
    const p2 = await porImporte(orderId, 100)
    expect([await bases(p1), await bases(p2)]).toEqual([
      ['100.00', null, null],
      ['100.00', null, null],
    ])
  })

  it('🔴 una liga repartida entre dos personas: cada cobro comisiona sólo en el esquema de lo que pagó', async () => {
    await mundoDeTres('d5-liga')
    const orderId = await orden(m, TRES_DE_90())
    const [idCafe, idPostre] = await idsDe(orderId)
    const pagoDelPostre = await guardarPorProducto(orderId, 90, [idPostre])
    await createSplitCommissionForPayment(pagoDelPostre, [m.ana, m.bea])
    const pagoDelCafe = await guardarPorProducto(orderId, 90, [idCafe])
    await createSplitCommissionForPayment(pagoDelCafe, [m.ana, m.bea])
    for (const [paymentId, categoria] of [
      [pagoDelPostre, postre],
      [pagoDelCafe, cafe],
    ]) {
      const filas = await prisma.commissionCalculation.findMany({
        where: { paymentId },
        select: { staffId: true, netCommission: true, config: { select: { categoryIds: true } } },
      })
      expect(filas.map(f => f.staffId).sort()).toEqual([m.ana, m.bea].sort())
      expect(filas.every(f => f.config.categoryIds[0] === categoria && f.netCommission.toFixed(2) === '4.50')).toBe(true)
    }
  })

  it('🔴 con propina: sólo la comisiona el esquema de lo que ese cobro pagó', async () => {
    await mundoDeTres('d5-propina', { includeTips: true })
    const orderId = await orden(m, TRES_DE_90())
    const [idCafe] = await idsDe(orderId)
    const p1 = await porProducto(orderId, 90, [idCafe], { propina: 10 })
    expect(await bases(p1)).toEqual(['100.00', null, null])
  })

  it('🔴 la propina de quien pagó sólo el café no paga el «Monto fijo» de un postre de cortesía (Codex código r1 #2)', async () => {
    await mundoDeTres('d5-propina-cortesia', { calcType: 'FIXED', includeTips: true }, [10, 10, 10])
    const o = await orden(m, {
      subtotal: 100,
      renglones: [
        { categoryId: cafe, precio: 100 },
        { categoryId: postre, precio: 50, cortesia: true },
      ],
    })
    const [elCafe] = await idsDe(o)
    const pago = await porProducto(o, 100, [elCafe], { propina: 20 })
    expect(await bases(pago)).toEqual(['120.00', null, null])
    expect(await quedaPorEsquema(o)).toEqual(['10.00', '0.00', '0.00'])
  })

  it('un cobro rechazado no cuenta sus productos, y el mismo cobro planeado dos veces comisiona una', async () => {
    await mundoDeTres('d5-rechazado')
    const orderId = await orden(m, TRES_DE_90())
    const [idCafe] = await idsDe(orderId)
    const rechazado = await guardarPorProducto(orderId, 90, [idCafe])
    await prisma.payment.update({ where: { id: rechazado }, data: { status: 'FAILED' } })
    const bueno = await porImporte(orderId, 135)
    expect(await bases(bueno)).toEqual(['45.00', '45.00', '45.00'])
    const deCafe = await porProducto(orderId, 45, [idCafe])
    await comisionar(deCafe)
    expect(await bases(deCafe)).toEqual(['45.00', null, null])
    expect(await prisma.paymentEffect.count({ where: { venueId: m.venueId, kind: COMISION_POR_RENGLON, paymentId: deCafe } })).toBe(1)
    expect(await neto({ orderId, paymentId: deCafe })).toBe('4.50')
  })

  it('el café se anuló justo antes de registrarse el cobro (sin renglón asignado): va en proporción, como siempre', async () => {
    await mundoDeTres('d5-anulado')
    const orderId = await orden(m, TRES_DE_90())
    const pago = await cobro(m, orderId, 90)
    await prisma.paymentAllocation.create({ data: { paymentId: pago, orderId, amount: 90 } })
    await comisionar(pago)
    expect(await bases(pago)).toEqual(['30.00', '30.00', '30.00'])
  })

  it('con un abono de ANTES de publicar (sin lo guardado) la cuenta sigue con la regla de siempre', async () => {
    await mundoDeTres('d5-viejo')
    const orderId = await orden(m, TRES_DE_90())
    const [idCafe] = await idsDe(orderId)
    const viejo = await porImporte(orderId, 90)
    await prisma.paymentEffect.deleteMany({ where: { venueId: m.venueId, kind: COMISION_POR_RENGLON, paymentId: viejo } })
    const p2 = await porProducto(orderId, 90, [idCafe])
    expect(await bases(p2)).toEqual(['30.00', '30.00', '30.00'])
  })

  it('🔴 por el camino real de la TERMINAL: «Por producto» con tarjeta, dos comensales', async () => {
    const f = await crearFixture('d5tpv')
    try {
      const categorias: string[] = []
      for (const n of ['Café', 'Postre'])
        categorias.push((await prisma.menuCategory.create({ data: { venueId: f.venueId, name: n, slug: `${f.fixture}-${n}` } })).id)
      const esquemas: string[] = []
      for (const [i, categoryId] of categorias.entries())
        esquemas.push(
          (
            await prisma.commissionConfig.create({
              data: {
                venueId: f.venueId,
                name: `Categoría ${i}`,
                createdById: f.staffId,
                recipient: 'PROCESSOR',
                defaultRate: 0.1,
                includeTax: true,
                filterByCategories: true,
                categoryIds: [categoryId],
                effectiveFrom: new Date('2020-01-01T00:00:00Z'),
              },
            })
          ).id,
        )
      const venta = await f.nuevaVenta(150)
      const renglones: string[] = []
      for (const [i, precio] of [100, 50].entries()) {
        const producto = await prisma.product.create({
          data: { venueId: f.venueId, categoryId: categorias[i], name: `P${i}`, sku: `${f.fixture}-p${i}`, price: precio },
        })
        renglones.push(
          (
            await prisma.orderItem.create({
              data: {
                orderId: venta.id,
                productId: producto.id,
                productName: `P${i}`,
                quantity: 1,
                unitPrice: precio,
                taxAmount: 0,
                total: precio,
              },
            })
          ).id,
        )
      }
      const planeado = async (pesos: number, producto: string) => {
        const pago = await recordOrderPayment(
          f.venueId,
          venta.id,
          {
            ...f.registroDeLaTerminal({ attemptId: randomUUID(), amount: pesos * 100 }),
            splitType: 'PERPRODUCT',
            paidProductsId: [producto],
          } as any,
          f.staffId,
        )
        const efectos = await prisma.paymentEffect.findMany({
          where: { venueId: f.venueId, paymentId: pago.id, kind: 'COMMISSION' },
          take: 5,
        })
        return efectos.map(e => {
          const { configId, baseAmount } = e.payload as { configId: string; baseAmount: number }
          return [esquemas.indexOf(configId), Number(baseAmount)]
        })
      }
      expect(await planeado(50, renglones[1])).toEqual([[1, 50]])
      expect(await planeado(100, renglones[0])).toEqual([[0, 100]])
    } finally {
      for (const borrar of [
        () => prisma.paymentEffect.deleteMany({ where: { venueId: f.venueId } }),
        () => prisma.commissionCalculation.deleteMany({ where: { venueId: f.venueId } }),
        () => prisma.commissionConfig.deleteMany({ where: { venueId: f.venueId } }),
        () => prisma.activityLog.deleteMany({ where: { venueId: f.venueId } }),
        () => prisma.moneyAnomaly.deleteMany({ where: { venueId: f.venueId } }),
      ])
        await borrar()
      await f.limpiar()
      await prisma.product.deleteMany({ where: { venueId: f.venueId } })
      await prisma.menuCategory.deleteMany({ where: { venueId: f.venueId } })
      await f.destruir()
    }
  })
})
