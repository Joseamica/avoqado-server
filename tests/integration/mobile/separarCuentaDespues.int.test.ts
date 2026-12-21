/**
 * Después de separar (hz:cf2c4372:D4, Task 4, R6-3), contra PostgreSQL real: los centavos que cada producto ya tenía mandan y se guardan.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * La mesa del ejemplo: 6 comensales, Tacos $120 + Refresco $40 + Pozole $90 = $250, cupón de 10 % de toda la cuenta (−12/−4/−9) y el
 * cargo automático «Servicio 10 % desde 6 personas» (+10.80/+3.60/+8.10). Se separan Refresco y Pozole: «Mesa 4» queda en $118.80 y
 * «Mesa 4 - 2» en $128.70 (130 − 13 + 11.70). Lo que pase después en «Mesa 4 - 2» no mueve centavos de un producto a otro.
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { removeOrderDiscount, splitOrderBySeat, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { compOrderItem, recalculateOrderTotals } from '@/services/mobile/comp-item.mobile.service'
import { compItems, voidItems } from '@/services/tpv/order.tpv.service'
import { baseDeCargos, recalcularCargosPorServicio } from '@/services/shared/serviceCharges'
import { buildItemDiscountRow } from '@/services/shared/discount.service'
import { nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'
import { chargedTotalDe, leerCobradoDeLaOrden } from '@/services/fiscal/cobradoDeLaOrden'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

const QUITA_LOS_DESCUENTOS =
  'Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.'

const venues: string[] = []

async function negocio() {
  const venueId = `separar-despues-${randomUUID()}`
  venues.push(venueId)
  await prisma.organization.create({ data: { id: venueId, name: 'Separar', email: `${venueId}@example.test`, phone: '5500000000' } })
  await prisma.venue.create({ data: { id: venueId, organizationId: venueId, name: 'Separar', slug: venueId, salesEnabled: true } })
  const staff = await prisma.staff.create({
    data: { email: `${venueId}@staff.test`, firstName: 'Mesero', lastName: 'Prueba', active: true },
  })
  await prisma.staffVenue.create({ data: { venueId, staffId: staff.id, role: 'MANAGER', active: true } })
  const table = await prisma.table.create({
    data: { venueId, number: randomUUID(), capacity: 8, qrCode: randomUUID(), status: 'OCCUPIED' },
  })
  return { venueId, staffId: staff.id, tableId: table.id }
}

async function renglon(orderId: string, nombre: string, total: number, iva: number, segundo: number) {
  const r = await prisma.orderItem.create({
    data: {
      orderId,
      productName: nombre,
      quantity: 1,
      unitPrice: total,
      total,
      taxAmount: iva,
      createdAt: new Date(Date.UTC(2026, 11, 21, 12, 0, segundo)),
    },
    select: { id: true },
  })
  return r.id
}

const recalcular = (orderId: string) => prisma.$transaction(tx => recalculateOrderTotals(orderId, 0, 0, tx))

/** Mesa 4 con servicio y, si se pide, el cupón de 10 %: $247.50 (sin cupón, $275). */
async function mesa4({ conCupon = true } = {}) {
  const { venueId, staffId, tableId } = await negocio()
  const regla = await prisma.serviceCharge.create({
    data: { venueId, name: 'Servicio 10 % desde 6 personas', type: 'PERCENTAGE', value: 10, taxable: true, autoApplyMinCovers: 6 },
    select: { id: true },
  })
  const orden = await prisma.order.create({
    data: {
      venueId,
      tableId,
      orderNumber: randomUUID(),
      servedById: staffId,
      covers: 6,
      subtotal: 250,
      taxAmount: 0,
      total: 250,
      remainingBalance: 250,
      contratoDePrecio: 'IVA_INCLUIDO',
    },
    select: { id: true },
  })
  const tacos = await renglon(orden.id, 'Tacos', 120, 0, 1)
  const refresco = await renglon(orden.id, 'Refresco', 40, 0, 2)
  const pozole = await renglon(orden.id, 'Pozole', 90, 0, 3)
  await prisma.table.update({ where: { id: tableId }, data: { currentOrderId: orden.id } })
  if (conCupon) {
    const descuento = await prisma.discount.create({
      data: { venueId, name: 'Cupón 10 %', type: 'PERCENTAGE', value: 10, scope: 'ORDER', maxTotalUses: 100, currentUses: 10 },
      select: { id: true },
    })
    const cupon = await prisma.couponCode.create({
      data: { discountId: descuento.id, code: `MESA10-${randomUUID()}`, maxUses: 50, currentUses: 49 },
      select: { id: true },
    })
    await prisma.orderDiscount.create({
      data: {
        orderId: orden.id,
        discountId: descuento.id,
        couponCodeId: cupon.id,
        type: 'PERCENTAGE',
        name: 'Cupón 10 %',
        value: 10,
        amount: 25,
        usoContado: true,
      },
    })
  }
  await prisma.orderServiceCharge.create({
    data: {
      orderId: orden.id,
      serviceChargeId: regla.id,
      name: 'Servicio 10 % desde 6 personas',
      type: 'PERCENTAGE',
      value: 10,
      amount: 25,
      taxable: true,
      isAutomatic: true,
    },
  })
  const antes = await recalcular(orden.id)
  expect(antes.total).toBe(conCupon ? 247.5 : 275) // la mesa del ejemplo sí se armó
  return { venueId, staffId, tableId, orderId: orden.id, tacos, refresco, pozole }
}

/** Mesa con IVA aparte: Tacos $120.30 + Pozole $120.30, IVA 19.25 cada uno, 10 % de cuenta que resta IVA (3.85): IVA 34.65. */
async function mesaConIvaAparte() {
  const { venueId, staffId, tableId } = await negocio()
  const orden = await prisma.order.create({
    data: {
      venueId,
      tableId,
      orderNumber: randomUUID(),
      servedById: staffId,
      covers: 2,
      subtotal: 240.6,
      taxAmount: 38.5,
      total: 279.1,
      remainingBalance: 279.1,
      contratoDePrecio: 'IVA_APARTE',
    },
    select: { id: true },
  })
  const tacos = await renglon(orden.id, 'Tacos', 120.3, 19.25, 1)
  const pozole = await renglon(orden.id, 'Pozole', 120.3, 19.25, 2)
  await prisma.table.update({ where: { id: tableId }, data: { currentOrderId: orden.id } })
  const reparto = { ...nuevoRepartoDeCuenta({ conPromociones: false }), reduceImpuesto: true }
  await prisma.orderDiscount.create({
    data: { orderId: orden.id, type: 'PERCENTAGE', name: '10 %', value: 10, amount: 24.06, reparto: reparto as Prisma.InputJsonValue },
  })
  await recalcular(orden.id)
  const armada = await prisma.order.findUniqueOrThrow({ where: { id: orden.id }, select: { taxAmount: true } })
  expect(Number(armada.taxAmount)).toBe(34.65)
  return { venueId, staffId, tableId, orderId: orden.id, tacos, pozole }
}

/** Separa Refresco y Pozole de la Mesa 4: devuelve el id de «Mesa 4 - 2». */
async function separarRefrescoYPozole(m: Awaited<ReturnType<typeof mesa4>>) {
  const r = await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId: `llave-${randomUUID()}` })
  return r.created.id
}

const dinero = (id: string) =>
  prisma.order.findUniqueOrThrow({
    where: { id },
    select: { total: true, discountAmount: true, serviceChargeAmount: true, taxAmount: true, subtotal: true, version: true },
  })
const parteDeDescuento = (orderId: string) =>
  prisma.orderDiscount.findFirstOrThrow({
    where: { orderId, aplicacionId: { not: null } },
    select: { amount: true, reparto: true, taxReduction: true },
  })
const parteDeCargo = (orderId: string) =>
  prisma.orderServiceCharge.findFirstOrThrow({ where: { orderId }, select: { amount: true, renglones: true, aplicacionId: true } })
const cuentasDeLaMesa = (venueId: string, tableId: string) =>
  prisma.order.findMany({ where: { venueId, tableId }, select: { id: true }, orderBy: { createdAt: 'asc' }, take: 10 })

afterAll(async () => {
  if (venues.length === 0) return
  const ordenes = (await prisma.order.findMany({ where: { venueId: { in: venues } }, select: { id: true }, take: 500 })).map(o => o.id)
  await prisma.separacionDeCuenta.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.orderAction.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderDiscount.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderServiceCharge.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.orderItem.deleteMany({ where: { orderId: { in: ordenes } } })
  await prisma.table.updateMany({ where: { venueId: { in: venues } }, data: { currentOrderId: null } })
  await prisma.order.deleteMany({ where: { id: { in: ordenes } } })
  await prisma.$disconnect()
})

describe('Después de separar: los centavos de cada producto mandan y se guardan (R6-3)', () => {
  it('cortesía total al Pozole en «Mesa 4 - 2»: el Refresco sigue con −$4 (no −$13), la parte baja a $4 y la cuenta queda $39.60', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await compOrderItem({ venueId: m.venueId, orderId: nueva, itemId: m.pozole, reason: 'Tardó la cocina', staffId: m.staffId })

    const parte = await parteDeDescuento(nueva)
    expect(Number(parte.amount)).toBe(4)
    expect((parte.reparto as { renglones: Record<string, number> }).renglones[m.refresco]).toBe(400)
    const cuenta = await dinero(nueva)
    expect(Number(cuenta.discountAmount)).toBe(4)
    expect(Number(cuenta.serviceChargeAmount)).toBe(3.6)
    expect(Number(cuenta.total)).toBe(39.6)
    expect(Number((await parteDeCargo(nueva)).amount)).toBe(3.6)
    // «Mesa 4» no se mueve.
    expect(Number((await dinero(m.orderId)).total)).toBe(118.8)
  })

  it('IVA aparte: cortesía total al Pozole en «Mesa 4 - 2» deja su reducción en 0 y Σ taxReduction = 0', async () => {
    const m = await mesaConIvaAparte()
    const r = await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)
    await compOrderItem({ venueId: m.venueId, orderId: r.created.id, itemId: m.pozole, reason: 'Tardó la cocina', staffId: m.staffId })

    const filas = await prisma.orderDiscount.findMany({
      where: { orderId: r.created.id },
      select: { taxReduction: true, reparto: true },
      take: 10,
    })
    const suma = filas.reduce((s, f) => s + Number(f.taxReduction), 0)
    expect(suma).toBe(0)
    for (const f of filas) {
      const porRenglon = (f.reparto as { reduccionPorRenglon?: Record<string, number> } | null)?.reduccionPorRenglon ?? {}
      expect(porRenglon[m.pozole] ?? 0).toBe(0)
    }
    // La original conserva su parte de IVA (1.93).
    const original = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId: m.orderId }, select: { taxReduction: true } })
    expect(Number(original.taxReduction)).toBe(1.93)
  })

  it('cortesía de $85.50 al Pozole (le quedan $4.50 de lugar): su parte baja de 900 a 450 y su servicio sigue 8.10 hasta recalcular', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    // Un descuento propio de $85.50 al Pozole (su fila espejo, como la escribe el POS): al Pozole le quedan $4.50 de lugar.
    await prisma.orderItem.update({ where: { id: m.pozole }, data: { discountAmount: 85.5 } })
    await prisma.orderDiscount.create({
      data: buildItemDiscountRow({
        orderId: nueva,
        itemId: m.pozole,
        discount: { id: null, type: 'FIXED_AMOUNT', name: 'Cortesía parcial', value: 85.5 },
        discountAmountPesos: 85.5,
        appliedById: null,
      }),
    })
    await recalcular(nueva)

    const parte = await parteDeDescuento(nueva)
    const renglones = (parte.reparto as { renglones: Record<string, number> }).renglones
    expect(renglones[m.pozole]).toBe(450)
    expect(renglones[m.refresco]).toBe(400) // no recibe lo que al Pozole ya no le cupo
    expect(Number(parte.amount)).toBe(8.5)
    const cargo = await parteDeCargo(nueva)
    expect((cargo.renglones as Record<string, number>)[m.pozole]).toBe(810)
    expect(Number(cargo.amount)).toBe(11.7)
    // Una segunda pasada da lo mismo (los centavos guardados mandan).
    await recalcular(nueva)
    expect(Number((await parteDeDescuento(nueva)).amount)).toBe(8.5)
  })

  it('anular el Pozole en «Mesa 4 - 2» queda $39.60 y su fila de servicio guarda amount 3.60', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const { version } = await dinero(nueva)
    await voidItems(m.venueId, nueva, { itemIds: [m.pozole], reason: 'Se equivocó', staffId: m.staffId, expectedVersion: version })

    const cuenta = await dinero(nueva)
    expect(Number(cuenta.total)).toBe(39.6)
    expect(Number(cuenta.serviceChargeAmount)).toBe(3.6)
    expect(Number((await parteDeCargo(nueva)).amount)).toBe(3.6)
    expect(Number((await parteDeDescuento(nueva)).amount)).toBe(4)
  })

  it('cada llamador de recalcularCargosPorServicio y recalculateOrderTotals deja 10.80 y 11.70', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    for (const [id, esperado] of [
      [m.orderId, 10.8],
      [nueva, 11.7],
    ] as const) {
      const r = await recalcular(id)
      expect(r.serviceChargeAmount).toBe(esperado)
      const c = await dinero(id)
      const total = await prisma.$transaction(tx => recalcularCargosPorServicio(tx, id, baseDeCargos(c.subtotal, c.discountAmount)))
      expect(total).toBe(esperado)
      expect(Number((await parteDeCargo(id)).amount)).toBe(esperado)
    }
  })

  it('un cargo FIXED de hoy, sin renglones, se cobra igual', async () => {
    const { venueId, staffId, tableId } = await negocio()
    const orden = await prisma.order.create({
      data: {
        venueId,
        tableId,
        orderNumber: randomUUID(),
        servedById: staffId,
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        contratoDePrecio: 'IVA_INCLUIDO',
      },
      select: { id: true },
    })
    await renglon(orden.id, 'Pastel', 100, 0, 1)
    await prisma.orderServiceCharge.create({
      data: { orderId: orden.id, name: 'Descorche', type: 'FIXED_AMOUNT', value: 50, amount: 50, taxable: true, isAutomatic: false },
    })
    const r = await recalcular(orden.id)
    expect(r.serviceChargeAmount).toBe(50)
    expect(r.total).toBe(150)
    expect(await prisma.$transaction(tx => recalcularCargosPorServicio(tx, orden.id, 100))).toBe(50)
  })

  it('dividir por asiento una cuenta con servicio separado rechaza con su texto', async () => {
    const m = await mesa4({ conCupon: false })
    const nueva = await separarRefrescoYPozole(m)
    expect((await parteDeCargo(nueva)).aplicacionId).not.toBeNull()
    await prisma.orderItem.update({ where: { id: m.refresco }, data: { seat: 1 } })
    await prisma.orderItem.update({ where: { id: m.pozole }, data: { seat: 2 } })
    await expect(splitOrderBySeat(m.venueId, nueva, m.staffId)).rejects.toMatchObject({
      message: 'Esta cuenta ya se separó con su cargo por servicio: para dividirla usa «Separar cuenta».',
    })
    expect(await cuentasDeLaMesa(m.venueId, m.tableId)).toHaveLength(2)
  })

  it('reembolso por artículo del Pozole en «Mesa 4 - 2» ya cobrada devuelve chargedTotalDe = $81.00 y queda atribuible', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await prisma.order.update({ where: { id: nueva }, data: { paymentStatus: 'PAID', paidAmount: 128.7, remainingBalance: 0 } })
    const cobrado = await leerCobradoDeLaOrden(prisma, nueva)
    expect(cobrado.atribuible).toBe(true)
    expect(chargedTotalDe(cobrado, m.pozole)).toBe(81)
    expect(chargedTotalDe(cobrado, m.refresco)).toBe(36)
  })
})

type RepartoLeido = {
  renglones: Record<string, number>
  reduccionPorRenglon?: Record<string, number>
}
const repartoDe = (fila: { reparto: unknown }) => fila.reparto as RepartoLeido
const sumaDe = (mapa: Record<string, number> = {}) => Object.values(mapa).reduce((s, c) => s + c, 0)

/** Un descuento propio del Pozole de `pesos` (su fila espejo, como la escribe el POS). Devuelve el id de la fila. */
async function descuentoPropio(orderId: string, itemId: string, pesos: number) {
  await prisma.orderItem.update({ where: { id: itemId }, data: { discountAmount: pesos } })
  const fila = await prisma.orderDiscount.create({
    data: buildItemDiscountRow({
      orderId,
      itemId,
      discount: { id: null, type: 'FIXED_AMOUNT', name: 'Descuento propio', value: pesos },
      discountAmountPesos: pesos,
      appliedById: null,
    }),
    select: { id: true },
  })
  await recalcular(orderId)
  return fila.id
}

/** La cortesía de «Cobrar» (terminal) al Pozole y luego quitarla desde el POS. Devuelve la cuenta con la cortesía puesta. */
async function cortesiaYQuitarla(m: { venueId: string; staffId: string; pozole: string }, orderId: string) {
  await compItems(m.venueId, orderId, { itemIds: [m.pozole], reason: 'Tardó la cocina', staffId: m.staffId })
  const conCortesia = await dinero(orderId)
  const comp = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, isComp: true }, select: { id: true } })
  await removeOrderDiscount(m.venueId, orderId, comp.id, m.staffId)
  return conCortesia
}

describe('Fix round 1: los centavos guardados son un TECHO; lo que vuelve a caber, vuelve (R6-3)', () => {
  it('(a) descuento propio de $85.50 al Pozole y luego se quita: su parte va 900 → 450 → 900 y la cuenta vuelve a $128.70', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const antes = await dinero(nueva)
    const fila = await descuentoPropio(nueva, m.pozole, 85.5)
    expect(repartoDe(await parteDeDescuento(nueva)).renglones[m.pozole]).toBe(450)

    await removeOrderDiscount(m.venueId, nueva, fila, m.staffId)

    const parte = await parteDeDescuento(nueva)
    expect(repartoDe(parte).renglones[m.pozole]).toBe(900)
    expect(repartoDe(parte).renglones[m.refresco]).toBe(400)
    expect(Number(parte.amount)).toBe(13)
    const despues = await dinero(nueva)
    expect(Number(despues.total)).toBe(Number(antes.total))
    expect(Number(despues.discountAmount)).toBe(Number(antes.discountAmount))
  })

  it('(b) cortesía de «Cobrar» al Pozole y luego se quita: vuelven sus 900 del descuento y sus 810 del servicio; la cuenta, igual', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const antes = await dinero(nueva)
    const conCortesia = await cortesiaYQuitarla(m, nueva)
    expect(Number(conCortesia.total)).toBe(39.6)

    const parte = await parteDeDescuento(nueva)
    expect(repartoDe(parte).renglones[m.pozole]).toBe(900)
    expect(Number(parte.amount)).toBe(13)
    const cargo = await parteDeCargo(nueva)
    expect((cargo.renglones as Record<string, number>)[m.pozole]).toBe(810)
    expect(Number(cargo.amount)).toBe(11.7)
    const despues = await dinero(nueva)
    expect(Number(despues.total)).toBe(Number(antes.total))
    expect(Number(despues.serviceChargeAmount)).toBe(11.7)
  })

  it('(c) IVA aparte, la misma cortesía y quitarla: vuelve también su IVA restado (1.92) y Σ taxReduction = Σ del mapa', async () => {
    const m = await mesaConIvaAparte()
    const r = await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)
    const nueva = r.created.id
    const antes = await dinero(nueva)
    await cortesiaYQuitarla(m, nueva)

    const parte = await parteDeDescuento(nueva)
    expect(repartoDe(parte).renglones[m.pozole]).toBe(1203)
    expect(repartoDe(parte).reduccionPorRenglon?.[m.pozole]).toBe(192)
    expect(Number(parte.taxReduction)).toBe(1.92)
    expect(Math.round(Number(parte.taxReduction) * 100)).toBe(sumaDe(repartoDe(parte).reduccionPorRenglon))
    const despues = await dinero(nueva)
    expect(Number(despues.taxAmount)).toBe(Number(antes.taxAmount))
    expect(Number(despues.total)).toBe(Number(antes.total))
  })

  it('IVA aparte: un descuento propio que deja al Pozole con menos lugar que su parte baja su IVA restado a round(red × n ÷ g)', async () => {
    const m = await mesaConIvaAparte()
    const r = await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)
    const nueva = r.created.id
    const g = repartoDe(await parteDeDescuento(nueva)).renglones[m.pozole]
    const red = repartoDe(await parteDeDescuento(nueva)).reduccionPorRenglon![m.pozole]
    expect([g, red]).toEqual([1203, 192])
    // $110 de descuento propio: al Pozole le quedan $10.30 de lugar (1030 < 1203).
    await descuentoPropio(nueva, m.pozole, 110)

    const parte = await parteDeDescuento(nueva)
    const n = repartoDe(parte).renglones[m.pozole]
    expect(n).toBe(1030)
    expect(repartoDe(parte).reduccionPorRenglon?.[m.pozole]).toBe(Math.round((red * n) / g)) // 164
    expect(Math.round(Number(parte.taxReduction) * 100)).toBe(sumaDe(repartoDe(parte).reduccionPorRenglon))
    // El IVA de la cuenta = IVA de sus renglones − lo que restan sus filas.
    const renglones = await prisma.orderItem.findMany({ where: { orderId: nueva }, select: { taxAmount: true }, take: 10 })
    const filas = await prisma.orderDiscount.findMany({ where: { orderId: nueva }, select: { taxReduction: true }, take: 10 })
    const iva =
      renglones.reduce((s, x) => s + Math.round(Number(x.taxAmount) * 100), 0) -
      filas.reduce((s, f) => s + Math.round(Number(f.taxReduction) * 100), 0)
    expect(Math.round(Number((await dinero(nueva)).taxAmount) * 100)).toBe(iva)
  })
})

describe('Separar: lo que quedó de la revisión de la Task 3', () => {
  it('un descuento que sólo vive en la cabecera rechaza con «Quita los descuentos…» y no mueve nada', async () => {
    const m = await mesa4({ conCupon: false })
    await prisma.order.update({ where: { id: m.orderId }, data: { discountAmount: 25, total: 250, remainingBalance: 250 } })
    await expect(splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId)).rejects.toMatchObject({
      message: QUITA_LOS_DESCUENTOS,
    })
    expect(await cuentasDeLaMesa(m.venueId, m.tableId)).toHaveLength(1)
    expect(await prisma.orderItem.count({ where: { orderId: m.orderId } })).toBe(3)
    expect(await prisma.orderDiscount.count({ where: { orderId: m.orderId } })).toBe(0)
  })

  it('la misma llave con un producto que no es de la cuenta (camino no estricto) repite la respuesta, sin 409', async () => {
    const m = await mesa4()
    const llave = `llave-${randomUUID()}`
    const ajeno = cuid()
    const pedido = [m.refresco, m.pozole, ajeno]
    const primera = await splitOrderItems(m.venueId, m.orderId, pedido, m.staffId, { newLocalOrderId: llave })
    const segunda = await splitOrderItems(m.venueId, m.orderId, pedido, m.staffId, { newLocalOrderId: llave })
    expect(segunda).toEqual(primera)
    expect(await cuentasDeLaMesa(m.venueId, m.tableId)).toHaveLength(2)
    // Un producto que SÍ es de la cuenta y no se separó sigue siendo otra separación.
    await expect(
      splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole, m.tacos], m.staffId, { newLocalOrderId: llave }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'SEPARAR_LLAVE_CON_OTROS_PRODUCTOS' })
  })
})
