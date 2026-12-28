/**
 * Candados de `GET reports/venues/:venueId/class-attendance` (hz:99e19f75:D4) sobre el router REAL de reportes: el plan
 * (RESERVATIONS) y luego `reports:read`. Sólo se simulan la base, la autenticación y la lectura.
 */
import express from 'express'
import request from 'supertest'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    hybridContract: { groupBy: jest.fn(async () => []) },
    staff: { findUnique: jest.fn(async () => ({ active: true })) },
    staffVenue: { findFirst: jest.fn(async () => null), findUnique: jest.fn() }, // `findFirst`: no es superadmin
    venue: { findUnique: jest.fn(async () => ({ organizationId: 'org_1', seatCapExempt: false, status: 'ACTIVE' })) },
    staffOrganization: { findUnique: jest.fn(async () => null), findFirst: jest.fn(async () => null) },
    venueRolePermission: { findUnique: jest.fn(async () => null) },
    capabilityGrant: { findFirst: jest.fn(async () => null), groupBy: jest.fn(async () => []) },
    venueFeature: { findFirst: jest.fn(async () => null), findMany: jest.fn() },
  },
}))
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  __esModule: true,
  repartosPublicados: async () => jest.requireActual('@/services/access/repartoDePlanes').REPARTOS_V1,
  olvidarRepartos: () => undefined,
}))
jest.mock('@/services/dashboard/asistenciaAClases.service', () => ({ leerAsistenciaAClases: jest.fn() }))

import reportsRouter from '@/routes/dashboard/reports.routes'
import { leerAsistenciaAClases } from '@/services/dashboard/asistenciaAClases.service'
import prisma from '@/utils/prismaClient'

const p = prisma as any
const leer = leerAsistenciaAClases as jest.Mock
const VENUE = 'cmabcdefghijklmnopqrstuvw'
const URL = `/reports/venues/${VENUE}/class-attendance`

const app = express()
app.use((req: any, _res, next) => {
  req.authContext = { userId: 'staff-1', venueId: 'el-del-token', orgId: 'org_1', role: 'OWNER' }
  next()
})
app.use('/reports', reportsRouter)

function con({ rol, plan }: { rol: string; plan: boolean }) {
  p.staffVenue.findUnique.mockResolvedValue({ role: rol, active: true, permissionSetId: null, permissionSet: null })
  p.venueFeature.findMany.mockResolvedValue(plan ? [{ active: true, suspendedAt: null, endDate: null, feature: { code: 'PLAN_PRO' } }] : [])
}

beforeEach(() => leer.mockReset().mockResolvedValue({ conClases: true, rows: [] }))

it('con el plan y el permiso: 200, con el negocio de la URL y los filtros ya leídos', async () => {
  con({ rol: 'MANAGER', plan: true })
  const filtros = 'from=2026-12-01&to=2026-12-10&diaDeNegocio=1&page=2&pageSize=20&productId=yoga&staffId=luz'
  const res = await request(app).get(`${URL}?${filtros}`)
  expect(res.status).toBe(200)
  expect(res.body).toEqual({ success: true, data: { conClases: true, rows: [] } })
  expect(leer).toHaveBeenCalledWith(VENUE, {
    from: '2026-12-01',
    to: '2026-12-10',
    diaDeNegocio: true,
    page: 2,
    pageSize: 20,
    productId: 'yoga',
    staffId: 'luz',
  })
})

it('sin `reports:read`: 403 y no se lee nada', async () => {
  con({ rol: 'WAITER', plan: true })
  const res = await request(app).get(URL)
  expect(res.status).toBe(403)
  expect(res.body.required).toBe('reports:read')
  expect(leer).not.toHaveBeenCalled()
})

it.each(['MANAGER', 'WAITER'])('sin el plan: 403 que dice qué función falta, antes que el permiso (%s)', async rol => {
  con({ rol, plan: false })
  const res = await request(app).get(URL)
  expect(res.status).toBe(403)
  expect(res.body).toMatchObject({ featureCode: 'RESERVATIONS', subscriptionRequired: true })
  expect(leer).not.toHaveBeenCalled()
})
