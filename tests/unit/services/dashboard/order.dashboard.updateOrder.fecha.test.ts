/**
 * Corregir la fecha de una venta desde el panel (hz:15ec4b14:D2, Codex r7 #3 y #7): nunca a futuro, porque el archivo exportado corta en
 * «ahora» y la venta salía en la lista pero no en el archivo; y las demás pantallas abiertas se enteran, porque cambia de lugar.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { updateOrder } from '@/services/dashboard/order.dashboard.service'
import { avisarQueCambioLaCuenta } from '@/services/shared/avisoDeCuentaCambiada'

jest.mock('@/services/shared/avisoDeCuentaCambiada', () => ({ avisarQueCambioLaCuenta: jest.fn() }))

const venta = { id: 'o1', venueId: 'v1', status: 'COMPLETED', paymentStatus: 'PAID', createdAt: new Date('2026-10-01T18:30:20Z') }
const editar = (createdAt: string) => updateOrder('v1', 'o1', { createdAt } as any)

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.$queryRaw.mockResolvedValue([{ id: 'o1' }])
  prismaMock.order.findFirst.mockResolvedValue(venta as any)
  prismaMock.order.update.mockImplementation(async (args: any) => ({ ...venta, ...args.data, items: [] }))
})

it('a futuro se rechaza en llano y no guarda nada', async () => {
  await expect(editar(new Date(Date.now() + 3_600_000).toISOString())).rejects.toMatchObject({
    statusCode: 400,
    message: 'La fecha de la venta no puede ser futura.',
  })
  expect(prismaMock.order.update).not.toHaveBeenCalled()
  expect(avisarQueCambioLaCuenta).not.toHaveBeenCalled()
})

it('a una fecha pasada se guarda, y se avisa a las pantallas abiertas de esa sucursal', async () => {
  await editar('2026-09-30T18:30:00.000Z')
  expect(prismaMock.order.update.mock.calls[0][0].data).toMatchObject({ createdAt: new Date('2026-09-30T18:30:00.000Z') })
  expect(avisarQueCambioLaCuenta).toHaveBeenCalledTimes(1)
  expect(avisarQueCambioLaCuenta).toHaveBeenCalledWith('v1', 'o1')
})
