/**
 * Después de separar (hz:cf2c4372:D4, Task 4, R6-3), contra PostgreSQL real: los centavos que cada producto ya tenía se guardan y mandan
 * mientras le quede lo mismo que al separar; si cambia, se cobra como en una cuenta sin separar (Codex r2).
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
import {
  applyOrderDiscount,
  mergeOrders,
  removeOrderDiscount,
  splitOrderBySeat,
  splitOrderItems,
} from '@/services/mobile/order.mobile.service'
import { compOrderItem } from '@/services/mobile/comp-item.mobile.service'
import { applyCouponCode, applyManualDiscount, applyPredefinedDiscount } from '@/services/tpv/discount.tpv.service'
import { applyDiscount, compItems, voidItems } from '@/services/tpv/order.tpv.service'
import { baseDeCargos, recalcularCargosPorServicio } from '@/services/shared/serviceCharges'
import type { CentavosDelCargo } from '@/services/shared/cargoPorRenglones'
import { buildItemDiscountRow } from '@/services/shared/discount.service'
import { nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'
import { chargedTotalDe, leerCobradoDeLaOrden } from '@/services/fiscal/cobradoDeLaOrden'
import {
  borrarLasMesas,
  cambiarCantidad,
  cerveza,
  delCatalogo,
  dinero,
  mesa4,
  mesaConFijo,
  mesaConIvaAparte,
  mitadDelPozole,
  negocio,
  parteDeCargo,
  parteDeDescuento,
  quitarLoPuesto,
  recalcular,
  renglon,
  separarRefrescoYPozole,
} from '@tests/__helpers__/mesaSeparada'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

const QUITA_LOS_DESCUENTOS =
  'Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.'

const cuentasDeLaMesa = (venueId: string, tableId: string) =>
  prisma.order.findMany({ where: { venueId, tableId }, select: { id: true }, orderBy: { createdAt: 'asc' }, take: 10 })

/** Todas las cuentas del negocio, con lo suyo: si es igual que antes, no se escribió nada. */
const laMesa = (venueId: string) =>
  prisma.order.findMany({
    where: { venueId },
    include: { items: { orderBy: { id: 'asc' } }, orderDiscounts: { orderBy: { id: 'asc' } }, serviceCharges: { orderBy: { id: 'asc' } } },
    orderBy: { createdAt: 'asc' },
    take: 10,
  })

afterAll(borrarLasMesas)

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

  it('cortesía de $85.50 al Pozole (le quedan $4.50): lleva el 10 % de eso, 45 en vez de 900, y su servicio; al quitarla, todo vuelve', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const propio = await descuentoPropio(nueva, m.pozole, 85.5)

    const parte = await parteDeDescuento(nueva)
    const renglones = (parte.reparto as { renglones: Record<string, number> }).renglones
    expect(renglones[m.pozole]).toBe(45)
    expect(renglones[m.refresco]).toBe(400) // no recibe lo que al Pozole ya no le toca
    expect(Number(parte.amount)).toBe(4.45)
    const cargo = await parteDeCargo(nueva)
    expect((cargo.renglones as CentavosDelCargo)[m.pozole]).toEqual({ cents: 810, base: 8100 }) // lo guardado no se reescribe
    expect(Number(cargo.amount)).toBe(4.01) // $3.60 del Refresco y el 10 % de los $4.05 que hoy vale el Pozole
    // Una segunda pasada da lo mismo.
    await recalcular(nueva)
    expect(Number((await parteDeDescuento(nueva)).amount)).toBe(4.45)
    // Sin ese descuento, lo guardado vuelve a valer.
    await prisma.orderDiscount.delete({ where: { id: propio } })
    await prisma.orderItem.update({ where: { id: m.pozole }, data: { discountAmount: 0 } })
    await recalcular(nueva)
    expect(Number((await parteDeDescuento(nueva)).amount)).toBe(13)
    expect(Number((await parteDeCargo(nueva)).amount)).toBe(11.7)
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
      message: 'Esta cuenta ya se separó con su cobro por servicio: no se puede dividir por puesto. Separa los productos en otra cuenta.',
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

/** La cortesía de «Cobrar» (terminal) a un producto (el Pozole) y luego quitarla desde el POS. Devuelve la cuenta con la cortesía puesta. */
async function cortesiaYQuitarla(m: { venueId: string; staffId: string; pozole: string }, orderId: string, itemId = m.pozole) {
  await compItems(m.venueId, orderId, { itemIds: [itemId], reason: 'Tardó la cocina', staffId: m.staffId })
  const conCortesia = await dinero(orderId)
  const comp = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId, isComp: true }, select: { id: true } })
  await removeOrderDiscount(m.venueId, orderId, comp.id, m.staffId)
  return conCortesia
}

describe('Lo guardado vale mientras al producto le quede lo mismo: si cambia y luego regresa, vuelve exacto (R6-3)', () => {
  it('(a) descuento propio de $85.50 al Pozole y luego se quita: su parte va 900 → 45 → 900 y la cuenta vuelve a $128.70', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const antes = await dinero(nueva)
    const fila = await descuentoPropio(nueva, m.pozole, 85.5)
    expect(repartoDe(await parteDeDescuento(nueva)).renglones[m.pozole]).toBe(45)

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
    expect((cargo.renglones as CentavosDelCargo)[m.pozole]).toEqual({ cents: 810, base: 8100 })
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

  it('IVA aparte: un descuento propio de $110 deja al Pozole en $10.30: lleva el 10 % de eso, $1.03, y resta sólo su IVA, $0.16', async () => {
    const m = await mesaConIvaAparte()
    const r = await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)
    const nueva = r.created.id
    const delPozole = async () => {
      const reparto = repartoDe(await parteDeDescuento(nueva))
      return [reparto.renglones[m.pozole], reparto.reduccionPorRenglon?.[m.pozole]]
    }
    expect(await delPozole()).toEqual([1203, 192])
    await descuentoPropio(nueva, m.pozole, 110)

    expect(await delPozole()).toEqual([103, 16]) // 103 × $19.25 de IVA ÷ $120.30
    const parte = await parteDeDescuento(nueva)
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

describe('Lo que cambia después de separar se cobra como en una cuenta sin separar (Codex r2)', () => {
  /** Lo que se debe en «Mesa 4 - 2» y en «Mesa 4». */
  const lasDos = async (m: { orderId: string }, nueva: string) => [
    Number((await dinero(nueva)).total),
    Number((await dinero(m.orderId)).total),
  ]

  it('$50 fijos ya separados y luego un 10 % de toda la cuenta: el 10 % va sobre los $130, no sobre lo que dejó el fijo: $91.00', async () => {
    const m = await mesaConFijo()
    const nueva = await separarRefrescoYPozole(m)
    const antes = await lasDos(m, nueva)
    await applyOrderDiscount(m.venueId, nueva, { type: 'PERCENTAGE', value: 10, name: '10 %', llave: randomUUID() }, m.staffId, true)
    expect([antes, await lasDos(m, nueva)]).toEqual([
      [104, 96],
      [91, 96],
    ])
  })

  it('50 % sólo al Pozole: $84.15, las dos $202.95 como sin separar; al quitarlo, $128.70', async () => {
    const m = await mesa4()
    const pozole = await delCatalogo(m.venueId, m.pozole, 'Pozole', 90)
    const nueva = await separarRefrescoYPozole(m)
    await mitadDelPozole(m.venueId, nueva, pozole)
    const conEl50 = await lasDos(m, nueva)
    await quitarLoPuesto(m, nueva)
    expect([conEl50, await lasDos(m, nueva)]).toEqual([
      [84.15, 118.8],
      [128.7, 118.8],
    ])
  })

  describe('por la ruta vieja de la terminal (`applyDiscount`, que suma lo suyo a la cabecera)', () => {
    const poner = async (
      m: { venueId: string; staffId: string },
      orderId: string,
      d: { value: number; itemIds?: string[]; fijo?: boolean },
    ) =>
      applyDiscount(m.venueId, orderId, {
        type: d.fijo ? 'FIXED_AMOUNT' : 'PERCENTAGE',
        value: d.value,
        staffId: m.staffId,
        itemIds: d.itemIds,
        expectedVersion: (await dinero(orderId)).version,
      })
    /** En centavos, el descuento de la cuenta visto por la cabecera, por los importes de sus filas y por sus repartos: deben ser iguales. */
    const elDescuento = async (orderId: string) => {
      const filas = await prisma.orderDiscount.findMany({ where: { orderId }, select: { amount: true, reparto: true }, take: 10 })
      return [
        Math.round(Number((await dinero(orderId)).discountAmount) * 100),
        filas.reduce((s, f) => s + Math.round(Number(f.amount) * 100), 0),
        filas.reduce((s, f) => s + sumaDe(repartoDe(f).renglones), 0),
      ]
    }

    it('una cuenta SIN separar no cambia: 50 % al Pozole, $198.00 y el cupón sigue en $25', async () => {
      const m = await mesa4()
      await poner(m, m.orderId, { value: 50, itemIds: [m.pozole] })
      expect(Number((await dinero(m.orderId)).total)).toBe(198)
      expect(await elDescuento(m.orderId)).toEqual([7000, 7000, 7000])
    })

    it('50 % al Pozole en «Mesa 4 - 2»: $84.15 y las dos $202.95, como desde «Mesas»; al quitarlo, $128.70', async () => {
      const m = await mesa4()
      const nueva = await separarRefrescoYPozole(m)
      await poner(m, nueva, { value: 50, itemIds: [m.pozole] })
      const conEl50 = await lasDos(m, nueva)
      const descuento = await elDescuento(nueva)
      await quitarLoPuesto(m, nueva)
      expect([conEl50, descuento, await lasDos(m, nueva)]).toEqual([
        [84.15, 118.8],
        [5350, 5350, 5350], // 45 del Pozole + 8.50 del cupón
        [128.7, 118.8],
      ])
    })

    it('10 % de toda la cuenta en las dos: $114.40 y $105.60, las mismas $220.00 que sin separar', async () => {
      const entera = await mesa4()
      await poner(entera, entera.orderId, { value: 10 })
      const m = await mesa4()
      const nueva = await separarRefrescoYPozole(m)
      await poner(m, nueva, { value: 10 })
      await poner(m, m.orderId, { value: 10 })
      expect([Number((await dinero(entera.orderId)).total), await lasDos(m, nueva)]).toEqual([220, [114.4, 105.6]])
      expect(await elDescuento(nueva)).toEqual([2600, 2600, 2600])
    })

    it('$20 fijos de toda la cuenta en «Mesa 4 - 2», por esta ruta y por el descuento manual de «Mesas»: $106.70', async () => {
      const m = await mesa4()
      const nueva = await separarRefrescoYPozole(m)
      await poner(m, nueva, { value: 20, fijo: true })
      const porAqui = [Number((await dinero(nueva)).total), await elDescuento(nueva)]
      await quitarLoPuesto(m, nueva)
      await applyManualDiscount(m.venueId, nueva, 'FIXED_AMOUNT', 20, 'Vecino', undefined)
      expect([porAqui, [Number((await dinero(nueva)).total), await elDescuento(nueva)]]).toEqual([
        [106.7, [3300, 3300, 3300]],
        [106.7, [3300, 3300, 3300]],
      ])
    })

    it('sólo el servicio está separado (sin cupón): 50 % al Pozole sigue la misma regla que «Mesas»', async () => {
      const m = await mesa4({ conCupon: false })
      const nueva = await separarRefrescoYPozole(m)
      await applyOrderDiscount(m.venueId, nueva, { type: 'PERCENTAGE', value: 10, name: '10 %', llave: randomUUID() }, m.staffId, true)
      await poner(m, nueva, { value: 50, itemIds: [m.pozole] })
      expect(Number((await dinero(nueva)).total)).toBe(84.15) // 130 − 45 − 8.50 + 7.65
      expect(await elDescuento(nueva)).toEqual([5350, 5350, 5350])
    })

    it('IVA aparte: 50 % al Pozole separado baja su parte a $6.02, y el IVA de la cuenta es el de sus renglones menos lo que restan sus filas', async () => {
      const m = await mesaConIvaAparte()
      const nueva = (await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)).created.id
      const antes = await dinero(nueva)
      await poner(m, nueva, { value: 50, itemIds: [m.pozole] })
      const cuenta = await dinero(nueva)
      const parte = await parteDeDescuento(nueva)
      expect([Number(parte.amount), Number(parte.taxReduction)]).toEqual([6.02, 0.96]) // 10 % de $60.15; 602 × $19.25 ÷ $120.30
      expect(await elDescuento(nueva)).toEqual([6617, 6617, 6617])
      expect(Number(cuenta.taxAmount)).toBe(18.29) // 19.25 − 0.96
      expect(Number(cuenta.total)).toBe(72.42) // 120.30 − 66.17 + 18.29
      await quitarLoPuesto(m, nueva)
      expect([Number((await dinero(nueva)).total), Number((await dinero(nueva)).taxAmount)]).toEqual([
        Number(antes.total),
        Number(antes.taxAmount),
      ])
    })
  })

  // hz:a9657299:D2 llegó a `develop` mientras se separaba: el descuento a un extra se sirve antes que la parte del cupón, y le baja su base.
  it('50 % en leches con 2 cafés de $20 (leche de $15) en «Mesa 4 - 2»: baja $15, las dos $232.65 como sin separar; al quitarlo, $128.70', async () => {
    const m = await mesa4()
    await delCatalogo(m.venueId, m.refresco, 'Café', 5)
    const grupo = await prisma.modifierGroup.create({ data: { venueId: m.venueId, name: 'Leches' }, select: { id: true } })
    const avena = await prisma.modifier.create({ data: { groupId: grupo.id, name: 'Avena', price: 15 }, select: { id: true } })
    await prisma.orderItem.update({
      where: { id: m.refresco },
      data: { quantity: 2, unitPrice: 5, modifiers: { create: { modifierId: avena.id, name: 'Avena', quantity: 1, price: 15 } } },
    })
    const enLeches = await prisma.discount.create({
      data: {
        venueId: m.venueId,
        name: '50 % en leches',
        type: 'PERCENTAGE',
        value: 50,
        scope: 'MODIFIER',
        targetModifierIds: [avena.id],
        isStackable: true,
      },
      select: { id: true },
    })
    const nueva = await separarRefrescoYPozole(m)
    expect(await applyPredefinedDiscount(m.venueId, nueva, enLeches.id, undefined)).toMatchObject({ success: true, amount: 15 })
    const conLeches = await lasDos(m, nueva)
    await quitarLoPuesto(m, nueva)
    expect([conLeches, await lasDos(m, nueva)]).toEqual([
      [113.85, 118.8],
      [128.7, 118.8],
    ])
  })

  it('el Refresco de «Mesa 4 - 2» pasa de 1 a 2: $168.30, las dos $287.10 como sin separar', async () => {
    const m = await mesa4()
    const refresco = await delCatalogo(m.venueId, m.refresco, 'Refresco', 40)
    const nueva = await separarRefrescoYPozole(m)
    await cambiarCantidad(m.venueId, nueva, refresco, m.refresco, 2)
    expect(await lasDos(m, nueva)).toEqual([168.3, 118.8])
  })
})

describe('$50 de descuento en una cuenta separada: se quedan completos en su cuenta (hz:14c40593:D4)', () => {
  type Mesa = Awaited<ReturnType<typeof mesaConFijo>>
  const cancelar = async (m: Mesa, orderId: string, itemId: string) => {
    const { version } = await dinero(orderId)
    await voidItems(m.venueId, orderId, { itemIds: [itemId], reason: 'Ya no lo quiso', staffId: m.staffId, expectedVersion: version })
  }
  const debe = async (...cuentas: string[]) => (await Promise.all(cuentas.map(dinero))).map(c => Number(c.total))

  it('cancelan el Refresco de «Mesa 4 - 2»: sus $8 pasan al Pozole y debe $64; las dos, $160 como sin separar', async () => {
    const m = await mesaConFijo()
    const nueva = await separarRefrescoYPozole(m)
    expect(await debe(nueva, m.orderId)).toEqual([104, 96])
    await cancelar(m, nueva, m.refresco)
    expect(await debe(nueva, m.orderId)).toEqual([64, 96])
    const parte = await parteDeDescuento(nueva)
    expect([Number(parte.amount), repartoDe(parte).renglones]).toEqual([26, { [m.pozole]: 2600 }])
    // La mesa que nunca se separó, con el Refresco cancelado.
    const entera = await mesaConFijo()
    await cancelar(entera, entera.orderId, entera.refresco)
    expect(await debe(entera.orderId)).toEqual([160])
  })

  it('cortesía al Refresco: debe $64; se la quitan y cada producto recupera sus centavos: $104', async () => {
    const m = await mesaConFijo()
    const nueva = await separarRefrescoYPozole(m)
    expect(Number((await cortesiaYQuitarla(m, nueva, m.refresco)).total)).toBe(64)
    expect(await debe(nueva, m.orderId)).toEqual([104, 96])
    expect(repartoDe(await parteDeDescuento(nueva)).renglones).toEqual({ [m.refresco]: 800, [m.pozole]: 1800 })
  })

  it('llega una Cerveza de $100 a «Mesa 4 - 2»: siguen $26; cancelan todo lo demás y los $26 los lleva ella', async () => {
    const m = await mesaConFijo()
    const nueva = await separarRefrescoYPozole(m)
    await cerveza(m.venueId, nueva)
    expect(await debe(nueva, m.orderId)).toEqual([204, 96])
    expect(await parteDeDescuento(nueva)).toMatchObject({ reparto: { renglones: { [m.refresco]: 800, [m.pozole]: 1800 } } })
    await cancelar(m, nueva, m.refresco)
    await cancelar(m, nueva, m.pozole)
    expect(await debe(nueva, m.orderId)).toEqual([74, 96])
  })

  it('con el Refresco cancelado se vuelve a separar: las tres suman $160; juntas otra vez, $160 y los $50 en una sola fila', async () => {
    const m = await mesaConFijo()
    // El Pozole, en dos renglones de $45.
    await prisma.orderItem.update({ where: { id: m.pozole }, data: { unitPrice: 45, total: 45 } })
    const otro = await renglon(m.orderId, 'Pozole', 45, 0, 4)
    await recalcular(m.orderId)
    const nueva = (await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole, otro], m.staffId)).created.id
    await cancelar(m, nueva, m.refresco)
    expect(await debe(nueva, m.orderId)).toEqual([64, 96])
    const tercera = (await splitOrderItems(m.venueId, nueva, [otro], m.staffId)).created.id
    expect(await debe(tercera, nueva, m.orderId)).toEqual([32, 32, 96])

    await mergeOrders(m.venueId, m.orderId, nueva, m.staffId)
    await mergeOrders(m.venueId, m.orderId, tercera, m.staffId)
    expect(await debe(m.orderId)).toEqual([160])
    const filas = await prisma.orderDiscount.findMany({ where: { orderId: m.orderId }, select: { amount: true }, take: 10 })
    expect(filas.map(f => Number(f.amount))).toEqual([50])
  })

  it('juntar con el Refresco ya cancelado (sin volver a separar): los $50 completos, $160', async () => {
    const m = await mesaConFijo()
    const nueva = await separarRefrescoYPozole(m)
    await cancelar(m, nueva, m.refresco)
    await mergeOrders(m.venueId, m.orderId, nueva, m.staffId)
    expect(await debe(m.orderId)).toEqual([160])
    expect(Number((await parteDeDescuento(m.orderId)).amount)).toBe(50)
  })

  it('IVA aparte: lo que pasó al Pozole resta también su IVA; las dos, $174 como sin separar', async () => {
    const { venueId, staffId, tableId } = await negocio()
    const armar = async () => {
      const orden = await prisma.order.create({
        data: {
          venueId,
          tableId,
          orderNumber: randomUUID(),
          servedById: staffId,
          covers: 2,
          subtotal: 250,
          taxAmount: 40,
          total: 290,
          remainingBalance: 290,
          contratoDePrecio: 'IVA_APARTE',
        },
        select: { id: true },
      })
      const [, pozole, agua] = [
        await renglon(orden.id, 'Tacos', 100, 16, 1),
        await renglon(orden.id, 'Pozole', 100, 16, 2),
        await renglon(orden.id, 'Agua', 50, 8, 3),
      ]
      const reparto = { ...nuevoRepartoDeCuenta({ conPromociones: true }), reduceImpuesto: true } as unknown as Prisma.InputJsonValue
      await prisma.orderDiscount.create({ data: { orderId: orden.id, type: 'FIXED_AMOUNT', name: '$50', value: 50, amount: 50, reparto } })
      await recalcular(orden.id)
      return { venueId, staffId, orderId: orden.id, pozole, agua } as unknown as Mesa & { agua: string }
    }
    const m = await armar()
    expect(await debe(m.orderId)).toEqual([232]) // 250 − 50 + 40 − 8 de IVA
    const nueva = (await splitOrderItems(venueId, m.orderId, [m.pozole, m.agua], staffId)).created.id
    expect(await debe(nueva, m.orderId)).toEqual([139.2, 92.8])
    await cancelar(m, nueva, m.agua)
    expect(await debe(nueva, m.orderId)).toEqual([81.2, 92.8]) // 100 − 30 + 16 − 4.80
    expect([Number((await dinero(nueva)).taxAmount), Number((await parteDeDescuento(nueva)).taxReduction)]).toEqual([11.2, 4.8])

    const entera = await armar()
    await cancelar(entera, entera.orderId, entera.agua)
    expect(await debe(entera.orderId)).toEqual([174])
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

  it('una cabecera que descuenta más que sus filas (cupón de $25 y cabecera de $35): el mismo rechazo y cero escrituras', async () => {
    const m = await mesa4()
    await prisma.order.update({ where: { id: m.orderId }, data: { discountAmount: 35, total: 237.5, remainingBalance: 237.5 } })
    const antes = await laMesa(m.venueId)
    await expect(splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: QUITA_LOS_DESCUENTOS,
    })
    expect(await laMesa(m.venueId)).toEqual(antes)
  })

  // Con los servicios reales, no con la fila a mano: las dos la guardan con `type: 'COMP'` y sin `isComp`.
  it.each(['Mesas', 'la terminal'])('una «Cortesía» de hasta $40 que puso %s: el mismo rechazo y cero escrituras', async quien => {
    const m = await mesa4({ conCupon: false })
    const code = `CORTESIA-${randomUUID()}`.toUpperCase()
    const cortesia = await prisma.discount.create({
      data: {
        venueId: m.venueId,
        name: 'Cortesía',
        type: 'COMP',
        value: 100,
        scope: 'ORDER',
        maxDiscountAmount: 40,
        ...(quien === 'la terminal' && { couponCodes: { create: { code } } }), // con código activo, Mesas sólo la da con su código
      },
      select: { id: true },
    })
    if (quien === 'Mesas') await applyOrderDiscount(m.venueId, m.orderId, cortesia.id, m.staffId, true)
    else await applyCouponCode(m.venueId, m.orderId, code, undefined, true)
    const antes = await laMesa(m.venueId)
    expect(antes[0].orderDiscounts).toEqual([expect.objectContaining({ type: 'COMP', isComp: false, amount: new Prisma.Decimal(40) })])
    expect(Number(antes[0].total)).toBe(231) // 250 − 40 + su 10 %

    await expect(splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: QUITA_LOS_DESCUENTOS,
    })
    expect(await laMesa(m.venueId)).toEqual(antes)
  })

  it('todo en cortesía y un servicio automático de monto fijo: 400 «Quita los cobros por servicio…» y no mueve nada (8-m)', async () => {
    const m = await mesa4({ conCupon: false })
    await prisma.orderServiceCharge.updateMany({ where: { orderId: m.orderId }, data: { type: 'FIXED_AMOUNT', value: 30, amount: 30 } })
    await prisma.orderItem.updateMany({ where: { orderId: m.orderId }, data: { isCortesia: true } })
    await recalcular(m.orderId)
    expect(Number((await dinero(m.orderId)).serviceChargeAmount)).toBe(30) // no hay producto que lo cobre, y la cuenta lo sigue debiendo
    await expect(splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Quita los cobros por servicio antes de separar la cuenta.',
    })
    expect(await cuentasDeLaMesa(m.venueId, m.tableId)).toHaveLength(1)
    expect(await prisma.orderItem.count({ where: { orderId: m.orderId } })).toBe(3)
  })

  it('un producto que no es de la cuenta se rechaza y no mueve nada; la misma llave con otros productos, 409', async () => {
    const m = await mesa4()
    const llave = `llave-${randomUUID()}`
    const separar = (itemIds: string[]) => splitOrderItems(m.venueId, m.orderId, itemIds, m.staffId, { newLocalOrderId: llave })
    await expect(separar([m.refresco, m.pozole, cuid()])).rejects.toMatchObject({ statusCode: 400, code: 'SPLIT_ITEM_NOT_IN_SOURCE' })
    expect(await cuentasDeLaMesa(m.venueId, m.tableId)).toHaveLength(1)
    expect(await prisma.orderItem.count({ where: { orderId: m.orderId } })).toBe(3)

    await separar([m.refresco, m.pozole])
    await expect(separar([m.refresco, m.pozole, m.tacos])).rejects.toMatchObject({
      statusCode: 409,
      code: 'SEPARAR_LLAVE_CON_OTROS_PRODUCTOS',
    })
    expect(await cuentasDeLaMesa(m.venueId, m.tableId)).toHaveLength(2)
  })
})
