/**
 * hz:9ec1f8a5:D4 (Codex r1 #6): el rechazo del KYC por sesión de aparato llega al cliente con su código, no sólo el texto.
 */
jest.mock('@/services/dashboard/venueKyc.service', () => ({
  uploadSingleKycDocument: jest.fn(),
  submitKycForReview: jest.fn(),
  resubmitKycDocuments: jest.fn(),
}))

import * as servicio from '@/services/dashboard/venueKyc.service'
import { resubmitKycDocuments, submitKycForReview, uploadSingleKycDocument } from '@/controllers/dashboard/venueKyc.controller'
import { ForbiddenError } from '@/errors/AppError'

const rechazo = new ForbiddenError('Esto sólo se puede hacer desde el panel de Avoqado, no desde un aparato', 'PANEL_SESSION_REQUIRED')

function respuesta() {
  const res: { status: jest.Mock; json: jest.Mock } = { status: jest.fn(), json: jest.fn() }
  res.status.mockReturnValue(res)
  return res
}

const req = {
  params: { venueId: 'v-1', documentKey: 'ineUrl' },
  authContext: { userId: 'u', role: 'OWNER', origen: 'POS' },
  file: {},
  files: { ineUrl: [{}] },
}

it.each([
  ['subir', uploadSingleKycDocument, servicio.uploadSingleKycDocument],
  ['enviar', submitKycForReview, servicio.submitKycForReview],
  ['reenviar', resubmitKycDocuments, servicio.resubmitKycDocuments],
] as const)('%s: 403 con code PANEL_SESSION_REQUIRED', async (_n, controlador, fn) => {
  ;(fn as jest.Mock).mockRejectedValue(rechazo)
  const res = respuesta()
  await controlador(req as never, res as never)
  expect(res.status).toHaveBeenCalledWith(403)
  expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false, code: 'PANEL_SESSION_REQUIRED' }))
})
