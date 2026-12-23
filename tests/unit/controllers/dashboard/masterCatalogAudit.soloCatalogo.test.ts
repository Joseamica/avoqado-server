/**
 * hz:b18b3ed3:D3 — «Bitácora del catálogo maestro» enseñaba la bitácora de TODA la organización (cobros, accesos,
 * caja) a quien sólo puede leer el catálogo. Las dos rutas deben pedir sólo acciones del catálogo.
 */
import type { Request, Response } from 'express'

jest.mock('@/services/master-catalog/catalogAuthorization.service', () => ({ authorizeCatalogRequest: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ queryActivityLogs: jest.fn(), getDistinctActions: jest.fn() }))

import { listAudit, listAuditActions } from '@/controllers/dashboard/masterCatalog.dashboard.controller'
import { authorizeCatalogRequest } from '@/services/master-catalog/catalogAuthorization.service'
import { getDistinctActions, queryActivityLogs } from '@/services/dashboard/activity-log.service'

const ORG_ID = 'cmsq3py1n0000c9a0m1qt2q38'

function res() {
  const r = { statusCode: 0, body: undefined as unknown }
  return Object.assign(r, {
    status(code: number) {
      r.statusCode = code
      return this
    },
    json(payload: unknown) {
      r.body = payload
      return this
    },
  }) as unknown as Response & { statusCode: number }
}

function req(query: Record<string, string> = {}) {
  return {
    params: { orgId: ORG_ID },
    query,
    authContext: { userId: 'staff-1', orgId: ORG_ID, venueId: 'v', role: 'ADMIN' },
  } as unknown as Request
}

async function correr(handler: (q: Request, s: Response, n: (e?: unknown) => void) => void, q: Request, s: Response) {
  await new Promise<void>((resolve, reject) => {
    const next = (e?: unknown) => (e ? reject(e) : resolve())
    handler(q, s, next)
    setImmediate(resolve)
  })
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.mocked(authorizeCatalogRequest).mockResolvedValue({ organizationId: ORG_ID } as never)
  jest
    .mocked(queryActivityLogs)
    .mockResolvedValue({ logs: [], personas: {}, pagination: { page: 1, pageSize: 25, total: 0, totalPages: 0 } })
  jest.mocked(getDistinctActions).mockResolvedValue([])
})

it('la lista pide sólo acciones del catálogo, aunque filtren por otra acción', async () => {
  const s = res()
  await correr(listAudit, req({ action: 'PAYMENT_COMPLETED' }), s)
  expect(queryActivityLogs).toHaveBeenCalledWith(
    expect.objectContaining({ organizationId: ORG_ID, action: 'PAYMENT_COMPLETED', actionPrefix: 'CATALOG_' }),
  )
  expect(s.statusCode).toBe(200)
})

it('el filtro de acciones sólo ofrece acciones del catálogo', async () => {
  await correr(listAuditActions, req(), res())
  expect(getDistinctActions).toHaveBeenCalledWith(ORG_ID, 'CATALOG_')
})
