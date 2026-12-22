/**
 * 🔴 DINERO, contra PostgreSQL real — hz:cf2c4372:D4, Task 6c: lo que se agrega a una cuenta DESPUÉS de separarla lleva el % de la cuenta y
 * su servicio, como en una cuenta sin separar. Lo que ya estaba al separar no se mueve.
 *
 * Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
 *
 * La mesa es la Mesa 4 de `mesaSeparada`, ya separada: «Mesa 4» $118.80 (Tacos) y «Mesa 4 - 2» $128.70 (Refresco y Pozole, −13 y +11.70).
 * Antes de este cambio una Cerveza de $100 entraba ahí a precio lleno y sin servicio: $228.70 en vez de $227.70.
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { cancelOrder, removeOrderDiscount, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { compOrderItem } from '@/services/mobile/comp-item.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { addItemsToOrder, compItems, removeOrderItem, voidItems } from '@/services/tpv/order.tpv.service'
import { redeemStampReward } from '@/services/wallet/redeemStampReward.service'
import { nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'
import {
  borrarLasMesas,
  dinero,
  mesa4,
  mesaConIvaAparte,
  negocio,
  parteDeCargo,
  parteDeDescuento,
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
type Mapas = { renglones: Record<string, number>; guardadoPorRenglon: Record<string, number>; tope?: number } & Partial<
  Record<'reduccionPorRenglon' | 'reduccionGuardadaPorRenglon', Record<string, number>>
>
const mapasDe = (fila: { reparto: unknown }) => fila.reparto as Mapas
const total = async (orderId: string) => Number((await dinero(orderId)).total)
const linea = (customName: string, pesos: number) => ({ customName, customUnitPriceCents: Math.round(pesos * 100), quantity: 1 })

/** Una ronda del POS (la tablet manda sólo lo nuevo). Devuelve los ids de sus renglones, en su orden. */
async function ronda(venueId: string, orderId: string, ...productos: Array<[nombre: string, pesos: number]>) {
  const antes = await prisma.orderItem.findMany({ where: { orderId }, select: { id: true }, take: 50 })
  const lineas = productos.map(([nombre, pesos]) => linea(nombre, pesos))
  const { version } = await dinero(orderId)
  await addItemsToOrder(venueId, orderId, lineas, version, true, undefined, undefined, { sincronizarCargosAutomaticos: true })
  const nuevos = await prisma.orderItem.findMany({
    where: { orderId, id: { notIn: antes.map(r => r.id) } },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: 50,
  })
  return nuevos.map(r => r.id)
}
const cerveza = async (venueId: string, orderId: string) => (await ronda(venueId, orderId, ['Cerveza', 100]))[0]

/** La versión de cada fila de descuento y de cargo en Postgres: cambia con cualquier UPDATE, aunque escriba lo mismo. */
const sellos = (orderId: string) => prisma.$queryRaw<Array<{ id: string; xmin: string }>>`
  SELECT id, xmin::text FROM "OrderDiscount" WHERE "orderId" = ${orderId}
  UNION ALL SELECT id, xmin::text FROM "OrderServiceCharge" WHERE "orderId" = ${orderId} ORDER BY id`

/** Un % de toda la cuenta, como lo aplica el POS. `segundo`: cuándo se aplicó (la cascada va por fecha). */
const porciento = (value: number, segundo: number, extra: { id?: string; tope?: number } = {}) => ({
  ...(extra.id ? { id: extra.id } : {}),
  type: 'PERCENTAGE' as const,
  name: `${value} %`,
  value,
  amount: 0,
  createdAt: new Date(Date.UTC(2026, 11, 21, 12, 5, segundo)),
  reparto: nuevoRepartoDeCuenta({ conPromociones: false, tope: extra.tope }) as unknown as Prisma.InputJsonValue,
})

/** Un combo de `pesos` ya resuelto en la cuenta (su instancia y su renglón). */
async function combo(venueId: string, orderId: string, pesos: number) {
  const promocion = await prisma.promotion.create({
    data: { venueId, name: 'Combo', type: 'BUNDLE', pricingMode: 'FIXED_TOTAL' },
    select: { id: true },
  })
  const cents = Math.round(pesos * 100)
  const instancia = await prisma.orderPromotion.create({
    data: {
      orderId,
      promotionId: promocion.id,
      instanceId: randomUUID(),
      snapshotJson: { name: 'Combo' },
      grossCents: cents,
      discountCents: 0,
      netCents: cents,
    },
    select: { id: true },
  })
  const id = await renglon(orderId, 'Combo', pesos, 0, 30, { orderPromotionId: instancia.id })
  await recalcular(orderId)
  return id
}

const anular = async (m: { venueId: string; staffId: string }, orderId: string, itemIds: string[]) =>
  voidItems(m.venueId, orderId, {
    itemIds,
    reason: 'Se equivocó',
    staffId: m.staffId,
    expectedVersion: (await dinero(orderId)).version,
  })

/** Quita todo de la cuenta y la deja abierta (anular todo la cancelaría). */
async function vaciar(venueId: string, orderId: string) {
  const items = await prisma.orderItem.findMany({ where: { orderId }, select: { id: true }, take: 50 })
  for (const { id } of items) await removeOrderItem(venueId, orderId, id, (await dinero(orderId)).version)
}

describe('Lo que se agrega después de separar lleva su % y su servicio (Task 6c)', () => {
  it('Cerveza de $100 a «Mesa 4 - 2»: −$10 y +$9 ⇒ $227.70; «Mesa 4» sigue $118.80 y las dos suman $346.50, como sin separar', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const id = await cerveza(m.venueId, nueva)

    expect(await total(nueva)).toBe(227.7)
    expect(await total(m.orderId)).toBe(118.8)
    const parte = await parteDeDescuento(nueva)
    expect(Number(parte.amount)).toBe(23)
    expect(mapasDe(parte).renglones).toEqual({ [m.refresco]: 400, [m.pozole]: 900, [id]: 1000 })
    // Lo nuevo nunca se congela por sí solo: se vuelve a calcular en cada pasada.
    expect(mapasDe(parte).guardadoPorRenglon).toEqual({ [m.refresco]: 400, [m.pozole]: 900 })
    const cargo = await parteDeCargo(nueva)
    expect(Number(cargo.amount)).toBe(20.7)
    expect(cargo.renglones).toEqual({ [m.refresco]: 360, [m.pozole]: 810 })

    // Repetir el recálculo no escribe ninguna fila.
    const antes = await sellos(nueva)
    await recalcular(nueva)
    expect(await sellos(nueva)).toEqual(antes)

    // La misma cuenta sin separar.
    const junta = await mesa4()
    await cerveza(junta.venueId, junta.orderId)
    expect(await total(junta.orderId)).toBe(346.5)
  })

  it('Refresco de $40 a «Mesa 4» ⇒ $158.40', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await ronda(m.venueId, m.orderId, ['Refresco', 40])
    expect(await total(m.orderId)).toBe(158.4)
    expect(await total(nueva)).toBe(128.7)
  })

  it('tres de $33.33: un solo redondeo, −$10.00 (no $9.99) y $227.69', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const ids = await ronda(m.venueId, nueva, ['Agua', 33.33], ['Café', 33.33], ['Té', 33.33])
    const { renglones } = mapasDe(await parteDeDescuento(nueva))
    expect(ids.reduce((s, id) => s + renglones[id], 0)).toBe(1000)
    expect(await total(nueva)).toBe(227.69)
  })

  it('por cada camino que agrega (ronda del POS, TPV, cola ADD_ITEMS): lo mismo', async () => {
    const caminos: Record<string, (m: Mesa, orderId: string) => Promise<unknown>> = {
      'ronda del POS': (m, orderId) => cerveza(m.venueId, orderId),
      // «Mesas» de la TPV (PATCH …/orders/:orderId/items): producto del catálogo, carrito completo (`asNewRound` = false) y su propio
      // `externalId`; por esa llave el renglón es nuevo.
      TPV: async (m, orderId) => {
        const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId: m.venueId, name: 'Barra', slug: 'barra' } })
        const { id: productId } = await prisma.product.create({
          data: { venueId: m.venueId, categoryId, name: 'Cerveza', sku: 'CERVEZA', price: 100 },
        })
        const externalId = `sync:${randomUUID()}:0`
        await addItemsToOrder(m.venueId, orderId, [{ productId, quantity: 1, externalId }], (await dinero(orderId)).version)
        expect(await prisma.orderItem.count({ where: { orderId, externalId, productId } })).toBe(1)
      },
      'cola ADD_ITEMS': async (m, orderId) => {
        // TRIAL = negocio de prueba: sin candados de plan (mesas).
        await prisma.venue.update({ where: { id: m.venueId }, data: { status: 'TRIAL' } })
        await prisma.venueSettings.create({ data: { venueId: m.venueId, enableShifts: false, requirePinLogin: false } })
        const intento = { id: randomUUID(), seq: 1, type: 'ADD_ITEMS' as const, payload: { orderId, items: [linea('Cerveza', 100)] } }
        const [ack] = await processIntents({
          venueId: m.venueId,
          staffId: m.staffId,
          deviceId: `tablet-${m.venueId}`,
          intents: [intento],
          authorizeIntent: () => true,
        })
        expect(ack).toMatchObject({ status: 'ACKED' })
      },
    }
    for (const [camino, agregar] of Object.entries(caminos)) {
      const m = await mesa4()
      const nueva = await separarRefrescoYPozole(m)
      await agregar(m, nueva)
      expect([camino, await total(nueva), await total(m.orderId)]).toEqual([camino, 227.7, 118.8])
    }
  })

  it('anular la Cerveza deja $128.70 exactos; darla de cortesía, igual; quitarle la cortesía, $227.70', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await anular(m, nueva, [await cerveza(m.venueId, nueva)])
    expect(await total(nueva)).toBe(128.7)

    const id = await cerveza(m.venueId, nueva)
    await compItems(m.venueId, nueva, { itemIds: [id], reason: 'Tardó la barra', staffId: m.staffId })
    expect(await total(nueva)).toBe(128.7)
    const comp = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId: nueva, isComp: true }, select: { id: true } })
    await removeOrderDiscount(m.venueId, nueva, comp.id, m.staffId)
    expect(await total(nueva)).toBe(227.7)
    // La cortesía de la tablet (el renglón queda en $0), igual.
    await compOrderItem({ venueId: m.venueId, orderId: nueva, itemId: id, reason: 'Tardó la barra', staffId: m.staffId })
    expect(await total(nueva)).toBe(128.7)
  })

  it('un combo de $100 agregado después no lleva el 10 % y sí el servicio: $238.70', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const id = await combo(m.venueId, nueva, 100)
    expect(mapasDe(await parteDeDescuento(nueva)).renglones[id] ?? 0).toBe(0)
    expect(Number((await parteDeCargo(nueva)).amount)).toBe(21.7)
    expect(await total(nueva)).toBe(238.7)
  })

  it('descuento FIJO de $25 de cuenta: lo agregado no baja la cuenta; con servicio, $238.70', async () => {
    const fijo = {
      type: 'FIXED_AMOUNT' as const,
      name: '$25',
      value: 25,
      amount: 25,
      reparto: nuevoRepartoDeCuenta({ conPromociones: true }) as unknown as Prisma.InputJsonValue,
    }
    const m = await mesa4({ conCupon: false, descuentos: [fijo], total: 247.5 })
    const nueva = await separarRefrescoYPozole(m)
    await cerveza(m.venueId, nueva)
    expect(Number((await parteDeDescuento(nueva)).amount)).toBe(13)
    expect(await total(nueva)).toBe(238.7)
  })

  it('10 % con tope de $30: el tope se parte 14.40 / 15.60 y la Cerveza sólo baja $2.60; con tope de $20 ya alcanzado, $0', async () => {
    const m = await mesa4({ conCupon: false, descuentos: [porciento(10, 1, { tope: 30 })], total: 247.5 })
    const nueva = await separarRefrescoYPozole(m)
    expect(mapasDe(await parteDeDescuento(m.orderId)).tope).toBe(14.4)
    expect(mapasDe(await parteDeDescuento(nueva)).tope).toBe(15.6)
    const id = await cerveza(m.venueId, nueva)
    expect(mapasDe(await parteDeDescuento(nueva)).renglones[id]).toBe(260)
    expect(await total(nueva)).toBe(235.84) // 230 − 15.60 + 11.70 + 9.74

    const llena = await mesa4({ conCupon: false, descuentos: [porciento(10, 1, { tope: 20 })], total: 253 })
    const otra = await separarRefrescoYPozole(llena)
    const sinLugar = await cerveza(llena.venueId, otra)
    expect(mapasDe(await parteDeDescuento(otra)).renglones[sinLugar] ?? 0).toBe(0)
    expect(await total(otra)).toBe(241.56) // 230 − 10.40 + 11.96 + 10
  })

  it('10 % con tope de $100 y sólo se separa el combo: lo que sobra del tope va según lo que vale cada cuenta, $78.57 y $21.43', async () => {
    const m = await mesa4({ conCupon: false, descuentos: [porciento(10, 1, { tope: 100 })], total: 247.5 })
    const idCombo = await combo(m.venueId, m.orderId, 100)
    const { created } = await splitOrderItems(m.venueId, m.orderId, [idCombo], m.staffId, { newLocalOrderId: `llave-${randomUUID()}` })
    const nueva = created.id
    const deLas = async () => [await parteDeDescuento(m.orderId), await parteDeDescuento(nueva)] as const
    const baja = async () => (await deLas()).map(f => Number(f.amount))
    // Usados $25 de $100; los $75 que sobran, 250 : 100.
    expect((await deLas()).map(f => mapasDe(f).tope)).toEqual([78.57, 21.43])

    const id = await cerveza(m.venueId, nueva)
    expect(mapasDe(await parteDeDescuento(nueva)).renglones[id]).toBe(1000) // como sin separar
    expect(await total(nueva)).toBe(209) // 200 − 10 + 10 + 9
    await ronda(m.venueId, nueva, ['Cerveza', 200])
    expect(await baja()).toEqual([25, 21.43]) // la segunda sólo baja $11.43
    await ronda(m.venueId, m.orderId, ['Vino', 900])
    expect(await baja()).toEqual([78.57, 21.43]) // entre las dos, los $100 del tope
  })

  it('dos % de cuenta (10 % y 20 %): la Cerveza los lleva en cascada, −$10 y −$18', async () => {
    // Los ids van al revés que las fechas: la cascada la decide cuándo se aplicó cada uno, también en la copia de la cuenta nueva.
    const [menor, mayor] = [cuid(), cuid()].sort()
    const m = await mesa4({ conCupon: false, descuentos: [porciento(10, 1, { id: mayor }), porciento(20, 2, { id: menor })], total: 198 })
    const nueva = await separarRefrescoYPozole(m)
    for (const orderId of [m.orderId, nueva]) {
      const id = await cerveza(m.venueId, orderId)
      const [del10, del20] = await prisma.orderDiscount.findMany({
        where: { orderId },
        select: { reparto: true, createdAt: true },
        orderBy: { value: 'asc' },
        take: 5,
      })
      expect([mapasDe(del10).renglones[id], mapasDe(del20).renglones[id]]).toEqual([1000, 1800])
      expect(del10.createdAt).toEqual(new Date(Date.UTC(2026, 11, 21, 12, 5, 1)))
    }
    expect([await total(m.orderId), await total(nueva)]).toEqual([174.24, 182.16]) // 220 y 230, × 0.9 × 0.8 × 1.1
  })

  it('volver a separar «Mesa 4 - 2» con su Cerveza: Pozole $89.10 y Refresco + Cerveza $138.60', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const id = await cerveza(m.venueId, nueva)
    const r = await splitOrderItems(m.venueId, nueva, [m.refresco, id], m.staffId, { newLocalOrderId: `llave-${randomUUID()}` })
    expect([await total(nueva), await total(r.created.id)]).toEqual([89.1, 138.6])
    // Al separar otra vez, la Cerveza ya es de lo que estaba: queda guardada. Lo que llegue después vuelve a llevar su %.
    const parte = await parteDeDescuento(r.created.id)
    expect(mapasDe(parte).guardadoPorRenglon).toEqual({ [m.refresco]: 400, [id]: 1000 })
    expect((await parteDeCargo(r.created.id)).renglones).toEqual({ [m.refresco]: 360, [id]: 900 })
    await cerveza(m.venueId, r.created.id)
    expect(await total(r.created.id)).toBe(237.6)
  })

  it('anular todo «Mesa 4 - 2» y luego agregar la Cerveza: $99.00', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await vaciar(m.venueId, nueva)
    expect(await total(nueva)).toBe(0)
    await cerveza(m.venueId, nueva)
    expect(await total(nueva)).toBe(99)
    expect(await total(m.orderId)).toBe(118.8)
  })

  it('separar sólo un combo de una cuenta con 10 % y agregarle una Cerveza: la Cerveza lleva su 10 %', async () => {
    const m = await mesa4()
    const id = await combo(m.venueId, m.orderId, 100)
    const r = await splitOrderItems(m.venueId, m.orderId, [id], m.staffId)
    expect(await total(r.created.id)).toBe(110) // el combo no lleva descuento
    const laCerveza = await cerveza(m.venueId, r.created.id)
    expect(mapasDe(await parteDeDescuento(r.created.id)).renglones[laCerveza]).toBe(1000)
    expect(await total(r.created.id)).toBe(209)
  })

  it('un producto en cortesía al separar, sin cortesía después: recupera su 10 % y su servicio', async () => {
    const m = await mesa4()
    await compOrderItem({ venueId: m.venueId, orderId: m.orderId, itemId: m.pozole, reason: 'Tardó la cocina', staffId: m.staffId })
    const nueva = await separarRefrescoYPozole(m)
    expect(await total(nueva)).toBe(39.6)
    // Hoy ningún botón deshace la cortesía de la tablet: el renglón se regresa como estaba y se recalcula.
    await prisma.orderItem.update({
      where: { id: m.pozole },
      data: { isCortesia: false, cortesiaReason: null, total: 90, discountAmount: 0 },
    })
    await recalcular(nueva)
    expect(await total(nueva)).toBe(128.7)
  })

  it('tres renglones de $0.05 con 10 %: se separa y suma igual', async () => {
    const { venueId, staffId, tableId } = await negocio()
    const { id: orderId } = await prisma.order.create({
      data: {
        venueId,
        tableId,
        orderNumber: randomUUID(),
        servedById: staffId,
        subtotal: 0.15,
        taxAmount: 0,
        total: 0.15,
        contratoDePrecio: 'IVA_INCLUIDO',
      },
      select: { id: true },
    })
    const ids = [
      await renglon(orderId, 'Uno', 0.05, 0, 1),
      await renglon(orderId, 'Dos', 0.05, 0, 2),
      await renglon(orderId, 'Tres', 0.05, 0, 3),
    ]
    const { id: filaId } = await prisma.orderDiscount.create({ data: { ...porciento(10, 4), orderId }, select: { id: true } })
    await recalcular(orderId)
    expect(await total(orderId)).toBe(0.13) // 10 % de 15¢ = 2¢: a un renglón no le toca nada
    const fila = await prisma.orderDiscount.findUniqueOrThrow({ where: { id: filaId }, select: { reparto: true } })
    const sinCentavo = ids.find(id => !mapasDe(fila).renglones[id])!
    expect(sinCentavo).toBeDefined()

    const r = await splitOrderItems(venueId, orderId, [sinCentavo], staffId)
    // Ese renglón se queda guardado con 0: recalculado solo, su 10 % redondearía a 1¢ y las dos ya no sumarían $0.13.
    expect([await total(orderId), await total(r.created.id)]).toEqual([0.08, 0.05])
    expect(mapasDe(await parteDeDescuento(r.created.id)).guardadoPorRenglon).toEqual({ [sinCentavo]: 0 })
    await cerveza(venueId, r.created.id)
    expect(await total(r.created.id)).toBe(90.05)
  })

  it('IVA aparte: otro Pozole a «Mesa 4 - 2» resta 1.93 de IVA (total 3.85) y su IVA queda 34.65; y se puede volver a separar', async () => {
    const m = await mesaConIvaAparte()
    const { created } = await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)
    const nueva = created.id
    // El renglón con su IVA cobrado aparte, como lo deja quien cobra así.
    const otro = await renglon(nueva, 'Pozole', 120.3, 19.25, 10)
    await prisma.order.update({ where: { id: nueva }, data: { taxAmount: { increment: 19.25 } } })
    await recalcular(nueva)

    const parte = await parteDeDescuento(nueva)
    expect(Number(parte.taxReduction)).toBe(3.85)
    expect(mapasDe(parte).reduccionPorRenglon).toEqual({ [m.pozole]: 192, [otro]: 193 })
    expect(mapasDe(parte).reduccionGuardadaPorRenglon).toEqual({ [m.pozole]: 192 })
    expect(Number((await dinero(nueva)).taxAmount)).toBe(34.65)
    const antes = await sellos(nueva)
    await recalcular(nueva)
    expect(await sellos(nueva)).toEqual(antes)

    // Volver a separar: cada parte se lleva su IVA.
    const r = await splitOrderItems(m.venueId, nueva, [otro], m.staffId)
    expect([Number((await dinero(nueva)).taxAmount), Number((await dinero(r.created.id)).taxAmount)]).toEqual([17.33, 17.32])
    expect(mapasDe(await parteDeDescuento(r.created.id)).reduccionGuardadaPorRenglon).toEqual({ [otro]: 193 })
  })

  it('IVA aparte: lo nuevo que se anula se va con el IVA que había restado', async () => {
    const m = await mesaConIvaAparte()
    const { created } = await splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)
    const antes = await dinero(created.id)
    const otro = await renglon(created.id, 'Pozole', 120.3, 19.25, 10)
    await prisma.order.update({ where: { id: created.id }, data: { taxAmount: { increment: 19.25 } } })
    await recalcular(created.id)
    expect(Number((await parteDeDescuento(created.id)).taxReduction)).toBe(3.85)
    await anular(m, created.id, [otro])

    const despues = await dinero(created.id)
    expect([Number(despues.taxAmount), Number(despues.total)]).toEqual([Number(antes.taxAmount), Number(antes.total)])
    expect(Number((await parteDeDescuento(created.id)).taxReduction)).toBe(1.92)
  })

  it('premio «producto gratis» sobre la Cerveza agregada: la Cerveza queda en $0.00', async () => {
    const canjear = async (m: Mesa, orderId: string) => {
      const { id: customerId } = await prisma.customer.create({ data: { venueId: m.venueId, firstName: 'Clienta' }, select: { id: true } })
      await prisma.order.update({ where: { id: orderId }, data: { customerId } })
      const cartilla = await prisma.stampCard.create({
        data: { customerId, venueId: m.venueId, cycle: 1, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
        select: { id: true },
      })
      const premio = await prisma.stampReward.create({
        data: { stampCardId: cartilla.id, customerId, venueId: m.venueId, rewardType: 'FREE_PRODUCT', rewardLabel: 'Producto gratis' },
        select: { id: true },
      })
      return redeemStampReward(m.venueId, orderId, premio.id, { origen: { tipo: 'PANEL' }, staffId: m.staffId })
    }
    // La Cerveza es lo más caro de «Mesa 4 - 2»: el premio la cubre entera y lo demás sigue igual.
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    await cerveza(m.venueId, nueva)
    expect(await total(nueva)).toBe(227.7)
    expect((await canjear(m, nueva)).discountAmount).toBe(100)
    expect(await total(nueva)).toBe(128.7)

    // Y si es lo único de la cuenta, la cuenta queda en $0.
    const sola = await mesa4()
    const vacia = await separarRefrescoYPozole(sola)
    await vaciar(sola.venueId, vacia)
    await cerveza(sola.venueId, vacia)
    expect((await canjear(sola, vacia)).discountAmount).toBe(100)
    expect(await total(vacia)).toBe(0)
  })
})

describe('Lo que el % agregado después no debe romper', () => {
  it('la parte del cupón que se queda en $0 conserva la marca de su uso: sigue contando UNO y se devuelve al anular la hermana', async () => {
    const m = await mesa4()
    const nueva = await separarRefrescoYPozole(m)
    const usos = async () => {
      const { discountId } = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId: nueva }, select: { discountId: true } })
      return (await prisma.discount.findUniqueOrThrow({ where: { id: discountId! }, select: { currentUses: true } })).currentUses
    }
    const marcadas = () =>
      prisma.orderDiscount.findMany({
        where: { orderId: { in: [m.orderId, nueva] }, usoContado: true },
        select: { orderId: true, amount: true },
        take: 5,
      })
    expect(await marcadas()).toMatchObject([{ orderId: m.orderId }]) // el uso lo sostiene «Mesa 4»
    await vaciar(m.venueId, m.orderId)
    const enCero = await marcadas()
    expect(enCero.map(f => [f.orderId, Number(f.amount)])).toEqual([[m.orderId, 0]])
    expect(await usos()).toBe(10)

    await cancelOrder(m.venueId, nueva, 'prueba', m.staffId)
    expect(await marcadas()).toEqual([])
    expect(await usos()).toBe(9)
  })

  it('el % que la terminal aplicó a ciertos productos tampoco crece aquí: su importe quedó fijo al aplicarlo', async () => {
    const m = await mesa4({ conCupon: false })
    const elegidos = [m.tacos, m.refresco, m.pozole]
    const reparto = nuevoRepartoDeCuenta({ conPromociones: true, base: elegidos }) as unknown as Prisma.InputJsonValue
    await prisma.orderDiscount.create({
      data: { orderId: m.orderId, type: 'PERCENTAGE', name: '10 %', value: 10, amount: 25, appliedToItemIds: elegidos, reparto },
    })
    await ronda(m.venueId, m.orderId, ['Postre', 50])
    expect(await total(m.orderId)).toBe(302.5) // 300 − 25 + 27.50

    // Se van TODOS sus productos: el Postre, que nunca lo llevó, se queda a su precio.
    const r = await splitOrderItems(m.venueId, m.orderId, elegidos, m.staffId)
    expect([await total(m.orderId), await total(r.created.id)]).toEqual([55, 247.5])
    await cerveza(m.venueId, r.created.id)
    await ronda(m.venueId, m.orderId, ['Café', 10])
    expect([await total(m.orderId), await total(r.created.id)]).toEqual([66, 357.5])
  })
})
