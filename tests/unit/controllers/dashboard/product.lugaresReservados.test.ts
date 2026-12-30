/** hz:3558a552:D6 · Quien edita el menú sin permiso de ver reservas se entera de cuántas son, no de quién, por las dos entradas que guardan. */
import { editProductWithInventory } from '@/controllers/dashboard/inventory/productWizard.controller'
import { updateProductHandler } from '@/controllers/dashboard/product.dashboard.controller'
import { ConflictError } from '@/errors/AppError'
import { getUserAccess, hasPermission } from '@/services/access/access.service'
import { updateProduct } from '@/services/dashboard/product.dashboard.service'
import * as wizard from '@/services/dashboard/productWizard.service'

jest.mock('@/services/dashboard/product.dashboard.service')
jest.mock('@/services/dashboard/productWizard.service')
jest.mock('@/services/access/access.service')

const details = { total: 1, huella: 'h', reservas: [{ id: 'r1', nombre: 'Ana López', lugares: ['4'] }] }

beforeEach(() => {
  const aviso = new ConflictError('Hay 1 reserva próxima', 'LUGARES_RESERVADOS', details)
  jest.mocked(updateProduct).mockRejectedValue(aviso)
  jest.mocked(wizard.editProductWithInventory).mockRejectedValue(aviso)
  jest.mocked(getUserAccess).mockResolvedValue({} as any)
})

describe.each([
  ['el producto', updateProductHandler],
  ['el producto con su inventario', editProductWithInventory],
])('guardar %s', (_, handler) => {
  const guardar = async () => {
    const next = jest.fn()
    await handler({ params: { venueId: 'v1', productId: 'p1' }, body: {}, authContext: { userId: 's1' } } as any, {} as any, next)
    return next.mock.calls[0][0]
  }

  it.each([
    [true, details.reservas],
    [false, []],
  ])('con permiso de ver reservas = %s', async (puede, reservas) => {
    jest.mocked(hasPermission).mockReturnValue(puede)
    expect(await guardar()).toMatchObject({ statusCode: 409, code: 'LUGARES_RESERVADOS', details: { total: 1, huella: 'h', reservas } })
    expect(hasPermission).toHaveBeenCalledWith(expect.anything(), 'reservations:read')
  })

  it('si no se puede saber su permiso, no se dice de quién', async () => {
    jest.mocked(getUserAccess).mockRejectedValue(new Error('sin base'))
    expect((await guardar()).details.reservas).toEqual([])
  })
})
