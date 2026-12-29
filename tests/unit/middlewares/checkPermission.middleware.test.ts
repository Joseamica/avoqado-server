/**
 * checkPermission Middleware Tests
 *
 * Tests the core permission middleware that handles:
 * 1. SUPERADMIN bypass
 * 2. Permission resolution with VenueRolePermission
 * 3. Multi-venue support (URL params vs token)
 * 4. Error handling
 */

import { Request, Response, NextFunction } from 'express'
import { StaffRole } from '@prisma/client'
import { checkPermission, checkAnyPermission, checkAllPermissions } from '@/middlewares/checkPermission.middleware'
import * as permisosDelRol from '@/lib/permisosDelRol'
import prisma from '@/utils/prismaClient'
import { logAction } from '@/services/dashboard/activity-log.service'

// Mock dependencies
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    // La persona existe y está ACTIVA (H2: sin eso el resolutor niega). Función normal: sobrevive a los reset de mocks.
    staff: { findUnique: async () => ({ active: true }) },
    staffVenue: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
    },
    venue: {
      findUnique: jest.fn(),
    },
    staffOrganization: {
      findUnique: jest.fn(),
      // Con una fila menor que OWNER, el resolutor pregunta en UNA consulta si es dueña de la org (P2-6). Función
      // normal: nadie lo es en estas pruebas, y sobrevive a los reset de mocks.
      findFirst: async () => null,
    },
    venueRolePermission: {
      findUnique: jest.fn(),
    },
    venueSettings: {
      findUnique: jest.fn(),
    },
    permissionOverride: {
      updateMany: jest.fn(),
      findUnique: jest.fn(),
    },
  },
}))

// A3 (cierre): la bitácora se espía para leer la ruta que escribe (fire-and-forget; nunca toca la base aquí).
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

jest.mock('@/lib/permissions', () => ({
  evaluatePermissionList: jest.fn(),
}))

jest.mock('@/lib/permisosDelRol', () => ({
  SELECT_FILA_DE_ROL: { exactPermissions: true },
  filaConcede: jest.fn(),
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}))

describe('checkPermission Middleware', () => {
  let mockReq: Partial<Request>
  let mockRes: Partial<Response>
  let mockNext: NextFunction
  let jsonMock: jest.Mock
  let statusMock: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()

    jsonMock = jest.fn()
    statusMock = jest.fn(() => mockRes as Response)

    mockReq = {
      params: { venueId: 'venue_123' },
      authContext: {
        userId: 'user_123',
        venueId: 'venue_123',
        orgId: 'org_123',
        role: 'MANAGER',
      },
    } as any

    mockRes = {
      status: statusMock,
      json: jsonMock,
    }

    mockNext = jest.fn()

    // Default: not a superadmin
    ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue(null)
    // Default: el empleado existe en el venue, ACTIVO y con el rol del authContext.
    // Desde 2026-08-18 `resolveUserRoleForVenue` YA NO devuelve el rol del token: lo lee
    // de `StaffVenue`, para poder aplicar el PermissionSet del empleado y para que dar de
    // baja a alguien surta efecto de inmediato (antes seguía trabajando hasta que su
    // token caducara). Los casos que necesitan otra cosa lo sobrescriben abajo.
    ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue({
      role: StaffRole.MANAGER,
      active: true,
      permissionSetId: null,
      permissionSet: null,
    })
    // Default: if venue resolution fallback is needed
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ organizationId: 'org_123' })
    ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValue(null)
    // Default: no custom permissions
    ;(prisma.venueRolePermission.findUnique as jest.Mock).mockResolvedValue(null)
  })

  describe('Authentication Validation', () => {
    it('should return 401 if no authContext', async () => {
      mockReq.authContext = undefined
      const middleware = checkPermission('tpv:read')

      await middleware(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(401)
      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Unauthorized',
        }),
      )
    })

    it('should return 401 if no userId in authContext', async () => {
      ;(mockReq as any).authContext = { venueId: 'venue_123' }
      const middleware = checkPermission('tpv:read')

      await middleware(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(401)
    })

    it('should return 400 if no venueId available', async () => {
      mockReq.params = {}
      ;(mockReq as any).authContext = { userId: 'user_123' }
      const middleware = checkPermission('tpv:read')

      await middleware(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(400)
      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'Venue ID required',
        }),
      )
    })
  })

  describe('SUPERADMIN Bypass', () => {
    it('🔴 el atajo de superadmin sólo cuenta filas ACTIVAS de personas ACTIVAS (Codex, 24-sep)', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValueOnce({ id: 'sv_sa' })
      await checkPermission('admin:nuclear-launch')(mockReq as Request, mockRes as Response, mockNext)
      expect(prisma.staffVenue.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ role: StaffRole.SUPERADMIN, active: true, staff: { active: true } }),
        }),
      )
    })

    it('should allow SUPERADMIN to bypass permission checks', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue({ id: 'sv_superadmin' })

      const middleware = checkPermission('admin:nuclear-launch')

      await middleware(mockReq as Request, mockRes as Response, mockNext)

      expect(mockNext).toHaveBeenCalledWith()
      expect(permisosDelRol.filaConcede).not.toHaveBeenCalled()
    })
  })

  describe('Permission Checks', () => {
    it('should allow access when user has permission', async () => {
      ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(true)

      const middleware = checkPermission('menu:read')

      await middleware(mockReq as Request, mockRes as Response, mockNext)

      expect(permisosDelRol.filaConcede).toHaveBeenCalledWith(StaffRole.MANAGER, null, 'menu:read')
      expect(mockNext).toHaveBeenCalledWith()
    })

    it('should deny access when user lacks permission', async () => {
      ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(false)

      const middleware = checkPermission('admin:delete')

      await middleware(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(403)
      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Forbidden',
          required: 'admin:delete',
        }),
      )
    })

    it('should use custom permissions from VenueRolePermission', async () => {
      const customPerms = ['custom:read', 'custom:write']
      ;(prisma.venueRolePermission.findUnique as jest.Mock).mockResolvedValue({ exactPermissions: customPerms })
      ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(true)

      const middleware = checkPermission('custom:read')

      await middleware(mockReq as Request, mockRes as Response, mockNext)

      expect(permisosDelRol.filaConcede).toHaveBeenCalledWith(StaffRole.MANAGER, { exactPermissions: customPerms }, 'custom:read')
    })
  })

  // hz:14c40593:D7: lo que otra persona hizo sin red (abrir la caja) lo sube la terminal con la sesión de quien está adentro.
  describe('loHizoQuienPuede (hz:14c40593:D7)', () => {
    const tiene = (si: boolean) => (permisosDelRol.filaConcede as jest.Mock).mockReturnValue(si)
    const pedir = (loHizoQuienPuede: jest.Mock) =>
      checkPermission('tpv-shifts:create', { loHizoQuienPuede })(mockReq as Request, mockRes as Response, mockNext)

    it('la sesión tiene el permiso: pasa sin preguntar quién lo hizo', async () => {
      tiene(true)
      const quien = jest.fn()
      await pedir(quien)
      expect(mockNext).toHaveBeenCalledWith()
      expect(quien).not.toHaveBeenCalled()
    })

    it('🔴 la sesión no lo tiene, pero quien lo hizo sí: pasa, sin nota de «permiso negado»', async () => {
      tiene(false)
      const quien = jest.fn().mockResolvedValue(true)
      await pedir(quien)
      expect(quien).toHaveBeenCalledWith(mockReq, 'venue_123')
      expect(mockNext).toHaveBeenCalledWith()
      expect(statusMock).not.toHaveBeenCalled()
    })

    it('🔴 quien lo hizo tampoco puede (o no hay firma): el 403 de siempre', async () => {
      tiene(false)
      await pedir(jest.fn().mockResolvedValue(false))
      expect(statusMock).toHaveBeenCalledWith(403)
      expect(mockNext).not.toHaveBeenCalled()
    })

    it('un error de la base al preguntarlo es 500 (la terminal reintenta), no un 403', async () => {
      tiene(false)
      await pedir(jest.fn().mockRejectedValue(new Error('db down')))
      expect(statusMock).toHaveBeenCalledWith(500)
      expect(mockNext).not.toHaveBeenCalled()
    })
  })

  // hz:1c2e2347:D5: la comanda de un pedido ya pagado: si falta «orders:update», basta «payments:create» cuando la ruta lo confirma.
  describe('otroPermiso (hz:1c2e2347:D5)', () => {
    const tiene = (...perms: string[]) =>
      (permisosDelRol.filaConcede as jest.Mock).mockImplementation((_rol: string, _c: unknown, p: string) => perms.includes(p))

    it('con el permiso de la ruta pasa sin preguntar el caso', async () => {
      tiene('orders:update')
      const basta = jest.fn()
      await checkPermission('orders:update', { otroPermiso: { permiso: 'payments:create', basta } })(
        mockReq as Request,
        mockRes as Response,
        mockNext,
      )
      expect(mockNext).toHaveBeenCalledWith()
      expect(basta).not.toHaveBeenCalled()
    })

    it('🔴 sin él, con el otro permiso y el caso confirmado: pasa (y la ruta recibe la petición y su sucursal)', async () => {
      tiene('payments:create')
      const basta = jest.fn().mockResolvedValue(true)
      await checkPermission('orders:update', { otroPermiso: { permiso: 'payments:create', basta } })(
        mockReq as Request,
        mockRes as Response,
        mockNext,
      )
      expect(basta).toHaveBeenCalledWith(mockReq, 'venue_123')
      expect(mockNext).toHaveBeenCalledWith()
      expect(statusMock).not.toHaveBeenCalled()
    })

    it('🔴 con el otro permiso pero el caso no se cumple (pedido sin pagar): el 403 de siempre, con el permiso de la ruta', async () => {
      tiene('payments:create')
      const basta = jest.fn().mockResolvedValue(false)
      await checkPermission('orders:update', { otroPermiso: { permiso: 'payments:create', basta } })(
        mockReq as Request,
        mockRes as Response,
        mockNext,
      )
      expect(statusMock).toHaveBeenCalledWith(403)
      expect(jsonMock).toHaveBeenCalledWith(expect.objectContaining({ error: 'Forbidden', required: 'orders:update' }))
      expect(mockNext).not.toHaveBeenCalled()
    })

    it('🔴 sin ninguno de los dos: 403 y no se pregunta el caso', async () => {
      tiene('orders:read')
      const basta = jest.fn().mockResolvedValue(true)
      await checkPermission('orders:update', { otroPermiso: { permiso: 'payments:create', basta } })(
        mockReq as Request,
        mockRes as Response,
        mockNext,
      )
      expect(statusMock).toHaveBeenCalledWith(403)
      expect(basta).not.toHaveBeenCalled()
    })

    // hz:310453f8:D2: soltar una venta de vales pide cobrar vales Y cancelar cuentas sin cobrar.
    it.each([
      [['area-tickets:checkout', 'orders:cancel-unpaid'], true],
      [['area-tickets:checkout'], false],
      [['orders:cancel-unpaid'], false],
    ])('varios permisos hacen falta juntos: con %j pasa = %s', async (perms, pasa) => {
      tiene(...perms)
      const permiso = ['area-tickets:checkout', 'orders:cancel-unpaid']
      await checkPermission('area-tickets:cancel', { otroPermiso: { permiso, basta: async () => true } })(
        mockReq as Request,
        mockRes as Response,
        mockNext,
      )
      expect(mockNext).toHaveBeenCalledTimes(pasa ? 1 : 0)
      if (!pasa) expect(jsonMock).toHaveBeenCalledWith(expect.objectContaining({ required: 'area-tickets:cancel' }))
    })

    it('un superadmin pasa como siempre, sin preguntar el caso', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue({ id: 'sv-super' })
      const basta = jest.fn()
      await checkPermission('orders:update', { otroPermiso: { permiso: 'payments:create', basta } })(
        mockReq as Request,
        mockRes as Response,
        mockNext,
      )
      expect(mockNext).toHaveBeenCalledWith()
      expect(basta).not.toHaveBeenCalled()
    })
  })

  describe('Multi-Venue Support', () => {
    it('should use venueId from URL params when different from token', async () => {
      mockReq.params = { venueId: 'different_venue_456' }
      ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue({ role: StaffRole.ADMIN, active: true })
      ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(true)

      const middleware = checkPermission('menu:read')

      await middleware(mockReq as Request, mockRes as Response, mockNext)

      expect(prisma.staffVenue.findUnique).toHaveBeenCalledWith({
        where: {
          staffId_venueId: {
            staffId: 'user_123',
            venueId: 'different_venue_456',
          },
        },
        select: { role: true, active: true, permissionSetId: true, permissionSet: true },
      })
      expect(permisosDelRol.filaConcede).toHaveBeenCalledWith(StaffRole.ADMIN, null, 'menu:read')
    })

    it('should allow org OWNER fallback when no direct StaffVenue exists', async () => {
      mockReq.params = { venueId: 'different_venue_456' }
      ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue(null)
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ organizationId: 'org_123' })
      ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValue({
        role: 'OWNER',
        isActive: true,
      })
      ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(true)

      const middleware = checkPermission('menu:read')

      await middleware(mockReq as Request, mockRes as Response, mockNext)

      expect(permisosDelRol.filaConcede).toHaveBeenCalledWith(StaffRole.OWNER, null, 'menu:read')
      expect(mockNext).toHaveBeenCalledWith()
    })

    it('should return 403 when user has no access to URL venue', async () => {
      mockReq.params = { venueId: 'inaccessible_venue' }
      ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue(null)
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ organizationId: 'org_other' })
      ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValue(null)

      const middleware = checkPermission('menu:read')

      await middleware(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(403)
      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({
          message: 'No access to this venue',
        }),
      )
    })

    // hz:4c6cc82a:D19: la CAJERA tiene la caja abierta y le quitan el acceso. El 403 sin código la caja lo leía como «te falta un
    // permiso» y pedía el PIN del gerente. Con 401 la app renueva, el SERVIDOR lo niega y cierra su sesión con el motivo.
    describe('la app de la caja pide en la sucursal de su propia llave y ya no tiene acceso', () => {
      const puertas = [
        ['checkPermission', () => checkPermission('menu:read')],
        ['checkAnyPermission', () => checkAnyPermission(['menu:read', 'menu:update'])],
        ['checkAllPermissions', () => checkAllPermissions(['menu:read', 'menu:update'])],
      ] as const
      // La llave de la caja (ANDROID, WINDOWS, iOS) va firmada con `origen: 'POS'`; la de la terminal y la del panel no la traen.
      const DE_LA_CAJA = { userId: 'user_123', venueId: 'venue_123', orgId: 'org_123', role: 'CASHIER', origen: 'POS' }
      const pedir = async (puerta: () => ReturnType<typeof checkPermission>, venueId = 'venue_123', llave: object = DE_LA_CAJA) => {
        const req = { originalUrl: `/api/v1/mobile/venues/${venueId}/menu`, params: { venueId }, authContext: llave }
        await puerta()(req as any, mockRes as Response, mockNext)
        expect(mockNext).not.toHaveBeenCalled()
      }

      it.each(puertas)('🔴 %s: 401 «sesión cerrada» con el motivo', async (_n, puerta) => {
        ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue({ role: StaffRole.CASHIER, active: false })

        await pedir(puerta)

        expect(statusMock).toHaveBeenCalledWith(401)
        expect(jsonMock).toHaveBeenCalledWith({
          error: 'Unauthorized',
          code: 'SESSION_CLOSED',
          message: 'Ya no tienes acceso a esta sucursal. Pide a tu gerente que te active o entra con otra cuenta.',
        })
      })

      // La TPV y el panel también llaman a rutas `/mobile/`: cerrarle la sesión a una terminal deja atorado su efectivo.
      it.each([
        ['pide OTRA sucursal: su sesión es buena, no se la saca', 'venue_b', DE_LA_CAJA],
        ['es la terminal', 'venue_123', { ...DE_LA_CAJA, origen: undefined, terminalSerialNumber: 'AVQD-1' }],
        ['es el panel', 'venue_123', { ...DE_LA_CAJA, origen: undefined }],
      ])('🔴 403 de siempre si %s', async (_caso, venueId, llave) => {
        ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue(null)

        await pedir(puertas[0][1], venueId, llave)

        expect(statusMock).toHaveBeenCalledWith(403)
        expect(jsonMock).toHaveBeenCalledWith({ error: 'Forbidden', message: 'No access to this venue' })
      })

      it('🔴 si la base no contesta NO cuenta como baja: nunca 401', async () => {
        ;(prisma.staffVenue.findUnique as jest.Mock).mockRejectedValue(new Error('conexión caída'))

        await pedir(puertas[0][1])

        expect(statusMock).not.toHaveBeenCalledWith(401)
      })
    })

    describe('x-venue-id header (org-scoped endpoints)', () => {
      it('uses x-venue-id header when no URL param is present', async () => {
        // Org-scoped endpoint: URL has no :venueId. Client passes header so the
        // backend evaluates the user's role in THAT venue, not the stale JWT venue.
        mockReq.params = {}
        ;(mockReq as any).headers = { 'x-venue-id': 'venue_from_header' }
        ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue({
          role: StaffRole.MANAGER,
          active: true,
          permissionSetId: null,
          permissionSet: null,
        })
        ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(true)

        const middleware = checkPermission('sim-custody:collect-from-promoter')
        await middleware(mockReq as Request, mockRes as Response, mockNext)

        expect(prisma.staffVenue.findUnique).toHaveBeenCalledWith({
          where: { staffId_venueId: { staffId: 'user_123', venueId: 'venue_from_header' } },
          select: { role: true, active: true, permissionSetId: true, permissionSet: true },
        })
        expect(mockNext).toHaveBeenCalledWith()
      })

      it('URL param wins over x-venue-id header (URL is the most explicit)', async () => {
        mockReq.params = { venueId: 'venue_from_url' }
        ;(mockReq as any).headers = { 'x-venue-id': 'venue_from_header' }
        ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue({
          role: StaffRole.MANAGER,
          active: true,
          permissionSetId: null,
          permissionSet: null,
        })
        ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(true)

        const middleware = checkPermission('menu:read')
        await middleware(mockReq as Request, mockRes as Response, mockNext)

        expect(prisma.staffVenue.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { staffId_venueId: { staffId: 'user_123', venueId: 'venue_from_url' } },
          }),
        )
      })

      it('falls back to JWT venueId when neither URL param nor header is present', async () => {
        mockReq.params = {}
        ;(mockReq as any).headers = {}
        ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(true)

        const middleware = checkPermission('menu:read')
        await middleware(mockReq as Request, mockRes as Response, mockNext)

        // venue_123 comes from authContext.venueId in beforeEach
        expect(permisosDelRol.filaConcede).toHaveBeenCalledWith(StaffRole.MANAGER, null, 'menu:read')
      })

      it('SECURITY: client cannot grant itself a role by sending an arbitrary x-venue-id', async () => {
        // User claims a venue where they have NO StaffVenue row and are not org owner.
        // The DB lookup is the source of truth, so role resolves to null → 403.
        mockReq.params = {}
        ;(mockReq as any).headers = { 'x-venue-id': 'venue_user_cannot_access' }
        ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue(null)
        ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ organizationId: 'org_other' })
        ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValue(null)

        const middleware = checkPermission('sim-custody:collect-from-promoter')
        await middleware(mockReq as Request, mockRes as Response, mockNext)

        expect(statusMock).toHaveBeenCalledWith(403)
        expect(jsonMock).toHaveBeenCalledWith(expect.objectContaining({ message: 'No access to this venue' }))
        expect(mockNext).not.toHaveBeenCalled()
      })

      it('empty x-venue-id header is ignored (falls back to JWT)', async () => {
        mockReq.params = {}
        ;(mockReq as any).headers = { 'x-venue-id': '' }
        ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(true)

        const middleware = checkPermission('menu:read')
        await middleware(mockReq as Request, mockRes as Response, mockNext)

        // Falls back to JWT venue_123 → uses token role MANAGER directly
        expect(permisosDelRol.filaConcede).toHaveBeenCalledWith(StaffRole.MANAGER, null, 'menu:read')
      })
    })
  })

  describe('Error Handling', () => {
    it('should return 500 on unexpected errors', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockRejectedValue(new Error('Database error'))

      const middleware = checkPermission('menu:read')

      await middleware(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(500)
      expect(jsonMock).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'Internal Server Error',
        }),
      )
    })
  })

  describe('PIN de autorización de gerente (override)', () => {
    beforeEach(() => {
      // Por default: el switch APAGADO y sin token en el header.
      ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: false })
      ;(prisma.permissionOverride.updateMany as jest.Mock).mockResolvedValue({ count: 0 })
      ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(false)
      ;(mockReq as any).headers = {}
      ;(mockReq as any).method = 'POST'
      ;(mockReq as any).originalUrl = '/api/v1/mobile/venues/venue_123/orders/o1/merge'
    })

    // 1. NUEVO
    it('switch OFF → el 403 NO lleva overridable', async () => {
      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(403)
      const body = jsonMock.mock.calls[0][0]
      expect(body).toEqual({
        error: 'Forbidden',
        message: "Permission 'orders:merge' required",
        required: 'orders:merge',
        userRole: 'MANAGER',
      })
      expect(body.overridable).toBeUndefined()
      expect(mockNext).not.toHaveBeenCalled()
    })

    it('switch ON → el 403 lleva overridable: true SIN perder ningún campo viejo', async () => {
      ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(403)
      expect(jsonMock).toHaveBeenCalledWith({
        error: 'Forbidden',
        message: "Permission 'orders:merge' required",
        required: 'orders:merge',
        userRole: 'MANAGER',
        overridable: true,
      })
    })

    it('🔴 el 403 de MEMBRESÍA nunca lleva overridable (ningún PIN arregla no pertenecer al venue)', async () => {
      ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })
      ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue(null)
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ organizationId: 'org_999' })
      ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValue(null)
      ;(mockReq as any).authContext = { userId: 'user_123', venueId: 'otro_venue', orgId: 'org_123', role: undefined }

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(403)
      expect(jsonMock).toHaveBeenCalledWith({ error: 'Forbidden', message: 'No access to this venue' })
    })

    /**
     * 🔴 Este test fijaba lo contrario hasta 2026-08-16: con el switch APAGADO
     * (el default de este describe) daba por bueno el token. Documentaba el bug
     * — el server aceptaba autorizaciones en negocios que nunca activaron la
     * función. Ahora el switch es la puerta, así que los casos del token tienen
     * que encenderlo explícitamente.
     */
    it('switch OFF → un token válido en el header TAMPOCO deja pasar', async () => {
      ;(mockReq as any).headers = { 'x-permission-override': 'tok_abc' }
      ;(prisma.permissionOverride.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
      ;(prisma.permissionOverride.findUnique as jest.Mock).mockResolvedValue({ authorizedById: 'sv_manager' })

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      expect(mockNext).not.toHaveBeenCalled()
      expect(statusMock).toHaveBeenCalledWith(403)
      // Y el token NO se marca como usado: apagar el switch no puede quemar los
      // tokens de quien alcanzó a pedirlos.
      expect(prisma.permissionOverride.updateMany).not.toHaveBeenCalled()
    })

    it('token válido en el header → deja pasar y expone quién autorizó', async () => {
      ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })
      ;(mockReq as any).headers = { 'x-permission-override': 'tok_abc' }
      ;(prisma.permissionOverride.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
      ;(prisma.permissionOverride.findUnique as jest.Mock).mockResolvedValue({ authorizedById: 'sv_manager' })

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      expect(mockNext).toHaveBeenCalled()
      expect(statusMock).not.toHaveBeenCalled()
      expect((mockReq as any).authContext.overrideAuthorizedBy).toBe('sv_manager')
    })

    describe('🔴 A3 (cierre): la ruta que se guarda va SIN query string (un código de tarjeta en la URL no llega a la base)', () => {
      const CON_SECRETO = '/api/v1/mobile/venues/venue_123/gift-cards/lookup?code=K7QZ-ABCD-EFGH-JKMN-P'
      const SIN_QUERY = '/api/v1/mobile/venues/venue_123/gift-cards/lookup'

      it('override consumido: consumedRoute y la bitácora PERMISSION_OVERRIDE_USED', async () => {
        ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })
        ;(mockReq as any).headers = { 'x-permission-override': 'tok_abc' }
        ;(mockReq as any).originalUrl = CON_SECRETO
        ;(prisma.permissionOverride.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
        ;(prisma.permissionOverride.findUnique as jest.Mock).mockResolvedValue({ authorizedById: 'sv_manager' })

        await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

        expect((prisma.permissionOverride.updateMany as jest.Mock).mock.calls[0][0].data.consumedRoute).toBe(`POST ${SIN_QUERY}`)
        const usado = (logAction as jest.Mock).mock.calls.find(([e]) => e.action === 'PERMISSION_OVERRIDE_USED')?.[0]
        expect(usado.data.path).toBe(SIN_QUERY)
        expect(JSON.stringify((logAction as jest.Mock).mock.calls)).not.toContain('K7QZ')
      })

      it('denegado: la bitácora PERMISSION_DENIED tampoco lleva la query', async () => {
        ;(mockReq as any).originalUrl = CON_SECRETO

        await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

        expect(statusMock).toHaveBeenCalledWith(403)
        const negado = (logAction as jest.Mock).mock.calls.find(([e]) => e.action === 'PERMISSION_DENIED')?.[0]
        expect(negado.data.path).toBe(SIN_QUERY)
        expect(JSON.stringify((logAction as jest.Mock).mock.calls)).not.toContain('K7QZ')
      })

      it('sin acceso al negocio: la bitácora de acceso cruzado tampoco lleva la query', async () => {
        ;(mockReq as any).originalUrl = CON_SECRETO
        ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue(null)
        ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue(null)
        ;(mockReq as any).params = { venueId: 'venue_ajeno' }

        await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

        expect(statusMock).toHaveBeenCalledWith(403)
        expect(JSON.stringify((logAction as jest.Mock).mock.calls)).not.toContain('K7QZ')
      })
    })

    it('el consumo exige token + venue + permiso, sin usar y sin expirar', async () => {
      ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })
      ;(mockReq as any).headers = { 'x-permission-override': 'tok_abc' }
      ;(prisma.permissionOverride.updateMany as jest.Mock).mockResolvedValue({ count: 1 })
      ;(prisma.permissionOverride.findUnique as jest.Mock).mockResolvedValue({ authorizedById: 'sv_manager' })

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      const where = (prisma.permissionOverride.updateMany as jest.Mock).mock.calls[0][0].where
      expect(where).toMatchObject({
        token: 'tok_abc',
        venueId: 'venue_123',
        permission: 'orders:merge',
        consumedAt: null,
      })
      expect(where.expiresAt.gt).toBeInstanceOf(Date)
    })

    it('🔴 token ya usado o expirado (count 0) → 403, NO pasa', async () => {
      ;(mockReq as any).headers = { 'x-permission-override': 'tok_usado' }
      ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })
      ;(prisma.permissionOverride.updateMany as jest.Mock).mockResolvedValue({ count: 0 })

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      expect(mockNext).not.toHaveBeenCalled()
      expect(statusMock).toHaveBeenCalledWith(403)
      expect(jsonMock.mock.calls[0][0]).toMatchObject({ required: 'orders:merge', overridable: true })
    })

    it('token de OTRO permiso no sirve (el WHERE lo filtra → count 0 → 403)', async () => {
      ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })
      ;(mockReq as any).headers = { 'x-permission-override': 'tok_de_refund' }
      ;(prisma.permissionOverride.updateMany as jest.Mock).mockResolvedValue({ count: 0 })

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(403)
      expect((prisma.permissionOverride.updateMany as jest.Mock).mock.calls[0][0].where.permission).toBe('orders:merge')
    })

    it('un fallo al leer el switch NO convierte el 403 en 500', async () => {
      ;(prisma.venueSettings.findUnique as jest.Mock).mockRejectedValue(new Error('db down'))

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(403)
      expect(statusMock).not.toHaveBeenCalledWith(500)
    })

    it('un fallo al consumir el token NO convierte el 403 en 500', async () => {
      // 🔴 El switch ENCENDIDO es parte del caso: con el default OFF de este
      // describe, el consumo ni siquiera llega al updateMany que aquí se hace
      // fallar, y el test pasaba sin probar nada de lo que su nombre promete.
      ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })
      ;(mockReq as any).headers = { 'x-permission-override': 'tok_abc' }
      ;(prisma.permissionOverride.updateMany as jest.Mock).mockRejectedValue(new Error('db down'))

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      // Se intentó de verdad: si esto no se cumple, el resto del test es humo.
      expect(prisma.permissionOverride.updateMany).toHaveBeenCalled()
      expect(statusMock).toHaveBeenCalledWith(403)
      expect(statusMock).not.toHaveBeenCalledWith(500)
      expect(mockNext).not.toHaveBeenCalled()
    })

    // D4 (Codex r1 #4): una venta puede necesitar dos aprobaciones (cortesía y descuento). Cada revisión gasta sólo SU token.
    it('varios tokens separados por coma: usa el que es de ESTE permiso y no toca los demás', async () => {
      ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })
      ;(mockReq as any).headers = { 'x-permission-override': 'tok_cortesia, tok_descuento' }
      ;(prisma.permissionOverride.updateMany as jest.Mock).mockImplementation(async ({ where }: any) => ({
        count: where.token === 'tok_descuento' ? 1 : 0,
      }))
      ;(prisma.permissionOverride.findUnique as jest.Mock).mockResolvedValue({ authorizedById: 'sv_gerente' })

      await checkPermission('tpv-orders:discount')(mockReq as Request, mockRes as Response, mockNext)

      expect(mockNext).toHaveBeenCalled()
      expect(statusMock).not.toHaveBeenCalled()
      expect((mockReq as any).authContext.overrideAuthorizedBy).toBe('sv_gerente')
      const intentos = (prisma.permissionOverride.updateMany as jest.Mock).mock.calls.map(([a]) => a.where)
      expect(intentos.map((w: any) => w.token)).toEqual(['tok_cortesia', 'tok_descuento'])
      expect(intentos.every((w: any) => w.permission === 'tpv-orders:discount')).toBe(true)
      expect((logAction as jest.Mock).mock.calls.some(([e]) => e.action === 'PERMISSION_OVERRIDE_REJECTED')).toBe(false)
    })

    it('varios tokens y ninguno es de este permiso: 403 y UNA sola bitácora de rechazo', async () => {
      ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })
      ;(mockReq as any).headers = { 'x-permission-override': 'tok_a,tok_b' }
      ;(prisma.permissionOverride.updateMany as jest.Mock).mockResolvedValue({ count: 0 })

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      expect(statusMock).toHaveBeenCalledWith(403)
      expect(mockNext).not.toHaveBeenCalled()
      expect((logAction as jest.Mock).mock.calls.filter(([e]) => e.action === 'PERMISSION_OVERRIDE_REJECTED')).toHaveLength(1)
    })

    // 2. REGRESIÓN
    it('con permiso, el override ni se consulta', async () => {
      ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(true)

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      expect(mockNext).toHaveBeenCalled()
      expect(prisma.venueSettings.findUnique).not.toHaveBeenCalled()
      expect(prisma.permissionOverride.updateMany).not.toHaveBeenCalled()
    })

    it('SUPERADMIN sigue pasando sin tocar nada del override', async () => {
      ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue({ id: 'sv_super' })

      await checkPermission('orders:merge')(mockReq as Request, mockRes as Response, mockNext)

      expect(mockNext).toHaveBeenCalled()
      expect(prisma.permissionOverride.updateMany).not.toHaveBeenCalled()
    })
  })
})

describe('checkAnyPermission Middleware', () => {
  let mockReq: Partial<Request>
  let mockRes: Partial<Response>
  let mockNext: NextFunction
  let jsonMock: jest.Mock
  let statusMock: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()

    jsonMock = jest.fn()
    statusMock = jest.fn(() => mockRes as Response)

    mockReq = {
      params: { venueId: 'venue_123' },
      authContext: {
        userId: 'user_123',
        venueId: 'venue_123',
        orgId: 'org_123',
        role: 'MANAGER',
      },
    } as any

    mockRes = {
      status: statusMock,
      json: jsonMock,
    }

    mockNext = jest.fn()
    ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ organizationId: 'org_123' })
    ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValue(null)
    ;(prisma.venueRolePermission.findUnique as jest.Mock).mockResolvedValue(null)
  })

  it('should allow access if user has ANY of the permissions', async () => {
    ;(permisosDelRol.filaConcede as jest.Mock)
      .mockReturnValueOnce(false) // First permission
      .mockReturnValueOnce(true) // Second permission

    const middleware = checkAnyPermission(['admin:delete', 'menu:read'])

    await middleware(mockReq as Request, mockRes as Response, mockNext)

    expect(mockNext).toHaveBeenCalledWith()
  })

  it('should deny access if user has NONE of the permissions', async () => {
    ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(false)

    const middleware = checkAnyPermission(['admin:delete', 'admin:nuclear'])

    await middleware(mockReq as Request, mockRes as Response, mockNext)

    expect(statusMock).toHaveBeenCalledWith(403)
  })
})

describe('checkAllPermissions Middleware', () => {
  let mockReq: Partial<Request>
  let mockRes: Partial<Response>
  let mockNext: NextFunction
  let jsonMock: jest.Mock
  let statusMock: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()

    jsonMock = jest.fn()
    statusMock = jest.fn(() => mockRes as Response)

    mockReq = {
      params: { venueId: 'venue_123' },
      authContext: {
        userId: 'user_123',
        venueId: 'venue_123',
        orgId: 'org_123',
        role: 'MANAGER',
      },
    } as any

    mockRes = {
      status: statusMock,
      json: jsonMock,
    }

    mockNext = jest.fn()
    ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ organizationId: 'org_123' })
    ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValue(null)
    ;(prisma.venueRolePermission.findUnique as jest.Mock).mockResolvedValue(null)
  })

  it('should allow access if user has ALL of the permissions', async () => {
    ;(permisosDelRol.filaConcede as jest.Mock).mockReturnValue(true)

    const middleware = checkAllPermissions(['menu:read', 'orders:read'])

    await middleware(mockReq as Request, mockRes as Response, mockNext)

    expect(mockNext).toHaveBeenCalledWith()
    expect(permisosDelRol.filaConcede).toHaveBeenCalledTimes(2)
  })

  it('should deny access if user is missing ANY of the permissions', async () => {
    ;(permisosDelRol.filaConcede as jest.Mock)
      .mockReturnValueOnce(true) // First permission
      .mockReturnValueOnce(false) // Second permission

    const middleware = checkAllPermissions(['menu:read', 'admin:delete'])

    await middleware(mockReq as Request, mockRes as Response, mockNext)

    expect(statusMock).toHaveBeenCalledWith(403)
  })
})
