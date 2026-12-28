/**
 * 🔴 DINERO, contra PostgreSQL real — hz:cf2c4372:D4: el cobro por servicio automático de una cuenta que ya se separó.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * - Sigue a lo que HOY vale cada producto: si después de separar le ponen o le quitan un descuento, cobra su % de lo que quedó, como en una
 *   cuenta sin separar. Por los DOS recálculos: el del POS (`recalculateOrderTotals`) y el de la terminal (`recalcularCargosPorServicio`).
 * - Se puede quitar, y quitarlo es definitivo en esa cuenta: ya no sigue a los comensales.
 *
 * La mesa es la Mesa 4 de `mesaSeparada`. Separada, «Mesa 4 - 2» (Refresco $40 + Pozole $90) queda en $143.00 sin cupón y en $128.70 con él.
 */
import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import {
  applyOrderDiscount,
  getOrder as cuentaDelPos,
  mergeOrders,
  removeOrderDiscount,
  splitOrderBySeat,
  splitOrderItems,
  updateOrderDetails,
} from '@/services/mobile/order.mobile.service'
import { compOrderItem } from '@/services/mobile/comp-item.mobile.service'
import { removeServiceCharge } from '@/services/mobile/service-charge.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { applyManualDiscount, removeDiscount } from '@/services/tpv/discount.tpv.service'
import { getOrder as cuentaDeLaTerminal, voidItems } from '@/services/tpv/order.tpv.service'
import { nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'
import {
  borrarLasMesas,
  cerveza,
  dinero,
  mesa4,
  negocio,
  recalcular,
  renglon,
  separarRefrescoYPozole,
} from '@tests/__helpers__/mesaSeparada'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(), getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/communication/sockets/terminal-registry', () => ({
  normalizeTerminalId: (id: string) => jest.requireActual('@/utils/terminalSerial').terminalIdentityKey(id),
  terminalRegistry: { getTerminal: jest.fn(), getAllTerminalIds: jest.fn(() => []) },
}))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))

jest.setTimeout(180_000)
afterAll(borrarLasMesas)

type Mesa = Awaited<ReturnType<typeof mesa4>>
type Negocio = Pick<Mesa, 'venueId' | 'staffId'>
type Tipo = 'PERCENTAGE' | 'FIXED_AMOUNT'
const total = async (orderId: string) => Number((await dinero(orderId)).total)

/** Desde dónde el GERENTE pone y quita un descuento de toda la cuenta: cada una recalcula el servicio por su camino. */
const CAJAS = [
  {
    caja: 'el POS',
    poner: (m: Negocio, orderId: string, type: Tipo, value: number): Promise<unknown> =>
      applyOrderDiscount(m.venueId, orderId, { type, value, name: 'Del gerente', llave: randomUUID() }, m.staffId, true),
    quitar: (m: Negocio, orderId: string, fila: string): Promise<unknown> => removeOrderDiscount(m.venueId, orderId, fila, m.staffId),
  },
  {
    caja: 'la terminal',
    poner: async (m: Negocio, orderId: string, type: Tipo, value: number): Promise<unknown> =>
      expect(await applyManualDiscount(m.venueId, orderId, type, value, 'Del gerente', undefined, undefined, {})).toMatchObject({
        success: true,
      }),
    quitar: (m: Negocio, orderId: string, fila: string): Promise<unknown> => removeDiscount(m.venueId, orderId, fila, m.staffId),
  },
]
const idDelDescuento = async (orderId: string, cual: 'gerente' | 'cupón') =>
  (
    await prisma.orderDiscount.findFirstOrThrow({
      where: { orderId, couponCodeId: cual === 'cupón' ? { not: null } : null },
      select: { id: true },
    })
  ).id

/** Diez productos de `precio` ya separados de otro de $100: 6 comensales, servicio automático de `servicio` % y, si se pide, `descuento` % de cuenta. */
async function diezSeparados(precio: number, servicio: number, descuento?: number) {
  const { venueId, staffId, tableId } = await negocio()
  const { id: orderId } = await prisma.order.create({
    data: {
      venueId,
      tableId,
      orderNumber: randomUUID(),
      servedById: staffId,
      covers: 6,
      subtotal: 0,
      taxAmount: 0,
      total: 0,
      contratoDePrecio: 'IVA_INCLUIDO',
    },
    select: { id: true },
  })
  await renglon(orderId, 'Arrachera', 100, 0, 0)
  const diez: string[] = []
  for (let i = 1; i <= 10; i += 1) diez.push(await renglon(orderId, `Taco ${i}`, precio, 0, i))
  const cargo = { name: 'Servicio', type: 'PERCENTAGE' as const, value: servicio, taxable: true }
  const regla = await prisma.serviceCharge.create({
    data: { ...cargo, venueId, autoApplyMinCovers: 6, updatedAt: new Date(0) },
    select: { id: true },
  })
  await prisma.orderServiceCharge.create({ data: { ...cargo, orderId, serviceChargeId: regla.id, amount: 0, isAutomatic: true } })
  if (descuento) {
    const reparto = nuevoRepartoDeCuenta({ conPromociones: false }) as unknown as Prisma.InputJsonValue
    await prisma.orderDiscount.create({
      data: { orderId, type: 'PERCENTAGE', name: `${descuento} %`, value: descuento, amount: 0, reparto },
    })
  }
  await recalcular(orderId)
  return { venueId, staffId, nueva: (await splitOrderItems(venueId, orderId, diez, staffId)).created.id }
}
/** El servicio y el total de una cuenta. */
const servicioYTotal = async (orderId: string) => {
  const { serviceChargeAmount, total: suTotal } = await dinero(orderId)
  return [Number(serviceChargeAmount), Number(suTotal)]
}

/** Lo que pone el GERENTE en «Mesa 4 - 2» ya separada y cuánto queda, sin cupón y con él. */
const LO_QUE_PONE: Array<[que: string, type: Tipo, value: number, sinCupon: number, conCupon: number]> = [
  ['10 %', 'PERCENTAGE', 10, 128.7, 115.83],
  ['50 %', 'PERCENTAGE', 50, 71.5, 64.35],
  ['100 %', 'PERCENTAGE', 100, 0, 0],
  ['$50 fijos', 'FIXED_AMOUNT', 50, 88, 73.7],
]
const CASOS = LO_QUE_PONE.flatMap(([que, type, value, sinCupon, conCupon]) => [
  { que: `${que}, sin cupón`, cupon: false, type, value, queda: sinCupon, vuelve: 143, mesa: 132 },
  { que: `${que}, con cupón`, cupon: true, type, value, queda: conCupon, vuelve: 128.7, mesa: 118.8 },
])

describe.each(CAJAS)('El servicio de una parte sigue a lo que hoy vale cada producto (descuento desde $caja)', ({ poner, quitar }) => {
  it.each(CASOS)('$que: queda en $queda y al quitarlo vuelve a $vuelve', async ({ cupon, type, value, queda, vuelve, mesa }) => {
    const m = await mesa4({ conCupon: cupon })
    const nueva = await separarRefrescoYPozole(m)
    expect(await total(nueva)).toBe(vuelve)

    await poner(m, nueva, type, value)
    expect([await total(nueva), await total(m.orderId)]).toEqual([queda, mesa])

    await quitar(m, nueva, await idDelDescuento(nueva, 'gerente'))
    expect([await total(nueva), await total(m.orderId)]).toEqual([vuelve, mesa])
  })

  it('quitar el cupón de «Mesa 4 - 2» ⇒ $143.00; «Mesa 4» conserva su parte', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await quitar(m, nueva, await idDelDescuento(nueva, 'cupón'))
    expect([await total(nueva), await total(m.orderId)]).toEqual([143, 118.8])
  })

  it('con el 50 % puesto: separar otra vez y juntarlas suma siempre $71.50; al quitarlo, $143.00', async () => {
    const m = await mesa4({ conCupon: false })
    const nueva = await separarRefrescoYPozole(m)
    await poner(m, nueva, 'PERCENTAGE', 50)

    const otra = (await splitOrderItems(m.venueId, nueva, [m.pozole], m.staffId)).created.id
    expect([await total(nueva), await total(otra)]).toEqual([22, 49.5])
    await mergeOrders(m.venueId, nueva, otra, m.staffId)
    expect(await total(nueva)).toBe(71.5)

    await quitar(m, nueva, await idDelDescuento(nueva, 'gerente'))
    expect([await total(nueva), await total(m.orderId)]).toEqual([143, 132])
  })

  it('$1 fijo entre diez productos de $20: el servicio baja con los 10 ¢ de cada uno: $19.90 y $218.90', async () => {
    const c = await diezSeparados(20, 10)
    expect(await servicioYTotal(c.nueva)).toEqual([20, 220])
    await poner(c, c.nueva, 'FIXED_AMOUNT', 1)
    expect(await servicioYTotal(c.nueva)).toEqual([19.9, 218.9])
  })

  it('separados con 99 % de descuento, cinco de diez iban con 0 ¢ de servicio; al quitarlo, los diez pagan su 5 %: $5.00', async () => {
    const c = await diezSeparados(10, 5, 99)
    expect(await servicioYTotal(c.nueva)).toEqual([0.05, 1.05])
    await quitar(c, c.nueva, await idDelDescuento(c.nueva, 'gerente'))
    expect(await servicioYTotal(c.nueva)).toEqual([5, 105])
  })
})

describe('Un servicio en PESOS de una cuenta separada (R2, hz:14c40593:D4)', () => {
  it('cancelar el Refresco no lo baja: paga lo mismo que sin separar; separarla otra vez y juntar todo da los $50 completos', async () => {
    const m = await mesa4({ conCupon: false })
    await prisma.orderServiceCharge.updateMany({ where: { orderId: m.orderId }, data: { type: 'FIXED_AMOUNT', value: 50, amount: 50 } })
    await recalcular(m.orderId)
    expect(await servicioYTotal(m.orderId)).toEqual([50, 300])

    const nueva = await separarRefrescoYPozole(m)
    expect([await servicioYTotal(m.orderId), await servicioYTotal(nueva)]).toEqual([
      [24, 144],
      [26, 156],
    ])
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: nueva }, select: { version: true } })
    await voidItems(m.venueId, nueva, { itemIds: [m.refresco], reason: 'Ya no lo quiso', staffId: m.staffId, expectedVersion: version })
    expect(await servicioYTotal(nueva)).toEqual([26, 116])

    // Llega una Cerveza de $100 y se va sola: los $8 del Refresco ya son de los dos que quedan, y las tres suman $50.
    const suya = await cerveza(m.venueId, nueva)
    expect(await servicioYTotal(nueva)).toEqual([26, 216])
    const otra = (await splitOrderItems(m.venueId, nueva, [suya], m.staffId)).created.id
    const [deNueva, deOtra] = [await servicioYTotal(nueva), await servicioYTotal(otra)]
    expect(deOtra[0]).toBeGreaterThan(0)
    expect([deNueva[0] + deOtra[0], deNueva[1] + deOtra[1]]).toEqual([26, 216])

    await mergeOrders(m.venueId, nueva, otra, m.staffId, { porCuenta: true })
    await mergeOrders(m.venueId, m.orderId, nueva, m.staffId, { porCuenta: true })
    expect(await servicioYTotal(m.orderId)).toEqual([50, 360])
  })

  it('con todo lo que queda en cortesía también se separa otra vez: cada quien se lleva lo que guardaba su producto', async () => {
    const m = await mesa4({ conCupon: false })
    await prisma.orderServiceCharge.updateMany({ where: { orderId: m.orderId }, data: { type: 'FIXED_AMOUNT', value: 50, amount: 50 } })
    await recalcular(m.orderId)
    await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)
    const [servicio] = await servicioYTotal(m.orderId)
    for (const itemId of [m.tacos, m.refresco]) {
      await compOrderItem({ venueId: m.venueId, orderId: m.orderId, itemId, reason: 'Tardó la cocina', staffId: m.staffId })
    }
    expect(await servicioYTotal(m.orderId)).toEqual([servicio, servicio])

    const nueva = (await splitOrderItems(m.venueId, m.orderId, [m.refresco], m.staffId)).created.id
    const [queda, sale] = [await servicioYTotal(m.orderId), await servicioYTotal(nueva)]
    expect(sale[0]).toBeGreaterThan(0)
    expect(queda[0] + sale[0]).toBe(servicio)
  })
})

describe('Quitar el servicio automático de una cuenta separada', () => {
  const cargosDe = (orderId: string) =>
    prisma.orderServiceCharge.findMany({ where: { orderId }, select: { id: true, isAutomatic: true }, take: 5 })
  /** `isAutomatic` de sus cargos en las dos respuestas: con `true`, la app no enseña «Quitar». */
  const segunLasApps = async (m: Mesa, orderId: string) => {
    const pos = await cuentaDelPos(m.venueId, orderId)
    const tpv = (await cuentaDeLaTerminal(m.venueId, orderId)) as unknown as { serviceCharges: Array<{ isAutomatic: boolean }> }
    return [pos, tpv].map(r => r.serviceCharges.map(c => c.isAutomatic))
  }

  it('separada o no, las dos respuestas dejan quitarlo (la base conserva que lo puso la regla)', async () => {
    const m = await mesa4()
    expect(await segunLasApps(m, m.orderId)).toEqual([[false], [false]])
    const nueva = await separarRefrescoYPozole(m)
    for (const id of [m.orderId, nueva]) {
      expect(await segunLasApps(m, id)).toEqual([[false], [false]])
      expect(await cargosDe(id)).toEqual([{ id: expect.any(String), isAutomatic: true }])
    }
  })

  it('quitarlo en «Mesa 4 - 2» y mandar otra ronda con 6 comensales: no regresa; «Mesa 4» conserva el suyo', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await removeServiceCharge(m.venueId, nueva, (await cargosDe(nueva))[0].id, m.staffId)
    expect(await total(nueva)).toBe(117)

    await cerveza(m.venueId, nueva)
    expect(await cargosDe(nueva)).toEqual([])
    expect(await total(nueva)).toBe(207)
    expect(await total(m.orderId)).toBe(118.8)
  })

  it('quitarlo en «Mesa 4 - 2» y volver a separarla: tampoco regresa a la tercera cuenta, ni a la que salga de ella', async () => {
    const m = await mesa4({ conCupon: false })
    const nueva = await separarRefrescoYPozole(m)
    const pasos = [await total(nueva)]
    await removeServiceCharge(m.venueId, nueva, (await cargosDe(nueva))[0].id, m.staffId)
    pasos.push(await total(nueva))
    const tercera = (await splitOrderItems(m.venueId, nueva, [m.pozole], m.staffId)).created.id
    pasos.push(await total(tercera))
    const suCerveza = await cerveza(m.venueId, tercera)
    pasos.push(await total(tercera))
    expect(pasos).toEqual([143, 130, 90, 190])

    const cuarta = (await splitOrderItems(m.venueId, tercera, [suCerveza], m.staffId)).created.id
    await cerveza(m.venueId, cuarta)
    expect(await total(cuarta)).toBe(200)
  })

  it('una cuenta separada que no lo tenía (2 comensales) y sube a 6: sí se pone', async () => {
    const m = await mesa4()
    await updateOrderDetails(m.venueId, m.orderId, { covers: 2 })
    expect(await total(m.orderId)).toBe(225)
    const nueva = await separarRefrescoYPozole(m)
    expect(await total(nueva)).toBe(117)

    await updateOrderDetails(m.venueId, nueva, { covers: 6 })
    expect(await total(nueva)).toBe(128.7)
  })

  it('después de «Deshacer», vuelve a seguir a los comensales: con 2 se quita y con 6 se pone', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await mergeOrders(m.venueId, m.orderId, nueva, m.staffId, { porCuenta: true, deshacerSeparacion: true })

    await updateOrderDetails(m.venueId, m.orderId, { covers: 2 })
    expect(await total(m.orderId)).toBe(225)
    await updateOrderDetails(m.venueId, m.orderId, { covers: 6 })
    expect(await total(m.orderId)).toBe(247.5)
  })
})

/**
 * La cuenta de cada asiento nace sin su `SeparacionDeCuenta`: no sabría que a esta mesa ya le quitaron el servicio y se lo volvería a poner en
 * su primera ronda (Codex r3, R3-1). La regla de estas mesas es desde 1 persona, que son las que trae la cuenta de un asiento.
 */
describe('«Dividir por puesto» una cuenta que ya se separó', () => {
  const NO_SE_DIVIDE =
    'Esta cuenta ya se separó con su cobro por servicio: no se puede dividir por puesto. Separa los productos en otra cuenta.'
  const mesaDesdeUno = async () => {
    const m = await mesa4({ conCupon: false })
    await prisma.serviceCharge.updateMany({ where: { venueId: m.venueId }, data: { autoApplyMinCovers: 1 } })
    await prisma.venue.update({ where: { id: m.venueId }, data: { seatCapExempt: true } }) // «Mesas» es de plan
    return m
  }
  const sentar = async (...renglones: string[]) => {
    for (const [i, id] of renglones.entries()) await prisma.orderItem.update({ where: { id }, data: { seat: i + 1 } })
  }
  const laMesa = (m: Mesa) =>
    prisma.order.findMany({
      where: { venueId: m.venueId },
      select: { id: true, total: true, version: true, items: { select: { id: true }, orderBy: { id: 'asc' } } },
      orderBy: { id: 'asc' },
      take: 10,
    })
  const porAsiento = async (m: Mesa, orderId: string) => {
    const r = await splitOrderBySeat(m.venueId, orderId, m.staffId)
    return { totales: [r.source.total, ...r.created.map(c => c.total)], cuentas: r.created.map(c => c.id) }
  }

  it('le quitaron el servicio a la original: se rechaza con su texto y nada cambia, también desde la cola sin red', async () => {
    const m = await mesaDesdeUno()
    await splitOrderItems(m.venueId, m.orderId, [m.tacos], m.staffId, { newLocalOrderId: `llave-${randomUUID()}` })
    const cargo = await prisma.orderServiceCharge.findFirstOrThrow({ where: { orderId: m.orderId }, select: { id: true } })
    await removeServiceCharge(m.venueId, m.orderId, cargo.id, m.staffId)
    expect(await total(m.orderId)).toBe(130)
    await sentar(m.refresco, m.pozole)
    const antes = await laMesa(m)

    await expect(splitOrderBySeat(m.venueId, m.orderId, m.staffId)).rejects.toMatchObject({ statusCode: 400, message: NO_SE_DIVIDE })
    const [ack] = await processIntents({
      venueId: m.venueId,
      staffId: m.staffId,
      deviceId: 'tableta-1',
      intents: [{ id: randomUUID(), type: 'SPLIT_BY_SEAT', payload: { orderId: m.orderId } }],
      authorizeIntent: () => true,
    })
    expect(ack).toMatchObject({ status: 'REJECTED', message: NO_SE_DIVIDE })
    expect(await laMesa(m)).toEqual(antes)
  })

  it('separada sin servicio: se divide', async () => {
    const m = await mesa4({ conCupon: false })
    await updateOrderDetails(m.venueId, m.orderId, { covers: 2 }) // la regla es desde 6
    const nueva = await separarRefrescoYPozole(m)
    await sentar(m.refresco, m.pozole)
    expect((await porAsiento(m, nueva)).totales).toEqual([40, 90])
  })

  it.each(['nunca se separó', 'se separó y se deshizo'])('%s, con su servicio puesto: se rechaza y nada cambia', async caso => {
    const m = await mesaDesdeUno()
    if (caso === 'se separó y se deshizo') {
      const nueva = await separarRefrescoYPozole(m)
      await mergeOrders(m.venueId, m.orderId, nueva, m.staffId, { porCuenta: true, deshacerSeparacion: true })
    }
    await sentar(m.tacos, m.refresco, m.pozole)
    const antes = await laMesa(m)
    await expect(splitOrderBySeat(m.venueId, m.orderId, m.staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Esta cuenta trae un cobro por servicio: para dividirla, separa los productos en otra cuenta.',
    })
    expect(await laMesa(m)).toEqual(antes)
  })
})
