/**
 * La devolución del vale al cancelar una venta ESPERA el candado del vale (hz:a66e7173:D1): un descuento en curso lo tiene
 * mientras escribe, y el de una receta corre Serializable con hasta 10 s. Con el límite por omisión de Prisma (5 s) la
 * devolución vencía esperando, se deshacía entera (también el SKIPPED) y quien cancela se tragaba el error: la venta
 * cancelada quedaba descontada y nadie lo repetía. Su transacción debe durar más que la del descuento.
 */
import { Prisma } from '@prisma/client'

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

describe('reverseSalePosting — un P2002 sólo es «ya revertida» si la reversa existe', () => {
  // Otro UNIQUE de la misma transacción (el folio repetido de un lote NUEVO, que D1 crea para lo que salió sin lote) también
  // es P2002. Tomarlo por «ya revertida» dejaba la venta cancelada con su inventario descontado y nadie lo repetía (Codex,
  // unión D1 + D2, hallazgo 4).
  const p2002 = () => new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'test' })

  it('con su reversa ya guardada: ALREADY_REVERSED', async () => {
    prismaMock.$transaction.mockRejectedValue(p2002())
    prismaMock.inventoryPosting.findFirst.mockResolvedValue({ status: 'APPLIED' } as any)

    const r = await reverseSalePosting({ venueId: 'v1', orderId: 'o1', reason: 'cancelado' })

    expect(r.outcome).toBe('ALREADY_REVERSED')
    expect(prismaMock.inventoryPosting.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: 'v1', sourceKind: 'ORDER', sourceId: 'o1', effectKind: 'CANCELLATION' } }),
    )
  })

  it('con la decisión «ya preparado» (SKIPPED, hz:a66e7173:D1 2b): no se devuelve nada y no se da por devuelta', async () => {
    prismaMock.$transaction.mockRejectedValue(p2002())
    prismaMock.inventoryPosting.findFirst.mockResolvedValue({ status: 'SKIPPED' } as any)

    expect((await reverseSalePosting({ venueId: 'v1', orderId: 'o1', reason: 'cancelado' })).outcome).toBe('NOTHING_TO_REVERSE')
  })

  it('sin reversa (otro UNIQUE, p. ej. el folio de un lote): el error sube, no se da por devuelta', async () => {
    prismaMock.$transaction.mockRejectedValue(p2002())
    prismaMock.inventoryPosting.findFirst.mockResolvedValue(null)

    await expect(reverseSalePosting({ venueId: 'v1', orderId: 'o1', reason: 'cancelado' })).rejects.toMatchObject({ code: 'P2002' })
  })
})
