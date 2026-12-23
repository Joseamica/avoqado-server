import { deleteRawMaterial } from '@/services/dashboard/rawMaterial.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { rawMaterial: { findFirst: jest.fn(), update: jest.fn() }, $transaction: jest.fn(), $queryRaw: jest.fn() },
}))
// El borrado corre en una transacción sobre el mismo cliente simulado: así las pruebas ven el candado, la consulta y la escritura.
const enTransaccion = () => (prisma.$transaction as jest.Mock).mockImplementation((fn: any) => fn(prisma))
jest.mock('@/services/dashboard/fifoBatch.service', () => ({ createStockBatch: jest.fn(), deductStockFIFO: jest.fn() }))
jest.mock('@/services/dashboard/notification.service', () => ({ sendLowStockAlertNotification: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/services/dashboard/purchaseOrderOnOrder.service', () => ({ pedidoEnOrdenesAbiertas: jest.fn() }))
import { pedidoEnOrdenesAbiertas } from '@/services/dashboard/purchaseOrderOnOrder.service'

// hz:fadcb147:D40 (Codex r3 #3): la guía manda a borrar el insumo viejo tras reemplazarlo. Si un extra activo lo sigue
// usando, borrarlo lo esconde y la venta del extra seguiría descontándolo: se niega, como con las recetas.
describe('deleteRawMaterial · un insumo que usa un extra no se borra', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    enTransaccion()
    ;(pedidoEnOrdenesAbiertas as jest.Mock).mockResolvedValue([])
  })

  const insumo = (modifiers: { name: string }[]) => ({ id: 'rm1', venueId: 'v1', name: 'Leche', recipeLines: [], modifiers })

  it('con un extra activo, se niega y dice cuál', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo([{ name: 'Leche adicional' }]))

    await expect(deleteRawMaterial('v1', 'rm1', 's1')).rejects.toMatchObject({
      statusCode: 400,
      message: 'No se puede borrar «Leche»: lo usa el extra «Leche adicional». Quítalo de ese extra primero.',
    })
    expect(prisma.rawMaterial.update).not.toHaveBeenCalled()
    const { include } = (prisma.rawMaterial.findFirst as jest.Mock).mock.calls[0][0]
    expect(include.modifiers).toEqual({ where: { active: true }, select: { name: true } })
  })

  it('sin recetas ni extras activos, se borra como antes', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo([]))
    ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue({})

    await deleteRawMaterial('v1', 'rm1', 's1')

    expect(prisma.rawMaterial.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'rm1' }, data: expect.objectContaining({ active: false, deletedBy: 's1' }) }),
    )
  })
})

// hz:e178c47d:D1: borrar un insumo que viene en camino escondía la mercancía al recibirla. Se niega y dice qué orden lo trae.
describe('deleteRawMaterial · un insumo con una compra en camino no se borra', () => {
  beforeEach(() => {
    jest.resetAllMocks()
    enTransaccion()
  })

  const insumo = { id: 'rm1', venueId: 'v1', name: 'Leche', recipeLines: [], modifiers: [] }

  it('con una orden abierta que lo trae, se niega y dice el folio y su estado', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo)
    ;(pedidoEnOrdenesAbiertas as jest.Mock).mockResolvedValue([
      { rawMaterialId: 'rm1', productId: null, totalDeOrdenes: 1, ordenes: [{ id: 'po1', orderNumber: 'OC-12', status: 'SENT' }] },
    ])

    await expect(deleteRawMaterial('v1', 'rm1', 's1')).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('No se puede borrar «Leche»: viene en la orden OC-12'),
    })
    expect(pedidoEnOrdenesAbiertas).toHaveBeenCalledWith('v1', { rawMaterialIds: ['rm1'] }, prisma)
    expect(prisma.rawMaterial.update).not.toHaveBeenCalled()
  })

  it('con varias órdenes, dice cuántas', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo)
    ;(pedidoEnOrdenesAbiertas as jest.Mock).mockResolvedValue([
      {
        rawMaterialId: 'rm1',
        productId: null,
        totalDeOrdenes: 4,
        ordenes: [
          { id: 'po1', orderNumber: 'OC-12', status: 'SENT' },
          { id: 'po2', orderNumber: 'OC-13', status: 'DRAFT' },
          { id: 'po3', orderNumber: 'OC-14', status: 'APPROVED' },
        ],
      },
    ])

    await expect(deleteRawMaterial('v1', 'rm1', 's1')).rejects.toMatchObject({
      message: expect.stringContaining('viene en 4 órdenes abiertas (OC-12, OC-13, OC-14 y 1 más)'),
    })
    expect(prisma.rawMaterial.update).not.toHaveBeenCalled()
  })

  it('el aviso nombra el botón que sí existe en el panel («No se tramitará»)', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo)
    ;(pedidoEnOrdenesAbiertas as jest.Mock).mockResolvedValue([
      { rawMaterialId: 'rm1', productId: null, totalDeOrdenes: 1, ordenes: [{ id: 'po1', orderNumber: 'OC-12', status: 'SENT' }] },
    ])

    await expect(deleteRawMaterial('v1', 'rm1', 's1')).rejects.toMatchObject({
      message: expect.stringContaining('márcalo «No se tramitará» o quítalo de la orden'),
    })
  })

  // Codex r1 #6: una orden con el insumo en dos unidades da dos filas con el mismo folio; el aviso no lo repite y el «y N más»
  // cuenta ÓRDENES, no renglones.
  it('con el mismo insumo en dos renglones de una orden, no repite el folio ni esconde la cuarta orden', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo)
    ;(pedidoEnOrdenesAbiertas as jest.Mock).mockResolvedValue([
      {
        rawMaterialId: 'rm1',
        productId: null,
        totalDeOrdenes: 4,
        ordenes: [
          { id: 'po1', orderNumber: 'OC-12', status: 'SENT' },
          { id: 'po1', orderNumber: 'OC-12', status: 'SENT' },
          { id: 'po2', orderNumber: 'OC-13', status: 'DRAFT' },
          { id: 'po3', orderNumber: 'OC-14', status: 'APPROVED' },
        ],
      },
    ])

    await expect(deleteRawMaterial('v1', 'rm1', 's1')).rejects.toMatchObject({
      message: expect.stringContaining('viene en 4 órdenes abiertas (OC-12, OC-13, OC-14 y 1 más)'),
    })
  })

  // Codex r1 #2: el borrado y una recepción a la vez. El insumo se bloquea ANTES de mirar las compras y la escritura va en la misma
  // transacción: una recepción que ganó ya se ve en la consulta; una que llega después espera y ve el borrado (409).
  it('bloquea el insumo antes de consultar las compras y borra en la misma transacción', async () => {
    ;(prisma.rawMaterial.findFirst as jest.Mock).mockResolvedValue(insumo)
    ;(pedidoEnOrdenesAbiertas as jest.Mock).mockResolvedValue([])
    ;(prisma.rawMaterial.update as jest.Mock).mockResolvedValue({})
    const orden: string[] = []
    ;(prisma.$queryRaw as jest.Mock).mockImplementation(async () => {
      orden.push('candado')
      return [{ id: 'rm1' }]
    })
    ;(pedidoEnOrdenesAbiertas as jest.Mock).mockImplementation(async () => {
      orden.push('compras')
      return []
    })
    ;(prisma.rawMaterial.update as jest.Mock).mockImplementation(async () => {
      orden.push('borrar')
      return {}
    })

    await deleteRawMaterial('v1', 'rm1', 's1')

    expect(orden).toEqual(['candado', 'compras', 'borrar'])
    const textos = (prisma.$queryRaw as jest.Mock).mock.calls[0][0] as string[]
    expect(textos.join('?')).toMatch(/FROM "RawMaterial"[\s\S]*FOR UPDATE/)
  })
})
