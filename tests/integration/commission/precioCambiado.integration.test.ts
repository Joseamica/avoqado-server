// tests/integration/commission/precioCambiado.integration.test.ts
/**
 * 🔴 DINERO, contra Postgres REAL y con el escritor real de la terminal (`addItemsToOrder`) · hz:b315a89d:D4.
 *
 * El dueño cambia el precio de un producto mientras hay una cuenta abierta y en esa cuenta se suben las piezas del MISMO renglón: el renglón
 * guarda su cantidad y su importe nuevos, pero su precio por pieza sigue siendo el viejo. La comisión por categoría salía de precio × cantidad
 * y no de lo que la cuenta cobra: 2 piezas de $100 más una de $120 ($320) comisionaban $300.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --testPathPattern tests/integration/commission/precioCambiado.integration.test.ts --ci
 */
import prisma from '@/utils/prismaClient'
import { listaDeLaOrden, ORDEN_PARA_REPARTO_SELECT } from '@/services/dashboard/commission/commission-utils'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { createOrderFromReservation } from '@/services/reservation/createOrderFromReservation'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'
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
  type VentaDePrueba,
} from './_mundoComisiones'
import { withSerializableRetry } from '@/utils/serializableRetry'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))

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

async function cuentaAbierta(v: VentaDePrueba): Promise<string> {
  const id = await orden(m, v)
  const { total } = await prisma.order.findUniqueOrThrow({ where: { id }, select: { total: true } })
  await prisma.order.update({
    where: { id },
    data: { paidAmount: 0, remainingBalance: total, status: 'CONFIRMED', paymentStatus: 'PENDING' },
  })
  return id
}
async function cobrar(orderId: string, monto: number) {
  const pago = await cobro(m, orderId, monto)
  await planear(pago)
  await procesarEfectos(m)
  return pago
}
async function devolver(paymentId: string, pesos: number) {
  await issueRefund({
    venueId: m.venueId,
    paymentId,
    salesRefundCents: pesos * 100,
    tipRefundCents: 0,
    amount: pesos * 100,
    reason: 'RETURNED_GOODS',
    staffId: m.owner,
  } as never)
  await procesarEfectos(m)
}
/** DUEÑO cambia el precio del producto del primer renglón y MESERO deja ese renglón con `piezas`, por el servicio de la terminal. */
async function cambiaPrecioYPiezas(orderId: string, precio: number, piezas: number, kilos?: number) {
  const { id, productId } = await prisma.orderItem.findFirstOrThrow({ where: { orderId }, orderBy: { createdAt: 'asc' } })
  await prisma.product.update({ where: { id: productId! }, data: { price: precio, ...(kilos ? { soldByWeight: true } : {}) } })
  // La terminal reconoce el renglón pesado por la llave que ella misma le puso.
  if (kilos) await prisma.orderItem.update({ where: { id }, data: { externalId: `linea-${id}` } })
  const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })
  await addItemsToOrder(
    m.venueId,
    orderId,
    [{ productId: productId!, quantity: piezas, ...(kilos ? { weightQuantity: kilos, externalId: `linea-${id}` } : {}) }],
    version,
  )
  const [renglon] = await prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' }, take: 1 })
  const { total } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true } })
  return { piezas: renglon.quantity, unitario: Number(renglon.unitPrice), importe: Number(renglon.total), cuenta: Number(total) }
}
/** RECEPCIÓN marca la llegada de una reserva de ese producto, por el servicio real. Devuelve la cuenta que abrió. */
async function llegaReserva(productId: string, lugares: number, extra?: { price: number; modifierId?: string }): Promise<string> {
  const enUnaHora = new Date(Date.now() + 3600_000)
  const { id: reservationId } = await prisma.reservation.create({
    data: {
      venueId: m.venueId,
      confirmationCode: m.key,
      startsAt: enUnaHora,
      endsAt: enUnaHora,
      blockedEndsAt: enUnaHora,
      duration: 60,
      status: 'CHECKED_IN',
      productId,
      partySize: lugares,
      guestName: 'Ana',
      ...(extra ? { modifiers: { create: { productId, name: 'Esmalte', quantity: 1, ...extra } } } : {}),
    },
  })
  const llegada = await withSerializableRetry(tx => createOrderFromReservation(tx, { reservationId, venueId: m.venueId }), {
    reintentarInterbloqueo: true,
  })
  return llegada!.orderId
}
/** Un producto del negocio, sin venta. */
async function producto(categoryId: string, precio: number): Promise<string> {
  const orderId = await cuentaAbierta({ subtotal: precio, renglones: [{ categoryId, precio }] })
  return (await prisma.orderItem.findFirstOrThrow({ where: { orderId } })).productId!
}
/** Un extra de ese precio en el catálogo del negocio. */
async function extraDe(price: number): Promise<string> {
  const group = { create: { venueId: m.venueId, name: 'Extras' } }
  return (await prisma.modifier.create({ data: { name: `Extra de ${price}`, price, group } })).id
}
/** La TERMINAL guarda un renglón en la cuenta (con `externalId`, el que ya existe). Devuelve lo que cobra la cuenta. */
async function guarda(orderId: string, renglon: Parameters<typeof addItemsToOrder>[2][number]): Promise<string> {
  const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })
  await addItemsToOrder(m.venueId, orderId, [renglon], version)
  return (await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true } })).total.toFixed(2)
}
const queda = (orderId: string, ...configs: string[]) =>
  Promise.all(configs.map(configId => netoVivo({ venueId: m.venueId, orderId, configId })))

describe('D4 · el precio cambió y se subieron las piezas del mismo renglón (hz:b315a89d:D4)', () => {
  it('🔴 con un abono: 2 × $100 y una más a $120 ⇒ comisiona los $320 que cobra la cuenta (la ficha)', async () => {
    m = await crearMundoComisiones('d4-abono')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 200, renglones: [{ categoryId: cafe, precio: 100, cantidad: 2 }] })
    await cobrar(orderId, 100)
    expect(await cambiaPrecioYPiezas(orderId, 120, 3)).toEqual({ piezas: 3, unitario: 100, importe: 320, cuenta: 320 })
    await cobrar(orderId, 220)
    expect(await queda(orderId, m.configId)).toEqual(['32.00'])
  })

  it('🔴 sin abono: las 3 piezas se cobran a $120 y comisionan $360', async () => {
    m = await crearMundoComisiones('d4-sin-abono')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 200, renglones: [{ categoryId: cafe, precio: 100, cantidad: 2 }] })
    expect(await cambiaPrecioYPiezas(orderId, 120, 3)).toEqual({ piezas: 3, unitario: 100, importe: 360, cuenta: 360 })
    await cobrar(orderId, 360)
    expect(await queda(orderId, m.configId)).toEqual(['36.00'])
  })

  it('🔴 sin subir piezas: la terminal vuelve a mandar la cuenta y el renglón queda al precio nuevo', async () => {
    m = await crearMundoComisiones('d4-reenvio')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 200, renglones: [{ categoryId: cafe, precio: 100, cantidad: 2 }] })
    expect(await cambiaPrecioYPiezas(orderId, 120, 2)).toEqual({ piezas: 2, unitario: 100, importe: 240, cuenta: 240 })
    await cobrar(orderId, 240)
    expect(await queda(orderId, m.configId)).toEqual(['24.00'])
  })

  it('🔴 por peso: medio kilo que pasó de $116 a $140 el kilo comisiona los $70 cobrados', async () => {
    m = await crearMundoComisiones('d4-peso')
    const queso = await categoria(m)
    await esquemaPorCategorias(m, [queso])
    const orderId = await cuentaAbierta({ subtotal: 58, renglones: [{ categoryId: queso, precio: 116, kilos: 0.5 }] })
    expect(await cambiaPrecioYPiezas(orderId, 140, 1, 0.5)).toEqual({ piezas: 1, unitario: 116, importe: 70, cuenta: 70 })
    await cobrar(orderId, 70)
    expect(await queda(orderId, m.configId)).toEqual(['7.00'])
  })

  it('🔴 con D3: el abono se devuelve y se vuelve a cobrar, con el precio cambiado entre medio', async () => {
    m = await crearMundoComisiones('d4-d3')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 200, renglones: [{ categoryId: cafe, precio: 100, cantidad: 2 }] })
    const abono = await cobrar(orderId, 100)
    expect(await cambiaPrecioYPiezas(orderId, 120, 3)).toMatchObject({ importe: 320, cuenta: 320 })
    await devolver(abono, 100)
    expect(await queda(orderId, m.configId)).toEqual(['0.00'])
    await cobrar(orderId, 320)
    expect(await queda(orderId, m.configId)).toEqual(['32.00'])
  })

  it('🔴 el precio BAJÓ: no comisiona más de lo que cobró', async () => {
    m = await crearMundoComisiones('d4-baja')
    const cafe = await categoria(m)
    await esquemaPorCategorias(m, [cafe])
    const orderId = await cuentaAbierta({ subtotal: 200, renglones: [{ categoryId: cafe, precio: 100, cantidad: 2 }] })
    expect(await cambiaPrecioYPiezas(orderId, 60, 3)).toMatchObject({ importe: 180, cuenta: 180 })
    await cobrar(orderId, 180)
    expect(await queda(orderId, m.configId)).toEqual(['18.00'])
  })

  it('🔴 Codex r3: con un ajuste de $30 en el renglón, el precio baja justo $30: comisiona los $180 que cobra la cuenta', async () => {
    m = await crearMundoComisiones('d4-ajuste')
    const postre = await categoria(m)
    await esquemaPorCategorias(m, [postre])
    const orderId = await cuentaAbierta({ subtotal: 120, discountAmount: 30, renglones: [{ categoryId: postre, precio: 120 }] })
    await prisma.orderItem.updateMany({ where: { orderId }, data: { discountAmount: 30 } })
    await cobrar(orderId, 30)
    expect(await cambiaPrecioYPiezas(orderId, 90, 2)).toEqual({ piezas: 2, unitario: 120, importe: 210, cuenta: 180 })
    await cobrar(orderId, 150)
    expect(await queda(orderId, m.configId)).toEqual(['18.00'])
  })

  it('🔴 dos categorías: lo que subió es de la suya, no del otro esquema', async () => {
    m = await crearMundoComisiones('d4-dos')
    const [cafe, postre] = [await categoria(m), await categoria(m)]
    await esquemaPorCategorias(m, [cafe])
    const delPostre = await otroEsquema(m, [postre])
    const orderId = await cuentaAbierta({
      subtotal: 300,
      renglones: [
        { categoryId: cafe, precio: 100, cantidad: 2 },
        { categoryId: postre, precio: 100 },
      ],
    })
    await cobrar(orderId, 150)
    expect(await cambiaPrecioYPiezas(orderId, 120, 3)).toMatchObject({ importe: 320, cuenta: 420 })
    await cobrar(orderId, 270)
    expect(await queda(orderId, m.configId, delPostre)).toEqual(['32.00', '10.00'])
  })

  it('🔴 el esquema general a «precio de lista» lee el mismo importe', async () => {
    m = await crearMundoComisiones('d4-lista', { includeDiscount: true })
    const cafe = await categoria(m)
    const orderId = await cuentaAbierta({ subtotal: 200, renglones: [{ categoryId: cafe, precio: 100, cantidad: 2 }] })
    await cambiaPrecioYPiezas(orderId, 120, 3)
    await cobrar(orderId, 360)
    expect(await queda(orderId, m.configId)).toEqual(['36.00'])
  })

  it('🔴 Codex r1: una reserva para dos con un extra de $15 por persona cobra $230 y comisiona $230, por categoría y a «precio de lista»', async () => {
    m = await crearMundoComisiones('d4-reserva')
    const manos = await categoria(m)
    await esquemaPorCategorias(m, [manos])
    const orderId = await llegaReserva(await producto(manos, 100), 2, { price: 15 })
    const { total } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { total: true } })
    expect(total.toFixed(2)).toBe('230.00')
    await cobrar(orderId, 115)
    await cobrar(orderId, 115)
    expect(await queda(orderId, m.configId)).toEqual(['23.00'])
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: ORDEN_PARA_REPARTO_SELECT })
    expect(listaDeLaOrden(orden, { includeTax: true })).toBe(230)
  })

  it('una cuenta de reserva abierta antes de hz:e0a0a18d:D2 (el renglón sin sus extras) sigue comisionando los $230 que cobra', async () => {
    m = await crearMundoComisiones('d4-reserva-vieja')
    const manos = await categoria(m)
    await esquemaPorCategorias(m, [manos])
    const orderId = await llegaReserva(await producto(manos, 100), 2, { price: 15 })
    await prisma.orderItem.updateMany({ where: { orderId }, data: { total: 200 } })
    await cobrar(orderId, 230)
    expect(await queda(orderId, m.configId)).toEqual(['23.00'])
    const orden = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: ORDEN_PARA_REPARTO_SELECT })
    expect(listaDeLaOrden(orden, { includeTax: true })).toBe(230)
  })

  it('🔴 Codex r4: a la cuenta de una reserva de $100 se agregan 0.5 kg a $100/kg con un extra de $50: cobra $200 y comisiona $200', async () => {
    m = await crearMundoComisiones('d4-reserva-peso')
    const todo = await categoria(m)
    await esquemaPorCategorias(m, [todo])
    const orderId = await llegaReserva(await producto(todo, 100), 1)
    const porKilo = await producto(todo, 100)
    await prisma.product.update({ where: { id: porKilo }, data: { soldByWeight: true } })
    expect(await guarda(orderId, { productId: porKilo, quantity: 1, weightQuantity: 0.5, modifierIds: [await extraDe(50)] })).toBe('200.00')
    await cobrar(orderId, 200)
    expect(await queda(orderId, m.configId)).toEqual(['20.00'])
  })

  it('🔴 Codex r5: el servicio de la reserva ($100 + extra de $15) baja a $85 y la terminal lo guarda en 2: cobra $200 y comisiona $200', async () => {
    m = await crearMundoComisiones('d4-reserva-baja')
    const manos = await categoria(m)
    await esquemaPorCategorias(m, [manos])
    const productId = await producto(manos, 100)
    const modifierId = await extraDe(15)
    const orderId = await llegaReserva(productId, 1, { price: 15, modifierId })
    const { id: externalId } = await prisma.orderItem.findFirstOrThrow({ where: { orderId } })
    await prisma.product.update({ where: { id: productId }, data: { price: 85 } })
    expect(await guarda(orderId, { productId, quantity: 2, modifierIds: [modifierId], externalId })).toBe('200.00')
    await cobrar(orderId, 200)
    expect(await queda(orderId, m.configId)).toEqual(['20.00'])
  })

  it('🔴 Codex r5: en la cuenta de una reserva, una bebida de $100 + extra de $20 baja a $80 y se guarda en 2: cobra $300 y comisiona $300', async () => {
    m = await crearMundoComisiones('d4-reserva-bebida')
    const todo = await categoria(m)
    await esquemaPorCategorias(m, [todo])
    const orderId = await llegaReserva(await producto(todo, 100), 1)
    const bebida = { productId: await producto(todo, 100), modifierIds: [await extraDe(20)], externalId: 'bebida' }
    expect(await guarda(orderId, { ...bebida, quantity: 1 })).toBe('220.00')
    await prisma.product.update({ where: { id: bebida.productId }, data: { price: 80 } })
    expect(await guarda(orderId, { ...bebida, quantity: 2 })).toBe('300.00')
    await cobrar(orderId, 300)
    expect(await queda(orderId, m.configId)).toEqual(['30.00'])
  })

  it('🔴 hz:e0a0a18d:D2: a una reserva de $100 + extra de $15 se le agrega una bebida de $50: cobra $165 y comisiona $165', async () => {
    m = await crearMundoComisiones('d4-reserva-agrega')
    const todo = await categoria(m)
    await esquemaPorCategorias(m, [todo])
    const orderId = await llegaReserva(await producto(todo, 100), 1, { price: 15 })
    expect(await guarda(orderId, { productId: await producto(todo, 50), quantity: 1 })).toBe('165.00')
    await cobrar(orderId, 165)
    expect(await queda(orderId, m.configId)).toEqual(['16.50'])
  })
})
