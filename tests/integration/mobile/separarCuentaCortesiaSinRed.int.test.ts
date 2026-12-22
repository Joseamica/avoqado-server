/**
 * 🔴 DINERO, contra PostgreSQL real: la cortesía de toda la cuenta que un mesero dio sin red (hz:a3cf9914:D15) en una mesa que otro aparato
 * separó (hz:cf2c4372:D4). La cola la sube con los productos que veía la tableta al darla (`baseItemIds`), y valen las dos reglas:
 * - si una parte de lo que veía ya pasó a otra cuenta, no se regala a medias: queda por revisar y ninguna cuenta cambia;
 * - en una cuenta que ya se separó, la cortesía con tope va sobre lo que dejó su parte del descuento, como si nunca se hubiera separado.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * La mesa es la Mesa 4 de `mesaSeparada`: separada, «Mesa 4» $118.80 y «Mesa 4 - 2» (Refresco $40 + Pozole $90, su 10 % y su servicio)
 * $128.70.
 */
import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { voidItems } from '@/services/tpv/order.tpv.service'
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

/** Una cuenta de la mesa: la de `mesa4` o, con otro `orderId`, la que salió de separarla. */
type Cuenta = Awaited<ReturnType<typeof mesa4>>

/** La cortesía de cuenta del catálogo, en un negocio de prueba (TRIAL: sin candados de plan). */
async function cortesiaDelCatalogo(venueId: string, tope: number | null) {
  await prisma.venue.update({ where: { id: venueId }, data: { status: 'TRIAL' } })
  const { id } = await prisma.discount.create({
    data: { venueId, name: 'Cortesía de la casa', type: 'COMP', value: 100, scope: 'ORDER', maxDiscountAmount: tope },
    select: { id: true },
  })
  return id
}

/** La tableta sube la cortesía que dio sin red, con los productos que veía. */
async function subir({ venueId, staffId, orderId }: Cuenta, discountId: string, baseItemIds: string[]) {
  const [ack] = await processIntents({
    venueId,
    staffId,
    deviceId: randomUUID(),
    authorizeIntent: () => true,
    intents: [{ id: randomUUID(), type: 'APPLY_DISCOUNT', payload: { orderId, discountId, baseItemIds } }],
  })
  return ack
}

/** Las cuentas con todo lo suyo: si sale igual que antes, no se escribió nada. */
const foto = (where: Prisma.OrderWhereInput) =>
  prisma.order.findMany({
    where,
    include: { items: { orderBy: { id: 'asc' } }, orderDiscounts: { orderBy: { id: 'asc' } }, serviceCharges: { orderBy: { id: 'asc' } } },
    orderBy: { id: 'asc' },
    take: 10,
  })

/** Lo que cobra una cuenta: lo que cada descuento, en su orden, le quita al Refresco y al Pozole, y sus totales. */
async function cobra({ orderId, refresco, pozole }: Cuenta) {
  const filas = await prisma.orderDiscount.findMany({
    where: { orderId },
    select: { reparto: true },
    orderBy: { createdAt: 'asc' },
    take: 10,
  })
  const cuenta = await dinero(orderId)
  return {
    descuentos: filas.map(f => {
      const { renglones } = f.reparto as { renglones: Record<string, number> }
      return { refresco: renglones[refresco] / 100, pozole: renglones[pozole] / 100 }
    }),
    descuento: Number(cuenta.discountAmount),
    servicio: Number(cuenta.serviceChargeAmount),
    total: Number(cuenta.total),
  }
}

describe('Cortesía de toda la cuenta dada sin red en una mesa que se separó', () => {
  it('otro aparato separó antes de que llegara: no se regala a medias, queda por revisar y ninguna de las dos cuentas cambia', async () => {
    const mesa = await mesa4()
    const cortesia = await cortesiaDelCatalogo(mesa.venueId, null)
    const nueva = await separarRefrescoYPozole(mesa)
    const antes = await foto({ venueId: mesa.venueId })

    expect(await subir(mesa, cortesia, [mesa.tacos, mesa.refresco, mesa.pozole])).toMatchObject({
      status: 'REJECTED',
      message: 'Una parte de los productos de la cortesía pasó a otra cuenta. Revisa las dos antes de cobrar.',
    })

    expect(await foto({ venueId: mesa.venueId })).toEqual(antes)
    expect([Number((await dinero(mesa.orderId)).total), Number((await dinero(nueva)).total)]).toEqual([118.8, 128.7])
    expect(await prisma.discount.findUnique({ where: { id: cortesia }, select: { currentUses: true } })).toEqual({ currentUses: 0 })
  })

  it('con tope de $30 en la cuenta que salió de separar: $128.70 → $95.70, como la que nunca se separó; «Mesa 4» no se mueve', async () => {
    const mesa = await mesa4()
    const separada: Cuenta = { ...mesa, orderId: await separarRefrescoYPozole(mesa) }
    // La gemela: otra Mesa 4 sin separar, con los Tacos anulados.
    const gemela = await mesa4()
    await voidItems(gemela.venueId, gemela.orderId, {
      itemIds: [gemela.tacos],
      reason: 'Se equivocó',
      staffId: gemela.staffId,
      expectedVersion: (await dinero(gemela.orderId)).version,
    })
    const laOtra = await foto({ id: mesa.orderId })
    const su10 = { refresco: 4, pozole: 9 }
    const antes = { descuentos: [su10], descuento: 13, servicio: 11.7, total: 128.7 }
    expect({ separada: await cobra(separada), gemela: await cobra(gemela) }).toEqual({ separada: antes, gemela: antes })

    for (const c of [separada, gemela]) {
      const cortesia = await cortesiaDelCatalogo(c.venueId, 30)
      expect(await subir(c, cortesia, [c.refresco, c.pozole])).toMatchObject({ status: 'ACKED' })
    }

    // $130.00 − $13.00 − $30.00 = $87.00, y su servicio de 10 %. Los $30 van sobre lo que dejó el 10 %: $36.00 y $81.00.
    const con30 = { descuentos: [su10, { refresco: 9.23, pozole: 20.77 }], descuento: 43, servicio: 8.7, total: 95.7 }
    expect({ separada: await cobra(separada), gemela: await cobra(gemela) }).toEqual({ separada: con30, gemela: con30 })
    expect(await foto({ id: mesa.orderId })).toEqual(laOtra)
  })
})
