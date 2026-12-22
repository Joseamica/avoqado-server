/**
 * 🔴 DINERO, contra PostgreSQL real — hz:cf2c4372:D4: el cobro por servicio automático de una cuenta que ya se separó.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * Sigue a lo que HOY vale cada producto: si después de separar le ponen o le quitan un descuento, cobra su % de lo que quedó, como en una
 * cuenta sin separar. Por los DOS recálculos: el del POS (`recalculateOrderTotals`) y el de la terminal (`recalcularCargosPorServicio`).
 *
 * La mesa es la Mesa 4 de `mesaSeparada`. Separada, «Mesa 4 - 2» (Refresco $40 + Pozole $90) queda en $143.00 sin cupón y en $128.70 con él.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { applyOrderDiscount, mergeOrders, removeOrderDiscount, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { applyManualDiscount, removeDiscount } from '@/services/tpv/discount.tpv.service'
import { borrarLasMesas, dinero, mesa4, separarRefrescoYPozole } from '@tests/__helpers__/mesaSeparada'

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
type Tipo = 'PERCENTAGE' | 'FIXED_AMOUNT'
const total = async (orderId: string) => Number((await dinero(orderId)).total)

/** Desde dónde el GERENTE pone y quita un descuento de toda la cuenta: cada una recalcula el servicio por su camino. */
const CAJAS = [
  {
    caja: 'el POS',
    poner: (m: Mesa, orderId: string, type: Tipo, value: number): Promise<unknown> =>
      applyOrderDiscount(m.venueId, orderId, { type, value, name: 'Del gerente', llave: randomUUID() }, m.staffId, true),
    quitar: (m: Mesa, orderId: string, fila: string): Promise<unknown> => removeOrderDiscount(m.venueId, orderId, fila, m.staffId),
  },
  {
    caja: 'la terminal',
    poner: async (m: Mesa, orderId: string, type: Tipo, value: number): Promise<unknown> =>
      expect(await applyManualDiscount(m.venueId, orderId, type, value, 'Del gerente', undefined, undefined, {})).toMatchObject({
        success: true,
      }),
    quitar: (m: Mesa, orderId: string, fila: string): Promise<unknown> => removeDiscount(m.venueId, orderId, fila, m.staffId),
  },
]
const idDelDescuento = async (orderId: string, cual: 'gerente' | 'cupón') =>
  (
    await prisma.orderDiscount.findFirstOrThrow({
      where: { orderId, couponCodeId: cual === 'cupón' ? { not: null } : null },
      select: { id: true },
    })
  ).id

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
})
