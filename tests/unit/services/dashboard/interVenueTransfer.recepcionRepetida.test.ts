/**
 * hz:35560d5d:D1, Codex r5 #1: «¿Son otras?» se revisa con UNA consulta, no una por insumo (un traslado de 100 renglones hacía 100,
 * en serie y con el traslado bloqueado). Lo que pregunta y lo que no (otro insumo, lotes, cantidades que se redondean a 0) lo prueba
 * contra Postgres `tests/integration/inventory/inter-venue-transfer-flow.test.ts`.
 */
import { recepcionRepetida } from '@/services/dashboard/interVenueTransfer.service'

jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: {} }))

const transfer = {
  id: 't1',
  items: [
    { id: 'i1', unit: 'KILOGRAM', destinationRawMaterialId: 'rm1' },
    { id: 'i2', unit: 'BOX', destinationRawMaterialId: 'rm2' },
    { id: 'i3', unit: 'LITER', destinationRawMaterialId: 'rm3' },
  ],
}

function txFalso(filas: Array<{ itemId: string; receivedAt: Date; receivedByStaffId: string }>) {
  return {
    $queryRaw: jest.fn().mockResolvedValue(filas),
    interVenueTransferReceipt: { findMany: jest.fn().mockResolvedValue([]) },
    rawMaterial: { findMany: jest.fn().mockResolvedValue([{ id: 'rm2', name: 'Vasos' }]) },
    staff: { findMany: jest.fn().mockResolvedValue([{ id: 's1', firstName: 'Ana', lastName: 'López' }]) },
  }
}

describe('«¿Son otras?» con una sola consulta (hz:35560d5d:D1, Codex r5 #1)', () => {
  it('tres insumos: una consulta, ninguna búsqueda por insumo', async () => {
    const tx = txFalso([])
    const items = [
      { itemId: 'i1', quantity: 4 },
      { itemId: 'i2', quantity: 2 },
      { itemId: 'i3', quantity: 1.5 },
    ]
    await expect(recepcionRepetida(tx as never, transfer, items as never)).resolves.toBeNull()
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1)
    expect(tx.interVenueTransferReceipt.findMany).not.toHaveBeenCalled()
  })

  it('lo que llega en 0 (o se redondea a 0) no se busca; si todo es 0, ni una consulta', async () => {
    const tx = txFalso([])
    await expect(
      recepcionRepetida(tx as never, transfer, [
        { itemId: 'i1', quantity: 0 },
        { itemId: 'i2', quantity: 0.0004 },
      ] as never),
    ).resolves.toBeNull()
    expect(tx.$queryRaw).not.toHaveBeenCalled()
  })

  it('el mismo insumo dos veces en la captura no pregunta: lo rechaza después el 400 «No se puede repetir un insumo» (Codex r6)', async () => {
    const tx = txFalso([{ itemId: 'i1', receivedAt: new Date(), receivedByStaffId: 's1' }])
    await expect(
      recepcionRepetida(tx as never, transfer, [
        { itemId: 'i1', quantity: 4 },
        { itemId: 'i1', quantity: 4 },
      ] as never),
    ).resolves.toBeNull()
    expect(tx.$queryRaw).not.toHaveBeenCalled()
  })

  it('la fila que devuelve la consulta sale en el 409 con su nombre, cantidad, unidad y quién la recibió', async () => {
    const recibidoEn = new Date('2026-12-11T15:00:00.000Z')
    const tx = txFalso([{ itemId: 'i2', receivedAt: recibidoEn, receivedByStaffId: 's1' }])
    const error = await recepcionRepetida(tx as never, transfer, [
      { itemId: 'i1', quantity: 4 },
      { itemId: 'i2', quantity: 2 },
    ] as never)
    expect(error).toMatchObject({ statusCode: 409, code: 'RECEIVE_LOOKS_REPEATED' })
    expect((error as unknown as { details: unknown }).details).toEqual({
      repetidos: [{ itemId: 'i2', nombre: 'Vasos', cantidad: 2, unidad: 'BOX', recibidoEn: recibidoEn.toISOString(), por: 'Ana López' }],
    })
  })
})
