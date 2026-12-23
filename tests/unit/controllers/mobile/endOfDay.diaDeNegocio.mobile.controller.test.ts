/**
 * `GET /mobile/venues/:venueId/end-of-day` (hz:117e7d39:D12): el día de negocio sólo con la marca `diaDeNegocio=1` de la app
 * nueva. Una app vieja no la manda y su «Cierre del día» sigue de medianoche a medianoche, igual que sus «Reportes».
 */
import type { NextFunction, Request, Response } from 'express'

const mockResumen = jest.fn()
jest.mock('@/services/mobile/end-of-day.mobile.service', () => ({
  getEndOfDaySummary: (...a: unknown[]) => mockResumen(...a),
}))
jest.mock('@/services/mobile/cash-drawer.mobile.service', () => ({}))

import { getEndOfDay } from '@/controllers/mobile/cash-drawer.mobile.controller'

async function pedir(query: Record<string, string>, puedeVerEsperado = false) {
  const json = jest.fn()
  const next = jest.fn() as unknown as NextFunction
  await getEndOfDay({ params: { venueId: 'v1' }, query, puedeVerEsperado } as unknown as Request, { json } as unknown as Response, next)
  expect(next).not.toHaveBeenCalled()
  expect(json).toHaveBeenCalledWith({ success: true, data: { ok: 1 } })
  return mockResumen.mock.calls[0]
}

describe('GET /mobile/…/end-of-day — día de negocio', () => {
  beforeEach(() => mockResumen.mockReset().mockResolvedValue({ ok: 1 }))

  it('🔴 con diaDeNegocio=1 pide el día de negocio', async () => {
    expect(await pedir({ diaDeNegocio: '1' })).toEqual(['v1', undefined, false, true])
  })

  it('🔴 sin la marca (app vieja): el día de siempre', async () => {
    expect(await pedir({})).toEqual(['v1', undefined, false, false])
  })

  it('el permiso de ver el esperado sigue viajando aparte', async () => {
    expect(await pedir({ diaDeNegocio: '1' }, true)).toEqual(['v1', undefined, true, true])
  })
})
