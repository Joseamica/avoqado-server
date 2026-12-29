/*
  hz:3d4be3d8:D3 · GET /discounts/pos-devices por la capa HTTP: que la ruta no caiga en `/discounts/:discountId`, que nadie lea los aparatos de
  otro negocio, y los mismos porteros que sus vecinas (plan PROMOTIONS y `discounts:read`). Prisma va mockeado; no hace falta base.
*/
process.env.NODE_ENV = process.env.NODE_ENV || 'test'
process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || 'test-access-secret'
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session-secret'
process.env.COOKIE_SECRET = process.env.COOKIE_SECRET || 'test-cookie-secret'
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/testdb?schema=public'

jest.mock('../../../src/config/session', () => {
  const noop = (req: any, _res: any, next: any) => next()
  return { __esModule: true, default: noop }
})
jest.mock('../../../src/config/swagger', () => ({ __esModule: true, setupSwaggerUI: jest.fn() }))

import jwt from 'jsonwebtoken'
import { api, startApiServer } from '@tests/__helpers__/apiServer'
import { prismaMock } from '@tests/__helpers__/setup'
import { mirrorTokenRoleOnStaffVenue } from '@tests/__helpers__/venueRoleMock'

const app = require('../../../src/app').default
startApiServer(() => app)

const venueId = 'clvenueaparato00000000001'
const otherVenueId = 'clvenueaparato00000000002'
const path = `/api/v1/dashboard/venues/${venueId}/discounts/pos-devices`

function makeToken(role: string, tokenVenueId: string = venueId) {
  mirrorTokenRoleOnStaffVenue(role, tokenVenueId)
  return jwt.sign({ sub: 'user_test', orgId: 'org_test', venueId: tokenVenueId, role }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '15m',
  })
}
const pedir = (role: string, tokenVenueId?: string) =>
  api()
    .get(path)
    .set('Authorization', `Bearer ${makeToken(role, tokenVenueId)}`)

const conPlan = () =>
  prismaMock.venueFeature.findFirst.mockResolvedValue({
    id: 'vf-promos',
    active: true,
    endDate: null,
    suspendedAt: null,
    stripeSubscriptionId: null,
    feature: { code: 'PROMOTIONS', name: 'Promociones' },
  } as any)

beforeEach(() => {
  prismaMock.staffVenue.findFirst.mockResolvedValue(null)
  prismaMock.staffVenue.findUnique.mockResolvedValue(null)
  prismaMock.venue.findUnique.mockResolvedValue(null)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue(null)
  prismaMock.venueFeature.findFirst.mockResolvedValue(null)
  prismaMock.venueFeature.findMany.mockResolvedValue([])
  prismaMock.terminal.findMany.mockResolvedValue([{ name: 'Barra', type: 'POS_ANDROID', brand: null, version: '2.25.0' }] as never)
})

it('contesta los aparatos sin envoltura: no cae en `/discounts/:discountId`', async () => {
  conPlan()
  const res = await pedir('MANAGER')
  expect(res.status).toBe(200)
  expect(res.body).toEqual({
    supporting: 0,
    notSupporting: [{ name: 'Barra', platform: 'POS_ANDROID', brand: null, appVersion: '2.25.0' }],
  })
  expect(prismaMock.terminal.findMany.mock.calls[0][0]?.where?.venueId).toBe(venueId)
})

it('401 sin sesión', async () => {
  expect((await api().get(path)).status).toBe(401)
})

it('🔴 403 con la sesión de otro negocio, sin leer sus aparatos', async () => {
  conPlan()
  expect((await pedir('OWNER', otherVenueId)).status).toBe(403)
  expect(prismaMock.terminal.findMany).not.toHaveBeenCalled()
})

it('403 sin el plan de promociones, como la lista de descuentos', async () => {
  const res = await pedir('MANAGER')
  expect(res.status).toBe(403)
  expect(res.body).toMatchObject({ featureCode: 'PROMOTIONS', subscriptionRequired: true })
  expect(prismaMock.terminal.findMany).not.toHaveBeenCalled()
})

it('403 sin `discounts:read`', async () => {
  conPlan()
  const res = await pedir('KITCHEN')
  expect(res.status).toBe(403)
  expect(res.body).toHaveProperty('required', 'discounts:read')
  expect(prismaMock.terminal.findMany).not.toHaveBeenCalled()
})
