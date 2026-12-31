/**
 * 🔴 DINERO (hz:3d4be3d8:D3), contra PostgreSQL real: el descuento de UN producto viaja entero con él. Lo haya puesto la caja sola o una
 * persona, separar la cuenta, dividirla por puesto, juntarla o deshacer mueven su fila (la misma, con su `id`) y ningún centavo cambia.
 *
 * La mesa: Café $100 (−$20, lo puso la caja), Pan $50 y Postre $80 (−$8, a mano) = $202. Con un monto por pieza (hz:2eb4740a:D14) son
 * 3 Cafés de $50 con «$10 menos» (−$30) = $242, y el dueño ya lo subió a $15: la fila sigue diciendo 10 por pieza y 30 en total.
 */
import { randomUUID } from 'crypto'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { huellaDeLaCuentaEnTx } from '@/services/mobile/separarCuenta/huellaDeLaCuenta'
import {
  applyOrderDiscount,
  getOrder,
  mergeOrders,
  payCashOrder,
  removeOrderDiscount,
  splitOrderBySeat,
  splitOrderItems,
  updateOrderDetails,
} from '@/services/mobile/order.mobile.service'
import { redeemPointsToOrder } from '@/services/mobile/loyalty.mobile.service'
import { processIntents, type SyncIntentInput } from '@/services/mobile/sync.mobile.service'
import { applyPredefinedDiscount } from '@/services/tpv/discount.tpv.service'
import { filaDelAutomatico } from '@/services/shared/decidirAutomatico'
import type { Rebaja } from '@/services/shared/descuentoSoloEnLaCaja'
import { buildItemDiscountRow, filaDeAjustesDePrecio, filaDeCortesias, filaDeDescuentoDeCuenta } from '@/services/shared/discount.service'
import { nuevoRepartoDeCuenta } from '@/services/shared/repartoDescuento'
import { borrarLasMesas, cambiarCantidad, delCatalogo, dinero, negocio, recalcular, renglon } from '@tests/__helpers__/mesaSeparada'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))
jest.setTimeout(180_000)
afterAll(borrarLasMesas)

const QUITA_PARA_SEPARAR =
  'Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.'
const QUITA_PARA_DIVIDIR = 'Quita los descuentos (o la recompensa) antes de dividir por puesto.'
const QUITA_PARA_JUNTAR =
  'Quita los descuentos (o la recompensa) de la cuenta origen antes de fusionarla: su monto se calculó sobre esa cuenta.'
const DISTINTOS = 'Las dos cuentas tienen descuentos o cargos distintos: quita uno o cóbralas por separado.'

const NO_CUADRA_POR_PUESTO =
  'Esta cuenta no se puede dividir por puesto: sus importes no cuadran al centavo y no se movió nada. Pide a un gerente que revise la cuenta.'
const rebajaDeMas = (lado: string) =>
  `Quita los descuentos de la cuenta ${lado} antes de fusionarla: rebajan más de lo que valen sus productos.`

type Negocio = Awaited<ReturnType<typeof negocio>> & { tardes: string; deMano: string }
type Fila = Omit<Prisma.OrderDiscountUncheckedCreateInput, 'orderId'>

/** Un negocio (TRIAL: la cola entra sin candados de plan) con el 20 % que la caja pone sola y el 10 % que se elige a mano. */
async function elNegocio(): Promise<Negocio> {
  const n = await negocio()
  await prisma.venue.update({ where: { id: n.venueId }, data: { status: 'TRIAL' } })
  const descuento = async (name: string, value: number, autoApplyInPos: boolean) =>
    (
      await prisma.discount.create({
        data: { venueId: n.venueId, name, type: 'PERCENTAGE', value, scope: 'ITEM', autoApplyInPos, isStackable: true, currentUses: 7 },
        select: { id: true },
      })
    ).id
  return { ...n, tardes: await descuento('Tardes', 20, true), deMano: await descuento('Postre del día', 10, false) }
}

const automatica = (orderId: string, itemId: string, discountId: string, pesos: number, rebaja: Rebaja) =>
  filaDelAutomatico({
    orderId,
    itemId,
    decision: { entra: true, discountId, name: 'Tardes', rebaja, sinComprobar: null, rastro: { discountId } }, // de ahí sale su liga
    pesos,
  })
const diezDeCuenta = (reduceImpuesto = false): Fila => ({
  type: 'PERCENTAGE',
  name: '10 %',
  value: 10,
  amount: 0,
  reparto: { ...nuevoRepartoDeCuenta({ conPromociones: true }), ...(reduceImpuesto ? { reduceImpuesto } : {}) } as Prisma.InputJsonValue,
})

type Opciones = {
  monto?: boolean
  ivaAparte?: boolean
  deCuenta?: boolean
  mas?: (orderId: string, ids: { cafe: string; pan: string }) => Fila
}
/** La cuenta del ejemplo, en la mesa del negocio (o en otra). */
async function cuenta(n: Negocio, { monto = false, ivaAparte = false, deCuenta = false, mas }: Opciones = {}, tableId = n.tableId) {
  const subtotal = monto ? 280 : 230
  const { id: orderId } = await prisma.order.create({
    data: {
      venueId: n.venueId,
      tableId,
      orderNumber: randomUUID(),
      servedById: n.staffId,
      covers: 2,
      subtotal,
      taxAmount: ivaAparte ? (monto ? 38.72 : 32.32) : 0,
      total: subtotal,
      contratoDePrecio: ivaAparte ? 'IVA_APARTE' : 'IVA_INCLUIDO',
    },
    select: { id: true },
  })
  const iva = (pesos: number) => (ivaAparte ? pesos : 0)
  const delCafe = { appliedDiscountId: n.tardes, seat: 1 }
  const cafe = monto
    ? await renglon(orderId, 'Café', 150, iva(19.2), 1, { ...delCafe, quantity: 3, unitPrice: 50, discountAmount: 30 })
    : await renglon(orderId, 'Café', 100, iva(12.8), 1, { ...delCafe, discountAmount: 20 })
  const pan = await renglon(orderId, 'Pan', 50, iva(8), 2)
  const postre = await renglon(orderId, 'Postre', 80, iva(11.52), 3, { discountAmount: 8, appliedDiscountId: n.deMano, seat: 2 })
  const suya = monto
    ? automatica(orderId, cafe, n.tardes, 30, { montoCents: 1000 })
    : automatica(orderId, cafe, n.tardes, 20, { value: 20 })
  await prisma.orderDiscount.create({ data: { ...suya, usoContado: true } })
  if (monto) await prisma.discount.update({ where: { id: n.tardes }, data: { type: 'FIXED_AMOUNT', value: 15 } })
  await prisma.orderDiscount.create({
    data: buildItemDiscountRow({
      orderId,
      itemId: postre,
      discount: { id: n.deMano, type: 'PERCENTAGE', name: 'Postre del día', value: 10 },
      discountAmountPesos: 8,
      appliedById: null,
    }),
  })
  if (deCuenta) await prisma.orderDiscount.create({ data: { ...diezDeCuenta(ivaAparte), orderId } })
  if (mas) await prisma.orderDiscount.create({ data: { ...mas(orderId, { cafe, pan }), orderId } })
  await prisma.table.update({ where: { id: tableId }, data: { currentOrderId: orderId } })
  await recalcular(orderId)
  return { ...n, orderId, cafe, pan, postre }
}
type Cuenta = Awaited<ReturnType<typeof cuenta>>
const laMesa = async (o?: Opciones) => cuenta(await elNegocio(), o)
const otraMesa = async (n: Negocio, o?: Opciones) => {
  const mesa = await prisma.table.create({
    data: { venueId: n.venueId, number: randomUUID(), capacity: 4, qrCode: randomUUID(), status: 'OCCUPIED' },
  })
  return cuenta(n, o, mesa.id)
}

type RebajaDeMas = { conPan?: boolean; deCuenta?: boolean; piezas?: number }
/**
 * Puesto 1: Plato, 2 × $100 con −$120. Puesto 2: Pan $50. La terminal manda su carrito completo con 1 pieza: cambian la cantidad y el importe
 * del renglón, no su rebaja, que ya vale más que él; el Pan absorbe lo que sobra y la cuenta queda en $30. `piezas: 2` = sin ese cambio.
 */
async function conRebajaDeMas(n: Negocio, { conPan = true, deCuenta = false, piezas = 1 }: RebajaDeMas = {}) {
  const { id: orderId } = await prisma.order.create({
    data: {
      venueId: n.venueId,
      tableId: n.tableId,
      orderNumber: randomUUID(),
      servedById: n.staffId,
      covers: 2,
      subtotal: 0,
      taxAmount: 0,
      total: 0,
      contratoDePrecio: 'IVA_INCLUIDO',
    },
    select: { id: true },
  })
  const deCatalogo = { discountAmount: 120, appliedDiscountId: n.deMano }
  const plato = await renglon(orderId, 'Plato', 200, 0, 1, { quantity: 2, unitPrice: 100, seat: 1, ...deCatalogo })
  const pan = conPan ? await renglon(orderId, 'Pan', 50, 0, 2, { seat: 2 }) : ''
  await prisma.orderDiscount.create({
    data: buildItemDiscountRow({
      orderId,
      itemId: plato,
      discount: { id: n.deMano, type: 'FIXED_AMOUNT', name: '$120', value: 120 },
      discountAmountPesos: 120,
      appliedById: null,
    }),
  })
  if (deCuenta) await prisma.orderDiscount.create({ data: { ...diezDeCuenta(), orderId } })
  await recalcular(orderId)
  const productId = await delCatalogo(n.venueId, plato, 'Plato', 100)
  const bajarA = (cantidad: number) => cambiarCantidad(n.venueId, orderId, productId, plato, cantidad)
  if (piezas !== 2) await bajarA(piezas)
  return { ...n, orderId, plato, pan, bajarA }
}

const total = async (orderId: string) => Number((await dinero(orderId)).total)
const filas = (orderId: string) => prisma.orderDiscount.findMany({ where: { orderId }, orderBy: { id: 'asc' }, take: 20 })
/** Cada descuento de producto de la cuenta, por el nombre de su producto: la fila entera, sin su cuenta. */
async function deProducto(orderId: string) {
  const items = await prisma.orderItem.findMany({ where: { orderId }, select: { id: true, productName: true }, take: 20 })
  const suyas = (await filas(orderId)).filter(f => (f.reparto as { espejo?: boolean } | null)?.espejo)
  return Object.fromEntries(
    suyas.map(({ orderId: _cuenta, ...f }) => [items.find(i => i.id === f.appliedToItemIds[0])?.productName ?? '¡sin su producto!', f]),
  )
}
const usos = (venueId: string) =>
  prisma.discount.findMany({ where: { venueId }, select: { id: true, currentUses: true }, orderBy: { id: 'asc' }, take: 10 })
const huella = (orderId: string) => prisma.$transaction(tx => huellaDeLaCuentaEnTx(tx, orderId))
/** La cuenta como quedó guardada: cabecera de dinero, renglones, descuentos y huella. */
const foto = async (orderId: string) => ({
  cabecera: { ...(await dinero(orderId)), version: null },
  renglones: (await prisma.orderItem.findMany({ where: { orderId }, orderBy: { id: 'asc' }, take: 20 })).map(r => ({
    ...r,
    updatedAt: null,
  })),
  descuentos: await filas(orderId),
  huella: await huella(orderId),
})

const separar = async (m: LaCuenta, itemIds: string[], orderId = m.orderId) =>
  (await splitOrderItems(m.venueId, orderId, itemIds, m.staffId, { newLocalOrderId: `llave-${randomUUID()}` })).created.id
const deshacer = (m: LaCuenta, nueva: string) =>
  mergeOrders(m.venueId, m.orderId, nueva, m.staffId, { porCuenta: true, deshacerSeparacion: true })
const juntar = (m: Negocio, destino: string, origen: string) => mergeOrders(m.venueId, destino, origen, m.staffId, { porCuenta: true })
type LaCuenta = Negocio & { orderId: string }
const porPuesto = async (m: LaCuenta) => (await splitOrderBySeat(m.venueId, m.orderId, m.staffId)).created[0].id
const subir = async (m: LaCuenta, type: SyncIntentInput['type'], payload: SyncIntentInput['payload'], id = randomUUID()) =>
  (
    await processIntents({
      venueId: m.venueId,
      staffId: m.staffId,
      deviceId: 'tableta-1',
      intents: [{ id, type, payload }],
      authorizeIntent: () => true,
    })
  )[0]
const cuentasDe = (m: Cuenta) => prisma.order.count({ where: { venueId: m.venueId, status: { not: 'CANCELLED' } } })

describe('Separar', () => {
  it.each([
    ['20 %', {}, { type: 'PERCENTAGE', pieza: 20, rebaja: 20 }, { antes: 202, cafe: 80 }],
    ['$10 menos', { monto: true }, { type: 'FIXED_AMOUNT', pieza: 10, rebaja: 30 }, { antes: 242, cafe: 120 }],
  ])('con %s, el Café se va a su cuenta con su descuento: la misma fila y sin gastar otro uso', async (_forma, o, fila, vale) => {
    const m = await laMesa(o)
    expect(await total(m.orderId)).toBe(vale.antes)
    const antes = await deProducto(m.orderId)
    expect([antes.Café.type, Number(antes.Café.value), Number(antes.Café.amount)]).toEqual([fila.type, fila.pieza, fila.rebaja])
    expect(antes.Café).toMatchObject({ discountId: m.tardes, reparto: { renglones: { [m.cafe]: fila.rebaja * 100 } } })
    const usosAntes = await usos(m.venueId)
    // Lo que la app enseña antes de separar: se puede, y cuánto vale cada producto en su cuenta.
    const leida = JSON.parse(JSON.stringify(await getOrder(m.venueId, m.orderId)))
    expect(leida.noSePuedeSeparar).toBeNull()
    expect(Object.fromEntries(leida.items.map((i: any) => [i.productName, i.parteCents]))).toEqual({
      Café: vale.cafe * 100,
      Pan: 5000,
      Postre: 7200,
    })

    const nueva = await separar(m, [m.cafe])

    expect([await total(m.orderId), await total(nueva)]).toEqual([122, vale.cafe])
    expect(Number((await dinero(nueva)).discountAmount)).toBe(fila.rebaja)
    expect(await deProducto(nueva)).toEqual({ Café: antes.Café })
    expect(await deProducto(m.orderId)).toEqual({ Postre: antes.Postre })
    expect(await usos(m.venueId)).toEqual(usosAntes)
  })

  it.each([
    ['', {}, 181.8, 72, [8, 12.2]],
    [' (el del producto, «$10 menos»)', { monto: true }, 217.8, 108, [12, 12.2]],
  ])('con un 10 %% de toda la cuenta, ése se parte como hoy y el del producto se muda%s', async (_n, o, deAntes, cafe, delDiez) => {
    const m = await laMesa({ ...o, deCuenta: true })
    expect(await total(m.orderId)).toBe(deAntes)
    const antes = await deProducto(m.orderId)
    const nueva = await separar(m, [m.cafe])
    expect([await total(m.orderId), await total(nueva)]).toEqual([109.8, cafe])
    expect([await deProducto(m.orderId), await deProducto(nueva)]).toEqual([{ Postre: antes.Postre }, { Café: antes.Café }])
    const partes = [...(await filas(m.orderId)), ...(await filas(nueva))].filter(f => f.aplicacionId)
    expect(partes.map(f => Number(f.amount)).sort((a, b) => a - b)).toEqual(delDiez)
    expect(new Set(partes.map(f => f.aplicacionId)).size).toBe(1)
  })

  it.each([
    ['20 %', {}, 234.32, 92.8],
    ['$10 menos', { monto: true }, 280.72, 139.2],
  ])('con IVA aparte, cada cuenta se lleva el IVA y el descuento de sus productos (%s)', async (_forma, o, antes, cafe) => {
    const m = await laMesa({ ...o, ivaAparte: true })
    expect(await total(m.orderId)).toBe(antes)
    const nueva = await separar(m, [m.cafe])
    expect([await total(m.orderId), await total(nueva)]).toEqual([141.52, cafe])
  })

  // Hoy un renglón se mueve completo: no hay forma de separar 1 de 3 piezas (`itemIds`, sin cantidades). Su descuento tampoco se parte.
  it('un renglón de 3 piezas se va completo, con todo su descuento', async () => {
    const m = await laMesa()
    await prisma.orderItem.update({ where: { id: m.cafe }, data: { quantity: 3, unitPrice: 33.33, total: 99.99, discountAmount: 20 } })
    await recalcular(m.orderId)
    const nueva = await separar(m, [m.cafe])
    expect([await total(m.orderId), await total(nueva)]).toEqual([122, 79.99])
    expect(await prisma.orderItem.findUniqueOrThrow({ where: { id: m.cafe } })).toMatchObject({ orderId: nueva, quantity: 3 })
  })

  it('un producto con ajuste de precio y descuento se lleva las dos filas', async () => {
    const m = await laMesa({
      mas: (orderId, { cafe }) => filaDeAjustesDePrecio({ orderId, renglones: [{ itemId: cafe, pesos: 5 }], appliedById: null }),
    })
    await prisma.orderItem.update({ where: { id: m.cafe }, data: { discountAmount: 25 } })
    await recalcular(m.orderId)
    const nueva = await separar(m, [m.cafe])
    expect([await total(m.orderId), await total(nueva)]).toEqual([122, 75])
    expect(await filas(nueva)).toHaveLength(2)
  })

  it('separar dos veces: cada producto conserva sus centavos', async () => {
    const m = await laMesa({ deCuenta: true })
    const una = await separar(m, [m.cafe, m.postre])
    const dos = await separar(m, [m.postre], una)
    expect([await total(m.orderId), await total(una), await total(dos)]).toEqual([45, 72, 64.8])
    expect([Object.keys(await deProducto(una)), Object.keys(await deProducto(dos))]).toEqual([['Café'], ['Postre']])
  })

  it.each<[string, NonNullable<Opciones['mas']>]>([
    [
      'una cortesía de toda la cuenta',
      orderId => ({ ...filaDeDescuentoDeCuenta({ orderId, montoPesos: 5, appliedById: null }), type: 'COMP', isComp: true }),
    ],
    [
      'un producto en cortesía',
      (orderId, { pan }) => filaDeCortesias({ orderId, renglones: [{ id: pan, brutoPesos: 50 }], appliedById: null }),
    ],
    [
      'un ajuste de precio de varios productos',
      (orderId, { cafe, pan }) =>
        filaDeAjustesDePrecio({ orderId, renglones: [cafe, pan].map(itemId => ({ itemId, pesos: 5 })), appliedById: null }),
    ],
  ])('con %s se sigue rechazando con el texto de hoy, y no se mueve nada', async (_que, mas) => {
    const m = await laMesa({ mas })
    const antes = await foto(m.orderId)
    await expect(separar(m, [m.cafe])).rejects.toMatchObject({ statusCode: 400, message: QUITA_PARA_SEPARAR })
    await expect(porPuesto(m)).rejects.toMatchObject({ statusCode: 400, message: QUITA_PARA_DIVIDIR })
    const otra = await otraMesa(m)
    await expect(juntar(m, otra.orderId, m.orderId)).rejects.toMatchObject({ statusCode: 400, message: QUITA_PARA_JUNTAR })
    expect(await foto(m.orderId)).toEqual(antes)
  })
})

describe('El que la terminal pone a mano con la mesa ya abierta', () => {
  // Es de la cuenta, dirigido a un producto; no vive en el renglón (`espejo: false`). Las guías del soporte lo dicen así.
  it('sigue como hoy, aunque sea de un solo producto: hay que quitarlo', async () => {
    const m = await laMesa()
    const productId = await delCatalogo(m.venueId, m.pan, 'Pan', 50)
    const { id } = await prisma.discount.create({
      data: {
        venueId: m.venueId,
        name: 'Pan',
        type: 'PERCENTAGE',
        value: 10,
        scope: 'ITEM',
        targetItemIds: [productId],
        isStackable: true,
      },
      select: { id: true },
    })
    expect(await applyPredefinedDiscount(m.venueId, m.orderId, id, undefined)).toMatchObject({ success: true, amount: 5 })
    expect(await total(m.orderId)).toBe(197)
    const otra = await otraMesa(m)
    await expect(separar(m, [m.cafe])).rejects.toMatchObject({ statusCode: 400, message: QUITA_PARA_SEPARAR })
    await expect(porPuesto(m)).rejects.toMatchObject({ statusCode: 400, message: QUITA_PARA_DIVIDIR })
    await expect(juntar(m, otra.orderId, m.orderId)).rejects.toMatchObject({ statusCode: 400, message: QUITA_PARA_JUNTAR })
  })
})

describe('Deshacer', () => {
  it.each<[string, Opciones, (m: Cuenta) => string[]]>([
    ['se fue el Café', {}, m => [m.cafe]],
    ['se fueron el Café y el Postre', {}, m => [m.cafe, m.postre]],
    ['sólo se fue el Pan', {}, m => [m.pan]],
    ['con un 10 % de cuenta', { deCuenta: true }, m => [m.cafe]],
    ['con IVA aparte', { ivaAparte: true }, m => [m.cafe]],
    ['con IVA aparte y un 10 % de cuenta', { ivaAparte: true, deCuenta: true }, m => [m.cafe, m.pan]],
    ['se fue el Café, con «$10 menos»', { monto: true }, m => [m.cafe]],
    ['con «$10 menos» y un 10 % de cuenta', { monto: true, deCuenta: true }, m => [m.cafe]],
    ['con «$10 menos», IVA aparte y un 10 % de cuenta', { monto: true, ivaAparte: true, deCuenta: true }, m => [m.cafe, m.pan]],
  ])('%s: la cuenta de antes, fila por fila y con su huella; y separar otra vez da los mismos centavos', async (_caso, o, cuales) => {
    const m = await laMesa(o)
    const antes = await foto(m.orderId)
    const usosAntes = await usos(m.venueId)
    const nueva = await separar(m, cuales(m))
    const separadas = [await total(m.orderId), await total(nueva)]

    await deshacer(m, nueva)

    expect(await foto(m.orderId)).toEqual(antes)
    expect(await filas(nueva)).toEqual([])
    expect(await usos(m.venueId)).toEqual(usosAntes)

    const otraVez = await separar(m, cuales(m))
    expect([await total(m.orderId), await total(otraVez)]).toEqual(separadas)
  })

  it.each<[string, string, (m: Cuenta, nueva: string) => Promise<unknown>]>([
    [
      'ya se cobró la cuenta del producto con descuento',
      'SEPARACION_COBRADA',
      (m, nueva) => payCashOrder(m.venueId, nueva, { amount: 15_200, tip: 0, staffId: m.staffId, idempotencyKey: randomUUID() }),
    ],
    ['ese producto se volvió a separar', 'SEPARACION_CAMBIO', (m, nueva) => separar(m, [m.cafe], nueva)],
    [
      'le quitaron su descuento',
      'SEPARACION_CAMBIO',
      async (m, nueva) => removeOrderDiscount(m.venueId, nueva, (await deProducto(nueva)).Café.id, m.staffId),
    ],
  ])('%s: ya no se deshace (%s), y no se mueve nada', async (_caso, code, cambiar) => {
    const m = await laMesa()
    const nueva = await separar(m, [m.cafe, m.postre])
    await cambiar(m, nueva)
    const antes = [await foto(m.orderId), await foto(nueva)]
    await expect(deshacer(m, nueva)).rejects.toMatchObject({ statusCode: 409, code })
    expect([await foto(m.orderId), await foto(nueva)]).toEqual(antes)
  })
})

describe('Dividir por puesto', () => {
  it.each([
    ['20 %', {}, 130],
    ['$10 menos', { monto: true }, 170],
  ])('con %s, cada puesto se lleva el descuento de lo suyo; lo que no tiene puesto se queda', async (_forma, o, seQueda) => {
    const m = await laMesa(o)
    const antes = await deProducto(m.orderId)
    const usosAntes = await usos(m.venueId)
    const puestoDos = await porPuesto(m)
    expect([await total(m.orderId), await total(puestoDos)]).toEqual([seQueda, 72])
    expect([await deProducto(m.orderId), await deProducto(puestoDos)]).toEqual([{ Café: antes.Café }, { Postre: antes.Postre }])
    expect(await usos(m.venueId)).toEqual(usosAntes)
  })

  it('con IVA aparte, los puestos suman el total de antes', async () => {
    const m = await laMesa({ ivaAparte: true })
    const antes = await total(m.orderId)
    const puestoDos = await porPuesto(m)
    expect(Math.round(((await total(m.orderId)) + (await total(puestoDos))) * 100)).toBe(Math.round(antes * 100))
  })

  it('con un 10 % de toda la cuenta o algo anotado sólo en el total: el rechazo de hoy', async () => {
    const conDiez = await laMesa({ deCuenta: true })
    const soloEnElTotal = await laMesa()
    await prisma.order.update({ where: { id: soloEnElTotal.orderId }, data: { discountAmount: 58, total: 172 } })
    for (const m of [conDiez, soloEnElTotal]) {
      const antes = await foto(m.orderId)
      await expect(porPuesto(m)).rejects.toMatchObject({ statusCode: 400, message: QUITA_PARA_DIVIDIR })
      expect(await foto(m.orderId)).toEqual(antes)
    }
  })

  it('si el descuento ya vale más que su producto, no se divide: el otro puesto acabaría pagando $20 de más', async () => {
    const m = await conRebajaDeMas(await elNegocio())
    expect(await total(m.orderId)).toBe(30)
    const antes = await foto(m.orderId)
    await expect(porPuesto(m)).rejects.toMatchObject({ statusCode: 400, code: 'SEPARAR_NO_CUADRA', message: NO_CUADRA_POR_PUESTO })
    expect(await subir(m, 'SPLIT_BY_SEAT', { orderId: m.orderId })).toMatchObject({ status: 'REJECTED', message: NO_CUADRA_POR_PUESTO })
    expect(await foto(m.orderId)).toEqual(antes)
    expect(await prisma.order.count({ where: { venueId: m.venueId } })).toBe(1)
  })

  it('la misma cuenta con sus 2 piezas sí se divide: $80 y $50', async () => {
    const m = await conRebajaDeMas(await elNegocio(), { piezas: 2 })
    const puestoDos = await porPuesto(m)
    expect([await total(m.orderId), await total(puestoDos)]).toEqual([80, 50])
  })

  it('con cobro por servicio, el rechazo de hoy', async () => {
    const m = await laMesa()
    await prisma.orderServiceCharge.create({
      data: { orderId: m.orderId, name: 'Servicio 10 %', type: 'PERCENTAGE', value: 10, amount: 20.2, taxable: true, isAutomatic: true },
    })
    await recalcular(m.orderId)
    await expect(porPuesto(m)).rejects.toMatchObject({
      statusCode: 400,
      message: 'Esta cuenta trae un cobro por servicio: para dividirla, separa los productos en otra cuenta.',
    })
  })
})

describe('Juntar', () => {
  const borrarDelCatalogo = (m: Cuenta) => prisma.discount.deleteMany({ where: { venueId: m.venueId } })

  it.each([
    ['', {}, false, 404],
    [' (ya borrados del catálogo)', {}, true, 404],
    [' (el automático, «$10 menos»)', { monto: true }, false, 484],
    [' (el automático, «$10 menos», y ya borrados)', { monto: true }, true, 484],
  ])('dos mesas con los mismos descuentos: quedan las cuatro filas, cada una con su producto%s', async (_caso, o, borrados, juntas) => {
    const m = await laMesa(o)
    const otra = await otraMesa(m, o)
    if (borrados) await borrarDelCatalogo(m)
    const usosAntes = await usos(m.venueId)
    const deAntes = [...(await filas(m.orderId)), ...(await filas(otra.orderId))]

    await juntar(m, m.orderId, otra.orderId)

    expect(await total(m.orderId)).toBe(juntas)
    expect((await filas(m.orderId)).map(f => ({ ...f, orderId: null }))).toEqual(
      deAntes.map(f => ({ ...f, orderId: null })).sort((a, b) => (a.id < b.id ? -1 : 1)),
    )
    expect(await filas(otra.orderId)).toEqual([])
    expect(await usos(m.venueId)).toEqual(usosAntes)
  })

  it.each([
    ['', false],
    [' (con el descuento ya borrado del catálogo)', true],
  ])('dos partes de la misma cuenta, con su 10 %% ya partido: vuelve a $181.80%s', async (_caso, borrados) => {
    const m = await laMesa({ deCuenta: true })
    const antes = await deProducto(m.orderId)
    const nueva = await separar(m, [m.cafe])
    if (borrados) await borrarDelCatalogo(m)

    await juntar(m, m.orderId, nueva)

    expect(await total(m.orderId)).toBe(181.8)
    const despues = await deProducto(m.orderId)
    expect(Object.keys(despues).sort()).toEqual(['Café', 'Postre'])
    expect([despues.Café.id, despues.Postre.id]).toEqual([antes.Café.id, antes.Postre.id])
    expect((await filas(m.orderId)).filter(f => f.aplicacionId).map(f => Number(f.amount))).toEqual([20.2])
    expect(await filas(nueva)).toEqual([])
  })

  it('con IVA aparte, el total es la suma de los dos', async () => {
    const m = await laMesa({ ivaAparte: true })
    const otra = await otraMesa(m, { ivaAparte: true })
    await juntar(m, m.orderId, otra.orderId)
    expect(await total(m.orderId)).toBe(468.64)
  })

  it('la que se va trae además un 10 % de cuenta, o algo anotado sólo en el total: el rechazo de hoy', async () => {
    const m = await laMesa()
    const conDiez = await otraMesa(m, { deCuenta: true })
    const soloEnElTotal = await otraMesa(m)
    await prisma.order.update({ where: { id: soloEnElTotal.orderId }, data: { discountAmount: 58, total: 172 } })
    for (const origen of [conDiez, soloEnElTotal]) {
      const antes = [await foto(m.orderId), await foto(origen.orderId)]
      await expect(juntar(m, m.orderId, origen.orderId)).rejects.toMatchObject({ statusCode: 400, message: QUITA_PARA_JUNTAR })
      expect([await foto(m.orderId), await foto(origen.orderId)]).toEqual(antes)
    }
  })

  it.each(['origen', 'destino'] as const)('si los descuentos de la cuenta %s ya valen más que sus productos, no se juntan', async lado => {
    const m = await laMesa()
    const rebajada = await conRebajaDeMas(m, { conPan: false })
    expect([await total(m.orderId), await total(rebajada.orderId)]).toEqual([202, 0])
    const [destino, origen] = lado === 'origen' ? [m.orderId, rebajada.orderId] : [rebajada.orderId, m.orderId]
    const antes = [await foto(destino), await foto(origen)]
    await expect(juntar(m, destino, origen)).rejects.toMatchObject({ statusCode: 400, message: rebajaDeMas(lado) })
    expect([await foto(destino), await foto(origen)]).toEqual(antes)
  })

  it('tampoco dos partes de la misma cuenta, si a la original le bajaron las piezas', async () => {
    const m = await conRebajaDeMas(await elNegocio(), { deCuenta: true, piezas: 2 })
    const nueva = await separar(m, [m.pan])
    await m.bajarA(1)
    expect([await total(m.orderId), await total(nueva)]).toEqual([0, 45])
    const antes = [await foto(m.orderId), await foto(nueva)]
    await expect(juntar(m, m.orderId, nueva)).rejects.toMatchObject({ statusCode: 400, message: rebajaDeMas('destino') })
    expect([await foto(m.orderId), await foto(nueva)]).toEqual(antes)
  })

  it('si la cuenta completa todavía alcanza a cubrirlos, sí: el total es la suma de los dos', async () => {
    const m = await laMesa()
    const rebajada = await conRebajaDeMas(m)
    await juntar(m, m.orderId, rebajada.orderId)
    expect(await total(m.orderId)).toBe(232)
  })

  it('las partes de dos mesas distintas siguen sin juntarse', async () => {
    const m = await laMesa({ deCuenta: true })
    const otra = await otraMesa(m, { deCuenta: true })
    const nueva = await separar(m, [m.cafe])
    await separar(otra, [otra.cafe])
    await expect(juntar(m, otra.orderId, nueva)).rejects.toMatchObject({ statusCode: 400, message: DISTINTOS })
    expect(Object.keys(await deProducto(nueva))).toEqual(['Café'])
  })
})

describe('Desde la cola sin red', () => {
  it.each([
    ['20 %', {}, 80],
    ['$10 menos', { monto: true }, 120],
  ])('con %s, separar, repetir, deshacer y repetir: una sola vez cada cosa, y la cuenta de antes', async (_forma, o, cafe) => {
    const m = await laMesa(o)
    const antes = await foto(m.orderId)
    const [separarId, deshacerId, llave] = [randomUUID(), randomUUID(), randomUUID()]
    const pedido = { orderId: m.orderId, itemRefs: [{ id: m.cafe }], newLocalOrderId: llave }

    const ack = await subir(m, 'SPLIT_ORDER', pedido, separarId)
    expect(ack.status).toBe('ACKED')
    expect(await subir(m, 'SPLIT_ORDER', pedido, separarId)).toEqual(ack)
    expect((await subir(m, 'SPLIT_ORDER', pedido)).status).toBe('ACKED') // el mismo toque, en otra operación
    expect(await cuentasDe(m)).toBe(2)
    const { newOrderId: nueva } = await prisma.separacionDeCuenta.findFirstOrThrow({ where: { sourceOrderId: m.orderId } })
    expect([await total(m.orderId), await total(nueva)]).toEqual([122, cafe])
    expect(Object.keys(await deProducto(nueva))).toEqual(['Café'])

    const regreso = { orderId: m.orderId, sourceLocalOrderId: llave, porCuenta: true, deshacerSeparacion: true }
    const vuelta = await subir(m, 'MERGE_ORDERS', regreso, deshacerId)
    expect(vuelta.status).toBe('ACKED')
    expect(await subir(m, 'MERGE_ORDERS', regreso, deshacerId)).toEqual(vuelta)
    expect(await foto(m.orderId)).toEqual(antes)
  })

  it.each([
    ['20 %', {}, 130],
    ['$10 menos', { monto: true }, 170],
  ])('con %s, dividir por puesto y repetir: cada puesto con su descuento, una vez', async (_forma, o, seQueda) => {
    const m = await laMesa(o)
    const [id, puestoDos] = [randomUUID(), randomUUID()]
    const pedido = { orderId: m.orderId, seatLocalOrderIds: { '2': puestoDos } }
    const ack = await subir(m, 'SPLIT_BY_SEAT', pedido, id)
    expect(ack).toMatchObject({ status: 'ACKED', result: { created: [{ seat: 2, localOrderId: puestoDos }] } })
    expect(await subir(m, 'SPLIT_BY_SEAT', pedido, id)).toEqual(ack)
    expect(await subir(m, 'SPLIT_BY_SEAT', pedido)).toMatchObject({ status: 'ACKED', result: { created: [] } })
    expect(await cuentasDe(m)).toBe(2)
    const { orderId: nueva } = (ack.result as { created: Array<{ orderId: string }> }).created[0]
    expect([await total(m.orderId), await total(nueva)]).toEqual([seQueda, 72])
    expect([Object.keys(await deProducto(m.orderId)), Object.keys(await deProducto(nueva))]).toEqual([['Café'], ['Postre']])
  })

  it('juntar dos mesas y repetir: una vez', async () => {
    const m = await laMesa()
    const otra = await otraMesa(m)
    const id = randomUUID()
    const pedido = { orderId: m.orderId, sourceOrderId: otra.orderId, porCuenta: true }
    const ack = await subir(m, 'MERGE_ORDERS', pedido, id)
    expect(ack.status).toBe('ACKED')
    expect(await subir(m, 'MERGE_ORDERS', pedido, id)).toEqual(ack)
    expect(await total(m.orderId)).toBe(404)
    expect(await filas(m.orderId)).toHaveLength(4)
  })

  it('con una cortesía de cuenta, las tres se rechazan con el texto de hoy', async () => {
    const m = await laMesa({
      mas: orderId => ({ ...filaDeDescuentoDeCuenta({ orderId, montoPesos: 5, appliedById: null }), type: 'COMP', isComp: true }),
    })
    const otra = await otraMesa(m)
    for (const [type, payload, message] of [
      ['SPLIT_ORDER', { orderId: m.orderId, itemRefs: [{ id: m.cafe }], newLocalOrderId: randomUUID() }, QUITA_PARA_SEPARAR],
      ['SPLIT_BY_SEAT', { orderId: m.orderId }, QUITA_PARA_DIVIDIR],
      ['MERGE_ORDERS', { orderId: otra.orderId, sourceOrderId: m.orderId, porCuenta: true }, QUITA_PARA_JUNTAR],
    ] as const) {
      expect(await subir(m, type, payload as SyncIntentInput['payload'])).toMatchObject({ status: 'REJECTED', message })
    }
  })
})

describe('Cambiar de clienta', () => {
  const clienta = async (venueId: string, firstName: string) =>
    (await prisma.customer.create({ data: { venueId, firstName, loyaltyPoints: 5000 }, select: { id: true } })).id

  it('el automático del producto se queda, aunque ese descuento ya tenga cupón y sea de la que sale; su cupón y sus puntos se van', async () => {
    const m = await laMesa()
    const [ana, beto] = [await clienta(m.venueId, 'Ana'), await clienta(m.venueId, 'Beto')]
    await prisma.order.update({ where: { id: m.orderId }, data: { customerId: ana } })
    await prisma.loyaltyConfig.create({ data: { venueId: m.venueId, active: true, redemptionRate: 0.01, minPointsRedeem: 100 } })
    // El cupón nace DESPUÉS de que la caja puso el descuento, y se le asigna a Ana.
    const conCuponDeAna = async (discountId: string) => {
      await prisma.couponCode.create({ data: { discountId, code: `ANA-${randomUUID()}`, active: true } })
      await prisma.customerDiscount.create({ data: { discountId, customerId: ana, active: true } })
    }
    await conCuponDeAna(m.tardes)
    const { id: suCupon } = await prisma.discount.create({
      data: { venueId: m.venueId, name: 'Cliente frecuente', type: 'PERCENTAGE', value: 10, scope: 'ORDER', isStackable: true },
      select: { id: true },
    })
    await conCuponDeAna(suCupon)
    await applyOrderDiscount(m.venueId, m.orderId, suCupon, m.staffId)
    await redeemPointsToOrder(m.venueId, m.orderId, ana, 1000, m.staffId)
    expect(await filas(m.orderId)).toHaveLength(4)

    await updateOrderDetails(m.venueId, m.orderId, { customerId: beto })

    expect(Object.keys(await deProducto(m.orderId)).sort()).toEqual(['Café', 'Postre'])
    expect(await filas(m.orderId)).toHaveLength(2)
    expect(await total(m.orderId)).toBe(202)
    expect((await prisma.customer.findUniqueOrThrow({ where: { id: ana } })).loyaltyPoints).toBe(5000)
  })

  it('y con un abono, el automático ya no impide cambiarla', async () => {
    const m = await laMesa()
    const [ana, beto] = [await clienta(m.venueId, 'Ana'), await clienta(m.venueId, 'Beto')]
    await prisma.order.update({ where: { id: m.orderId }, data: { customerId: ana } })
    await prisma.couponCode.create({ data: { discountId: m.tardes, code: `ANA-${randomUUID()}`, active: true } })
    await prisma.customerDiscount.create({ data: { discountId: m.tardes, customerId: ana, active: true } })
    await prisma.payment.create({
      data: {
        venueId: m.venueId,
        orderId: m.orderId,
        amount: 20,
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 20,
        method: 'CASH',
        status: 'COMPLETED',
      },
    })
    await updateOrderDetails(m.venueId, m.orderId, { customerId: beto })
    expect((await prisma.order.findUniqueOrThrow({ where: { id: m.orderId } })).customerId).toBe(beto)
    expect(await filas(m.orderId)).toHaveLength(2)
  })
})
