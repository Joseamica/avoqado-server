/**
 * D15 (pizarrón hz:e82938e1:D15, 18-nov): el detalle de la cuenta del POS (Mesas de ANDROID/WINDOWS) dice qué descuento quedó FIJO
 * al cobrar los vales. Lo demás de cada descuento va igual (id, nombre, monto) y el `reparto` no viaja.
 * hz:eee2741e:D3: `ticketName` es el nombre para el papel del cliente: la razón interna de una fila vieja sale «Descuento».
 * hz:39c8d06e:D2: también viaja `discountId` (null en el manual): con él la caja quita de «Disponibles» lo que ya está puesto.
 * hz:3d4be3d8:D3: `itemId` = el renglón al que duplica esa fila (null si es de la cuenta, de varios o de un vale) e `isAutomatic`.
 */
import prisma from '@/utils/prismaClient'
import { getOrder } from '@/services/mobile/order.mobile.service'
import { COLUMNAS_DEL_ESPEJO } from '@/services/mobile/separarCuenta/espejoDeUnRenglon'
import { nuevoRepartoDirigido } from '@/services/shared/repartoDescuento'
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
      {
        id: 'od-vale',
        discountId: 'd-producto',
        name: '10 % producto',
        ticketName: '10 % producto',
        amount: 10,
        congeladoPorVales: true,
        itemId: null,
        isAutomatic: false,
      },
      {
        id: 'od-cuenta',
        discountId: null,
        name: 'Se quejó',
        ticketName: 'Descuento',
        amount: 5,
        congeladoPorVales: false,
        itemId: null,
        isAutomatic: false,
      },
    ])
  })

  it('🔴 hz:3d4be3d8:D3: dice de qué renglón es cada descuento y si lo puso la caja sola', async () => {
    const espejo = (monto: number, renglones: Record<string, number>) => nuevoRepartoDirigido(monto, renglones, { espejo: true })
    prismaMock.order.findUnique.mockResolvedValue(
      orden({
        orderDiscounts: [
          { id: 'od-solo', discountId: 'd-1', name: 'Tardes', amount: 10, isAutomatic: true, reparto: espejo(10, { 'oi-1': 10 }) },
          {
            id: 'od-a-mano',
            discountId: 'd-2',
            name: '5 %',
            amount: 2.5,
            isAutomatic: false,
            isManual: true,
            reparto: espejo(2.5, { 'oi-2': 2.5 }),
          },
          {
            id: 'od-de-dos',
            discountId: 'd-2',
            name: '5 %',
            amount: 5,
            isAutomatic: false,
            reparto: espejo(5, { 'oi-3': 2.5, 'oi-4': 2.5 }),
          },
          { id: 'od-vieja', discountId: 'd-3', name: 'De antes', amount: 7, isAutomatic: true, reparto: null },
        ],
      }),
    )

    const o = await getOrder('v1', 'o1')

    expect(o.discounts.map(d => [d.id, d.itemId, d.isAutomatic])).toEqual([
      ['od-solo', 'oi-1', true],
      ['od-a-mano', 'oi-2', false],
      ['od-de-dos', null, false],
      ['od-vieja', null, true],
    ])
    // Sin pedirlas, `isAutomatic` saldría siempre `false` y `itemId` siempre `null`.
    expect(prismaMock.order.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({
          orderDiscounts: { select: expect.objectContaining({ ...COLUMNAS_DEL_ESPEJO, isAutomatic: true }) },
        }),
      }),
    )
  })
})
