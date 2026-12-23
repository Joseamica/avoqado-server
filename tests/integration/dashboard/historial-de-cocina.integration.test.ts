/**
 * Historial de comandas de cocina (hz:nube0000:na45839e) contra Postgres de verdad: qué hora es cuál, qué comandas cuentan, los números
 * de arriba, la búsqueda y el orden. Todo lo hacen los servicios de la cocina, la caja y la cola, cada cosa a la hora de su caso (`aLas`):
 * a mano sólo se quita lo que una versión anterior no guardaba.
 */
import { randomUUID } from 'crypto'
import { runWithContext, type ExecutionContext } from '@/observability/executionContext'
import { leerHistorialDeCocina, type FiltrosDeHistorialDeCocina } from '@/services/dashboard/historialDeCocina.service'
import { deleteStation, setKitchenDisplay, updateStation } from '@/services/dashboard/printStation.dashboard.service'
import { cancelDeliveryOrder } from '@/services/delivery-channels/core/cancelDeliveryOrder.service'
import { marcarRetirosEnComandas } from '@/services/delivery-channels/core/lineRemoval.service'
import { applyKitchenPreparation, finishPreparationTicket, recallPreparationTicket } from '@/services/kds/kitchenPreparation.service'
import {
  authorKitchenTickets,
  marcarRenglonesAnuladosEnComandas,
  ponerComandasConSuCuenta,
  tomarCandadoDeComandas,
} from '@/services/kds/kitchenTicketAuthoring.service'
import { updateKdsOrderStatus } from '@/services/mobile/kds.mobile.service'
import { cancelOrder, mergeOrders, splitOrderBySeat, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { marcarCobroDeLaPeticion } from '@/services/shared/cajaDelCobro'
import { reabrirSiRecibeDinero } from '@/services/shared/cuentaCancelada'
import { voidItems } from '@/services/tpv/order.tpv.service'
import { moveOrderToTable } from '@/services/tpv/table.tpv.service'
import { hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { addCivilDays } from '@/utils/venueDateKeys'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

const SUF = `historial-${Date.now()}`
const TZ = 'America/Mexico_City'
/** Un día ya pasado: la hora de cada marca es la del caso, no la de cuando corre la prueba. */
const DIA = '2026-12-10'
const SIGUIENTE = '2026-12-11'
const DOS_DESPUES = '2026-12-12'
/** «14:14» o «14:14:30» en la hora del negocio (sin horario de verano). */
const a = (hora: string, dia = DIA) => new Date(`${dia}T${hora.padEnd(8, ':00')}-06:00`)
const minutosDespues = (minutos: number, desde = a('14:00')) => new Date(desde.getTime() + minutos * 60_000)
/** El rango de siempre (últimos 7 días), para lo que pasa hoy. */
const SIN_FECHAS = { from: undefined, to: undefined }

const INMEDIATO = { id: 'immediate', label: 'Inmediato', kind: 'IMMEDIATE', preparationVersion: 1, sortOrder: 0 } as const
const SEGUNDO = { id: 'segundo', label: 'Segundo tiempo', kind: 'STANDARD', preparationVersion: 1, sortOrder: 2 } as const

let orgId: string
let staffId: string
let planId: string
const venues: string[] = []
// Cada prueba estrena negocio: los números de arriba y «De golpe» cuentan todo lo del periodo.
let venueId: string
let categoryId: string
let cocina: string
let n = 0

const conPlan = (id = venueId) => prisma.venueFeature.create({ data: { venueId: id, featureId: planId, monthlyPrice: 0 } })

async function negocio(): Promise<string> {
  const nombre = `${SUF}-${venues.length}`
  const { id } = await prisma.venue.create({
    data: { organizationId: orgId, name: nombre, slug: nombre, status: 'ACTIVE', timezone: TZ },
  })
  venues.push(id)
  await conPlan(id)
  categoryId = (await prisma.menuCategory.create({ data: { venueId: id, name: 'Comida', slug: 'comida' } })).id
  return id
}

const estacion = async (name: string, kitchenDisplaySince: Date | null) =>
  (await prisma.printStation.create({ data: { venueId, name, hasKitchenDisplay: kitchenDisplaySince != null, kitchenDisplaySince } })).id

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: SUF, email: `${SUF}@example.test`, phone: '5500000000' },
      select: { id: true },
    })
  ).id
  staffId = (await prisma.staff.create({ data: { email: `${SUF}@example.test`, firstName: 'Cocina', lastName: 'Prueba' } })).id
  planId = (
    await prisma.feature.upsert({
      where: { code: 'PLAN_PRO' },
      update: {},
      create: { code: 'PLAN_PRO', name: 'Pro', category: 'OPERATIONS', monthlyPrice: 0 },
    })
  ).id
})

beforeEach(async () => {
  venueId = await negocio()
  cocina = await estacion('Cocina', a('08:00', '2026-12-01'))
})

afterAll(async () => {
  if (!venues.length) return
  const suyos = { venueId: { in: venues } }
  await prisma.activityLog.deleteMany({ where: suyos })
  await prisma.posSyncIntent.deleteMany({ where: suyos })
  await prisma.kdsOrder.deleteMany({ where: suyos })
  await prisma.inventoryPosting.deleteMany({ where: suyos })
  await prisma.orderItem.deleteMany({ where: { order: suyos } })
  await prisma.order.deleteMany({ where: suyos })
  await prisma.product.deleteMany({ where: suyos })
  await prisma.menuCategory.deleteMany({ where: suyos })
  await prisma.table.deleteMany({ where: suyos })
  await prisma.printStation.deleteMany({ where: suyos })
  await prisma.venueFeature.deleteMany({ where: suyos })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.staff.deleteMany({ where: { id: staffId } })
})

/** Una petición que llega a esa hora. */
const llega = <T>(hora: Date, fn: () => T, contexto: Partial<ExecutionContext> = {}) =>
  runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'prueba', llegadaAt: hora.getTime(), ...contexto }, fn)

/** Lo que pasa a esa hora: se toca y llega al momento. */
const aLas = <T>(hora: Date, fn: () => T) =>
  llega(hora, () => {
    marcarCobroDeLaPeticion({ cajaDelCobro: null, deLaCola: false, createdAtLocal: hora.getTime() })
    return fn()
  })

const intento = (type: 'ADD_ITEMS' | 'KDS_ITEM_PROGRESS' | 'KDS_TICKET_MARK', payload: Record<string, unknown>, tocado: Date) => ({
  id: randomUUID(),
  seq: ++n,
  type,
  payload,
  createdAtLocal: tocado.getTime(),
})

/** Lo que una tablet sube junto por la cola, y llega a esa hora. */
async function cola(llegan: Date, intents: ReturnType<typeof intento>[], contexto: Partial<ExecutionContext> = {}) {
  const acuses = await llega(
    llegan,
    () => processIntents({ venueId, staffId, deviceId: randomUUID(), intents, authorizeIntent: () => true }),
    contexto,
  )
  expect(acuses.map(x => x.status)).toEqual(intents.map(() => 'ACKED'))
}

/** La comanda entera, por su folio: la cocina tocó «Listo», o la caja la sacó en papel porque la pantalla no contestó. */
const porFolio = (sourceKey: string, action: 'BUMP' | 'FALLBACK_PRINTED', tocada: Date) =>
  intento('KDS_TICKET_MARK', { sourceKey, stationId: cocina, action }, tocada)

const lugar = async (number: string, isTabSlot = false) =>
  (await prisma.table.create({ data: { venueId, number, isTabSlot, capacity: 4, qrCode: randomUUID() } })).id

interface Cuenta {
  mesa?: string
  ficha?: boolean
  cliente?: string
  folio?: string
}

/** Una cuenta abierta, sin nada pedido. */
const cuenta = async ({ mesa, ficha, cliente, folio = `F-${++n}` }: Cuenta = {}) =>
  prisma.order.create({
    data: {
      venueId,
      tableId: mesa ? await lugar(mesa, ficha) : null,
      orderNumber: folio,
      customerName: cliente,
      subtotal: 0,
      taxAmount: 0,
      total: 0,
    },
  })

/** Lo que se prepara en esa estación. */
const productoDe = async (printStationId: string | null) => {
  const sku = printStationId ?? 'SIN-ESTACION'
  const suyo = { venueId, categoryId, sku, name: 'Comida', price: 50, printStationId }
  return (await prisma.product.upsert({ where: { venueId_sku: { venueId, sku } }, update: {}, create: suyo })).id
}

interface Producto {
  nombre: string
  cantidad?: number
  tiempo?: typeof INMEDIATO | typeof SEGUNDO
  asiento?: number
  modificadores?: string[]
  notas?: string
}

interface Envio {
  entro?: Date
  estacion?: string | null
  sinTiempos?: boolean
}

/**
 * Esa cuenta pide y el servicio arma su comanda: entra a las 14:00 con cada producto pendiente, o retenido si es del segundo tiempo.
 * `sinTiempos` es la de un giro que no los usa: la cocina la marca entera.
 */
async function pedir(
  orderId: string,
  productos: Producto[] = [{ nombre: 'Sopa' }],
  { entro = a('14:00'), estacion = cocina, sinTiempos = false }: Envio = {},
) {
  const productId = await productoDe(estacion)
  const deLaCuenta: string[] = []
  for (const p of productos) {
    const { id } = await prisma.orderItem.create({
      data: {
        orderId,
        productId,
        productName: p.nombre,
        quantity: p.cantidad ?? 1,
        seat: p.asiento,
        notes: p.notas,
        unitPrice: 0,
        taxAmount: 0,
        total: 0,
        sentAt: entro,
        serviceCourse: sinTiempos ? undefined : (p.tiempo ?? INMEDIATO),
        modifiers: { create: p.modificadores?.map(name => ({ name, price: 0 })) },
      },
    })
    deLaCuenta.push(id)
  }
  const { ticketIds } = await authorKitchenTickets({ venueId, orderId, trigger: 'ROUND' })
  expect(ticketIds).toHaveLength(1)
  const { id, sourceKey, items } = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: ticketIds[0] }, include: { items: true } })
  const renglones = deLaCuenta.map(suyo => items.find(i => i.orderItemId === suyo)!.id)
  return { id, orderId, sourceKey: sourceKey!, deLaCuenta, renglones }
}

/** Una cuenta y su comanda. */
async function comanda(productos?: Producto[], { entro, estacion, sinTiempos, ...suya }: Envio & Cuenta = {}) {
  const { id, orderNumber: folio } = await cuenta(suya)
  return { folio, ...(await pedir(id, productos, { entro, estacion, sinTiempos })) }
}
type Comanda = Awaited<ReturnType<typeof comanda>>

async function marcar(renglon: string, action: string, hora: Date, cantidad = 1) {
  const { preparationRevision, kdsOrder } = await prisma.kdsOrderItem.findUniqueOrThrow({
    where: { id: renglon },
    select: { preparationRevision: true, kdsOrder: { select: { orderId: true } } },
  })
  const orden = {
    action,
    ...(action === 'CANCEL' || action === 'REOPEN' ? { reason: 'Prueba' } : {}),
    items: [{ id: renglon, expectedRevision: preparationRevision, quantity: cantidad }],
  }
  await aLas(hora, () => applyKitchenPreparation(venueId, kdsOrder.orderId!, orden, staffId))
}

/** «Listo» son dos pasos, preparar y listo; sin tiempos, la cocina marca de una vez la comanda donde está ese producto. */
async function listo(renglon: string, hora: Date, cantidad = 1) {
  const { kdsOrder } = await prisma.kdsOrderItem.findUniqueOrThrow({ where: { id: renglon }, select: { kdsOrder: true } })
  if (kdsOrder.preparationVersion === 0) return cola(hora, [porFolio(kdsOrder.sourceKey!, 'BUMP', hora)])
  await marcar(renglon, 'START', hora, cantidad)
  await marcar(renglon, 'READY', hora, cantidad)
}

const terminar = (c: Pick<Comanda, 'id' | 'renglones'>, hora: Date) =>
  aLas(hora, () =>
    finishPreparationTicket(
      venueId,
      c.id,
      staffId,
      c.renglones.map(id => ({ id, preparationRevision: 0 })),
    ),
  )

async function deshacer(comandaId: string, hora: Date) {
  const { kitchenDoneAt } = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: comandaId }, select: { kitchenDoneAt: true } })
  await aLas(hora, () => recallPreparationTicket(venueId, comandaId, staffId, kitchenDoneAt!.toISOString()))
}

const saleEnPapel = (c: Comanda, hora: Date) => cola(hora, [porFolio(c.sourceKey, 'FALLBACK_PRINTED', hora)])

const anularEnLaCaja = (orderItemId: string) =>
  prisma.$transaction(tx => marcarRenglonesAnuladosEnComandas(tx, venueId, [orderItemId], { staffId, reason: 'Prueba' }))

const cancelarLaCuenta = (c: Pick<Comanda, 'orderId'>) => cancelOrder(venueId, c.orderId, 'Prueba', staffId)

/** Una plataforma avisa que canceló su pedido; el aviso puede llegar dos veces. */
async function cancelarEnLaPlataforma(c: Comanda) {
  const pedido = randomUUID()
  await prisma.order.update({ where: { id: c.orderId }, data: { type: 'DELIVERY', externalId: `RAPPI:${pedido}` } })
  for (const outcome of ['CANCELLED', 'ALREADY_CANCELLED']) {
    expect(await cancelDeliveryOrder(pedido, 'RAPPI', 'Prueba')).toMatchObject({ outcome })
  }
}

/** Quitar todos los productos en la terminal también cancela la cuenta, y además borra sus renglones. */
async function anularTodoEnLaTerminal(c: Comanda) {
  const { version } = await prisma.order.findUniqueOrThrow({ where: { id: c.orderId }, select: { version: true } })
  await voidItems(venueId, c.orderId, { itemIds: c.deLaCuenta, reason: 'Prueba', staffId, expectedVersion: version })
}

/** Pasa ese producto a otra cuenta, y la cocina pone su parte a nombre de la nueva. */
async function mudar(c: Comanda, i: number) {
  const { created } = await splitOrderItems(venueId, c.orderId, [c.deLaCuenta[i]])
  await prisma.$transaction(async tx => {
    await tomarCandadoDeComandas(tx, created.id)
    await ponerComandasConSuCuenta(tx, venueId, created.id)
  })
  return { orderId: created.id, folio: created.orderNumber }
}

/** Una comanda por cada hora, terminada a esa hora. */
async function marcadas(horas: Date[], como: Parameters<typeof comanda>[1] = {}) {
  const ids: string[] = []
  for (const hora of horas) {
    const c = await comanda(undefined, como)
    await terminar(c, hora)
    ids.push(c.id)
  }
  return ids
}

const leer = (filtros: FiltrosDeHistorialDeCocina = {}) =>
  leerHistorialDeCocina(venueId, { from: DIA, to: DIA, diaDeNegocio: true, ...filtros })

async function laUnica(filtros?: FiltrosDeHistorialDeCocina) {
  const { rows } = await leer(filtros)
  expect(rows).toHaveLength(1)
  return rows[0]
}

describe('qué hora es cuál', () => {
  it('un inmediato marcado 14:14: 840 segundos en él y en su comanda', async () => {
    const c = await comanda([{ nombre: 'Sopa', modificadores: ['Sin cebolla'], notas: 'Bien caliente' }], { mesa: '4' })
    await listo(c.renglones[0], a('14:14'))

    expect((await leer()).rows).toEqual([
      {
        id: c.id,
        orderId: c.orderId,
        folio: c.folio,
        cuenta: 'Mesa 4',
        sePidioEn: null,
        tipo: 'DINE_IN',
        estacion: 'Cocina',
        entro: a('14:00'),
        estado: 'LISTA',
        lista: a('14:14'),
        segundos: 840,
        deGolpe: false,
        productos: [
          {
            id: c.renglones[0],
            nombre: 'Sopa',
            cantidad: 1,
            cancelados: 0,
            modificadores: ['Sin cebolla'],
            notas: 'Bien caliente',
            tiempo: null,
            empezo: null,
            lista: a('14:14'),
            segundos: 840,
          },
        ],
      },
    ])
  })

  it('dos productos 14:05 y 14:14: la comanda 14:14 y cada uno lo suyo', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }])
    await listo(c.renglones[0], a('14:05'))
    await listo(c.renglones[1], a('14:14'))

    const fila = await laUnica()
    expect(fila).toMatchObject({ cuenta: null, estado: 'LISTA', lista: a('14:14'), segundos: 840 })
    expect(fila.productos.find(p => p.nombre === 'Sopa')).toMatchObject({ lista: a('14:05'), segundos: 300 })
    expect(fila.productos.find(p => p.nombre === 'Taco')).toMatchObject({ lista: a('14:14'), segundos: 840 })
  })

  it('cancelar lo último pendiente no es una marca', async () => {
    const c = await comanda([{ nombre: 'Agua', cantidad: 2 }])
    await listo(c.renglones[0], a('14:05'))
    expect(await laUnica()).toMatchObject({ estado: 'SIN_MARCAR', lista: null, productos: [{ lista: null, segundos: null }] }) // falta una
    await marcar(c.renglones[0], 'CANCEL', a('14:40'))
    const fila = await laUnica()
    expect(fila).toMatchObject({ estado: 'LISTA', lista: a('14:05'), segundos: 300 })
    expect(fila.productos).toMatchObject([{ cantidad: 2, cancelados: 1, lista: a('14:05'), segundos: 300 }])

    await marcadas([1, 3, 10, 20].map(m => minutosDespues(m)))
    expect((await leer()).resumen.tiempoTipico).toEqual({ segundos: 300, de: 5 }) // si contara la cancelación, 600
  })

  it('«Deshacer» quita la hora, y la marca siguiente pone la suya', async () => {
    const c = await comanda()
    await listo(c.renglones[0], a('14:05'))
    await deshacer(c.id, a('14:06'))
    expect(await laUnica()).toMatchObject({
      estado: 'SIN_MARCAR',
      lista: null,
      segundos: null,
      productos: [{ lista: null, segundos: null }],
    })

    await marcar(c.renglones[0], 'READY', a('14:20'))
    expect(await laUnica()).toMatchObject({ estado: 'LISTA', lista: a('14:20'), segundos: 1200, productos: [{ lista: a('14:20') }] })
  })

  it('«Deshacer» con una entregada y otra lista, y ésta se cancela: queda la hora de la entregada', async () => {
    const c = await comanda([{ nombre: 'Agua', cantidad: 2 }])
    const [agua] = c.renglones
    await listo(agua, a('14:05'))
    await marcar(agua, 'DELIVER', a('14:06'))
    await listo(agua, a('14:20'))
    await deshacer(c.id, a('14:21'))
    await marcar(agua, 'CANCEL', a('14:25'))
    expect(await laUnica()).toMatchObject({ lista: a('14:05'), segundos: 300, productos: [{ lista: a('14:05'), segundos: 300 }] })
  })

  it('dos listas, 14:05 y 14:12, y una cancelada 14:20: la hora de la que quedó', async () => {
    const c = await comanda([{ nombre: 'Pan', cantidad: 2 }])
    await listo(c.renglones[0], a('14:05'))
    await listo(c.renglones[0], a('14:12'))
    expect(await laUnica()).toMatchObject({ lista: a('14:12'), productos: [{ cancelados: 0, lista: a('14:12') }] })
    await marcar(c.renglones[0], 'CANCEL', a('14:20'))
    expect(await laUnica()).toMatchObject({ lista: a('14:05'), segundos: 300, productos: [{ cancelados: 1, lista: a('14:05') }] })
  })

  it.each([
    ['su producto, en la caja', (c: Comanda) => anularEnLaCaja(c.deLaCuenta[0])],
    ['la cuenta entera', cancelarLaCuenta],
    ['todos sus productos, en la terminal', anularTodoEnLaTerminal],
  ])('cancelar %s, después de entregarla: cancelada, y no cuenta en ningún número', async (_que, cancelar) => {
    const c = await comanda([{ nombre: 'Limonada', cantidad: 2 }])
    await listo(c.renglones[0], a('14:05'), 2)
    await marcar(c.renglones[0], 'DELIVER', a('14:08'), 2)
    await cancelar(c)
    // Si contara, serían cinco juntas (de golpe) o seis medidas.
    await marcadas([a('14:05'), a('14:05'), a('14:05'), a('14:05'), a('14:30')])

    const { rows, resumen } = await leer()
    expect(rows.find(r => r.id === c.id)).toMatchObject({
      estado: 'CANCELADA',
      lista: null,
      segundos: null,
      deGolpe: false,
      productos: [{ nombre: 'Limonada', cantidad: 2, cancelados: 2, lista: a('14:05'), segundos: 300 }],
    })
    expect(resumen).toEqual({
      comandas: 6,
      listas: 5,
      canceladas: 1,
      enCocina: 0,
      enPapel: 0,
      sinMarcar: 0,
      deGolpe: 0,
      tiempoTipico: { segundos: 300, de: 5 },
    })
  })

  it('anulada en la caja después de entregarla, con otro producto listo 14:12: la comanda es de las 14:12', async () => {
    const c = await comanda([{ nombre: 'Limonada', tiempo: SEGUNDO }, { nombre: 'Taco' }])
    await listo(c.renglones[1], a('14:12'))
    await marcar(c.renglones[0], 'RELEASE', a('14:20'))
    await listo(c.renglones[0], a('14:30'))
    await marcar(c.renglones[0], 'DELIVER', a('14:31'))
    await anularEnLaCaja(c.deLaCuenta[0])
    expect(await laUnica()).toMatchObject({ estado: 'LISTA', lista: a('14:12'), segundos: 720 })
  })

  it.each([
    ['la cuenta entera', cancelarLaCuenta],
    ['desde la pantalla de cocina', (c: Comanda) => marcar(c.renglones[0], 'CANCEL', a('14:20'))],
  ])('cancelar %s, ya lista y sin entregar: cancelada, y el producto conserva su hora', async (_que, cancelar) => {
    const c = await comanda()
    await listo(c.renglones[0], a('14:05'))
    await cancelar(c)
    expect(await laUnica()).toMatchObject({
      estado: 'CANCELADA',
      lista: null,
      segundos: null,
      productos: [{ cancelados: 1, lista: a('14:05'), segundos: 300 }],
    })
  })

  it('anular en la caja un producto listo 14:05, con otro listo 14:12: la comanda es de las 14:12 y él conserva 14:05', async () => {
    const c = await comanda([{ nombre: 'Limonada' }, { nombre: 'Taco' }])
    await listo(c.renglones[0], a('14:05'))
    await listo(c.renglones[1], a('14:12'))
    await anularEnLaCaja(c.deLaCuenta[0])
    const fila = await laUnica()
    expect(fila).toMatchObject({ estado: 'LISTA', lista: a('14:12'), segundos: 720 })
    expect(fila.productos.find(p => p.id === c.renglones[0])).toMatchObject({ cancelados: 1, lista: a('14:05'), segundos: 300 })
  })

  it('liberado 14:19, listo 14:31 y luego cancelada la cuenta: conserva cuándo empezó y cuánto tardó', async () => {
    const c = await comanda([{ nombre: 'Pasta', tiempo: SEGUNDO }])
    await marcar(c.renglones[0], 'RELEASE', a('14:19'))
    await listo(c.renglones[0], a('14:31'))
    await cancelarLaCuenta(c)
    expect(await laUnica()).toMatchObject({
      estado: 'CANCELADA',
      lista: null,
      productos: [{ cancelados: 1, empezo: a('14:19'), lista: a('14:31'), segundos: 720 }],
    })
  })

  it('«Deshacer» y luego cancelar la cuenta: sin hora', async () => {
    const c = await comanda()
    await listo(c.renglones[0], a('14:05'))
    await deshacer(c.id, a('14:06'))
    await cancelarLaCuenta(c)
    expect(await laUnica()).toMatchObject({
      estado: 'CANCELADA',
      lista: null,
      productos: [{ cancelados: 1, lista: null, segundos: null }],
    })
  })

  it('una marca hecha tres días después cuenta al pedir sólo el día en que entró', async () => {
    const c = await comanda()
    const tresDiasDespues = a('14:00', '2026-12-13')
    await listo(c.renglones[0], tresDiasDespues)
    expect(await laUnica()).toMatchObject({ estado: 'LISTA', lista: tresDiasDespues, segundos: 3 * 86_400 })
  })

  it('retirada del pedido antes de prepararla: no se debe, y su nombre sale sin la marca', async () => {
    const c = await comanda([{ nombre: 'Limonada' }, { nombre: 'Taco' }])
    await listo(c.renglones[1], a('14:12'))
    await prisma.orderItem.update({ where: { id: c.deLaCuenta[0] }, data: { removedAt: a('14:13') } })
    await prisma.$transaction(tx => marcarRetirosEnComandas(tx, c.orderId, venueId))
    const fila = await laUnica()
    expect(fila).toMatchObject({ estado: 'LISTA', lista: a('14:12'), segundos: 720 })
    expect(fila.productos.find(p => p.id === c.renglones[0])).toMatchObject({ nombre: 'Limonada', cancelados: 1, lista: null })
  })

  it('retenido, liberado 14:19 y listo 14:31: 720 en el producto; la comanda no se mide', async () => {
    const c = await comanda([{ nombre: 'Pasta', tiempo: SEGUNDO }, { nombre: 'Sopa' }])
    const [pasta, sopa] = c.renglones
    await listo(sopa, a('14:10'))
    expect(await laUnica()).toMatchObject({ estado: 'SIN_MARCAR', lista: null, segundos: null }) // la pasta, aunque retenida, falta
    await marcar(pasta, 'RELEASE', a('14:19'))
    await listo(pasta, a('14:31'))
    await marcadas([1, 3, 12, 20].map(m => minutosDespues(m)))

    const { rows, resumen } = await leer()
    expect(rows.find(r => r.id === c.id)).toMatchObject({
      estado: 'LISTA',
      lista: a('14:31'),
      segundos: null,
      productos: [
        { nombre: 'Sopa', tiempo: null, empezo: null, lista: a('14:10'), segundos: 600 },
        { nombre: 'Pasta', tiempo: 'Segundo tiempo', empezo: a('14:19'), lista: a('14:31'), segundos: 720 },
      ],
    })
    expect(resumen).toMatchObject({ listas: 5, tiempoTipico: null }) // sólo cuatro se miden
  })

  it('dos productos del mismo tiempo liberados a horas distintas llevan cada uno la suya', async () => {
    const c = await comanda([
      { nombre: 'Pasta', tiempo: SEGUNDO },
      { nombre: 'Pizza', tiempo: SEGUNDO },
    ])
    const [pasta, pizza] = c.renglones
    await marcar(pasta, 'RELEASE', a('14:05'))
    await listo(pasta, a('14:10'))
    await marcar(pizza, 'RELEASE', a('14:18'))
    await listo(pizza, a('14:25'))
    const { productos } = await laUnica()
    expect(productos.find(p => p.nombre === 'Pasta')).toMatchObject({ empezo: a('14:05'), lista: a('14:10'), segundos: 300 })
    expect(productos.find(p => p.nombre === 'Pizza')).toMatchObject({ empezo: a('14:18'), lista: a('14:25'), segundos: 420 })
  })

  it('dos unidades del mismo renglón liberadas a horas distintas, y la segunda cancelada: la hora es la de la primera', async () => {
    const c = await comanda([{ nombre: 'Pasta', cantidad: 2, tiempo: SEGUNDO }])
    const [pasta] = c.renglones
    await marcar(pasta, 'RELEASE', a('14:05'))
    await listo(pasta, a('14:10'))
    await marcar(pasta, 'RELEASE', a('14:19'))
    await marcar(pasta, 'CANCEL', a('14:25'))
    expect((await laUnica()).productos).toMatchObject([{ cancelados: 1, empezo: a('14:05'), lista: a('14:10'), segundos: 300 }])
  })

  it('retenido, cancelado y reabierto 14:30, listo 14:40: empezó cuando se reabrió', async () => {
    const c = await comanda([
      { nombre: 'Pasta', tiempo: SEGUNDO },
      { nombre: 'Pizza', tiempo: SEGUNDO },
    ])
    await marcar(c.renglones[1], 'RELEASE', a('14:05')) // ésta ya se había liberado antes de cancelarla
    for (const r of c.renglones) {
      await marcar(r, 'CANCEL', a('14:10'))
      await marcar(r, 'REOPEN', a('14:30'))
      await listo(r, a('14:40'))
    }
    const reabierta = { cancelados: 0, empezo: a('14:30'), lista: a('14:40'), segundos: 600 }
    expect((await laUnica()).productos).toMatchObject([reabierta, reabierta])
  })

  it('«Reabrir» desde Listo no mueve cuándo empezó', async () => {
    const c = await comanda([{ nombre: 'Pasta', tiempo: SEGUNDO }])
    await marcar(c.renglones[0], 'RELEASE', a('14:05'))
    await listo(c.renglones[0], a('14:10'))
    await marcar(c.renglones[0], 'REOPEN', a('14:12'))
    await listo(c.renglones[0], a('14:20'))
    expect((await laUnica()).productos).toMatchObject([{ empezo: a('14:05'), lista: a('14:20'), segundos: 900 }])
  })

  it('«Terminar comanda» con algo retenido: liberado y listo en el mismo instante, dicho como es', async () => {
    const c = await comanda([{ nombre: 'Pasta', tiempo: SEGUNDO }])
    await terminar(c, a('14:30'))
    expect(await laUnica()).toMatchObject({
      estado: 'LISTA',
      lista: a('14:30'),
      segundos: null,
      productos: [{ empezo: a('14:30'), lista: a('14:30'), segundos: 0 }],
    })
  })

  it('lista antes de liberarla, por el reloj atrasado de otra tablet: cuánto tardó no se sabe, nunca menos de cero', async () => {
    const c = await comanda([{ nombre: 'Pasta', tiempo: SEGUNDO }])
    await marcar(c.renglones[0], 'RELEASE', a('14:19'))
    await listo(c.renglones[0], a('14:18'))
    expect((await laUnica()).productos).toMatchObject([{ empezo: a('14:19'), lista: a('14:18'), segundos: null }])
  })

  it('todo cancelado: CANCELADA y sin hora', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Pasta', tiempo: SEGUNDO }])
    for (const r of c.renglones) await marcar(r, 'CANCEL', a('14:05'))
    expect(await laUnica()).toMatchObject({
      estado: 'CANCELADA',
      lista: null,
      segundos: null,
      productos: [
        { cancelados: 1, lista: null },
        { cancelados: 1, lista: null },
      ],
    })
  })

  it('sin tiempos, lo que se quitó en la caja antes de marcar la comanda no lleva su hora; lo que se quitó después, sí', async () => {
    const entro = new Date(Date.now() - 600_000)
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }, { nombre: 'Flan' }], { entro, sinTiempos: true })
    await anularEnLaCaja(c.deLaCuenta[0])
    await updateKdsOrderStatus(venueId, c.id, 'COMPLETED')
    await anularEnLaCaja(c.deLaCuenta[1])

    const { completedAt: lista } = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: c.id } })
    const fila = await laUnica(SIN_FECHAS)
    expect(fila).toMatchObject({ estado: 'LISTA', entro, lista })
    expect(fila.segundos).toBeGreaterThanOrEqual(600)
    const deCada = c.renglones.map(id => fila.productos.find(p => p.id === id))
    expect(deCada).toMatchObject([
      { cancelados: 1, lista: null, segundos: null },
      { cancelados: 1, lista, segundos: fila.segundos },
      { cancelados: 0, lista, segundos: fila.segundos },
    ])
  })

  it('sin tiempos y marcada «Listo» sin entregarse: lista, sin hora y fuera del tiempo típico', async () => {
    const { id } = await comanda(undefined, { sinTiempos: true })
    await updateKdsOrderStatus(venueId, id, 'READY')

    expect(await laUnica()).toMatchObject({ estado: 'LISTA', lista: null, segundos: null, productos: [{ lista: null, segundos: null }] })
    expect((await leer()).resumen).toMatchObject({ listas: 1, sinMarcar: 0, tiempoTipico: null })
  })

  it('sin tiempos, marcada y regresada a la cocina: se vuelve a deber y ya no tiene hora', async () => {
    const { id } = await comanda(undefined, { sinTiempos: true })
    for (const estado of ['COMPLETED', 'NEW']) await updateKdsOrderStatus(venueId, id, estado)

    expect(await laUnica()).toMatchObject({
      estado: 'SIN_MARCAR',
      lista: null,
      segundos: null,
      productos: [{ lista: null, segundos: null }],
    })
  })

  it('sin marcar: en cocina si es de hoy; si ya se archivó o es de antes de las 4:00 de hoy, sin marcar', async () => {
    const hoy = hoyDeNegocio(TZ)
    const inicioDeHoy = inicioDelDiaDeNegocio(hoy, TZ)
    const deHoy = await comanda(undefined, { entro: inicioDeHoy })
    const archivada = await comanda(undefined, { entro: inicioDeHoy })
    await prisma.kdsOrder.update({ where: { id: archivada.id }, data: { archivedAt: new Date() } })
    const deAyer = await comanda(undefined, { entro: new Date(inicioDeHoy.getTime() - 1) })

    const { from, rows, resumen } = await leer(SIN_FECHAS)
    expect(from).toEqual(inicioDelDiaDeNegocio(addCivilDays(hoy, -6), TZ)) // sin fechas, los últimos 7 días con hoy
    const estado = (id: string) => rows.find(r => r.id === id)?.estado
    expect([estado(deHoy.id), estado(archivada.id), estado(deAyer.id)]).toEqual(['EN_COCINA', 'SIN_MARCAR', 'SIN_MARCAR'])
    expect(resumen).toMatchObject({ comandas: 3, enCocina: 1, sinMarcar: 2, listas: 0, tiempoTipico: null })
  })
})

describe('lo que se canceló de una comanda sin tiempos', () => {
  it.each([
    ['un pedido de una plataforma, sin marcar', null, cancelarEnLaPlataforma],
    ['un pedido de una plataforma, terminado 14:12', a('14:12'), cancelarEnLaPlataforma],
    ['una venta, sin marcar', null, cancelarLaCuenta],
    ['una venta, terminada 14:12', a('14:12'), cancelarLaCuenta],
  ])('cancelar %s: sale cancelada, con sus productos', async (_que, terminada, cancelar) => {
    const c = await comanda([{ nombre: 'Taco', cantidad: 2, modificadores: ['Sin cebolla'] }], { sinTiempos: true })
    if (terminada) await listo(c.renglones[0], terminada)
    await cancelar(c)

    expect(await laUnica()).toMatchObject({
      id: c.id,
      orderId: c.orderId,
      folio: c.folio,
      estacion: 'Cocina',
      entro: a('14:00'),
      estado: 'CANCELADA',
      lista: null,
      segundos: null,
      productos: [
        {
          id: c.renglones[0],
          nombre: 'Taco',
          cantidad: 2,
          cancelados: 2,
          modificadores: ['Sin cebolla'],
          lista: terminada,
          segundos: terminada && 720,
        },
      ],
    })
  })

  it('si un cobro que llega tarde reabre la cuenta cancelada, lo que la cocina ya no tuvo sigue cancelado', async () => {
    const c = await comanda(undefined, { sinTiempos: true })
    await cancelarLaCuenta(c)
    const cobro = { cobrado: 50, cubreComoCancelada: true, canal: 'prueba', staffId }
    const cancelada = { venueId, orderId: c.orderId, status: 'CANCELLED', originSystem: 'AVOQADO' } as const
    expect(await prisma.$transaction(tx => reabrirSiRecibeDinero(tx, { ...cancelada, ...cobro }))).not.toBe('CANCELLED')

    expect(await laUnica()).toMatchObject({ estado: 'CANCELADA', productos: [{ cancelados: 1, lista: null }] })
  })

  it('más de cien caben en el total', async () => {
    const { id: orderId } = await cuenta({ mesa: '4' })
    const productId = await productoDe(cocina)
    for (const cuantas of [51, 50]) {
      // Cada producto es de su propia ronda: una comanda por cada uno.
      const renglon = () => ({ orderId, productId, productName: 'Taco', quantity: 1, unitPrice: 0, taxAmount: 0, total: 0 })
      const data = Array.from({ length: cuantas }, () => ({ ...renglon(), externalId: `sync:${randomUUID()}:0`, sentAt: a('14:00') }))
      await prisma.orderItem.createMany({ data })
      await authorKitchenTickets({ venueId, orderId, trigger: 'ROUND' })
    }
    await cancelarLaCuenta({ orderId })
    expect(await leer({ pageSize: 1 })).toMatchObject({
      rows: [{ estado: 'CANCELADA' }],
      resumen: { comandas: 101, canceladas: 101 },
      pagination: { total: 101, totalPages: 101 },
    })
  })
})

describe('las cuentas que se juntan y se separan', () => {
  it('entregada, y su cuenta unida a otra: sigue lista con su hora', async () => {
    const c = await comanda(undefined, { mesa: '4' })
    await listo(c.renglones[0], a('14:05'))
    await marcar(c.renglones[0], 'DELIVER', a('14:08'))
    await mergeOrders(venueId, (await cuenta({ mesa: '9' })).id, c.orderId)
    // Unirla también la deja en CANCELLED, pero nadie la canceló.
    expect(await prisma.order.findUniqueOrThrow({ where: { id: c.orderId } })).toMatchObject({ status: 'CANCELLED' })
    expect(await laUnica()).toMatchObject({ id: c.id, estado: 'LISTA', lista: a('14:05'), segundos: 300 })
  })

  it('unida a otra antes de terminarla: conserva sus horas, y dice en qué mesa se pidió', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }], { mesa: '4' })
    await listo(c.renglones[0], a('14:05'))
    const destino = await cuenta({ mesa: '9', folio: 'DESTINO' })
    await mergeOrders(venueId, destino.id, c.orderId)
    await listo(c.renglones[1], a('14:20'))

    for (const q of ['mesa 9', 'mesa 4']) {
      const fila = await laUnica({ q })
      expect(fila).toMatchObject({
        id: c.id,
        orderId: destino.id,
        folio: 'DESTINO',
        cuenta: 'Mesa 9',
        sePidioEn: 'Mesa 4',
        lista: a('14:20'),
        segundos: 1200,
      })
      expect(fila.productos.find(p => p.nombre === 'Sopa')).toMatchObject({ lista: a('14:05'), segundos: 300 })
    }
  })

  it('la parte que se mudó de cuenta sale con la primera, y se encuentra por los dos folios; si la primera ya no existe, sale sola', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }], { mesa: '4' })
    await listo(c.renglones[0], a('14:05'))
    const nueva = await mudar(c, 0)
    await listo(c.renglones[1], a('14:20'))
    expect(await prisma.kdsOrder.count({ where: { venueId } })).toBe(2)

    for (const q of ['', c.folio, nueva.folio]) {
      const { rows, resumen, pagination } = await leer({ q })
      expect({ resumen, pagination }).toMatchObject({ resumen: { comandas: 1, listas: 1 }, pagination: { total: 1 } })
      expect(rows).toMatchObject([{ id: c.id, orderId: c.orderId, entro: a('14:00'), lista: a('14:20'), segundos: 1200 }])
      expect(c.renglones.map(id => rows[0].productos.find(p => p.id === id))).toMatchObject([
        { nombre: 'Sopa', lista: a('14:05'), segundos: 300 },
        { nombre: 'Taco', lista: a('14:20'), segundos: 1200 },
      ])
    }

    await prisma.kdsOrder.delete({ where: { id: c.id } })
    expect(await laUnica()).toMatchObject({
      orderId: nueva.orderId,
      folio: nueva.folio,
      entro: a('14:00'),
      lista: a('14:05'),
      segundos: 300,
      productos: [{ id: c.renglones[0], nombre: 'Sopa' }],
    })
  })

  it.each([
    ['la original, con tiempos', 0, false],
    ['la original, sin tiempos', 0, true],
    ['la nueva, con tiempos', 1, false],
    ['la nueva, sin tiempos', 1, true],
  ])(
    'separar un producto y cancelar una de las cuentas (%s): un solo renglón, listo, con lo cancelado marcado',
    async (_cual, cancelada, sinTiempos) => {
      const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }], { sinTiempos })
      const nueva = await mudar(c, 1)
      await cancelarLaCuenta([c, nueva][cancelada])
      await listo(c.renglones[1 - cancelada], a('14:10'))

      const fila = await laUnica()
      expect(fila).toMatchObject({ id: c.id, estado: 'LISTA', lista: a('14:10'), segundos: 600 })
      const [deLaCancelada, deLaOtra] = [cancelada, 1 - cancelada].map(i => fila.productos.find(p => p.id === c.renglones[i]))
      expect(deLaCancelada).toMatchObject({ cancelados: 1, lista: null })
      expect(deLaOtra).toMatchObject({ cancelados: 0, lista: a('14:10') })
    },
  )

  it.each([
    ['por producto', 'antes de entregar'],
    ['por producto', 'ya entregada'],
    ['por asiento', 'antes de entregar'],
    ['por asiento', 'ya entregada'],
  ])('separar la cuenta %s, %s: se encuentra por los dos folios, una sola vez', async (como, cuando) => {
    const c = await comanda([
      { nombre: 'Sopa', asiento: 1 },
      { nombre: 'Taco', asiento: 2 },
    ])
    if (cuando === 'ya entregada') {
      for (const r of c.renglones) {
        await listo(r, a('14:05'))
        await marcar(r, 'DELIVER', a('14:06'))
      }
    }
    const nueva =
      como === 'por producto'
        ? (await splitOrderItems(venueId, c.orderId, [c.deLaCuenta[1]])).created
        : (await splitOrderBySeat(venueId, c.orderId)).created[0]
    expect(nueva.orderNumber).not.toBe(c.folio)

    for (const q of [nueva.orderNumber, c.folio]) {
      expect(await leer({ q })).toMatchObject({ rows: [{ id: c.id }], resumen: { comandas: 1 }, pagination: { total: 1 } })
    }
  })

  it('separar la cuenta y volver a juntarla: una sola comanda, con todos sus productos y sus horas', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }], { mesa: '4' })
    await listo(c.renglones[0], a('14:05'))
    const { created } = await splitOrderItems(venueId, c.orderId, [c.deLaCuenta[1]])
    await mergeOrders(venueId, c.orderId, created.id)
    await listo(c.renglones[1], a('14:20'))
    expect(await prisma.kdsOrder.count({ where: { venueId, orderId: c.orderId } })).toBe(2) // la cocina la dejó en dos folios

    const { rows, resumen } = await leer()
    expect(rows).toMatchObject([{ id: c.id, orderId: c.orderId, cuenta: 'Mesa 4', estado: 'LISTA', lista: a('14:20'), segundos: 1200 }])
    expect(rows[0].productos).toHaveLength(2)
    expect(rows[0].productos.find(p => p.nombre === 'Sopa')).toMatchObject({ lista: a('14:05'), segundos: 300 })
    expect(rows[0].productos.find(p => p.nombre === 'Taco')).toMatchObject({ lista: a('14:20'), segundos: 1200 })
    expect(resumen).toMatchObject({ comandas: 1, listas: 1 })
  })

  it('ya entregada: cancelar la cuenta original no cancela el producto que se pasó a otra', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }])
    for (const [i, hora] of [a('14:05'), a('14:12')].entries()) {
      await listo(c.renglones[i], hora)
      await marcar(c.renglones[i], 'DELIVER', a('14:15'))
    }
    await splitOrderItems(venueId, c.orderId, [c.deLaCuenta[1]])
    await cancelarLaCuenta(c)

    const fila = await laUnica()
    expect(fila).toMatchObject({ id: c.id, estado: 'LISTA', lista: a('14:12'), segundos: 720 })
    expect(fila.productos.find(p => p.nombre === 'Sopa')).toMatchObject({ cancelados: 1, lista: a('14:05') })
    expect(fila.productos.find(p => p.nombre === 'Taco')).toMatchObject({ cancelados: 0, lista: a('14:12') })
  })
})

describe('sin internet', () => {
  /** Una ronda de esa mesa por la cola, y el folio que tendrá su comanda. */
  async function ronda(mesa: string, tocada: Date, renglon: Record<string, unknown> = {}) {
    const { id: orderId, orderNumber: folio } = await cuenta({ mesa })
    const items = [{ productId: await productoDe(cocina), quantity: 1, ...renglon }]
    const intent = intento('ADD_ITEMS', { orderId, items }, tocada)
    return { orderId, folio, intent, sourceKey: `round:${intent.id}:${cocina}` }
  }

  it.each([
    ['en hora', 0, {}],
    ['una hora atrás, que manda con lo que sube', -60, { relojDelAparato: a('13:40').getTime() }],
  ])('la ronda de las 14:05 y su «Listo» de las 14:20 llegan 14:40, con el reloj de la tablet %s', async (_reloj, corrido, contexto) => {
    const enSuReloj = (hora: string) => minutosDespues(corrido, a(hora))
    const conTiempos = await ronda('4', enSuReloj('14:05'), { serviceCourse: INMEDIATO })
    const paso = (action: string, expectedRevision: number) => {
      const { orderId, sourceKey, intent } = conTiempos
      const items = [{ sourceKey, externalId: `sync:${intent.id}:0`, expectedRevision, quantity: 1 }]
      return intento('KDS_ITEM_PROGRESS', { orderId, action, items }, enSuReloj('14:20'))
    }
    await cola(a('14:40'), [conTiempos.intent, paso('START', 0), paso('READY', 1)], contexto)
    const sinTiempos = await ronda('5', enSuReloj('14:05'))
    await cola(a('14:40'), [sinTiempos.intent, porFolio(sinTiempos.sourceKey, 'BUMP', enSuReloj('14:20'))], contexto)

    for (const { folio: q } of [conTiempos, sinTiempos]) {
      const lista = { lista: a('14:20'), segundos: 900 }
      expect(await laUnica({ q })).toMatchObject({ entro: a('14:05'), estado: 'LISTA', ...lista, productos: [lista] })
    }
  })

  it('sin tiempos, el «Listo» de las 14:20 llega antes que la venta de las 14:05: un solo renglón, y otra marca no le cambia la hora', async () => {
    const { intent, sourceKey } = await ronda('4', a('14:05'))
    await cola(a('14:30'), [porFolio(sourceKey, 'BUMP', a('14:20'))])
    await cola(a('14:40'), [intent])
    const lista = { entro: a('14:05'), estado: 'LISTA', lista: a('14:20'), segundos: 900 }
    const fila = await laUnica()
    expect(fila).toMatchObject(lista)
    await listo(fila.productos[0].id, a('14:45')) // la cocina la sigue viendo
    expect(await laUnica()).toMatchObject(lista)
  })

  it('sin tiempos, si lo que llega antes que la venta es que salió en papel: «En papel» hasta que la marquen', async () => {
    const { intent, sourceKey } = await ronda('4', a('14:05'))
    await cola(a('14:30'), [porFolio(sourceKey, 'FALLBACK_PRINTED', a('14:06'))])
    await cola(a('14:40'), [intent])
    const fila = await laUnica()
    expect(fila).toMatchObject({ entro: a('14:05'), estado: 'EN_PAPEL', lista: null, segundos: null })
    await listo(fila.productos[0].id, a('14:45'))
    expect(await laUnica()).toMatchObject({ estado: 'LISTA', lista: a('14:45'), segundos: 2400 })
  })
})

describe('lo que salió en papel porque la pantalla no contestó', () => {
  it.each([
    ['con tiempos', false],
    ['sin tiempos, que ya no está en la pantalla', true],
  ])('%s: «En papel», hoy y después, hasta que la marquen', async (_como, sinTiempos) => {
    const entro = inicioDelDiaDeNegocio(hoyDeNegocio(TZ), TZ)
    await saleEnPapel(await comanda(undefined, { entro, sinTiempos }), minutosDespues(2, entro))
    const enPapel = { estado: 'EN_PAPEL', lista: null, segundos: null, productos: [{ lista: null, segundos: null }] }
    const numeros = { comandas: 1, listas: 0, enCocina: 0, enPapel: 1, sinMarcar: 0 }
    expect(await leer(SIN_FECHAS)).toMatchObject({ rows: [enPapel], resumen: numeros })

    const deOtroDia = await comanda(undefined, { sinTiempos })
    await saleEnPapel(deOtroDia, a('14:02'))
    expect(await leer()).toMatchObject({ rows: [{ id: deOtroDia.id, ...enPapel }], resumen: numeros })

    await listo(deOtroDia.renglones[0], a('14:10'))
    const marcada = { estado: 'LISTA', lista: a('14:10'), segundos: 600 }
    expect(await leer()).toMatchObject({ rows: [marcada], resumen: { ...numeros, listas: 1, enPapel: 0 } })
  })

  it.each([
    ['con tiempos', false],
    ['sin tiempos', true],
  ])('%s y cancelada: «Cancelada»', async (_como, sinTiempos) => {
    const c = await comanda(undefined, { sinTiempos })
    await saleEnPapel(c, a('14:02'))
    await cancelarLaCuenta(c)
    expect(await leer()).toMatchObject({ rows: [{ id: c.id, estado: 'CANCELADA' }], resumen: { canceladas: 1, enPapel: 0 } })
  })

  it('sin tiempos, si separan la cuenta y cancelan la original: sigue «En papel» por lo que se pasó a la otra', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }], { sinTiempos: true })
    await saleEnPapel(c, a('14:02'))
    await splitOrderItems(venueId, c.orderId, [c.deLaCuenta[1]])
    await cancelarLaCuenta(c)
    expect(await leer()).toMatchObject({ rows: [{ id: c.id, estado: 'EN_PAPEL' }], resumen: { comandas: 1, enPapel: 1 } })
  })
})

describe('qué comandas cuentan', () => {
  it('un negocio que nunca ha prendido una pantalla, aunque use tiempos: no hay nada que contar', async () => {
    await cancelarLaCuenta(await comanda(undefined, { sinTiempos: true }))
    venueId = await negocio() // el otro, con su pantalla y su cancelada, no es éste
    cocina = await estacion('Cocina', null)
    await comanda([{ nombre: 'Pasta', tiempo: SEGUNDO }])
    expect(await prisma.kdsOrder.count({ where: { venueId, hadDisplay: false } })).toBe(1)
    const { from, to, ...historial } = await leer()
    expect([from, to]).toEqual([a('04:00'), new Date(a('04:00', SIGUIENTE).getTime() - 1)])
    expect(historial).toEqual({
      conPantalla: false,
      estaciones: [],
      resumen: { comandas: 0, listas: 0, canceladas: 0, enCocina: 0, enPapel: 0, sinMarcar: 0, deGolpe: 0, tiempoTipico: null },
      rows: [],
      pagination: { page: 1, pageSize: 50, total: 0, totalPages: 1 },
    })
  })

  it('con pantalla y sin comandas en el periodo: lo dice', async () => {
    expect(await leer()).toMatchObject({ conPantalla: true, estaciones: [], rows: [], resumen: { comandas: 0 } })
  })

  it('sale lo de la estación con pantalla, lo de la que sólo imprime y lo que no tiene estación', async () => {
    const barra = await estacion('Barra', null)
    await comanda(undefined, { entro: a('14:01') })
    await comanda(undefined, { entro: a('14:02'), estacion: barra })
    await comanda(undefined, { entro: a('14:03'), estacion: null })
    const { rows, estaciones } = await leer()
    expect(rows.map(r => r.estacion)).toEqual([null, 'Barra', 'Cocina'])
    expect(estaciones).toEqual([
      { id: barra, name: 'Barra' },
      { id: cocina, name: 'Cocina' },
    ])
  })

  it.each([
    ['apagar la pantalla', (si: boolean) => setKitchenDisplay(venueId, cocina, si, staffId)],
    ['desactivar la estación', (si: boolean) => updateStation(venueId, cocina, { active: si }, staffId)],
    ['perder el plan', (si: boolean) => (si ? conPlan() : prisma.venueFeature.deleteMany({ where: { venueId } }))],
  ])('%s no esconde lo que ya salía; lo que entra así no cuenta, y al regresar sí', async (_que, poner) => {
    const antes = await comanda()
    await poner(false)
    await comanda(undefined, { entro: a('14:20') })
    expect(await leer()).toMatchObject({ conPantalla: true, rows: [{ id: antes.id }], resumen: { comandas: 1 } })

    await poner(true)
    const despues = await comanda(undefined, { entro: a('14:40') })
    expect((await leer()).rows.map(r => r.id)).toEqual([despues.id, antes.id])
  })

  it('borrada la estación, lo suyo conserva su nombre y su filtro; si la vuelven a crear igual, sale una sola con lo de las dos', async () => {
    const antes = await comanda()
    await deleteStation(venueId, cocina, staffId)
    for (const stationId of [undefined, 'Cocina']) {
      expect(await leer({ stationId })).toMatchObject({
        conPantalla: true,
        estaciones: [{ id: 'Cocina', name: 'Cocina' }],
        rows: [{ id: antes.id, estacion: 'Cocina' }],
      })
    }

    cocina = await estacion('Cocina', a('15:00'))
    const despues = await comanda(undefined, { entro: a('15:10') })
    for (const stationId of [undefined, cocina]) {
      const { rows, estaciones } = await leer({ stationId })
      expect(estaciones).toEqual([{ id: cocina, name: 'Cocina' }])
      expect(rows.map(r => [r.id, r.estacion])).toEqual([
        [despues.id, 'Cocina'],
        [antes.id, 'Cocina'],
      ])
    }
  })

  it('borrada su única estación y con el periodo vacío: sigue siendo un negocio con pantalla, o ya no podría elegir las fechas de antes', async () => {
    await comanda(undefined, { entro: a('14:00', '2026-11-10') })
    await deleteStation(venueId, cocina, staffId)
    expect(await leer()).toMatchObject({ conPantalla: true, estaciones: [], rows: [], resumen: { comandas: 0 } })
  })

  it('y si de esa estación sólo le quedan canceladas, también', async () => {
    await cancelarLaCuenta(await comanda(undefined, { entro: a('14:00', '2026-11-10'), sinTiempos: true }))
    await deleteStation(venueId, cocina, staffId)
    expect(await prisma.kdsOrder.count({ where: { venueId } })).toBe(0)
    expect(await leer()).toMatchObject({ conPantalla: true, estaciones: [], rows: [], resumen: { comandas: 0 } })

    // Las que se armaron sin pantalla (las de una plataforma siempre se arman) no dicen que la hubo.
    await prisma.kdsCancelledOrder.updateMany({ where: { venueId }, data: { hadDisplay: false } })
    expect(await leer()).toMatchObject({ conPantalla: false })
  })

  it('lo de otro negocio, nunca: ni en la lista, ni por folio, ni por su estación', async () => {
    await comanda(undefined, { mesa: '7', folio: 'AJENA-1' })
    const cocinaAjena = cocina
    venueId = await negocio()
    cocina = await estacion('Cocina', a('08:00', '2026-12-01'))
    const propia = await comanda(undefined, { mesa: '7' })

    expect(await leer()).toMatchObject({ rows: [{ id: propia.id }], estaciones: [{ id: cocina }], resumen: { comandas: 1 } })
    expect((await leer({ q: 'AJENA' })).rows).toEqual([])
    expect((await leer({ stationId: cocinaAjena })).rows).toEqual([])
  })

  it('la cabecera que dejó una marca sin su venta no sale', async () => {
    const ahora = new Date()
    await cola(ahora, [
      porFolio(`round:${randomUUID()}:${cocina}`, 'BUMP', ahora),
      porFolio(`round:${randomUUID()}:${cocina}`, 'FALLBACK_PRINTED', ahora),
    ])
    expect(await prisma.kdsOrder.count({ where: { venueId } })).toBe(2)
    expect(await leer(SIN_FECHAS)).toMatchObject({ rows: [], resumen: { comandas: 0 }, pagination: { total: 0 } })
  })
})

describe('lo que armó una versión anterior, que no guardaba estos datos', () => {
  it('sin saber si había pantalla: sale desde que el negocio prendió la primera', async () => {
    await comanda(undefined, { entro: a('13:59') })
    const despues = await comanda(undefined, { entro: a('14:00') })
    await prisma.kdsOrder.updateMany({ where: { venueId }, data: { hadDisplay: null } })
    await prisma.printStation.update({ where: { id: cocina }, data: { kitchenDisplaySince: a('14:00') } })
    expect(await leer()).toMatchObject({ conPantalla: true, rows: [{ id: despues.id }], resumen: { comandas: 1 } })
  })

  it('si falta la hora de un producto, la de la comanda no se inventa: lista y sin hora', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }])
    await listo(c.renglones[0], a('14:05'))
    await listo(c.renglones[1], a('14:14'))
    await prisma.kdsOrderItem.update({ where: { id: c.renglones[0] }, data: { readyTimes: [] } })
    const fila = await laUnica()
    expect(fila).toMatchObject({ estado: 'LISTA', lista: null, segundos: null })
    expect(fila.productos.find(p => p.nombre === 'Sopa')).toMatchObject({ lista: null, segundos: null })
    expect(fila.productos.find(p => p.nombre === 'Taco')).toMatchObject({ lista: a('14:14'), segundos: 840 })
  })

  it('sin tiempos sólo se sabe la hora de la comanda: es la de cada producto', async () => {
    const anterior = (sentAt: Date, status: 'NEW' | 'COMPLETED', completedAt: Date | null) =>
      prisma.kdsOrder.create({
        data: {
          venueId,
          orderNumber: 'RÁPIDO-8',
          customerName: 'Ana',
          printStationId: cocina,
          status,
          sentAt,
          completedAt,
          items: { create: [{ productName: 'Sopa', quantity: 1 }] },
        },
      })
    const terminada = await anterior(a('14:00'), 'COMPLETED', a('14:10'))
    const pendiente = await anterior(a('14:01'), 'NEW', null)
    const deAntesDeEntrar = await anterior(a('14:02'), 'COMPLETED', a('13:50')) // el reloj de la tablet iba atrasado
    const apenasAntes = await anterior(a('14:03'), 'COMPLETED', a('14:02:30')) // dos aparatos con medio minuto de diferencia
    const sinHora = [{ tiempo: null, empezo: null, lista: null, segundos: null }]

    const { rows } = await leer({ q: 'ana' })
    expect(rows).toHaveLength(4)
    expect(rows.find(r => r.id === terminada.id)).toMatchObject({
      orderId: null,
      cuenta: 'Ana',
      estado: 'LISTA',
      lista: a('14:10'),
      segundos: 600,
      productos: [{ tiempo: null, empezo: null, lista: a('14:10'), segundos: 600 }],
    })
    expect(rows.find(r => r.id === pendiente.id)).toMatchObject({ estado: 'SIN_MARCAR', lista: null, segundos: null, productos: sinHora })
    expect(rows.find(r => r.id === deAntesDeEntrar.id)).toMatchObject({ estado: 'LISTA', lista: null, segundos: null, productos: sinHora })
    const alEntrar = { lista: a('14:03'), segundos: 0 }
    expect(rows.find(r => r.id === apenasAntes.id)).toMatchObject({ estado: 'LISTA', ...alEntrar, productos: [alEntrar] })
    expect((await leer({ q: 'rapido' })).rows).toHaveLength(4) // sin cuenta, sólo por su propio folio
  })
})

describe('los números de arriba', () => {
  it('resumen exacto con más comandas que la página', async () => {
    const hoy = hoyDeNegocio(TZ)
    const ayer = addCivilDays(hoy, -1)
    for (let i = 0; i < 8; i++) {
      const entro = minutosDespues(i * 2, a('13:00', ayer))
      await marcadas([minutosDespues(10, entro)], { entro })
    }
    await marcadas(Array(5).fill(a('16:00', ayer)), { entro: a('15:00', ayer) })
    const cancelada = await comanda(undefined, { entro: a('15:30', ayer) })
    await marcar(cancelada.renglones[0], 'CANCEL', a('15:31', ayer))
    await saleEnPapel(await comanda(undefined, { entro: a('15:40', ayer) }), a('15:41', ayer))
    await comanda(undefined, { entro: a('12:00', ayer) })
    await comanda(undefined, { entro: inicioDelDiaDeNegocio(hoy, TZ) })

    const { resumen, rows, pagination } = await leer({ ...SIN_FECHAS, pageSize: 3 })
    expect(resumen).toEqual({
      comandas: 17,
      listas: 13,
      canceladas: 1,
      enCocina: 1,
      enPapel: 1,
      sinMarcar: 1,
      deGolpe: 5,
      tiempoTipico: { segundos: 600, de: 8 },
    })
    expect(rows).toHaveLength(3)
    expect(pagination).toEqual({ page: 1, pageSize: 3, total: 17, totalPages: 6 })
  })

  it('con 4 listas no hay tiempo típico; con la quinta, sí', async () => {
    await marcadas([1, 3, 10, 20].map(m => minutosDespues(m)))
    expect((await leer()).resumen).toMatchObject({ listas: 4, tiempoTipico: null })
    await marcadas([minutosDespues(5)])
    expect((await leer()).resumen).toMatchObject({ listas: 5, tiempoTipico: { segundos: 300, de: 5 } })
  })

  it('cuatro juntas no son de golpe; cinco dentro de 30 segundos sí', async () => {
    await marcadas(['14:10:00', '14:10:10', '14:10:20', '14:10:30'].map(h => a(h)))
    await marcadas([a('14:10:15')], { estacion: await estacion('Barra', null) }) // la quinta es de otra estación
    expect((await leer()).resumen.deGolpe).toBe(0)

    const juntas = await marcadas(['14:20:00', '14:20:07', '14:20:15', '14:20:22', '14:20:30'].map(h => a(h)))
    const { rows, resumen } = await leer()
    expect(resumen).toMatchObject({ listas: 10, deGolpe: 5, tiempoTipico: { segundos: 615, de: 5 } }) // las de golpe no se miden
    expect(new Set(rows.filter(r => r.deGolpe).map(r => r.id))).toEqual(new Set(juntas))
  })

  it('con marcas en 0, 1, 2, 57 y 58 segundos ninguna es de golpe', async () => {
    await marcadas(['14:10:00', '14:10:01', '14:10:02', '14:10:57', '14:10:58'].map(h => a(h)))
    expect((await leer()).resumen).toMatchObject({ listas: 5, deGolpe: 0 })
  })

  it('lo que se quedó más de un día en la pantalla y se limpió después no es de golpe ni cuenta en el tiempo típico', async () => {
    const alLimpiar = a('14:30', DOS_DESPUES)
    await marcadas(Array(5).fill(alLimpiar))
    expect((await leer()).resumen).toMatchObject({ listas: 5, deGolpe: 0, tiempoTipico: null })

    // Ni les suma a las de ese día que se marcaron junto con ellas.
    const losTresDias = async () => (await leer({ to: DOS_DESPUES })).resumen
    const deEseDia = { entro: a('14:20', DOS_DESPUES) }
    await marcadas(Array(4).fill(alLimpiar), deEseDia)
    expect(await losTresDias()).toMatchObject({ listas: 9, deGolpe: 0, tiempoTipico: null })
    await marcadas([a('14:40', DOS_DESPUES)], deEseDia)
    expect(await losTresDias()).toMatchObject({ listas: 10, deGolpe: 0, tiempoTipico: { segundos: 600, de: 5 } })
    await marcadas([alLimpiar], deEseDia)
    expect(await losTresDias()).toMatchObject({ listas: 11, deGolpe: 5 })
  })

  // Cuatro son de un día y la quinta de otro. Las últimas esperaron el día completo: es lo más lejos que puede estar una vecina.
  it.each([
    {
      juntas: 'a las 4:10',
      cuatro: { entro: a('03:55', SIGUIENTE), marcadas: a('04:10', SIGUIENTE) },
      quinta: { entro: a('04:01', SIGUIENTE), marcadas: a('04:10', SIGUIENTE) },
      dias: [DIA, SIGUIENTE],
    },
    {
      juntas: 'a las 4:00, unas antes y otra después',
      cuatro: { entro: a('03:55', SIGUIENTE), marcadas: a('03:59:50', SIGUIENTE) },
      quinta: { entro: a('04:00', SIGUIENTE), marcadas: a('04:00:10', SIGUIENTE) },
      dias: [DIA, SIGUIENTE],
    },
    {
      juntas: 'a las 4:00, un día después de que entraran las cuatro',
      cuatro: { entro: a('03:59:59', SIGUIENTE), marcadas: a('03:59:59', DOS_DESPUES) },
      quinta: { entro: a('04:00:20', DOS_DESPUES), marcadas: a('04:00:25', DOS_DESPUES) },
      dias: [DIA, DOS_DESPUES],
    },
  ])('la misma comanda lleva la misma marca «De golpe» en cualquier periodo: juntas $juntas', async ({ cuatro, quinta, dias }) => {
    await marcadas(Array(4).fill(cuatro.marcadas), { entro: cuatro.entro })
    await marcadas([quinta.marcadas], { entro: quinta.entro })
    const enElPeriodo = async (from: string, to: string) => {
      const { comandas, deGolpe } = (await leer({ from, to })).resumen
      return { comandas, deGolpe }
    }
    const [uno, otro] = dias
    expect(await enElPeriodo(uno, otro)).toEqual({ comandas: 5, deGolpe: 5 })
    expect(await enElPeriodo(uno, uno)).toEqual({ comandas: 4, deGolpe: 4 })
    expect(await enElPeriodo(otro, otro)).toEqual({ comandas: 1, deGolpe: 1 })
  })
})

describe('la cuenta que cambió de mesa', () => {
  it('pedida en la 7 y movida a la 12: dice las dos, y sale buscando cualquiera; lo que se pide ya en la 12 no lo dice', async () => {
    const c = await comanda(undefined, { mesa: '7' })
    expect(await laUnica()).toMatchObject({ cuenta: 'Mesa 7', sePidioEn: null })

    await moveOrderToTable(venueId, c.orderId, await lugar('12'))
    for (const q of ['', 'mesa 7', 'mesa 12', '7', '12', 'mesa']) {
      expect(await laUnica({ q })).toMatchObject({ cuenta: 'Mesa 12', sePidioEn: 'Mesa 7' })
    }

    const segunda = await pedir(c.orderId, undefined, { entro: a('14:30') })
    expect((await leer()).rows).toMatchObject([
      { id: segunda.id, cuenta: 'Mesa 12', sePidioEn: null },
      { id: c.id, cuenta: 'Mesa 12', sePidioEn: 'Mesa 7' },
    ])
    expect(await laUnica({ q: 'mesa 7' })).toMatchObject({ id: c.id })
  })

  it('un lugar de barra pasado a una mesa', async () => {
    const c = await comanda(undefined, { mesa: 'Barra 3', ficha: true })
    await moveOrderToTable(venueId, c.orderId, await lugar('7'))
    for (const q of ['barra 3', 'mesa 7']) expect(await laUnica({ q })).toMatchObject({ cuenta: 'Mesa 7', sePidioEn: 'Barra 3' })
  })

  it.each([
    {
      pedida: 'M7',
      cuenta: 'Mesa M12',
      trae: ['7', 'mesa 7', 'm7', 'mesa m7', '12', 'mesa 12', 'm12', 'mesa m12'],
      no: ['2', 'mesa 2', '1', 'm1', '17', '70'],
    },
    // Cada nombre cuenta por separado: la «Barra 7» acaba en 7 y la «Mesa M12» empieza con «mesa», pero ninguna es la mesa 7.
    { pedida: 'Barra 7', cuenta: 'Mesa M12', trae: ['7', '12', 'mesa 12'], no: ['mesa 7', 'm7', '2'] },
  ])(
    'con letra y número: pedida en la $pedida y movida a la M12, sale por el número de cualquiera de las dos',
    async ({ pedida, trae, no, ...es }) => {
      const c = await comanda(undefined, { mesa: pedida })
      await moveOrderToTable(venueId, c.orderId, await lugar('M12'))
      for (const q of trae) expect({ q, rows: (await leer({ q })).rows }).toMatchObject({ q, rows: [es] })
      for (const q of no) expect({ q, rows: (await leer({ q })).rows }).toEqual({ q, rows: [] })
    },
  )

  it('si la cuenta ya no tiene mesa, es la de donde se pidió', async () => {
    const { orderId: id } = await comanda(undefined, { mesa: '7' })
    await prisma.order.update({ where: { id }, data: { tableId: null } }) // como al soltar de la mesa una cuenta olvidada
    expect(await laUnica({ q: 'mesa 7' })).toMatchObject({ cuenta: 'Mesa 7', sePidioEn: null })
  })
})

describe('búsqueda y orden', () => {
  it('busca por mesa, por nombre y por folio', async () => {
    const acabanEn7 = ['7', 'Mesa 7', 'M7', 'Mesa M7', 'T7', 'T 7']
    const dicenMesa = [...acabanEn7, '17', 'M17', '70', 'M70', '107', 'M1', 'M11', 'M12', 'Mesa Terraza', 'Mesa 1001', 'M1001', '10011']
    const mesas = [...dicenMesa, 'Barra 7', 'Barra M7', 'VIP2', 'ÁREA 5', '50% off_!']
    const quien = new Map<string, string>()
    for (const mesa of mesas) quien.set((await comanda(undefined, { mesa })).id, mesa)
    quien.set((await comanda(undefined, { cliente: 'José Peña', folio: 'ORD-1001777' })).id, 'José')
    quien.set((await comanda(undefined, { mesa: 'Barra 3', ficha: true, cliente: 'Lucía', folio: 'W2345' })).id, 'Lucía')

    const casos: Array<[string, string[]]> = [
      // Sólo el número: la mesa cuyo nombre acaba en ese número completo. Con «mesa» delante, sólo las que se llaman mesa.
      ['7', [...acabanEn7, 'Barra 7', 'Barra M7']],
      ['mesa 7', acabanEn7],
      ['  MESA  7 ', acabanEn7],
      ['7\u0000', [...acabanEn7, 'Barra 7', 'Barra M7']],
      ['17', ['17', 'M17']],
      ['1', ['M1']],
      ['2', ['VIP2']],
      ['mesa 2', []],
      ['3', ['Lucía']],
      ['mesa 3', []],
      // Con su letra, ésa y ninguna otra.
      ['m7', ['M7', 'Mesa M7']],
      ['mesa m7', ['M7', 'Mesa M7']],
      ['t7', ['T7']],
      ['m1', ['M1']],
      ['Mesa M1', ['M1']],
      ['M 1', []],
      ['barra 3', ['Lucía']],
      ['vip2', ['VIP2']],
      ['Mesa Terraza', ['Mesa Terraza']],
      ['Mesa 1001', ['Mesa 1001', 'M1001']],
      ['1001', ['José']],
      ['ord-1001', ['José']],
      ['w2345', ['Lucía']], // así son los folios de la tienda en línea
      ['area', ['ÁREA 5']],
      ['jose', ['José']],
      ['lucia', ['Lucía']],
      ['%', ['50% off_!']],
      ['_', ['50% off_!']],
      ['!', ['50% off_!']],
      ['mesa', dicenMesa], // sin mesa no hay etiqueta que buscar
      ['   ', [...quien.values()]],
    ]
    for (const [q, esperadas] of casos) {
      const { rows } = await leer({ q })
      expect({ q, trae: rows.map(r => quien.get(r.id)).sort() }).toEqual({ q, trae: [...esperadas].sort() })
    }
    const cuentas = new Map((await leer()).rows.map(r => [quien.get(r.id), r.cuenta]))
    expect([cuentas.get('7'), cuentas.get('Mesa 7'), cuentas.get('José'), cuentas.get('Lucía')]).toEqual([
      'Mesa 7',
      'Mesa 7',
      'José Peña',
      'Lucía',
    ])
  })

  it('filtrar por mesa o por estación no quita «De golpe» ni esconde estaciones', async () => {
    const barra = await estacion('Barra', null)
    const [deLaMesa3] = await marcadas([a('14:10:03')], { mesa: '3' })
    await marcadas(['14:10:00', '14:10:01', '14:10:02', '14:10:04'].map(h => a(h)))
    const [deLaBarra] = await marcadas([a('14:10:05')], { estacion: barra })

    const estaciones = [
      { id: barra, name: 'Barra' },
      { id: cocina, name: 'Cocina' },
    ]
    expect(await leer({ q: 'mesa 3' })).toMatchObject({ rows: [{ id: deLaMesa3, deGolpe: true }], resumen: { deGolpe: 1 }, estaciones })
    expect(await leer({ stationId: cocina })).toMatchObject({ resumen: { comandas: 5, deGolpe: 5 }, estaciones })
    expect(await leer({ stationId: barra })).toMatchObject({ rows: [{ id: deLaBarra, deGolpe: false }], estaciones })
  })

  it('la más nueva primero, y las páginas no repiten ni se saltan una con la misma hora', async () => {
    const mismas: Comanda[] = []
    for (let i = 0; i < 5; i++) mismas.push(await comanda())
    mismas.sort((x, y) => (x.id < y.id ? -1 : 1))
    // Marcadas en otro orden que el de su id: si no, un índice se las da ya ordenadas a la consulta y el empate sale bien sin pedirlo.
    for (const [minuto, i] of [2, 0, 4, 1, 3].entries()) await terminar(mismas[i], a(`14:1${minuto}`))
    const nueva = (await comanda(undefined, { entro: a('14:05') })).id

    const ids: string[] = []
    for (const page of [1, 2, 3]) {
      const { rows, pagination } = await leer({ page, pageSize: 2 })
      expect(pagination).toEqual({ page, pageSize: 2, total: 6, totalPages: 3 })
      ids.push(...rows.map(r => r.id))
    }
    expect(ids).toEqual([nueva, ...mismas.map(c => c.id).reverse()])
    expect(await leer({ page: 4, pageSize: 2 })).toMatchObject({ rows: [], resumen: { comandas: 6 }, pagination: { total: 6 } })
  })

  it('un rango que termina antes de empezar se dice, no sale vacío', async () => {
    const alReves = 'El rango termina antes de empezar'
    await expect(leer({ from: SIGUIENTE, to: DIA })).rejects.toThrow(alReves)
    await expect(leer({ from: undefined, to: '2026-01-01' })).rejects.toThrow(alReves) // sólo «hasta», con una fecha vieja
  })

  it('el día va de 4:00 a 4:00', async () => {
    const barra = await estacion('Barra', null)
    for (const entro of [a('04:00'), a('03:59', SIGUIENTE)]) await comanda(undefined, { entro })
    for (const entro of [a('03:59'), a('04:00', SIGUIENTE)]) await comanda(undefined, { entro, estacion: barra })
    const { rows, resumen, estaciones } = await leer()
    expect(rows.map(r => r.entro)).toEqual([a('03:59', SIGUIENTE), a('04:00')])
    expect(resumen.comandas).toBe(2)
    expect(estaciones).toEqual([{ id: cocina, name: 'Cocina' }]) // las del periodo
    // Sin la marca del panel nuevo, el día de calendario de siempre.
    expect((await leer({ diaDeNegocio: false })).rows.map(r => r.entro)).toEqual([a('04:00'), a('03:59')])
  })
})
