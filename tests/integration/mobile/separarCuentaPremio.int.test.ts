/**
 * 🔴 DINERO, contra PostgreSQL real: el premio de sellos en % (hz:39c8d06e:D4) en una cuenta que ya se separó (hz:cf2c4372:D4).
 *
 * Aquí se cruzan dos reglas de `repartoDescuento`, y las dos valen a la vez:
 * - el premio en % ocupa su turno en la cascada: un % de la cuenta que se pone después va sobre lo que el premio dejó;
 * - la parte de un % ya separado guarda los centavos que cada producto tenía al separar: valen mientras a ese producto le quede lo mismo,
 *   y vuelven si algo se los quitó un rato.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * La mesa es la Mesa 4 de `mesaSeparada`: separada, «Mesa 4» $118.80 y «Mesa 4 - 2» (Refresco $40 + Pozole $90, su 10 % y su servicio)
 * $128.70. Cada paso se compara con una cuenta GEMELA que nunca se separó: esos dos productos, los mismos 6 comensales y los mismos
 * descuentos en el mismo orden.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import {
  applyOrderDiscount,
  mergeOrders,
  removeOrderDiscount,
  splitOrderItems,
  updateOrderDetails,
} from '@/services/mobile/order.mobile.service'
import { compItems, voidItems } from '@/services/tpv/order.tpv.service'
import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'
import { borrarLasMesas, dinero, mesa4, mesaConFijo, separarRefrescoYPozole } from '@tests/__helpers__/mesaSeparada'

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
const DISTINTOS = 'Las dos cuentas tienen descuentos o cargos distintos: quita uno o cóbralas por separado.'
const QUITA_LOS_DESCUENTOS =
  'Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.'

const total = async (orderId: string) => Number((await dinero(orderId)).total)

/** Lo que cobra la cuenta: cada descuento en el orden en que se puso, con lo que le toca a cada producto, y sus totales. */
async function cobra({ orderId, refresco, pozole }: Cuenta) {
  const filas = await prisma.orderDiscount.findMany({
    where: { orderId },
    select: { amount: true, reparto: true },
    orderBy: { createdAt: 'asc' },
    take: 10,
  })
  const cuenta = await dinero(orderId)
  return {
    descuentos: filas.map(f => {
      const { renglones } = f.reparto as { renglones: Record<string, number> }
      return { importe: Number(f.amount), refresco: (renglones[refresco] ?? 0) / 100, pozole: (renglones[pozole] ?? 0) / 100 }
    }),
    descuento: Number(cuenta.discountAmount),
    servicio: Number(cuenta.serviceChargeAmount),
    total: Number(cuenta.total),
  }
}
const SU_10 = { importe: 13, refresco: 4, pozole: 9 }
const EL_PREMIO = { importe: 23.4, refresco: 7.2, pozole: 16.2 } // 20 % de los $117.00 que dejó su 10 %
const OTRO_10 = { importe: 9.36, refresco: 2.88, pozole: 6.48 } // 10 % de los $93.60 que dejó el premio
const SEPARADA = { descuentos: [SU_10], descuento: 13, servicio: 11.7, total: 128.7 }
const CON_PREMIO = { descuentos: [SU_10, EL_PREMIO], descuento: 36.4, servicio: 9.36, total: 102.96 }
const CON_OTRO_10 = { descuentos: [SU_10, EL_PREMIO, OTRO_10], descuento: 45.76, servicio: 8.42, total: 92.66 }

/**
 * «Mesa 4 - 2» ya separada, y su gemela: otra Mesa 4 sin separar, con los Tacos anulados. `cobran` comprueba que las dos cobran lo mismo y
 * que «Mesa 4» no se movió.
 */
async function separadaYGemela() {
  const mesa = await mesa4()
  const separada: Cuenta = { ...mesa, orderId: await separarRefrescoYPozole(mesa) }
  const gemela = await mesa4()
  await voidItems(gemela.venueId, gemela.orderId, {
    itemIds: [gemela.tacos],
    reason: 'Se equivocó',
    staffId: gemela.staffId,
    expectedVersion: (await dinero(gemela.orderId)).version,
  })
  const cobran = async (lo: typeof SEPARADA) =>
    expect({ mesa4: await total(mesa.orderId), separada: await cobra(separada), gemela: await cobra(gemela) }).toEqual({
      mesa4: 118.8,
      separada: lo,
      gemela: lo,
    })
  await cobran(SEPARADA)
  return { mesa, separada, gemela, cobran }
}

type Premio = { rewardType: 'PERCENTAGE' | 'FREE_PRODUCT'; rewardValue?: number; rewardLabel: string }
const DE_20: Premio = { rewardType: 'PERCENTAGE', rewardValue: 20, rewardLabel: '20 % de premio' }
/** La clienta de la cuenta canjea su premio. Devuelve la fila de su descuento. */
async function canjear({ venueId, staffId, orderId }: Cuenta, premio = DE_20) {
  const { id: customerId } = await prisma.customer.create({ data: { venueId, firstName: 'Clienta' }, select: { id: true } })
  await updateOrderDetails(venueId, orderId, { customerId })
  const { id: stampCardId } = await prisma.stampCard.create({
    data: { customerId, venueId, cycle: 1, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
    select: { id: true },
  })
  const { id } = await prisma.stampReward.create({
    data: { stampCardId, customerId, venueId, ...premio },
    select: { id: true },
  })
  await redeemStampReward(venueId, orderId, id, { origen: { tipo: 'PANEL' }, staffId })
  const { orderDiscountId } = await prisma.stampReward.findUniqueOrThrow({ where: { id }, select: { orderDiscountId: true } })
  return orderDiscountId!
}
/** Otro 10 % a mano, como lo pone el POS en la mesa. Devuelve su fila. */
const otro10 = async ({ venueId, staffId, orderId }: Cuenta) =>
  (await applyOrderDiscount(venueId, orderId, { type: 'PERCENTAGE', value: 10, name: 'Otro 10 %', llave: randomUUID() }, staffId, true))
    .orderDiscountId!
const quitar = ({ venueId, staffId, orderId }: Cuenta, fila: string) => removeOrderDiscount(venueId, orderId, fila, staffId)

/** Las cuentas del negocio con todo lo suyo, y sus premios: si sale igual que antes, no se escribió nada. */
const todoLoDe = async ({ venueId }: Cuenta) => ({
  cuentas: await prisma.order.findMany({
    where: { venueId },
    include: { items: { orderBy: { id: 'asc' } }, orderDiscounts: { orderBy: { id: 'asc' } }, serviceCharges: { orderBy: { id: 'asc' } } },
    orderBy: { id: 'asc' },
    take: 10,
  }),
  premios: await prisma.stampReward.findMany({ where: { venueId }, orderBy: { id: 'asc' }, take: 10 }),
})

describe('Premio de sellos en % en una cuenta que ya se separó', () => {
  it('premio de 20 % y luego otro 10 % a mano: $128.70 → $102.96 → $92.66, como la que nunca se separó; al quitarlos, regresa igual', async () => {
    const { separada, gemela, cobran } = await separadaYGemela()
    const premios = [await canjear(separada), await canjear(gemela)]
    await cobran(CON_PREMIO)
    const manuales = [await otro10(separada), await otro10(gemela)]
    await cobran(CON_OTRO_10)

    await quitar(separada, manuales[0])
    await quitar(gemela, manuales[1])
    await cobran(CON_PREMIO)
    await quitar(separada, premios[0])
    await quitar(gemela, premios[1])
    await cobran(SEPARADA)
  })

  it('con el premio y el otro 10 % puestos, regalar el Pozole y quitar la cortesía: cada producto recupera sus centavos', async () => {
    const { separada, gemela, cobran } = await separadaYGemela()
    for (const c of [separada, gemela]) {
      await canjear(c)
      await otro10(c)
      await compItems(c.venueId, c.orderId, { itemIds: [c.pozole], reason: 'Tardó la cocina', staffId: c.staffId })
    }
    // Queda el Refresco: $40.00 − $4.00 − $23.40 − $1.26 (10 % de $12.60) = $11.34, y su servicio $1.13.
    expect([await total(separada.orderId), await total(gemela.orderId)]).toEqual([12.47, 12.47])

    for (const c of [separada, gemela]) {
      const { id } = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId: c.orderId, isComp: true }, select: { id: true } })
      await quitar(c, id)
    }
    await cobran(CON_OTRO_10)
  })

  it('$50 fijos ya separados, premio de 10 % y luego otro 10 %: el otro va sobre los $119.60 que dejó el premio, no el fijo: $81.64', async () => {
    const mesa = await mesaConFijo()
    const nueva: Cuenta = { ...mesa, orderId: await separarRefrescoYPozole(mesa) }
    const pasos = [await total(nueva.orderId)]
    await canjear(nueva, { rewardType: 'PERCENTAGE', rewardValue: 10, rewardLabel: '10 % de premio' })
    pasos.push(await total(nueva.orderId))
    await otro10(nueva)
    pasos.push(await total(nueva.orderId))
    expect(pasos).toEqual([104, 93.6, 81.64]) // 104 − 10.40 del premio − 11.96
  })

  it('premio «producto gratis»: el Pozole entero y el 10 % sólo del Refresco, como la que nunca se separó: $39.60', async () => {
    const { separada, gemela, cobran } = await separadaYGemela()
    const gratis: Premio = { rewardType: 'FREE_PRODUCT', rewardLabel: 'Producto gratis' }
    const premios = [await canjear(separada, gratis), await canjear(gemela, gratis)]
    await cobran({
      descuentos: [
        { importe: 4, refresco: 4, pozole: 0 },
        { importe: 90, refresco: 0, pozole: 90 },
      ],
      descuento: 94,
      servicio: 3.6,
      total: 39.6,
    })
    await quitar(separada, premios[0])
    await quitar(gemela, premios[1])
    await cobran(SEPARADA)
  })

  it('con el premio puesto no se juntan ni se deshace, y nada cambia; sin él, se juntan: $247.50', async () => {
    const { mesa, separada } = await separadaYGemela()
    const { venueId, staffId } = mesa
    const premio = await canjear(separada)
    const antes = await todoLoDe(mesa)

    await expect(mergeOrders(venueId, mesa.orderId, separada.orderId, staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: DISTINTOS,
    })
    await expect(mergeOrders(venueId, separada.orderId, mesa.orderId, staffId)).rejects.toMatchObject({
      statusCode: 400,
      message: DISTINTOS,
    })
    await expect(
      mergeOrders(venueId, mesa.orderId, separada.orderId, staffId, { porCuenta: true, deshacerSeparacion: true }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'SEPARACION_CAMBIO' })
    expect(await todoLoDe(mesa)).toEqual(antes)

    await quitar(separada, premio)
    expect((await mergeOrders(venueId, mesa.orderId, separada.orderId, staffId)).target.total).toBe(247.5)
  })

  it('una cuenta con premio no se separa, ni la original ni la que ya salió de separar', async () => {
    const entera = await mesa4()
    const { separada } = await separadaYGemela()
    for (const c of [entera, separada]) {
      await canjear(c)
      const antes = await todoLoDe(c)
      await expect(splitOrderItems(c.venueId, c.orderId, [c.pozole], c.staffId)).rejects.toMatchObject({
        statusCode: 400,
        message: QUITA_LOS_DESCUENTOS,
      })
      expect(await todoLoDe(c)).toEqual(antes)
    }
  })
})
