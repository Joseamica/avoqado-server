/**
 * hz:9a3fa1e1:D4 — el cargo automático por comensales («15 % desde 12 personas») de una cuenta de barra abierta desde la TPV. Postgres REAL.
 *
 * La terminal abre la barra por la cola también con red. Recién abierta (`edadMs`), lleva su cargo como una mesa; si subió tarde, no: el
 * cliente ya pagó lo que vio y un cargo nuevo dejaría la cuenta debiendo (Codex r6).
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { syncAutomaticServiceCharges } from '@/services/mobile/service-charge.mobile.service'
import { getOrder, mergeOrders } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { assignTable, getTablesWithStatus } from '@/services/tpv/table.tpv.service'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))
jest.setTimeout(60_000)

const fixture = `cargo-barra-${randomUUID().slice(0, 8)}`
let venueId: string
let staffId: string
let productId: string
let seq = 0

const subir = (intents: any[], puede: (permiso: string) => boolean = () => true) =>
  processIntents({ venueId, staffId, deviceId: fixture, intents, authorizeIntent: (_intent, permiso) => puede(permiso) })
// «Lugar N», nunca «Barra N»: al abrir una, el sistema crea solo los lugares que faltan con ese nombre.
const abrir = async (edadMs: number, covers = 12) => ({
  id: randomUUID(),
  seq: ++seq,
  type: 'OPEN_TABLE' as const,
  payload: {
    tableId: (
      await prisma.table.create({ data: { venueId, number: `Lugar ${++seq}`, capacity: 1, qrCode: randomUUID(), isTabSlot: true } })
    ).id,
    covers,
    localOrderId: randomUUID(),
  },
  createdAtLocal: Date.now() - edadMs,
  edadMs,
})
const pedirYPagar = (localOrderId: string, amountCents: number) => [
  { id: randomUUID(), seq: ++seq, type: 'ADD_ITEMS' as const, payload: { localOrderId, items: [{ productId, quantity: 2 }] } },
  { id: randomUUID(), seq: ++seq, type: 'PAY_CASH' as const, payload: { localOrderId, amountCents, tipCents: 0, method: 'CASH' } },
]
const cuenta = async (orderId: unknown) => {
  const o = await prisma.order.findUniqueOrThrow({ where: { id: String(orderId) }, include: { serviceCharges: true } })
  return { cargos: o.serviceCharges.length, total: Number(o.total), pago: o.paymentStatus, version: o.version }
}

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: fixture, email: `${fixture}@example.test`, phone: '' } })
  venueId = (
    await prisma.venue.create({ data: { organizationId: org.id, name: fixture, slug: fixture, type: 'RESTAURANT', status: 'TRIAL' } })
  ).id
  await prisma.venueSettings.create({ data: { venueId, enableShifts: false, requirePinLogin: false } })
  staffId = (await prisma.staff.create({ data: { email: `h-${fixture}@staff.test`, firstName: 'Hostess', lastName: 'Uno', active: true } }))
    .id
  await prisma.staffVenue.create({ data: { venueId, staffId, role: 'HOST' } })
  const cat = await prisma.menuCategory.create({ data: { venueId, name: 'Cocina', slug: fixture } })
  productId = (await prisma.product.create({ data: { venueId, categoryId: cat.id, name: 'Ensalada', sku: fixture, price: 120 } })).id
  // Guardada hace una hora, como en un negocio: las cuentas de abajo dicen que se abrieron hace unos segundos (hz:bbceb700:D9).
  await prisma.serviceCharge.create({
    data: {
      venueId,
      name: 'Servicio de grupo',
      type: 'PERCENTAGE',
      value: 15,
      autoApplyMinCovers: 12,
      active: true,
      updatedAt: new Date(Date.now() - 60 * 60 * 1000),
    },
  })
})
afterAll(async () => {
  await prisma.$disconnect()
}) // Se conservan las filas únicas de esta corrida como evidencia.

describe('Cargo por grupo en una cuenta de barra abierta desde la TPV', () => {
  it('recién abierta por la HOSTESS: lleva su 15 %, el acuse dice la versión de verdad y se paga completa', async () => {
    const apertura = await abrir(400)
    const [ack] = await subir([apertura], permiso => permiso === 'tables:update')
    expect(ack.status).toBe('ACKED')
    const abierta = await cuenta(ack.result!.orderId)
    expect(abierta).toMatchObject({ cargos: 1, total: 0 })
    expect(ack.result!.version).toBe(abierta.version)

    // La respuesta se perdió y la terminal la repite: es la misma cuenta, con un solo cargo.
    const [otraVez] = await subir([apertura])
    expect(otraVez.result!.orderId).toBe(ack.result!.orderId)

    const acks = await subir(pedirYPagar(apertura.payload.localOrderId, 27600))
    expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED'])
    expect(await cuenta(ack.result!.orderId)).toMatchObject({ cargos: 1, total: 276, pago: 'PAID' })
  })

  it.each([
    ['hace un minuto', 60_000],
    ['en 5 segundos', 5_000],
  ])('abierta y cobrada sin red %s: sube sin el cargo y queda pagada', async (_caso, edadMs) => {
    const apertura = await abrir(edadMs)
    const acks = await subir([apertura, ...pedirYPagar(apertura.payload.localOrderId, 24000)])
    expect(acks.map(a => a.status)).toEqual(['ACKED', 'ACKED', 'ACKED'])
    expect(await cuenta(acks[0].result!.orderId)).toMatchObject({ cargos: 0, total: 240, pago: 'PAID' })
  })

  // hz:0dc01bdd:D11. Va al final: su regla «desde 1» también entraría en las de arriba.
  it('«Sin comensales»: la app la ve sin número, no lleva el cargo del grupo, y una regla «desde 1 persona» sí entra', async () => {
    const [sinRegla] = await subir([await abrir(400, 0)])
    const abierta = await prisma.order.findUniqueOrThrow({ where: { id: String(sinRegla.result!.orderId) }, select: { covers: true } })
    expect(abierta.covers).toBe(0)
    expect((await getOrder(venueId, String(sinRegla.result!.orderId))).covers).toBeNull()
    const enElPlano = (await getTablesWithStatus(venueId)).flatMap(m => m.openOrders ?? [])
    expect(enElPlano.find(o => o.id === sinRegla.result!.orderId)?.covers).toBeNull()
    const nueva = await prisma.table.create({ data: { venueId, number: `Lugar 0 ${fixture}`, capacity: 2, qrCode: randomUUID() } })
    for (const vez of ['al abrir', 'al volver a entrar'])
      expect([vez, (await assignTable(venueId, nueva.id, staffId, 0)).order.covers]).toEqual([vez, null])
    expect(await cuenta(sinRegla.result!.orderId)).toMatchObject({ cargos: 0 })

    await prisma.serviceCharge.create({
      data: {
        venueId,
        name: 'Servicio de mesa',
        type: 'PERCENTAGE',
        value: 10,
        autoApplyMinCovers: 1,
        active: true,
        updatedAt: new Date(Date.now() - 60 * 60 * 1000),
      },
    })
    const [conRegla] = await subir([await abrir(400, 0)])
    expect(await cuenta(conRegla.result!.orderId)).toMatchObject({ cargos: 1 })

    // Ya puesto, no se retira solo aunque la cuenta no tenga número.
    await syncAutomaticServiceCharges(venueId, String(conRegla.result!.orderId))
    expect(await cuenta(conRegla.result!.orderId)).toMatchObject({ cargos: 1 })

    // Subió tarde: entra sin el cargo, porque puede venir ya cobrada sin él; se le pone en la siguiente ronda, como a un grupo de 12.
    // Es también la que perdió el cargo porque el servidor murió al abrirla (Codex r3 #1).
    const [tarde] = await subir([await abrir(60_000, 0)])
    expect(await cuenta(tarde.result!.orderId)).toMatchObject({ cargos: 0 })

    // Al fusionar, el cargo pasa a la otra cuenta sin inventarle «0 personas» (Codex ANDROID r1 #2).
    const [destino] = await subir([await abrir(60_000, 0)])
    const origen = await abrir(400, 0)
    const [abiertaConCargo] = await subir([origen, pedirYPagar(origen.payload.localOrderId, 0)[0]])
    await mergeOrders(venueId, String(destino.result!.orderId), String(abiertaConCargo.result!.orderId), staffId)
    expect(await cuenta(destino.result!.orderId)).toMatchObject({ cargos: 1 })
    const unida = await prisma.order.findUniqueOrThrow({ where: { id: String(destino.result!.orderId) }, select: { covers: true } })
    expect(unida.covers).toBe(0)

    await syncAutomaticServiceCharges(venueId, String(tarde.result!.orderId))
    expect(await cuenta(tarde.result!.orderId)).toMatchObject({ cargos: 1 })

    // Hacia una cuenta de mostrador, donde nadie preguntó: el cargo de la mesa se conserva (Codex r3 #3).
    const deMostrador = () =>
      prisma.order.create({ data: { venueId, orderNumber: randomUUID(), subtotal: 0, taxAmount: 0, total: 0 }, select: { id: true } })
    const mostrador = await deMostrador()
    await mergeOrders(venueId, mostrador.id, String(destino.result!.orderId), staffId)
    expect(await cuenta(mostrador.id)).toMatchObject({ cargos: 1 })

    // Y a una de mostrador sola no se le pone nada.
    const sola = await deMostrador()
    await syncAutomaticServiceCharges(venueId, sola.id)
    expect(await cuenta(sola.id)).toMatchObject({ cargos: 0 })
  })
})
