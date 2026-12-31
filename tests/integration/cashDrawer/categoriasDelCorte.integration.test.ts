/**
 * «Ventas por categoría» del corte de caja (hz:310453f8:D3) contra Postgres REAL.
 *
 * La promesa: Σ de los renglones = «Ventas netas» del MISMO corte = Σ(total − tips) de `getTenderBreakdown` de esa sesión, abierta o
 * firmada, y firmarla no lo cambia. Con la caja abierta y sin `cash-drawer:view-expected` no viaja ningún importe.
 *
 *   npx jest --selectProjects=integration --runInBand --testPathPattern categoriasDelCorte
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { closeSession, getTenderBreakdown } from '@/services/mobile/cash-drawer.mobile.service'
import { getCategoriasDelCorte } from '@/services/mobile/categoriasDelCorte.service'

jest.setTimeout(60_000)

const s = `cat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
const APERTURA = new Date(Date.now() - 6 * 60 * 60_000)
const antes = new Date(APERTURA.getTime() - 60 * 60_000)
const dentro = (min: number) => new Date(APERTURA.getTime() + min * 60_000)
const d = (n: number) => new Prisma.Decimal(n)

let organizationId: string
let staffId: string
const venues: string[] = []

/** Una sucursal con tres categorías, su caja abierta y ayudas para vender y cobrar. */
async function mundo() {
  const n = `${s}-${venues.length}`
  const venueId = (await prisma.venue.create({ data: { organizationId, name: n, slug: n, seatCapExempt: true } })).id
  venues.push(venueId)
  const producto = async (nombre: string, categoria: string | null) => {
    const cat = categoria
      ? await prisma.menuCategory.upsert({
          where: { venueId_slug: { venueId, slug: categoria } },
          update: {},
          create: { venueId, name: categoria, slug: categoria },
        })
      : null
    return cat
      ? (await prisma.product.create({ data: { venueId, name: nombre, sku: `${nombre}-${n}`, price: d(10), categoryId: cat.id } })).id
      : null
  }
  const sesion = (extra: Partial<Prisma.CashDrawerSessionUncheckedCreateInput> = {}) =>
    prisma.cashDrawerSession.create({
      data: {
        venueId,
        openedByStaffId: staffId,
        openedByName: 'Caja',
        status: 'OPEN',
        startingAmount: d(500),
        openedAt: APERTURA,
        ...extra,
      },
    })
  type Renglon = {
    productId?: string | null
    categoria?: string
    sku?: string
    at?: Date
    precio: number
    cantidad?: number
    descuento?: number
    cortesia?: boolean
    kilos?: number
    giftCardId?: string
  }
  const cuenta = async (renglones: Renglon[], o: { descuento?: number; cargo?: number; ivaAparte?: number; at?: Date } = {}) => {
    const bruto = renglones.reduce((t, r) => t + (r.cortesia ? 0 : r.precio * (r.kilos ?? r.cantidad ?? 1) - (r.descuento ?? 0)), 0)
    const subtotal = Math.round(bruto * 100) / 100
    return (
      await prisma.order.create({
        data: {
          venueId,
          orderNumber: randomUUID(),
          source: 'APP',
          createdById: staffId,
          createdAt: o.at ?? dentro(10),
          contratoDePrecio: o.ivaAparte ? 'IVA_APARTE' : 'IVA_INCLUIDO',
          subtotal: d(subtotal),
          discountAmount: d(o.descuento ?? 0),
          serviceChargeAmount: d(o.cargo ?? 0),
          taxAmount: d(o.ivaAparte ?? 0),
          total: d(subtotal - (o.descuento ?? 0) + (o.cargo ?? 0) + (o.ivaAparte ?? 0)),
          remainingBalance: d(0),
          status: 'COMPLETED',
          paymentStatus: 'PAID',
          items: {
            create: renglones.map(r => ({
              productId: r.productId ?? null,
              categoryName: r.categoria ?? null,
              productName: 'x',
              productSku: r.sku ?? null,
              createdAt: r.at ?? o.at ?? dentro(10),
              quantity: r.cantidad ?? 1,
              weightQuantity: r.kilos === undefined ? null : d(r.kilos),
              unitPrice: d(r.precio),
              discountAmount: d(r.cortesia ? r.precio : (r.descuento ?? 0)),
              isCortesia: r.cortesia ?? false,
              taxAmount: d(0),
              total: d(r.cortesia ? 0 : r.precio * (r.kilos ?? r.cantidad ?? 1) - (r.descuento ?? 0)),
            })),
          },
        },
      })
    ).id
  }
  const cobro = async (
    orderId: string,
    amount: number,
    o: {
      sesionId?: string
      tip?: number
      method?: 'CASH' | 'CREDIT_CARD'
      type?: 'REGULAR' | 'FAST' | 'REFUND'
      at?: Date
      sinCaja?: boolean
      caja?: string
    } = {},
  ) => {
    const metodo = o.method ?? 'CREDIT_CARD'
    const p = await prisma.payment.create({
      data: {
        venueId,
        orderId,
        amount: d(amount),
        tipAmount: d(o.tip ?? 0),
        method: metodo,
        status: 'COMPLETED',
        type: o.type ?? 'REGULAR',
        source: 'APP',
        processedById: staffId,
        feePercentage: d(0),
        feeAmount: d(0),
        netAmount: d(amount),
        cashRegisterId: o.caja ?? null,
        sinCaja: o.sinCaja ?? false,
        createdAt: o.at ?? dentro(20),
      },
    })
    // El efectivo entra a la gaveta por su movimiento, como lo escribe el servidor al cobrar: de ahí lo lee la foto al firmar.
    if (metodo === 'CASH' && o.sesionId) {
      const devolucion = o.type === 'REFUND'
      await prisma.cashDrawerEvent.create({
        data: {
          sessionId: o.sesionId,
          venueId,
          type: devolucion ? 'PAY_OUT' : 'CASH_SALE',
          amount: d(Math.abs(amount + (o.tip ?? 0))),
          localId: `${devolucion ? 'srv-refund' : 'srv-cash-sale'}:${p.id}`,
          note: devolucion ? 'Reembolso: x' : null,
          staffId,
          staffName: 'Caja',
          createdAt: o.at ?? dentro(20),
        },
      })
    }
    return p.id
  }
  return { venueId, producto, sesion, cuenta, cobro }
}

const cents = (n: number) => Math.round(n * 100)

/** «Ventas netas» como las calcula el corte del POS: Σ(total − propina) del desglose de ESA sesión. */
async function ventasNetas(venueId: string, sesionId: string) {
  const t = await getTenderBreakdown(venueId, APERTURA, new Date(), sesionId)
  return t.tenderBreakdown.reduce((c, r) => c + cents(r.total) - cents(r.tips), 0)
}

async function categorias(venueId: string, sesionId: string) {
  const r = await getCategoriasDelCorte(venueId, sesionId, true)
  if (r.oculto) throw new Error('no debía venir oculto')
  expect(r.categorias.reduce((c, x) => c + cents(x.total), 0)).toBe(cents(r.total))
  return { ...r, por: Object.fromEntries(r.categorias.map(x => [x.nombre, [x.unidades, x.total]])) }
}

const cerrar = (venueId: string, sessionId: string) =>
  closeSession({ venueId, staffId, staffName: 'Caja', actualAmount: 0, sessionId } as Parameters<typeof closeSession>[0])

beforeAll(async () => {
  organizationId = (await prisma.organization.create({ data: { name: s, email: `${s}@example.test`, phone: '5555555555' } })).id
  staffId = (await prisma.staff.create({ data: { email: `${s}@staff.test`, firstName: 'Caja', lastName: 'Corte' } })).id
})

afterAll(async () => {
  for (const venueId of venues) {
    await prisma.cashDrawerEvent.deleteMany({ where: { venueId } })
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.cashDrawerSession.deleteMany({ where: { venueId } })
    await prisma.shift.deleteMany({ where: { venueId } })
    await prisma.cashRegister.deleteMany({ where: { venueId } })
    await prisma.product.deleteMany({ where: { venueId } })
    await prisma.menuCategory.deleteMany({ where: { venueId } })
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  if (organizationId) await prisma.organization.deleteMany({ where: { id: organizationId } })
})

it('el recorrido de la promesa: categorías, descuento de cuenta, importe libre, cargo, cortesía, propina y devolución; firmar no lo mueve', async () => {
  const m = await mundo()
  const { id: caja } = await m.sesion()
  const queso = await m.producto('Queso', 'Quesos')
  const pan = await m.producto('Pan', 'Panadería')
  const cafe = await m.producto('Café', 'Cafés')

  // Efectivo con propina: 2 cafés de $40 y un pan de $30.
  await m.cobro(
    await m.cuenta([
      { productId: cafe, precio: 40, cantidad: 2 },
      { productId: pan, precio: 30 },
    ]),
    110,
    { sesionId: caja, method: 'CASH', tip: 15 },
  )
  // Tarjeta: queso por kilo con 10 % de descuento de toda la cuenta (sin reparto por renglón) y un pan.
  await m.cobro(
    await m.cuenta(
      [
        { productId: queso, precio: 200, kilos: 0.5 },
        { productId: pan, precio: 30 },
      ],
      { descuento: 13 },
    ),
    117,
  )
  // Importe libre de la terminal: cuenta sin renglones.
  await m.cobro(await m.cuenta([]), 55.55, { type: 'FAST' })
  // Cargo por servicio y un renglón de cortesía.
  await m.cobro(
    await m.cuenta(
      [
        { productId: cafe, precio: 40 },
        { productId: pan, precio: 30, cortesia: true },
      ],
      { cargo: 4 },
    ),
    44,
  )
  // Devolución de un pan, en efectivo.
  await m.cobro(await m.cuenta([{ productId: pan, precio: 30 }]), 30, { sesionId: caja, method: 'CASH' })
  const vendida = await m.cuenta([{ productId: pan, precio: 30 }])
  await m.cobro(vendida, 30, { sesionId: caja, method: 'CASH' })
  await m.cobro(vendida, -30, { sesionId: caja, method: 'CASH', type: 'REFUND', at: dentro(40) })
  // Una mesa abierta sin cobrar y un cobro sin caja: no son de este corte.
  await m.cuenta([{ productId: queso, precio: 999 }])
  await m.cobro(await m.cuenta([{ productId: queso, precio: 500 }]), 500, { sinCaja: true })

  const abierta = await categorias(m.venueId, caja)
  expect(cents(abierta.total)).toBe(await ventasNetas(m.venueId, caja))
  // $130 − $13 = $117: el queso ganó 100/130 = $90 y el pan $27.
  expect(abierta.por).toEqual({
    Cafés: [3, 120],
    Quesos: [1, 90],
    Panadería: [5, 117],
    'Cargos por servicio': [null, 4],
    'Ventas sin producto (importe libre)': [null, 55.55],
    Devoluciones: [null, -30],
  })
  // Las que no son categoría van al final, en ese orden.
  expect(abierta.categorias.map(c => c.nombre)).toEqual([
    'Cafés',
    'Panadería',
    'Quesos',
    'Ventas sin producto (importe libre)',
    'Cargos por servicio',
    'Devoluciones',
  ])

  await cerrar(m.venueId, caja)
  const firmada = await categorias(m.venueId, caja)
  expect(firmada.categorias).toEqual(abierta.categorias)
  expect(cents(firmada.total)).toBe(await ventasNetas(m.venueId, caja))

  // Después de firmar se devuelve OTRA venta completa y su cuenta queda REFUNDED: el corte firmado no cambia.
  const otra = await prisma.payment.findFirstOrThrow({ where: { venueId: m.venueId, amount: d(117) } })
  await prisma.order.update({ where: { id: otra.orderId! }, data: { paymentStatus: 'REFUNDED' } })
  await m.cobro(otra.orderId!, -117, { type: 'REFUND', at: new Date(Date.now() + 1000) })
  expect((await categorias(m.venueId, caja)).categorias).toEqual(abierta.categorias)
  expect(cents(firmada.total)).toBe(await ventasNetas(m.venueId, caja))
})

it('una mesa que abona en un corte y termina en otro: cada pieza se cuenta una vez y el corte firmado no cambia', async () => {
  const m = await mundo()
  const cafe = await m.producto('Café', 'Cafés')
  const pan = await m.producto('Pan', 'Panadería')
  const cuenta = await m.cuenta(
    [
      { productId: cafe, precio: 60 },
      { productId: pan, precio: 40 },
    ],
    { at: antes },
  )
  const ayer = await m.sesion({ openedAt: antes, closedAt: APERTURA, status: 'CLOSED' })
  await m.cobro(cuenta, 25, { at: new Date(antes.getTime() + 60_000) })
  const alCerrar = await categorias(m.venueId, ayer.id)
  expect(alCerrar.por).toEqual({ Cafés: [1, 15], Panadería: [1, 10] })

  // Siguen pidiendo después del corte y terminan de pagar en el siguiente.
  const hoy = await m.sesion()
  await prisma.orderItem.create({
    data: {
      orderId: cuenta,
      productId: cafe,
      productName: 'x',
      quantity: 2,
      unitPrice: d(50),
      taxAmount: d(0),
      total: d(100),
      createdAt: dentro(15),
    },
  })
  await prisma.order.update({ where: { id: cuenta }, data: { subtotal: d(200), total: d(200) } })
  await m.cobro(cuenta, 175)

  const deHoy = await categorias(m.venueId, hoy.id)
  expect(deHoy.por).toEqual({ Cafés: [2, 140], Panadería: [0, 35] })
  expect(cents(deHoy.total)).toBe(await ventasNetas(m.venueId, hoy.id))
  expect((await categorias(m.venueId, ayer.id)).categorias).toEqual(alCerrar.categorias)
})

// Auditoría r2 #1: lo pedido entre el abono y el cierre salía en los dos cortes, y con dos cajas en la misma cuenta también.
it('lo pedido entre el abono y el cierre lo cuenta sólo el corte del cobro que lo pagó, también con dos cajas', async () => {
  const m = await mundo()
  const cafe = await m.producto('Café', 'Cafés')
  const pastel = await m.producto('Pastel', 'Postres')
  const barra = await prisma.cashRegister.create({ data: { venueId: m.venueId, name: 'Barra' } })
  const pedir = (orderId: string, productId: string | null, precio: number, at: Date) =>
    prisma.orderItem.create({
      data: { orderId, productId, productName: 'x', quantity: 1, unitPrice: d(precio), taxAmount: d(0), total: d(precio), createdAt: at },
    })
  const minuto = (min: number) => new Date(antes.getTime() + min * 60_000)

  const cuenta = await m.cuenta([{ productId: cafe, precio: 100 }], { at: minuto(0) })
  await prisma.order.update({ where: { id: cuenta }, data: { paymentStatus: 'PARTIAL' } })
  const primera = await m.sesion({ openedAt: antes, closedAt: APERTURA, status: 'CLOSED' })
  const deLaBarra = await m.sesion({ openedAt: antes, cashRegisterId: barra.id })
  await m.cobro(cuenta, 30, { at: minuto(10) })
  await pedir(cuenta, pastel, 50, minuto(20))
  await prisma.order.update({ where: { id: cuenta }, data: { subtotal: d(150), total: d(150) } })
  const alCerrar = await categorias(m.venueId, primera.id)
  expect(alCerrar.por).toEqual({ Cafés: [1, 30] })

  // La barra cobra el pastel, piden otro café y la caja principal cobra lo último, ya en otro corte.
  await m.cobro(cuenta, 60, { at: dentro(5), caja: barra.id })
  await pedir(cuenta, cafe, 60, dentro(10))
  await prisma.order.update({ where: { id: cuenta }, data: { subtotal: d(210), total: d(210), paymentStatus: 'PAID' } })
  const segunda = await m.sesion()
  await m.cobro(cuenta, 120)

  const piezas = await Promise.all([primera.id, deLaBarra.id, segunda.id].map(async id => (await categorias(m.venueId, id)).por))
  expect(piezas.map(p => [p['Cafés']?.[0] ?? 0, p['Postres']?.[0] ?? 0])).toEqual([
    [1, 0],
    [0, 1],
    [1, 0],
  ])
  expect((await categorias(m.venueId, primera.id)).categorias).toEqual(alCerrar.categorias)
})

it('la misma caja cobra antes y después que otra: ninguna pieza sale dos veces', async () => {
  const m = await mundo()
  const cafe = await m.producto('Café', 'Cafés')
  const barra = await prisma.cashRegister.create({ data: { venueId: m.venueId, name: 'Barra' } })
  const principal = await m.sesion()
  const deLaBarra = await m.sesion({ cashRegisterId: barra.id })
  const cuenta = await m.cuenta([10, 30, 50].map(min => ({ productId: cafe, precio: 20, at: dentro(min) })))
  await m.cobro(cuenta, 20, { at: dentro(20) })
  await m.cobro(cuenta, 20, { at: dentro(40), caja: barra.id })
  await m.cobro(cuenta, 20, { at: dentro(60) })
  expect((await categorias(m.venueId, principal.id)).por).toEqual({ Cafés: [2, 40] })
  expect((await categorias(m.venueId, deLaBarra.id)).por).toEqual({ Cafés: [1, 20] })
})

it('una venta ya saldada que se subió con fecha de antes conserva sus productos', async () => {
  const m = await mundo()
  const { id: caja } = await m.sesion()
  const cuenta = await m.cuenta([{ productId: await m.producto('Café', 'Cafés'), precio: 20, at: new Date() }])
  await m.cobro(cuenta, 20)
  expect((await categorias(m.venueId, caja)).por).toEqual({ Cafés: [1, 20] })
})

it('un corte firmado suma los cobros de su foto: el efectivo que subió tarde es de la caja donde se cobró', async () => {
  const m = await mundo()
  const cafe = await m.producto('Café', 'Cafés')
  const pan = await m.producto('Pan', 'Panadería')
  const sabado = await m.sesion({ openedAt: antes, closedAt: APERTURA, status: 'CLOSED' })
  const { id: lunes } = await m.sesion()
  await m.cobro(await m.cuenta([{ productId: cafe, precio: 10 }]), 10, { sesionId: lunes, method: 'CASH' })
  await m.cobro(await m.cuenta([{ productId: cafe, precio: 20 }]), 20)
  // Se cobró el sábado sin red y llega con la caja del lunes abierta, ya sin hora: su movimiento es del sábado («llegó después»).
  const tarde = await m.cobro(await m.cuenta([{ productId: pan, precio: 700 }]), 700, { sesionId: sabado.id, method: 'CASH' })
  await prisma.cashDrawerEvent.updateMany({ where: { localId: `srv-cash-sale:${tarde}` }, data: { posteriorAlCierre: true } })
  // La máquina de efectivo es del turno de la gaveta (aquí, sin turno: su ventana).
  const maquina = await m.cobro(await m.cuenta([{ productId: pan, precio: 33 }]), 33, { method: 'CASH' })
  await prisma.payment.update({ where: { id: maquina }, data: { cashMachineRef: `ref-${maquina}` } })

  await cerrar(m.venueId, lunes)
  const firmada = await categorias(m.venueId, lunes)
  expect(cents(firmada.total)).toBe(await ventasNetas(m.venueId, lunes))
  expect(firmada.por).toEqual({ Panadería: [1, 33], Cafés: [2, 30] })
})

it('IVA aparte, centavos que no se parten exacto y pagos divididos: cuadra al centavo', async () => {
  const m = await mundo()
  const { id: caja } = await m.sesion()
  const ids = await Promise.all(['A', 'B', 'C'].map(c => m.producto(`p${c}`, c)))
  // $100 entre tres iguales = 33.33 + 33.33 + 33.34.
  const tercios = await m.cuenta(
    ids.map(productId => ({ productId, precio: 33.33 })),
    {},
  )
  await m.cobro(tercios, 40)
  await m.cobro(tercios, 60)
  await m.cobro(await m.cuenta([{ productId: ids[0], precio: 100 }], { ivaAparte: 16 }), 116)

  const r = await categorias(m.venueId, caja)
  expect(cents(r.total)).toBe(21600)
  expect(cents(r.total)).toBe(await ventasNetas(m.venueId, caja))
  expect(r.por['A'][0]).toBe(2)
})

it('hz:0a8a6dbd:D1 · la bolsa de un pedido de Uber va en «Cargos por servicio», no repartida entre los productos', async () => {
  const w = await mundo()
  const caja = await w.sesion()
  const tacos = await w.producto('tacos', 'Comida')
  const orderId = await w.cuenta([{ productId: tacos, categoria: 'Comida', precio: 200 }])
  await prisma.order.update({
    where: { id: orderId },
    data: { originSystem: 'DELIVERY_PLATFORM', source: 'UBER_EATS', deliveryFeeAmount: d(5), total: d(205) },
  })
  await w.cobro(orderId, 205)
  expect(await getCategoriasDelCorte(w.venueId, caja.id, true)).toEqual({
    oculto: false,
    categorias: [
      { nombre: 'Comida', unidades: 1, total: 200 },
      { nombre: 'Cargos por servicio', unidades: null, total: 5 },
    ],
    total: 205,
  })
})

it('cada caja trae sólo lo suyo, y la sesión de otro negocio no existe', async () => {
  const m = await mundo()
  const cafe = await m.producto('Café', 'Cafés')
  const barra = await prisma.cashRegister.create({ data: { venueId: m.venueId, name: 'Barra' } })
  const principal = await m.sesion()
  const deLaBarra = await m.sesion({ cashRegisterId: barra.id })
  await m.cobro(await m.cuenta([{ productId: cafe, precio: 10 }]), 10)
  await m.cobro(await m.cuenta([{ productId: cafe, precio: 70 }]), 70, { caja: barra.id })

  expect((await categorias(m.venueId, principal.id)).total).toBe(10)
  expect((await categorias(m.venueId, deLaBarra.id)).total).toBe(70)
  const otro = await mundo()
  await expect(getCategoriasDelCorte(otro.venueId, principal.id, true)).rejects.toMatchObject({ code: 'SESION_NO_EXISTE' })
})

it('el nombre guardado manda, y el «Otro importe» que va con productos sale donde el que va solo', async () => {
  const m = await mundo()
  const { id: caja } = await m.sesion()
  const cafe = await m.producto('Café', 'Cafés')
  const conOtroImporte = [
    { productId: cafe, categoria: 'Bebidas', precio: 10 },
    { categoria: '', sku: 'BORRADO', precio: 5 },
    { precio: 20 },
  ]
  await m.cobro(await m.cuenta(conOtroImporte), 35)
  await m.cobro(await m.cuenta([]), 7, { type: 'FAST' })
  expect((await categorias(m.venueId, caja)).por).toEqual({
    Bebidas: [1, 10],
    'Sin categorizar': [1, 5],
    'Ventas sin producto (importe libre)': [null, 27],
  })
})

it('conteo a ciegas: con la caja abierta y sin permiso no viaja ningún importe; cerrada, sí', async () => {
  const m = await mundo()
  const { id: caja } = await m.sesion()
  await m.cobro(await m.cuenta([{ productId: await m.producto('Café', 'Cafés'), precio: 10 }]), 10)
  expect(await getCategoriasDelCorte(m.venueId, caja, false)).toEqual({ oculto: true })
  await cerrar(m.venueId, caja)
  expect(await getCategoriasDelCorte(m.venueId, caja, false)).toMatchObject({ oculto: false, total: 10 })
})

it('un corte sin cobros trae la lista vacía y $0', async () => {
  const m = await mundo()
  const { id: caja } = await m.sesion()
  expect(await getCategoriasDelCorte(m.venueId, caja, true)).toEqual({ oculto: false, categorias: [], total: 0 })
})
