/**
 * 🔴 DINERO (tope por clienta y lectores), contra PostgreSQL real — hz:cf2c4372:D4, Task 6.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * Al separar la Mesa 4 ($250, 10 % de toda la cuenta = −$25) el descuento queda en dos partes de UNA aplicación, que lleva congelada su
 * identidad: la cuenta donde nació y la clienta a quien se le dio (puede ser ninguna). Con ella se leen el tope por clienta y los
 * reportes: separar no gasta otro uso, cambiar la clienta de una cuenta no mueve el uso de la beneficiaria, y los reportes cuentan 1
 * aplicación con la suma de sus partes ($25).
 *
 * Y lo que más importa, porque estos lectores corren en todos los negocios todos los días: una cuenta que NUNCA se separó da los números
 * de siempre (el último caso es una guardia con los números escritos: pasa igual con el código de antes de esta tarea).
 */
import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { BadRequestError } from '@/errors/AppError'
import { splitOrderItems } from '@/services/mobile/order.mobile.service'
import { compOrderItem, recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'
import { recordCouponRedemption, validateCouponCode } from '@/services/dashboard/coupon.dashboard.service'
import { getCustomerDiscounts, getEligibleDiscounts } from '@/services/dashboard/discountEngine.service'
import { getDiscountById, getDiscountStats } from '@/services/dashboard/discount.dashboard.service'
import { listarDescuentosAplicados } from '@/services/dashboard/descuentosAplicados.service'
import { juntarFichas } from '@/services/dashboard/juntarFichas.service'
import { listarMisDescuentos } from '@/services/public/customerPortal.public.service'
import { apartarCupon, finalizeCouponsForOrder } from '@/services/shared/cuponDeLaVenta'
import { withDeadlockRetry } from '@/utils/serializableRetry'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))

jest.setTimeout(180_000)

const venues: string[] = []

type Negocio = { venueId: string; staffId: string; descuentoId: string; cuponId: string; codigo: string; ella: string; otra: string }
type Mesa = Negocio & { orderId: string; refresco: string; pozole: string }

/** Un negocio con el descuento «Cupón 10 %», su código, y dos clientas que lo traen asignado (así lo leen su ficha y «Mi cuenta»). */
async function negocio(): Promise<Negocio> {
  const venueId = `lector-aplicacion-${randomUUID()}`
  venues.push(venueId)
  await prisma.organization.create({ data: { id: venueId, name: 'Lector', email: `${venueId}@example.test`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: 'Lector', slug: venueId, salesEnabled: true } })
  const staff = await prisma.staff.create({
    data: { email: `${venueId}@staff.test`, firstName: 'Mesero', lastName: 'Prueba', active: true },
  })
  await prisma.staffVenue.create({ data: { venueId, staffId: staff.id, role: 'MANAGER', active: true } })
  const ella = (await prisma.customer.create({ data: { venueId, firstName: 'Ella' }, select: { id: true } })).id
  const otra = (await prisma.customer.create({ data: { venueId, firstName: 'Otra' }, select: { id: true } })).id
  const descuentoId = (
    await prisma.discount.create({
      data: { venueId, name: 'Cupón 10 %', type: 'PERCENTAGE', value: 10, scope: 'ORDER', maxTotalUses: 100, currentUses: 10 },
      select: { id: true },
    })
  ).id
  await prisma.customerDiscount.createMany({ data: [ella, otra].map(customerId => ({ customerId, discountId: descuentoId })) })
  const codigo = `MESA10-${randomUUID()}`.toUpperCase()
  const cuponId = (
    await prisma.couponCode.create({
      data: { discountId: descuentoId, code: codigo, maxUses: 50, currentUses: 0 },
      select: { id: true },
    })
  ).id
  return { venueId, staffId: staff.id, descuentoId, cuponId, codigo, ella, otra }
}

/** La Mesa 4: $250 con el 10 % de toda la cuenta (−$25), puesto con su código MESA10 (lo normal), sin él, o de las dos formas. */
async function mesa4(opciones: { conClienta: boolean; puesto?: Array<'con código' | 'sin código'> }): Promise<Mesa> {
  const n = await negocio()
  const table = await prisma.table.create({
    data: { venueId: n.venueId, number: randomUUID(), capacity: 8, qrCode: randomUUID(), status: 'OCCUPIED' },
  })
  const orden = await prisma.order.create({
    data: {
      venueId: n.venueId,
      tableId: table.id,
      orderNumber: randomUUID(),
      servedById: n.staffId,
      customerId: opciones.conClienta ? n.ella : null,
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
  for (const forma of opciones.puesto ?? ['con código']) {
    await prisma.orderDiscount.create({
      data: {
        orderId: orden.id,
        discountId: n.descuentoId,
        couponCodeId: forma === 'con código' ? n.cuponId : null,
        type: 'PERCENTAGE',
        name: 'Cupón 10 %',
        value: 10,
        amount: 25,
      },
    })
  }
  await prisma.$transaction(tx => recalculateOrderTotals(orden.id, 0, 0, tx))
  return { ...n, orderId: orden.id, refresco, pozole }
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

const ponerClienta = (orderId: string, customerId: string | null) => prisma.order.update({ where: { id: orderId }, data: { customerId } })

/** Una venta de mostrador de $100, pagada y sin separar, con sus filas de descuento (por default, el descuento del negocio). */
async function venta(
  n: Negocio,
  filas: Array<Partial<Prisma.OrderDiscountUncheckedCreateWithoutOrderInput> & { amount: number }>,
  datos: Partial<Prisma.OrderUncheckedCreateInput> = {},
) {
  return prisma.order.create({
    data: {
      venueId: n.venueId,
      orderNumber: randomUUID(),
      status: 'COMPLETED',
      paymentStatus: 'PAID',
      subtotal: 100,
      taxAmount: 0,
      total: 100,
      paidAmount: 100,
      remainingBalance: 0,
      createdAt: new Date('2026-10-01T18:00:00.000Z'),
      ...datos,
      orderDiscounts: {
        create: filas.map(f => ({ discountId: n.descuentoId, type: 'FIXED_AMOUNT' as const, name: 'Descuento', value: f.amount, ...f })),
      },
    },
    select: { id: true },
  })
}

const LECTORES = ['motor', 'asignado', 'portal', 'apartar', 'codigo'] as const
type Usos = Record<(typeof LECTORES)[number], number | null>
const todos = (n: number): Usos => ({ motor: n, asignado: n, portal: n, apartar: n, codigo: n })

/**
 * Cuántos usos de `clienta` cuenta cada lector del tope: el menor tope con que todavía le deja usar el descuento, menos uno (1 = con tope
 * de 1 ya no le toca y con tope de 2 le queda otro). «motor» = descuentos automáticos de la cuenta; «asignado» = los de su ficha;
 * «portal» = su lista en «Mi cuenta»; «apartar» y «codigo» = el cupón puesto en otra venta suya, con el tope en el descuento y en el código.
 */
async function usos(n: Negocio, clienta: string): Promise<Usos> {
  const cupon = { id: n.cuponId, code: n.codigo, discount: { id: n.descuentoId }, minimo: null }
  const deja = () =>
    withDeadlockRetry(tx => apartarCupon(tx, n.venueId, cupon, clienta), { etiqueta: 'lectoresDeLaAplicacion' }).then(
      () => true,
      error => {
        if (error instanceof BadRequestError) return false
        throw error
      },
    )
  const topar = async (descuento: number | null, codigo: number | null) => {
    await prisma.discount.update({ where: { id: n.descuentoId }, data: { maxUsesPerCustomer: descuento } })
    await prisma.couponCode.update({ where: { id: n.cuponId }, data: { maxUsesPerCustomer: codigo } })
  }
  const cuenta: Usos = { motor: null, asignado: null, portal: null, apartar: null, codigo: null }
  for (let tope = 1; tope <= 8 && LECTORES.some(l => cuenta[l] === null); tope++) {
    await topar(null, tope)
    const codigo = await deja()
    await topar(tope, null)
    const [motor, asignado, portal, apartar] = await Promise.all([
      getEligibleDiscounts(n.venueId, clienta, 250).then(l => l.some(d => d.id === n.descuentoId)),
      getCustomerDiscounts(n.venueId, clienta, 250).then(l => l.some(d => d.id === n.descuentoId)),
      listarMisDescuentos(n.venueId, clienta, {}).then(p => p.items.some(i => i.nombre === 'Cupón 10 %')),
      deja(),
    ])
    const ahora = { motor, asignado, portal, apartar, codigo }
    for (const l of LECTORES) if (cuenta[l] === null && ahora[l]) cuenta[l] = tope - 1
  }
  await topar(null, null)
  return cuenta
}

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

describe('El tope por clienta y los reportes leen la aplicación, no las filas (T-S)', () => {
  it('tope de 1 por clienta: separar no gasta otro uso', async () => {
    const m = await mesa4({ conClienta: true })
    const antes = await usos(m, m.ella)
    const nueva = await separar(m)
    await ponerClienta(nueva, m.ella)
    // Dos cuentas de la misma clienta, un solo uso.
    expect({ antes, despues: await usos(m, m.ella) }).toEqual({ antes: todos(1), despues: todos(1) })
  })

  it('un descuento puesto DESPUÉS en la cuenta nueva cuenta como uso propio', async () => {
    const m = await mesa4({ conClienta: true })
    const nueva = await separar(m)
    await ponerClienta(nueva, m.ella)
    // La cajera pone el cupón otra vez en «Mesa 4 - 2»: esa fila nace sin aplicación y es SU uso (el segundo de ella).
    await prisma.orderDiscount.create({
      data: {
        orderId: nueva,
        discountId: m.descuentoId,
        couponCodeId: m.cuponId,
        type: 'PERCENTAGE',
        name: 'Cupón 10 %',
        value: 10,
        amount: 5,
      },
    })
    expect(await usos(m, m.ella)).toEqual(todos(2))
  })

  it('cambiar la clienta de la cuenta nueva no mueve el uso de la beneficiaria original', async () => {
    const m = await mesa4({ conClienta: true })
    const nueva = await separar(m)
    await ponerClienta(nueva, m.otra)
    const enLaNueva = { ella: await usos(m, m.ella), otra: await usos(m, m.otra) }
    // Ni cambiándola en las dos: el uso es de a quien se le dio, no de quien paga.
    await ponerClienta(m.orderId, m.otra)
    const enLasDos = { ella: await usos(m, m.ella), otra: await usos(m, m.otra) }
    const deElla = { ella: todos(1), otra: todos(0) }
    expect({ enLaNueva, enLasDos }).toEqual({ enLaNueva: deElla, enLasDos: deElla })
  })

  it('una aplicación sin clienta sigue sin clienta aunque después le pongan una a la cuenta', async () => {
    const m = await mesa4({ conClienta: false })
    const nueva = await separar(m)
    await ponerClienta(m.orderId, m.ella)
    await ponerClienta(nueva, m.ella)
    expect(await usos(m, m.ella)).toEqual(todos(0))
  })

  it('reportes y portal: 1 aplicación y $25 de ahorro si se pagan las dos', async () => {
    const m = await mesa4({ conClienta: true })
    const nueva = await separar(m)
    await ponerClienta(nueva, m.ella)
    await pagar(m, nueva)
    await pagar(m, m.orderId)

    const { totalRedemptions, totalSaved, topDiscounts } = await getDiscountStats(m.venueId)
    const reporte = await listarDescuentosAplicados(m.venueId)
    expect({
      usos: await usos(m, m.ella),
      detalle: (await getDiscountById(m.venueId, m.descuentoId)).usage,
      estadisticas: { totalRedemptions, totalSaved, topDiscounts },
      reporte: { totales: reporte.totales, porMotivo: reporte.porMotivo },
      // La lista sigue enseñando cada parte en su cuenta.
      partes: reporte.rows.map(r => r.amount).sort((a, b) => a - b),
    }).toEqual({
      usos: todos(1),
      detalle: { total: 1, pos: 1, ligasPagadas: 0 },
      estadisticas: {
        totalRedemptions: 1,
        totalSaved: 25,
        topDiscounts: [{ id: m.descuentoId, name: 'Cupón 10 %', type: 'PERCENTAGE', redemptions: 1, totalSaved: 25 }],
      },
      reporte: { totales: { count: 1, amount: 25 }, porMotivo: [{ reason: null, isAutomatic: false, count: 1, amount: 25 }] },
      partes: [12, 13],
    })
  })

  it('una parte que quedó en $0.00 (regalaron sus dos productos) no sale en la lista, como en los totales', async () => {
    const m = await mesa4({ conClienta: false })
    const nueva = await separar(m)
    for (const itemId of [m.refresco, m.pozole]) {
      await compOrderItem({ venueId: m.venueId, orderId: nueva, itemId, reason: 'Tardó la cocina', staffId: m.staffId })
    }
    const parte = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId: nueva }, select: { amount: true } })
    expect(Number(parte.amount)).toBe(0) // la fila sigue ahí: si le quitan la cortesía, vuelve

    const reporte = await listarDescuentosAplicados(m.venueId)
    expect({ totales: reporte.totales, filas: reporte.pagination.total, importes: reporte.rows.map(r => r.amount) }).toEqual({
      totales: { count: 1, amount: 12 },
      filas: 1,
      importes: [12],
    })
  })

  it('el mismo descuento puesto dos veces en una cuenta (con su código y sin él) sigue siendo UN uso después de separarla', async () => {
    // El tope cuenta CUENTAS: son dos aplicaciones que nacieron en la misma. Por eso se lee la cuenta donde nació y no la aplicación.
    const m = await mesa4({ conClienta: true, puesto: ['con código', 'sin código'] })
    const antes = await usos(m, m.ella)
    const nueva = await separar(m)
    await ponerClienta(nueva, m.ella)
    expect({ antes, despues: await usos(m, m.ella) }).toEqual({ antes: todos(1), despues: todos(1) })
  })

  it('el canje a mano del panel en una cuenta separada queda a nombre de la beneficiaria', async () => {
    const m = await mesa4({ conClienta: true })
    const nueva = await separar(m)
    // La cuenta nueva la paga otra, y con ella lo canjean en el panel.
    const canje = await recordCouponRedemption(m.venueId, m.cuponId, nueva, 13, m.otra)
    const cuenta = { ella: await usos(m, m.ella), otra: await usos(m, m.otra) }
    // Con tope de 1, «validar cupón» (que cuenta canjes) se lo niega a ella y no a la otra.
    await prisma.discount.update({ where: { id: m.descuentoId }, data: { maxUsesPerCustomer: 1 } })
    const validar = async (clienta: string) => (await validateCouponCode(m.venueId, m.codigo, 250, clienta)).errorCode ?? 'vale'
    expect({ canje: canje.customerId, cuenta, valida: { ella: await validar(m.ella), otra: await validar(m.otra) } }).toEqual({
      canje: m.ella,
      cuenta: { ella: todos(1), otra: todos(0) },
      valida: { ella: 'CUSTOMER_LIMIT', otra: 'vale' },
    })
  })

  it('al juntar la ficha de la beneficiaria con otra suya, su uso pasa a la que queda', async () => {
    // hz:95925cb6:D13: el uso sigue a la persona, como sus ventas. Si se quedara en la ficha que se fue, juntarlas le regalaría otro uso.
    const m = await mesa4({ conClienta: true, puesto: ['sin código'] })
    const nueva = await separar(m)
    await pagar(m, nueva)
    await pagar(m, m.orderId)
    // Dos fichas con el mismo teléfono; la que se va, sin descuento asignado (con él no se juntan).
    await prisma.customerDiscount.deleteMany({ where: { customerId: m.ella } })
    await prisma.customer.update({ where: { id: m.otra }, data: { phone: '5512345678' } })
    await prisma.customer.update({ where: { id: m.ella }, data: { phone: '+525512345678' } })

    const junta = await juntarFichas({ venueId: m.venueId, quedaId: m.otra, seVanIds: [m.ella] }, { motivo: 'Prueba hz:cf2c4372:D4' })
    const deLaQueQueda = await usos(m, m.otra)
    // Y lo que se guarde después con el id de la ficha que se fue lo cambia la base.
    const parte = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId: nueva }, select: { id: true } })
    const tardia = await prisma.orderDiscount.update({ where: { id: parte.id }, data: { beneficiarioCustomerId: m.ella } })
    expect({ junta, deLaQueQueda, tardia: tardia.beneficiarioCustomerId }).toEqual({
      junta: expect.objectContaining({ juntadas: true }),
      deLaQueQueda: { motor: 1, asignado: 1, portal: 1, apartar: 0, codigo: 0 },
      tardia: m.otra,
    })
  })
})

describe('Guardia: lo que nunca se separó se lee igual que antes de T-S', () => {
  it('periodo, estados, $0, sin descuento del catálogo, vales V7, ligas, otra sucursal, desempates y dos filas en una cuenta', async () => {
    const n = await negocio()
    const vecino = await negocio()
    const empatados: string[] = []
    for (let i = 0; i < 5; i++) {
      const d = await prisma.discount.create({ data: { venueId: n.venueId, name: 'Empatado', type: 'FIXED_AMOUNT', value: 10 } })
      empatados.push(d.id)
    }
    const conCupon = { couponCodeId: n.cuponId }
    const suya = { customerId: n.ella }

    // El periodo es del 10 al 12 de noviembre en la hora del negocio: de 2026-11-10T06:00:00.000Z a 2026-11-13T05:59:59.999Z.
    const enPunto = { desde: new Date('2026-11-10T06:00:00.000Z'), hasta: new Date('2026-11-13T05:59:59.999Z') }
    const dentro = { createdAt: new Date('2026-11-11T18:00:00.000Z') }
    // Las orillas, por la hora de llegada y por la del aparato (venta sin red), y las del margen con que se busca la llegada.
    await venta(n, [{ amount: 90, reason: 'Llega al abrir' }], { ...suya, createdAt: enPunto.desde })
    await venta(n, [{ amount: 80, reason: 'Llega al cerrar', ...conCupon }], { customerId: n.otra, createdAt: enPunto.hasta })
    await venta(n, [{ amount: 70, reason: 'Aparato al abrir' }], { ...dentro, clientCreatedAt: enPunto.desde })
    await venta(n, [{ amount: 60, reason: 'Aparato al cerrar, llega 25 h después' }], {
      createdAt: new Date('2026-11-14T06:59:59.999Z'),
      clientCreatedAt: enPunto.hasta,
    })
    await venta(n, [{ amount: 50, reason: 'Aparato al abrir, llega 1 h antes' }], {
      createdAt: new Date('2026-11-10T05:00:00.000Z'),
      clientCreatedAt: enPunto.desde,
    })
    // Fuera del periodo por un milisegundo.
    for (const fuera of [
      { createdAt: new Date('2026-11-10T05:59:59.999Z') },
      { createdAt: new Date('2026-11-13T06:00:00.000Z') },
      { ...dentro, clientCreatedAt: new Date('2026-11-10T05:59:59.999Z') },
      { ...dentro, clientCreatedAt: new Date('2026-11-13T06:00:00.000Z') },
      { createdAt: new Date('2026-11-14T07:00:00.000Z'), clientCreatedAt: enPunto.hasta },
      { createdAt: new Date('2026-11-10T04:59:59.999Z'), clientCreatedAt: enPunto.desde },
    ])
      await venta(n, [{ amount: 1, reason: 'Fuera' }], fuera)
    // Lo que no es del negocio o no es una venta viva: nadie lo cuenta.
    await venta(n, [{ amount: 1000, reason: 'Cancelada', ...conCupon }], { ...suya, ...dentro, status: 'CANCELLED' })
    await venta(n, [{ amount: 1000, reason: 'Borrada', ...conCupon }], { ...suya, ...dentro, status: 'DELETED' })
    await venta(vecino, [{ amount: 1000, reason: 'Del vecino', discountId: n.descuentoId }], dentro)
    // Filas raras: el reporte las cuenta; el tope por clienta no cuenta la del vale ni la que no es del catálogo, y la de $0 sí.
    await venta(n, [{ amount: 40, reason: 'Vale V7', reparto: { deValeV7: true } }], { ...suya, ...dentro })
    await venta(n, [{ amount: 30, reason: 'A mano', discountId: null }], { ...suya, ...dentro })
    await venta(n, [{ amount: 20, reason: 'Liga de pago' }], { ...suya, ...dentro, source: 'PAYMENT_LINK' })
    await venta(n, [{ amount: 0, reason: 'En $0', ...conCupon }], { ...suya, ...dentro })
    await venta(
      n,
      [
        { amount: 0.1, reason: 'Dos filas' },
        { amount: 0.2, reason: 'Dos filas', ...conCupon },
      ],
      { ...suya, ...dentro },
    )
    // Empates: motivos con la misma suma, y descuentos con los mismos canjes.
    await venta(n, [{ amount: 10, discountId: empatados[0] }], dentro)
    await venta(n, [{ amount: 10, reason: 'Empate B', discountId: empatados[1] }], dentro)
    await venta(n, [{ amount: 10, reason: 'Empate A', discountId: empatados[2] }], dentro)
    await venta(n, [{ amount: 10, discountId: empatados[3] }])
    await venta(n, [{ amount: 10, discountId: empatados[4] }])
    // Una ya canjeada: es un canje, ya no un apartado.
    const canjeada = await venta(n, [{ amount: 5, ...conCupon }], suya)
    await prisma.couponRedemption.create({
      data: { couponCodeId: n.cuponId, orderId: canjeada.id, customerId: n.ella, amountSaved: 5 },
    })

    const { totalRedemptions, totalSaved, topDiscounts } = await getDiscountStats(n.venueId)
    const reporte = await listarDescuentosAplicados(n.venueId, { from: '2026-11-10', to: '2026-11-12' })
    expect({
      ella: await usos(n, n.ella),
      otra: await usos(n, n.otra),
      detalle: (await getDiscountById(n.venueId, n.descuentoId)).usage,
      estadisticas: { totalRedemptions, totalSaved, topDiscounts },
      reporte: { totales: reporte.totales, filas: reporte.pagination.total, porMotivo: reporte.porMotivo },
    }).toEqual({
      ella: { motor: 5, asignado: 5, portal: 5, apartar: 3, codigo: 3 },
      otra: todos(1),
      detalle: { total: 17, pos: 16, ligasPagadas: 1 },
      estadisticas: {
        totalRedemptions: 23,
        totalSaved: 501.3,
        topDiscounts: [
          { id: n.descuentoId, name: 'Cupón 10 %', type: 'PERCENTAGE', redemptions: 17, totalSaved: 421.3 },
          ...[...empatados]
            .sort()
            .slice(0, 4)
            .map(id => ({ id, name: 'Empatado', type: 'FIXED_AMOUNT', redemptions: 1, totalSaved: 10 })),
        ],
      },
      reporte: {
        totales: { count: 14, amount: 470.3 },
        filas: 14,
        porMotivo: [
          { reason: 'Llega al abrir', isAutomatic: false, count: 1, amount: 90 },
          { reason: 'Llega al cerrar', isAutomatic: false, count: 1, amount: 80 },
          { reason: 'Aparato al abrir', isAutomatic: false, count: 1, amount: 70 },
          { reason: 'Aparato al cerrar, llega 25 h después', isAutomatic: false, count: 1, amount: 60 },
          { reason: 'Aparato al abrir, llega 1 h antes', isAutomatic: false, count: 1, amount: 50 },
          { reason: 'Vale V7', isAutomatic: false, count: 1, amount: 40 },
          { reason: 'A mano', isAutomatic: false, count: 1, amount: 30 },
          { reason: 'Liga de pago', isAutomatic: false, count: 1, amount: 20 },
          { reason: 'Empate A', isAutomatic: false, count: 1, amount: 10 },
          { reason: 'Empate B', isAutomatic: false, count: 1, amount: 10 },
          { reason: null, isAutomatic: false, count: 1, amount: 10 },
          { reason: 'Dos filas', isAutomatic: false, count: 2, amount: 0.3 },
          { reason: 'En $0', isAutomatic: false, count: 1, amount: 0 },
        ],
      },
    })
  })
})
