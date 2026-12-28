/**
 * 🔴 DINERO (topes de uso), contra PostgreSQL real — hz:cf2c4372:D4, Task 5 (R6-1, R6-2).
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * Al separar la Mesa 4 ($250, 10 % de toda la cuenta = −$25), el descuento queda en dos partes (−$12 en «Mesa 4», −$13 en «Mesa 4 - 2»)
 * de UNA aplicación. Eso es un uso del cupón, un apartado, un canje, un uso del tope del catálogo y un ahorro de $25, pase lo que pase con
 * cada cuenta: se cobra una, se anula la otra, se anulan las dos a la vez, una baja a $0.
 *
 * Dos sabores de la misma mesa:
 * - `cupon`: cupón MESA10 (50 usos, 49 gastados) de un descuento con tope 100 (10 gastados). Aparta al aplicarse y se canjea al cobrar.
 * - `marcada`: descuento de catálogo aplicado en Mesas, que gastó su uso al aplicarse (`usoContado`): el tope dice 11 de 100.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { cancelOrder, removeOrderDiscount, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { removeDiscountFromOrder } from '@/services/dashboard/discountEngine.service'
import { recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'
import { deleteOrder } from '@/services/dashboard/order.dashboard.service'
import {
  getCouponCodeById,
  getCouponRedemptions,
  getCouponStats,
  recordCouponRedemption,
} from '@/services/dashboard/coupon.dashboard.service'
import { finalizeCouponsForOrder } from '@/services/shared/cuponDeLaVenta'
import { devolverUsosDeCuentaQueSeBorraEnTx, usosApartadosPorCupones, usosOcupadosDelTope } from '@/services/shared/usoDelDescuento'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

jest.setTimeout(180_000)

const venues: string[] = []

type Sabor = 'cupon' | 'marcada'
type Mesa = {
  venueId: string
  staffId: string
  orderId: string
  refresco: string
  pozole: string
  descuentoId: string
  cuponId: string
  filaId: string
}

async function mesa4(sabor: Sabor): Promise<Mesa> {
  const venueId = `uso-aplicacion-${randomUUID()}`
  venues.push(venueId)
  await prisma.organization.create({ data: { id: venueId, name: 'Uso', email: `${venueId}@example.test`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: 'Uso', slug: venueId, salesEnabled: true } })
  const staff = await prisma.staff.create({
    data: { email: `${venueId}@staff.test`, firstName: 'Mesero', lastName: 'Prueba', active: true },
  })
  await prisma.staffVenue.create({ data: { venueId, staffId: staff.id, role: 'MANAGER', active: true } })
  const table = await prisma.table.create({
    data: { venueId, number: randomUUID(), capacity: 8, qrCode: randomUUID(), status: 'OCCUPIED' },
  })
  const descuento = await prisma.discount.create({
    data: {
      venueId,
      name: sabor === 'cupon' ? 'Cupón 10 %' : 'Promo 10 %',
      type: 'PERCENTAGE',
      value: 10,
      scope: 'ORDER',
      maxTotalUses: 100,
      // La marcada ya gastó su uso al aplicarse en Mesas: 10 de antes + el suyo.
      currentUses: sabor === 'cupon' ? 10 : 11,
    },
    select: { id: true },
  })
  const cupon = await prisma.couponCode.create({
    data: { discountId: descuento.id, code: `MESA10-${randomUUID()}`, maxUses: 50, currentUses: 49 },
    select: { id: true },
  })
  const orden = await prisma.order.create({
    data: {
      venueId,
      tableId: table.id,
      orderNumber: randomUUID(),
      servedById: staff.id,
      covers: 6,
      subtotal: 250,
      taxAmount: 0,
      total: 250,
      remainingBalance: 250,
      contratoDePrecio: 'IVA_INCLUIDO',
    },
    select: { id: true },
  })
  const renglon = async (nombre: string, total: number, segundo: number) =>
    (
      await prisma.orderItem.create({
        data: {
          orderId: orden.id,
          productName: nombre,
          quantity: 1,
          unitPrice: total,
          total,
          taxAmount: 0,
          createdAt: new Date(Date.UTC(2026, 11, 21, 12, 0, segundo)),
        },
        select: { id: true },
      })
    ).id
  await renglon('Tacos', 120, 1)
  const refresco = await renglon('Refresco', 40, 2)
  const pozole = await renglon('Pozole', 90, 3)
  await prisma.table.update({ where: { id: table.id }, data: { currentOrderId: orden.id } })
  const fila = await prisma.orderDiscount.create({
    data: {
      orderId: orden.id,
      discountId: descuento.id,
      couponCodeId: sabor === 'cupon' ? cupon.id : null,
      type: 'PERCENTAGE',
      name: sabor === 'cupon' ? 'Cupón 10 %' : 'Promo 10 %',
      value: 10,
      amount: 25,
      usoContado: sabor === 'marcada',
    },
    select: { id: true },
  })
  await prisma.$transaction(tx => recalculateOrderTotals(orden.id, 0, 0, tx))
  return { venueId, staffId: staff.id, orderId: orden.id, refresco, pozole, descuentoId: descuento.id, cuponId: cupon.id, filaId: fila.id }
}

/** Separa el Refresco y el Pozole: «Mesa 4» se queda con −$12 y «Mesa 4 - 2» nace con −$13. */
async function separar(m: Mesa): Promise<string> {
  const r = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: `llave-${randomUUID()}` })
  return r.created.id
}

/** La cuenta queda pagada y su cupón se canjea, como al terminar un cobro. */
async function pagar(m: Mesa, orderId: string) {
  const o = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true } })
  await prisma.order.update({
    where: { id: orderId },
    data: { paymentStatus: 'PAID', status: 'COMPLETED', paidAmount: o.total, remainingBalance: 0 },
  })
  await finalizeCouponsForOrder(m.venueId, orderId)
}

/**
 * Anula desde el POS. Si otra caja cambió la mesa en ese instante (la otra cuenta se anuló a la vez), el POS recibe
 * ORDER_TABLE_TOPOLOGY_CHANGED, relee y vuelve a pedirlo: aquí igual.
 */
async function anular(m: Mesa, orderId: string): Promise<void> {
  try {
    await cancelOrder(m.venueId, orderId, 'prueba', m.staffId)
  } catch (error) {
    if (!String((error as Error).message).includes('ORDER_TABLE_TOPOLOGY_CHANGED')) throw error
    await cancelOrder(m.venueId, orderId, 'prueba', m.staffId)
  }
}

async function contadores(m: Mesa) {
  const [cupon, descuento, canjes] = await Promise.all([
    prisma.couponCode.findUniqueOrThrow({ where: { id: m.cuponId }, select: { currentUses: true } }),
    prisma.discount.findUniqueOrThrow({ where: { id: m.descuentoId }, select: { currentUses: true } }),
    prisma.couponRedemption.count({ where: { couponCodeId: m.cuponId } }),
  ])
  const tope = (await usosOcupadosDelTope(prisma, m.venueId, [m.descuentoId])).get(m.descuentoId)!
  const apartados = await usosApartadosPorCupones(prisma, m.venueId, m.descuentoId)
  return { cupon: cupon.currentUses, catalogo: descuento.currentUses, canjes, ocupados: tope.ocupados, tope: tope.tope, apartados }
}

type Quitador = 'pos' | 'motor'

/** Quita la fila de su cuenta: «pos» = el POS/Mesas (`removeOrderDiscount`); «motor» = el panel y la TPV (`removeDiscountFromOrder`). */
async function quitar(m: Mesa, orderId: string, quitador: Quitador): Promise<void> {
  const fila = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId }, select: { id: true } })
  if (quitador === 'pos') await removeOrderDiscount(m.venueId, orderId, fila.id, m.staffId)
  else await removeDiscountFromOrder(orderId, fila.id, m.staffId, m.venueId)
}

const parteDe = (orderId: string) => prisma.orderDiscount.findFirstOrThrow({ where: { orderId }, select: { id: true, usoContado: true } })

afterAll(async () => {
  if (venues.length === 0) return
  const ordenes = (await prisma.order.findMany({ where: { venueId: { in: venues } }, select: { id: true }, take: 500 })).map(o => o.id)
  await prisma.couponRedemption.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.separacionDeCuenta.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.posSyncIntent.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderServiceCharge.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.table.updateMany({ where: { venueId: { in: venues } }, data: { currentOrderId: null } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes } } })
  await prisma.$disconnect()
})

describe('Un uso, un apartado, un canje y un ahorro por aplicación (T-S)', () => {
  it('separar no gasta cupo: apartados 1, ocupados del tope 11 de 100', async () => {
    const m = await mesa4('cupon')
    expect(await contadores(m)).toMatchObject({ apartados: 1, ocupados: 11, tope: 100, cupon: 49 })
    await separar(m)
    expect(await contadores(m)).toMatchObject({ apartados: 1, ocupados: 11, tope: 100, cupon: 49, catalogo: 10, canjes: 0 })
  })

  it('cobrar la nueva y anular la original: cupón 50/50, catálogo 11', async () => {
    const m = await mesa4('cupon')
    const nueva = await separar(m)
    await pagar(m, nueva)
    await anular(m, m.orderId)
    expect(await contadores(m)).toMatchObject({ cupon: 50, catalogo: 11, canjes: 1, apartados: 0, ocupados: 11 })

    // Con la marca de Mesas: la parte cobrada sigue sosteniendo el uso aunque la marcada se anule.
    const k = await mesa4('marcada')
    const nuevaK = await separar(k)
    await pagar(k, nuevaK)
    await anular(k, k.orderId)
    expect((await contadores(k)).catalogo).toBe(11)
    expect((await parteDe(nuevaK)).usoContado).toBe(true)
  })

  it('al revés: lo mismo', async () => {
    const m = await mesa4('cupon')
    const nueva = await separar(m)
    await anular(m, nueva)
    expect(await contadores(m)).toMatchObject({ cupon: 49, apartados: 1, ocupados: 11 })
    await pagar(m, m.orderId)
    expect(await contadores(m)).toMatchObject({ cupon: 50, catalogo: 11, canjes: 1, apartados: 0, ocupados: 11 })

    const k = await mesa4('marcada')
    const nuevaK = await separar(k)
    await anular(k, nuevaK)
    await pagar(k, k.orderId)
    expect((await contadores(k)).catalogo).toBe(11)
  })

  it('anular las dos cuentas a la vez (Promise.all, 20 repeticiones) deja siempre 49/50 y 10, sea cual sea la que tenía la marca', async () => {
    for (let i = 0; i < 20; i++) {
      const sabor: Sabor = i % 5 === 4 ? 'cupon' : 'marcada'
      const m = await mesa4(sabor)
      const nueva = await separar(m)
      if (sabor === 'marcada' && i % 2 === 1) {
        // La marca vive en la nueva (como si la original ya se la hubiera pasado).
        await prisma.orderDiscount.update({ where: { id: m.filaId }, data: { usoContado: false } })
        await prisma.orderDiscount.updateMany({ where: { orderId: nueva }, data: { usoContado: true } })
      }
      await Promise.all([anular(m, m.orderId), anular(m, nueva)])
      expect(await contadores(m)).toMatchObject({ cupon: 49, catalogo: 10, apartados: 0, ocupados: 10, canjes: 0 })
      const marcas = await prisma.orderDiscount.count({ where: { orderId: { in: [m.orderId, nueva] }, usoContado: true } })
      expect(marcas).toBe(0)
    }
  })

  it('anular desde el panel (deleteOrder) y desde el POS a la vez: lo mismo', async () => {
    for (let i = 0; i < 8; i++) {
      const sabor: Sabor = i % 4 === 3 ? 'cupon' : 'marcada'
      const m = await mesa4(sabor)
      const nueva = await separar(m)
      const [panel, pos] = i % 2 === 0 ? [m.orderId, nueva] : [nueva, m.orderId]
      await Promise.all([deleteOrder(m.venueId, panel, m.staffId), anular(m, pos)])
      expect(await contadores(m)).toMatchObject({ cupon: 49, catalogo: 10, apartados: 0, ocupados: 10 })
    }
  })

  it('borrar la cuenta vacía abandonada con la hermana viva no devuelve el uso', async () => {
    const m = await mesa4('marcada')
    const nueva = await separar(m)
    // El barrido devuelve antes de borrar; aquí la cuenta queda como borrada (`DELETED`) en la misma transacción.
    const devueltos = await prisma.$transaction(async tx => {
      const n = await devolverUsosDeCuentaQueSeBorraEnTx(tx as never, m.venueId, m.orderId)
      await tx.order.update({ where: { id: m.orderId }, data: { status: 'DELETED' } })
      return n
    })
    expect(devueltos).toBe(0)
    expect((await contadores(m)).catalogo).toBe(11)
    // La marca pasó a la hermana: al anularla, el uso sí regresa (una vez).
    expect((await parteDe(nueva)).usoContado).toBe(true)
    await anular(m, nueva)
    expect((await contadores(m)).catalogo).toBe(10)
  })

  it('el canje ya registrado antes de separar no se repite al cobrar la nueva', async () => {
    const m = await mesa4('cupon')
    await recordCouponRedemption(m.venueId, m.cuponId, m.orderId, 25)
    expect(await contadores(m)).toMatchObject({ cupon: 50, catalogo: 11, canjes: 1 })
    const nueva = await separar(m)
    const canje = await prisma.couponRedemption.findFirstOrThrow({ where: { couponCodeId: m.cuponId }, select: { aplicacionId: true } })
    expect(canje.aplicacionId).toBe(m.filaId)
    await pagar(m, nueva)
    await pagar(m, m.orderId)
    expect(await contadores(m)).toMatchObject({ cupon: 50, catalogo: 11, canjes: 1, apartados: 0, ocupados: 11 })
  })

  it('una parte que baja a $0 y la otra anulada: devuelve el uso una vez', async () => {
    // La marcada baja a $0 y se anula la otra: la aplicación ya no descuenta nada en ninguna cuenta viva.
    const a = await mesa4('marcada')
    const nuevaA = await separar(a)
    await prisma.orderDiscount.update({ where: { id: a.filaId }, data: { amount: 0 } })
    await anular(a, nuevaA)
    expect((await contadores(a)).catalogo).toBe(10)
    await anular(a, a.orderId)
    expect((await contadores(a)).catalogo).toBe(10)

    // Al revés: la nueva baja a $0 y se anula la marcada.
    const b = await mesa4('marcada')
    const nuevaB = await separar(b)
    await prisma.orderDiscount.updateMany({ where: { orderId: nuevaB }, data: { amount: 0 } })
    await anular(b, b.orderId)
    expect((await contadores(b)).catalogo).toBe(10)
    await anular(b, nuevaB)
    expect((await contadores(b)).catalogo).toBe(10)

    // Con cupón: la parte en $0 no aparta.
    const c = await mesa4('cupon')
    const nuevaC = await separar(c)
    await prisma.orderDiscount.updateMany({ where: { orderId: nuevaC }, data: { amount: 0 } })
    expect((await contadores(c)).apartados).toBe(1)
    await anular(c, c.orderId)
    expect(await contadores(c)).toMatchObject({ apartados: 0, ocupados: 10, cupon: 49 })
  })

  // Fix round 1 (revisión de Task 5): con el quitador del motor, la marca de una hermana en $0 ES el uso de la aplicación.
  it('la marca quedó en «Mesa 4» que bajó a $0 y se quita el descuento de «Mesa 4 - 2» por el motor: catálogo 10, nunca 9', async () => {
    const m = await mesa4('marcada')
    const nueva = await separar(m)
    // La cortesía de los Tacos deja la parte de «Mesa 4» en $0, todavía con la marca.
    await prisma.orderDiscount.update({ where: { id: m.filaId }, data: { amount: 0 } })
    await quitar(m, nueva, 'motor')
    expect((await contadores(m)).catalogo).toBe(10)
    expect((await parteDe(m.orderId)).usoContado).toBe(false)
    await anular(m, m.orderId)
    expect((await contadores(m)).catalogo).toBe(10)
  })

  it.each([
    ['pos', 'original primero'],
    ['pos', 'nueva primero'],
    ['motor', 'original primero'],
    ['motor', 'nueva primero'],
  ] as const)('quitar el descuento de una parte y luego de la otra (%s, %s) devuelve un uso, como sin separar', async (quitador, orden) => {
    for (const sabor of ['cupon', 'marcada'] as const) {
      // Sin separar: lo que deja quitar el descuento de la Mesa 4 entera.
      const base = await mesa4(sabor)
      await quitar(base, base.orderId, quitador)
      const esperado = await contadores(base)
      expect(esperado).toMatchObject({ cupon: 49, catalogo: 10, apartados: 0, ocupados: 10, canjes: 0 })

      const m = await mesa4(sabor)
      const nueva = await separar(m)
      const partes = orden === 'original primero' ? [m.orderId, nueva] : [nueva, m.orderId]
      await quitar(m, partes[0], quitador)
      expect(await contadores(m)).toMatchObject({ cupon: 49, catalogo: sabor === 'cupon' ? 10 : 11, apartados: sabor === 'cupon' ? 1 : 0 })
      await quitar(m, partes[1], quitador)
      expect(await contadores(m)).toEqual(esperado)
    }
  })

  it('detalle, historial y estadísticas dicen $25 con las dos pagadas y $13 con sólo la nueva', async () => {
    const m = await mesa4('cupon')
    const nueva = await separar(m)
    const ahorro = async () => {
      const [detalle, historial, stats] = await Promise.all([
        getCouponCodeById(m.venueId, m.cuponId),
        getCouponRedemptions(m.venueId, 1, 20, m.cuponId),
        getCouponStats(m.venueId),
      ])
      expect(detalle.redemptions).toHaveLength(1)
      expect(historial.data).toHaveLength(1)
      expect(stats.totalRedemptions).toBe(1)
      return [detalle.redemptions[0].amountSaved, historial.data[0].amountSaved, stats.totalSaved]
    }
    await pagar(m, nueva)
    expect(await ahorro()).toEqual([13, 13, 13])
    await pagar(m, m.orderId)
    expect(await ahorro()).toEqual([25, 25, 25])
  })

  it('reembolsar «Mesa 4 - 2» no baja el ahorro: sigue $25', async () => {
    const m = await mesa4('cupon')
    const nueva = await separar(m)
    await pagar(m, nueva)
    await pagar(m, m.orderId)
    await prisma.order.update({ where: { id: nueva }, data: { paymentStatus: 'REFUNDED' } })
    const detalle = await getCouponCodeById(m.venueId, m.cuponId)
    expect(detalle.redemptions.map(r => r.amountSaved)).toEqual([25])
  })

  it('recordCouponRedemption del panel sobre la cuenta nueva no crea un segundo canje', async () => {
    const m = await mesa4('cupon')
    const nueva = await separar(m)
    await pagar(m, m.orderId)
    await recordCouponRedemption(m.venueId, m.cuponId, nueva, 13)
    expect(await contadores(m)).toMatchObject({ cupon: 50, catalogo: 11, canjes: 1 })
  })
})
