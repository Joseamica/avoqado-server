/**
 * «Generar pólizas» sin mes (pestaña vieja del panel o API): el mes actual es el de la SUCURSAL, no el de Ciudad de México
 * (hz:7dc9092c:D14). El 30 de noviembre a las 23:00 en Tijuana ya es 1 de diciembre en CDMX: se generaba diciembre.
 */
import type { Request, Response } from 'express'

const mockGenerate = jest.fn()
jest.mock('@/services/fiscal/autoPosting.service', () => ({
  generatePoliciesForVenue: (...a: unknown[]) => mockGenerate(...a),
}))

import { generatePoliciesController } from '@/controllers/dashboard/autoPosting.controller'
import { prismaMock } from '@tests/__helpers__/setup'

const res = () => {
  const r: Record<string, jest.Mock> = {}
  r.status = jest.fn(() => r)
  r.json = jest.fn(() => r)
  return r as unknown as Response
}
const req = (query: { period?: string }) =>
  ({ params: { venueId: 'v1' }, query, authContext: { userId: 's1' } }) as unknown as Request<
    { venueId: string },
    {},
    {},
    { period?: string }
  >

beforeEach(() => {
  jest.clearAllMocks()
  // 2026-12-01 07:00 UTC = 30-nov 23:00 en Tijuana (UTC-8) = 1-dic 01:00 en Ciudad de México.
  jest.useFakeTimers({ now: new Date('2026-12-01T07:00:00Z'), doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
  mockGenerate.mockResolvedValue({ posted: 0, alreadyPosted: 0, candidates: 0 })
})
afterEach(() => jest.useRealTimers())

it('🔴 sin mes, genera el mes actual en la zona de la sucursal (Tijuana: noviembre), no el de CDMX', async () => {
  ;(prismaMock.venue.findUnique as jest.Mock).mockResolvedValue({ timezone: 'America/Tijuana' })
  const next = jest.fn()
  await generatePoliciesController(req({}), res(), next)
  expect(next).not.toHaveBeenCalled()
  expect(mockGenerate).toHaveBeenCalledWith('v1', { period: '2026-11', actorStaffId: 's1' })
})

it('zona guardada inválida («GMT-6», altas viejas): cae a Ciudad de México sin tronar', async () => {
  ;(prismaMock.venue.findUnique as jest.Mock).mockResolvedValue({ timezone: 'GMT-6' })
  const next = jest.fn()
  await generatePoliciesController(req({}), res(), next)
  expect(next).not.toHaveBeenCalled()
  expect(mockGenerate).toHaveBeenCalledWith('v1', { period: '2026-12', actorStaffId: 's1' })
})

it('control · el mes que manda el panel llega tal cual, sin leer la sucursal', async () => {
  await generatePoliciesController(req({ period: '2026-10' }), res(), jest.fn())
  expect(mockGenerate).toHaveBeenCalledWith('v1', { period: '2026-10', actorStaffId: 's1' })
  expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
})
