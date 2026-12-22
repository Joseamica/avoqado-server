/**
 * Historial de comandas de cocina (hz:nube0000:na45839e) contra Postgres de verdad: qué hora es cuál, qué comandas cuentan, los números
 * de arriba, la búsqueda y el orden. Las marcas las hacen los servicios de cocina, la caja y la cola —nunca el JSON de la bitácora a
 * mano— y después se les pone la hora del caso.
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { leerHistorialDeCocina, type FiltrosDeHistorialDeCocina } from '@/services/dashboard/historialDeCocina.service'
import { deleteStation, setKitchenDisplay } from '@/services/dashboard/printStation.dashboard.service'
import { cancelDeliveryOrder } from '@/services/delivery-channels/core/cancelDeliveryOrder.service'
import { marcarRetirosEnComandas } from '@/services/delivery-channels/core/lineRemoval.service'
import { initialPreparation } from '@/services/kds/kitchenPreparation'
import { applyKitchenPreparation, finishPreparationTicket, recallPreparationTicket } from '@/services/kds/kitchenPreparation.service'
import {
  marcarRenglonesAnuladosEnComandas,
  ponerComandasConSuCuenta,
  tomarCandadoDeComandas,
} from '@/services/kds/kitchenTicketAuthoring.service'
import { updateKdsOrderStatus } from '@/services/mobile/kds.mobile.service'
import { cancelOrder, mergeOrders, payCashOrder, splitOrderBySeat, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { voidItems } from '@/services/tpv/order.tpv.service'
import { assignTable, moveOrderToTable } from '@/services/tpv/table.tpv.service'
import { hoyDeNegocio, inicioDelDiaDeNegocio } from '@/utils/diaDeNegocio'
import { addCivilDays } from '@/utils/venueDateKeys'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
// El setup de integración la apaga; «cuándo se prendió la primera pantalla» sale de ella.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))

const SUF = `historial-${Date.now()}`
const TZ = 'America/Mexico_City'
/** Un día ya pasado: la hora de cada marca es la del caso, no la de cuando corre la prueba. */
const DIA = '2026-12-10'
const SIGUIENTE = '2026-12-11'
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
let cocina: string
let empezoLaPrueba: Date
let n = 0

async function negocio(): Promise<string> {
  const nombre = `${SUF}-${venues.length}`
  const { id } = await prisma.venue.create({
    data: { organizationId: orgId, name: nombre, slug: nombre, status: 'ACTIVE', timezone: TZ },
  })
  venues.push(id)
  await prisma.venueFeature.create({ data: { venueId: id, featureId: planId, monthlyPrice: 0 } })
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
  empezoLaPrueba = new Date()
})

afterAll(async () => {
  if (!venues.length) return
  const suyos = { venueId: { in: venues } }
  await prisma.activityLog.deleteMany({ where: suyos })
  await prisma.posSyncIntent.deleteMany({ where: suyos })
  await prisma.kdsOrder.deleteMany({ where: suyos })
  await prisma.payment.deleteMany({ where: suyos })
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

interface Producto {
  nombre: string
  cantidad?: number
  tiempo?: typeof INMEDIATO | typeof SEGUNDO
  asiento?: number
  modificadores?: string[]
  notas?: string
}

/**
 * Una cuenta y su comanda con tiempos: entra a las 14:00 con cada producto pendiente, o retenido si es del segundo tiempo. `sinTiempos` es
 * la de una plataforma o de un giro sin tiempos: la cocina la marca entera.
 */
async function comanda(
  productos: Producto[] = [{ nombre: 'Sopa' }],
  c: {
    id?: string
    entro?: Date
    estacion?: string | null
    mesa?: string
    ficha?: boolean
    cliente?: string
    folio?: string
    sinTiempos?: boolean
  } = {},
) {
  n += 1
  const folio = c.folio ?? `F-${n}`
  const tableId = c.mesa
    ? (await prisma.table.create({ data: { venueId, number: c.mesa, capacity: 4, qrCode: randomUUID(), isTabSlot: c.ficha ?? false } })).id
    : null
  const cuenta = await prisma.order.create({
    data: {
      venueId,
      tableId,
      orderNumber: folio,
      customerName: c.cliente,
      subtotal: 0,
      taxAmount: 0,
      total: 0,
      items: {
        create: productos.map(p => ({
          productName: p.nombre,
          quantity: p.cantidad ?? 1,
          seat: p.asiento,
          unitPrice: 0,
          taxAmount: 0,
          total: 0,
        })),
      },
    },
    include: { items: true },
  })
  const deLaCuenta = productos.map(p => cuenta.items.find(i => i.productName === p.nombre)!.id)
  const { id, items } = await prisma.kdsOrder.create({
    data: {
      id: c.id,
      venueId,
      orderId: cuenta.id,
      orderNumber: folio,
      sourceKey: `round:${randomUUID()}:none`,
      preparationVersion: c.sinTiempos ? 0 : 1,
      printStationId: c.estacion === undefined ? cocina : c.estacion,
      createdAt: c.entro ?? a('14:00'),
      items: {
        create: productos.map((p, i) => ({
          productName: p.nombre,
          quantity: p.cantidad ?? 1,
          modifiers: p.modificadores && JSON.stringify(p.modificadores),
          notes: p.notas,
          orderItemId: deLaCuenta[i],
          serviceCourse: p.tiempo,
          preparation: c.sinTiempos ? undefined : initialPreparation(p.cantidad ?? 1, p.tiempo?.kind ?? 'IMMEDIATE'),
        })),
      },
    },
    include: { items: true },
  })
  return { id, orderId: cuenta.id, folio, deLaCuenta, renglones: productos.map(p => items.find(i => i.productName === p.nombre)!.id) }
}
type Comanda = Awaited<ReturnType<typeof comanda>>

/** Una cuenta abierta en una mesa, sin nada pedido. */
const cuentaEnMesa = async (mesa: string, folio = `MESA-${mesa}`) =>
  prisma.order.create({
    data: {
      venueId,
      orderNumber: folio,
      tableId: (await prisma.table.create({ data: { venueId, number: mesa, capacity: 4, qrCode: randomUUID() } })).id,
      subtotal: 0,
      taxAmount: 0,
      total: 0,
    },
  })

/** La bitácora guarda la hora de llegada, que aquí es «ahora»: a lo que se acaba de marcar se le pone la del caso (siempre pasada). */
const ponerHora = (hora: Date) =>
  prisma.activityLog.updateMany({
    where: { venueId, entity: 'KdsOrderItem', createdAt: { gte: empezoLaPrueba } },
    data: { createdAt: hora },
  })

/** La bitácora de la estación y la de abrir una mesa no se esperan al guardar: aquí sí, y se les pone la hora del caso. */
async function fecharLaDe(entity: 'PrintStation' | 'Table', hora: Date) {
  const nueva = { venueId, entity, createdAt: { gte: empezoLaPrueba } }
  for (let i = 0; i < 200 && !(await prisma.activityLog.count({ where: nueva })); i++) await new Promise(r => setTimeout(r, 25))
  expect(await prisma.activityLog.updateMany({ where: nueva, data: { createdAt: hora } })).toEqual({ count: 1 })
}

/** Con `enLaTablet`, la marca llegó por la cola a las `hora` y el reloj de esa tablet decía `enLaTablet`. */
async function marcar(renglon: string, action: string, hora: Date, cantidad = 1, enLaTablet?: Date, deviceId = 'tablet-a') {
  const { preparationRevision, kdsOrder } = await prisma.kdsOrderItem.findUniqueOrThrow({
    where: { id: renglon },
    select: { preparationRevision: true, kdsOrder: { select: { orderId: true } } },
  })
  await applyKitchenPreparation(
    venueId,
    kdsOrder.orderId!,
    {
      action,
      ...(action === 'CANCEL' || action === 'REOPEN' ? { reason: 'Prueba' } : {}),
      items: [{ id: renglon, expectedRevision: preparationRevision, quantity: cantidad }],
    },
    staffId,
    undefined,
    undefined,
    enLaTablet && { hora: enLaTablet, deviceId },
  )
  await ponerHora(hora)
}

/** «Listo» son dos pasos: preparar y listo. */
async function listo(renglon: string, hora: Date, cantidad = 1) {
  await marcar(renglon, 'START', hora, cantidad)
  await marcar(renglon, 'READY', hora, cantidad)
}

async function deshacer(comandaId: string, hora: Date) {
  const { kitchenDoneAt } = await prisma.kdsOrder.findUniqueOrThrow({ where: { id: comandaId }, select: { kitchenDoneAt: true } })
  await recallPreparationTicket(venueId, comandaId, staffId, kitchenDoneAt!.toISOString())
  await ponerHora(hora)
}

const anularEnLaCaja = (orderItemId: string) =>
  prisma.$transaction(tx => marcarRenglonesAnuladosEnComandas(tx, venueId, [orderItemId], { staffId, reason: 'Prueba' }))

const cancelarLaCuenta = (c: Comanda) => cancelOrder(venueId, c.orderId, 'Prueba', staffId)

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

/** Una comanda por cada hora, marcada a esa hora. */
async function marcadas(horas: Date[], c: Parameters<typeof comanda>[1] = {}) {
  const ids: string[] = []
  for (const hora of horas) {
    const { id, renglones } = await comanda(undefined, c)
    await listo(renglones[0], hora)
    ids.push(id)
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
    const c = await comanda([{ nombre: 'Sopa', tiempo: INMEDIATO, modificadores: ['Sin cebolla'], notas: 'Bien caliente' }], { mesa: '4' })
    await listo(c.renglones[0], a('14:14'))

    expect((await leer()).rows).toEqual([
      {
        id: c.id,
        orderId: c.orderId,
        folio: c.folio,
        cuenta: 'Mesa 4',
        seAbrioEn: null,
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

  it('lo que se deshizo y luego se canceló no deja su hora', async () => {
    const c = await comanda([{ nombre: 'Agua', cantidad: 2 }])
    const [agua] = c.renglones
    await listo(agua, a('14:05'))
    await marcar(agua, 'DELIVER', a('14:06'))
    await listo(agua, a('14:20'))
    await deshacer(c.id, a('14:21'))
    await marcar(agua, 'CANCEL', a('14:25'))
    expect(await laUnica()).toMatchObject({ lista: a('14:05'), segundos: 300, productos: [{ lista: a('14:05'), segundos: 300 }] })
  })

  it('las dos listas a las 14:10 y una cancelada 14:20: queda 14:10', async () => {
    const c = await comanda([{ nombre: 'Pan', cantidad: 2 }])
    await listo(c.renglones[0], a('14:10'), 2)
    await marcar(c.renglones[0], 'CANCEL', a('14:20'))
    expect(await laUnica()).toMatchObject({ lista: a('14:10'), segundos: 600, productos: [{ cancelados: 1, lista: a('14:10') }] })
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

  it('entregada, y su cuenta unida a otra: sigue lista con su hora', async () => {
    const c = await comanda(undefined, { mesa: '4' })
    await listo(c.renglones[0], a('14:05'))
    await marcar(c.renglones[0], 'DELIVER', a('14:08'))
    await mergeOrders(venueId, (await cuentaEnMesa('9')).id, c.orderId)
    // Unirla también la deja en CANCELLED, pero nadie la canceló.
    expect(await prisma.order.findUniqueOrThrow({ where: { id: c.orderId } })).toMatchObject({ status: 'CANCELLED' })
    expect(await laUnica()).toMatchObject({ id: c.id, estado: 'LISTA', lista: a('14:05'), segundos: 300 })
  })

  it('una marca hecha tres días después cuenta al pedir sólo el día en que entró', async () => {
    const c = await comanda()
    const tresDiasDespues = a('14:00', '2026-12-13')
    await listo(c.renglones[0], tresDiasDespues)
    await prisma.kdsOrder.update({ where: { id: c.id }, data: { updatedAt: tresDiasDespues } }) // la marca la cambió a esa hora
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
    const c = await comanda([{ nombre: 'Pasta', tiempo: SEGUNDO }], { entro: new Date(Date.now() - 600_000) })
    await finishPreparationTicket(venueId, c.id, staffId, [{ id: c.renglones[0], preparationRevision: 0 }])
    const { lista, segundos, productos } = await laUnica(SIN_FECHAS) // con las horas que puso el servicio
    const [pasta] = productos
    expect(pasta.empezo!.getTime()).toBeGreaterThanOrEqual(empezoLaPrueba.getTime())
    expect(pasta.segundos).toBeGreaterThanOrEqual(0)
    expect(pasta.segundos).toBeLessThan(60)
    expect({ lista, segundos }).toEqual({ lista: pasta.lista, segundos: null })
  })

  it('juntar y separar cuentas conserva las horas', async () => {
    const juntada = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }], { mesa: '4' })
    await listo(juntada.renglones[0], a('14:05'))
    const destino = await cuentaEnMesa('9', 'DESTINO')
    await mergeOrders(venueId, destino.id, juntada.orderId) // mueve la comanda con `ponerComandasConSuCuenta`
    await listo(juntada.renglones[1], a('14:20'))

    const enB = await laUnica({ q: 'mesa 9' })
    expect(enB).toMatchObject({
      id: juntada.id,
      orderId: destino.id,
      folio: 'DESTINO',
      cuenta: 'Mesa 9',
      lista: a('14:20'),
      segundos: 1200,
    })
    expect(enB.productos.find(p => p.nombre === 'Sopa')).toMatchObject({ lista: a('14:05'), segundos: 300 })
    expect((await leer({ q: 'mesa 4' })).rows).toEqual([])
  })

  it('juntar y separar cuentas conserva las horas al mover sólo una parte a un folio nuevo', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }], { mesa: '4' })
    await listo(c.renglones[0], a('14:05'))
    const { created } = await splitOrderItems(venueId, c.orderId, [c.deLaCuenta[0]])
    await prisma.$transaction(async tx => {
      await tomarCandadoDeComandas(tx, created.id)
      await ponerComandasConSuCuenta(tx, venueId, created.id)
    })
    await listo(c.renglones[1], a('14:20'))

    const { rows } = await leer()
    expect(rows).toHaveLength(2)
    expect(rows.find(r => r.folio === created.orderNumber)).toMatchObject({
      orderId: created.id,
      entro: a('14:00'),
      lista: a('14:05'),
      segundos: 300,
      productos: [{ id: c.renglones[0], nombre: 'Sopa', lista: a('14:05'), segundos: 300 }],
    })
    expect(rows.find(r => r.id === c.id)).toMatchObject({ lista: a('14:20'), segundos: 1200, productos: [{ nombre: 'Taco' }] })
  })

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

  it('separar un producto y cancelar la cuenta original: lo separado sigue listo, lo demás se canceló', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }])
    for (const r of c.renglones) await listo(r, a('14:10'))
    const { created } = await splitOrderItems(venueId, c.orderId, [c.deLaCuenta[1]])
    await cancelarLaCuenta(c)

    const { rows } = await leer()
    expect(rows).toHaveLength(2)
    expect(rows.find(r => r.orderId === created.id)).toMatchObject({
      estado: 'LISTA',
      lista: a('14:10'),
      productos: [{ nombre: 'Taco', cancelados: 0 }],
    })
    expect(rows.find(r => r.orderId === c.orderId)).toMatchObject({
      estado: 'CANCELADA',
      lista: null,
      productos: [{ nombre: 'Sopa', cancelados: 1 }],
    })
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

  it.each([
    ['un pedido de una plataforma, sin marcar', null, cancelarEnLaPlataforma],
    ['un pedido de una plataforma, terminado 14:12', a('14:12'), cancelarEnLaPlataforma],
    ['una venta sin tiempos, sin marcar', null, cancelarLaCuenta],
  ])('cancelar %s: se borra de la pantalla de cocina, y aquí sale cancelada', async (_que, terminada, cancelar) => {
    const c = await comanda([{ nombre: 'Taco', cantidad: 2, modificadores: ['Sin cebolla'] }], { sinTiempos: true })
    if (terminada) {
      await updateKdsOrderStatus(venueId, c.id, 'COMPLETED')
      await prisma.kdsOrder.update({ where: { id: c.id }, data: { completedAt: terminada } })
    }
    await cancelar(c)
    expect(await prisma.kdsOrder.count({ where: { venueId } })).toBe(0)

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

  it('sin internet, de la cola al reporte: liberado hace 80 s y listo hace 40 son 40 segundos', async () => {
    const ahora = Date.now()
    const c = await comanda([{ nombre: 'Pasta', tiempo: SEGUNDO }], { entro: new Date(ahora - 120_000) })
    const paso = (seq: number, action: string, haceMs: number) => ({
      id: randomUUID(),
      seq,
      type: 'KDS_ITEM_PROGRESS' as const,
      staffId,
      createdAtLocal: ahora - haceMs,
      payload: { orderId: c.orderId, action, items: [{ id: c.renglones[0], expectedRevision: seq - 1, quantity: 1 }] },
    })
    const acks = await processIntents({
      venueId,
      staffId,
      deviceId: randomUUID(),
      authorizeIntent: () => true,
      intents: [paso(1, 'RELEASE', 80_000), paso(2, 'START', 40_000), paso(3, 'READY', 40_000)],
    })
    expect(acks.map(x => x.status)).toEqual(['ACKED', 'ACKED', 'ACKED'])

    expect((await laUnica(SIN_FECHAS)).productos).toMatchObject([
      { empezo: new Date(ahora - 80_000), lista: new Date(ahora - 40_000), segundos: 40 },
    ])
  })

  it('manda la hora de la tablet (14:09), no la de llegada (14:55)', async () => {
    const c = await comanda()
    await marcar(c.renglones[0], 'START', a('14:55'), 1, a('14:09'))
    await marcar(c.renglones[0], 'READY', a('14:55'), 1, a('14:09'))
    expect(await laUnica()).toMatchObject({ lista: a('14:09'), segundos: 540, productos: [{ lista: a('14:09') }] })
  })

  it('un reloj atrasado no pone la marca antes de deshacer', async () => {
    const c = await comanda()
    await listo(c.renglones[0], a('14:05'))
    await deshacer(c.id, a('14:10'))
    await marcar(c.renglones[0], 'READY', a('14:12'), 1, a('14:07'))
    expect(await laUnica()).toMatchObject({ lista: a('14:10'), segundos: 600, productos: [{ lista: a('14:10') }] })
  })

  it('una hora de antes de que entrara la comanda (reloj atrasado) no se cree: vale la de llegada', async () => {
    const c = await comanda()
    await marcar(c.renglones[0], 'START', a('14:20'), 1, a('13:55'))
    await marcar(c.renglones[0], 'READY', a('14:20'), 1, a('13:55'))
    await marcadas([1, 3, 10, 20].map(m => minutosDespues(m)))
    const { rows, resumen } = await leer()
    expect(rows.find(r => r.id === c.id)).toMatchObject({
      estado: 'LISTA',
      lista: a('14:20'),
      segundos: 1200,
      productos: [{ lista: a('14:20'), segundos: 1200 }],
    })
    expect(resumen).toMatchObject({ listas: 5, tiempoTipico: { segundos: 600, de: 5 } })
  })

  /** Con el reloj de la tablet corrido `minutos`: unas marcas con internet ese `dia`, que tardan segundos en llegar, y una que se tocó a las 14:09 sin él y llegó 14:55. */
  async function marcadaSinInternet(minutos: number, conInternet: number, deviceId = 'tablet-a', dia = DIA) {
    const enLaTablet = (hora: Date) => minutosDespues(minutos, hora)
    for (let i = 0; i < conInternet; i++) {
      const hora = minutosDespues(i, a('14:00', dia))
      const { renglones } = await comanda(undefined, { entro: a('14:00', dia) })
      await marcar(renglones[0], 'START', new Date(hora.getTime() + i * 1000), 1, enLaTablet(hora), deviceId)
    }
    const { id, renglones } = await comanda()
    for (const paso of ['START', 'READY']) await marcar(renglones[0], paso, a('14:55'), 1, enLaTablet(a('14:09')), deviceId)
    return id
  }

  it.each([
    { reloj: 'una hora atrás', minutos: -60, conInternet: 5, dice: '14:09' },
    { reloj: 'diez minutos adelante', minutos: 10, conInternet: 5, dice: '14:09' },
    { reloj: 'en hora', minutos: 0, conInternet: 5, dice: '14:09' },
    { reloj: 'una hora atrás, con internet sólo el día anterior', minutos: -60, conInternet: 5, dia: '2026-12-09', dice: '14:09' },
    { reloj: 'una hora atrás, con internet sólo tres días antes', minutos: -60, conInternet: 5, dia: '2026-12-07', dice: '14:55' },
    // Con menos de cinco con internet no se sabe cuánto va corrido: se le cree si es creíble, y si no, vale la de llegada.
    { reloj: 'diez minutos adelante, con pocas marcas', minutos: 10, conInternet: 4, dice: '14:19' },
    { reloj: 'una hora atrás, con pocas marcas', minutos: -60, conInternet: 4, dice: '14:55' },
  ])('tocada 14:09 sin internet en una tablet $reloj: dice $dice', async ({ minutos, conInternet, dia, dice }) => {
    const id = await marcadaSinInternet(minutos, conInternet, undefined, dia)
    // Lo mismo si se pide sólo ese día que si se piden varios.
    for (const { rows } of [await leer(), await leer({ from: '2026-12-07' })]) {
      expect(rows.find(r => r.id === id)).toMatchObject({ estado: 'LISTA', lista: a(dice), productos: [{ lista: a(dice) }] })
    }
  })

  it('una tablet en hora y otra una hora atrás: cada una con su reloj', async () => {
    const ids = [await marcadaSinInternet(0, 5, 'tablet-a'), await marcadaSinInternet(-60, 5, 'tablet-b')]
    const { rows } = await leer()
    expect(ids.map(id => rows.find(r => r.id === id)?.lista)).toEqual([a('14:09'), a('14:09')])
  })

  // Un corte no es un reloj corrido, aunque retrase todas las marcas: cada producto con la hora en que se tocó y la hora en que llegó.
  it.each([
    {
      caso: 'cinco productos, de 14:05 a 14:13, que llegan juntos a las 14:50',
      toques: ['14:05', '14:07', '14:09', '14:11', '14:13'].map(tocado => [tocado, '14:50']),
    },
    {
      caso: 'seis que llegan 2, 3, 5, 8, 12 y 20 minutos tarde, con el internet que va y viene',
      toques: [
        ['14:02', '14:04'],
        ['14:06', '14:09'],
        ['14:10', '14:15'],
        ['14:14', '14:22'],
        ['14:18', '14:30'],
        ['14:22', '14:42'],
      ],
    },
    { caso: 'la comanda entera de golpe a las 14:05, que llega a las 14:50', toques: Array.from({ length: 5 }, () => ['14:05', '14:50']) },
  ])('sin internet en una tablet en hora, cada uno conserva su hora: $caso', async ({ toques }) => {
    const c = await comanda(toques.map((_, i) => ({ nombre: `Taco ${i}` })))
    for (const [i, [tocado, llego]] of toques.entries()) {
      for (const paso of ['START', 'READY']) await marcar(c.renglones[i], paso, a(llego), 1, a(tocado))
    }
    const { lista, productos } = await laUnica()
    expect(c.renglones.map(id => productos.find(p => p.id === id)?.lista)).toEqual(toques.map(([tocado]) => a(tocado)))
    expect(lista).toEqual(a(toques[toques.length - 1][0]))
  })

  it('si falta la marca de un producto, la hora de la comanda no se inventa', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }])
    await listo(c.renglones[0], a('14:05'))
    await prisma.activityLog.deleteMany({ where: { venueId, entity: 'KdsOrderItem' } })
    await listo(c.renglones[1], a('14:14'))
    const fila = await laUnica()
    expect(fila).toMatchObject({ estado: 'LISTA', lista: null, segundos: null })
    expect(fila.productos.find(p => p.nombre === 'Sopa')).toMatchObject({ lista: null, segundos: null })
    expect(fila.productos.find(p => p.nombre === 'Taco')).toMatchObject({ lista: a('14:14'), segundos: 840 })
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

  it('el flujo anterior sólo sabe la hora de la comanda: es la de cada producto', async () => {
    const anterior = (createdAt: Date, status: 'NEW' | 'COMPLETED', completedAt: Date | null) =>
      prisma.kdsOrder.create({
        data: {
          venueId,
          orderNumber: 'RÁPIDO-8',
          customerName: 'Ana',
          printStationId: cocina,
          preparationVersion: 0,
          status,
          createdAt,
          completedAt,
          items: { create: [{ productName: 'Sopa', quantity: 1 }] },
        },
      })
    const terminada = await anterior(a('14:00'), 'COMPLETED', a('14:10'))
    const pendiente = await anterior(a('14:01'), 'NEW', null)
    const deAntesDeEntrar = await anterior(a('14:02'), 'COMPLETED', a('13:50')) // el reloj de la tablet iba atrasado
    const sinHora = [{ tiempo: null, empezo: null, lista: null, segundos: null }]

    const { rows } = await leer({ q: 'ana' })
    expect(rows).toHaveLength(3)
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
    expect((await leer({ q: 'rapido' })).rows).toHaveLength(3) // sin cuenta, sólo por su propio folio
  })

  it('sin tiempos, lo que se quitó en la caja antes de marcar la comanda no lleva su hora; lo que se quitó después, sí', async () => {
    const c = await comanda([{ nombre: 'Sopa' }, { nombre: 'Taco' }, { nombre: 'Flan' }], { sinTiempos: true })
    const quitar = async (i: number, hora: Date) => {
      await anularEnLaCaja(c.deLaCuenta[i])
      await prisma.kdsOrderItem.update({ where: { id: c.renglones[i] }, data: { removedAt: hora } })
    }
    await quitar(0, a('14:05'))
    await updateKdsOrderStatus(venueId, c.id, 'COMPLETED')
    await prisma.kdsOrder.update({ where: { id: c.id }, data: { completedAt: a('14:12') } })
    await quitar(1, a('14:20'))

    const fila = await laUnica()
    expect(fila).toMatchObject({ estado: 'LISTA', lista: a('14:12'), segundos: 720 })
    const deCada = c.renglones.map(id => fila.productos.find(p => p.id === id))
    expect(deCada).toMatchObject([
      { cancelados: 1, lista: null, segundos: null },
      { cancelados: 1, lista: a('14:12'), segundos: 720 },
      { cancelados: 0, lista: a('14:12'), segundos: 720 },
    ])
  })

  it('del flujo anterior marcada «Listo»: lista, sin hora y fuera del tiempo típico', async () => {
    const { id } = await prisma.kdsOrder.create({
      data: {
        venueId,
        orderNumber: 'RÁPIDO-9',
        printStationId: cocina,
        preparationVersion: 0,
        createdAt: a('14:00'),
        items: { create: [{ productName: 'Sopa', quantity: 1 }] },
      },
    })
    await updateKdsOrderStatus(venueId, id, 'READY')

    expect(await laUnica()).toMatchObject({ estado: 'LISTA', lista: null, segundos: null, productos: [{ lista: null, segundos: null }] })
    expect((await leer()).resumen).toMatchObject({ listas: 1, sinMarcar: 0, tiempoTipico: null })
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

describe('lo mandado sin internet', () => {
  const hace35Minutos = () => Date.now() - 35 * 60_000
  const cuandoLlego = async () => (await prisma.kdsOrder.findFirstOrThrow({ where: { venueId } })).createdAt

  /** Un producto que se prepara en la cocina: la comanda la arma el servicio, no la prueba. */
  async function sopa() {
    const { id: categoryId } = await prisma.menuCategory.create({ data: { venueId, name: 'Comida', slug: 'comida' } })
    return (await prisma.product.create({ data: { venueId, categoryId, sku: 'SOPA', name: 'Sopa', price: 50, printStationId: cocina } })).id
  }

  /** Una ronda de la tablet, por la cola. */
  async function ronda(createdAtLocal?: number, sopas = 1) {
    const productId = await sopa()
    const { id: orderId } = await cuentaEnMesa('4')
    const acks = await processIntents({
      venueId,
      staffId,
      deviceId: randomUUID(),
      authorizeIntent: () => true,
      intents: [
        {
          id: randomUUID(),
          seq: 1,
          type: 'ADD_ITEMS',
          staffId,
          createdAtLocal,
          payload: { orderId, items: Array(sopas).fill({ productId, quantity: 1 }) },
        },
      ],
    })
    expect(acks.map(x => x.status)).toEqual(['ACKED'])
    return orderId
  }

  /** Una venta de mostrador: sale a cocina al pagarse. */
  async function venta({ guardada, cobrada }: { guardada?: number; cobrada?: number }) {
    const productId = await sopa()
    await prisma.staffVenue.create({ data: { venueId, staffId, role: 'CASHIER' } })
    const { id } = await prisma.order.create({
      data: {
        venueId,
        orderNumber: 'VENTA',
        externalId: randomUUID(),
        source: 'AVOQADO_ANDROID',
        clientCreatedAt: guardada ? new Date(guardada) : null,
        subtotal: 50,
        taxAmount: 0,
        total: 50,
        items: { create: [{ productId, productName: 'Sopa', quantity: 1, unitPrice: 50, taxAmount: 0, total: 50 }] },
      },
    })
    await payCashOrder(venueId, id, {
      amount: 5000,
      staffId,
      idempotencyKey: randomUUID(),
      isOfflineReplay: cobrada != null,
      createdAtLocal: cobrada,
    })
  }

  it('una ronda por la cola entró cuando se mandó, y de ahí sale cuánto tardó', async () => {
    const mandada = hace35Minutos()
    await ronda(mandada)
    const { id, entro } = await laUnica(SIN_FECHAS)
    expect(entro).toEqual(new Date(mandada))
    await updateKdsOrderStatus(venueId, id, 'COMPLETED')
    expect((await laUnica(SIN_FECHAS)).segundos).toBeGreaterThanOrEqual(35 * 60)
  })

  it('una ronda cuya cuenta se separó: cada parte entró cuando se mandó, también la que se canceló', async () => {
    const mandada = hace35Minutos()
    const orderId = await ronda(mandada, 2)
    const { id } = await prisma.orderItem.findFirstOrThrow({ where: { orderId } })
    const { created } = await splitOrderItems(venueId, orderId, [id])
    await cancelOrder(venueId, created.id, 'Prueba', staffId)
    const { rows } = await leer(SIN_FECHAS)
    expect(rows.filter(r => r.estado === 'CANCELADA')).toHaveLength(1)
    expect(rows.map(r => r.entro)).toEqual([new Date(mandada), new Date(mandada)])
  })

  it('una ronda sin la hora de la tablet entró cuando llegó', async () => {
    await ronda()
    expect((await laUnica(SIN_FECHAS)).entro).toEqual(await cuandoLlego())
  })

  it('una venta de mostrador cobrada sin internet entró cuando se cobró', async () => {
    const cobrada = hace35Minutos()
    await venta({ cobrada })
    expect((await laUnica(SIN_FECHAS)).entro).toEqual(new Date(cobrada))
  })

  it('un cobro fallido después del bueno no tapa a qué hora se cobró', async () => {
    const cobrada = hace35Minutos()
    await venta({ cobrada })
    const llego = await cuandoLlego()
    const { id, orderId } = await prisma.payment.findFirstOrThrow({ where: { venueId } })
    await prisma.payment.update({ where: { id }, data: { createdAt: new Date(llego.getTime() - 1000) } })
    await prisma.payment.create({
      data: {
        venueId,
        orderId,
        amount: 50,
        method: 'CREDIT_CARD',
        status: 'FAILED',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 50,
        createdAt: llego,
      },
    })
    expect((await laUnica(SIN_FECHAS)).entro).toEqual(new Date(cobrada))
  })

  it('una venta guardada sin internet y pagada con internet entró cuando se pagó, no antes', async () => {
    await venta({ guardada: hace35Minutos() })
    expect((await laUnica(SIN_FECHAS)).entro).toEqual(await cuandoLlego())
  })

  it('cobrada antes de las 4:00 y llegada después: es del día en que se cobró', async () => {
    await venta({ cobrada: hace35Minutos() })
    await prisma.payment.updateMany({
      where: { venueId },
      data: { clientCreatedAt: a('03:50', SIGUIENTE), createdAt: a('04:20', SIGUIENTE) },
    })
    await prisma.kdsOrder.updateMany({ where: { venueId }, data: { createdAt: a('04:21', SIGUIENTE) } })
    expect((await laUnica()).entro).toEqual(a('03:50', SIGUIENTE))
    expect((await leer({ from: SIGUIENTE, to: SIGUIENTE })).rows).toEqual([])
  })
})

describe('qué comandas cuentan', () => {
  const desde = (kitchenDisplaySince: Date | null) =>
    prisma.printStation.update({ where: { id: cocina }, data: { hasKitchenDisplay: kitchenDisplaySince != null, kitchenDisplaySince } })

  /** Como en el panel. */
  async function pantalla(prendida: boolean, hora: Date) {
    await setKitchenDisplay(venueId, cocina, prendida, staffId)
    await fecharLaDe('PrintStation', hora)
  }
  async function prenderPorPrimeraVez(hora: Date) {
    await desde(null)
    await pantalla(true, hora)
  }

  it('un negocio sin pantalla, aunque use tiempos: no hay nada que contar', async () => {
    await prenderPorPrimeraVez(a('08:00')) // otro negocio, no éste
    venueId = await negocio()
    cocina = await estacion('Cocina', null)
    await comanda([{ nombre: 'Pasta', tiempo: SEGUNDO }])
    const { from, to, ...historial } = await leer()
    expect([from, to]).toEqual([a('04:00'), new Date(a('04:00', SIGUIENTE).getTime() - 1)])
    expect(historial).toEqual({
      conPantalla: false,
      estaciones: [],
      resumen: { comandas: 0, listas: 0, canceladas: 0, enCocina: 0, sinMarcar: 0, deGolpe: 0, tiempoTipico: null },
      rows: [],
      pagination: { page: 1, pageSize: 50, total: 0, totalPages: 1 },
    })
  })

  it('lo que entró antes de prender la primera pantalla no sale, aunque se marque después', async () => {
    await desde(a('14:00'))
    await marcadas([a('14:20')], { entro: a('13:59') })
    const [despues] = await marcadas([a('14:20')], { entro: a('14:00') })
    expect(await leer()).toMatchObject({ conPantalla: true, rows: [{ id: despues }] })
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

  it('apagar y volver a prender no esconde lo de antes', async () => {
    const c = await comanda()
    await prenderPorPrimeraVez(a('08:00', '2026-12-05'))
    await setKitchenDisplay(venueId, cocina, false, staffId)
    await setKitchenDisplay(venueId, cocina, true, staffId)

    const { kitchenDisplaySince } = await prisma.printStation.findUniqueOrThrow({ where: { id: cocina } })
    expect(kitchenDisplaySince!.getTime()).toBeGreaterThanOrEqual(empezoLaPrueba.getTime()) // se volvió a sellar, después de la comanda
    expect(await leer()).toMatchObject({ conPantalla: true, rows: [{ id: c.id }] })
  })

  it('con la pantalla apagada no cuenta lo que entra; lo de antes y lo de después, sí', async () => {
    await prenderPorPrimeraVez(a('08:00'))
    const antes = await comanda(undefined, { entro: a('14:00') })
    await pantalla(false, a('14:10'))
    const apagada = await comanda(undefined, { entro: a('14:20') })
    await pantalla(true, a('14:30'))
    const despues = await comanda(undefined, { entro: a('14:40') })
    expect((await leer()).rows.map(r => r.id)).toEqual([despues.id, antes.id])

    await estacion('Barra', a('14:15')) // a las 14:20 sí había una prendida
    expect((await leer()).rows.map(r => r.id)).toEqual([despues.id, apagada.id, antes.id])
  })

  it('borrada la única estación con pantalla: lo de antes sale sin estación, y lo de después no cuenta', async () => {
    await prenderPorPrimeraVez(a('08:00'))
    const antes = await comanda(undefined, { entro: a('14:00') })
    await deleteStation(venueId, cocina, staffId)
    await fecharLaDe('PrintStation', a('14:10'))
    await comanda(undefined, { entro: a('14:20'), estacion: null })
    expect(await leer()).toMatchObject({
      conPantalla: true,
      rows: [{ id: antes.id, estacion: null }],
      estaciones: [],
      resumen: { comandas: 1 },
    })
  })

  it('la que salió en papel de respaldo no; una cabecera sin productos tampoco', async () => {
    const enPapel = await comanda()
    await prisma.kdsOrder.update({ where: { id: enPapel.id }, data: { fallbackPrintedAt: a('14:02') } })
    await prisma.kdsOrder.create({ data: { venueId, orderNumber: 'VACIA', printStationId: cocina, createdAt: a('14:00') } })
    const buena = await comanda()
    expect(await leer()).toMatchObject({ rows: [{ id: buena.id }], resumen: { comandas: 1 }, pagination: { total: 1 } })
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
    await comanda(undefined, { entro: a('12:00', ayer) })
    await comanda(undefined, { entro: inicioDelDiaDeNegocio(hoy, TZ) })

    const { resumen, rows, pagination } = await leer({ ...SIN_FECHAS, pageSize: 3 })
    expect(resumen).toEqual({
      comandas: 16,
      listas: 13,
      canceladas: 1,
      enCocina: 1,
      sinMarcar: 1,
      deGolpe: 5,
      tiempoTipico: { segundos: 600, de: 8 },
    })
    expect(rows).toHaveLength(3)
    expect(pagination).toEqual({ page: 1, pageSize: 3, total: 16, totalPages: 6 })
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

  it.each([
    { marcadasA: '4:10', cuatro: '04:10', quinta: '04:10', entroLaQuinta: '04:01' },
    { marcadasA: '4:00, unas antes y otra después', cuatro: '03:59:50', quinta: '04:00:10', entroLaQuinta: '04:00' },
  ])('la misma comanda lleva la misma marca en cualquier periodo (juntas a las $marcadasA)', async c => {
    await marcadas(Array(4).fill(a(c.cuatro, SIGUIENTE)), { entro: a('03:55', SIGUIENTE) })
    await marcadas([a(c.quinta, SIGUIENTE)], { entro: a(c.entroLaQuinta, SIGUIENTE) })
    expect((await leer({ from: DIA, to: SIGUIENTE })).resumen).toMatchObject({ comandas: 5, deGolpe: 5 })
    expect((await leer({ from: DIA, to: DIA })).resumen).toMatchObject({ comandas: 4, deGolpe: 4 })
    expect((await leer({ from: SIGUIENTE, to: SIGUIENTE })).resumen).toMatchObject({ comandas: 1, deGolpe: 1 })
  })
})

describe('la cuenta que cambió de mesa', () => {
  const mesa = async (number: string, isTabSlot = false) =>
    (await prisma.table.create({ data: { venueId, number, isTabSlot, capacity: 4, qrCode: randomUUID() } })).id

  /** Una cuenta que se abre en esa mesa y manda una comanda. */
  async function abrirEn(tableId: string) {
    await prisma.staffVenue.create({ data: { venueId, staffId, role: 'WAITER' } })
    const { order } = await assignTable(venueId, tableId, staffId, 2)
    await fecharLaDe('Table', a('13:50'))
    await prisma.kdsOrder.update({ where: { id: (await comanda()).id }, data: { orderId: order.id } })
    return order.id
  }

  it('abierta en la 7 y pasada a la 12: dice las dos, y sale buscando cualquiera', async () => {
    const [siete, doce] = [await mesa('7'), await mesa('12')]
    const cuenta = await abrirEn(siete)
    expect(await laUnica()).toMatchObject({ cuenta: 'Mesa 7', seAbrioEn: null })

    await moveOrderToTable(venueId, cuenta, doce)
    for (const q of ['', 'mesa 7', 'mesa 12', '7', '12', 'mesa']) {
      expect(await laUnica({ q })).toMatchObject({ cuenta: 'Mesa 12', seAbrioEn: 'Mesa 7' })
    }

    await moveOrderToTable(venueId, cuenta, siete)
    expect(await laUnica({ q: 'mesa 7' })).toMatchObject({ cuenta: 'Mesa 7', seAbrioEn: null })
    expect((await leer({ q: 'mesa 12' })).rows).toEqual([])
  })

  it('un lugar de barra pasado a una mesa', async () => {
    const cuenta = await abrirEn(await mesa('Barra 3', true))
    await moveOrderToTable(venueId, cuenta, await mesa('7'))
    for (const q of ['barra 3', 'mesa 7']) expect(await laUnica({ q })).toMatchObject({ cuenta: 'Mesa 7', seAbrioEn: 'Barra 3' })
  })

  it('si la cuenta ya no tiene mesa, es la de donde se abrió', async () => {
    const id = await abrirEn(await mesa('7'))
    await prisma.order.update({ where: { id }, data: { tableId: null } }) // como al soltar de la mesa una cuenta olvidada
    expect(await laUnica({ q: 'mesa 7' })).toMatchObject({ cuenta: 'Mesa 7', seAbrioEn: null })
  })
})

describe('búsqueda y orden', () => {
  it('busca por mesa, por nombre y por folio', async () => {
    const mesas = ['7', 'Mesa 7', '17', '70', 'Barra 7', 'Terraza VIP', 'Mesa Terraza', 'Mesa 1001', '10011', 'ÁREA 5', '50% off_!']
    const quien = new Map<string, string>()
    for (const mesa of mesas) quien.set((await comanda(undefined, { mesa })).id, mesa)
    quien.set((await comanda(undefined, { cliente: 'José Peña', folio: 'ORD-1001777' })).id, 'José')
    quien.set((await comanda(undefined, { mesa: 'Barra 3', ficha: true, cliente: 'Lucía' })).id, 'Lucía')

    const casos: Array<[string, string[]]> = [
      ['7', ['7', 'Mesa 7']],
      ['mesa 7', ['7', 'Mesa 7']],
      ['  MESA  7 ', ['7', 'Mesa 7']],
      ['7\u0000', ['7', 'Mesa 7']],
      ['Mesa Terraza', ['Mesa Terraza']],
      ['Mesa 1001', ['Mesa 1001']],
      ['1001', ['José']],
      ['ord-1001', ['José']],
      ['area', ['ÁREA 5']],
      ['jose', ['José']],
      ['lucia', ['Lucía']],
      ['%', ['50% off_!']],
      ['_', ['50% off_!']],
      ['!', ['50% off_!']],
      ['mesa', ['7', 'Mesa 7', '17', '70', 'Mesa Terraza', 'Mesa 1001', '10011']], // sin mesa no hay etiqueta que buscar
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
    const mismas = Array.from({ length: 5 }, () => cuid()).sort()
    // Marcadas en otro orden que el de su id: si no, un índice se las da ya ordenadas a la consulta y el empate sale bien sin pedirlo.
    for (const [minuto, i] of [2, 0, 4, 1, 3].entries()) {
      const { renglones } = await comanda(undefined, { id: mismas[i] })
      await listo(renglones[0], a(`14:1${minuto}`))
    }
    const nueva = (await comanda(undefined, { entro: a('14:05') })).id

    const ids: string[] = []
    for (const page of [1, 2, 3]) {
      const { rows, pagination } = await leer({ page, pageSize: 2 })
      expect(pagination).toEqual({ page, pageSize: 2, total: 6, totalPages: 3 })
      ids.push(...rows.map(r => r.id))
    }
    expect(ids).toEqual([nueva, ...mismas.reverse()])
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
