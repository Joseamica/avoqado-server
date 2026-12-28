/**
 * hz:6e9bf65f:D3: el detalle de un cobro trae `device`, el mismo campo que la columna «Aparato» de la lista. Sin él, la ficha de
 * Transacciones decía «Sin dispositivo» en todos los cobros.
 */
import prisma from '@/utils/prismaClient'
import { getPaymentById } from '@/services/dashboard/payment.dashboard.service'

const prismaMock = prisma as any
const fila = (over: Record<string, unknown>) => ({ id: 'p1', venueId: 'venue-1', orderId: null, order: null, tenderType: null, ...over })

beforeEach(() => {
  prismaMock.terminal.groupBy.mockResolvedValue([])
})

describe('getPaymentById: el aparato del cobro', () => {
  it('🔴 cobro en la terminal: trae `device` y no viaja la relación `terminal`', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(fila({ terminal: { id: 't1', name: 'PAX Barra', venueId: 'venue-1' } }))

    const p: any = await getPaymentById('venue-1', 'p1')

    expect(p.device).toEqual({ id: 't1', name: 'PAX Barra' })
    expect(p).not.toHaveProperty('terminal')
    expect(prismaMock.payment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        include: expect.objectContaining({ terminal: { select: { id: true, name: true, venueId: true } } }),
      }),
    )
  })

  it('🔴 cobro del POS (sin terminal): el aparato sale de `createdByDeviceUid`, sólo entre los del negocio', async () => {
    prismaMock.payment.findFirst.mockResolvedValue(fila({ terminal: null, createdByDeviceUid: 'uid-1' }))
    prismaMock.terminal.findMany.mockResolvedValue([{ id: 't2', name: 'Caja', deviceUid: 'uid-1' }])

    const p: any = await getPaymentById('venue-1', 'p1')

    expect(p.device).toEqual({ id: 't2', name: 'Caja' })
    expect(prismaMock.terminal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: 'venue-1', deviceUid: { in: ['uid-1'] } } }),
    )
  })
})
