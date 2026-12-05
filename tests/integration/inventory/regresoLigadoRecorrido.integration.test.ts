/**
 * Recorrido de D37 (hz:fadcb147:D37) por la entrada real del panel: una venta de 3 piezas que salió a dos costos ($10.00 y
 * $10.01), devuelta en tres reembolsos con «Reabastecer». Cada regreso apunta a la salida exacta que deshace, y el costo que leen
 * «Resumen del negocio» y «Generar pólizas» (la misma lectura) vuelve exacto a $0.00. Contra PostgreSQL real.
 */
import { Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'

import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { getBusinessSummary } from '@/services/dashboard/accounting.dashboard.service'
import { computePeriodCogsCentsRange } from '@/services/fiscal/cogs.service'
import { seedClothingSale } from '../exchanges/seedExchange'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { broadcastToUser: jest.fn(), getBroadcastingService: jest.fn(() => null) },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn(async () => undefined) }))
jest.setTimeout(90000)

const N = (v: number) => new Prisma.Decimal(v)
type Seed = Awaited<ReturnType<typeof seedClothingSale>>
let s: Seed

afterAll(async () => {
  await s?.cleanup()
  await prisma.$disconnect()
})

// El aplicador corre después del commit; se espera a que no quede ningún regreso por aplicar de la venta.
const asentado = async (orderId: string) => {
  for (let i = 0; i < 40; i++) {
    const pendientes = await prisma.inventoryPosting.count({
      where: { orderId, effectKind: 'CUSTOMER_RETURN', status: { in: ['PENDING', 'APPLYING'] } },
    })
    if (pendientes === 0) return
    await new Promise(r => setTimeout(r, 100))
  }
}

it('🔴 el panel devuelve 3 piezas de dos costos en tres reembolsos con «Reabastecer»: el resumen vuelve a $0.00 exacto', async () => {
  s = await seedClothingSale({ card: true, quantity: 3 })
  const item = s.order.items[0]
  const venue = await prisma.venue.findUniqueOrThrow({ where: { id: s.venueId }, select: { timezone: true } })
  const hoy = formatInTimeZone(new Date(), venue.timezone || 'America/Mexico_City', 'yyyy-MM-dd')
  const costo = async () => (await getBusinessSummary(s.venueId, { from: hoy, to: hoy })).result.cogsCents
  // «Generar pólizas» registra lo que lee esta misma función sobre el mes (polizaDeCostoDeVentas lo prueba): aquí, que cuadre con el resumen.
  const mes = hoy.slice(0, 7)
  const finDeMes = `${mes}-${new Date(Date.UTC(Number(mes.slice(0, 4)), Number(mes.slice(5, 7)), 0)).getUTCDate()}`
  const deLaPoliza = () => computePeriodCogsCentsRange(s.venueId, `${mes}-01`, finDeMes)
  const base = await costo()
  const basePoliza = await deLaPoliza()

  // La venta ya aplicada: su vale SALE y dos salidas del renglón, 1 pieza a $10.00 y 2 a $10.01 (cambió el costo entre lotes).
  const { id: inventoryId } = await prisma.inventory.findUniqueOrThrow({ where: { productId: item.productId! } })
  const vale = await prisma.inventoryPosting.create({
    data: {
      venueId: s.venueId,
      sourceKind: 'ORDER',
      sourceId: s.order.id,
      effectKind: 'SALE',
      orderId: s.order.id,
      status: 'APPLIED',
      appliedAt: new Date(),
      lines: {
        create: {
          effectKey: item.id,
          orderItemId: item.id,
          productId: item.productId,
          expectedQuantityBase: N(3),
          appliedQuantityBase: N(3),
          status: 'APPLIED',
        },
      },
    },
    include: { lines: true },
  })
  const salidas: string[] = []
  for (const [cantidad, unitario, hace] of [
    [1, 10, 2000],
    [2, 10.01, 1000],
  ])
    salidas.push(
      (
        await prisma.inventoryMovement.create({
          data: {
            inventoryId,
            type: 'SALE',
            quantity: N(-cantidad),
            unitCost: N(unitario),
            previousStock: N(10),
            newStock: N(10 - cantidad),
            postingLineId: vale.lines[0].id,
            reference: s.order.id,
            createdAt: new Date(Date.now() - hace),
          },
        })
      ).id,
    )
  expect((await costo()) - base).toBe(3002)

  const despues: number[] = []
  for (let i = 0; i < 3; i++) {
    await issueRefund({
      venueId: s.venueId,
      staffId: s.staffId,
      paymentId: s.payments[0].id,
      reason: 'RETURNED_GOODS',
      items: [{ orderItemId: item.id, quantity: 1 }],
      restockItemIds: [item.id],
    })
    await asentado(s.order.id)
    despues.push((await costo()) - base)
    expect((await deLaPoliza()) - basePoliza).toBe(despues[despues.length - 1])
  }
  // Cada reembolso resta lo que costó SU pieza: $10.00, $10.01 y $10.01; al final, nada.
  expect(despues).toEqual([2002, 1001, 0])

  const ligas = await prisma.inventoryReturnLink.findMany({
    where: { sourceMovementId: { in: salidas } },
    orderBy: { createdAt: 'asc' },
    take: 10,
  })
  expect(ligas.map(l => [salidas.indexOf(l.sourceMovementId!), l.quantity.toString(), l.amount.toString()])).toEqual([
    [0, '1', '10'],
    [1, '1', '10.01'],
    [1, '1', '10.01'],
  ])
})
