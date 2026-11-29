/**
 * Guardas de las fichas de barra (isTabSlot): ceden su número a una mesa normal, y no se mueven, renombran, borran ni son
 * destino de una cuenta movida. Abrir una ficha libre (assignTable) no se toca.
 */
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/communication/sockets', () => ({
  __esModule: true,
  default: { getBroadcastingService: jest.fn().mockReturnValue(null) },
}))
const mockLock = jest.fn()
jest.mock('@/services/shared/tableOrderLock', () => ({
  ...jest.requireActual('@/services/shared/tableOrderLock'),
  lockTableOrderScope: (...a: unknown[]) => mockLock(...a),
}))

import { cederNumeroDeFicha, rechazarSiEsFicha } from '@/services/tpv/fichas.service'
import { createTable, deleteTable, moveOrderToTableInTransaction, updateTable, updateTablePosition } from '@/services/tpv/table.tpv.service'

const V = 'v1'
const ficha = { id: 'f3', venueId: V, number: 'Barra 3', status: 'AVAILABLE', isTabSlot: true, currentOrderId: null }
const mesa = { id: 't1', venueId: V, number: '5', status: 'AVAILABLE', isTabSlot: false, currentOrderId: null }

/** findFirst según la consulta: la búsqueda de la ficha por número, la de la mesa por id, y la de un número repetido. */
function mesas({ fichaViva = false }: { fichaViva?: boolean } = {}) {
  prismaMock.table.findFirst.mockImplementation((async (args: any) => {
    const w = args.where
    if (w.isTabSlot === true) return w.number === 'Barra 3' ? ficha : null
    if (w.id && typeof w.id === 'string') return w.id === 'f3' ? ficha : w.id === 't1' ? mesa : null
    return null // número repetido entre mesas normales: no hay
  }) as any)
  prismaMock.order.count.mockResolvedValue(fichaViva ? 1 : 0)
  prismaMock.table.findMany.mockResolvedValue([{ number: 'Barra 1' }, { number: 'Barra 2' }, { number: 'Barra 3' }] as any)
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$queryRaw.mockResolvedValue([])
  prismaMock.venue.findUnique.mockResolvedValue({ id: V } as any)
  prismaMock.table.create.mockImplementation((async (a: any) => ({ id: 'nueva', ...a.data, area: null })) as any)
  prismaMock.table.update.mockImplementation((async (a: any) => ({ ...mesa, ...a.data, area: null, currentOrder: null })) as any)
})

describe('cederNumeroDeFicha', () => {
  it('un número que no es «Barra …» no toca el candado ni busca fichas', async () => {
    await cederNumeroDeFicha(prismaMock, V, '12')
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.table.findFirst).not.toHaveBeenCalled()
  })

  it('ficha libre: cede el número y salta los que el llamador va a usar', async () => {
    mesas()
    await cederNumeroDeFicha(prismaMock, V, 'Barra 3', new Set(['Barra 3', 'Barra 4']))
    expect(prismaMock.table.update).toHaveBeenCalledWith({ where: { id: 'f3' }, data: { number: 'Barra 5' } })
  })

  it('ficha con cuenta viva: 400 «Ese nombre lo usa una cuenta abierta de barra»', async () => {
    mesas({ fichaViva: true })
    await expect(cederNumeroDeFicha(prismaMock, V, 'Barra 3')).rejects.toMatchObject({
      statusCode: 400,
      code: 'TAB_SLOT_NUMBER_IN_USE',
      message: 'Ese nombre lo usa una cuenta abierta de barra',
    })
  })
})

describe('rechazarSiEsFicha', () => {
  it('400 en una ficha; nada en una mesa normal ni sin mesa', async () => {
    mesas()
    await expect(rechazarSiEsFicha(prismaMock, V, 'f3', 'no')).rejects.toMatchObject({ statusCode: 400, code: 'TAB_SLOT_NOT_ALLOWED' })
    await expect(rechazarSiEsFicha(prismaMock, V, 't1', 'no')).resolves.toBeUndefined()
    await expect(rechazarSiEsFicha(prismaMock, V, null, 'no')).resolves.toBeUndefined()
  })
})

describe('TPV · alta y renombre de mesas con el número de una ficha', () => {
  it('createTable «Barra 3» con la ficha libre: la ficha cede y la mesa se crea con ese número', async () => {
    mesas()
    await createTable(V, { number: 'Barra 3', capacity: 4, shape: 'SQUARE' })
    expect(prismaMock.table.update).toHaveBeenCalledWith({ where: { id: 'f3' }, data: { number: 'Barra 4' } })
    expect(prismaMock.table.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ number: 'Barra 3' }) }))
    expect(prismaMock.table.update.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.table.create.mock.invocationCallOrder[0])
  })

  it('createTable «Barra 3» con la ficha ocupada: 400 y no se crea nada', async () => {
    mesas({ fichaViva: true })
    await expect(createTable(V, { number: 'Barra 3', capacity: 4, shape: 'SQUARE' })).rejects.toMatchObject({
      statusCode: 400,
      code: 'TAB_SLOT_NUMBER_IN_USE',
    })
    expect(prismaMock.table.create).not.toHaveBeenCalled()
  })

  it('updateTable renombra una mesa a «Barra 3» ocupada: 400 sin escribir', async () => {
    mesas({ fichaViva: true })
    await expect(updateTable(V, 't1', { number: 'Barra 3' })).rejects.toMatchObject({ statusCode: 400, code: 'TAB_SLOT_NUMBER_IN_USE' })
    expect(prismaMock.table.update).not.toHaveBeenCalled()
  })

  it('updateTable renombra una mesa a «Barra 3» libre: la ficha cede y la mesa se renombra', async () => {
    mesas()
    await updateTable(V, 't1', { number: 'Barra 3' })
    expect(prismaMock.table.update).toHaveBeenNthCalledWith(1, { where: { id: 'f3' }, data: { number: 'Barra 4' } })
    expect(prismaMock.table.update).toHaveBeenNthCalledWith(2, expect.objectContaining({ where: { id: 't1' } }))
  })
})

describe('TPV · una ficha no se acomoda, edita, borra ni recibe una cuenta movida', () => {
  it('updateTablePosition ⇒ 400', async () => {
    mesas()
    await expect(updateTablePosition(V, 'f3', 0.5, 0.5)).rejects.toMatchObject({ statusCode: 400, code: 'TAB_SLOT_NOT_ALLOWED' })
    expect(prismaMock.table.update).not.toHaveBeenCalled()
  })

  it('updateTable (área, capacidad…) ⇒ 400', async () => {
    mesas()
    await expect(updateTable(V, 'f3', { capacity: 4 })).rejects.toMatchObject({ statusCode: 400, code: 'TAB_SLOT_NOT_ALLOWED' })
    expect(prismaMock.table.update).not.toHaveBeenCalled()
  })

  it('deleteTable ⇒ 400', async () => {
    mesas()
    mockLock.mockResolvedValue({ venueId: V, tables: [ficha], orders: [] })
    await expect(deleteTable(V, 'f3')).rejects.toMatchObject({ statusCode: 400, code: 'TAB_SLOT_NOT_ALLOWED' })
    expect(prismaMock.table.update).not.toHaveBeenCalled()
  })

  it('mover una cuenta A una ficha ⇒ 400, antes de tomar candados', async () => {
    mesas()
    await expect(moveOrderToTableInTransaction(prismaMock, V, 'o1', 'f3')).rejects.toMatchObject({
      statusCode: 400,
      code: 'TAB_SLOT_NOT_ALLOWED',
    })
    expect(mockLock).not.toHaveBeenCalled()
  })

  it('una mesa normal se sigue acomodando', async () => {
    mesas()
    await updateTablePosition(V, 't1', 0.2, 0.3)
    expect(prismaMock.table.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 't1' } }))
  })
})
