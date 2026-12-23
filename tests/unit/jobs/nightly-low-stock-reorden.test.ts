import { prismaMock } from '../../__helpers__/setup'
import { nightlyLowStockJob } from '../../../src/jobs/nightly-low-stock.job'
import { runAutoReorderForVenue } from '../../../src/services/dashboard/autoReorder.service'

jest.mock('@/utils/retry', () => ({
  __esModule: true,
  retry: (fn: () => unknown) => fn(),
  shouldRetryDbConnectionError: jest.fn(),
}))
jest.mock('../../../src/services/dashboard/autoReorder.service', () => ({
  __esModule: true,
  parseAutoReorderConfig: () => ({ enabled: true, dailyCapMxn: null, minUrgency: 'LOW' }),
  runAutoReorderForVenue: jest.fn(),
}))

/**
 * D52 (hz:77bc0e80:D52): el reorden automático de las 22:33 no depende del aviso al personal. Antes, si el aviso no
 * tenía nada que mandar (ya se avisó en las últimas 24 h, ningún insumo con aviso prendido, o nadie a quién avisarle),
 * el job saltaba la sucursal ANTES del reorden y el dueño no recibía su orden justo cuando el faltante seguía.
 * Desde D42 el reorden es lo primero que corre en cada sucursal; esta prueba lo deja fijo.
 */
const venue = { id: 'cvenue0000000000000000001', name: 'Tienda', slug: 'tienda', autoReorderConfig: { enabled: true }, staff: [] }
const insumoBajo = { id: 'crm00000000000000000000001', name: 'Leche', category: null, currentStock: 1, reorderPoint: 5, unit: 'LITER' }

describe('Job nocturno de existencias bajas: el reorden corre aunque no haya aviso que mandar (D52)', () => {
  beforeEach(() => {
    prismaMock.venue.findMany.mockResolvedValue([venue])
    jest
      .mocked(runAutoReorderForVenue)
      .mockReset()
      .mockResolvedValue({ ordersCreated: 0, emailsSent: 0 } as never)
  })

  it('🔴 insumo bajo con aviso de hace menos de 24 h: no se avisa otra vez, pero sí se reordena', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([insumoBajo])
    prismaMock.lowStockAlert.findMany.mockResolvedValue([{ rawMaterialId: insumoBajo.id }])
    await nightlyLowStockJob.runNow(venue.id)
    expect(runAutoReorderForVenue).toHaveBeenCalledWith(venue.id, expect.objectContaining({ enabled: true }), undefined, 'nightly')
  })

  it('ningún insumo con aviso prendido: el reorden igual revisa la sucursal (tiene sus propios criterios)', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([])
    await nightlyLowStockJob.runNow(venue.id)
    expect(runAutoReorderForVenue).toHaveBeenCalledTimes(1)
  })

  it('nadie a quién avisarle: el reorden igual corre', async () => {
    prismaMock.$queryRaw.mockResolvedValueOnce([insumoBajo])
    prismaMock.lowStockAlert.findMany.mockResolvedValue([])
    prismaMock.notificationPreference.findMany.mockResolvedValue([])
    await nightlyLowStockJob.runNow(venue.id)
    expect(runAutoReorderForVenue).toHaveBeenCalledTimes(1)
  })
})
