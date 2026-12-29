/**
 * hz:74e85c6b:D2 · El aviso «salió en papel» llega al servidor ANTES que la venta de mostrador: sin internet suben por colas distintas, y con
 * un abono la comanda se arma hasta que la cuenta queda pagada. Con preparación por producto la comanda conserva SU folio, el que la pantalla
 * de cocina recibió por el WiFi del local: con otro, la cocina la veía dos veces y lo que ya había marcado se rechazaba. Y mientras esa
 * comanda no se arma, el aviso solo no la da por cerrada: la pantalla quitaba la tarjeta que le había llegado por el WiFi.
 *
 * Sin preparación por producto no cambia nada: `kds-armado.integration.test.ts` (B10, B13 y «una marca LISTO que llegó ANTES»).
 */
import type { Prisma } from '@prisma/client'
import { randomUUID } from 'crypto'
import { runWithContext } from '@/observability/executionContext'
import { authorKitchenTickets, markKitchenTicket } from '@/services/kds/kitchenTicketAuthoring.service'
import { listFoliosCerrados, listKdsOrders } from '@/services/mobile/kds.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import prisma from '@/utils/prismaClient'
import { aparcarLaSiguienteTransaccion, aTiempo, enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

const SUF = `kdspapel-${Date.now()}`
const INMEDIATO = { id: 'immediate', label: 'Inmediato', kind: 'IMMEDIATE', preparationVersion: 1, sortOrder: 0 }
let orgId = ''
let staffId = ''
let venueId = ''
let cocina = ''
let barra = ''
let taco = ''
let limonada = ''
let n = 0

beforeAll(async () => {
  orgId = (await prisma.organization.create({ data: { name: SUF, email: `${SUF}@example.test`, phone: '5500000000' } })).id
  staffId = (await prisma.staff.create({ data: { email: `${SUF}@example.test`, firstName: 'Cocina', lastName: 'Prueba' } })).id
  const plan = await prisma.feature.upsert({
    where: { code: 'PLAN_PRO' },
    update: {},
    create: { code: 'PLAN_PRO', name: 'Pro', category: 'OPERATIONS', monthlyPrice: 0 },
  })
  venueId = (await prisma.venue.create({ data: { organizationId: orgId, name: SUF, slug: SUF } })).id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'OWNER' } })
  await prisma.venueFeature.create({ data: { venueId, featureId: plan.id, monthlyPrice: 0 } })
  const estacion = async (name: string, isDefault: boolean) =>
    (
      await prisma.printStation.create({
        data: { venueId, name, isDefault, hasKitchenDisplay: true, kitchenDisplaySince: new Date(Date.now() - 86_400_000) },
      })
    ).id
  cocina = await estacion('Cocina', true)
  barra = await estacion('Barra', false)
  const categoryId = (await prisma.menuCategory.create({ data: { venueId, name: 'Comida', slug: SUF } })).id
  const producto = async (name: string, printStationId: string) =>
    (await prisma.product.create({ data: { venueId, categoryId, name, sku: `${name}-${SUF}`, price: 50, printStationId } })).id
  taco = await producto('Taco', cocina)
  limonada = await producto('Limonada', barra)
})

afterAll(async () => {
  if (venueId) {
    const suyo = { where: { venueId } }
    await prisma.activityLog.deleteMany(suyo)
    await prisma.posSyncIntent.deleteMany(suyo)
    await prisma.kdsOrder.deleteMany(suyo)
    await prisma.order.deleteMany(suyo)
    await prisma.product.deleteMany(suyo)
    await prisma.menuCategory.deleteMany(suyo)
    await prisma.printStation.deleteMany(suyo)
    await prisma.venueFeature.deleteMany(suyo)
    await prisma.staffVenue.deleteMany(suyo)
    await prisma.venue.deleteMany({ where: { id: venueId } })
  }
  if (staffId) await prisma.staff.deleteMany({ where: { id: staffId } })
  if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
})

const renglon = (productId: string, externalId: string): Omit<Prisma.OrderItemUncheckedCreateWithoutOrderInput, 'id'> => ({
  productId,
  productName: productId === taco ? 'Taco' : 'Limonada',
  quantity: 1,
  unitPrice: 50,
  taxAmount: 0,
  total: 50,
  externalId,
  serviceCourse: INMEDIATO,
})
const nuevaVenta = async (renglones: ReturnType<typeof renglon>[], externalId: string) =>
  prisma.order.create({
    data: {
      venueId,
      orderNumber: `V-${++n}-${SUF}`,
      externalId,
      type: 'TAKEOUT',
      subtotal: 50,
      taxAmount: 0,
      total: 50,
      items: { create: renglones },
    },
    select: { id: true, orderNumber: true },
  })

/** Un lote de la cola sin red de un aparato: la caja y la pantalla de cocina son dos, y nadie garantiza cuál sube primero. */
const subir = (aparato: 'caja' | 'pantalla', ...intents: Parameters<typeof processIntents>[0]['intents']) =>
  runWithContext({ correlationId: randomUUID(), source: 'http', entrypoint: 'prueba', llegadaAt: Date.now() } as never, () =>
    processIntents({ venueId, staffId, deviceId: `${aparato}-${SUF}`, intents, authorizeIntent: () => true }),
  )
const salioEnPapel = (sourceKey: string, stationId: string, action = 'FALLBACK_PRINTED') => ({
  id: randomUUID(),
  seq: ++n,
  type: 'KDS_TICKET_MARK' as const,
  payload: { sourceKey, stationId, action, label: 'Q-4821' },
})
const empezar = (sourceKey: string, stationId: string, externalId: string) => ({
  id: randomUUID(),
  seq: ++n,
  type: 'KDS_ITEM_PROGRESS' as const,
  payload: { sourceKey, action: 'START', items: [{ externalId, sourceKey, stationId, expectedRevision: 0, quantity: 1 }] },
})

/** Las comandas de la venta y las que tengan su folio aunque sigan sin cuenta: una de más es la tarjeta repetida. */
const comandas = async (orderId: string, externalId: string) =>
  (
    await prisma.kdsOrder.findMany({
      where: { venueId, OR: [{ orderId }, { sourceKey: { startsWith: `sale:${externalId}:` } }] },
      include: { items: true },
      orderBy: { createdAt: 'asc' },
      take: 20,
    })
  ).map(k => ({
    folio: k.sourceKey,
    estado: k.status,
    enPapel: k.fallbackPrintedAt,
    porProducto: k.preparationVersion,
    numero: k.orderNumber,
    tipo: k.orderType,
    productos: k.items.map(i => i.externalLineId),
  }))
/** Lo que la pantalla pregunta por las comandas que sólo le llegaron por el WiFi: las que salen aquí las quita y las borra de su disco. */
const cerradas = (...folios: string[]) => listFoliosCerrados(venueId, cocina, folios)
const enElTablero = async (orderId: string) => (await listKdsOrders(venueId)).filter(k => k.orderId === orderId).map(k => k.sourceKey)

it('sin internet: suben el papel, lo que marcó la cocina y al final la venta ⇒ una sola comanda, con su folio y lo marcado', async () => {
  const ext = randomUUID()
  const folio = `sale:${ext}:${cocina}`
  const marca = empezar(folio, cocina, 'taco-1')
  expect(await subir('caja', salioEnPapel(folio, cocina))).toEqual([expect.objectContaining({ status: 'ACKED' })])
  expect(await subir('pantalla', marca)).toEqual([
    expect.objectContaining({ status: 'RETRY', errorCode: 'PREPARATION_DEPENDENCY_PENDING' }),
  ])
  expect(await cerradas(folio)).toEqual([])

  const venta = await nuevaVenta([renglon(taco, 'taco-1')], ext)
  await authorKitchenTickets({ venueId, orderId: venta.id, trigger: 'PAID' })
  expect(await subir('pantalla', marca)).toEqual([expect.objectContaining({ status: 'ACKED' })])

  const laComanda = {
    folio,
    estado: 'PREPARING',
    enPapel: null, // el tablero esconde lo que trae la marca: si se heredara, la cocina no la vería nunca
    porProducto: 1,
    numero: venta.orderNumber, // el de la venta, no la etiqueta «Q-4821» del aviso
    tipo: 'TAKEOUT',
    productos: ['taco-1'],
  }
  expect(await comandas(venta.id, ext)).toEqual([laComanda])
  expect(await enElTablero(venta.id)).toEqual([folio])

  // Lo que la caja agrega después sale en su propia comanda y no se mete en la que la cocina ya empezó.
  await prisma.orderItem.create({ data: { orderId: venta.id, ...renglon(taco, 'taco-2') } })
  await authorKitchenTickets({ venueId, orderId: venta.id, trigger: 'PAID' })
  expect(await comandas(venta.id, ext)).toEqual([
    laComanda,
    expect.objectContaining({
      folio: expect.stringMatching(new RegExp(`^order:${venta.id}:mas:\\d+:${cocina}$`)),
      estado: 'NEW',
      productos: ['taco-2'],
    }),
  ])
})

it('con internet y un abono: la cuenta ya existe cuando sale el papel de una estación ⇒ al armarse, cada estación tiene una sola', async () => {
  const ext = randomUUID()
  const [enCocina, enBarra] = [`sale:${ext}:${cocina}`, `sale:${ext}:${barra}`]
  const venta = await nuevaVenta([renglon(taco, 'taco-1'), renglon(limonada, 'limonada-1')], ext)
  await subir('caja', salioEnPapel(enCocina, cocina))
  const marca = empezar(enCocina, cocina, 'taco-1')
  expect(await subir('pantalla', marca)).toEqual([
    expect.objectContaining({ status: 'RETRY', errorCode: 'PREPARATION_DEPENDENCY_PENDING' }),
  ])
  expect(await cerradas(enCocina)).toEqual([]) // puede tardar: la cuenta se arma hasta que la liquidan

  await authorKitchenTickets({ venueId, orderId: venta.id, trigger: 'SWEEP' })
  expect(await subir('pantalla', marca)).toEqual([expect.objectContaining({ status: 'ACKED' })])
  const armadas = await comandas(venta.id, ext)
  expect(armadas).toHaveLength(2)
  expect(armadas).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ folio: enCocina, estado: 'PREPARING', enPapel: null, productos: ['taco-1'] }),
      expect.objectContaining({ folio: enBarra, estado: 'NEW', enPapel: null, productos: ['limonada-1'] }),
    ]),
  )
  expect((await enElTablero(venta.id)).sort()).toEqual([enCocina, enBarra].sort())

  // Terminada de verdad (aquí o en otra pantalla), sí se cierra.
  expect(await cerradas(enCocina)).toEqual([])
  await prisma.kdsOrder.updateMany({ where: { venueId, sourceKey: enCocina }, data: { status: 'READY', kitchenDoneAt: new Date() } })
  expect(await cerradas(enCocina)).toEqual([enCocina])
})

it('una ronda de MESA rechazada que ya salió en papel sí se cierra: su comanda no va a existir y la cocina no la podría terminar', async () => {
  const folio = `round:${randomUUID()}:${cocina}`
  await subir('caja', salioEnPapel(folio, cocina))
  expect(await cerradas(folio)).toEqual([folio])
})

// hz:2eb4740a:D9 (Codex código r3 #1): quien sólo ve cuentas deja una nota. Una cabecera vacía contaría como folio cerrado y la pantalla borraría
// la copia que le llegó por el WiFi del local, con sus platillos.
it('la nota de quien sólo ve cuentas no crea ni cierra una comanda que todavía no existe', async () => {
  const folio = `round:${randomUUID()}:${cocina}`
  await markKitchenTicket({
    venueId,
    sourceKey: folio,
    stationId: cocina,
    action: 'FALLBACK_PRINTED',
    label: null,
    at: new Date(),
    soloNota: true,
  })
  expect(await cerradas(folio)).toEqual([])
  expect(await prisma.kdsOrder.count({ where: { venueId, sourceKey: folio } })).toBe(0)
})

it('si la venta no llega en 12 h, el aviso de papel sí la cierra: si no, la tarjeta se quedaría para siempre', async () => {
  const folio = `sale:${randomUUID()}:${cocina}`
  await subir('caja', salioEnPapel(folio, cocina))
  const haceHoras = (horas: number) =>
    prisma.kdsOrder.updateMany({ where: { venueId, sourceKey: folio }, data: { createdAt: new Date(Date.now() - horas * 3_600_000) } })
  await haceHoras(11)
  expect(await cerradas(folio)).toEqual([])
  await haceHoras(13)
  expect(await cerradas(folio)).toEqual([folio])
})

it('sin preparación por producto, el papel la sigue quitando de la pantalla en cuanto llega su venta', async () => {
  const ext = randomUUID()
  const folio = `sale:${ext}:${cocina}`
  await subir('caja', salioEnPapel(folio, cocina))
  expect(await cerradas(folio)).toEqual([])
  const venta = await nuevaVenta([{ ...renglon(taco, 'taco-1'), serviceCourse: undefined }], ext)
  await authorKitchenTickets({ venueId, orderId: venta.id, trigger: 'PAID' })
  expect(await cerradas(folio)).toEqual([folio])
})

it('otro aviso de papel que cae a la mitad del armado espera, y ya no esconde la comanda', async () => {
  const ext = randomUUID()
  const folio = `sale:${ext}:${cocina}`
  const avisar = () =>
    markKitchenTicket({ venueId, sourceKey: folio, stationId: cocina, action: 'FALLBACK_PRINTED', label: null, at: new Date() })
  await avisar()
  const venta = await nuevaVenta([renglon(taco, 'taco-1')], ext)

  const armado = aparcarLaSiguienteTransaccion(prisma)
  try {
    const armando = enEspera(authorKitchenTickets({ venueId, orderId: venta.id, trigger: 'PAID' }))
    const pid = await aTiempo(armado.pid, 10_000, 'el armado terminó su cuerpo')
    const avisando = enEspera(avisar())
    expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"KdsOrder"/ })).not.toBeNull()
    armado.soltar()
    await Promise.all([armando, avisando])
  } finally {
    armado.soltar()
    armado.restaurar()
  }
  expect(await comandas(venta.id, ext)).toEqual([expect.objectContaining({ folio, estado: 'NEW', enPapel: null, productos: ['taco-1'] })])
  expect(await enElTablero(venta.id)).toEqual([folio])
})

// La pantalla que marcó LISTO la comanda entera (una app anterior) esconde ese folio 12 h: lo de la venta sigue saliendo en uno nuevo, a la vista.
it('un LISTO de la comanda entera que llegó antes se queda como estaba y la venta sale en un folio nuevo', async () => {
  const ext = randomUUID()
  const folio = `sale:${ext}:${cocina}`
  await subir('pantalla', salioEnPapel(folio, cocina, 'BUMP'))
  expect(await cerradas(folio)).toEqual([folio]) // otra pantalla de la estación también la quita, aunque la venta no haya llegado
  const venta = await nuevaVenta([renglon(taco, 'taco-1')], ext)
  await authorKitchenTickets({ venueId, orderId: venta.id, trigger: 'PAID' })
  expect((await comandas(venta.id, ext)).map(c => [c.folio === folio, c.estado, c.productos])).toEqual([
    [true, 'COMPLETED', []],
    [false, 'NEW', ['taco-1']],
  ])
})
