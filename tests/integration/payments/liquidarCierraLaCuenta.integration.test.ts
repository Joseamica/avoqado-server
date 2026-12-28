/**
 * hz:15ec4b14:D2 · Liquidar desde el panel («Liquidar Orden» de una cuenta y «Liquidar todo» de un cliente) deja la cuenta CERRADA y su
 * mesa libre, como cobrarla en la caja. Quedaba pagada pero abierta: el barrido la cerraba minutos después, y una de más de 30 días no
 * la cerraba nadie.
 */
import prisma from '@/utils/prismaClient'
import { settleOrder } from '@/services/dashboard/order.dashboard.service'
import { settleCustomerBalance } from '@/services/dashboard/customer.dashboard.service'

const HACE_40_DIAS = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)

describe('liquidar desde el panel cierra la cuenta', () => {
  const sello = Date.now()
  let orgId: string | undefined
  let venueId: string | undefined
  let clienteId: string
  let k = 0

  beforeAll(async () => {
    orgId = (
      await prisma.organization.create({ data: { name: 'ITEST Liquidar', email: `itest-liquidar-${sello}@test.com`, phone: '5550000000' } })
    ).id
    venueId = (
      await prisma.venue.create({
        data: { name: `itest-liquidar-${sello}`, slug: `itest-liquidar-${sello}`, organizationId: orgId, timezone: 'America/Mexico_City' },
      })
    ).id
    clienteId = (await prisma.customer.create({ data: { venueId, firstName: 'Eva', lastName: 'Fiado' } })).id
  })

  afterAll(async () => {
    // 🔴 Sin fixture no se limpia NADA.
    if (!venueId || !orgId) return
    await prisma.payment.deleteMany({ where: { venueId } })
    await prisma.table.updateMany({ where: { venueId }, data: { currentOrderId: null } })
    await prisma.order.deleteMany({ where: { venueId } })
    await prisma.table.deleteMany({ where: { venueId } })
    await prisma.customer.deleteMany({ where: { venueId } })
    await prisma.venue.deleteMany({ where: { id: venueId } })
    await prisma.organization.deleteMany({ where: { id: orgId } })
    await prisma.$disconnect()
  })

  const mesa = () =>
    prisma.table.create({
      data: { venueId: venueId!, number: `L${++k}`, capacity: 2, qrCode: `itest-liquidar-${sello}-${k}`, status: 'OCCUPIED' },
    })

  async function cuenta(extra: Record<string, unknown> = {}) {
    const o = await prisma.order.create({
      data: {
        venueId: venueId!,
        orderNumber: `ITEST-LIQUIDAR-${sello}-${++k}`,
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        remainingBalance: 100,
        paymentStatus: 'PENDING',
        status: 'PENDING',
        payLater: true,
        ...extra,
      },
    })
    if (o.tableId) await prisma.table.update({ where: { id: o.tableId }, data: { currentOrderId: o.id } })
    return o.id
  }
  const leer = (id: string) =>
    prisma.order.findUniqueOrThrow({ where: { id }, select: { status: true, paymentStatus: true, completedAt: true } })
  const estadoDeMesa = (id: string) => prisma.table.findUniqueOrThrow({ where: { id }, select: { status: true, currentOrderId: true } })

  const caminos: Array<[string, (orderId: string) => Promise<unknown>]> = [
    ['«Liquidar Orden»', id => settleOrder(venueId!, id)],
    ['«Liquidar todo» del cliente', () => settleCustomerBalance(venueId!, clienteId)],
  ]
  describe.each(caminos)('%s', (_nombre, liquidar) => {
    const deEva = async (extra?: Record<string, unknown>) => {
      const id = await cuenta(extra)
      await prisma.orderCustomer.create({ data: { orderId: id, customerId: clienteId, isPrimary: true } })
      return id
    }

    it('🔴 una cuenta de hace más de 30 días queda cerrada, con la hora en que se liquidó', async () => {
      const antes = Date.now()
      const id = await deEva({ createdAt: HACE_40_DIAS })
      await liquidar(id)
      const o = await leer(id)
      expect(o).toMatchObject({ status: 'COMPLETED', paymentStatus: 'PAID' })
      expect(o.completedAt!.getTime()).toBeGreaterThanOrEqual(antes)
    })

    it('🔴 su mesa queda libre', async () => {
      const t = await mesa()
      await liquidar(await deEva({ tableId: t.id }))
      expect(await estadoDeMesa(t.id)).toEqual({ status: 'AVAILABLE', currentOrderId: null })
    })

    it('la mesa con otra cuenta abierta sigue ocupada', async () => {
      const t = await mesa()
      const id = await deEva({ tableId: t.id })
      const otra = await cuenta({ tableId: t.id })
      await liquidar(id)
      expect(await estadoDeMesa(t.id)).toEqual({ status: 'OCCUPIED', currentOrderId: otra })
    })

    it('un fiado que ya estaba cerrado conserva la hora en que se cerró', async () => {
      const id = await deEva({ status: 'COMPLETED', completedAt: HACE_40_DIAS })
      await liquidar(id)
      expect(await leer(id)).toEqual({ status: 'COMPLETED', paymentStatus: 'PAID', completedAt: HACE_40_DIAS })
    })
  })
})
