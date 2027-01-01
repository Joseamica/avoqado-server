import { Prisma } from '@prisma/client'
import { getRawMaterials } from '@/services/dashboard/rawMaterial.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rawMaterial: { findMany: jest.fn() },
    rawMaterialMovement: { groupBy: jest.fn(), findFirst: jest.fn(), findMany: jest.fn() },
  },
}))
jest.mock('@/services/dashboard/fifoBatch.service', () => ({ createStockBatch: jest.fn(), deductStockFIFO: jest.fn() }))
jest.mock('@/services/dashboard/notification.service', () => ({ sendLowStockAlertNotification: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

// hz:ca369b5a:D3: el detalle del ingrediente del DASHBOARD lee `lastRestockAt` de este listado y siempre decía «—».
// Ahora es la fecha de la última ENTRADA de mercancía (compra recibida o traslado que llega) del insumo en el venue.

type Mov = { venueId: string; rawMaterialId: string; type: string; quantity: number; createdAt: Date }

/** groupBy de mentira que respeta el `where` que manda el servicio, para probar QUÉ movimientos cuentan. */
function groupByDe(movs: Mov[]) {
  return async ({ where }: any) => {
    const max = new Map<string, Date>()
    for (const m of movs) {
      if (m.venueId !== where.venueId) continue
      if (!where.rawMaterialId.in.includes(m.rawMaterialId)) continue
      if (!where.type.in.includes(m.type)) continue
      if (where.quantity && !(m.quantity > where.quantity.gt)) continue
      const prev = max.get(m.rawMaterialId)
      if (!prev || m.createdAt > prev) max.set(m.rawMaterialId, m.createdAt)
    }
    return [...max].map(([rawMaterialId, createdAt]) => ({ rawMaterialId, _max: { createdAt } }))
  }
}

const insumo = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  venueId: 'v1',
  name: id,
  currentStock: 10,
  reorderPoint: 2,
  lastCountAt: null,
  ...extra,
})
const d = (iso: string) => new Date(iso)

describe('getRawMaterials · lastRestockAt (hz:ca369b5a:D3)', () => {
  beforeEach(() => jest.resetAllMocks())

  it('trae la fecha de la última compra o traslado que entra; un ajuste, conteo, merma o devolución posterior no la cambia', async () => {
    ;(prisma.rawMaterial.findMany as jest.Mock).mockResolvedValue([insumo('harina'), insumo('azucar')])
    ;(prisma.rawMaterialMovement.groupBy as jest.Mock).mockImplementation(
      groupByDe([
        { venueId: 'v1', rawMaterialId: 'harina', type: 'PURCHASE', quantity: 10, createdAt: d('2026-12-01T10:00:00Z') },
        { venueId: 'v1', rawMaterialId: 'harina', type: 'PURCHASE', quantity: 5, createdAt: d('2026-12-03T10:00:00Z') },
        { venueId: 'v1', rawMaterialId: 'harina', type: 'ADJUSTMENT', quantity: 4, createdAt: d('2026-12-04T10:00:00Z') },
        { venueId: 'v1', rawMaterialId: 'harina', type: 'COUNT', quantity: 2, createdAt: d('2026-12-04T11:00:00Z') },
        { venueId: 'v1', rawMaterialId: 'harina', type: 'USAGE', quantity: -1, createdAt: d('2026-12-04T12:00:00Z') },
        { venueId: 'v1', rawMaterialId: 'harina', type: 'RETURN', quantity: -3, createdAt: d('2026-12-04T13:00:00Z') },
        { venueId: 'v1', rawMaterialId: 'azucar', type: 'PURCHASE', quantity: 2, createdAt: d('2026-11-01T10:00:00Z') },
        { venueId: 'v1', rawMaterialId: 'azucar', type: 'TRANSFER_IN', quantity: 1, createdAt: d('2026-11-20T10:00:00Z') },
        { venueId: 'v1', rawMaterialId: 'azucar', type: 'TRANSFER_OUT', quantity: -1, createdAt: d('2026-11-25T10:00:00Z') },
      ]),
    )

    const rows = (await getRawMaterials('v1')) as any[]

    expect(rows.find(r => r.id === 'harina').lastRestockAt).toEqual(d('2026-12-03T10:00:00Z'))
    expect(rows.find(r => r.id === 'azucar').lastRestockAt).toEqual(d('2026-11-20T10:00:00Z'))
  })

  it('sin entradas de mercancía queda en null (la pantalla dice «—»)', async () => {
    ;(prisma.rawMaterial.findMany as jest.Mock).mockResolvedValue([insumo('sal')])
    ;(prisma.rawMaterialMovement.groupBy as jest.Mock).mockImplementation(
      groupByDe([
        { venueId: 'v1', rawMaterialId: 'sal', type: 'ADJUSTMENT', quantity: 5, createdAt: d('2026-12-01T10:00:00Z') },
        // una «compra» que QUITA (ajuste manual con tipo compra y cantidad negativa) no es una entrada
        { venueId: 'v1', rawMaterialId: 'sal', type: 'PURCHASE', quantity: -2, createdAt: d('2026-12-02T10:00:00Z') },
        // la compra de otro venue con el mismo id no cuenta
        { venueId: 'v2', rawMaterialId: 'sal', type: 'PURCHASE', quantity: 2, createdAt: d('2026-12-03T10:00:00Z') },
      ]),
    )

    const [row] = (await getRawMaterials('v1')) as any[]

    expect(row).toHaveProperty('lastRestockAt', null)
  })

  it('hace UNA consulta agrupada acotada a los ids del listado, no una por fila', async () => {
    ;(prisma.rawMaterial.findMany as jest.Mock).mockResolvedValue([insumo('a'), insumo('b'), insumo('c')])
    ;(prisma.rawMaterialMovement.groupBy as jest.Mock).mockResolvedValue([])

    await getRawMaterials('v1')

    expect(prisma.rawMaterialMovement.groupBy).toHaveBeenCalledTimes(1)
    expect(prisma.rawMaterialMovement.findFirst).not.toHaveBeenCalled()
    expect(prisma.rawMaterialMovement.findMany).not.toHaveBeenCalled()
    const args = (prisma.rawMaterialMovement.groupBy as jest.Mock).mock.calls[0][0]
    expect(args.by).toEqual(['rawMaterialId'])
    expect(args._max).toEqual({ createdAt: true })
    expect(args.where).toEqual({
      venueId: 'v1',
      rawMaterialId: { in: ['a', 'b', 'c'] },
      type: { in: ['PURCHASE', 'TRANSFER_IN'] },
      quantity: { gt: 0 },
    })
  })

  it('con el filtro «stock bajo», sólo pregunta por los que quedaron en el listado; sin filas, no consulta', async () => {
    ;(prisma.rawMaterial.findMany as jest.Mock).mockResolvedValue([
      insumo('bajo', { currentStock: new Prisma.Decimal(1), reorderPoint: new Prisma.Decimal(2) }),
      insumo('lleno', { currentStock: new Prisma.Decimal(9), reorderPoint: new Prisma.Decimal(2) }),
    ])
    ;(prisma.rawMaterialMovement.groupBy as jest.Mock).mockResolvedValue([])

    const rows = (await getRawMaterials('v1', { lowStock: true })) as any[]

    expect(rows.map(r => r.id)).toEqual(['bajo'])
    expect((prisma.rawMaterialMovement.groupBy as jest.Mock).mock.calls[0][0].where.rawMaterialId).toEqual({ in: ['bajo'] })

    jest.clearAllMocks()
    ;(prisma.rawMaterial.findMany as jest.Mock).mockResolvedValue([])
    expect(await getRawMaterials('v1')).toEqual([])
    expect(prisma.rawMaterialMovement.groupBy).not.toHaveBeenCalled()
  })

  // Regresión: no se quita ni se renombra nada de lo que ya mandaba el listado (apps viejas y el DASHBOARD lo leen).
  it('conserva los campos de siempre, incluido lastCountAt', async () => {
    const original = insumo('harina', { lastCountAt: d('2026-11-30T10:00:00Z'), _count: { recipeLines: 2 }, lowStockAlerts: [] })
    ;(prisma.rawMaterial.findMany as jest.Mock).mockResolvedValue([original])
    ;(prisma.rawMaterialMovement.groupBy as jest.Mock).mockResolvedValue([])

    const [row] = (await getRawMaterials('v1')) as any[]

    expect(row).toEqual({ ...original, lastRestockAt: null })
  })
})
