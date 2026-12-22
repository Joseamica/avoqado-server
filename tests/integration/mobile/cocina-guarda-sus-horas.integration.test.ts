/**
 * La comanda y cada pieza guardan su hora cuando pasa (hz:nube0000:na45839e). Postgres de verdad y los servicios de verdad: la cola, el
 * cobro, el armado, las marcas y el relleno de lo que ya existía. El reloj es el de ahora: cada toque se dice «hace N minutos».
 */
import { readFileSync } from 'fs'
import { randomUUID } from 'crypto'
import path from 'path'
import type { Request, Response } from 'express'
import type { Prisma } from '@prisma/client'
import { runWithContext, type ExecutionContext } from '@/observability/executionContext'
import { applyKitchenPreparation, finishPreparationTicket, recallPreparationTicket } from '@/services/kds/kitchenPreparation.service'
import { authorKitchenTickets } from '@/services/kds/kitchenTicketAuthoring.service'
import { bumpKdsOrder, updateKdsOrderStatus } from '@/services/mobile/kds.mobile.service'
import { payCashOrder } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { cajaDelCobroDelCuerpo, marcarCobroDeLaPeticion } from '@/services/shared/cajaDelCobro'
import { moveOrderToTable } from '@/services/tpv/table.tpv.service'
import prisma from '@/utils/prismaClient'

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
const cobrar = (orderId: string, cuerpo: { isOfflineReplay?: true; createdAtLocal?: number } = {}) =>
  peticion(() => {
    cajaDelCobroDelCuerpo({ body: cuerpo } as Request, {} as Response, jest.fn())
    return payCashOrder(normal.venueId, orderId, { amount: 5000, staffId, idempotencyKey: randomUUID(), ...cuerpo })
  })

const comandas = (orderId: string) =>
  prisma.kdsOrder.findMany({ where: { orderId }, include: { items: true }, orderBy: { sentAt: 'asc' }, take: 20 })

/** Una cuenta de mesa con dos piezas del segundo tiempo (retenidas), mandadas hace 40 minutos. */
async function conTiempos() {
  const orderId = await cuentaDeMesa()
  await cola([ronda(orderId, hace(40), { quantity: 2, serviceCourse: SEGUNDO })])
  const [comanda] = await comandas(orderId)
  return { orderId, comanda, id: comanda.items[0].id }
}
const horasDe = (id: string) => prisma.kdsOrderItem.findUniqueOrThrow({ where: { id }, select: { releasedTimes: true, readyTimes: true } })

/** Dos piezas mandadas hace 40 minutos sin internet, y la marca de la pantalla de cocina sube antes que ellas. */
async function marcadaAntes(action: 'BUMP' | 'FALLBACK_PRINTED', tocada: Date, renglon: Record<string, unknown> = {}) {
  const orderId = await cuentaDeMesa()
  const mandada = hace(40)
  const suya = ronda(orderId, mandada, { quantity: 2, ...renglon })
  await cola([marcaDeFolio(`round:${suya.id}:${normal.cocina}`, action, tocada)], { deviceId: 'pantalla' })
  await cola([suya])
  // La cabecera que dejó la marca se queda sin productos: la que importa es la otra.
  return { mandada, comanda: (await comandas(orderId)).find(k => k.items.length)! }
}

const RELLENO = path.resolve(process.cwd(), 'prisma/migrations/20261222100100_cocina_guarda_sus_horas_relleno/migration.sql')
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

  it('la pieza que se suma a un producto ya mandado entra a su hora, no a la de la primera vez', async () => {
    const orderId = await venta()
    await authorKitchenTickets({ venueId: normal.venueId, orderId, trigger: 'ROUND' })
    await prisma.orderItem.updateMany({ where: { orderId }, data: { quantity: 2, sentToKitchenAt: hace(20) } })
    const cobrada = hace(4)
    await cobrar(orderId, { isOfflineReplay: true, createdAtLocal: cobrada.getTime() })
    expect((await comandas(orderId)).map(k => k.sentAt)).toContainEqual(cobrada)
    expect(await comandas(orderId)).toHaveLength(2)
  })

  it('si nadie espera el armado y ya empezó el siguiente intento de la cola, la comanda lleva la hora del suyo', async () => {
    const orderId = await venta()
    const suya = hace(15)
    const tocar = (hora: Date) => marcarCobroDeLaPeticion({ cajaDelCobro: null, deLaCola: true, createdAtLocal: hora.getTime() })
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

  it.each(['el barrido', 'la siguiente ronda'])(
    'una ronda que se quedó sin comanda la rescata %s, con la hora en que se mandó',
    async quien => {
      const orderId = await cuentaDeMesa()
      await cola([ronda(orderId, hace(30))])
      // El reinicio entre el commit de la ronda y el armado: enviada, con la marca puesta y sin comanda.
      const mandada = hace(6)
      await prisma.kdsOrder.deleteMany({ where: { orderId } })
      await prisma.orderItem.updateMany({ where: { orderId }, data: { sentToKitchenAt: mandada } })
      await prisma.order.update({ where: { id: orderId }, data: { kitchenPendingAt: hace(5) } })

      const otra = hace(2)
      if (quien === 'el barrido') await authorKitchenTickets({ venueId: normal.venueId, orderId, trigger: 'SWEEP' })
      else await cola([ronda(orderId, otra)])
      expect((await comandas(orderId)).map(k => k.sentAt)).toEqual(quien === 'el barrido' ? [mandada] : [mandada, otra])
    },
  )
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
    expect((await comandas(orderId)).map(k => [k.status, k.completedAt])).toEqual([['COMPLETED', lista]])
  })
})

describe('la marca que sube antes que su venta', () => {
  it('«Listo»: la cocina la vuelve a ver como nueva, y cada pieza ya guarda la hora en que se marcó, aunque la marquen otra vez', async () => {
    const lista = hace(25)
    const { comanda, mandada } = await marcadaAntes('BUMP', lista)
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
    const { comanda, mandada } = await marcadaAntes('BUMP', hace(40.5))
    expect(comanda.items[0].readyTimes).toEqual([mandada, mandada])
    expect((await marcadaAntes('BUMP', hace(42))).comanda.items[0].readyTimes).toEqual([])
  })

  it('el papel: la cocina la vuelve a ver, pero el historial no la cuenta', async () => {
    const { comanda } = await marcadaAntes('FALLBACK_PRINTED', hace(39))
    expect(comanda).toMatchObject({ status: 'NEW', fallbackPrintedAt: null, hadDisplay: false })
    expect(comanda.items[0].readyTimes).toEqual([])
  })

  it('con tiempos, la marca de la comanda entera no dice nada de cada producto', async () => {
    const { comanda, mandada } = await marcadaAntes('BUMP', hace(25), { serviceCourse: INMEDIATO })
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
    const { comanda: yaLista } = await marcadaAntes('BUMP', hace(25), { quantity })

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
})
