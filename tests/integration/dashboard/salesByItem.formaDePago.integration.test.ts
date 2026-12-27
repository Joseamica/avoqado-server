/**
 * «Ventas por producto → Mostrar por: Forma de pago» (hz:dffff673:D5) contra Postgres REAL. El JOIN directo a `Payment` repetía cada
 * renglón por cada cobro de su cuenta: una de $100 pagada $60 + $40 salía como $100 en Efectivo y $100 en Tarjeta. Aquí cada cuenta sale
 * UNA vez y los totales son los mismos que con «Ninguno». La cuenta pagada con dos formas va en su propio renglón, como Square.
 *
 * TEST_DATABASE_URL=… npx jest --selectProjects=integration --runInBand --testPathPattern salesByItem.formaDePago
 */
import prisma from '@/utils/prismaClient'
import { getSalesByItem } from '@/services/dashboard/sales-by-item.dashboard.service'
import { crearNegocio, NegocioDePrueba } from '../product-variants/fixtures'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { getBroadcastingService: () => null } }))

// Cada caso en su día (18:00 UTC = 12:00 en Ciudad de México), para leerlo solo o junto con los demás.
const dia = (d: number) => `2025-03-${String(d).padStart(2, '0')}`
const rango = (de: number, a = de) => ({ startDate: `${dia(de)}T06:00:00.000Z`, endDate: `${dia(a + 1)}T05:59:59.999Z` })
const cents = (n: number): number => Math.round(n * 100)

type Cobro = { method: string; amount: number; status?: string; type?: string | null }

describe('ventas por forma de pago (Postgres real)', () => {
  let n: NegocioDePrueba
  let folio = 0

  /** Una cuenta con dos renglones: 2 piezas de $30 (con $10 de descuento) y 1 de $50. Bruto $110, descuento $10, neto $100. */
  const cuenta = async (d: number, cobros: Cobro[], paymentStatus = 'PAID') => {
    const createdAt = new Date(`${dia(d)}T18:00:00.000Z`)
    await prisma.order.create({
      data: {
        venueId: n.venueId,
        orderNumber: `FP-${++folio}-${n.venueId.slice(-6)}`,
        createdAt,
        source: 'TPV',
        subtotal: 100,
        taxAmount: 0,
        total: 100,
        status: paymentStatus === 'PAID' ? 'COMPLETED' : 'PENDING',
        paymentStatus: paymentStatus as any,
        items: {
          create: [
            { productName: 'Corte', quantity: 2, unitPrice: 30, discountAmount: 10, taxAmount: 0, total: 50 },
            { productName: 'Tinte', quantity: 1, unitPrice: 50, discountAmount: 0, taxAmount: 0, total: 50 },
          ],
        },
        payments: {
          create: cobros.map(c => ({
            venueId: n.venueId,
            amount: c.amount,
            method: c.method as any,
            status: (c.status ?? 'COMPLETED') as any,
            type: (c.type === undefined ? 'REGULAR' : c.type) as any,
            feePercentage: 0,
            feeAmount: 0,
            netAmount: c.amount,
            createdAt,
          })),
        },
      },
    })
  }

  const porForma = async (de: number, a = de) => getSalesByItem(n.venueId, { ...rango(de, a), groupBy: 'paymentMethod' })
  const renglones = async (d: number) =>
    (await porForma(d)).items.map(i => [
      i.productName,
      i.itemsSold,
      i.unitsSold,
      cents(i.grossSales),
      cents(i.discounts),
      cents(i.netSales),
    ])
  const UNA_CUENTA = [2, 3, 11000, 1000, 10000]

  beforeAll(async () => {
    n = await crearNegocio('rpt-forma-pago')
    await cuenta(1, [
      { method: 'CASH', amount: 60 },
      { method: 'CREDIT_CARD', amount: 40 },
    ])
    await cuenta(2, [
      { method: 'CASH', amount: 50 },
      { method: 'CASH', amount: 50 },
    ])
    await cuenta(3, [
      { method: 'CREDIT_CARD', amount: 100, status: 'FAILED' },
      { method: 'CASH', amount: 100 },
    ])
    await cuenta(4, [
      { method: 'CASH', amount: 0 },
      { method: 'CREDIT_CARD', amount: 100 },
    ])
    await cuenta(5, [
      { method: 'CASH', amount: 60, type: null },
      { method: 'CREDIT_CARD', amount: 40 },
      { method: 'CREDIT_CARD', amount: -40, type: 'REFUND' },
    ])
    await cuenta(6, [], 'PENDING')
    await cuenta(7, [{ method: 'CREDIT_CARD', amount: 100, status: 'PENDING' }], 'PENDING')
    await cuenta(8, [{ method: 'CASH', amount: 0 }])
    await cuenta(9, [])
    await cuenta(10, [{ method: 'OTHER', amount: 100 }])
    await cuenta(11, [{ method: 'CASH', amount: 60 }], 'PARTIAL')
    // Hasta aquí los totales de abajo (días 1 a 11); los siguientes sólo miran el nombre (hz:cd535a32:D1).
    await cuenta(12, [{ method: 'BANK_TRANSFER', amount: 100 }])
    await cuenta(13, [{ method: 'DIGITAL_WALLET', amount: 100 }])
    await cuenta(14, [{ method: 'CRYPTOCURRENCY', amount: 100 }])
  })

  afterAll(async () => {
    if (!n?.venueId) return
    await prisma.payment.deleteMany({ where: { venueId: n.venueId } })
    await prisma.orderItem.deleteMany({ where: { order: { venueId: n.venueId } } })
    await prisma.order.deleteMany({ where: { venueId: n.venueId } })
    await n.limpiar()
  })

  it.each([
    [1, 'Varias formas de pago', '🔴 $60 en efectivo y $40 con tarjeta: una sola vez, en su propio renglón'],
    [2, 'Efectivo', '🔴 dos cobros en efectivo: una sola vez, en Efectivo'],
    [3, 'Efectivo', '🔴 la tarjeta rechazada no es una forma de pago de la cuenta'],
    [4, 'Tarjeta de Crédito', 'un cobro en $0 no cuenta como segunda forma'],
    [5, 'Varias formas de pago', 'devolver la parte de la tarjeta no cambia con qué se pagó (y un cobro viejo sin tipo cuenta)'],
    [6, 'Sin cobrar', 'cuenta abierta sin cobros'],
    [7, 'Sin cobrar', 'cuenta abierta con la tarjeta todavía en proceso'],
    [8, 'Efectivo', 'venta cerrada con un cobro de $0'],
    [9, 'Otro', 'venta pagada que no guardó su cobro'],
    [10, 'Otro', 'la forma de pago «Otro»'],
    [11, 'Efectivo', 'cuenta con un abono en efectivo'],
    [12, 'Transferencia', 'nunca el código BANK_TRANSFER'],
    [13, 'Cartera digital', 'nunca el código DIGITAL_WALLET'],
    [14, 'Cripto', 'nunca el código CRYPTOCURRENCY'],
  ])('día %i → %s: %s', async (d, forma) => {
    expect(await renglones(d)).toEqual([[forma, ...UNA_CUENTA]])
  })

  it('🔴 los totales son los mismos que con «Ninguno»', async () => {
    const [forma, ninguno] = await Promise.all([porForma(1, 11), getSalesByItem(n.venueId, rango(1, 11))])
    // `ninguno` trae además las piezas dentro de paquete, que sólo existen por producto.
    expect(ninguno.totals).toMatchObject(forma.totals)
    expect([forma.totals.itemsSold, forma.totals.unitsSold, cents(forma.totals.grossSales), cents(forma.totals.netSales)]).toEqual([
      22, 33, 121000, 110000,
    ])
    expect(new Map(forma.items.map(i => [i.productName, i.itemsSold]))).toEqual(
      new Map([
        ['Efectivo', 8],
        ['Varias formas de pago', 4],
        ['Sin cobrar', 4],
        ['Otro', 4],
        ['Tarjeta de Crédito', 2],
      ]),
    )
  })
})
