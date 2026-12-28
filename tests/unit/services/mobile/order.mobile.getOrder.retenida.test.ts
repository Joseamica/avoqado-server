/**
 * Shake al salir (hz:a5bfc2b4:D1): el detalle de la venta que lee «Pedidos» dice `retenidaHastaLlegada` mientras un pedido pagado espera la
 * hora de su clase, y lo avisa en la nota de cada producto para la caja sin actualizar. Qué pedidos esperan se prueba contra Postgres
 * (`salida.caja.integration.test.ts`); aquí, que las ventas de la caja y de la terminal no leen nada de más ni cambian.
 */
import prisma from '@/utils/prismaClient'
import { getOrder } from '@/services/mobile/order.mobile.service'

const prismaMock = prisma as any
const renglon = (id: string, notes: string | null) => ({
  id,
  productId: 'p1',
  productName: 'Shake',
  quantity: 1,
  unitPrice: 50,
  total: 50,
  notes,
  modifiers: [],
  createdAt: new Date(0),
})
const orden = (source: string) => ({
  id: 'o1',
  orderNumber: '42',
  status: 'COMPLETED',
  paymentStatus: 'PAID',
  type: 'TAKEOUT',
  source,
  subtotal: 100,
  discountAmount: 0,
  tipAmount: 0,
  total: 100,
  servedBy: null,
  servedById: null,
  tableId: null,
  items: [renglon('i1', null), renglon('i2', 'Sin nuez')],
  payments: [],
})
const ESPERA = { id: 'oo1', venueId: 'v1', orderId: 'o1', status: 'AWAITING_ARRIVAL', salidaDeReservaId: 'r1', arrivedAt: null }

const AVISO = 'Para la salida de su clase: todavía no se prepara'
const notas = (o: Awaited<ReturnType<typeof getOrder>>) => o.items.map(i => i.notes)

describe('getOrder del POS: retenidaHastaLlegada', () => {
  beforeEach(() => prismaMock.onlineOrder.findFirst.mockResolvedValue(ESPERA))

  it.each(['TPV', 'POS', 'AVOQADO_ANDROID', 'QR', 'RAPPI'])('una venta de %s no lee el pedido en línea y sale idéntica', async source => {
    prismaMock.order.findUnique.mockResolvedValue(orden(source))
    const venta = await getOrder('v1', 'o1')
    expect(venta).not.toHaveProperty('retenidaHastaLlegada')
    expect(notas(venta)).toEqual([null, 'Sin nuez'])
    expect(prismaMock.onlineOrder.findFirst).not.toHaveBeenCalled()
  })

  it('la de la tienda en línea lo busca por su cuenta y su negocio; uno que espera, `true`; sin pedido en línea, el campo no viene', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orden('WEB'))
    expect((await getOrder('v1', 'o1')).retenidaHastaLlegada).toBe(true)
    expect(prismaMock.onlineOrder.findFirst).toHaveBeenCalledWith(expect.objectContaining({ where: { orderId: 'o1', venueId: 'v1' } }))
    prismaMock.onlineOrder.findFirst.mockResolvedValue(null)
    expect(await getOrder('v1', 'o1')).not.toHaveProperty('retenidaHastaLlegada')
  })

  it('🔴 mientras espera, cada producto lo dice delante de su nota: la caja sin actualizar arma con ella la reimpresión. Ya suelto, la de siempre', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orden('WEB'))
    expect(notas(await getOrder('v1', 'o1'))).toEqual([AVISO, `${AVISO} · Sin nuez`])
    prismaMock.onlineOrder.findFirst.mockResolvedValue({ ...ESPERA, status: 'ACCEPTED', arrivedAt: new Date(0) })
    expect(notas(await getOrder('v1', 'o1'))).toEqual([null, 'Sin nuez'])
  })

  it('🔴 el pagado con tarjeta que espera a que llegue (hz:be9ff982:D1) lo dice con su propio aviso, no con el de la clase', async () => {
    prismaMock.order.findUnique.mockResolvedValue(orden('WEB'))
    const alLlegar = { ...ESPERA, salidaDeReservaId: null, pickupDeadlineAt: new Date(1) }
    prismaMock.onlineOrder.findFirst.mockResolvedValue(alLlegar)
    const venta = await getOrder('v1', 'o1')
    expect(venta.retenidaHastaLlegada).toBe(true)
    expect(notas(venta)).toEqual(['Pagado: se prepara cuando llegue', 'Pagado: se prepara cuando llegue · Sin nuez'])
    // Mientras el banco confirma (la cuenta sigue PENDING), nunca dice «Pagado».
    prismaMock.order.findUnique.mockResolvedValue({ ...orden('WEB'), status: 'PENDING', paymentStatus: 'PENDING' })
    expect(notas(await getOrder('v1', 'o1'))).toEqual(['Se prepara cuando llegue', 'Se prepara cuando llegue · Sin nuez'])
    prismaMock.order.findUnique.mockResolvedValue(orden('WEB'))
    prismaMock.onlineOrder.findFirst.mockResolvedValue({ ...alLlegar, status: 'ACCEPTED', arrivedAt: new Date(0) })
    expect(await getOrder('v1', 'o1')).not.toHaveProperty('retenidaHastaLlegada')
  })
})
