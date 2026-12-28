/**
 * 🔴 Las rutas sin `:venueId` operan en la sucursal que la persona TIENE EN PANTALLA, no en la de su sesión (hz:99e19f75:D21).
 *
 * El panel abre la última sucursal usada y la sesión puede ser de otra (volver a entrar, dos pestañas): «Tokens IA» enseñaba la tarjeta de
 * una y cobraba la de la otra, y Google Calendar se conectaba a la otra. Se prueba con las rutas de verdad, no con copias.
 */
import type { NextFunction, Request, Response } from 'express'
import { StaffRole } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { enLaSucursalDeLaPantalla } from '@/middlewares/sucursalDeLaPantalla.middleware'
import { authorizeRole } from '@/middlewares/authorizeRole.middleware'
import { authenticateTokenMiddleware } from '@/middlewares/authenticateToken.middleware'
import { logAction } from '@/services/dashboard/activity-log.service'
import googleCalendarRoutes from '@/routes/google-calendar.routes'
import dashboardRoutes from '@/routes/dashboard.routes'

const sesion = { userId: 'duena', orgId: 'org-a', venueId: 'csucursala', role: StaffRole.OWNER }

/** La base: en qué sucursales trabaja la persona. */
function base(p: {
  venue?: { organizationId: string; status: string } | null
  fila?: StaffRole | null
  dueno?: boolean
  superadmin?: boolean
}) {
  prismaMock.staff.findUnique.mockResolvedValue({ active: true } as never)
  prismaMock.venue.findUnique.mockResolvedValue((p.venue === undefined ? { organizationId: 'org-b', status: 'ACTIVE' } : p.venue) as never)
  prismaMock.staffOrganization.findFirst.mockResolvedValue((p.dueno ? { id: 'so' } : null) as never)
  prismaMock.staffOrganization.findUnique.mockResolvedValue((p.dueno ? { role: 'OWNER', isActive: true } : null) as never)
  prismaMock.staffVenue.findFirst.mockImplementation(((q: any) =>
    Promise.resolve(
      q.where.role === StaffRole.SUPERADMIN ? (p.superadmin ? { id: 'sa' } : null) : p.fila ? { role: p.fila } : null,
    )) as never)
}

async function pasa(authContext: Record<string, unknown>, pantalla?: string) {
  const req = {
    params: {},
    query: {},
    body: {},
    method: 'POST',
    originalUrl: '/x',
    authContext,
    headers: pantalla ? { 'x-venue-id': pantalla } : {},
  }
  const next = jest.fn()
  await enLaSucursalDeLaPantalla(req as unknown as Request, {} as Response, next as NextFunction)
  return { req, error: next.mock.calls[0]?.[0] as { statusCode?: number; message?: string } | undefined, llamadas: next.mock.calls.length }
}

describe('enLaSucursalDeLaPantalla', () => {
  it('🔴 la dueña de dos negocios, con la sesión en A y B en pantalla, opera en B: su sucursal, su organización y su puesto ahí', async () => {
    base({ dueno: true })
    const { req, error } = await pasa(sesion, 'csucursalb')
    expect(error).toBeUndefined()
    expect(req.authContext).toEqual({ ...sesion, venueId: 'csucursalb', orgId: 'org-b', role: StaffRole.OWNER })
  })

  it('🔴 dueña en A pero mesera en B: en B es mesera, y la compra la frena el puesto', async () => {
    base({ fila: StaffRole.WAITER })
    const { req, error } = await pasa(sesion, 'csucursalb')
    expect(error).toBeUndefined()
    expect(req.authContext.role).toBe(StaffRole.WAITER)
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    const next = jest.fn()
    await authorizeRole([StaffRole.OWNER, StaffRole.ADMIN] as never)(req as unknown as Request, res as unknown as Response, next)
    expect(res.status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })

  it.each([
    ['no trabaja ahí', { fila: null }],
    ['la sucursal no existe', { venue: null, dueno: true }],
    ['es de otra organización y está suspendida', { venue: { organizationId: 'org-b', status: 'SUSPENDED' }, dueno: true }],
  ])('🔴 si %s: 403 en español, queda en la bitácora y la sesión no se toca', async (_, estado) => {
    base(estado)
    const { req, error, llamadas } = await pasa(sesion, 'csucursalb')
    expect(error).toMatchObject({ statusCode: 403, message: 'No tienes acceso a esta sucursal.' })
    expect(llamadas).toBe(1)
    expect(req.authContext).toBe(sesion)
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'PERMISSION_DENIED', entity: 'venue-access', venueId: 'csucursalb' }),
    )
  })

  it.each([
    ['un PIN de la TPV', { terminalSerialNumber: 'AVQD-1' }],
    ['una sesión del POS', { origen: 'POS' }],
    ['la ayuda por WhatsApp', { venueId: 'support-personal' }],
    ['un PIN de gerente prestado', { overrideAuthorizedBy: 'otra' }],
  ])('🔴 %s es de UNA sucursal: no puede pedir otra', async (_, cambio) => {
    base({ dueno: true })
    expect((await pasa({ ...sesion, ...cambio }, 'csucursalb')).error).toMatchObject({ statusCode: 403 })
  })

  it('SUPERADMIN entra a cualquiera, también suspendida', async () => {
    base({ superadmin: true, venue: { organizationId: 'org-b', status: 'SUSPENDED' } })
    const { req, error } = await pasa(sesion, 'csucursalb')
    expect(error).toBeUndefined()
    expect(req.authContext).toMatchObject({ venueId: 'csucursalb', role: StaffRole.SUPERADMIN })
  })

  it('una sucursal suspendida de la MISMA organización se sigue viendo, como en el resto del panel', async () => {
    base({ dueno: true, venue: { organizationId: 'org-a', status: 'SUSPENDED' } })
    expect((await pasa(sesion, 'csucursalb')).error).toBeUndefined()
  })

  describe('regresión: sin otra sucursal en pantalla no cambia nada ni se consulta la base', () => {
    it.each([
      ['un panel viejo que no la manda', sesion, undefined],
      ['la misma de la sesión', sesion, 'csucursala'],
      ['el alta sin sucursal (contesta su 409 de siempre)', { ...sesion, venueId: 'pending' }, 'csucursalb'],
      ['una invitación sin aceptar', { ...sesion, venueId: 'pending-invitation' }, 'csucursalb'],
    ])('%s', async (_, quien, pantalla) => {
      jest.clearAllMocks()
      const { req, error, llamadas } = await pasa(quien, pantalla)
      expect([error, llamadas]).toEqual([undefined, 1])
      expect(req.authContext).toBe(quien)
      expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
      expect(prismaMock.staffVenue.findFirst).not.toHaveBeenCalled()
    })
  })
})

describe('las rutas de verdad lo llevan justo después de la sesión, antes del puesto', () => {
  const capas = (router: any, metodo: string, ruta: string) =>
    router.stack.find((l: any) => l.route?.path === ruta && l.route.methods[metodo])?.route.stack.map((l: any) => l.handle) as unknown[]

  it.each([
    ['tokens', dashboardRoutes, 'get', '/tokens/status'],
    ['tokens', dashboardRoutes, 'post', '/tokens/purchase'],
    ['tokens', dashboardRoutes, 'put', '/tokens/auto-recharge'],
    ['tokens', dashboardRoutes, 'get', '/tokens/history'],
    ['tokens', dashboardRoutes, 'get', '/tokens/analytics'],
    ['calendario', googleCalendarRoutes, 'get', '/oauth/init'],
    ['calendario', googleCalendarRoutes, 'get', '/connections'],
    ['calendario', googleCalendarRoutes, 'get', '/connections/:id'],
    ['calendario', googleCalendarRoutes, 'delete', '/connections/:id'],
  ])('🔴 %s: %#', (_, router, metodo, ruta) => {
    expect(capas(router, metodo, ruta).slice(0, 2)).toEqual([authenticateTokenMiddleware, enLaSucursalDeLaPantalla])
  })
})
