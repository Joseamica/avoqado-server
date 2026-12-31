// hz:f8cb3d68:D1 — sin `limit` ni `cursor` la respuesta es la de siempre; con ellos, por páginas.
import { listRequests } from '@/controllers/dashboard/simRegistration.dashboard.controller'
import { simRegistrationService } from '@/services/serialized-inventory/simRegistration.service'

jest.mock('@/services/serialized-inventory/simRegistration.service', () => ({
  simRegistrationService: { listPending: jest.fn(), listPendingPage: jest.fn() },
}))

const service = simRegistrationService as jest.Mocked<typeof simRegistrationService>

async function call(query: Record<string, string>) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const req = { params: { orgId: 'org' }, query, authContext: { orgId: 'org', userId: 'u', role: 'OWNER' } }
  await listRequests(req as any, res as any, jest.fn())
  return res.json.mock.calls[0][0]
}

beforeEach(() => {
  jest.clearAllMocks()
  service.listPending.mockResolvedValue([] as any)
  service.listPendingPage.mockResolvedValue({ requests: [], nextCursor: null })
})

it('sin parámetros responde la lista completa, como antes', async () => {
  expect(await call({})).toEqual({ success: true, data: [] })
  expect(service.listPendingPage).not.toHaveBeenCalled()
})

it('con limit o cursor responde una página con las SIM ya revisadas', async () => {
  expect(await call({ limit: '50', cursor: 'c1' })).toEqual({ success: true, data: { requests: [], nextCursor: null } })
  expect(service.listPendingPage).toHaveBeenCalledWith('org', { cursor: 'c1', limit: 50, withReviewed: true })
  expect(service.listPending).not.toHaveBeenCalled()
})
