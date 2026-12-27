/** hz:736a17d8:D1 (Codex del código r2 #2): un cobro con tarjeta confirmado llega a la caja CON su ticket, por cualquiera de los dos caminos. */
import type { Request, Response } from 'express'

import { getTerminalPaymentStatus, sendTerminalPayment } from '@/controllers/mobile/terminal-payment.mobile.controller'
import { getReceiptForPayment } from '@/services/shared/receiptForPayment.service'
import { terminalPaymentService } from '@/services/terminal-payment.service'

jest.mock('@/services/terminal-payment.service', () => ({
  terminalPaymentService: { sendPaymentToTerminal: jest.fn(), getPaymentStatus: jest.fn() },
}))
jest.mock('@/communication/sockets/terminal-registry', () => ({ terminalRegistry: { getTerminal: jest.fn() } }))
jest.mock('@/utils/staff-venue.util', () => ({ validateStaffVenue: jest.fn().mockResolvedValue('staff-1') }))
jest.mock('@/services/shared/receiptForPayment.service', () => ({ getReceiptForPayment: jest.fn() }))

const cobro = terminalPaymentService.sendPaymentToTerminal as jest.Mock
const estado = terminalPaymentService.getPaymentStatus as jest.Mock
const ticket = getReceiptForPayment as jest.Mock

async function pide(controlador: (req: Request, res: Response) => Promise<unknown>) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn(), locals: {} } as unknown as Response
  await controlador(
    {
      params: { venueId: 'v1', requestId: 'r1' },
      body: { terminalId: 't1', amountCents: 5000 },
      headers: {},
      authContext: { userId: 'staff-1' },
    } as unknown as Request,
    res,
  )
  return { http: (res.status as jest.Mock).mock.calls[0][0], body: (res.json as jest.Mock).mock.calls[0][0] }
}

describe('el ticket de un cobro con terminal', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ticket.mockResolvedValue({ accessKey: 'tk', receiptUrl: 'https://panel/receipts/public/tk', autofacturaAvailable: false })
  })

  it('el cobro que contesta sin ticket (lo resolvió el servidor antes que la terminal) sale con el suyo', async () => {
    cobro.mockResolvedValue({ requestId: 'r1', status: 'success', paymentId: 'p1' })
    const { body } = await pide(sendTerminalPayment)
    expect(ticket).toHaveBeenCalledWith('v1', 'p1')
    expect(body.receipt).toEqual({ receiptAccessKey: 'tk', receiptUrl: 'https://panel/receipts/public/tk' })
  })

  it('el que ya trae su ticket no se vuelve a pedir', async () => {
    cobro.mockResolvedValue({ requestId: 'r1', status: 'success', paymentId: 'p1', receipt: { receiptAccessKey: 'de-la-terminal' } })
    const { body } = await pide(sendTerminalPayment)
    expect(ticket).not.toHaveBeenCalled()
    expect(body.receipt.receiptAccessKey).toBe('de-la-terminal')
  })

  it('al consultar un cobro confirmado viene la llave de su ticket', async () => {
    estado.mockResolvedValue({ status: 'COMPLETED', outcome: 'CHARGED', paymentId: 'p1' })
    expect((await pide(getTerminalPaymentStatus)).body.receiptAccessKey).toBe('tk')
  })

  it('un cobro que no se hizo no pide ticket', async () => {
    cobro.mockResolvedValue({ requestId: 'r1', status: 'failed' })
    estado.mockResolvedValue({ status: 'FAILED', outcome: 'NOT_CHARGED', paymentId: null })
    await pide(sendTerminalPayment)
    await pide(getTerminalPaymentStatus)
    expect(ticket).not.toHaveBeenCalled()
  })

  it('si el ticket no se puede leer, el cobro se contesta igual', async () => {
    ticket.mockRejectedValue(new Error('base ocupada'))
    cobro.mockResolvedValue({ requestId: 'r1', status: 'success', paymentId: 'p1' })
    estado.mockResolvedValue({ status: 'COMPLETED', outcome: 'CHARGED', paymentId: 'p1' })
    expect(await pide(sendTerminalPayment)).toMatchObject({ http: 200, body: { success: true, paymentId: 'p1' } })
    expect(await pide(getTerminalPaymentStatus)).toMatchObject({ http: 200, body: { outcome: 'CHARGED', receiptAccessKey: null } })
  })
})
