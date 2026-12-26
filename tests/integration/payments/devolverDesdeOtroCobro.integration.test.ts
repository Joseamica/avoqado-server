// tests/integration/payments/devolverDesdeOtroCobro.integration.test.ts
/**
 * Contra Postgres REAL · hz:801a9cf9:D2, bloque 0: en una cuenta pagada con varios cobros, el detalle de CADA cobro dice qué ya se devolvió
 * en toda la cuenta. Antes sólo contaba lo devuelto desde ese cobro: el producto se seguía ofreciendo en el otro y el servidor lo rechazaba.
 *
 * Correr (en la nube, con su propia base): npx jest --selectProjects integration \
 *   --testPathPattern tests/integration/payments/devolverDesdeOtroCobro.integration.test.ts --ci
 */
import prisma from '@/utils/prismaClient'
import { issueRefund } from '@/services/dashboard/refund.dashboard.service'
import { getPaymentById } from '@/services/dashboard/payment.dashboard.service'
import { getTransactionDetail } from '@/services/mobile/transaction.mobile.service'
import {
  asegurarBaseDePrueba,
  borrarMundoComisiones,
  categoria,
  cobro,
  crearMundoComisiones,
  MundoComisiones,
  orden,
} from '../commission/_mundoComisiones'

jest.mock('@/services/shared/cashDrawerPosting', () => ({
  postCashRefundToDrawer: jest.fn().mockResolvedValue(undefined),
  marcaDeLaCajaAlGuardar: jest.fn(async () => ({ cajaAlGuardar: 'NINGUNA' })),
}))
jest.mock('@/services/dashboard/receipt.dashboard.service', () => ({ generateAndStoreReceipt: jest.fn().mockResolvedValue(undefined) }))

let m: MundoComisiones
beforeAll(asegurarBaseDePrueba)
afterEach(async () => {
  const mundo = m
  m = undefined as unknown as MundoComisiones
  await borrarMundoComisiones(mundo)
})

/** Una cuenta pagada con dos cobros. */
async function cuentaEnDosCobros(productos: Array<{ precio: number; cantidad?: number }>, primero: number) {
  const general = await categoria(m)
  const total = productos.reduce((s, p) => s + p.precio * (p.cantidad ?? 1), 0)
  const orderId = await orden(m, { subtotal: total, cargo: 0, renglones: productos.map(p => ({ ...p, categoryId: general })) })
  const pagos = [await cobro(m, orderId, primero), await cobro(m, orderId, total - primero)]
  const items = await prisma.orderItem.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' }, select: { id: true }, take: 20 })
  return { pagos, ids: items.map(i => i.id) }
}
const enPos = async (paymentId: string, id: string) => (await getTransactionDetail(m.venueId, paymentId)).items.find(i => i.id === id)
const enPanel = async (paymentId: string, id: string) =>
  ((await getPaymentById(m.venueId, paymentId)) as any).order.items.find((i: any) => i.id === id)
const devolver = (paymentId: string, orderItemId: string, quantity: number) =>
  issueRefund({ venueId: m.venueId, paymentId, items: [{ orderItemId, quantity }], reason: 'RETURNED_GOODS', staffId: m.owner })

describe('lo devuelto se cuenta en toda la cuenta, no sólo en el cobro abierto', () => {
  it('🔴 devuelto desde el primer cobro: el segundo ya no lo ofrece, en el POS y en el panel', async () => {
    m = await crearMundoComisiones('otro-cobro')
    const { pagos, ids } = await cuentaEnDosCobros([{ precio: 400 }, { precio: 600 }], 500)
    await devolver(pagos[0], ids[0], 1)

    for (const pago of pagos) {
      expect(await enPos(pago, ids[0])).toMatchObject({ refundedQty: 1, refundedAmount: 400, remainingQty: 0 })
      expect(await enPanel(pago, ids[0])).toMatchObject({ refundedQty: 1, refundedAmount: 400 })
      expect(await enPos(pago, ids[1])).toMatchObject({ refundedQty: 0, remainingQty: 1 })
      expect(await enPanel(pago, ids[1])).toMatchObject({ refundedQty: 0, refundedAmount: 0 })
    }
  })

  it('una pieza desde cada cobro: los dos dicen que quedan 1 de 3', async () => {
    m = await crearMundoComisiones('otro-cobro-piezas')
    const { pagos, ids } = await cuentaEnDosCobros([{ precio: 100, cantidad: 3 }], 150)
    await devolver(pagos[0], ids[0], 1)
    await devolver(pagos[1], ids[0], 1)

    for (const pago of pagos) {
      expect(await enPos(pago, ids[0])).toMatchObject({ refundedQty: 2, refundedAmount: 200, remainingQty: 1 })
      expect(await enPanel(pago, ids[0])).toMatchObject({ refundedQty: 2, refundedAmount: 200 })
    }
  })

  it('una devolución que no se completó también aparta su pieza, como en el escritor', async () => {
    m = await crearMundoComisiones('otro-cobro-fallida')
    const { pagos, ids } = await cuentaEnDosCobros([{ precio: 100, cantidad: 3 }], 150)
    const { refundId } = await devolver(pagos[0], ids[0], 1)
    await prisma.payment.update({ where: { id: refundId }, data: { status: 'FAILED' } })

    for (const pago of pagos) expect(await enPos(pago, ids[0])).toMatchObject({ refundedQty: 1, remainingQty: 2 })
  })
})
