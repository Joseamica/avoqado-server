/**
 * D15 (pizarrón hz:e82938e1:D15, 18-nov): el detalle de la cuenta del POS (Mesas de ANDROID/WINDOWS) dice qué descuento quedó FIJO
 * al cobrar los vales. Lo demás de cada descuento va igual (id, nombre, monto) y el `reparto` no viaja.
 * hz:eee2741e:D3: `ticketName` es el nombre para el papel del cliente: la razón interna de una fila vieja sale «Descuento».
 * hz:39c8d06e:D2: también viaja `discountId` (null en el manual): con él la caja quita de «Disponibles» lo que ya está puesto.
 */
import prisma from '@/utils/prismaClient'
import { getOrder } from '@/services/mobile/order.mobile.service'
import { NOMBRE_DEL_DESCUENTO_SELECT } from '@/services/shared/ticketTotals'

const prismaMock = prisma as any
const orden = (o: Record<string, unknown>) => ({
  id: 'o1',
  orderNumber: '42',
  status: 'CONFIRMED',
  paymentStatus: 'PENDING',
  type: 'TAKEOUT',
  source: 'AVOQADO_ANDROID',
  subtotal: 100,
  discountAmount: 15,
  tipAmount: 0,
  total: 85,
  servedBy: null,
  servedById: null,
  items: [],
  payments: [],
  ...o,
})

describe('getOrder del POS — D15: la rebaja fija del cobro de vales', () => {
  it('🔴 pide el reparto de cada descuento y manda congeladoPorVales sólo en la fila marcada', async () => {
    prismaMock.order.findUnique.mockResolvedValue(
      orden({
        orderDiscounts: [
          {
            id: 'od-vale',
            discountId: 'd-producto',
            name: '10 % producto',
            amount: 10,
            reparto: { v: 1, alcance: 'DIRIGIDO', espejo: true, deValeV7: true },
          },
          {
            id: 'od-cuenta',
            discountId: null,
            name: 'Se quejó',
            amount: 5,
            isManual: true,
            nameMayBeInternal: true,
            reparto: { v: 1, alcance: 'CUENTA', espejo: false },
          },
        ],
      }),
    )

    const o = await getOrder('v1', 'o1')

    expect(prismaMock.order.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          orderDiscounts: { select: expect.objectContaining({ id: true, amount: true, reparto: true, ...NOMBRE_DEL_DESCUENTO_SELECT }) },
        }),
      }),
    )
    expect(o.discounts).toEqual([
      { id: 'od-vale', discountId: 'd-producto', name: '10 % producto', ticketName: '10 % producto', amount: 10, congeladoPorVales: true },
      { id: 'od-cuenta', discountId: null, name: 'Se quejó', ticketName: 'Descuento', amount: 5, congeladoPorVales: false },
    ])
  })
})
