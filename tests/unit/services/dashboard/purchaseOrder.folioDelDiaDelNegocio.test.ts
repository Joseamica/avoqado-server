/**
 * El folio «PO<fecha>-NNN» lleva el día del NEGOCIO, no el del servidor (hz:7b93121d:D8).
 *
 * Producción corre en UTC: una orden hecha a las 19:30 en México (01:30 UTC del día siguiente) salía con el día de mañana, y el
 * consecutivo del día se partía en dos. La zona se lee dentro de la misma transacción que toma el candado del folio.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { crearConNumeroDeOrden } from '@/services/dashboard/purchaseOrder.service'

const folioEn = async (instante: string, timezone: string | null, ultimo: number | null = null, fechaDeLaOrden?: string) => {
  jest.useFakeTimers().setSystemTime(new Date(instante))
  try {
    const tx = {
      $executeRaw: jest.fn().mockResolvedValue(1),
      $queryRaw: jest.fn().mockResolvedValue([{ ultimo }]),
      venue: { findUnique: jest.fn().mockResolvedValue(timezone === undefined ? null : { timezone }) },
    }
    prismaMock.$transaction.mockImplementation(async (fn: any) => fn(tx))
    const folio = await crearConNumeroDeOrden(
      'venue-1',
      async (_tx, orderNumber) => orderNumber,
      fechaDeLaOrden ? new Date(fechaDeLaOrden) : undefined,
    )
    return { folio, tx }
  } finally {
    jest.useRealTimers()
  }
}

describe('Folio de la orden de compra con el día del negocio', () => {
  it('🔴 a las 19:30 de México (01:30 UTC del día siguiente) el folio lleva el día de México', async () => {
    const { folio } = await folioEn('2026-12-09T01:30:00Z', 'America/Mexico_City')
    expect(folio).toBe('PO20261208-001')
  })

  it('el mismo instante en otra zona lleva el día de ESA zona', async () => {
    const { folio } = await folioEn('2026-12-09T01:30:00Z', 'Asia/Tokyo')
    expect(folio).toBe('PO20261209-001')
  })

  it('una zona que no es válida («GMT-6») o vacía cae a México en vez de tronar', async () => {
    expect((await folioEn('2026-12-09T01:30:00Z', 'GMT-6')).folio).toBe('PO20261208-001')
    expect((await folioEn('2026-12-09T01:30:00Z', null)).folio).toBe('PO20261208-001')
  })

  it('el consecutivo sigue contando dentro del día del negocio', async () => {
    const { folio, tx } = await folioEn('2026-12-09T01:30:00Z', 'America/Mexico_City', 6)
    expect(folio).toBe('PO20261208-007')
    // busca el consecutivo del día del NEGOCIO, no el del servidor
    expect(JSON.stringify(tx.$queryRaw.mock.calls[0])).toContain('^PO20261208-[0-9]+$')
  })

  it('lee la zona del negocio dentro de la transacción y filtra por ese negocio', async () => {
    const { tx } = await folioEn('2026-12-09T18:00:00Z', 'America/Mexico_City')
    expect(tx.venue.findUnique).toHaveBeenCalledWith({ where: { id: 'venue-1' }, select: { timezone: true } })
  })

  it('🔴 si la orden trae su propia hora (el reorden), el folio toma el día de ESA hora aunque el reloj ya cruzó la medianoche', async () => {
    // 23:59:59 del 8 en Tokio (14:59:59Z); el reloj del servidor ya marca 00:00:01 del 9 en Tokio.
    const { folio } = await folioEn('2026-12-08T15:00:01Z', 'Asia/Tokyo', null, '2026-12-08T14:59:59Z')
    expect(folio).toBe('PO20261208-001')
  })
})
