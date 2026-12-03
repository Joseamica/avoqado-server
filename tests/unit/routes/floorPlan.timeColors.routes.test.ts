import express from 'express'
import request from 'supertest'

const mockSet = jest.fn()
const mockGet = jest.fn()
let mockDenied: string | null = null

jest.mock('@/services/dashboard/floorPlan/floorPlan.service', () => ({ getFloorPlan: jest.fn(), publishFloorPlan: jest.fn() }))
jest.mock('@/services/dashboard/floorPlan/tableTimeColors.service', () => ({
  getTableTimeColors: (...a: unknown[]) => mockGet(...a),
  setTableTimeColors: (...a: unknown[]) => mockSet(...a),
}))
jest.mock('@/middlewares/checkPermission.middleware', () => ({
  checkPermission: (p: string) => (_req: unknown, res: any, next: () => void) =>
    mockDenied === p ? res.status(403).json({ message: 'Sin permiso' }) : next(),
}))
jest.mock('@/middlewares/checkFeatureAccess.middleware', () => ({
  checkFeatureAccess: () => (_req: unknown, res: any, _next: () => void) => res.status(403).json({ message: 'Plan' }),
}))

import floorPlanRoutes from '@/routes/dashboard/floorPlan.routes'

function app() {
  const a = express()
  a.use(express.json())
  a.use('/venues/:venueId/floor-plan', floorPlanRoutes)
  a.use((err: any, _req: any, res: any, _next: any) => res.status(err.statusCode ?? 500).json({ message: err.message }))
  return a
}

const body = { enabled: true, orangeMinutes: 45, redMinutes: 90, revision: 2 }

beforeEach(() => {
  jest.clearAllMocks()
  mockDenied = null
})

describe('colores de mesa por tiempo — rutas', () => {
  it('GET responde { success, data } (sin candado de plan)', async () => {
    mockGet.mockResolvedValue(body)
    const res = await request(app()).get('/venues/v1/floor-plan/time-colors')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ success: true, data: body })
    expect(mockGet).toHaveBeenCalledWith('v1')
  })

  it('PUT guarda los tres valores y la revisión, sin candado de plan', async () => {
    mockSet.mockResolvedValue({ ...body, revision: 3 })
    const res = await request(app()).put('/venues/v1/floor-plan/time-colors').send(body)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ success: true, data: { ...body, revision: 3 } })
    expect(mockSet.mock.calls[0].slice(0, 2)).toEqual(['v1', body])
  })

  it('PUT sin tables:configure ⇒ 403 y no guarda', async () => {
    mockDenied = 'tables:configure'
    const res = await request(app()).put('/venues/v1/floor-plan/time-colors').send(body)
    expect(res.status).toBe(403)
    expect(mockSet).not.toHaveBeenCalled()
  })

  it('PUT sin revision ⇒ 400 en español', async () => {
    const sinRevision: Record<string, unknown> = { ...body }
    delete sinRevision.revision
    const res = await request(app()).put('/venues/v1/floor-plan/time-colors').send(sinRevision)
    expect(res.status).toBe(400)
    expect(res.body.message).toMatch(/revisión/)
    expect(mockSet).not.toHaveBeenCalled()
  })

  it('PUT con un campo de más ⇒ 400', async () => {
    const res = await request(app())
      .put('/venues/v1/floor-plan/time-colors')
      .send({ ...body, hack: 1 })
    expect(res.status).toBe(400)
  })
})
