/** hz:9bf53679:D2 (Codex r1 #2): un panel abierto desde antes todavía enseña «Timbrar recibos»; la ruta contesta claro y no timbra. */
jest.mock('@/services/fiscal/nominaCfdi.service', () => ({ stampPayrollReceipts: jest.fn() }))
jest.mock('@/services/fiscal/nomina.service', () => ({}))

import { stampPayrollController } from '@/controllers/dashboard/nomina.controller'
import { stampPayrollReceipts } from '@/services/fiscal/nominaCfdi.service'

it('timbrar recibos de nómina contesta que todavía no se ofrece y no llama al timbrado', async () => {
  const next = jest.fn()
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  await stampPayrollController({ params: { venueId: 'v1', payrollRunId: 'r1' } } as any, res as any, next)
  expect(stampPayrollReceipts).not.toHaveBeenCalled()
  expect(res.json).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 400, message: expect.stringContaining('contador') }))
})
