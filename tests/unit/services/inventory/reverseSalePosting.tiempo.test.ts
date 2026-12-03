/**
 * La devolución del vale al cancelar una venta ESPERA el candado del vale (hz:a66e7173:D1): un descuento en curso lo tiene
 * mientras escribe, y el de una receta corre Serializable con hasta 10 s. Con el límite por omisión de Prisma (5 s) la
 * devolución vencía esperando, se deshacía entera (también el SKIPPED) y quien cancela se tragaba el error: la venta
 * cancelada quedaba descontada y nadie lo repetía. Su transacción debe durar más que la del descuento.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { reverseSalePosting } from '@/services/inventory/reverseSalePosting.service'

describe('reverseSalePosting — tiempo de la transacción', () => {
  it('pide más tiempo que el descuento más largo (10 s), para no vencer esperando el candado del vale', async () => {
    let opciones: any
    prismaMock.$transaction.mockImplementation((async (cb: any, o: any) => {
      opciones = o
      return cb(prismaMock)
    }) as any)
    prismaMock.$queryRaw.mockResolvedValue([] as any)

    const r = await reverseSalePosting({ venueId: 'v1', orderId: 'o1', reason: 'cancelado' })

    expect(r.outcome).toBe('NOTHING_TO_REVERSE')
    expect(opciones?.timeout).toBeGreaterThan(10_000)
  })
})
