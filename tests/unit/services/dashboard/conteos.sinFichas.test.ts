/**
 * Las fichas de barra (isTabSlot) no son mesas: fuera del rendimiento por mesa, del filtro de mesas de Órdenes y del conteo de mesas
 * del asistente. SoftRestaurant nunca toma una ficha como su mesa: si su número es de una ficha libre, la ficha cede.
 */
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/pos-sync/exclusionIva', () => ({
  ...jest.requireActual('@/services/pos-sync/exclusionIva'),
  conIvaApagado: (_v: string, escribir: (tx: unknown) => unknown) => escribir(require('@tests/__helpers__/setup').prismaMock),
}))

import { getExtendedMetrics } from '@/services/dashboard/generalStats.dashboard.service'
import { getOrderFilterOptions } from '@/services/dashboard/orderSummary.dashboard.service'
import assistant from '@/services/dashboard/assistant.dashboard.service'
import { getOrCreatePosTable } from '@/services/pos-sync/posSyncTable.service'

const sqlDe = (c: any[]) => (Array.isArray(c[0]) ? c[0].join('?') : String(c[0]?.strings?.join('?') ?? ''))

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$queryRaw.mockResolvedValue([])
})

it('generalStats · rendimiento por mesa sin fichas (mismo contrato, sin fila nueva)', async () => {
  prismaMock.venue.findUnique.mockResolvedValue({ id: 'v1' } as any)
  await getExtendedMetrics('v1', 'table-performance')
  const sql = prismaMock.$queryRaw.mock.calls.map(sqlDe).find((s: string) => s.includes('JOIN "Table" t'))
  expect(sql).toMatch(/JOIN "Table" t ON t\."id" = o\."tableId" AND t\."isTabSlot" = false/)
})

it('Órdenes · las opciones de mesa del filtro no traen fichas', async () => {
  prismaMock.$queryRaw.mockResolvedValue([{ statuses: [], types: [], fast: false, tableIds: ['t1', 'f1'], staffIds: [] }])
  prismaMock.table.findMany.mockResolvedValue([])
  await getOrderFilterOptions('v1')
  expect(prismaMock.table.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['t1', 'f1'] }, isTabSlot: false } }))
})

it('asistente · el resumen no cuenta fichas como mesas ni sus cuentas como mesas ocupadas', async () => {
  prismaMock.order.aggregate.mockResolvedValue({ _sum: { total: 0 }, _count: { id: 0 } } as any)
  prismaMock.table.aggregate.mockResolvedValue({ _count: { id: 0 } } as any)
  prismaMock.order.count.mockResolvedValue(0)
  // El resumen sigue con otros modelos que aquí no importan: basta con las consultas de mesas.
  await (assistant as any).getGeneralSummary('v1').catch(() => null)
  expect(prismaMock.table.aggregate).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ isTabSlot: false }) }))
  const conMesa = prismaMock.order.count.mock.calls.find((c: any) => c[0]?.where?.tableId)
  expect(conMesa?.[0].where).toMatchObject({ table: { is: { isTabSlot: false } } })
})

describe('SoftRestaurant · getOrCreatePosTable', () => {
  beforeEach(() => {
    prismaMock.table.upsert.mockResolvedValue({ id: 'nueva' } as any)
    prismaMock.table.findMany.mockResolvedValue([{ number: 'Barra 1' }] as any)
    prismaMock.order.count.mockResolvedValue(0)
  })

  it('un número que es de una ficha libre: la ficha cede antes del upsert (nunca devuelve la ficha)', async () => {
    prismaMock.table.findFirst.mockResolvedValue({ id: 'f1', status: 'AVAILABLE' } as any)
    const id = await getOrCreatePosTable({ externalId: 'Barra 1' } as any, 'v1')
    expect(prismaMock.table.update).toHaveBeenCalledWith({ where: { id: 'f1' }, data: { number: 'Barra 2' } })
    expect(prismaMock.table.update.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.table.upsert.mock.invocationCallOrder[0])
    expect(id).toBe('nueva')
  })

  it('un número que es de una ficha con cuenta viva: 400, sin upsert', async () => {
    prismaMock.table.findFirst.mockResolvedValue({ id: 'f1', status: 'OCCUPIED' } as any)
    prismaMock.order.count.mockResolvedValue(1)
    await expect(getOrCreatePosTable({ externalId: 'Barra 1' } as any, 'v1')).rejects.toMatchObject({
      statusCode: 400,
      code: 'TAB_SLOT_NUMBER_IN_USE',
    })
    expect(prismaMock.table.upsert).not.toHaveBeenCalled()
  })
})
