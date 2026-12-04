/**
 * `POST /cash-drawer/close` con llave (hz:de3ca3e4:D1): el controlador pasa `localId` al servicio y, cuando el servicio dice que la
 * caja ya la cerró OTRO, contesta 409 `{ code: 'CAJA_YA_CERRADA', corte }` con el corte AL MISMO NIVEL que `code` (contrato con el POS).
 * Los demás errores siguen yendo a `next` como siempre.
 */
import type { NextFunction, Request, Response } from 'express'

import { closeSession } from '@/controllers/mobile/cash-drawer.mobile.controller'
import { ConflictError, NotFoundError } from '@/errors/AppError'
import * as cashDrawerService from '@/services/mobile/cash-drawer.mobile.service'

jest.mock('@/services/mobile/cash-drawer.mobile.service', () => ({ closeSession: jest.fn() }))

const closeMock = cashDrawerService.closeSession as jest.MockedFunction<typeof cashDrawerService.closeSession>

function buildRes() {
  const res = {} as Response & { statusCode?: number; payload?: unknown }
  res.status = jest.fn().mockImplementation((code: number) => {
    res.statusCode = code
    return res
  }) as unknown as Response['status']
  res.json = jest.fn().mockImplementation((body: unknown) => {
    res.payload = body
    return res
  }) as unknown as Response['json']
  return res
}
const req = (body: Record<string, unknown>) => ({ params: { venueId: 'v-1' }, body, authContext: { userId: 's-1' } }) as unknown as Request

const CORTE = {
  sessionId: 'cds-1',
  closedAt: '2026-12-04T20:00:00.000Z',
  actualAmount: 480,
  expectedAmount: 500,
  closedByName: 'Otra persona',
  cierreAutomatico: false,
}

describe('closeSession (controller) — cierre con llave', () => {
  beforeEach(() => jest.clearAllMocks())

  it('pasa sessionId y localId al servicio', async () => {
    closeMock.mockResolvedValue({ id: 'cds-1' } as never)
    const res = buildRes()
    await closeSession(req({ actualAmount: 480, sessionId: 'cds-1', localId: 'k-1' }), res, jest.fn())
    expect(closeMock).toHaveBeenCalledWith(expect.objectContaining({ venueId: 'v-1', sessionId: 'cds-1', localId: 'k-1' }))
    expect(res.payload).toEqual({ success: true, data: { id: 'cds-1' } })
  })

  it('🔴 CAJA_YA_CERRADA → 409 con code y corte al mismo nivel', async () => {
    closeMock.mockRejectedValue(new ConflictError('Esta caja ya se cerró', 'CAJA_YA_CERRADA', { corte: CORTE }))
    const res = buildRes()
    const next = jest.fn() as NextFunction
    await closeSession(req({ actualAmount: 480, sessionId: 'cds-1', localId: 'k-2' }), res, next)
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(409)
    expect(res.payload).toEqual({ success: false, message: 'Esta caja ya se cerró', code: 'CAJA_YA_CERRADA', corte: CORTE })
  })

  it('cualquier otro error (el 404 de siempre) sigue yendo a next', async () => {
    const err = new NotFoundError('No hay una caja abierta')
    closeMock.mockRejectedValue(err)
    const next = jest.fn() as NextFunction
    await closeSession(req({ actualAmount: 480, sessionId: 'cds-1' }), buildRes(), next)
    expect(next).toHaveBeenCalledWith(err)
  })
})
