/**
 * Planes libres C2: la liga del correo llama a approveSpei como hoy. Un pedido CON_DEPOSITO lo frena la base (SPEI_SIN_DEPOSITO) y la
 * liga contesta 409 APRUEBA_CON_CLAVE con dónde revisarlo; lo demás sale como develop (regresión).
 */
const mockApprove = jest.fn()
jest.mock('@/services/dashboard/terminalOrder/terminalOrder.service', () => ({
  approveSpei: (...a: unknown[]) => mockApprove(...a),
  assignSerials: jest.fn(),
  rejectSpei: jest.fn(),
}))
jest.mock('@/services/dashboard/terminalOrder/token.service', () => ({
  verifyApprovalToken: () => ({ orderId: 'ord_1', action: 'approve' }),
  verifySerialAssignmentToken: jest.fn(),
}))

import { approveOrderHandler } from '@/controllers/public/tpvOrder.public.controller'

function respuesta() {
  const res: any = {}
  res.status = jest.fn(() => res)
  res.json = jest.fn(() => res)
  return res
}
const req: any = { params: { id: 'ord_1' }, query: { token: 'T1' } }

describe('approveOrderHandler (la liga del correo)', () => {
  beforeEach(() => mockApprove.mockReset())

  it('un pedido CON_DEPOSITO (la base responde SPEI_SIN_DEPOSITO) → 409 APRUEBA_CON_CLAVE con revisarEn', async () => {
    mockApprove.mockRejectedValue(
      new Error(
        'Invalid `prisma.terminalOrder.update()` invocation: SPEI_SIN_DEPOSITO: el pedido ord_1 se aprueba con los datos de su depósito',
      ),
    )
    const res = respuesta()
    await approveOrderHandler(req, res, jest.fn())
    expect(mockApprove).toHaveBeenCalledWith({ orderId: 'ord_1', approvedBy: 'magic-link', token: 'T1' })
    expect(res.status).toHaveBeenCalledWith(409)
    expect(res.json).toHaveBeenCalledWith({
      success: false,
      code: 'APRUEBA_CON_CLAVE',
      error: 'Apruébalo en el SUPERADMIN con los datos del depósito',
      revisarEn: expect.stringMatching(/\/tpv-orders\/ord_1$/),
    })
  })

  it('(regresión) otro error sale 400 con su texto, como develop', async () => {
    mockApprove.mockRejectedValue(new Error('Esta liga ya no es la vigente: usa la del correo más reciente'))
    const res = respuesta()
    await approveOrderHandler(req, res, jest.fn())
    expect(res.status).toHaveBeenCalledWith(400)
    expect(res.json).toHaveBeenCalledWith({ success: false, error: 'Esta liga ya no es la vigente: usa la del correo más reciente' })
  })

  it('(regresión) aprobado: 200 con el número del pedido', async () => {
    mockApprove.mockResolvedValue({ id: 'ord_1', orderNumber: 'AVO-0001' })
    const res = respuesta()
    await approveOrderHandler(req, res, jest.fn())
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { orderId: 'ord_1', orderNumber: 'AVO-0001' } })
  })
})
