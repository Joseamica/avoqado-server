/**
 * Permisos 4e-5 (hz:1c2e2347:D7) · DINERO, contra PostgreSQL real: «Cortesía en la cuenta» dada sin internet (`COMP_ORDER`) por quien tiene
 * el permiso. Sube horas después con los renglones que veía la tableta (`baseItemIds`, cada uno por su id o por la llave con que lo envió sin
 * red) y regala sólo ésos: lo que otra caja agregó mientras tanto se cobra. Si ya había entrado y sólo se perdió la respuesta, es un hecho
 * (ACKED) y no escribe nada; si no se puede probar, queda por revisar. Si separaron la cuenta y algo de la lista se debe o ya se pagó en la otra,
 * tampoco escribe: no se regala sólo una parte, como la cortesía del catálogo. Una app sin la lista regala todo, como siempre.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { compWholeOrder } from '@/services/mobile/comp-item.mobile.service'
import { compItems as cortesiaEnLaTpv } from '@/controllers/tpv/order.tpv.controller'
import { removeDiscountFromOrder } from '@/services/dashboard/discountEngine.service'
import { cancelOrder, mergeOrders, removeOrderDiscount, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { processIntents, TOPE_BASE_DE_LA_COLA } from '@/services/mobile/sync.mobile.service'
import { voidOrderItem } from '@/services/mobile/void-item.mobile.service'
import { CORTESIA_EN_OTRA_CUENTA } from '@/services/shared/llaveDelDescuentoDeMesa'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))
// La bitácora de verdad: sin la lista, la fila de separar es la que dice si la cuenta se separó.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))

const database = new URL(process.env.TEST_DATABASE_URL ?? '')
if (!['localhost', '127.0.0.1'].includes(database.hostname) || !/^\/avoqado_[a-z0-9]+_test_/.test(database.pathname)) {
  throw new Error('This suite requires an explicitly selected isolated local test database.')
}

const MOTIVO = 'Se equivocó la cocina'
const YA_NO_ESTAN = 'Los productos de la cortesía ya no están en la cuenta'
const PRECIOS = { tacos: 100, agua: 50, postre: 90, salsa: 0 }
type Platillo = keyof typeof PRECIOS

const nombre = `cortesia-cuenta-${randomUUID()}`
const productos = {} as Record<Platillo, string>
let venueId: string | undefined
let staffId: string

beforeAll(async () => {
  await prisma.organization.create({ data: { id: nombre, name: nombre, email: `${nombre}@test.example`, phone: '5500000000' } })
  // De prueba (TRIAL): sin candados de plan.
  venueId = (await prisma.venue.create({ data: { organizationId: nombre, name: nombre, slug: nombre, status: 'TRIAL' } })).id
  staffId = (await prisma.staff.create({ data: { email: `${nombre}@staff.test`, firstName: 'Gerente', lastName: 'Prueba' } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'MANAGER' } })
  const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: 'Carta', slug: 'carta' } })
  for (const [name, price] of Object.entries(PRECIOS)) {
    productos[name as Platillo] = (await prisma.product.create({ data: { venueId, categoryId, name, sku: name, price } })).id
  }
})

afterAll(async () => {
  if (!venueId) return
  const deAqui = { where: { venueId } }
  await prisma.separacionDeCuenta.deleteMany(deAqui)
  await prisma.posSyncIntent.deleteMany(deAqui)
  await prisma.activityLog.deleteMany(deAqui)
  await prisma.payment.deleteMany(deAqui)
  await prisma.order.deleteMany(deAqui)
  await prisma.table.deleteMany(deAqui)
  await prisma.discount.deleteMany(deAqui)
  await prisma.creditPack.deleteMany(deAqui)
  await prisma.product.deleteMany(deAqui)
  await prisma.menuCategory.deleteMany(deAqui)
  await prisma.staffVenue.deleteMany(deAqui)
  await prisma.staff.deleteMany({ where: { id: staffId } })
  await prisma.idempotencyRequest.deleteMany({ where: { organizationId: nombre } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: nombre } })
})

/** Una operación de la cola, con su aparato. */
const subir = async (
  type: 'ADD_ITEMS' | 'COMP_ORDER' | 'APPLY_DISCOUNT' | 'PAY_CASH',
  payload: Record<string, unknown>,
  id: string = randomUUID(),
  { deviceId = randomUUID(), de, puede = true }: { deviceId?: string; de?: string; puede?: boolean } = {},
) => {
  const [ack] = await processIntents({
    venueId: venueId!,
    staffId,
    deviceId,
    authorizeIntent: () => puede,
    intents: [{ id, type, payload, ...(de ? { staffId: de } : {}) }],
  })
  return ack
}

/** Una cuenta de mesa con esos platillos. `id` es el del SERVIDOR; `llave`, con la que lo envió la tableta sin red. */
async function mesaCon(...platillos: Platillo[]) {
  const mesa = await prisma.table.create({ data: { venueId: venueId!, number: randomUUID(), capacity: 4, qrCode: randomUUID() } })
  const { id: orderId } = await prisma.order.create({
    data: { venueId: venueId!, orderNumber: randomUUID(), tableId: mesa.id, subtotal: 0, taxAmount: 0, total: 0 },
  })
  await prisma.table.update({ where: { id: mesa.id }, data: { currentOrderId: orderId, status: 'OCCUPIED' } })
  return { orderId, renglones: await agregar(orderId, ...platillos) }
}

async function agregar(orderId: string, ...platillos: Platillo[]) {
  const ronda = randomUUID()
  const items = platillos.map(p => ({ productId: productos[p], quantity: 1, unitPrice: PRECIOS[p] * 100 }))
  expect(await subir('ADD_ITEMS', { orderId, items }, ronda)).toMatchObject({ status: 'ACKED' })
  const filas = await prisma.orderItem.findMany({ where: { orderId }, select: { id: true, externalId: true } })
  return platillos.map((_, i) => {
    const llave = `sync:${ronda}:${i}`
    return { llave, id: filas.find(f => f.externalId === llave)!.id }
  })
}

/** El `POST` de la cortesía, cuya respuesta «se pierde». */
const porSuRuta = (orderId: string, reason = MOTIVO) => compWholeOrder({ venueId: venueId!, orderId, reason, staffId })
const encolada = (orderId: string, baseItemIds?: unknown) => subir('COMP_ORDER', { orderId, reason: MOTIVO, baseItemIds })
const quitar = (orderId: string, itemId: string) =>
  voidOrderItem({ venueId: venueId!, orderId, itemId, reason: 'Se equivocó', actorId: staffId })

/** Separa ese renglón a otra cuenta y espera su bitácora, que se escribe después de contestar. */
async function separar(orderId: string, itemId: string) {
  const { created } = await splitOrderItems(venueId!, orderId, [itemId], staffId, { newLocalOrderId: randomUUID() })
  for (let i = 0; i < 100; i++) {
    if (await prisma.activityLog.count({ where: { venueId, entityId: orderId, action: 'ORDER_SPLIT' } })) return created.id
    await new Promise(r => setTimeout(r, 50))
  }
  throw new Error('la separación no dejó su bitácora')
}

/** La cuenta con todo lo suyo: si sale igual que antes, no se escribió nada. */
const foto = (orderId: string) =>
  prisma.order.findUnique({
    where: { id: orderId },
    include: { items: { orderBy: { id: 'asc' } }, orderDiscounts: { orderBy: { id: 'asc' } } },
  })
const cobra = async (orderId: string) => Number((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).total)
const regalados = async (orderId: string) =>
  (await prisma.orderItem.findMany({ where: { orderId, isCortesia: true }, select: { id: true } })).map(r => r.id).sort()

describe('«Cortesía en la cuenta» sin internet · regala sólo lo que vio la caja', () => {
  it('COMP_ORDER con baseItemIds: regala ésos (por id o por externalId) y lo que otra caja agregó en medio se cobra', async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    const [tacos, agua] = renglones
    await agregar(orderId, 'postre')

    expect(await encolada(orderId, [tacos.id, agua.llave])).toMatchObject({ status: 'ACKED', result: { orderId } })

    expect(await regalados(orderId)).toEqual([tacos.id, agua.id].sort())
    expect(await cobra(orderId)).toBe(90)
  })

  it('la cortesía ya había entrado, otra caja agregó $90 y la cola la repite: ACKED, nada se escribe y los $90 se cobran', async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    const [tacos, agua] = renglones
    await porSuRuta(orderId)
    await agregar(orderId, 'postre')
    const antes = await foto(orderId)

    const ack = await encolada(orderId, [tacos.id, agua.llave])

    expect(ack).toEqual({ id: ack.id, status: 'ACKED', result: { orderId, version: expect.any(Number) } })
    expect(await foto(orderId)).toEqual(antes)
    expect(await cobra(orderId)).toBe(90)
  })

  /** Por revisar, sin código nuevo; ni la cuenta ni la que se separó de ella se mueven. */
  const quedaPorRevisar = async (orderId: string, lista: string[], message = YA_NO_ESTAN, otra = orderId) => {
    const antes = [await foto(orderId), await foto(otra)]
    expect(await encolada(orderId, lista)).toMatchObject({ status: 'REJECTED', errorCode: 'BUSINESS_RULE', message })
    expect([await foto(orderId), await foto(otra)]).toEqual(antes)
  }

  it('con la lista y todo ya de cortesía por OTRO motivo: REJECTED, a la vista', async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    await porSuRuta(orderId, 'Cumpleaños')
    await quedaPorRevisar(
      orderId,
      renglones.map(r => r.id),
    )
  })

  it('al separar se llevaron un renglón de la lista: REJECTED, a la vista, y ese renglón se sigue cobrando en la otra cuenta', async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    const [tacos, agua] = renglones
    const otra = await separar(orderId, agua.id)
    await porSuRuta(orderId) // por el mismo motivo, pero ya sin el agua
    await quedaPorRevisar(orderId, [tacos.id, agua.llave], CORTESIA_EN_OTRA_CUENTA, otra)
    expect([await regalados(otra), await cobra(otra)]).toEqual([[], 50])
  })

  it('🔴 los tacos por regalar y el agua ya en otra cuenta: REJECTED, no se regala sólo una parte', async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    const [tacos, agua] = renglones
    const otra = await separar(orderId, agua.id)
    await quedaPorRevisar(orderId, [tacos.id, agua.llave], CORTESIA_EN_OTRA_CUENTA, otra)
    expect([await cobra(orderId), await cobra(otra)]).toEqual([100, 50])
  })

  it('el agua ya se pagó en efectivo en la otra cuenta: REJECTED, tampoco se regala sólo una parte', async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    const [tacos, agua] = renglones
    const otra = await separar(orderId, agua.id)
    expect(await subir('PAY_CASH', { orderId: otra, amountCents: 5_000 })).toMatchObject({ status: 'ACKED' })
    expect(await foto(otra)).toMatchObject({ paymentStatus: 'PAID' })
    await quedaPorRevisar(orderId, [tacos.id, agua.llave], CORTESIA_EN_OTRA_CUENTA, otra)
    expect([await regalados(orderId), await cobra(orderId)]).toEqual([[], 100])
  })

  it('la cortesía ya había entrado y después separaron un renglón ya regalado: ACKED, nada se escribe', async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    const [tacos, agua] = renglones
    await porSuRuta(orderId)
    const otra = await separar(orderId, agua.id)
    const antes = [await foto(orderId), await foto(otra)]

    expect(await encolada(orderId, [tacos.id, agua.llave])).toMatchObject({ status: 'ACKED' })

    expect([await foto(orderId), await foto(otra)]).toEqual(antes)
    expect([await regalados(otra), await cobra(otra)]).toEqual([[agua.id], 0])
  })

  it('separaron el agua y deshicieron la separación antes de que subiera la cortesía: se regala todo', async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    const [tacos, agua] = renglones
    const otra = await separar(orderId, agua.id)
    await mergeOrders(venueId!, orderId, otra, staffId, { porCuenta: true, deshacerSeparacion: true })

    expect(await encolada(orderId, [tacos.id, agua.llave])).toMatchObject({ status: 'ACKED' })

    expect([await regalados(orderId), await cobra(orderId)]).toEqual([[tacos.id, agua.id].sort(), 0])
  })

  it.each<[string, Platillo, (otra: string, itemId: string) => Promise<unknown>]>([
    ['esa cuenta ya se canceló', 'agua', otra => cancelOrder(venueId!, otra, 'Se fueron', staffId)],
    [
      'es un paquete de clases',
      'agua',
      async (_otra, itemId) => {
        const { id: creditPackId } = await prisma.creditPack.create({ data: { venueId: venueId!, name: 'Diez clases', price: 50 } })
        await prisma.orderItem.update({ where: { id: itemId }, data: { creditPackId } })
      },
    ],
    ['vale $0', 'salsa', async () => undefined],
  ])('lo que pasó a otra cuenta no frena si ahí no se debe: %s', async (_caso, platillo, prepara) => {
    const { orderId, renglones } = await mesaCon('tacos', platillo)
    const [tacos, aparte] = renglones
    const otra = await separar(orderId, aparte.id)
    await prepara(otra, aparte.id)
    const antes = await foto(otra)

    expect(await encolada(orderId, [tacos.id, aparte.llave])).toMatchObject({ status: 'ACKED' })

    expect([await regalados(orderId), await cobra(orderId)]).toEqual([[tacos.id], 0])
    expect(await foto(otra)).toEqual(antes)
  })

  it('la cuenta se había separado antes y todos los de la lista siguen aquí, ya de cortesía por este motivo: ACKED', async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua', 'postre')
    const [tacos, agua, postre] = renglones
    const otra = await separar(orderId, postre.id)
    await porSuRuta(orderId)
    const antes = await foto(orderId)

    expect(await encolada(orderId, [tacos.id, agua.llave])).toMatchObject({ status: 'ACKED' })

    expect(await foto(orderId)).toEqual(antes)
    expect(await cobra(otra)).toBe(90)
  })

  it('se separó y se deshizo la separación, y la cortesía ya había entrado: ACKED', async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    const lista = renglones.map(r => r.id)
    const otra = await separar(orderId, lista[1])
    await mergeOrders(venueId!, orderId, otra, staffId, { porCuenta: true, deshacerSeparacion: true })
    await porSuRuta(orderId)
    const antes = await foto(orderId)

    expect(await encolada(orderId, lista)).toMatchObject({ status: 'ACKED' })

    expect(await foto(orderId)).toEqual(antes)
    expect(await regalados(orderId)).toEqual([...lista].sort())
  })

  it('quitaron los productos de la lista: REJECTED, aunque a otro le hayan dado cortesía por el mismo motivo', async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    const lista = renglones.map(r => r.id)
    const [postre] = await agregar(orderId, 'postre')
    for (const id of lista) await quitar(orderId, id)
    await porSuRuta(orderId)
    await agregar(orderId, 'postre')
    await quedaPorRevisar(orderId, lista)
    expect(await regalados(orderId)).toEqual([postre.id])
    expect(await cobra(orderId)).toBe(90)
  })

  it('sin baseItemIds (apps viejas y la TPV): regala todo, como hoy', async () => {
    const { orderId } = await mesaCon('tacos', 'agua')
    await agregar(orderId, 'postre')

    expect(await encolada(orderId)).toMatchObject({ status: 'ACKED' })
    expect([(await regalados(orderId)).length, await cobra(orderId)]).toEqual([3, 0])

    // Repetida: ya entró. Con otro motivo o tras separar, el rechazo y el texto de siempre.
    const antes = await foto(orderId)
    expect(await encolada(orderId)).toMatchObject({ status: 'ACKED' })
    expect(await foto(orderId)).toEqual(antes)
    await separar(orderId, (await regalados(orderId))[0])
    expect(await encolada(orderId)).toMatchObject({
      status: 'REJECTED',
      message: 'La cuenta no tiene productos por dar de cortesía',
    })
  })

  it('lista vacía: no regala nada', async () => {
    const { orderId } = await mesaCon('tacos')
    await quedaPorRevisar(orderId, [])
    expect(await cobra(orderId)).toBe(100)
  })

  it.each([
    ['no es lista', 'r-1'],
    ['un renglón vacío', ['r-1', ' ']],
    ['de más de 500', Array.from({ length: TOPE_BASE_DE_LA_COLA + 1 }, (_, i) => `r-${i}`)],
  ])('baseItemIds mal formado o de más de 500: REJECTED (%s)', async (_caso, baseItemIds) => {
    const { orderId } = await mesaCon('tacos')
    const antes = await foto(orderId)
    expect(await encolada(orderId, baseItemIds)).toMatchObject({ status: 'REJECTED', errorCode: 'INVALID_PAYLOAD' })
    expect(await foto(orderId)).toEqual(antes)
  })

  it('el descuento «Cortesía» del catálogo por la cola: mismos resultados que en develop', async () => {
    const { id: discountId } = await prisma.discount.create({
      data: { venueId: venueId!, name: 'Cortesía de la casa', type: 'COMP', value: 100, scope: 'ORDER' },
    })
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    const [tacos, agua] = renglones
    await agregar(orderId, 'postre')
    const payload = { orderId, discountId, baseItemIds: [tacos.id, agua.llave] }

    expect(await subir('APPLY_DISCOUNT', payload)).toMatchObject({ status: 'ACKED' })
    expect([await regalados(orderId), await cobra(orderId)]).toEqual([[tacos.id, agua.id].sort(), 90])

    // Otro toque con lo mismo: ya no queda nada de lo que veía, y no escribe.
    const antes = await foto(orderId)
    expect(await subir('APPLY_DISCOUNT', payload)).toMatchObject({ status: 'ACKED' })
    expect(await foto(orderId)).toEqual(antes)

    // Lo que veía ya no está.
    const otra = await mesaCon('tacos')
    await agregar(otra.orderId, 'postre')
    await quitar(otra.orderId, otra.renglones[0].id)
    const sinElla = await foto(otra.orderId)
    expect(await subir('APPLY_DISCOUNT', { orderId: otra.orderId, discountId, baseItemIds: [otra.renglones[0].id] })).toMatchObject({
      status: 'REJECTED',
      message: YA_NO_ESTAN,
    })
    expect(await foto(otra.orderId)).toEqual(sinElla)
  })
})

/**
 * 🔴 hz:552def0b:D1 · una cortesía por toque. La TPV manda en su POST la llave con que ese toque iría a la cola: quien llega primero decide y
 * el otro recibe lo mismo. Antes, si se perdía la respuesta y un GERENTE quitaba la cortesía, la cola la volvía a dar.
 */
describe('hz:552def0b:D1 · «Dar de cortesía» a toda la cuenta desde la terminal: una por toque', () => {
  const aparato = randomUUID()

  /** El POST de la terminal, por su controlador. `llave: null` = una terminal de hoy. */
  const post = async (orderId: string, llave: string | null = randomUUID(), itemIds: string[] = []) => {
    let status = 200
    let body: any
    let error: unknown
    const res: any = { status: (c: number) => ((status = c), res), json: (b: unknown) => ((body = b), res) }
    const httpOperation = llave ? { httpOperation: { version: 1, id: llave, deviceId: aparato } } : {}
    const req: any = {
      params: { venueId, orderId },
      authContext: { userId: staffId },
      body: { itemIds, reason: MOTIVO, staffId, ...httpOperation },
    }
    await cortesiaEnLaTpv(req, res, ((e: unknown) => (error = e)) as any)
    return { llave: llave!, status, body, error }
  }
  const cola = (orderId: string, llave: string, vistos: string[], extra: { de?: string; puede?: boolean } = {}) =>
    subir('COMP_ORDER', { orderId, reason: MOTIVO, baseItemIds: vistos }, llave, { deviceId: aparato, ...extra })
  const filaDeCortesia = (orderId: string) =>
    prisma.orderDiscount.findFirstOrThrow({ where: { orderId, isComp: true }, select: { id: true } })
  const recibos = (llave: string) => prisma.posSyncIntent.count({ where: { venueId, idempotencyKey: `http:v1:${llave}` } })
  const cuenta = async () => {
    const { orderId, renglones } = await mesaCon('tacos', 'agua')
    return { orderId, vistos: renglones.map(r => r.id) }
  }
  const quitaElGerente = async (orderId: string) => {
    const { id } = await filaDeCortesia(orderId)
    expect(await removeDiscountFromOrder(orderId, id, staffId, venueId)).toMatchObject({ success: true })
  }

  it.each([
    ['la terminal', quitaElGerente],
    ['el POS', async (orderId: string) => removeOrderDiscount(venueId!, orderId, (await filaDeCortesia(orderId)).id, staffId)],
  ])('🔴 entró, se perdió la respuesta y el GERENTE la quitó en %s ⇒ el reenvío es ACKED y no la revive', async (_, quitarla) => {
    const { orderId, vistos } = await cuenta()
    const { llave, status, error } = await post(orderId)
    expect({ status, error }).toEqual({ status: 200, error: undefined })
    expect(await cobra(orderId)).toBe(0)
    await quitarla(orderId)
    expect(await cobra(orderId)).toBe(150)
    const antes = await foto(orderId)

    expect(await cola(orderId, llave, vistos)).toMatchObject({ status: 'ACKED', result: { orderId } })

    expect(await foto(orderId)).toEqual(antes)
    expect(await recibos(llave)).toBe(1)
    // Otro toque, a propósito, sí la da.
    expect(await cola(orderId, randomUUID(), vistos)).toMatchObject({ status: 'ACKED' })
    expect(await cobra(orderId)).toBe(0)
  })

  it.each([
    ['entró otra persona', { de: 'otra-persona' }],
    ['a quien la dio ya le quitaron el permiso', { puede: false }],
  ])('🔴 ya había entrado y, al volver la red, %s ⇒ ACKED, no «por revisar»', async (_, quien) => {
    const { orderId, vistos } = await cuenta()
    const { llave } = await post(orderId)
    await quitaElGerente(orderId)
    const antes = await foto(orderId)
    expect(await cola(orderId, llave, vistos, quien)).toMatchObject({ status: 'ACKED', result: { orderId } })
    expect(await foto(orderId)).toEqual(antes)
    // Una que nunca entró se sigue rechazando.
    expect(await cola(orderId, randomUUID(), vistos, quien)).toMatchObject({ status: 'REJECTED' })
    expect(await foto(orderId)).toEqual(antes)
  })

  it('🔴 la cola la dio primero, otra caja agregó $90 y llega tarde el POST de ese toque ⇒ los $90 se cobran', async () => {
    const { orderId, vistos } = await cuenta()
    const llave = randomUUID()
    expect(await cola(orderId, llave, vistos)).toMatchObject({ status: 'ACKED' })
    await agregar(orderId, 'postre')
    const antes = await foto(orderId)
    expect(await post(orderId, llave)).toMatchObject({ status: 200, error: undefined })
    expect(await foto(orderId)).toEqual(antes)
    expect(await cobra(orderId)).toBe(90)
  })

  it('🔴 el mismo POST dos veces ⇒ contesta lo mismo, con lo que lee la terminal, una fila y una bitácora', async () => {
    const { orderId } = await cuenta()
    const primero = await post(orderId)
    const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    expect(primero.body).toMatchObject({ success: true, data: { id: orderId, total: 0, version }, message: 'Comped entire order' })
    expect(await post(orderId, primero.llave)).toEqual(primero)
    expect(await prisma.orderDiscount.count({ where: { orderId } })).toBe(1)
    await new Promise(r => setTimeout(r, 300)) // la bitácora se escribe después de contestar
    expect(await prisma.activityLog.count({ where: { venueId, entityId: orderId, action: 'ITEM_COMPED' } })).toBe(1)
  })

  it('🔴 el POST y el reenvío del mismo toque a la vez ⇒ una cortesía y un recibo', async () => {
    const { orderId, vistos } = await cuenta()
    const llave = randomUUID()
    const [p, c] = await Promise.all([post(orderId, llave), cola(orderId, llave, vistos)])
    expect(p).toMatchObject({ status: 200, error: undefined })
    expect(c).toMatchObject({ status: 'ACKED' })
    expect([await cobra(orderId), await recibos(llave)]).toEqual([0, 1])
  })

  it('el «no» se dice con su texto y sin escribir; el reenvío dice lo mismo', async () => {
    const { orderId, vistos } = await cuenta()
    expect(await subir('PAY_CASH', { orderId, amountCents: 5_000 })).toMatchObject({ status: 'ACKED' })
    const antes = await foto(orderId)
    const { llave, status, body } = await post(orderId)
    expect({ status, body }).toMatchObject({ status: 400, body: { success: false, message: expect.any(String) } })
    expect(await cola(orderId, llave, vistos)).toMatchObject({ status: 'REJECTED', message: body.message })
    expect(await foto(orderId)).toEqual(antes)
  })

  it('otra caja ya la había dado por el mismo motivo ⇒ el POST lo dice en español y el reenvío no deja nada «por revisar»', async () => {
    const { orderId, vistos } = await cuenta()
    await porSuRuta(orderId)
    const antes = await foto(orderId)
    const { llave, status, body } = await post(orderId)
    expect({ status, body }).toMatchObject({ status: 400, body: { message: 'La cuenta no tiene productos por dar de cortesía' } })
    expect(await cola(orderId, llave, vistos)).toMatchObject({ status: 'ACKED' })
    expect(await foto(orderId)).toEqual(antes)
  })

  it('una terminal de hoy (sin llave) y un producto suelto siguen igual: la cuenta completa en la respuesta y sin recibo', async () => {
    const recibosAntes = await prisma.posSyncIntent.count({ where: { venueId, type: 'HTTP_OP_V1' } })
    const { orderId, vistos } = await cuenta()
    const suelto = await post(orderId, randomUUID(), [vistos[0]])
    expect(suelto.body).toMatchObject({ success: true, data: { id: orderId, items: expect.any(Array) }, message: 'Comped 1 item(s)' })
    expect(await cobra(orderId)).toBe(50)
    expect((await post(orderId, null)).body).toMatchObject({ success: true, data: { id: orderId, items: expect.any(Array) } })
    expect(await cobra(orderId)).toBe(0)
    expect(await prisma.posSyncIntent.count({ where: { venueId, type: 'HTTP_OP_V1' } })).toBe(recibosAntes)
  })
})
