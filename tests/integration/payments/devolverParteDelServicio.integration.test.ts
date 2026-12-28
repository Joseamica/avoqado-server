// tests/integration/payments/devolverParteDelServicio.integration.test.ts
/**
 * 🔴 DINERO, contra Postgres REAL y por el camino de siempre (`issueRefund` + los dos detalles que leen las pantallas + el worker de
 * comisiones) · hz:28d26371:D3.
 *
 * Una cuenta de $1,000 con servicio de 10 %: al devolver el platillo de $300 el cliente recibía $300, y había pagado $330 por él. La parte
 * del servicio en PORCENTAJE regresa con el producto; un cobro de monto FIJO no es de ningún producto y se devuelve por importe.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --testPathPattern tests/integration/payments/devolverParteDelServicio.integration.test.ts --ci
 */
import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { getPaymentById } from '@/services/dashboard/payment.dashboard.service'
import { getTransactionDetail } from '@/services/mobile/transaction.mobile.service'
import { mergeOrders, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { recorrerLibros } from '@/services/fiscal/librosDeOrdenes'
import {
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
} from '../commission/_mundoComisiones'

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

type Producto = { precio: number; cantidad?: number; categoryId?: string; tratamiento?: 'IVA_0' }

/** Una cuenta con estos productos y sus cobros por servicio (el % ya calculado, como lo deja `applyServiceCharge`). */
async function cuenta(productos: Producto[], cargos: Array<{ tipo: 'PERCENTAGE' | 'FIXED_AMOUNT'; valor: number; monto: number }>) {
  const general = await categoria(m)
  const orderId = await orden(m, {
    subtotal: productos.reduce((s, p) => s + p.precio * (p.cantidad ?? 1), 0),
    cargo: cargos.reduce((s, c) => s + c.monto, 0),
    renglones: productos.map(p => ({ ...p, categoryId: p.categoryId ?? general })),
  })
  for (const c of cargos)
    await prisma.orderServiceCharge.create({
      data: { orderId, name: 'Servicio', type: c.tipo, value: c.valor, amount: c.monto, taxable: true },
    })
  const items = await prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' }, select: { id: true }, take: 20 })
  return { orderId, ids: items.map(i => i.id) }
}
const devolver = (paymentId: string, items: Array<{ orderItemId: string; quantity?: number }>) =>
  issueRefund({ venueId: m.venueId, paymentId, items, reason: 'RETURNED_GOODS', staffId: m.owner })
/** Lo que quedó escrito: la venta devuelta (en positivo) y sus artículos. */
async function guardada(refundId: string) {
  const p = await prisma.payment.findUniqueOrThrow({ where: { id: refundId } })
  return { venta: -Number(p.amount), articulos: (p.processorData as any).refundedItems as any[] }
}
/** Lo que enseñan el POS y el panel del renglón. */
async function enPantalla(paymentId: string, orderItemId: string) {
  const pos: any = (await getTransactionDetail(m.venueId, paymentId)).items.find(i => i.id === orderItemId)
  const panel: any = ((await getPaymentById(m.venueId, paymentId)) as any).order.items.find((i: any) => i.id === orderItemId)
  return { pos, panel }
}

/** La cuenta como estaba en la mesa, sin cobrar: así se separa y se fusiona. `cobrada` la regresa a pagada. */
const abrir = async (orderId: string) => {
  const { total } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true } })
  await prisma.order.update({
    where: { id: orderId },
    data: { status: 'CONFIRMED', paymentStatus: 'PENDING', paidAmount: 0, remainingBalance: total },
  })
}
const cobrada = async (orderId: string) => {
  const { total } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true } })
  await prisma.order.update({
    where: { id: orderId },
    data: { status: 'COMPLETED', paymentStatus: 'PAID', paidAmount: total, remainingBalance: 0 },
  })
  return cobro(m, orderId, Number(total))
}

describe('devolver un producto regresa su parte del servicio en %', () => {
  it('🔴 $300 de $1,000 con 10 %: la pantalla dice $330, se devuelven $330 y queda guardado cuánto es de servicio', async () => {
    m = await crearMundoComisiones('servicio-uno')
    const { orderId, ids } = await cuenta([{ precio: 300 }, { precio: 700 }], [{ tipo: 'PERCENTAGE', valor: 10, monto: 100 }])
    const pago = await cobro(m, orderId, 1100)

    const { pos, panel } = await enPantalla(pago, ids[0])
    for (const x of [pos, panel]) expect(x).toMatchObject({ chargedTotal: 330, chargedServiceCharge: 30 })

    const { refundId } = await devolver(pago, [{ orderItemId: ids[0] }])
    const r = await guardada(refundId)
    expect(r.venta).toBe(330)
    expect(r.articulos).toEqual([
      expect.objectContaining({ orderItemId: ids[0], amountCents: 30000, amount: 300, serviceChargeCents: 3000, lineChargedCents: 30000 }),
    ])
    expect((await enPantalla(pago, ids[0])).pos).toMatchObject({ refundedQty: 1, refundedAmount: 330 })
  })

  it('🔴 con un cobro FIJO además: devolver todos los productos regresa sus $1,100 y deja los $250, que salen por importe', async () => {
    m = await crearMundoComisiones('servicio-fijo')
    const { orderId, ids } = await cuenta(
      [{ precio: 300 }, { precio: 700 }],
      [
        { tipo: 'PERCENTAGE', valor: 10, monto: 100 },
        { tipo: 'FIXED_AMOUNT', valor: 250, monto: 250 },
      ],
    )
    const pago = await cobro(m, orderId, 1350)
    const uno = await guardada((await devolver(pago, [{ orderItemId: ids[0] }])).refundId)
    const dos = await guardada((await devolver(pago, [{ orderItemId: ids[1] }])).refundId)
    expect([uno.venta, dos.venta]).toEqual([330, 770])
    const fijo = await issueRefund({ venueId: m.venueId, paymentId: pago, amount: 25000, reason: 'RETURNED_GOODS', staffId: m.owner })
    expect((await guardada(fijo.refundId)).venta).toBe(250)
  })

  it('🔴 3 piezas de $3.33 con 10 % ($1.00), de una en una: cada devolución es lo que calcula la pantalla y juntas dan $10.99', async () => {
    m = await crearMundoComisiones('servicio-piezas')
    const { orderId, ids } = await cuenta([{ precio: 3.33, cantidad: 3 }], [{ tipo: 'PERCENTAGE', valor: 10, monto: 1 }])
    const pago = await cobro(m, orderId, 10.99)
    const pasos: Array<[venta: number, producto: number, servicio: number]> = []
    for (let i = 0; i < 3; i++) {
      const r = await guardada((await devolver(pago, [{ orderItemId: ids[0], quantity: 1 }])).refundId)
      pasos.push([r.venta, r.articulos[0].amountCents, r.articulos[0].serviceChargeCents])
    }
    // `lineRefundAmount` del panel y `RefundAmountCalculator` del POS sobre $10.99: 3.67, 3.66, 3.66.
    expect(pasos).toEqual([
      [3.67, 333, 34],
      [3.66, 333, 33],
      [3.66, 333, 33],
    ])
  })

  it('🔴 cuenta dividida en dos cobros: el producto regresa con su servicio una sola vez, salga del cobro que salga', async () => {
    m = await crearMundoComisiones('servicio-dividida')
    const { orderId, ids } = await cuenta([{ precio: 300 }, { precio: 700 }], [{ tipo: 'PERCENTAGE', valor: 10, monto: 100 }])
    const a = await cobro(m, orderId, 550)
    const b = await cobro(m, orderId, 550)
    expect((await guardada((await devolver(a, [{ orderItemId: ids[0] }])).refundId)).venta).toBe(330)
    await expect(devolver(b, [{ orderItemId: ids[0] }])).rejects.toThrow(/ya se devolvió en otro cobro/)
  })

  it('🔴 separar y luego fusionar con una mesa sin servicio: cada producto regresa lo que ÉL pagó, no un promedio', async () => {
    m = await crearMundoComisiones('servicio-fusion')
    const mesa4 = await cuenta([{ precio: 300 }, { precio: 200 }], [{ tipo: 'PERCENTAGE', valor: 10, monto: 50 }])
    const mesa7 = await cuenta([{ precio: 700 }], [])
    await prisma.orderServiceCharge.updateMany({ where: { orderId: mesa4.orderId }, data: { isAutomatic: true } }) // el que se deja separar
    await abrir(mesa4.orderId)
    await abrir(mesa7.orderId)
    const separada = (await splitOrderItems(m.venueId, mesa4.orderId, [mesa4.ids[0]], m.owner)).created.id
    await mergeOrders(m.venueId, mesa7.orderId, separada, m.owner)
    const pago = await cobrada(mesa7.orderId)
    expect(Number((await prisma.payment.findUniqueOrThrow({ where: { id: pago } })).amount)).toBe(1030)

    const { pos, panel } = await enPantalla(pago, mesa4.ids[0])
    for (const x of [pos, panel]) expect(x).toMatchObject({ chargedTotal: 330, chargedServiceCharge: 30 })
    expect((await enPantalla(pago, mesa7.ids[0])).pos.chargedTotal).toBe(700)
    expect((await guardada((await devolver(pago, [{ orderItemId: mesa4.ids[0] }])).refundId)).venta).toBe(330)
    expect((await guardada((await devolver(pago, [{ orderItemId: mesa7.ids[0] }])).refundId)).venta).toBe(700)
  })

  it('🔴 partes iguales: el platillo de $300 cabe en su cobro de $302.50, así que se devuelve con los $2.50 de servicio que caben', async () => {
    m = await crearMundoComisiones('servicio-iguales')
    const { orderId, ids } = await cuenta([{ precio: 300 }, { precio: 250 }], [{ tipo: 'PERCENTAGE', valor: 10, monto: 55 }])
    const [a, b] = [await cobro(m, orderId, 302.5), await cobro(m, orderId, 302.5)]
    const { pos, panel } = await enPantalla(a, ids[0])
    for (const x of [pos, panel]) expect(x).toMatchObject({ chargedTotal: 302.5, chargedServiceCharge: 2.5 })
    const r = await guardada((await devolver(a, [{ orderItemId: ids[0] }])).refundId)
    expect([r.venta, r.articulos[0].amountCents, r.articulos[0].serviceChargeCents]).toEqual([302.5, 30000, 250])
    expect((await guardada((await devolver(b, [{ orderItemId: ids[1] }])).refundId)).venta).toBe(275)
  })

  it('🔴 dividida por producto y su cobro quedó 1 ¢ abajo: el producto se devuelve por lo que se cobró', async () => {
    m = await crearMundoComisiones('servicio-centavo')
    const { orderId, ids } = await cuenta([{ precio: 55 }, { precio: 65 }], [{ tipo: 'PERCENTAGE', valor: 12.5, monto: 15 }])
    await cobro(m, orderId, 61.88)
    const b = await cobro(m, orderId, 73.12)
    expect((await enPantalla(b, ids[1])).pos.chargedTotal).toBe(73.12)
    expect((await guardada((await devolver(b, [{ orderItemId: ids[1] }])).refundId)).venta).toBe(73.12)
  })

  it('control — un renglón de varias piezas no se topa: una de dos tazas de $150 regresa $165 aunque las dos no quepan en ese cobro', async () => {
    m = await crearMundoComisiones('servicio-tope-piezas')
    const { orderId, ids } = await cuenta([{ precio: 150, cantidad: 2 }, { precio: 250 }], [{ tipo: 'PERCENTAGE', valor: 10, monto: 55 }])
    const a = await cobro(m, orderId, 302.5)
    await cobro(m, orderId, 302.5)
    expect((await enPantalla(a, ids[0])).pos.chargedTotal).toBe(330)
    expect((await guardada((await devolver(a, [{ orderItemId: ids[0], quantity: 1 }])).refundId)).venta).toBe(165)
  })

  it('🔴 si lo guardado del servicio no suma lo que se cobró, no se adivina: ni la pantalla ofrece importe ni se devuelve por producto', async () => {
    m = await crearMundoComisiones('servicio-roto')
    const { orderId, ids } = await cuenta([{ precio: 300 }, { precio: 700 }], [{ tipo: 'PERCENTAGE', valor: 10, monto: 100 }])
    await prisma.orderServiceCharge.updateMany({ where: { orderId }, data: { renglones: { [ids[0]]: { cents: 1, base: 30000 } } } })
    const pago = await cobro(m, orderId, 1100)
    expect((await enPantalla(pago, ids[0])).pos).not.toHaveProperty('chargedTotal')
    await expect(devolver(pago, [{ orderItemId: ids[0] }])).rejects.toThrow(/cobro por servicio.*por importe/)
  })

  it('🔴 comisión: devolver el café con su servicio le quita al esquema del café sólo el café, y al del postre nada', async () => {
    m = await crearMundoComisiones('servicio-comision')
    const [cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe])
    const delPostre = await otroEsquema(m, [postre])
    const { orderId, ids } = await cuenta(
      [
        { precio: 300, categoryId: cafe },
        { precio: 700, categoryId: postre },
      ],
      [{ tipo: 'PERCENTAGE', valor: 10, monto: 100 }],
    )
    const pago = await cobro(m, orderId, 1100)
    await planear(pago)
    await procesarEfectos(m)
    const quedan = () => Promise.all([m.configId, delPostre].map(configId => netoVivo({ venueId: m.venueId, orderId, configId })))
    expect(await quedan()).toEqual(['30.00', '70.00'])
    await devolver(pago, [{ orderItemId: ids[0] }])
    await procesarEfectos(m)
    expect(await quedan()).toEqual(['0.00', '70.00'])
  })

  it('🔴 IVA del mes: el pan al 0 % que vuelve con su servicio baja $100 al 0 % y $10 al 16 %, leído de la base', async () => {
    m = await crearMundoComisiones('servicio-libro')
    const { orderId, ids } = await cuenta(
      [{ precio: 100, tratamiento: 'IVA_0' }, { precio: 116 }],
      [{ tipo: 'PERCENTAGE', valor: 10, monto: 21.6 }],
    )
    const pago = await cobro(m, orderId, 237.6)
    const { refundId } = await devolver(pago, [{ orderItemId: ids[0] }])
    const partes = new Map<string, unknown>()
    await prisma.$transaction(tx =>
      recorrerLibros(tx, { venueId: m.venueId, orderIds: [orderId], hasta: new Date(Date.now() + 86_400_000) }, (mov, parte) =>
        partes.set(mov.id, { porTratamiento: parte.porTratamiento, aproximada: parte.aproximada }),
      ),
    )
    expect(partes.get(refundId)).toEqual({
      porTratamiento: { IVA_0: { baseCents: -10000, ivaCents: 0 }, IVA_16: { baseCents: -862, ivaCents: -138 } },
      aproximada: false,
    })
  })

  it('control — sin cobro por servicio nada cambia: ni la pantalla ni lo guardado hablan de él', async () => {
    m = await crearMundoComisiones('servicio-control')
    const { orderId, ids } = await cuenta([{ precio: 300 }, { precio: 700 }], [])
    const pago = await cobro(m, orderId, 1000)
    const { pos, panel } = await enPantalla(pago, ids[0])
    for (const x of [pos, panel]) {
      expect(x.chargedTotal).toBe(300)
      expect(x).not.toHaveProperty('chargedServiceCharge')
    }
    const r = await guardada((await devolver(pago, [{ orderItemId: ids[0] }])).refundId)
    expect(r.venta).toBe(300)
    expect(r.articulos[0]).not.toHaveProperty('serviceChargeCents')
  })

  it('control — sólo un cobro FIJO: el producto se devuelve a su precio, sin parte del descorche', async () => {
    m = await crearMundoComisiones('servicio-solo-fijo')
    const { orderId, ids } = await cuenta([{ precio: 300 }], [{ tipo: 'FIXED_AMOUNT', valor: 250, monto: 250 }])
    const pago = await cobro(m, orderId, 550)
    expect((await enPantalla(pago, ids[0])).pos.chargedTotal).toBe(300)
    expect((await guardada((await devolver(pago, [{ orderItemId: ids[0] }])).refundId)).venta).toBe(300)
  })
})
