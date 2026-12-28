/**
 * La comanda y cada pieza guardan su hora cuando pasa (hz:nube0000:na45839e). Postgres de verdad y los servicios de verdad: la cola, el
 * cobro, el armado, las marcas y el relleno de lo que ya existía. El reloj es el de ahora: cada toque se dice «hace N minutos».
 */
import { readFileSync } from 'fs'
import { randomUUID } from 'crypto'
import path from 'path'
import type { Request, Response } from 'express'
import type { Prisma } from '@prisma/client'
import { listKdsOrders } from '@/controllers/mobile/kds.mobile.controller'
import { addItemsToOrder as rondaDelPos } from '@/controllers/mobile/order.mobile.controller'
import { addItemsToOrder as carritoDeLaTerminal, getOrder as cuentaEnLaTerminal } from '@/controllers/tpv/order.tpv.controller'
import { recordPayment } from '@/controllers/tpv/payment.tpv.controller'
import { runWithContext, type ExecutionContext } from '@/observability/executionContext'
import { recordPaymentBodySchema } from '@/schemas/tpv.schema'
import { deleteDisposableDemoSession } from '@/services/cleanup/liveDemoCleanup.service'
import { leerHistorialDeCocina } from '@/services/dashboard/historialDeCocina.service'
import { deleteStation } from '@/services/dashboard/printStation.dashboard.service'
import { cancelDeliveryOrder } from '@/services/delivery-channels/core/cancelDeliveryOrder.service'
import { ingestDeliveryOrder } from '@/services/delivery-channels/core/deliveryOrderIngestion.service'
import { releaseScheduledOrder } from '@/services/delivery-channels/core/releaseScheduledOrder.service'
import type { NormalizedDeliveryOrder } from '@/services/delivery-channels/core/types'
import { applyKitchenPreparation, finishPreparationTicket, recallPreparationTicket } from '@/services/kds/kitchenPreparation.service'
import { authorKitchenTickets, retirarComandasDeVentaAnulada, tomarCandadoDeComandas } from '@/services/kds/kitchenTicketAuthoring.service'
import { bumpKdsOrder, listRecentKdsOrders, recallKdsOrder, updateKdsOrderStatus } from '@/services/mobile/kds.mobile.service'
import { cancelOrder, mergeOrders, payCashOrder, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { addItemsToOrder } from '@/services/tpv/order.tpv.service'
import { cajaDelCobroDelCuerpo, marcarCobroDeLaPeticion } from '@/services/shared/cajaDelCobro'
import { moveOrderToTable } from '@/services/tpv/table.tpv.service'
import prisma from '@/utils/prismaClient'
import { aTiempo, aparcarLaSiguienteTransaccion, enEspera, esperarBloqueado } from '../../__helpers__/candadosDePostgres'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

const SUF = `horas-${Date.now()}`
const MIN = 60_000
const hace = (minutos: number) => new Date(Date.now() - minutos * MIN)

const INMEDIATO = { id: 'immediate', label: 'Inmediato', kind: 'IMMEDIATE', preparationVersion: 1, sortOrder: 0 } as const
const SEGUNDO = { id: 'segundo', label: 'Segundo tiempo', kind: 'STANDARD', preparationVersion: 1, sortOrder: 2 } as const

type Negocio = { venueId: string; cocina: string; taco: string }
let orgId: string
let staffId: string
let planId: string
const venues: string[] = []
/** Pantalla prendida y con el plan que la trae: lo normal. */
let normal: Negocio
let n = 0

async function negocio({ pantalla = true, plan = true } = {}): Promise<Negocio> {
  const nombre = `${SUF}-${venues.length}`
  const venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: nombre, slug: nombre, status: 'ACTIVE', timezone: 'America/Mexico_City' },
    })
  ).id
  venues.push(venueId)
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'OWNER' } })
  if (plan) await prisma.venueFeature.create({ data: { venueId, featureId: planId, monthlyPrice: 0 } })
  const cocina = (
    await prisma.printStation.create({
      data: { venueId, name: 'Cocina', isDefault: true, hasKitchenDisplay: pantalla, kitchenDisplaySince: pantalla ? hace(24 * 60) : null },
    })
  ).id
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Comida', slug: `comida-${nombre}` } })).id
  const taco = (await prisma.product.create({ data: { venueId, categoryId, name: 'Taco', sku: `taco-${nombre}`, price: 50 } })).id
  return { venueId, cocina, taco }
}

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: SUF, email: `${SUF}@example.test`, phone: '5500000000' } })).id
  staffId = (await prisma.staff.create({ data: { email: `${SUF}@example.test`, firstName: 'Cocina', lastName: 'Prueba' } })).id
  planId = (
    await prisma.feature.upsert({
      where: { code: 'PLAN_PRO' },
      update: {},
      create: { code: 'PLAN_PRO', name: 'Pro', category: 'OPERATIONS', monthlyPrice: 0 },
    })
  ).id
  normal = await negocio()
})

afterAll(async () => {
  if (!venues.length) return
  const suyos = { venueId: { in: venues } }
  await prisma.activityLog.deleteMany({ where: suyos })
  await prisma.posSyncIntent.deleteMany({ where: suyos })
  await prisma.kdsOrder.deleteMany({ where: suyos })
  await prisma.payment.deleteMany({ where: suyos })
  await prisma.inventoryPosting.deleteMany({ where: suyos })
  await prisma.order.deleteMany({ where: suyos })
  await prisma.promotion.deleteMany({ where: suyos })
  await prisma.table.deleteMany({ where: suyos })
  await prisma.product.deleteMany({ where: suyos })
  await prisma.menuCategory.deleteMany({ where: suyos })
  await prisma.printStation.deleteMany({ where: suyos })
  await prisma.venueFeature.deleteMany({ where: suyos })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
})

/** Una petición que llega ahora: su contexto lo abre `requestLogger`. */
const peticion = <T>(fn: () => T, contexto: Partial<ExecutionContext> = {}) =>
  runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'prueba', llegadaAt: Date.now(), ...contexto }, fn)

const intento = (type: 'ADD_ITEMS' | 'KDS_ITEM_PROGRESS' | 'KDS_TICKET_MARK', payload: Record<string, unknown>, tocado?: Date) => ({
  id: randomUUID(),
  seq: ++n,
  type,
  payload,
  createdAtLocal: tocado?.getTime(),
})

const ronda = (orderId: string, tocada?: Date, renglon: Record<string, unknown> = {}) =>
  intento('ADD_ITEMS', { orderId, items: [{ productId: normal.taco, quantity: 1, ...renglon }] }, tocada)

const marca = (orderId: string, id: string, action: string, revision: number, tocada?: Date, quantity = 1) =>
  intento(
    'KDS_ITEM_PROGRESS',
    { orderId, action, items: [{ id, expectedRevision: revision, quantity }], ...(action === 'CANCEL' && { reason: 'Prueba' }) },
    tocada,
  )

/** La marca de una comanda entera, por su folio: «Listo» o «salió en papel». */
const marcaDeFolio = (sourceKey: string | null, action: 'BUMP' | 'FALLBACK_PRINTED', tocada: Date) =>
  intento('KDS_TICKET_MARK', { sourceKey, stationId: normal.cocina, action }, tocada)

/** Lo que una tablet sube junto por la cola. */
async function cola(
  intents: ReturnType<typeof intento>[],
  { deviceId = 'tablet-a', venueId = normal.venueId, ...contexto }: Partial<ExecutionContext> & { deviceId?: string } = {},
) {
  const acuses = await peticion(
    () => processIntents({ venueId, staffId, deviceId: `${deviceId}-${SUF}`, intents, authorizeIntent: () => true }),
    contexto,
  )
  expect(acuses.map(a => a.status)).toEqual(intents.map(() => 'ACKED'))
}

/** Un intento de la cola estrena la hora de su toque, como en `processIntents`. Va dentro de una `peticion`. */
const tocar = (hora: Date) => marcarCobroDeLaPeticion({ cajaDelCobro: null, deLaCola: true, createdAtLocal: hora.getTime() })

const lugar = async (number: string, isTabSlot = false) =>
  (await prisma.table.create({ data: { venueId: normal.venueId, number, capacity: 4, qrCode: randomUUID(), isTabSlot } })).id

/** Una cuenta abierta, sin nada pedido. */
const cuenta = async (tableId?: string, venueId = normal.venueId) =>
  (
    await prisma.order.create({
      data: { venueId, orderNumber: `F-${++n}`, tableId: tableId ?? null, subtotal: 0, taxAmount: 0, total: 0 },
    })
  ).id
const cuentaDeMesa = async () => cuenta(await lugar(`M-${++n}`))

/** Una venta de mostrador guardada a las `createdAt`, con un taco de $50. */
const venta = async (
  createdAt = new Date(),
  extra: Partial<Prisma.OrderUncheckedCreateInput> = {},
  { venueId, taco: productId } = normal,
  renglon: Partial<Prisma.OrderItemUncheckedCreateWithoutOrderInput> = {},
) =>
  (
    await prisma.order.create({
      data: {
        venueId,
        orderNumber: `V-${++n}`,
        externalId: randomUUID(),
        createdAt,
        subtotal: 50,
        taxAmount: 0,
        total: 50,
        items: { create: { productId, productName: 'Taco', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50, createdAt, ...renglon } },
        ...extra,
      },
    })
  ).id

/** El cobro como entra por su ruta: primero el middleware que lee el cuerpo, luego el servicio. */
const cobrar = (
  orderId: string,
  cuerpo: { amount?: number; isOfflineReplay?: true; createdAtLocal?: number } = {},
  venueId = normal.venueId,
  contexto: Partial<ExecutionContext> = {},
) =>
  peticion(() => {
    cajaDelCobroDelCuerpo({ body: cuerpo } as Request, {} as Response, jest.fn())
    return payCashOrder(venueId, orderId, { amount: 5000, staffId, idempotencyKey: randomUUID(), ...cuerpo })
  }, contexto)

type Ruta = (req: any, res: any, next: (fallo?: unknown) => void) => unknown
/** El cuerpo con el que contesta una ruta con internet. */
async function contesta(ruta: Ruta, orderId: string, body: object = {}, contexto: Partial<ExecutionContext> = {}) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  await peticion(
    () =>
      ruta({ params: { venueId: normal.venueId, orderId }, body }, res, fallo => {
        throw fallo
      }),
    contexto,
  )
  return res.json.mock.calls[0][0]
}

/** `POST /tpv/…/orders/:orderId`, en su orden: el middleware lee el cuerpo como llegó; luego se valida y se registra. */
const registrar: Ruta = (req, res, next) => {
  cajaDelCobroDelCuerpo(req, res, jest.fn())
  return recordPayment({ ...req, ...recordPaymentBodySchema.parse(req) }, res, next)
}
/** Un cobro con tarjeta, como lo registra la terminal. */
const tarjeta = (orderId: string, extra: Record<string, unknown> = {}, contexto: Partial<ExecutionContext> = {}) =>
  contesta(
    registrar,
    orderId,
    {
      venueId: normal.venueId,
      amount: 5000,
      tip: 0,
      status: 'COMPLETED',
      method: 'CREDIT_CARD',
      blumonSerialNumber: '0000000000',
      splitType: 'FULLPAYMENT',
      staffId,
      idempotencyKey: randomUUID(),
      ...extra,
    },
    contexto,
  )

/** Tacos para una cuenta, con internet: la ronda del POS o el carrito de la terminal. */
async function enLinea(ruta: Ruta, orderId: string, ...renglones: Record<string, unknown>[]) {
  const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })
  const items = (renglones.length ? renglones : [{}]).map(r => ({ productId: normal.taco, quantity: 1, ...r }))
  return contesta(ruta, orderId, { items, version })
}

/**
 * Cada paso guarda lo suyo y se queda esperando para armar: el candado de las comandas de la cuenta está tomado. Al soltarlo, el primero
 * de la fila arma lo de todos, como cuando dos aparatos suben a la vez.
 */
async function todoLoArmaElPrimero(orderId: string, ...pasos: (() => Promise<unknown>)[]) {
  const aparcada = aparcarLaSiguienteTransaccion(prisma)
  const enFila: Promise<unknown>[] = [enEspera(prisma.$transaction(tx => tomarCandadoDeComandas(tx, orderId)))]
  try {
    const pids = [await aTiempo(aparcada.pid, 10_000, 'nadie tomó el candado de las comandas')]
    for (const paso of pasos) {
      enFila.push(enEspera(paso()))
      const espera = await esperarBloqueado(prisma, { bloqueadoPor: [pids[0]], consulta: /pg_advisory_xact_lock/, excepto: pids })
      expect(espera).not.toBeNull()
      pids.push(espera!.pid)
    }
  } finally {
    aparcada.soltar()
    aparcada.restaurar()
  }
  await Promise.all(enFila)
}

const comandas = (orderId: string) =>
  prisma.kdsOrder.findMany({ where: { orderId }, include: { items: true }, orderBy: { sentAt: 'asc' }, take: 20 })

/** Las comandas de una cuenta que salieron de la cocina porque se canceló. */
const canceladas = (orderId: string) => prisma.kdsCancelledOrder.findMany({ where: { orderId }, orderBy: { id: 'asc' }, take: 200 })

/** Una comanda sin tiempos en la cocina de ese negocio, con dos productos. */
const enCocina = ({ venueId, cocina } = normal, data: Partial<Prisma.KdsOrderUncheckedCreateInput> = {}) =>
  prisma.kdsOrder.create({
    data: {
      venueId,
      printStationId: cocina,
      orderId: randomUUID(),
      orderNumber: `F-${++n}`,
      hadDisplay: true,
      items: {
        create: [
          { productName: 'Taco', quantity: 2, notes: 'sin cebolla', modifiers: '["Extra queso"]' },
          { productName: 'Agua', quantity: 1 },
        ],
      },
      ...data,
    },
    include: { items: { orderBy: { id: 'asc' } } },
  })

/** Lo que hace toda anulación de una venta con lo que tiene en cocina. */
const retirar = (orderId: string, venueId = normal.venueId) =>
  prisma.$transaction(tx => retirarComandasDeVentaAnulada(tx, venueId, orderId))

/** Un pedido de Rappi de dos tacos, con los datos de su cliente. */
async function deRappi({ venueId } = normal, extra: Partial<NormalizedDeliveryOrder> = {}) {
  const externalId = randomUUID()
  const canal = await prisma.deliveryChannelLink.create({
    data: { venueId, provider: 'RAPPI', externalLocationId: externalId, webhookSecret: 'x' },
  })
  const nada = '0.00'
  const { order } = await ingestDeliveryOrder(
    {
      externalId,
      displayId: `R${++n}`,
      source: 'RAPPI',
      items: [{ externalId: 'taco', name: 'Taco', quantity: 2, unitPrice: '45.00', total: '90.00', modifiers: [] }],
      payment: {
        currency: 'MXN',
        saleAmount: '90.00',
        merchantFees: nada,
        tipAmount: nada,
        externallyPaidSale: '90.00',
        externallyPaidTip: nada,
        cashDueSale: nada,
        cashDueTip: nada,
      },
      customer: { name: 'Clienta Secreta', phone: 'tel-secreto', phonePin: 'pin-secreto' },
      raw: {},
      placedAt: new Date(),
      ...extra,
    },
    canal,
  )
  return { externalId, orderId: order.id }
}

/** Lo que contesta el tablero de cocina (`GET /mobile/venues/:venueId/kds/orders`), y qué comandas trae. */
async function tablero(venueId = normal.venueId) {
  const res = { setHeader: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() }
  await listKdsOrders({ params: { venueId }, query: {} } as unknown as Request, res as unknown as Response, fallo => {
    throw fallo
  })
  const [cuerpo] = res.json.mock.calls[0]
  return { total: res.setHeader.mock.calls, cuerpo, ids: cuerpo.data.map((k: { id: string }) => k.id) }
}

/** Una cuenta de mesa con dos piezas del segundo tiempo (retenidas), mandadas hace 40 minutos. */
async function conTiempos() {
  const orderId = await cuentaDeMesa()
  await cola([ronda(orderId, hace(40), { quantity: 2, serviceCourse: SEGUNDO })])
  const [comanda] = await comandas(orderId)
  return { orderId, comanda, id: comanda.items[0].id }
}
const horasDe = (id: string) => prisma.kdsOrderItem.findUniqueOrThrow({ where: { id }, select: { releasedTimes: true, readyTimes: true } })

/** Dos piezas mandadas hace 40 minutos sin internet, y el «Listo» de la pantalla de cocina sube antes que ellas. */
async function marcadaAntes(tocada: Date, renglon: Record<string, unknown> = {}) {
  const orderId = await cuentaDeMesa()
  const mandada = hace(40)
  const suya = ronda(orderId, mandada, { quantity: 2, ...renglon })
  await cola([marcaDeFolio(`round:${suya.id}:${normal.cocina}`, 'BUMP', tocada)], { deviceId: 'pantalla' })
  await cola([suya])
  // La cabecera que dejó la marca se queda sin productos: la que importa es la otra.
  return { mandada, comanda: (await comandas(orderId)).find(k => k.items.length)! }
}

const RELLENO = path.resolve(process.cwd(), 'prisma/migrations/20261223050100_cocina_guarda_sus_horas_relleno/migration.sql')
async function rellenar() {
  for (const sentencia of readFileSync(RELLENO, 'utf8').split(/;\s*\n/)) if (sentencia.trim()) await prisma.$executeRawUnsafe(sentencia)
}

describe('a qué hora entró la comanda', () => {
  it('una ronda sin internet entra a la hora en que se tocó; la llegada sigue siendo la llegada', async () => {
    const orderId = await cuentaDeMesa()
    const tocada = hace(35)
    const antes = Date.now()
    await cola([ronda(orderId, tocada, { quantity: 2, serviceCourse: INMEDIATO })])

    const [comanda] = await comandas(orderId)
    expect(comanda.sentAt).toEqual(tocada)
    expect(comanda.items[0].releasedTimes).toEqual([tocada, tocada])
    expect(comanda.createdAt.getTime()).toBeGreaterThanOrEqual(antes)
  })

  it('dos rondas que suben juntas llevan cada una la suya, y una sin hora lleva la llegada, no la de la anterior', async () => {
    const orderId = await cuentaDeMesa()
    const [primera, segunda] = [hace(35), hace(20)]
    const antes = Date.now()
    await cola([ronda(orderId, primera), ronda(orderId, segunda), ronda(orderId)])

    const [a, b, c] = await comandas(orderId)
    expect([a.sentAt, b.sentAt]).toEqual([primera, segunda])
    expect(c.sentAt.getTime()).toBeGreaterThanOrEqual(antes)
  })

  it('una ronda sin internet que sube 39 horas después (cerraron) entra a su hora si el aparato manda su reloj; si no, a su llegada', async () => {
    const tocada = hace(39 * 60)
    const conReloj = await cuentaDeMesa()
    const ahora = Date.now()
    await cola([ronda(conReloj, tocada)], { llegadaAt: ahora, relojDelAparato: ahora })
    expect((await comandas(conReloj)).map(k => k.sentAt)).toEqual([tocada])

    const sinReloj = await cuentaDeMesa()
    await cola([ronda(sinReloj, tocada)])
    expect((await comandas(sinReloj))[0].sentAt.getTime()).toBeGreaterThanOrEqual(ahora)
  })

  it('una venta de mostrador cobrada sin internet entra a la hora del cobro; una guardada y pagada con internet, a la del pago', async () => {
    const cobrada = hace(40)
    const sinInternet = await venta()
    await cobrar(sinInternet, { isOfflineReplay: true, createdAtLocal: cobrada.getTime() })
    expect((await comandas(sinInternet)).map(k => k.sentAt)).toEqual([cobrada])

    const guardada = await venta(hace(70))
    const antes = Date.now()
    await cobrar(guardada)
    const [comanda] = await comandas(guardada)
    expect(comanda.sentAt.getTime()).toBeGreaterThanOrEqual(antes)
  })

  describe('una tarjeta que la terminal registra tarde', () => {
    const EDAD = 40 * MIN
    /** Cobra con tarjeta una venta guardada, y dice a qué hora llegó el registro, la comanda que salió y el pago que quedó. */
    async function conTarjeta(extra: Record<string, unknown> = {}) {
      const orderId = await venta(hace(70))
      const llegadaAt = Date.now()
      await tarjeta(orderId, extra, { llegadaAt })
      const [{ sentAt }] = await comandas(orderId)
      const pago = await prisma.payment.findFirstOrThrow({
        where: { orderId },
        omit: { id: true, orderId: true, idempotencyKey: true, createdAt: true, updatedAt: true, internationalityClassifiedAt: true },
      })
      return { llegadaAt, sentAt, pago }
    }

    it('la comanda entra cuando se cobró; el pago queda igual que sin la edad', async () => {
      const [con, sin] = [await conTarjeta({ edadDelIntentoMs: EDAD }), await conTarjeta()]
      expect(con.sentAt).toEqual(new Date(con.llegadaAt - EDAD))
      expect(sin.sentAt.getTime()).toBeGreaterThanOrEqual(sin.llegadaAt)
      expect(con.pago).toEqual(sin.pago)
    })

    it.each([
      ['ilegible', 'cuarenta'],
      ['negativa', -EDAD],
      ['de más de 7 días', 8 * 24 * 60 * MIN],
    ])('una edad %s no dice nada: entra al llegar', async (_cual, edadDelIntentoMs) => {
      const { sentAt, llegadaAt } = await conTarjeta({ edadDelIntentoMs })
      expect(sentAt.getTime()).toBeGreaterThanOrEqual(llegadaAt)
    })

    it('si también manda la hora del cobro, gana la hora', async () => {
      const cobrada = hace(25)
      expect((await conTarjeta({ edadDelIntentoMs: EDAD, createdAtLocal: cobrada.getTime() })).sentAt).toEqual(cobrada)
    })
  })

  it.each([
    ['la que pidió primero', 35, 20],
    ['la que pidió después', 20, 35],
  ])('dos tabletas suben a la vez la ronda de la misma mesa y las arma %s: cada comanda lleva la hora de la suya', async (_cual, a, b) => {
    const orderId = await cuentaDeMesa()
    const [una, otra] = [hace(a), hace(b)]
    await todoLoArmaElPrimero(
      orderId,
      () => cola([ronda(orderId, una, { quantity: 1 })]),
      () => cola([ronda(orderId, otra, { quantity: 2 })], { deviceId: 'tablet-b' }),
    )
    expect(new Map((await comandas(orderId)).map(k => [k.items[0].quantity, k.sentAt]))).toEqual(
      new Map([
        [1, una],
        [2, otra],
      ]),
    )
  })

  it('una ronda sin internet que arma otro aparato con internet lleva la hora en que se tocó', async () => {
    const orderId = await cuentaDeMesa()
    const [tocada, antes] = [hace(35), Date.now()]
    await todoLoArmaElPrimero(
      orderId,
      () => enLinea(rondaDelPos, orderId, { quantity: 2 }),
      () => cola([ronda(orderId, tocada)]),
    )
    const [sinInternet, conInternet] = await comandas(orderId)
    expect([sinInternet.items[0].quantity, sinInternet.sentAt]).toEqual([1, tocada])
    expect(conInternet.sentAt.getTime()).toBeGreaterThanOrEqual(antes)
  })

  it('la pieza que se suma a un producto ya mandado no toma la hora de la primera vez ni la del cobro', async () => {
    const orderId = await venta()
    await authorKitchenTickets({ venueId: normal.venueId, orderId, trigger: 'ROUND' })
    await prisma.orderItem.updateMany({ where: { orderId }, data: { quantity: 2, sentToKitchenAt: hace(20) } })
    const antes = Date.now()
    await cobrar(orderId, { isOfflineReplay: true, createdAtLocal: hace(4).getTime() })
    const [, sumada] = await comandas(orderId)
    expect(sumada.sentAt.getTime()).toBeGreaterThanOrEqual(antes)
  })

  it.each([
    ['suma a un producto ya mandado', { quantity: 2 }, 1],
    ['agrega', { externalId: 'nuevo', quantity: 5 }, 5],
  ])('lo que la terminal %s con internet entra al llegar, aunque lo arme una ronda de la cola', async (_que, renglon, piezas) => {
    const orderId = await cuentaDeMesa()
    const [primera, segunda] = [hace(50), hace(35)]
    await cola([ronda(orderId, primera)])
    const { externalId } = await prisma.orderItem.findFirstOrThrow({ where: { orderId } })
    const antes = Date.now()
    await todoLoArmaElPrimero(
      orderId,
      () => cola([ronda(orderId, segunda, { quantity: 3 })]),
      () => enLinea(carritoDeLaTerminal, orderId, { externalId, ...renglon }),
    )
    const [a, b, deLaTerminal, ...mas] = await comandas(orderId)
    expect([a, b, deLaTerminal, ...mas].map(k => k.items.map(i => i.quantity))).toEqual([[1], [3], [piezas]])
    expect([a.sentAt, b.sentAt]).toEqual([primera, segunda])
    expect(deLaTerminal.sentAt.getTime()).toBeGreaterThanOrEqual(antes)
  })

  it('una ronda sin internet con un combo: todos sus renglones llevan la misma hora', async () => {
    const { id: promotionId, groups } = await prisma.promotion.create({
      data: {
        venueId: normal.venueId,
        name: 'Combo',
        type: 'BUNDLE',
        pricingMode: 'FIXED_TOTAL',
        priceCents: 4500,
        status: 'PUBLISHED',
        daysOfWeek: [],
        groups: { create: { name: 'Plato', displayOrder: 0, options: { create: { productId: normal.taco } } } },
      },
      include: { groups: { include: { options: true } } },
    })
    const selections = groups.map(g => ({ groupId: g.id, optionId: g.options[0].id }))
    const items = [
      { promotionRef: { promotionId, promotionInstanceId: randomUUID(), selections } },
      { productId: normal.taco, quantity: 1 },
      { customName: 'Salsa', customUnitPriceCents: 500, quantity: 1 },
    ]
    const orderId = await cuentaDeMesa()
    const tocada = hace(25)
    await cola([intento('ADD_ITEMS', { orderId, items }, tocada)])
    const renglones = () =>
      prisma.orderItem.findMany({ where: { orderId }, select: { sentAt: true }, orderBy: { createdAt: 'asc' }, take: 9 })
    expect(await renglones()).toEqual(items.map(() => ({ sentAt: tocada })))
    expect((await comandas(orderId)).map(k => k.sentAt)).toEqual([tocada])

    // Sin llave no llega nada de la cola; quien llame así al servicio guarda la hora igual, y sólo si es una ronda.
    const otra = hace(5)
    for (const esRonda of [true, false]) {
      const { version } = await prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { version: true } })
      const suelto = { productId: normal.taco, quantity: 1, notes: esRonda ? 'Ronda' : 'Carrito' }
      await peticion(() => {
        tocar(otra)
        return addItemsToOrder(normal.venueId, orderId, [suelto], version, esRonda)
      })
    }
    expect((await renglones()).slice(-2)).toEqual([{ sentAt: otra }, { sentAt: null }])
  })

  it('ni el POS ni la terminal reciben esa hora: contestan lo mismo que antes', async () => {
    const orderId = await cuentaDeMesa()
    await cola([ronda(orderId, hace(10))])
    for (const respuesta of [
      await enLinea(rondaDelPos, orderId),
      await enLinea(carritoDeLaTerminal, orderId),
      await contesta(cuentaEnLaTerminal, orderId),
    ]) {
      expect(respuesta.data.items.length).toBeGreaterThan(1)
      expect(JSON.stringify(respuesta)).toContain('"sentToKitchenAt"')
      expect(JSON.stringify(respuesta)).not.toContain('"sentAt"')
    }
    expect(await prisma.orderItem.count({ where: { orderId, sentAt: { not: null } } })).toBe(1)
  })

  it('si nadie espera el armado y ya empezó el siguiente intento de la cola, la comanda lleva la hora del suyo', async () => {
    const orderId = await venta()
    const suya = hace(15)
    await peticion(async () => {
      tocar(suya)
      const armado = authorKitchenTickets({ venueId: normal.venueId, orderId, trigger: 'PAID' })
      tocar(hace(1))
      await armado
    })
    expect((await comandas(orderId)).map(k => k.sentAt)).toEqual([suya])
  })

  it('si el armado falló tras el cobro, el barrido le pone la hora en que se pagó', async () => {
    const pagada = hace(9)
    const orderId = await venta(hace(70), { kitchenPendingAt: pagada, status: 'COMPLETED', paymentStatus: 'PAID' })
    await authorKitchenTickets({ venueId: normal.venueId, orderId, trigger: 'SWEEP' })
    expect((await comandas(orderId)).map(k => k.sentAt)).toEqual([pagada])
  })

  describe('una venta de «Cobrar» pagada en partes', () => {
    const DE_LA_APP = { source: 'AVOQADO_ANDROID', payLater: false } as const
    const MITAD = 2500
    /** La base le pone a cada pago la hora en que se guarda: aquí se dice cuándo fue el que ya está. */
    async function primeraMitad(orderId: string, pagada: Date) {
      await cobrar(orderId, { amount: MITAD })
      expect(await comandas(orderId)).toEqual([])
      await prisma.payment.updateMany({ where: { orderId }, data: { createdAt: pagada } })
    }
    const estado = (orderId: string) =>
      prisma.order.findUniqueOrThrow({ where: { id: orderId }, select: { paymentStatus: true, kitchenPendingAt: true } })
    const otroPago = (orderId: string, extra: Partial<Prisma.PaymentUncheckedCreateInput>) =>
      prisma.payment.create({
        data: {
          venueId: normal.venueId,
          orderId,
          amount: 25,
          method: 'CASH',
          status: 'COMPLETED',
          feePercentage: 0,
          feeAmount: 0,
          netAmount: 25,
          ...extra,
        },
      })
    const barrer = (orderId: string) => authorKitchenTickets({ venueId: normal.venueId, orderId, trigger: 'SWEEP' })

    // hz:fb02e3e1:D7: si nadie termina de cobrarla, la pantalla que estaba apagada la recupera y el historial la trae.
    it.each(['AVOQADO_ANDROID', 'AVOQADO_IOS'] as const)(
      '%s: entra con el primer pago, aunque nadie cobre el resto; al cobrarlo no sale otra',
      async source => {
        const orderId = await venta(hace(8), { ...DE_LA_APP, source }, normal, { serviceCourse: INMEDIATO })
        const primera = hace(7)
        await cobrar(orderId, { amount: MITAD, isOfflineReplay: true, createdAtLocal: primera.getTime() })
        const conElAbono = await comandas(orderId)
        expect(conElAbono.map(k => [k.sentAt, k.items.map(i => [i.productName, i.quantity, i.releasedTimes])])).toEqual([
          [primera, [['Taco', 1, [primera]]]],
        ])
        expect(await estado(orderId)).toEqual({ paymentStatus: 'PARTIAL', kitchenPendingAt: null })
        expect((await tablero()).ids).toContain(conElAbono[0].id)

        await cobrar(orderId, { amount: MITAD })
        expect(await comandas(orderId)).toEqual(conElAbono)
        expect(await estado(orderId)).toEqual({ paymentStatus: 'PAID', kitchenPendingAt: null })
      },
    )

    it('la primera parte con tarjeta, desde la terminal, también la manda; la segunda no saca otra', async () => {
      const orderId = await venta(hace(8), DE_LA_APP)
      for (const paymentStatus of ['PARTIAL', 'PAID']) {
        await tarjeta(orderId, { amount: MITAD })
        expect((await comandas(orderId)).map(k => k.items.map(i => i.quantity))).toEqual([[1]])
        expect(await estado(orderId)).toEqual({ paymentStatus, kitchenPendingAt: null })
      }
    })

    it('si el armado falla con la primera parte, la marca se queda y el barrido la arma', async () => {
      const orderId = await venta(hace(8), DE_LA_APP)
      const fallo = jest.spyOn(prisma.printStation, 'findMany').mockRejectedValue(new Error('se cayó la base'))
      await cobrar(orderId, { amount: MITAD }).finally(() => fallo.mockRestore())
      expect(await comandas(orderId)).toEqual([])
      expect((await estado(orderId)).kitchenPendingAt).not.toBeNull()
      await barrer(orderId)
      expect(await comandas(orderId)).toHaveLength(1)
    })

    it('si la venta se cancela, su comanda sale de la cocina', async () => {
      const orderId = await venta(hace(8), DE_LA_APP)
      await cobrar(orderId, { amount: MITAD })
      expect(await comandas(orderId)).toHaveLength(1)
      await retirar(orderId)
      expect(await comandas(orderId)).toEqual([])
      expect(await canceladas(orderId)).toHaveLength(1)
    })

    it('dos cajas cobran su mitad a la vez: una sola comanda', async () => {
      const orderId = await venta(hace(8), DE_LA_APP)
      await Promise.all([cobrar(orderId, { amount: MITAD }), tarjeta(orderId, { amount: MITAD })])
      expect((await comandas(orderId)).map(k => k.items.map(i => i.quantity))).toEqual([[1]])
      expect(await estado(orderId)).toEqual({ paymentStatus: 'PAID', kitchenPendingAt: null })
    })

    it.each([
      ['salió en papel con la primera parte', 'FALLBACK_PRINTED', 6.9],
      ['la cocina la marcó lista antes de la última', 'BUMP', 4],
    ] as const)('%s: conserva esa hora', async (_caso, action, minutos) => {
      const orderId = await venta(hace(8), DE_LA_APP)
      const { externalId } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      const [primera, marcada] = [hace(7), hace(minutos)]
      await cobrar(orderId, { amount: MITAD, isOfflineReplay: true, createdAtLocal: primera.getTime() })
      await cola([marcaDeFolio(`sale:${externalId}:${normal.cocina}`, action, marcada)])
      await cobrar(orderId, { amount: MITAD })
      const [comanda, ...mas] = await comandas(orderId)
      expect(mas).toEqual([])
      expect(comanda.sentAt).toEqual(primera)
      expect(action === 'BUMP' ? [comanda.status, comanda.completedAt] : [comanda.status, comanda.paperAt]).toEqual([
        action === 'BUMP' ? 'COMPLETED' : 'NEW',
        marcada,
      ])
    })

    it('las dos partes sin internet, subidas juntas después: la hora de la primera', async () => {
      const orderId = await venta(new Date(), DE_LA_APP)
      const [primera, segunda] = [hace(40), hace(33)]
      for (const cobrada of [primera, segunda]) {
        await cobrar(orderId, { amount: MITAD, isOfflineReplay: true, createdAtLocal: cobrada.getTime() })
      }
      expect((await comandas(orderId)).map(k => k.sentAt)).toEqual([primera])
    })

    it('si la primera parte, sin internet, sube después que la otra: sigue la comanda que ya salió, con su hora', async () => {
      const orderId = await venta(hace(13), DE_LA_APP)
      await cobrar(orderId, { amount: MITAD })
      const conLaOtra = await comandas(orderId)
      await cobrar(orderId, { amount: MITAD, isOfflineReplay: true, createdAtLocal: hace(12).getTime() })
      expect(conLaOtra).toHaveLength(1)
      expect(await comandas(orderId)).toEqual(conLaOtra)
    })

    it('si el armado falló, el barrido le pone la misma hora', async () => {
      const orderId = await venta(hace(20), { ...DE_LA_APP, kitchenPendingAt: hace(9), status: 'COMPLETED', paymentStatus: 'PAID' })
      const primera = hace(16)
      await otroPago(orderId, { createdAt: hace(9) })
      await otroPago(orderId, { createdAt: primera })
      await barrer(orderId)
      expect((await comandas(orderId)).map(k => k.sentAt)).toEqual([primera])
    })

    it('una primera parte que ya se devolvió también mandó la comanda', async () => {
      const orderId = await venta(hace(20), { ...DE_LA_APP, kitchenPendingAt: hace(9), status: 'COMPLETED', paymentStatus: 'PAID' })
      const primera = hace(16)
      await otroPago(orderId, { createdAt: primera, status: 'REFUNDED' })
      await otroPago(orderId, { createdAt: hace(9), amount: 50 })
      await barrer(orderId)
      expect((await comandas(orderId)).map(k => k.sentAt)).toEqual([primera])
    })

    it('con un solo pago nada cambia: la hora del toque, aunque el reloj de la caja esté atrasado', async () => {
      const orderId = await venta(new Date(), DE_LA_APP)
      const llegadaAt = Date.now()
      // Se cobró hace 40 minutos; su reloj va una hora atrás y dice 100.
      const enSuReloj = new Date(llegadaAt - 100 * MIN)
      const suReloj = { llegadaAt, relojDelAparato: llegadaAt - 60 * MIN }
      await cobrar(orderId, { isOfflineReplay: true, createdAtLocal: enSuReloj.getTime() }, normal.venueId, suReloj)
      expect(await prisma.payment.findMany({ where: { orderId }, select: { clientCreatedAt: true } })).toEqual([
        { clientCreatedAt: enSuReloj },
      ])
      expect((await comandas(orderId)).map(k => k.sentAt)).toEqual([new Date(llegadaAt - 40 * MIN)])
    })

    it.each([
      ['una tarjeta que no pasó', { status: 'FAILED' }],
      ['una devolución', { type: 'REFUND', amount: -25 }],
    ] as const)('%s no cuenta como otra parte', async (_caso, extra) => {
      const orderId = await venta(hace(20), { ...DE_LA_APP, kitchenPendingAt: hace(9), status: 'COMPLETED', paymentStatus: 'PAID' })
      await otroPago(orderId, { createdAt: hace(16), ...extra })
      await otroPago(orderId, { createdAt: hace(9), amount: 50 })
      const { kitchenPendingAt } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
      await barrer(orderId)
      expect((await comandas(orderId)).map(k => k.sentAt)).toEqual([kitchenPendingAt])
    })

    it.each([
      ['la cobra la terminal', { source: 'TPV' }],
      ['es de «Pagar después»', { payLater: true }],
      ['no se sabe si era para cobrarse en el momento', { payLater: null }],
      ['nació de un abono con tarjeta de regalo', { externalId: `giftpay:${randomUUID()}` }],
    ] as const)('si %s, la cocina la recibe al liquidar: la hora del último pago', async (_caso, extra) => {
      const orderId = await venta(hace(8), { ...DE_LA_APP, ...extra })
      await primeraMitad(orderId, hace(7))
      const antes = Date.now()
      await cobrar(orderId, { amount: MITAD })
      const [comanda, ...mas] = await comandas(orderId)
      expect(mas).toEqual([])
      expect(comanda.sentAt.getTime()).toBeGreaterThanOrEqual(antes)
    })

    it('una mesa: cada ronda conserva la suya y el cobro en partes no arma nada', async () => {
      const orderId = await cuentaDeMesa()
      const rondas = [hace(40), hace(30)]
      await cola(rondas.map(tocada => ronda(orderId, tocada)))
      for (const amount of [5000, 5000]) await cobrar(orderId, { amount })
      expect(await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).toMatchObject({ paymentStatus: 'PAID', payLater: null })
      expect((await comandas(orderId)).map(k => k.sentAt)).toEqual(rondas)
    })

    it.each([
      ['en que se tocó', (suya: Date) => ({ sentAt: suya, sentToKitchenAt: hace(2) })],
      ['en que se mandó', (suya: Date) => ({ sentToKitchenAt: suya })],
    ])('un producto que se agregó después y ya trae la hora %s la conserva', async (_caso, horas) => {
      const suya = hace(3)
      const orderId = await venta(hace(20), { ...DE_LA_APP, kitchenPendingAt: hace(1) }, normal, horas(suya))
      await otroPago(orderId, { createdAt: hace(16) })
      await otroPago(orderId, { createdAt: hace(1) })
      await barrer(orderId)
      expect((await comandas(orderId)).map(k => k.sentAt)).toEqual([suya])
    })

    it('un producto que se agregó después del primer pago no nace atrasado: la hora en que se cobró', async () => {
      const orderId = await venta(hace(20), DE_LA_APP)
      await cobrar(orderId, { amount: MITAD })
      await prisma.payment.updateMany({ where: { orderId }, data: { createdAt: hace(16) } })
      await prisma.orderItem.create({
        data: { orderId, productId: normal.taco, productName: 'Taco', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50 },
      })
      const antes = Date.now()
      await cobrar(orderId, { amount: MITAD })
      const [, agregada] = await comandas(orderId)
      expect(agregada.sentAt.getTime()).toBeGreaterThanOrEqual(antes)
    })

    it('la pieza que se suma a un producto ya mandado tampoco toma la del primer pago', async () => {
      const orderId = await venta(hace(20), DE_LA_APP)
      await authorKitchenTickets({ venueId: normal.venueId, orderId, trigger: 'ROUND' })
      await cobrar(orderId, { amount: MITAD })
      await prisma.payment.updateMany({ where: { orderId }, data: { createdAt: hace(16) } })
      await prisma.orderItem.updateMany({ where: { orderId }, data: { quantity: 2 } })
      const antes = Date.now()
      await cobrar(orderId, { amount: MITAD })
      const [, sumada] = await comandas(orderId)
      expect(sumada.sentAt.getTime()).toBeGreaterThanOrEqual(antes)
    })
  })

  describe('una ronda que se guardó y cuyo armado falló', () => {
    /** La primera lectura del armado no contesta; la ronda ya está guardada, con la marca puesta y sin comanda. */
    async function sinArmar(orderId: string, mandar: () => Promise<unknown>) {
      const espia = jest.spyOn(prisma.orderItem, 'findFirst').mockRejectedValueOnce(new Error('la base no contestó'))
      await mandar()
      espia.mockRestore()
      expect(await comandas(orderId)).toEqual([])
    }
    const barrer = (orderId: string) => authorKitchenTickets({ venueId: normal.venueId, orderId, trigger: 'SWEEP' })

    it.each(['el barrido', 'la siguiente ronda'])('sin internet, la rescata %s con la hora en que se tocó', async quien => {
      const orderId = await cuentaDeMesa()
      const [mandada, otra] = [hace(30), hace(2)]
      await sinArmar(orderId, () => cola([ronda(orderId, mandada)]))
      await (quien === 'el barrido' ? barrer(orderId) : cola([ronda(orderId, otra)]))
      expect((await comandas(orderId)).map(k => k.sentAt)).toEqual(quien === 'el barrido' ? [mandada] : [mandada, otra])
    })

    it('con internet, el barrido le pone la hora en que se mandó', async () => {
      const orderId = await cuentaDeMesa()
      await sinArmar(orderId, () => enLinea(rondaDelPos, orderId))
      const mandada = hace(6)
      await prisma.orderItem.updateMany({ where: { orderId }, data: { sentToKitchenAt: mandada } })
      await prisma.order.update({ where: { id: orderId }, data: { kitchenPendingAt: hace(5) } })
      await barrer(orderId)
      expect((await comandas(orderId)).map(k => k.sentAt)).toEqual([mandada])
    })
  })
})

describe('dónde estaba la cuenta y si había pantalla', () => {
  it('cada comanda guarda la mesa de cuando se mandó, aunque la cuenta se mueva; la de barra, su lugar; la de mostrador, ninguna', async () => {
    const orderId = await cuenta(await lugar('7'))
    await cola([ronda(orderId, hace(20))])
    await moveOrderToTable(normal.venueId, orderId, await lugar('12'))
    await cola([ronda(orderId, hace(10))])
    expect((await comandas(orderId)).map(k => k.tableNumber)).toEqual(['7', '12'])

    const enBarra = await cuenta(await lugar('Barra 3', true))
    await cola([ronda(enBarra, hace(10))])
    expect((await comandas(enBarra)).map(k => k.tableNumber)).toEqual(['Barra 3'])

    const mostrador = await venta()
    await cobrar(mostrador)
    expect((await comandas(mostrador)).map(k => k.tableNumber)).toEqual([null])
  })

  it.each([
    ['prendida y con el plan', {}, true],
    ['apagada (la comanda sale en papel)', { pantalla: false }, false],
    ['prendida sin el plan', { plan: false }, false],
  ])('pantalla %s', async (_caso, como, esperado) => {
    const suNegocio = await negocio(como)
    // Con tiempos: sin pantalla es lo único que se guarda como comanda.
    const orderId = await venta(undefined, {}, suNegocio, { serviceCourse: INMEDIATO })
    await authorKitchenTickets({ venueId: suNegocio.venueId, orderId, trigger: 'PAID' })
    expect((await comandas(orderId)).map(k => k.hadDisplay)).toEqual([esperado])

    // Lo mismo un pedido de plataforma, que siempre deja comanda.
    const { orderId: pedido } = await deRappi(suNegocio)
    expect((await comandas(pedido)).map(k => k.hadDisplay)).toEqual([esperado])
  })

  it.each([
    ['apagada al pedirlo y prendida a su hora', false],
    ['prendida al pedirlo y apagada a su hora', true],
  ])('un pedido de plataforma programado, con la pantalla %s: cuenta la que hay cuando entra a cocina', async (_caso, alPedir) => {
    const suNegocio = await negocio({ pantalla: alPedir })
    const { externalId, orderId } = await deRappi(suNegocio, { scheduledFor: hace(-60) })
    expect(await comandas(orderId)).toEqual([])

    await prisma.printStation.update({ where: { id: suNegocio.cocina }, data: { hasKitchenDisplay: !alPedir } })
    await releaseScheduledOrder(`RAPPI:${externalId}`)
    expect((await comandas(orderId)).map(k => k.hadDisplay)).toEqual([!alPedir])
  })
})

describe('a qué hora se soltó y quedó lista cada pieza', () => {
  it('lo retenido no tiene hora hasta «Liberar»; cada pieza lleva la suya y cancelar una no se las quita', async () => {
    const { orderId, id } = await conTiempos()
    expect((await horasDe(id)).releasedTimes).toEqual([])

    const [una, otra] = [hace(30), hace(20)]
    await cola([marca(orderId, id, 'RELEASE', 0, una)])
    await cola([marca(orderId, id, 'RELEASE', 1, otra)])
    await cola([marca(orderId, id, 'CANCEL', 2, hace(10))])
    expect((await horasDe(id)).releasedTimes).toEqual([una, otra])
  })

  it('la misma marca desde dos tablets y repetida por la cola deja una sola hora por pieza', async () => {
    const { orderId, id } = await conTiempos()
    const liberada = hace(10)
    const desdeLaPrimera = marca(orderId, id, 'RELEASE', 0, liberada, 2)
    await cola([desdeLaPrimera])
    await cola([marca(orderId, id, 'RELEASE', 0, hace(9), 2)], { deviceId: 'tablet-b' })
    await cola([desdeLaPrimera])
    expect((await horasDe(id)).releasedTimes).toEqual([liberada, liberada])
  })

  it('liberado hace 80 s y listo hace 40, subidos juntos por una tablet con el reloj 1 h atrasado: 40 segundos entre los dos', async () => {
    const { orderId, id } = await conTiempos()
    const llegadaAt = Date.now()
    const relojDelAparato = llegadaAt - 60 * MIN
    const enSuReloj = (segundos: number) => new Date(relojDelAparato - segundos * 1000)
    await cola(
      [
        marca(orderId, id, 'RELEASE', 0, enSuReloj(80)),
        marca(orderId, id, 'START', 1, enSuReloj(60)),
        marca(orderId, id, 'READY', 2, enSuReloj(40)),
      ],
      { llegadaAt, relojDelAparato },
    )
    expect(await horasDe(id)).toEqual({ releasedTimes: [new Date(llegadaAt - 80_000)], readyTimes: [new Date(llegadaAt - 40_000)] })
  })

  it('«Terminar» suelta lo retenido y lo deja listo a la vez; «Deshacer» sólo quita la de listo', async () => {
    const { comanda, id } = await conTiempos()
    const llegadaAt = hace(3).getTime()
    await peticion(() => finishPreparationTicket(normal.venueId, comanda.id, staffId, [{ id, preparationRevision: 0 }]), { llegadaAt })
    const alTerminar = [new Date(llegadaAt), new Date(llegadaAt)]
    expect(await horasDe(id)).toEqual({ releasedTimes: alTerminar, readyTimes: alTerminar })

    const { kitchenDoneAt } = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: comanda.id } })
    await peticion(() => recallPreparationTicket(normal.venueId, comanda.id, staffId, kitchenDoneAt!.toISOString()))
    expect(await horasDe(id)).toEqual({ releasedTimes: alTerminar, readyTimes: [] })
  })

  it('sin tiempos, «Listo» sin internet guarda la hora en que se tocó, y volver a marcarla no la cambia', async () => {
    const orderId = await venta()
    await cobrar(orderId, { isOfflineReplay: true, createdAtLocal: hace(50).getTime() })
    const [{ id, sourceKey }] = await comandas(orderId)
    const lista = hace(40)
    await cola([marcaDeFolio(sourceKey, 'BUMP', lista)])
    await updateKdsOrderStatus(normal.venueId, id, 'COMPLETED')
    await bumpKdsOrder(normal.venueId, id)
    expect((await comandas(orderId)).map(k => [k.status, k.completedAt, k.paperAt])).toEqual([['COMPLETED', lista, null]])
  })

  it('«Listo» de hace 3 días que apenas sube: con el reloj del aparato guarda su toque y no sale en «Recientes»; sin él, su llegada', async () => {
    const ahora = Date.now()
    const lista = hace(3 * 24 * 60)
    const marcada = async (contexto = {}) => {
      const orderId = await cuentaDeMesa()
      await cola([ronda(orderId, hace(3 * 24 * 60 + 15))], contexto)
      await cola([marcaDeFolio((await comandas(orderId))[0].sourceKey, 'BUMP', lista)], contexto)
      return (await comandas(orderId))[0]
    }
    const conReloj = await marcada({ llegadaAt: ahora, relojDelAparato: ahora })
    const sinReloj = await marcada()
    expect(conReloj.completedAt).toEqual(lista)
    expect(sinReloj.completedAt!.getTime()).toBeGreaterThanOrEqual(ahora)
    const recientes = (await listRecentKdsOrders(normal.venueId)).map(k => k.id)
    expect([recientes.includes(conReloj.id), recientes.includes(sinReloj.id)]).toEqual([false, true])
  })
})

describe('la marca que sube antes que su venta', () => {
  it('«Listo»: la cocina la vuelve a ver como nueva, y cada pieza ya guarda la hora en que se marcó, aunque la marquen otra vez', async () => {
    const lista = hace(25)
    const { comanda, mandada } = await marcadaAntes(lista)
    expect(comanda).toMatchObject({ status: 'NEW', completedAt: null, sentAt: mandada, hadDisplay: true })
    expect(comanda.items[0].readyTimes).toEqual([lista, lista])

    const otraVez = hace(5)
    await cola([marcaDeFolio(comanda.sourceKey, 'BUMP', otraVez)], { deviceId: 'pantalla' })
    const despues = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: comanda.id }, include: { items: true } })
    expect(despues).toMatchObject({ status: 'COMPLETED', completedAt: otraVez })
    expect(despues.items[0].readyTimes).toEqual([lista, lista])
  })

  it('en mostrador también: la venta cobrada sin internet entra a la hora de su cobro, con la hora en que la cocina la marcó', async () => {
    const [cobrada, lista] = [hace(40), hace(25)]
    const orderId = await venta()
    const { externalId } = await prisma.order.findUniqueOrThrow({ where: { id: orderId } })
    await cola([marcaDeFolio(`sale:${externalId}:${normal.cocina}`, 'BUMP', lista)], { deviceId: 'pantalla' })
    await cobrar(orderId, { isOfflineReplay: true, createdAtLocal: cobrada.getTime() })
    const comanda = (await comandas(orderId)).find(k => k.items.length)!
    expect(comanda).toMatchObject({ status: 'NEW', completedAt: null, sentAt: cobrada })
    expect(comanda.items[0].readyTimes).toEqual([lista])
  })

  it('«Listo» unos segundos antes de la ronda (dos aparatos) queda en la hora de la ronda; más de un minuto antes no se cree', async () => {
    const { comanda, mandada } = await marcadaAntes(hace(40.5))
    expect(comanda.items[0].readyTimes).toEqual([mandada, mandada])
    expect((await marcadaAntes(hace(42))).comanda.items[0].readyTimes).toEqual([])
  })

  it.each([
    ['sin tiempos', {}, {}, true],
    ['con tiempos', {}, { serviceCourse: INMEDIATO }, true],
    ['con tiempos y la pantalla ya apagada', { pantalla: false }, { serviceCourse: INMEDIATO }, false],
  ])(
    'el papel, %s: la cocina ve todo como nuevo; lo de esa venta dice a qué hora salió, lo que se le agrega después no',
    async (_caso, como, renglon, hadDisplay) => {
      const suNegocio = await negocio(como)
      const { venueId, cocina, taco: productId } = suNegocio
      const [externalId, impresa] = [randomUUID(), hace(39)]
      await cola([marcaDeFolio(`sale:${externalId}:${cocina}`, 'FALLBACK_PRINTED', impresa)], { venueId })
      const orderId = await venta(hace(40), { externalId }, suNegocio, renglon)
      const armar = (tocada: Date) =>
        peticion(() => {
          tocar(tocada)
          return authorKitchenTickets({ venueId, orderId, trigger: 'PAID' })
        })
      await armar(hace(40))
      // En mostrador, todo lo de la venta comparte folio: el del aviso del papel.
      await prisma.orderItem.create({
        data: { orderId, productId, productName: 'Taco', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50, ...renglon },
      })
      await armar(hace(34))

      const suyas = (await comandas(orderId)).filter(k => k.items.length)
      expect(suyas.map(k => [k.status, k.fallbackPrintedAt, k.paperAt, k.hadDisplay, k.items[0].readyTimes])).toEqual([
        ['NEW', null, impresa, hadDisplay, []],
        ['NEW', null, null, hadDisplay, []],
      ])
      expect((await tablero(venueId)).ids).toEqual(suyas.map(k => k.id))
    },
  )

  it('el papel, con tiempos: queda UNA comanda, con su folio, la hora de la venta y la del papel; el historial la dice «En papel»', async () => {
    const suNegocio = await negocio()
    const { venueId, cocina } = suNegocio
    const [externalId, cobrada, impresa] = [randomUUID(), hace(40), hace(39)]
    const sourceKey = `sale:${externalId}:${cocina}`
    await cola([marcaDeFolio(sourceKey, 'FALLBACK_PRINTED', impresa)], { venueId })
    const orderId = await venta(new Date(), { externalId }, suNegocio, { serviceCourse: INMEDIATO })
    await cobrar(orderId, { isOfflineReplay: true, createdAtLocal: cobrada.getTime() }, venueId)

    // Todas las del negocio: la cabecera vacía que dejó el aviso también contaría.
    const suyas = await prisma.kdsOrder.findMany({ where: { venueId } })
    expect(suyas).toMatchObject([{ orderId, sourceKey, sentAt: cobrada, paperAt: impresa }])
    expect((await leerHistorialDeCocina(venueId)).rows).toMatchObject([
      { id: suyas[0].id, entro: cobrada, estado: 'EN_PAPEL', lista: null },
    ])
  })

  it.each([
    ['«Listo»', 'BUMP'],
    ['el papel', 'FALLBACK_PRINTED'],
  ] as const)('%s: si la venta se arma justo cuando la marca deja su cabecera, también se lleva la hora', async (_caso, action) => {
    const orderId = await cuentaDeMesa()
    const suya = ronda(orderId, hace(40))
    const marcada = hace(25)
    // La cabecera ya está guardada y falta lo que sigue: ahí llega la venta de la otra tablet.
    const { updateMany } = prisma.kdsOrder
    const espia = jest.spyOn(prisma.kdsOrder, 'updateMany').mockImplementationOnce((async (args: Prisma.KdsOrderUpdateManyArgs) => {
      await cola([suya])
      return updateMany(args)
    }) as never)
    await cola([marcaDeFolio(`round:${suya.id}:${normal.cocina}`, action, marcada)], { deviceId: 'pantalla' })
    espia.mockRestore()

    const comanda = (await comandas(orderId)).find(k => k.items.length)!
    expect(action === 'BUMP' ? comanda.items[0].readyTimes : [comanda.paperAt]).toEqual([marcada])
  })

  it('con tiempos, la marca de la comanda entera no dice nada de cada producto', async () => {
    const { comanda, mandada } = await marcadaAntes(hace(25), { serviceCourse: INMEDIATO })
    expect(comanda.items[0]).toMatchObject({ releasedTimes: [mandada, mandada], readyTimes: [] })
  })

  it('si la comanda de ese folio ya tenía productos, lo que se agrega nace sin hora: la marca no dice si lo cubría', async () => {
    const orderId = await venta() // En mostrador, todo lo de la venta comparte folio.
    await authorKitchenTickets({ venueId: normal.venueId, orderId, trigger: 'ROUND' })
    const [{ sourceKey }] = await comandas(orderId)
    await cola([marcaDeFolio(sourceKey, 'BUMP', hace(20))], { deviceId: 'pantalla' })
    await prisma.orderItem.create({
      data: { orderId, productId: normal.taco, productName: 'Taco', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50 },
    })
    await cobrar(orderId, { isOfflineReplay: true, createdAtLocal: hace(30).getTime() })
    expect((await comandas(orderId)).map(k => k.items.map(i => i.readyTimes))).toEqual([[[]], [[]]])
  })
})

describe('lo que salió en papel porque ninguna pantalla contestó', () => {
  const papel = (sourceKey: string | null, impresa: Date) => marcaDeFolio(sourceKey, 'FALLBACK_PRINTED', impresa)

  it('con tiempos: guarda la hora de la marca y nada más cambia, ni en la comanda ni en la pantalla', async () => {
    const { orderId, comanda } = await conTiempos()
    const antes = await tablero()
    expect(antes.ids).toContain(comanda.id)

    const impresa = hace(30)
    await cola([papel(comanda.sourceKey, impresa)])
    // La comanda completa: tampoco `updatedAt`, que el archivo de la madrugada lee como su último cambio.
    expect(await comandas(orderId)).toEqual([{ ...comanda, paperAt: impresa }])
    expect(await tablero()).toEqual(antes)
  })

  it('la misma marca otra vez, y otra de otro aparato, no mueven la hora', async () => {
    const { orderId, comanda } = await conTiempos()
    const impresa = hace(30)
    const suya = papel(comanda.sourceKey, impresa)
    await cola([suya])
    await cola([suya])
    await cola([papel(comanda.sourceKey, hace(35))], { deviceId: 'tablet-b' })
    expect(await comandas(orderId)).toEqual([{ ...comanda, paperAt: impresa }])
  })

  it('sin tiempos sale de la pantalla, como siempre; la que la cocina ya empezó se queda, y las dos lo dicen', async () => {
    const orderId = await cuentaDeMesa()
    await cola([ronda(orderId, hace(40)), ronda(orderId, hace(35))])
    const [nueva, empezada] = await comandas(orderId)
    await updateKdsOrderStatus(normal.venueId, empezada.id, 'PREPARING')

    const impresa = hace(30)
    await cola([papel(nueva.sourceKey, impresa), papel(empezada.sourceKey, impresa)])
    expect((await comandas(orderId)).map(k => [k.status, k.fallbackPrintedAt, k.paperAt])).toEqual([
      ['NEW', impresa, impresa],
      ['PREPARING', null, impresa],
    ])
    const { ids } = await tablero()
    expect([ids.includes(nueva.id), ids.includes(empezada.id)]).toEqual([false, true])
  })

  it('el mismo folio en otro negocio no recibe nada', async () => {
    const { orderId, comanda } = await conTiempos()
    const { venueId } = await negocio()
    const impresa = hace(30)
    await cola([papel(comanda.sourceKey, impresa)], { venueId })
    expect((await prisma.kdsOrder.findMany({ where: { venueId } })).map(k => k.paperAt)).toEqual([impresa])
    expect(await comandas(orderId)).toEqual([comanda])
  })
})

describe('lo cancelado pasa a su propia lista', () => {
  it('una cuenta con 130 comandas: salen todas de la cocina, se guardan con sus productos y se avisa de las mismas de siempre', async () => {
    const orderId = randomUUID()
    const suyas = await Promise.all(
      Array.from({ length: 130 }, (_, i) =>
        enCocina(normal, {
          orderId,
          sourceKey: `round:${randomUUID()}:none`,
          sentAt: hace(200 - i),
          tableNumber: `${i}`,
          // A una de cada dos ya le habían borrado su estación.
          ...(i % 2 && { printStationId: null, stationName: 'Barra' }),
        }),
      ),
    )
    suyas.sort((a, b) => (a.id < b.id ? -1 : 1))
    const ids = suyas.map(k => k.id)
    // La de otra cuenta y la de otro negocio no se tocan.
    const ajenas = [await enCocina(), await enCocina(await negocio(), { orderId })]
    const antes = Date.now()

    expect(await retirar(orderId)).toEqual({ kdsOrderIds: ids, kdsOrderItemIds: suyas.flatMap(k => k.items.map(i => i.id)).sort() })

    expect(await prisma.kdsOrder.count({ where: { id: { in: ids } } })).toBe(0)
    expect(await prisma.kdsOrderItem.count({ where: { kdsOrderId: { in: ids } } })).toBe(0)
    expect(await prisma.kdsOrder.count({ where: { id: { in: ajenas.map(k => k.id) } } })).toBe(2)
    const guardadas = await canceladas(orderId)
    expect(guardadas.map(k => k.id)).toEqual(ids)
    guardadas.forEach(({ cancelledAt, items, ...comoEstaba }, i) => {
      expect(suyas[i]).toMatchObject(comoEstaba)
      expect(items).toEqual(suyas[i].items)
      expect(cancelledAt.getTime()).toBeGreaterThanOrEqual(antes) // en UTC, como lo demás, aunque la base tenga otra zona
    })
  })

  it('lo que lleva tiempos y lo que la cocina ya terminó se quedan donde están, como siempre, con sus horas', async () => {
    const orderId = await cuentaDeMesa()
    await cola([ronda(orderId, hace(40), { quantity: 2, serviceCourse: INMEDIATO }), ronda(orderId, hace(35)), ronda(orderId, hace(30))])
    const [porProducto, terminada, pendiente] = await comandas(orderId)
    const [unaPieza, entera] = [hace(25), hace(20)]
    const [{ id, releasedTimes }] = porProducto.items
    await cola([
      marca(orderId, id, 'START', 0, hace(28)),
      marca(orderId, id, 'READY', 1, unaPieza),
      marcaDeFolio(terminada.sourceKey, 'BUMP', entera),
    ])

    await cancelOrder(normal.venueId, orderId, 'Se fue')
    expect(await comandas(orderId)).toMatchObject([
      { id: porProducto.id, status: 'COMPLETED', items: [{ id, preparation: { CANCELLED: 2 }, releasedTimes, readyTimes: [unaPieza] }] },
      { id: terminada.id, status: 'COMPLETED', completedAt: entera, items: [{ productName: 'Taco' }] },
    ])
    expect((await canceladas(orderId)).map(k => k.id)).toEqual([pendiente.id])
  })

  it('un pedido de plataforma ya terminado que se cancela guarda a qué hora quedó listo, y nada de su cliente', async () => {
    const { externalId, orderId } = await deRappi()
    const lista = hace(5)
    await prisma.kdsOrder.updateMany({ where: { orderId }, data: { status: 'COMPLETED', completedAt: lista } })
    const [comanda] = await comandas(orderId)
    expect([comanda.customerName, comanda.customerContact]).toEqual(['Clienta Secreta', 'tel-secreto · PIN pin-secreto'])

    await cancelDeliveryOrder(externalId, 'RAPPI', 'Lo canceló el cliente')
    expect(await comandas(orderId)).toEqual([])
    const guardadas = await canceladas(orderId)
    expect(guardadas).toMatchObject([
      { id: comanda.id, sentAt: comanda.sentAt, completedAt: lista, hadDisplay: true, items: [{ productName: 'Taco', quantity: 2 }] },
    ])
    expect(JSON.stringify(guardadas)).not.toMatch(/secret/i)
  })

  it('«Listo» que la cocina regresó por la ruta de siempre, que no borra la hora, y luego se cancela: la lista no la trae', async () => {
    const orderId = await cuentaDeMesa()
    await cola([ronda(orderId, hace(10))])
    const [{ id }] = await comandas(orderId)
    await updateKdsOrderStatus(normal.venueId, id, 'COMPLETED')
    await updateKdsOrderStatus(normal.venueId, id, 'NEW')
    await cancelOrder(normal.venueId, orderId, 'Se fue')
    expect(await canceladas(orderId)).toMatchObject([{ id, completedAt: null }])
  })

  describe('la cocina la marca justo cuando se cancela', () => {
    const lista = hace(3)
    /** La marca de la cocina, sin confirmar todavía: la misma escritura del servicio, que no abre transacción. */
    const escribir = (orderId: string, data: Prisma.KdsOrderUpdateManyMutationInput) =>
      prisma.$transaction(async tx => tx.kdsOrder.updateMany({ where: { orderId }, data }))
    /** La primera se queda con sus candados hasta que se ve que la segunda la espera. Contesta cómo terminó cada una. */
    async function cruzar(primera: () => Promise<unknown>, segunda: () => Promise<unknown>) {
      const aparcada = aparcarLaSiguienteTransaccion(prisma)
      const lasDos: Promise<unknown>[] = []
      let fin: PromiseSettledResult<unknown>[] = []
      try {
        lasDos.push(enEspera(primera()))
        const pid = await aTiempo(aparcada.pid, 10_000, 'la primera no llegó al final')
        lasDos.push(enEspera(segunda()))
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"KdsOrder"/ })).not.toBeNull()
      } finally {
        aparcada.soltar()
        aparcada.restaurar()
        fin = await Promise.allSettled(lasDos)
      }
      return fin.map(r => r.status)
    }
    const donde = async (orderId: string) => ({
      enCocina: (await comandas(orderId)).map(k => [k.status, k.completedAt, k.items.length]),
      canceladas: (await canceladas(orderId)).map(k => [k.completedAt, (k.items as unknown[]).length]),
    })

    it('«Listo» y luego se cancela la cuenta: se queda en la cocina, terminada y con su producto', async () => {
      const orderId = await cuentaDeMesa()
      await cola([ronda(orderId, hace(10))])
      const fin = await cruzar(
        () => escribir(orderId, { status: 'COMPLETED', completedAt: lista }),
        () => cancelOrder(normal.venueId, orderId, 'Se fue'),
      )
      expect(fin).toEqual(['fulfilled', 'fulfilled'])
      expect(await donde(orderId)).toEqual({ enCocina: [['COMPLETED', lista, 1]], canceladas: [] })
    })

    it('se cancela la cuenta y luego «Listo»: queda sólo en la lista', async () => {
      const orderId = await cuentaDeMesa()
      await cola([ronda(orderId, hace(10))])
      const [{ id }] = await comandas(orderId)
      const fin = await cruzar(
        () => cancelOrder(normal.venueId, orderId, 'Se fue'),
        () => bumpKdsOrder(normal.venueId, id),
      )
      expect(fin).toEqual(['fulfilled', 'rejected']) // como hoy: esa comanda ya no existe
      expect(await donde(orderId)).toEqual({ enCocina: [], canceladas: [[null, 1]] })
    })

    it('«Deshacer» y luego se cancela el pedido de plataforma: queda sólo en la lista, sin hora de «Listo»', async () => {
      const { externalId, orderId } = await deRappi()
      await escribir(orderId, { status: 'COMPLETED', completedAt: lista })
      const fin = await cruzar(
        () => escribir(orderId, { status: 'NEW', completedAt: null }),
        () => cancelDeliveryOrder(externalId, 'RAPPI'),
      )
      expect(fin).toEqual(['fulfilled', 'fulfilled'])
      expect(await donde(orderId)).toEqual({ enCocina: [], canceladas: [[null, 1]] })
    })

    it('se cancela el pedido de plataforma y luego «Deshacer»: queda sólo en la lista, con su hora', async () => {
      const { externalId, orderId } = await deRappi()
      await escribir(orderId, { status: 'COMPLETED', completedAt: lista })
      const [{ id }] = await comandas(orderId)
      const fin = await cruzar(
        () => cancelDeliveryOrder(externalId, 'RAPPI'),
        () => recallKdsOrder(normal.venueId, id),
      )
      expect(fin).toEqual(['fulfilled', 'rejected'])
      expect(await donde(orderId)).toEqual({ enCocina: [], canceladas: [[lista, 1]] })
    })
  })

  it('un negocio demo con canceladas en la lista se borra igual', async () => {
    const suNegocio = await negocio()
    const { venueId } = suNegocio
    await prisma.venue.update({ where: { id: venueId }, data: { status: 'LIVE_DEMO' } })
    const { orderId } = await enCocina(suNegocio)
    await retirar(orderId!, venueId)
    expect(await canceladas(orderId!)).toHaveLength(1)

    const demo = await prisma.staff.create({ data: { email: `demo-${SUF}@example.test`, firstName: 'Demo', lastName: 'Prueba' } })
    const { id } = await prisma.liveDemoSession.create({
      data: { sessionId: randomUUID(), venueId, staffId: demo.id, expiresAt: hace(60) },
    })
    await deleteDisposableDemoSession({ id, venueId, staffId: demo.id })
    expect(await prisma.venue.count({ where: { id: venueId } })).toBe(0)
    expect(await canceladas(orderId!)).toEqual([])
  })
})

describe('lo que se separa y la estación que se borra', () => {
  it('unir, separar y volver a unir: cada parte nombra a la primera comanda y conserva la hora, la mesa, la pantalla y el papel', async () => {
    const orderId = await cuentaDeMesa()
    await cola([intento('ADD_ITEMS', { orderId, items: [1, 2, 3, 4].map(quantity => ({ productId: normal.taco, quantity })) }, hace(40))])
    const [primera] = await comandas(orderId)
    const suyo = { sentAt: primera.sentAt, tableNumber: 'Barra 3', hadDisplay: false, stationName: 'Barra', paperAt: hace(38) }
    await prisma.kdsOrder.update({ where: { id: primera.id }, data: suyo })

    /** Separa esos productos y une lo separado a otra mesa: su parte de la comanda se va con ellos. */
    const mudar = async (de: string, productos: string[]) => {
      const { created } = await splitOrderItems(normal.venueId, de, productos)
      const otraMesa = await cuentaDeMesa()
      await mergeOrders(normal.venueId, otraMesa, created.id)
      return otraMesa
    }
    const [queda, separado, ...dos] = primera.items.map(i => i.orderItemId!)
    const segunda = await mudar(orderId, dos)
    const tercera = await mudar(segunda, dos.slice(1))

    for (const cuentaNueva of [segunda, tercera]) {
      const partes = await comandas(cuentaNueva)
      expect(partes).toMatchObject([{ ...suyo, items: [{ productName: 'Taco' }] }])
      expect(partes[0].sourceKey).toMatch(new RegExp(`^order:[^:]+:de:${primera.id}:[0-9a-f]{8}$`))
    }
    expect(await comandas(orderId)).toMatchObject([{ id: primera.id, sourceKey: primera.sourceKey }])

    // Al cancelar la primera cuenta, lo ya separado se muda con la suya y lo demás sale: se avisa de las dos comandas.
    const { created } = await splitOrderItems(normal.venueId, orderId, [separado])
    const { kdsOrderIds, kdsOrderItemIds } = await retirar(orderId)
    const [mudada] = await comandas(created.id)
    expect(new Set(kdsOrderIds)).toEqual(new Set([primera.id, mudada.id]))
    expect(kdsOrderItemIds).toEqual([primera.items.find(i => i.orderItemId === queda)!.id])
    expect((await canceladas(orderId)).map(k => k.id)).toEqual([primera.id])
  })

  it('borrar la estación deja su nombre en sus comandas, también en las canceladas que ya estaban en la lista; las de otra no cambian', async () => {
    const suNegocio = await negocio()
    const { venueId, cocina } = suNegocio
    const barra = await prisma.printStation.create({ data: { venueId, name: 'Barra' } })
    for (const estacion of [cocina, barra.id]) {
      await enCocina({ ...suNegocio, cocina: estacion })
      const { orderId } = await enCocina({ ...suNegocio, cocina: estacion })
      await retirar(orderId!, venueId)
    }
    const todas = () => {
      const suyas = { where: { venueId }, orderBy: { id: 'asc' }, take: 10 } as const
      return Promise.all([prisma.kdsOrder.findMany(suyas), prisma.kdsCancelledOrder.findMany(suyas)])
    }
    const antes = await todas()
    expect(antes.map(k => k.length)).toEqual([2, 2])

    await deleteStation(venueId, cocina, staffId)
    // Completas: tampoco `updatedAt`, que el archivo de la madrugada lee como su último cambio.
    expect(await todas()).toEqual(
      antes.map(lista => lista.map(k => (k.printStationId === cocina ? { ...k, printStationId: null, stationName: 'Cocina' } : k))),
    )
  })
})

describe('una cantidad imposible', () => {
  // Se comparan los largos: un millón de fechas en el mensaje de error tumbaría la prueba.
  it.each([
    [999, 999],
    [1_000, 0],
    [1_000_000, 0],
  ])('%i piezas de un producto: la comanda, sus marcas y el relleno entran igual, con %i horas', async (quantity, horas) => {
    const orderId = await cuentaDeMesa()
    await cola([ronda(orderId, hace(10), { quantity, serviceCourse: INMEDIATO })])
    const { id } = (await comandas(orderId))[0].items[0]
    await cola([marca(orderId, id, 'START', 0, hace(8), quantity), marca(orderId, id, 'READY', 1, hace(5), quantity)])
    const alMarcar = await horasDe(id)
    const { comanda: yaLista } = await marcadaAntes(hace(25), { quantity })

    await prisma.kdsOrderItem.update({ where: { id }, data: { releasedTimes: [], readyTimes: [] } })
    await rellenar()
    const alRellenar = await horasDe(id)
    expect(
      [alMarcar.releasedTimes, alMarcar.readyTimes, yaLista.items[0].readyTimes, alRellenar.releasedTimes, alRellenar.readyTimes].map(
        h => h.length,
      ),
    ).toEqual([horas, horas, horas, horas, horas])
  })
})

describe('el relleno de lo que ya existía', () => {
  it('toma sus horas de la bitácora, no toca lo que ya guardó la suya y correrlo otra vez no cambia nada', async () => {
    const { venueId, cocina, taco } = await negocio()
    const a = (hora: string) => new Date(`2026-12-10T${hora}:00-06:00`)
    const tableId = (await prisma.table.create({ data: { venueId, number: '1', capacity: 4, qrCode: randomUUID() } })).id
    const enCocina = async (...platillos: Record<string, unknown>[]) => {
      const orderId = await cuenta(tableId, venueId)
      await cola([intento('ADD_ITEMS', { orderId, items: platillos.map(p => ({ productId: taco, ...p })) }, hace(5))], { venueId })
      const [comanda] = await comandas(orderId)
      return { orderId, comanda }
    }

    // Las marcas las escribe el servicio de siempre; la bitácora guarda la llegada, que aquí se cambia por la hora del caso.
    const { orderId, comanda } = await enCocina({ quantity: 2, serviceCourse: SEGUNDO }, { quantity: 1, serviceCourse: INMEDIATO })
    const sopa = comanda.items.find(i => i.quantity === 2)!.id
    const agua = comanda.items.find(i => i.quantity === 1)!.id
    const marcar = async (id: string, hora: string, ...acciones: string[]) => {
      const desde = new Date()
      for (const action of acciones) {
        const { preparationRevision } = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id } })
        const items = [{ id, expectedRevision: preparationRevision, quantity: 1, ...(action === 'REOPEN' && { from: 'READY' }) }]
        await applyKitchenPreparation(venueId, orderId, { action, items, reason: 'Prueba' }, staffId)
      }
      await prisma.activityLog.updateMany({
        where: { venueId, entityId: orderId, createdAt: { gte: desde } },
        data: { createdAt: a(hora) },
      })
    }
    await marcar(agua, '14:10', 'START', 'READY')
    await marcar(sopa, '14:05', 'RELEASE')
    await marcar(sopa, '14:19', 'RELEASE')
    await marcar(sopa, '14:25', 'START', 'READY')
    await marcar(sopa, '14:26', 'REOPEN')
    await marcar(sopa, '14:30', 'START', 'READY')
    await marcar(sopa, '14:35', 'CANCEL')

    // Una de antes de prender la pantalla, otra de cuando estuvo apagada y una más que ya nació con sus horas.
    const { comanda: antes } = await enCocina({ quantity: 1 })
    const { comanda: apagada } = await enCocina({ quantity: 1 })
    const { comanda: nueva } = await enCocina({ quantity: 1 })
    await prisma.printStation.update({ where: { id: cocina }, data: { kitchenDisplaySince: a('17:00') } })
    const interruptor = (hora: string, enabled: boolean) => ({
      venueId,
      entity: 'PrintStation',
      entityId: cocina,
      action: 'PRINT_STATION_KITCHEN_DISPLAY_SET',
      data: { enabled, previous: !enabled },
      createdAt: a(hora),
    })
    await prisma.activityLog.createMany({ data: [interruptor('08:00', true), interruptor('16:00', false), interruptor('17:00', true)] })
    const comoAntes = (id: string, entro: string) =>
      prisma.kdsOrder.update({
        where: { id },
        data: {
          createdAt: a(entro),
          hadDisplay: null,
          items: { updateMany: { where: {}, data: { releasedTimes: [], readyTimes: [] } } },
        },
      })
    await comoAntes(comanda.id, '14:00')
    await comoAntes(antes.id, '07:00')
    await comoAntes(apagada.id, '16:30')

    const quedo = async () =>
      (
        await prisma.kdsOrder.findMany({
          where: { venueId },
          include: { items: { orderBy: { quantity: 'asc' } } },
          orderBy: { sentAt: 'asc' },
          take: 20,
        })
      ).map(k => ({ id: k.id, sentAt: k.sentAt, hadDisplay: k.hadDisplay, piezas: k.items.map(i => [i.releasedTimes, i.readyTimes]) }))
    const esperado = [
      { id: antes.id, sentAt: a('07:00'), hadDisplay: false, piezas: [[[], []]] },
      {
        id: comanda.id,
        sentAt: a('14:00'),
        hadDisplay: true,
        piezas: [
          [[a('14:00')], [a('14:10')]],
          [[a('14:05'), a('14:19')], [a('14:30')]],
        ],
      },
      { id: apagada.id, sentAt: a('16:30'), hadDisplay: false, piezas: [[[], []]] },
      { id: nueva.id, sentAt: nueva.sentAt, hadDisplay: true, piezas: [[[], []]] },
    ]
    await rellenar()
    expect(await quedo()).toEqual(esperado)
    await rellenar()
    expect(await quedo()).toEqual(esperado)
  })

  it('quien ya guardó a qué hora se soltó la conserva; si le falta la de «Listo», toma sólo ésa', async () => {
    const [soltada, llegada, lista] = [hace(30), hace(20), hace(10)]
    const sinListo = await conTiempos()
    const conListo = await conTiempos()
    for (const { orderId, id } of [sinListo, conListo]) await cola([marca(orderId, id, 'RELEASE', 0, soltada, 2)])
    await cola([
      marca(conListo.orderId, conListo.id, 'START', 1, hace(11), 2),
      marca(conListo.orderId, conListo.id, 'READY', 2, hace(11), 2),
    ])

    // La bitácora guarda la llegada. «Listo» la marcó la versión anterior, en los minutos en que conviven: su hora sólo está ahí.
    const deEstas = { venueId: normal.venueId, entityId: { in: [sinListo.orderId, conListo.orderId] } }
    await prisma.activityLog.updateMany({ where: deEstas, data: { createdAt: llegada } })
    await prisma.activityLog.updateMany({ where: { ...deEstas, action: 'KITCHEN_READY' }, data: { createdAt: lista } })
    await prisma.kdsOrderItem.update({ where: { id: conListo.id }, data: { readyTimes: [] } })

    await rellenar()
    expect(await horasDe(sinListo.id)).toEqual({ releasedTimes: [soltada, soltada], readyTimes: [] })
    expect(await horasDe(conListo.id)).toEqual({ releasedTimes: [soltada, soltada], readyTimes: [lista, lista] })
  })

  it('el papel toma la hora más vieja que quedó, la de la comanda o la de su marca en la cola; correrlo otra vez no cambia nada', async () => {
    const { venueId } = await negocio()
    const [vieja, propia, reciente] = [hace(90), hace(75), hace(60)]
    /** Una comanda de antes de guardar `paperAt`, con las marcas que la cola conserva de su folio. */
    const deAntes = async (marcas: ['BUMP' | 'FALLBACK_PRINTED', Date][], data: { fallbackPrintedAt?: Date; paperAt?: Date } = {}) => {
      const sourceKey = `round:${randomUUID()}:none`
      const { id } = await prisma.kdsOrder.create({ data: { venueId, sourceKey, orderNumber: 'X', hadDisplay: true } })
      for (const [action, llego] of marcas) {
        const suya = marcaDeFolio(sourceKey, action, llego)
        await cola([suya], { venueId })
        await prisma.posSyncIntent.updateMany({ where: { venueId, idempotencyKey: suya.id }, data: { createdAt: llego } })
      }
      return prisma.kdsOrder.update({ where: { id }, data: { fallbackPrintedAt: null, paperAt: null, ...data } })
    }
    const enLaCola = await deAntes([['FALLBACK_PRINTED', vieja]])
    const casos = [
      [enLaCola, vieja],
      [await deAntes([], { fallbackPrintedAt: vieja }), vieja],
      [await deAntes([['FALLBACK_PRINTED', reciente]], { fallbackPrintedAt: vieja }), vieja],
      [await deAntes([['FALLBACK_PRINTED', vieja]], { fallbackPrintedAt: reciente }), vieja],
      [await deAntes([['BUMP', vieja]]), null],
      [await deAntes([['FALLBACK_PRINTED', vieja]], { paperAt: propia }), propia],
      // El mismo folio, en otro negocio.
      [
        await prisma.kdsOrder.create({
          data: { venueId: normal.venueId, sourceKey: enLaCola.sourceKey, orderNumber: 'X', hadDisplay: true },
        }),
        null,
      ],
    ] as const
    await cola([marcaDeFolio(null, 'FALLBACK_PRINTED', vieja)], { venueId }) // Ilegible: la cola sólo guarda que la ignoró.

    const quedo = () => Promise.all(casos.map(([{ id }]) => prisma.kdsOrder.findUniqueOrThrow({ where: { id } })))
    const esperado = casos.map(([comanda, paperAt]) => ({ ...comanda, paperAt }))
    await rellenar()
    expect(await quedo()).toEqual(esperado)
    await rellenar()
    expect(await quedo()).toEqual(esperado)
  })
})
