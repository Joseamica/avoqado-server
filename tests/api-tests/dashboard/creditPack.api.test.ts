/*
  API tests for Credit Pack routes under /api/v1/dashboard/venues/:venueId/credit-packs
  Verifies:
  - 401 for unauthenticated requests
  - 403 for insufficient permissions
  - 200/201/204 for valid requests with proper permissions
  - Zod validation (400) for malformed bodies
  - Cookie-based auth
  - Role-based access (OWNER, ADMIN, MANAGER, CASHIER, WAITER, KITCHEN, VIEWER)

  NOTE: since commit 328ad01e, MANAGER/ADMIN/OWNER hold 'creditPacks:*' in
  DEFAULT_PERMISSIONS (src/lib/permissions.ts), so those roles pass every
  creditPacks gate WITHOUT any custom grant. CASHIER/WAITER/KITCHEN/VIEWER/HOST
  genuinely lack creditPacks:* — those roles are used to exercise the 403 path
  and the "granted via mocked VenueRolePermission custom permissions" path
  (merge mode: custom perms ADD to role defaults for non-SUPERADMIN roles).
  The prismaMock from setup.ts simulates the VenueRolePermission override.
*/
import jwt from 'jsonwebtoken'
import type { Express } from 'express'
import { prismaMock } from '@tests/__helpers__/setup'
import { api, startApiServer } from '@tests/__helpers__/apiServer'
import { mirrorTokenRoleOnStaffVenue, SESION_DE_PRUEBA, simularSuperadminReal } from '@tests/__helpers__/venueRoleMock'

let app: Express
const TEST_SECRET = 'test-secret'
const VENUE_ID = 'cltestvenuecp12345678901'
const PACK_ID = 'cltestpackid012345678901'
const BALANCE_ID = 'cltestbalanceid1234567890'
const CUSTOMER_ID = 'cltestcustomerid12345678'
const PURCHASE_ID = 'cltestpurchaseid12345678'

const BASE = `/api/v1/dashboard/venues/${VENUE_ID}/credit-packs`

beforeAll(async () => {
  process.env.NODE_ENV = process.env.NODE_ENV || 'test'
  process.env.ACCESS_TOKEN_SECRET = process.env.ACCESS_TOKEN_SECRET || TEST_SECRET
  process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'test-session'
  process.env.COOKIE_SECRET = process.env.COOKIE_SECRET || 'test-cookie'
  process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://user:pass@localhost:5432/testdb'

  jest.resetModules()

  // Mock session middleware
  jest.mock('@/config/session', () => ({
    __esModule: true,
    default: (_req: any, _res: any, next: any) => next(),
  }))

  // Mock the controller (function names match actual exports from creditPack.dashboard.controller)
  jest.mock('@/controllers/dashboard/creditPack.dashboard.controller', () => ({
    __esModule: true,
    getCreditPacks: (_req: any, res: any) => res.status(200).json([]),
    getCreditPackById: (_req: any, res: any) => res.status(200).json({ id: 'pack-1' }),
    createCreditPack: (_req: any, res: any) => res.status(201).json({ id: 'pack-new' }),
    updateCreditPack: (_req: any, res: any) => res.status(200).json({ id: 'pack-1' }),
    deactivateCreditPack: (_req: any, res: any) => res.status(204).send(),
    getPurchases: (_req: any, res: any) => res.status(200).json({ purchases: [], total: 0 }),
    getCustomerPurchases: (_req: any, res: any) => res.status(200).json({ purchases: [], total: 0 }),
    getTransactions: (_req: any, res: any) => res.status(200).json({ transactions: [], total: 0 }),
    redeemItem: (_req: any, res: any) => res.status(200).json({ type: 'REDEEM' }),
    adjustBalance: (_req: any, res: any) => res.status(200).json({ type: 'ADJUST' }),
    refundPurchase: (_req: any, res: any) => res.status(200).json({ refunded: true }),
    changeExpiration: (_req: any, res: any) => res.status(200).json({ reservationsAfter: 0 }),
  }))

  const mod = await import('@/app')
  app = mod.default
})

// 🔴 UN servidor para todo el archivo. Con `api()` supertest levantaba uno por cada una
// de las 159 peticiones de aquí; ese churn es lo que produce los `connect ETIMEDOUT` cuando la
// suite corre entera con la máquina cargada. Va DESPUÉS del beforeAll que crea la app.
startApiServer(() => app)

/**
 * Generate JWT token with specified role.
 * Note: The `permissions` array in the token payload is NOT used by checkPermission middleware.
 * Actual permission resolution uses role defaults + VenueRolePermission from DB.
 */
const makeToken = (role: string) => {
  // El rol se AUTORIZA contra StaffVenue, no contra el JWT (7bdbac01).
  mirrorTokenRoleOnStaffVenue(role, VENUE_ID)
  return jwt.sign(
    {
      sub: 'test-user',
      orgId: 'test-org',
      venueId: VENUE_ID,
      role,
      ...(role === 'SUPERADMIN' && { sid: SESION_DE_PRUEBA }), // hz:4c6cc82a:D1: su entrada va con sesión, como la real
    },
    process.env.ACCESS_TOKEN_SECRET || TEST_SECRET,
  )
}

/**
 * Configure prismaMock to return custom permissions for a given role.
 * Since creditPacks:* is NOT in any default role, we must inject via VenueRolePermission mock.
 */
const mockCustomPermissions = (permissions: string[]) => {
  prismaMock.staffVenue.findFirst.mockResolvedValue(null)
  prismaMock.venueRolePermission.findUnique.mockResolvedValue({ exactPermissions: permissions })
}

/**
 * Reset permission mocks so no custom permissions are returned (role uses defaults only).
 * Also resets staffVenue.findFirst to prevent SUPERADMIN leakage between tests.
 */
const clearCustomPermissions = () => {
  prismaMock.venueRolePermission.findUnique.mockResolvedValue(null)
  prismaMock.staffVenue.findFirst.mockResolvedValue(null)
}

// Reset mocked return values before each test to prevent leakage.
// jest.clearAllMocks() (from setup.ts) clears calls/results but NOT implementations.
beforeEach(() => {
  clearCustomPermissions()
})

// ==========================================
// CREDIT PACK API TESTS
// ==========================================

describe('Credit Pack API - Authentication, Authorization & Validation', () => {
  // ---- GET /credit-packs (list all) ----

  describe('GET /credit-packs', () => {
    it('should return 401 when no token is provided', async () => {
      const res = await api().get(BASE)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 403 when KITCHEN role has no creditPacks:read permission', async () => {
      clearCustomPermissions()
      const token = makeToken('KITCHEN')
      const res = await api().get(BASE).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW WAITER by default — el mostrador necesita ver los paquetes (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('WAITER')
      const res = await api().get(BASE).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
    })

    it('should return 403 when VIEWER role has no creditPacks:read permission', async () => {
      clearCustomPermissions()
      const token = makeToken('VIEWER')
      const res = await api().get(BASE).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW CASHIER by default — el mostrador necesita ver los paquetes (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('CASHIER')
      const res = await api().get(BASE).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
    })

    it('should return 200 when OWNER role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('OWNER')
      const res = await api().get(BASE).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(Array.isArray(res.body)).toBe(true)
    })

    it('should return 200 when ADMIN role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('ADMIN')
      const res = await api().get(BASE).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(Array.isArray(res.body)).toBe(true)
    })

    // CASHIER (not MANAGER) exercises the custom-grant path: MANAGER holds
    // creditPacks:* by default since 328ad01e, so a custom grant on MANAGER
    // would prove nothing. CASHIER lacks it — the mocked VenueRolePermission
    // is what grants access here (merge mode).
    it('should return 200 when CASHIER role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('CASHIER')
      const res = await api().get(BASE).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(Array.isArray(res.body)).toBe(true)
    })

    it('should work with cookie-based accessToken', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('OWNER')
      const res = await api()
        .get(BASE)
        .set('Cookie', [`accessToken=${token}`])
      expect(res.status).toBe(200)
    })
  })

  // ---- POST /credit-packs (create) ----

  describe('POST /credit-packs', () => {
    const validBody = {
      name: 'Pack de Tacos',
      description: 'Un paquete delicioso',
      price: 199.99,
      items: [{ productId: 'prod-1', quantity: 5 }],
    }

    it('should return 401 when no token is provided', async () => {
      const res = await api().post(BASE).send(validBody)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 403 when KITCHEN role has no creditPacks:create permission', async () => {
      clearCustomPermissions()
      const token = makeToken('KITCHEN')
      const res = await api().post(BASE).set('Authorization', `Bearer ${token}`).send(validBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when WAITER role has no creditPacks:create permission', async () => {
      clearCustomPermissions()
      const token = makeToken('WAITER')
      const res = await api().post(BASE).set('Authorization', `Bearer ${token}`).send(validBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when VIEWER role has no creditPacks:create permission', async () => {
      clearCustomPermissions()
      const token = makeToken('VIEWER')
      const res = await api().post(BASE).set('Authorization', `Bearer ${token}`).send(validBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when CASHIER role has no creditPacks:create permission', async () => {
      clearCustomPermissions()
      const token = makeToken('CASHIER')
      const res = await api().post(BASE).set('Authorization', `Bearer ${token}`).send(validBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 201 when OWNER role has creditPacks:create via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:create'])
      const token = makeToken('OWNER')
      const res = await api().post(BASE).set('Authorization', `Bearer ${token}`).send(validBody)
      expect(res.status).toBe(201)
      expect(res.body).toHaveProperty('id', 'pack-new')
    })

    it('should return 201 when ADMIN role has creditPacks:create via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:create'])
      const token = makeToken('ADMIN')
      const res = await api().post(BASE).set('Authorization', `Bearer ${token}`).send(validBody)
      expect(res.status).toBe(201)
      expect(res.body).toHaveProperty('id', 'pack-new')
    })

    it('should return 201 when MANAGER role creates via default permissions (creditPacks:* granted in 328ad01e)', async () => {
      // MANAGER holds creditPacks:* in DEFAULT_PERMISSIONS since 328ad01e, so
      // no custom grant is needed (and a read-only custom grant cannot remove
      // it — non-wildcard roles evaluate in merge mode, defaults + custom).
      clearCustomPermissions()
      const token = makeToken('MANAGER')
      const res = await api().post(BASE).set('Authorization', `Bearer ${token}`).send(validBody)
      expect(res.status).toBe(201)
      expect(res.body).toHaveProperty('id', 'pack-new')
    })

    it('should return 403 when CASHIER role only has creditPacks:read via custom permissions (not create)', async () => {
      // CASHIER genuinely lacks creditPacks:* in defaults; a custom grant of
      // only creditPacks:read (merge mode) must NOT allow create.
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('CASHIER')
      const res = await api().post(BASE).set('Authorization', `Bearer ${token}`).send(validBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should work with cookie-based accessToken', async () => {
      mockCustomPermissions(['creditPacks:create'])
      const token = makeToken('ADMIN')
      const res = await api()
        .post(BASE)
        .set('Cookie', [`accessToken=${token}`])
        .send(validBody)
      expect(res.status).toBe(201)
    })

    // Zod validation tests
    it('should return 400 when name is missing', async () => {
      mockCustomPermissions(['creditPacks:create'])
      const token = makeToken('OWNER')
      const res = await api()
        .post(BASE)
        .set('Authorization', `Bearer ${token}`)
        .send({ price: 100, items: [{ productId: 'prod-1', quantity: 1 }] })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
      expect(res.body.message).toMatch(/validación/i)
    })

    it('should return 400 when items array is empty', async () => {
      mockCustomPermissions(['creditPacks:create'])
      const token = makeToken('OWNER')
      const res = await api().post(BASE).set('Authorization', `Bearer ${token}`).send({ name: 'Pack', price: 100, items: [] })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
      expect(res.body.message).toMatch(/producto/i)
    })

    it('should return 400 when price is negative', async () => {
      mockCustomPermissions(['creditPacks:create'])
      const token = makeToken('OWNER')
      const res = await api()
        .post(BASE)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Pack', price: -10, items: [{ productId: 'prod-1', quantity: 1 }] })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
      expect(res.body.message).toMatch(/precio|mayor/i)
    })

    it('should return 400 when items have invalid quantity (0)', async () => {
      mockCustomPermissions(['creditPacks:create'])
      const token = makeToken('OWNER')
      const res = await api()
        .post(BASE)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Pack', price: 100, items: [{ productId: 'prod-1', quantity: 0 }] })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
      expect(res.body.message).toMatch(/cantidad|mayor/i)
    })

    it('should return 400 when items have invalid quantity (negative)', async () => {
      mockCustomPermissions(['creditPacks:create'])
      const token = makeToken('OWNER')
      const res = await api()
        .post(BASE)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Pack', price: 100, items: [{ productId: 'prod-1', quantity: -3 }] })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
      expect(res.body.message).toMatch(/cantidad|mayor/i)
    })

    it('should return 400 when price is zero', async () => {
      mockCustomPermissions(['creditPacks:create'])
      const token = makeToken('OWNER')
      const res = await api()
        .post(BASE)
        .set('Authorization', `Bearer ${token}`)
        .send({ name: 'Pack', price: 0, items: [{ productId: 'prod-1', quantity: 1 }] })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
    })

    it('should return 400 when body is empty', async () => {
      mockCustomPermissions(['creditPacks:create'])
      const token = makeToken('OWNER')
      const res = await api().post(BASE).set('Authorization', `Bearer ${token}`).send({})
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
    })
  })

  // ---- GET /credit-packs/:packId ----

  describe('GET /credit-packs/:packId', () => {
    it('should return 401 when no token is provided', async () => {
      const res = await api().get(`${BASE}/${PACK_ID}`)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 403 when KITCHEN role has no creditPacks:read permission', async () => {
      clearCustomPermissions()
      const token = makeToken('KITCHEN')
      const res = await api().get(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW WAITER by default — el mostrador necesita ver los paquetes (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('WAITER')
      const res = await api().get(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
    })

    it('should return 403 when VIEWER role has no creditPacks:read permission', async () => {
      clearCustomPermissions()
      const token = makeToken('VIEWER')
      const res = await api().get(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW CASHIER by default — el mostrador necesita ver los paquetes (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('CASHIER')
      const res = await api().get(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
    })

    it('should return 200 when OWNER role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('OWNER')
      const res = await api().get(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('id', 'pack-1')
    })

    it('should return 200 when ADMIN role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('ADMIN')
      const res = await api().get(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('id', 'pack-1')
    })

    // CASHIER exercises the custom-grant path (MANAGER holds creditPacks:* by
    // default since 328ad01e — see note on the GET list test).
    it('should return 200 when CASHIER role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('CASHIER')
      const res = await api().get(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('id', 'pack-1')
    })

    it('should work with cookie-based accessToken', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('OWNER')
      const res = await api()
        .get(`${BASE}/${PACK_ID}`)
        .set('Cookie', [`accessToken=${token}`])
      expect(res.status).toBe(200)
    })
  })

  // ---- PATCH /credit-packs/:packId ----

  describe('PATCH /credit-packs/:packId', () => {
    const validUpdateBody = { name: 'Pack Actualizado' }

    it('should return 401 when no token is provided', async () => {
      const res = await api().patch(`${BASE}/${PACK_ID}`).send(validUpdateBody)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 403 when KITCHEN role has no creditPacks:update permission', async () => {
      clearCustomPermissions()
      const token = makeToken('KITCHEN')
      const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send(validUpdateBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when WAITER role has no creditPacks:update permission', async () => {
      clearCustomPermissions()
      const token = makeToken('WAITER')
      const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send(validUpdateBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when VIEWER role has no creditPacks:update permission', async () => {
      clearCustomPermissions()
      const token = makeToken('VIEWER')
      const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send(validUpdateBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when CASHIER role has no creditPacks:update permission', async () => {
      clearCustomPermissions()
      const token = makeToken('CASHIER')
      const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send(validUpdateBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 200 when OWNER role has creditPacks:update via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send(validUpdateBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('id', 'pack-1')
    })

    it('should return 200 when ADMIN role has creditPacks:update via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('ADMIN')
      const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send(validUpdateBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('id', 'pack-1')
    })

    it('should return 200 when MANAGER role updates via default permissions (creditPacks:* granted in 328ad01e)', async () => {
      // MANAGER holds creditPacks:* by default since 328ad01e — merge mode
      // means a custom grant can only add, never remove, so updates succeed.
      clearCustomPermissions()
      const token = makeToken('MANAGER')
      const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send(validUpdateBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('id', 'pack-1')
    })

    it('should return 403 when CASHIER role only has creditPacks:read via custom permissions (not update)', async () => {
      // CASHIER lacks creditPacks:* in defaults; custom read-only grant must
      // NOT allow update.
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('CASHIER')
      const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send(validUpdateBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should work with cookie-based accessToken', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api()
        .patch(`${BASE}/${PACK_ID}`)
        .set('Cookie', [`accessToken=${token}`])
        .send(validUpdateBody)
      expect(res.status).toBe(200)
    })

    // Zod validation tests for PATCH
    it('should return 400 when price is negative', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send({ price: -5 })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
      expect(res.body.message).toMatch(/precio|mayor/i)
    })

    it('should return 400 when items array is empty on update', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send({ items: [] })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
      expect(res.body.message).toMatch(/producto/i)
    })

    it('should return 400 when items have quantity 0 on update', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api()
        .patch(`${BASE}/${PACK_ID}`)
        .set('Authorization', `Bearer ${token}`)
        .send({ items: [{ productId: 'prod-1', quantity: 0 }] })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
    })
  })

  // ---- DELETE /credit-packs/:packId ----

  describe('DELETE /credit-packs/:packId', () => {
    it('should return 401 when no token is provided', async () => {
      const res = await api().delete(`${BASE}/${PACK_ID}`)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 403 when KITCHEN role has no creditPacks:delete permission', async () => {
      clearCustomPermissions()
      const token = makeToken('KITCHEN')
      const res = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when WAITER role has no creditPacks:delete permission', async () => {
      clearCustomPermissions()
      const token = makeToken('WAITER')
      const res = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when VIEWER role has no creditPacks:delete permission', async () => {
      clearCustomPermissions()
      const token = makeToken('VIEWER')
      const res = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when CASHIER role has no creditPacks:delete permission', async () => {
      clearCustomPermissions()
      const token = makeToken('CASHIER')
      const res = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 204 when OWNER role has creditPacks:delete via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:delete'])
      const token = makeToken('OWNER')
      const res = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(204)
    })

    it('should return 204 when ADMIN role has creditPacks:delete via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:delete'])
      const token = makeToken('ADMIN')
      const res = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(204)
    })

    it('should return 204 when MANAGER role deletes via default permissions (creditPacks:* granted in 328ad01e)', async () => {
      // MANAGER holds creditPacks:* by default since 328ad01e.
      clearCustomPermissions()
      const token = makeToken('MANAGER')
      const res = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(204)
    })

    it('should return 403 when CASHIER role only has creditPacks:read via custom permissions (not delete)', async () => {
      // CASHIER lacks creditPacks:* in defaults; custom read-only grant must
      // NOT allow delete.
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('CASHIER')
      const res = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should work with cookie-based accessToken', async () => {
      mockCustomPermissions(['creditPacks:delete'])
      const token = makeToken('OWNER')
      const res = await api()
        .delete(`${BASE}/${PACK_ID}`)
        .set('Cookie', [`accessToken=${token}`])
      expect(res.status).toBe(204)
    })
  })

  // ---- GET /credit-packs/purchases ----

  describe('GET /credit-packs/purchases', () => {
    it('should return 401 when no token is provided', async () => {
      const res = await api().get(`${BASE}/purchases`)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 403 when KITCHEN role has no creditPacks:read permission', async () => {
      clearCustomPermissions()
      const token = makeToken('KITCHEN')
      const res = await api().get(`${BASE}/purchases`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW WAITER by default — el mostrador necesita ver los paquetes (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('WAITER')
      const res = await api().get(`${BASE}/purchases`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
    })

    it('should return 403 when VIEWER role has no creditPacks:read permission', async () => {
      clearCustomPermissions()
      const token = makeToken('VIEWER')
      const res = await api().get(`${BASE}/purchases`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW CASHIER by default — el mostrador necesita ver los paquetes (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('CASHIER')
      const res = await api().get(`${BASE}/purchases`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
    })

    it('should return 200 when OWNER role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('OWNER')
      const res = await api().get(`${BASE}/purchases`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('purchases')
      expect(res.body).toHaveProperty('total', 0)
    })

    it('should return 200 when ADMIN role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('ADMIN')
      const res = await api().get(`${BASE}/purchases`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('purchases')
    })

    // CASHIER exercises the custom-grant path (MANAGER holds creditPacks:* by
    // default since 328ad01e — see note on the GET list test).
    it('should return 200 when CASHIER role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('CASHIER')
      const res = await api().get(`${BASE}/purchases`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('purchases')
    })

    it('should work with cookie-based accessToken', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('OWNER')
      const res = await api()
        .get(`${BASE}/purchases`)
        .set('Cookie', [`accessToken=${token}`])
      expect(res.status).toBe(200)
    })
  })

  // ---- GET /credit-packs/purchases/:customerId ----

  describe('GET /credit-packs/purchases/:customerId', () => {
    it('should return 401 when no token is provided', async () => {
      const res = await api().get(`${BASE}/purchases/${CUSTOMER_ID}`)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 403 when KITCHEN role has no creditPacks:read permission', async () => {
      clearCustomPermissions()
      const token = makeToken('KITCHEN')
      const res = await api().get(`${BASE}/purchases/${CUSTOMER_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW WAITER by default — el mostrador necesita ver los paquetes (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('WAITER')
      const res = await api().get(`${BASE}/purchases/${CUSTOMER_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
    })

    it('should return 403 when VIEWER role has no creditPacks:read permission', async () => {
      clearCustomPermissions()
      const token = makeToken('VIEWER')
      const res = await api().get(`${BASE}/purchases/${CUSTOMER_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW CASHIER by default — el mostrador necesita ver los paquetes (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('CASHIER')
      const res = await api().get(`${BASE}/purchases/${CUSTOMER_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
    })

    it('should return 200 when OWNER role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('OWNER')
      const res = await api().get(`${BASE}/purchases/${CUSTOMER_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('purchases')
      expect(res.body).toHaveProperty('total', 0)
    })

    it('should return 200 when ADMIN role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('ADMIN')
      const res = await api().get(`${BASE}/purchases/${CUSTOMER_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('purchases')
    })

    // CASHIER exercises the custom-grant path (MANAGER holds creditPacks:* by
    // default since 328ad01e — see note on the GET list test).
    it('should return 200 when CASHIER role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('CASHIER')
      const res = await api().get(`${BASE}/purchases/${CUSTOMER_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('purchases')
    })

    it('should work with cookie-based accessToken', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('OWNER')
      const res = await api()
        .get(`${BASE}/purchases/${CUSTOMER_ID}`)
        .set('Cookie', [`accessToken=${token}`])
      expect(res.status).toBe(200)
    })
  })

  // ---- GET /credit-packs/transactions ----

  describe('GET /credit-packs/transactions', () => {
    it('should return 401 when no token is provided', async () => {
      const res = await api().get(`${BASE}/transactions`)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 403 when KITCHEN role has no creditPacks:read permission', async () => {
      clearCustomPermissions()
      const token = makeToken('KITCHEN')
      const res = await api().get(`${BASE}/transactions`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW WAITER by default — el mostrador necesita ver los paquetes (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('WAITER')
      const res = await api().get(`${BASE}/transactions`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
    })

    it('should return 403 when VIEWER role has no creditPacks:read permission', async () => {
      clearCustomPermissions()
      const token = makeToken('VIEWER')
      const res = await api().get(`${BASE}/transactions`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW CASHIER by default — el mostrador necesita ver los paquetes (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('CASHIER')
      const res = await api().get(`${BASE}/transactions`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
    })

    it('should return 200 when OWNER role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('OWNER')
      const res = await api().get(`${BASE}/transactions`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('transactions')
      expect(res.body).toHaveProperty('total', 0)
    })

    it('should return 200 when ADMIN role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('ADMIN')
      const res = await api().get(`${BASE}/transactions`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('transactions')
    })

    // CASHIER exercises the custom-grant path (MANAGER holds creditPacks:* by
    // default since 328ad01e — see note on the GET list test).
    it('should return 200 when CASHIER role has creditPacks:read via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('CASHIER')
      const res = await api().get(`${BASE}/transactions`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('transactions')
    })

    it('should work with cookie-based accessToken', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('OWNER')
      const res = await api()
        .get(`${BASE}/transactions`)
        .set('Cookie', [`accessToken=${token}`])
      expect(res.status).toBe(200)
    })
  })

  // ---- POST /credit-packs/balances/:balanceId/redeem ----

  describe('POST /credit-packs/balances/:balanceId/redeem', () => {
    const redeemBody = { reason: 'Manual redemption' }

    it('should return 401 when no token is provided', async () => {
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).send(redeemBody)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 403 when KITCHEN role has no creditPacks:redeem permission', async () => {
      clearCustomPermissions()
      const token = makeToken('KITCHEN')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send(redeemBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW WAITER by default — canjear la clase ya pagada es operar, no administrar (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('WAITER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send(redeemBody)
      expect(res.status).toBe(200)
    })

    it('should return 403 when VIEWER role has no creditPacks:redeem permission', async () => {
      clearCustomPermissions()
      const token = makeToken('VIEWER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send(redeemBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should ALLOW CASHIER by default — canjear la clase ya pagada es operar, no administrar (founder 2026-08-16)', async () => {
      clearCustomPermissions()
      const token = makeToken('CASHIER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send(redeemBody)
      expect(res.status).toBe(200)
    })

    it('should return 200 when OWNER role has creditPacks:redeem via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:redeem'])
      const token = makeToken('OWNER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send(redeemBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('type', 'REDEEM')
    })

    it('should return 200 when ADMIN role has creditPacks:redeem via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:redeem'])
      const token = makeToken('ADMIN')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send(redeemBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('type', 'REDEEM')
    })

    it('should return 200 when MANAGER role redeems via default permissions (creditPacks:* granted in 328ad01e)', async () => {
      // MANAGER holds creditPacks:* by default since 328ad01e.
      clearCustomPermissions()
      const token = makeToken('MANAGER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send(redeemBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('type', 'REDEEM')
    })

    it('should return 403 when KITCHEN role only has creditPacks:read via custom permissions (not redeem)', async () => {
      // Leer NO es canjear: un grant de sólo lectura no alcanza para consumir un crédito.
      // Se usa KITCHEN y ya no CASHIER porque desde 2026-08-16 el mostrador trae
      // `creditPacks:redeem` por default (merge mode: el custom suma, nunca resta).
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('KITCHEN')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send(redeemBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should work with cookie-based accessToken', async () => {
      mockCustomPermissions(['creditPacks:redeem'])
      const token = makeToken('OWNER')
      const res = await api()
        .post(`${BASE}/balances/${BALANCE_ID}/redeem`)
        .set('Cookie', [`accessToken=${token}`])
        .send(redeemBody)
      expect(res.status).toBe(200)
    })

    it('should return 200 with empty body (reason is optional for redeem)', async () => {
      mockCustomPermissions(['creditPacks:redeem'])
      const token = makeToken('OWNER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send({})
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('type', 'REDEEM')
    })
  })

  // ---- POST /credit-packs/balances/:balanceId/adjust ----

  describe('POST /credit-packs/balances/:balanceId/adjust', () => {
    const validAdjustBody = { quantity: 3, reason: 'Manual adjustment' }

    it('should return 401 when no token is provided', async () => {
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/adjust`).send(validAdjustBody)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 403 when KITCHEN role has no creditPacks:update permission', async () => {
      clearCustomPermissions()
      const token = makeToken('KITCHEN')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/adjust`).set('Authorization', `Bearer ${token}`).send(validAdjustBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when WAITER role has no creditPacks:update permission', async () => {
      clearCustomPermissions()
      const token = makeToken('WAITER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/adjust`).set('Authorization', `Bearer ${token}`).send(validAdjustBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when VIEWER role has no creditPacks:update permission', async () => {
      clearCustomPermissions()
      const token = makeToken('VIEWER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/adjust`).set('Authorization', `Bearer ${token}`).send(validAdjustBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when CASHIER role has no creditPacks:update permission', async () => {
      clearCustomPermissions()
      const token = makeToken('CASHIER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/adjust`).set('Authorization', `Bearer ${token}`).send(validAdjustBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 200 when OWNER role has creditPacks:update via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/adjust`).set('Authorization', `Bearer ${token}`).send(validAdjustBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('type', 'ADJUST')
    })

    it('should return 200 when ADMIN role has creditPacks:update via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('ADMIN')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/adjust`).set('Authorization', `Bearer ${token}`).send(validAdjustBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('type', 'ADJUST')
    })

    it('should return 200 when MANAGER role adjusts via default permissions (creditPacks:* granted in 328ad01e)', async () => {
      // MANAGER holds creditPacks:* by default since 328ad01e.
      clearCustomPermissions()
      const token = makeToken('MANAGER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/adjust`).set('Authorization', `Bearer ${token}`).send(validAdjustBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('type', 'ADJUST')
    })

    it('should return 403 when CASHIER role only has creditPacks:read via custom permissions (not update)', async () => {
      // CASHIER lacks creditPacks:* in defaults; custom read-only grant must
      // NOT allow adjust (requires creditPacks:update).
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('CASHIER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/adjust`).set('Authorization', `Bearer ${token}`).send(validAdjustBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should work with cookie-based accessToken', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api()
        .post(`${BASE}/balances/${BALANCE_ID}/adjust`)
        .set('Cookie', [`accessToken=${token}`])
        .send(validAdjustBody)
      expect(res.status).toBe(200)
    })

    // Zod validation tests for adjust
    it('should return 400 when quantity is 0', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api()
        .post(`${BASE}/balances/${BALANCE_ID}/adjust`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: 0, reason: 'Test' })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
      expect(res.body.message).toMatch(/cantidad|0/i)
    })

    it('should return 400 when reason is missing', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/adjust`).set('Authorization', `Bearer ${token}`).send({ quantity: 5 })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
      expect(res.body.message).toBe('Error de validación: Escribe la razón')
    })

    it('should return 400 when reason is empty string', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api()
        .post(`${BASE}/balances/${BALANCE_ID}/adjust`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: 2, reason: '' })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
    })

    it('should return 400 when body is empty', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api().post(`${BASE}/balances/${BALANCE_ID}/adjust`).set('Authorization', `Bearer ${token}`).send({})
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
    })

    it('should accept negative quantity (for balance decrease)', async () => {
      mockCustomPermissions(['creditPacks:update'])
      const token = makeToken('OWNER')
      const res = await api()
        .post(`${BASE}/balances/${BALANCE_ID}/adjust`)
        .set('Authorization', `Bearer ${token}`)
        .send({ quantity: -2, reason: 'Correction' })
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('type', 'ADJUST')
    })
  })

  // ---- POST /credit-packs/purchases/:purchaseId/refund ----

  describe('POST /credit-packs/purchases/:purchaseId/refund', () => {
    const validRefundBody = { reason: 'Customer requested refund' }

    it('should return 401 when no token is provided', async () => {
      const res = await api().post(`${BASE}/purchases/${PURCHASE_ID}/refund`).send(validRefundBody)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 403 when KITCHEN role has no creditPacks:delete permission', async () => {
      clearCustomPermissions()
      const token = makeToken('KITCHEN')
      const res = await api().post(`${BASE}/purchases/${PURCHASE_ID}/refund`).set('Authorization', `Bearer ${token}`).send(validRefundBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when WAITER role has no creditPacks:delete permission', async () => {
      clearCustomPermissions()
      const token = makeToken('WAITER')
      const res = await api().post(`${BASE}/purchases/${PURCHASE_ID}/refund`).set('Authorization', `Bearer ${token}`).send(validRefundBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when VIEWER role has no creditPacks:delete permission', async () => {
      clearCustomPermissions()
      const token = makeToken('VIEWER')
      const res = await api().post(`${BASE}/purchases/${PURCHASE_ID}/refund`).set('Authorization', `Bearer ${token}`).send(validRefundBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 403 when CASHIER role has no creditPacks:delete permission', async () => {
      clearCustomPermissions()
      const token = makeToken('CASHIER')
      const res = await api().post(`${BASE}/purchases/${PURCHASE_ID}/refund`).set('Authorization', `Bearer ${token}`).send(validRefundBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should return 200 when OWNER role has creditPacks:delete via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:delete'])
      const token = makeToken('OWNER')
      const res = await api().post(`${BASE}/purchases/${PURCHASE_ID}/refund`).set('Authorization', `Bearer ${token}`).send(validRefundBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('refunded', true)
    })

    it('should return 200 when ADMIN role has creditPacks:delete via custom permissions', async () => {
      mockCustomPermissions(['creditPacks:delete'])
      const token = makeToken('ADMIN')
      const res = await api().post(`${BASE}/purchases/${PURCHASE_ID}/refund`).set('Authorization', `Bearer ${token}`).send(validRefundBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('refunded', true)
    })

    it('should return 200 when MANAGER role refunds via default permissions (creditPacks:* granted in 328ad01e)', async () => {
      // MANAGER holds creditPacks:* by default since 328ad01e.
      clearCustomPermissions()
      const token = makeToken('MANAGER')
      const res = await api().post(`${BASE}/purchases/${PURCHASE_ID}/refund`).set('Authorization', `Bearer ${token}`).send(validRefundBody)
      expect(res.status).toBe(200)
      expect(res.body).toHaveProperty('refunded', true)
    })

    it('should return 403 when CASHIER role only has creditPacks:read via custom permissions (not delete)', async () => {
      // CASHIER lacks creditPacks:* in defaults; custom read-only grant must
      // NOT allow refund (requires creditPacks:delete).
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('CASHIER')
      const res = await api().post(`${BASE}/purchases/${PURCHASE_ID}/refund`).set('Authorization', `Bearer ${token}`).send(validRefundBody)
      expect(res.status).toBe(403)
      expect(res.body).toHaveProperty('error', 'Forbidden')
    })

    it('should work with cookie-based accessToken', async () => {
      mockCustomPermissions(['creditPacks:delete'])
      const token = makeToken('OWNER')
      const res = await api()
        .post(`${BASE}/purchases/${PURCHASE_ID}/refund`)
        .set('Cookie', [`accessToken=${token}`])
        .send(validRefundBody)
      expect(res.status).toBe(200)
    })

    // Zod validation tests for refund
    it('should return 400 when reason is missing', async () => {
      mockCustomPermissions(['creditPacks:delete'])
      const token = makeToken('OWNER')
      const res = await api().post(`${BASE}/purchases/${PURCHASE_ID}/refund`).set('Authorization', `Bearer ${token}`).send({})
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
      expect(res.body.message).toBe('Error de validación: Escribe la razón')
    })

    it('should return 400 when reason is empty string', async () => {
      mockCustomPermissions(['creditPacks:delete'])
      const token = makeToken('OWNER')
      const res = await api().post(`${BASE}/purchases/${PURCHASE_ID}/refund`).set('Authorization', `Bearer ${token}`).send({ reason: '' })
      expect(res.status).toBe(400)
      expect(res.body).toHaveProperty('message')
    })
  })

  describe('PUT /credit-packs/purchases/:purchaseId/expiration', () => {
    const cuerpo = { expiresOn: '2027-01-08', reason: 'Lo compró antes', lastSeenUpdatedAt: '2026-12-22T15:00:00.000Z' }
    const cambiar = (role: string, body: object = cuerpo) =>
      api()
        .put(`${BASE}/purchases/${PURCHASE_ID}/expiration`)
        .set('Authorization', `Bearer ${makeToken(role)}`)
        .send(body)

    it('sin sesión: 401', async () => {
      expect((await api().put(`${BASE}/purchases/${PURCHASE_ID}/expiration`).send(cuerpo)).status).toBe(401)
    })

    it.each(['KITCHEN', 'WAITER', 'VIEWER', 'CASHIER'])('%s, sin creditPacks:update: 403', async role => {
      clearCustomPermissions()
      expect((await cambiar(role)).status).toBe(403)
    })

    it('con creditPacks:update: 200', async () => {
      mockCustomPermissions(['creditPacks:update'])
      expect((await cambiar('MANAGER')).status).toBe(200)
    })

    it.each([{ expiresOn: '08/01/2027' }, { reason: '   ' }, { lastSeenUpdatedAt: undefined }])('un dato mal (%j): 400', async mal => {
      mockCustomPermissions(['creditPacks:update'])
      expect((await cambiar('MANAGER', { ...cuerpo, ...mal })).status).toBe(400)
    })
  })

  // ---- Route mounting and token edge cases ----

  describe('Route mounting and malformed tokens', () => {
    it('should return 401 for malformed JWT token', async () => {
      const res = await api().get(BASE).set('Authorization', 'Bearer invalid.token.here')
      expect(res.status).toBe(401)
      expect(res.body).toMatchObject({ error: 'Unauthorized', message: 'Invalid token' })
    })

    it('should verify routes are mounted under correct path', async () => {
      mockCustomPermissions(['creditPacks:read'])
      const token = makeToken('OWNER')

      // Verify correct path works
      const validRes = await api().get(BASE).set('Authorization', `Bearer ${token}`)
      expect(validRes.status).toBe(200)

      // Verify incorrect path returns 404
      const invalidRes = await api().get('/api/v1/wrong/path/credit-packs').set('Authorization', `Bearer ${token}`)
      expect(invalidRes.status).toBe(404)
    })

    it('should return 401 when expired token is used', async () => {
      const expiredToken = jwt.sign(
        {
          sub: 'test-user',
          orgId: 'test-org',
          venueId: VENUE_ID,
          role: 'OWNER',
          exp: Math.floor(Date.now() / 1000) - 60, // expired 60 seconds ago
        },
        process.env.ACCESS_TOKEN_SECRET || TEST_SECRET,
      )
      const res = await api().get(BASE).set('Authorization', `Bearer ${expiredToken}`)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
    })

    it('should return 401 when no Authorization header or cookie is set', async () => {
      const res = await api().get(BASE)
      expect(res.status).toBe(401)
      expect(res.body).toHaveProperty('error', 'Unauthorized')
      expect(res.body).toHaveProperty('message', 'No authentication token provided')
    })
  })

  // ---- SUPERADMIN bypass tests ----

  describe('SUPERADMIN role bypass', () => {
    beforeEach(() => simularSuperadminReal())

    it('should grant access to GET /credit-packs for SUPERADMIN via DB lookup', async () => {
      // SUPERADMIN is detected via prisma.staffVenue.findFirst returning a record
      // hz:89b928ef:D1: clearCustomPermissions() deja staffVenue.findFirst en null; va ANTES, o la base dice «ya no es SUPERADMIN» (401).
      clearCustomPermissions()
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-superadmin' })
      const token = makeToken('SUPERADMIN')
      const res = await api().get(BASE).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(200)
    })

    it('should grant access to POST /credit-packs for SUPERADMIN via DB lookup', async () => {
      // hz:89b928ef:D1: clearCustomPermissions() deja staffVenue.findFirst en null; va ANTES, o la base dice «ya no es SUPERADMIN» (401).
      clearCustomPermissions()
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-superadmin' })
      const token = makeToken('SUPERADMIN')
      const res = await api()
        .post(BASE)
        .set('Authorization', `Bearer ${token}`)
        .send({
          name: 'SA Pack',
          price: 100,
          items: [{ productId: 'prod-1', quantity: 1 }],
        })
      expect(res.status).toBe(201)
    })

    it('should grant access to DELETE /credit-packs/:packId for SUPERADMIN via DB lookup', async () => {
      // hz:89b928ef:D1: clearCustomPermissions() deja staffVenue.findFirst en null; va ANTES, o la base dice «ya no es SUPERADMIN» (401).
      clearCustomPermissions()
      prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-superadmin' })
      const token = makeToken('SUPERADMIN')
      const res = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
      expect(res.status).toBe(204)
    })
  })

  // ---- Cross-role access summary ----

  describe('Role access matrix (comprehensive)', () => {
    // Desde 2026-08-16 (decisión del founder) el MOSTRADOR —CASHIER y WAITER— trae por
    // default `creditPacks:read`, `:sell` y `:redeem`: en gym/estética/spa el paquete ES
    // la venta principal. Lo que NO trae es el CATÁLOGO (create/update/delete) ni las
    // correcciones de saldo (adjust) ni el reembolso. Por eso ya no está en esta lista.
    const rolesWithoutAccess = ['KITCHEN', 'VIEWER']

    rolesWithoutAccess.forEach(role => {
      it(`should deny ${role} access to GET /credit-packs without custom permissions`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api().get(BASE).set('Authorization', `Bearer ${token}`)
        expect(res.status).toBe(403)
      })

      it(`should deny ${role} access to POST /credit-packs without custom permissions`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api()
          .post(BASE)
          .set('Authorization', `Bearer ${token}`)
          .send({
            name: 'Test',
            price: 100,
            items: [{ productId: 'p1', quantity: 1 }],
          })
        expect(res.status).toBe(403)
      })

      it(`should deny ${role} access to PATCH /credit-packs/:packId without custom permissions`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send({ name: 'Updated' })
        expect(res.status).toBe(403)
      })

      it(`should deny ${role} access to DELETE /credit-packs/:packId without custom permissions`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
        expect(res.status).toBe(403)
      })

      it(`should deny ${role} access to GET /credit-packs/purchases without custom permissions`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api().get(`${BASE}/purchases`).set('Authorization', `Bearer ${token}`)
        expect(res.status).toBe(403)
      })

      it(`should deny ${role} access to GET /credit-packs/transactions without custom permissions`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api().get(`${BASE}/transactions`).set('Authorization', `Bearer ${token}`)
        expect(res.status).toBe(403)
      })

      it(`should deny ${role} access to POST /balances/:balanceId/redeem without custom permissions`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send({})
        expect(res.status).toBe(403)
      })

      it(`should deny ${role} access to POST /balances/:balanceId/adjust without custom permissions`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api()
          .post(`${BASE}/balances/${BALANCE_ID}/adjust`)
          .set('Authorization', `Bearer ${token}`)
          .send({ quantity: 1, reason: 'test' })
        expect(res.status).toBe(403)
      })

      it(`should deny ${role} access to POST /purchases/:purchaseId/refund without custom permissions`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api()
          .post(`${BASE}/purchases/${PURCHASE_ID}/refund`)
          .set('Authorization', `Bearer ${token}`)
          .send({ reason: 'test' })
        expect(res.status).toBe(403)
      })

      it(`should allow ${role} access to GET /credit-packs WITH creditPacks:read custom permission`, async () => {
        mockCustomPermissions(['creditPacks:read'])
        const token = makeToken(role)
        const res = await api().get(BASE).set('Authorization', `Bearer ${token}`)
        expect(res.status).toBe(200)
      })
    })

    // ---- El MOSTRADOR: opera con los paquetes, NO administra el catálogo ----
    // (decisión del founder, 2026-08-16 — auditoría de permisos de piso, casos #5/#6/#7)
    const counterRoles = ['CASHIER', 'WAITER']

    counterRoles.forEach(role => {
      it(`should ALLOW ${role} to GET /credit-packs by default (ver qué paquetes vende)`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api().get(BASE).set('Authorization', `Bearer ${token}`)
        expect(res.status).toBe(200)
      })

      it(`should ALLOW ${role} to POST /balances/:balanceId/redeem by default (canjear la clase ya pagada)`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send({})
        expect(res.status).toBe(200)
      })

      it(`🔴 should DENY ${role} POST /credit-packs — crear un paquete es CATÁLOGO`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api()
          .post(BASE)
          .set('Authorization', `Bearer ${token}`)
          .send({ name: 'Test', price: 100, items: [{ productId: 'p1', quantity: 1 }] })
        expect(res.status).toBe(403)
      })

      it(`🔴 should DENY ${role} PATCH /credit-packs/:packId — editar precio/sesiones es CATÁLOGO`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send({ name: 'Updated' })
        expect(res.status).toBe(403)
      })

      it(`🔴 should DENY ${role} DELETE /credit-packs/:packId`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
        expect(res.status).toBe(403)
      })

      it(`🔴 should DENY ${role} POST /balances/:balanceId/adjust — corregir un saldo a mano es administrar`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api()
          .post(`${BASE}/balances/${BALANCE_ID}/adjust`)
          .set('Authorization', `Bearer ${token}`)
          .send({ quantity: 1, reason: 'test' })
        expect(res.status).toBe(403)
      })

      it(`🔴 should DENY ${role} POST /purchases/:purchaseId/refund — devolver dinero se queda en MANAGER+`, async () => {
        clearCustomPermissions()
        const token = makeToken(role)
        const res = await api()
          .post(`${BASE}/purchases/${PURCHASE_ID}/refund`)
          .set('Authorization', `Bearer ${token}`)
          .send({ reason: 'test' })
        expect(res.status).toBe(403)
      })
    })

    const rolesWithCustomWrite = ['OWNER', 'ADMIN']

    rolesWithCustomWrite.forEach(role => {
      it(`should allow ${role} full CRUD access with all creditPacks permissions`, async () => {
        mockCustomPermissions(['creditPacks:read', 'creditPacks:create', 'creditPacks:update', 'creditPacks:redeem', 'creditPacks:delete'])
        const token = makeToken(role)

        // GET list
        const listRes = await api().get(BASE).set('Authorization', `Bearer ${token}`)
        expect(listRes.status).toBe(200)

        // POST create
        const createRes = await api()
          .post(BASE)
          .set('Authorization', `Bearer ${token}`)
          .send({
            name: 'Full Pack',
            price: 200,
            items: [{ productId: 'prod-1', quantity: 3 }],
          })
        expect(createRes.status).toBe(201)

        // GET by id
        const getRes = await api().get(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
        expect(getRes.status).toBe(200)

        // PATCH update
        const updateRes = await api().patch(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`).send({ name: 'Updated Pack' })
        expect(updateRes.status).toBe(200)

        // DELETE
        const deleteRes = await api().delete(`${BASE}/${PACK_ID}`).set('Authorization', `Bearer ${token}`)
        expect(deleteRes.status).toBe(204)

        // GET purchases
        const purchasesRes = await api().get(`${BASE}/purchases`).set('Authorization', `Bearer ${token}`)
        expect(purchasesRes.status).toBe(200)

        // GET customer purchases
        const custPurchasesRes = await api().get(`${BASE}/purchases/${CUSTOMER_ID}`).set('Authorization', `Bearer ${token}`)
        expect(custPurchasesRes.status).toBe(200)

        // GET transactions
        const txnRes = await api().get(`${BASE}/transactions`).set('Authorization', `Bearer ${token}`)
        expect(txnRes.status).toBe(200)

        // POST redeem
        const redeemRes = await api().post(`${BASE}/balances/${BALANCE_ID}/redeem`).set('Authorization', `Bearer ${token}`).send({})
        expect(redeemRes.status).toBe(200)

        // POST adjust
        const adjustRes = await api()
          .post(`${BASE}/balances/${BALANCE_ID}/adjust`)
          .set('Authorization', `Bearer ${token}`)
          .send({ quantity: 1, reason: 'test' })
        expect(adjustRes.status).toBe(200)

        // POST refund
        const refundRes = await api()
          .post(`${BASE}/purchases/${PURCHASE_ID}/refund`)
          .set('Authorization', `Bearer ${token}`)
          .send({ reason: 'test refund' })
        expect(refundRes.status).toBe(200)
      })
    })
  })
})
