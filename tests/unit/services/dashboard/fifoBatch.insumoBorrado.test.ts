/**
 * hz:e178c47d:D1 (Codex r1 #1): toda compra que entra a un insumo pasa por `crearLoteEnTx` («Recibir todo» viejo, el asistente).
 * Si el insumo se borró, una compra no entra: el saldo y su costo quedarían en un insumo que ya no se ve. Se revisa con el insumo
 * bloqueado, así que un borrado en curso ya terminó o espera. Lo que no es compra (conteo, producción, regreso) no cambia.
 */
import { Decimal } from '@prisma/client/runtime/library'

import { crearLoteEnTx } from '@/services/dashboard/fifoBatch.service'

jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { $transaction: jest.fn() } }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))

const insumo = { id: 'rm1', venueId: 'v1', name: 'Leche', unit: 'LITER', currentStock: new Decimal(0), costPerUnit: new Decimal(20) }

function armarTx(borradoBajoCandado: boolean) {
  return {
    // La primera lectura (sin candado) lo ve vivo; la relectura bajo candado ve el borrado que acaba de confirmarse.
    rawMaterial: {
      findFirst: jest
        .fn()
        .mockResolvedValueOnce({ ...insumo, deletedAt: null })
        .mockResolvedValue({ ...insumo, deletedAt: borradoBajoCandado ? new Date() : null }),
    },
    stockBatch: {
      findFirst: jest.fn().mockResolvedValue(null),
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'lote', batchNumber: 'B-1', ...data })),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ currentStock: new Decimal(0) }]),
  }
}
const entrada = { quantity: 5, unit: 'LITER' as any, costPerUnit: 20, receivedDate: new Date(), prendido: false }

describe('crearLoteEnTx · compra a un insumo borrado', () => {
  it('una compra a un insumo que se borró (visto bajo el candado) se rechaza con 409 y no crea lote', async () => {
    const tx = armarTx(true)

    await expect(crearLoteEnTx('v1', 'rm1', { ...entrada, purchaseOrderItemId: 'poi1' }, tx as any)).rejects.toMatchObject({
      statusCode: 409,
      message: 'No se puede recibir: «Leche» se borró del inventario. Márcalo «No se tramitará» o quítalo de la orden.',
    })
    expect(tx.stockBatch.create).not.toHaveBeenCalled()
  })

  it('una compra a un insumo vivo entra como siempre', async () => {
    const tx = armarTx(false)

    await crearLoteEnTx('v1', 'rm1', { ...entrada, purchaseOrderItemId: 'poi1' }, tx as any)

    expect(tx.stockBatch.create).toHaveBeenCalledTimes(1)
  })

  it('lo que no es compra (sin renglón de orden) no cambia: ni relee ni rechaza', async () => {
    const tx = armarTx(true)

    await crearLoteEnTx('v1', 'rm1', entrada, tx as any)

    expect(tx.stockBatch.create).toHaveBeenCalledTimes(1)
    expect(tx.rawMaterial.findFirst).toHaveBeenCalledTimes(1)
  })
})
