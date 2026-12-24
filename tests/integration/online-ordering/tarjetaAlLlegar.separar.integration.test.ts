/**
 * Integración (base REAL desechable) — hz:be9ff982:D1 con «Separar cuenta» (hz:14c40593:D4): un pedido pagado con tarjeta que todavía no
 * llega no se separa, no se junta, no se «deshace» ni recibe productos desde una caja, por ninguno de los caminos que lo escriben. El POS, la
 * TPV y el MCP llaman a estos servicios; la unión con recibo es la de las rutas de «Fusionar cuentas», y la cola sin red entra por
 * `processIntents`. Uno de salida de clase también es un folio y contesta lo mismo; una mesa normal sigue como siempre.
 */
import { randomUUID } from 'node:crypto'
import prisma from '@/utils/prismaClient'
import { mergeOrders, splitOrderBySeat, splitOrderItems, updateOrderDetails } from '@/services/mobile/order.mobile.service'
import { processIntents, type SyncIntentInput } from '@/services/mobile/sync.mobile.service'
import { unirCuentasConRecibo } from '@/services/mobile/unirCuentas.mobile.service'
import { moduleService } from '@/services/modules/module.service'
import { addItemsToOrder, addSerializedItemToOrder } from '@/services/tpv/order.tpv.service'
import { borrarLasMesas, delCatalogo, dinero, linea, mesa4, separarRefrescoYPozole, tercera } from '@tests/__helpers__/mesaSeparada'
import { comercioDePrueba, pagadoEnEspera } from './alLlegar.mundo'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: jest.fn(() => null) } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({ notifyCustomerPassUpdated: jest.fn() }))
jest.setTimeout(120_000)

const NO_SE_JUNTA = 'ONLINE_ORDER_FOLIO_NO_SE_JUNTA'
const POR_COBRAR = 'ONLINE_ORDER_PAID_BY_CARD'
const APARATO = randomUUID()

type Mesa = Awaited<ReturnType<typeof mesa4>>
/** `cuenta` es la que se prueba (con sus renglones) y `otra`, una cuenta abierta normal de la misma mesa. */
type Caso = { m: Mesa; cuenta: string; renglones: string[]; otra: string }

const comercios: Array<Awaited<ReturnType<typeof comercioDePrueba>> & { venueId: string }> = []

/** La Mesa 4 sin cupón, con sus asientos, en un negocio sin candados de plan. */
async function mesa(): Promise<Caso> {
  const m = await mesa4({ conCupon: false })
  await prisma.venue.update({ where: { id: m.venueId }, data: { status: 'TRIAL' } })
  await prisma.orderItem.update({ where: { id: m.tacos }, data: { seat: 1 } })
  await prisma.orderItem.updateMany({ where: { id: { in: [m.refresco, m.pozole] } }, data: { seat: 2 } })
  return { m, cuenta: m.orderId, renglones: [m.refresco], otra: (await tercera(m, 20)).id }
}

/** La misma mesa con 2 comensales, sin el servicio «desde 6»: con cobro por servicio no se divide por asiento (hz:bbceb700:D9). */
async function mesaSinServicio(): Promise<Caso> {
  const c = await mesa()
  await updateOrderDetails(c.m.venueId, c.cuenta, { covers: 2 })
  return c
}

/** Un pedido con tarjeta que espera a que ella llegue (como lo deje `o`), en el negocio de una mesa normal. */
async function enEspera(o: Parameters<typeof pagadoEnEspera>[2] = {}): Promise<Caso> {
  const { m, otra } = await mesa()
  const comercio = await comercioDePrueba(m.venueId, `ITEST_SEPARAR_${randomUUID()}`)
  comercios.push({ ...comercio, venueId: m.venueId })
  const productoP = await delCatalogo(m.venueId, m.tacos, 'Flautas', 100)
  const { orderId } = await pagadoEnEspera({ venueId: m.venueId, productoP }, comercio.comercioId, o)
  const renglones = await prisma.orderItem.findMany({ where: { orderId }, select: { id: true }, take: 5 })
  return { m, cuenta: orderId, renglones: renglones.map(r => r.id), otra }
}

/** 'OK' o el código con que se rechazó, venga por excepción, por el recibo o por la cola. */
const desenlace = (p: Promise<unknown>) =>
  p.then(
    r => (typeof r === 'string' ? r : 'OK'),
    (e: { code?: string; message: string }) => e.code ?? e.message,
  )
const porLaCola = async ({ m }: Caso, type: SyncIntentInput['type'], payload: Record<string, unknown>) => {
  const [ack] = await processIntents({
    venueId: m.venueId,
    staffId: m.staffId,
    deviceId: APARATO,
    intents: [{ id: randomUUID(), type, payload }],
    authorizeIntent: () => true,
  })
  return ack.status === 'ACKED' ? 'OK' : `${ack.status} ${ack.errorCode}`
}
const conRecibo = async ({ m }: Caso, orderId: string, sourceOrderId: string) => {
  const { reply } = await unirCuentasConRecibo({
    venueId: m.venueId,
    orderId,
    sourceOrderId,
    staffId: m.staffId,
    unir: { porCuenta: true },
    operation: { version: 1, id: randomUUID(), deviceId: APARATO },
  })
  if (reply.kind !== 'TERMINAL') return reply.code
  return reply.envelope.outcome === 'APPLIED' ? 'OK' : reply.envelope.rejection.code
}
const agrega = async ({ m, cuenta }: Caso, ronda: boolean) =>
  addItemsToOrder(m.venueId, cuenta, [linea('Cerveza', 50)], (await dinero(cuenta)).version, ronda)

/** Un artículo con número de serie, desde la terminal de un negocio con el inventario serializado prendido. */
const agregaConSerie = async ({ m, cuenta }: Caso) => {
  const prendido = jest.spyOn(moduleService, 'isModuleEnabled').mockResolvedValue(true)
  try {
    const { id: categoryId } = await prisma.itemCategory.create({ data: { venueId: m.venueId, name: 'Con serie' }, select: { id: true } })
    const articulo = { serialNumber: randomUUID(), categoryId, price: 50 }
    return await addSerializedItemToOrder(m.venueId, cuenta, articulo, (await dinero(cuenta)).version, m.staffId)
  } finally {
    prendido.mockRestore()
  }
}
/** Una ronda que sólo trae un combo de un producto. */
const rondaConCombo = async (c: Caso) => {
  const { venueId } = c.m
  const slug = randomUUID()
  const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: 'Combos', slug }, select: { id: true } })
  const { id: productId } = await prisma.product.create({
    data: { venueId, categoryId, name: 'Plato', sku: slug, price: 100 },
    select: { id: true },
  })
  const { id: promotionId, groups } = await prisma.promotion.create({
    data: {
      venueId,
      name: 'Combo',
      type: 'BUNDLE',
      pricingMode: 'FIXED_TOTAL',
      priceCents: 9000,
      status: 'PUBLISHED',
      daysOfWeek: [],
      groups: { create: [{ name: 'Plato', displayOrder: 0, options: { create: [{ productId }] } }] },
    },
    select: { id: true, groups: { select: { id: true, options: { select: { id: true } } } } },
  })
  const selections = groups.map(g => ({ groupId: g.id, optionId: g.options[0].id }))
  const promotionRef = { promotionId, promotionInstanceId: randomUUID(), selections }
  return porLaCola(c, 'ADD_ITEMS', { orderId: c.cuenta, items: [{ promotionRef }] })
}

const PAGADA = 'Cannot add items to a paid order'
/** `normal`: la mesa con la que ese camino sí entra; sin ella, la Mesa 4 de siempre. */
const CAMINOS: Array<[nombre: string, corre: (c: Caso) => Promise<unknown>, rechazo: string, normal?: () => Promise<Caso>]> = [
  ['separar por producto', c => splitOrderItems(c.m.venueId, c.cuenta, c.renglones, c.m.staffId), NO_SE_JUNTA],
  [
    'separar por producto con la llave de la app',
    c => splitOrderItems(c.m.venueId, c.cuenta, c.renglones, c.m.staffId, { newLocalOrderId: randomUUID() }),
    NO_SE_JUNTA,
  ],
  ['separar por asiento', c => splitOrderBySeat(c.m.venueId, c.cuenta, c.m.staffId), NO_SE_JUNTA, mesaSinServicio],
  ['juntar otra cuenta en ésta', c => mergeOrders(c.m.venueId, c.cuenta, c.otra, c.m.staffId), NO_SE_JUNTA],
  ['juntar ésta en otra cuenta', c => mergeOrders(c.m.venueId, c.otra, c.cuenta, c.m.staffId), NO_SE_JUNTA],
  ['juntar otra en ésta, con recibo', c => conRecibo(c, c.cuenta, c.otra), NO_SE_JUNTA],
  ['juntar ésta en otra, con recibo', c => conRecibo(c, c.otra, c.cuenta), NO_SE_JUNTA],
  [
    'la cola: separar por producto',
    c => porLaCola(c, 'SPLIT_ORDER', { orderId: c.cuenta, itemRefs: c.renglones.map(id => ({ id })), newLocalOrderId: randomUUID() }),
    `REJECTED ${NO_SE_JUNTA}`,
  ],
  ['la cola: separar por asiento', c => porLaCola(c, 'SPLIT_BY_SEAT', { orderId: c.cuenta }), `REJECTED ${NO_SE_JUNTA}`, mesaSinServicio],
  [
    'la cola: juntar otra en ésta',
    c => porLaCola(c, 'MERGE_ORDERS', { orderId: c.cuenta, sourceOrderId: c.otra, porCuenta: true }),
    `REJECTED ${NO_SE_JUNTA}`,
  ],
  [
    'la cola: juntar ésta en otra',
    c => porLaCola(c, 'MERGE_ORDERS', { orderId: c.otra, sourceOrderId: c.cuenta, porCuenta: true }),
    `REJECTED ${NO_SE_JUNTA}`,
  ],
  ['agregar una ronda', c => agrega(c, true), PAGADA],
  ['agregar desde el carrito de la terminal', c => agrega(c, false), PAGADA],
  ['agregar un artículo con número de serie desde la terminal', agregaConSerie, PAGADA],
  [
    'la cola: agregar una ronda',
    c => porLaCola(c, 'ADD_ITEMS', { orderId: c.cuenta, items: [linea('Cerveza', 50)] }),
    'REJECTED BUSINESS_RULE',
  ],
  ['la cola: agregar una ronda con un combo', rondaConCombo, 'REJECTED BUSINESS_RULE'],
]

/** Todo lo que separar, juntar o agregar podría mover en el negocio. */
const foto = async (venueId: string) => ({
  cuentas: await prisma.order.findMany({
    where: { venueId },
    include: { items: true, onlineOrder: true },
    orderBy: { id: 'asc' },
    take: 20,
  }),
  separaciones: await prisma.separacionDeCuenta.count({ where: { venueId } }),
  vales: await prisma.inventoryPosting.count({ where: { venueId } }),
  cobros: await prisma.payment.findMany({ where: { venueId }, orderBy: { id: 'asc' }, take: 20 }),
  descuentos: await prisma.orderDiscount.findMany({ where: { order: { venueId } }, orderBy: { id: 'asc' }, take: 20 }),
  comandas: await prisma.kdsOrder.findMany({ where: { venueId }, include: { items: true }, orderBy: { id: 'asc' }, take: 20 }),
})

afterAll(async () => {
  for (const { venueId, comercioId, proveedorId } of comercios) {
    await prisma.onlineOrderCharge.deleteMany({ where: { venueId } })
    await prisma.onlineOrder.deleteMany({ where: { venueId } })
    await prisma.ecommerceMerchant.deleteMany({ where: { id: comercioId } })
    await prisma.paymentProvider.deleteMany({ where: { id: proveedorId } })
  }
  await borrarLasMesas()
})

describe.each(CAMINOS)('hz:be9ff982:D1 · %s (integration, real DB)', (_nombre, corre, rechazo, normal = mesa) => {
  it.each([
    ['pagado con tarjeta que no ha llegado', {}, rechazo],
    // La cuenta todavía no está pagada ni cerrada: aquí sólo la protege la guarda de la tarjeta.
    [
      'con tarjeta que el banco todavía confirma',
      { cargo: 'CAPTURING' },
      rechazo.startsWith('REJECTED') ? `REJECTED ${POR_COBRAR}` : POR_COBRAR,
    ],
    ['de salida que espera su hora', { pedido: { salidaDeReservaId: 'reserva-itest', paymentMode: 'PAY_AT_PICKUP' } }, rechazo],
  ] as const)('un pedido %s: se rechaza y nada cambia', async (_caso, pedido, esperado) => {
    const c = await enEspera(pedido)
    const antes = await foto(c.m.venueId)
    expect(await desenlace(corre(c))).toBe(esperado)
    expect(await foto(c.m.venueId)).toEqual(antes)
  })

  it('una mesa normal: entra, como siempre', async () => {
    expect(await desenlace(corre(await normal()))).toBe('OK')
  })
})

describe('hz:be9ff982:D1 · «Deshacer separación» (integration, real DB)', () => {
  const deshacer = (c: Caso, original: string, separada: string) =>
    desenlace(mergeOrders(c.m.venueId, original, separada, c.m.staffId, { porCuenta: true, deshacerSeparacion: true }))

  it('un pedido que no ha llegado no es pareja de nadie, en ninguno de los dos sentidos; una separación de verdad sí se deshace', async () => {
    const c = await enEspera()
    const antes = await foto(c.m.venueId)
    expect(await deshacer(c, c.cuenta, c.otra)).toBe('SEPARACION_NO_ES_ESTA_PAREJA')
    expect(await deshacer(c, c.otra, c.cuenta)).toBe('SEPARACION_NO_ES_ESTA_PAREJA')
    expect(await foto(c.m.venueId)).toEqual(antes)
    expect(await deshacer(c, c.m.orderId, await separarRefrescoYPozole(c.m))).toBe('OK')
  })
})
