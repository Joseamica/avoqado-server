/**
 * hz:e9a77248:D5 (3-dic, ronda 3: el founder eligió que el código marque SÓLO las uniones nuevas): una cuenta UNIDA a otra no es
 * una cancelación. Contra Postgres real y con el escritor de verdad (`mergeOrders`, por donde pasan el POS, la TPV, la cola sin
 * red y el MCP):
 *  - la unión deja `mergedIntoOrderId` en el origen, en el mismo update que lo cancela, y conserva «Fusionada en …»;
 *  - el listado de pedidos y su resumen la dejan fuera de «Cancelados»; una cancelación de verdad se queda;
 *  - borrar la cuenta destino NO quita la marca (columna sin llave foránea, Codex r1 #4);
 *  - si la unida revive con dinero (deja de estar cancelada), vuelve a verse.
 * Las uniones anteriores a la marca no las toca el código: se corrigen una vez, revisadas, en los datos.
 */
import '../../__helpers__/integration-setup'
import prisma from '@/utils/prismaClient'
import { buildOrdersWhereClause } from '@/services/dashboard/order.dashboard.service'
import { getOrdersSummary } from '@/services/dashboard/orderSummary.dashboard.service'
import { mergeOrders } from '@/services/mobile/order.mobile.service'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn(() => null), broadcastToVenue: jest.fn() },
}))
jest.mock('@/communication/sockets/managers/socketManager', () => ({ socketManager: { broadcastToVenue: jest.fn() } }))
jest.mock('@/services/wallet/notifyPassUpdated.service', () => ({
  notifyCustomerPassUpdated: jest.fn().mockResolvedValue({ notified: 0 }),
}))

describe('una cuenta unida a otra no es una cancelación (escritor real, hz:e9a77248:D5)', () => {
  let orgId: string | undefined
  let venueId: string | undefined
  const sello = `${Date.now()}${Math.random().toString(36).slice(2, 6)}`
  let k = 0
  const ids: Record<'destino' | 'origen' | 'canceladaDeVerdad', string> = { destino: '', origen: '', canceladaDeVerdad: '' }

  async function cuenta(status: 'CONFIRMED' | 'CANCELLED', renglones: number) {
    const o = await prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `ITEST-UNIDA-${sello}-${++k}`,
        subtotal: 50 * renglones,
        taxAmount: 0,
        total: 50 * renglones,
        remainingBalance: 50 * renglones,
        paymentStatus: 'PENDING',
        status,
      },
    })
    for (let i = 0; i < renglones; i++) {
      await prisma.orderItem.create({
        data: { orderId: o.id, productName: `Artículo ${i + 1}`, quantity: 1, unitPrice: 50, taxAmount: 0, total: 50 },
      })
    }
    return o
  }
  const fila = (id: string) =>
    prisma.order.findUniqueOrThrow({ where: { id }, select: { status: true, mergedIntoOrderId: true, specialRequests: true, total: true } })
  const enCancelados = async (id: string) =>
    (await prisma.order.count({ where: { AND: [buildOrdersWhereClause(venueId!, { statuses: ['CANCELLED'] }), { id }] } })) === 1

  beforeAll(async () => {
    orgId = (
      await prisma.organization.create({ data: { name: 'ITEST Unida', email: `itest-unida-${sello}@test.com`, phone: '5550000000' } })
    ).id
    venueId = (
      await prisma.venue.create({
        data: { name: `itest-unida-${sello}`, slug: `itest-unida-${sello}`, organizationId: orgId, timezone: 'America/Mexico_City' },
      })
    ).id
    const destino = await cuenta('CONFIRMED', 1)
    ids.destino = destino.id
    ids.origen = (await cuenta('CONFIRMED', 2)).id
    ids.canceladaDeVerdad = (await cuenta('CANCELLED', 0)).id
    await mergeOrders(venueId!, ids.destino, ids.origen)
  })

  afterAll(async () => {
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId || !orgId) return
    await prisma.activityLog.deleteMany({ where: { venueId } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId } } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
    await prisma.$disconnect()
  })

  it('la unión cancela el origen con la marca de su destino y conserva «Fusionada en …»', async () => {
    const destino = await prisma.order.findUniqueOrThrow({ where: { id: ids.destino }, select: { orderNumber: true } })
    expect(await fila(ids.origen)).toMatchObject({
      status: 'CANCELLED',
      mergedIntoOrderId: ids.destino,
      specialRequests: `Fusionada en ${destino.orderNumber}`,
    })
    expect(Number((await fila(ids.origen)).total)).toBe(0)
    expect((await fila(ids.destino)).mergedIntoOrderId).toBeNull()
  })

  it('«Cancelados»: el listado y el resumen cuentan la cancelada de verdad, no la unida', async () => {
    expect(await enCancelados(ids.origen)).toBe(false)
    expect(await enCancelados(ids.canceladaDeVerdad)).toBe(true)
    const resumen = await getOrdersSummary(venueId!, { statuses: ['CANCELLED'] })
    expect(resumen.total).toBe(1)
  })

  it('borrar la cuenta destino NO quita la marca: la unida sigue fuera de «Cancelados»', async () => {
    const otroDestino = await cuenta('CONFIRMED', 1)
    const otroOrigen = await cuenta('CONFIRMED', 1)
    await mergeOrders(venueId!, otroDestino.id, otroOrigen.id)
    await prisma.orderItem.deleteMany({ where: { orderId: otroDestino.id } })
    await prisma.order.delete({ where: { id: otroDestino.id } })
    expect((await fila(otroOrigen.id)).mergedIntoOrderId).toBe(otroDestino.id)
    expect(await enCancelados(otroOrigen.id)).toBe(false)
  })

  it('si la unida revive con dinero (deja de estar cancelada), vuelve a verse: nunca se esconde una venta', async () => {
    await prisma.order.update({ where: { id: ids.origen }, data: { status: 'COMPLETED' } })
    const deLaUnida = { AND: [buildOrdersWhereClause(venueId!), { id: ids.origen }] }
    expect(await prisma.order.count({ where: deLaUnida })).toBe(1)
  })
})
