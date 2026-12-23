/**
 * D8 (hz:1d10e3f9:D8, founder «A», 4-dic): una tarjeta que el banco YA aprobó en la terminal no se rechaza por falta de
 * `payments:create`. El 403 llegaba DESPUÉS del cobro: el cliente pagó y la venta no quedaba en Avoqado. Sólo pasa la tarjeta
 * con evidencia (sesión de terminal del mismo negocio, COMPLETED, autorización y afiliación); todo lo demás sigue en 403.
 */
import { Request, Response, NextFunction } from 'express'
import { StaffRole } from '@prisma/client'
import { checkPermission } from '@/middlewares/checkPermission.middleware'
import * as permissionsLib from '@/lib/permissions'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staff: { findUnique: async () => ({ active: true }) },
    staffVenue: { findFirst: jest.fn(), findUnique: jest.fn() },
    venue: { findUnique: jest.fn() },
    staffOrganization: { findUnique: jest.fn(), findFirst: async () => null },
    venueRolePermission: { findUnique: jest.fn() },
    venueSettings: { findUnique: jest.fn() },
    permissionOverride: { updateMany: jest.fn(), findUnique: jest.fn() },
  },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/lib/permissions', () => ({ hasPermission: jest.fn(), evaluatePermissionList: jest.fn() }))
jest.mock('@/lib/permisosDelRol', () => ({
  SELECT_FILA_DE_ROL: { permissions: true, deniedPermissions: true, exactPermissions: true, exactSince: true },
  filaConcede: (rol: string, fila: any, permiso: string) =>
    jest.requireMock('@/lib/permissions').hasPermission(rol, fila?.permissions ?? null, permiso, fila?.deniedPermissions ?? null),
}))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } }))

const TARJETA = {
  method: 'CREDIT_CARD',
  status: 'COMPLETED',
  amount: 45000,
  authorizationNumber: '123456',
  referenceNumber: 'REF-1',
  merchantAccountId: 'cmerchant00000000000000001',
  idempotencyKey: 'intento-1',
}

describe('checkPermission con { tarjetaYaCobrada } (D8)', () => {
  let req: any
  let res: Partial<Response>
  let next: NextFunction
  let status: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    status = jest.fn(() => res as Response)
    res = { status, json: jest.fn() }
    next = jest.fn()
    req = {
      method: 'POST',
      path: '/venues/venue_123/fast',
      params: { venueId: 'venue_123' },
      headers: {},
      body: { ...TARJETA },
      authContext: { userId: 'cajera_1', venueId: 'venue_123', orgId: 'org_123', role: 'CASHIER', terminalSerialNumber: 'SERIAL-PAX-1' },
    }
    ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue({ role: StaffRole.CASHIER, active: true, permissionSetId: null, permissionSet: null })
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ organizationId: 'org_123' })
    ;(prisma.staffOrganization.findUnique as jest.Mock).mockResolvedValue(null)
    ;(prisma.venueRolePermission.findUnique as jest.Mock).mockResolvedValue(null)
    ;(permissionsLib.hasPermission as jest.Mock).mockReturnValue(false)
  })

  const correr = (opciones?: { tarjetaYaCobrada?: boolean }) =>
    checkPermission('payments:create', opciones)(req as Request, res as Response, next)

  it('deja pasar la tarjeta aprobada sin el permiso y marca la petición', async () => {
    await correr({ tarjetaYaCobrada: true })

    expect(next).toHaveBeenCalledWith()
    expect(status).not.toHaveBeenCalled()
    expect(req.cobroSinPermiso).toEqual({ permiso: 'payments:create', rol: StaffRole.CASHIER })
  })

  it('DEBIT_CARD también', async () => {
    req.body.method = 'DEBIT_CARD'
    await correr({ tarjetaYaCobrada: true })
    expect(next).toHaveBeenCalledWith()
  })

  it('sin la opción, la ruta sigue en 403', async () => {
    await correr()
    expect(status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })

  it.each([
    ['efectivo', { method: 'CASH' }],
    ['cripto', { method: 'CRYPTO' }],
    ['no completado', { status: 'PENDING' }],
    ['fallido', { status: 'FAILED' }],
    ['sin autorización ni referencia', { authorizationNumber: undefined, referenceNumber: undefined }],
    ['autorización y referencia en blanco', { authorizationNumber: '   ', referenceNumber: '' }],
    ['autorización que no es texto y sin referencia', { authorizationNumber: 123456, referenceNumber: undefined }],
    ['sin afiliación', { merchantAccountId: undefined }],
    ['afiliación en blanco', { merchantAccountId: ' ' }],
  ])('%s ⇒ 403 como hoy', async (_caso, cambio) => {
    req.body = { ...TARJETA, ...cambio }
    await correr({ tarjetaYaCobrada: true })
    expect(status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
    expect(req.cobroSinPermiso).toBeUndefined()
  })

  it('PAX 2.10.0: aprobado sólo del chip («OFFLINE_APPROVED» y «OFFLINE-<hora>») ⇒ 403 como hoy (Codex r2 #1)', async () => {
    req.body = { ...TARJETA, authorizationNumber: 'OFFLINE_APPROVED', referenceNumber: 'OFFLINE-1733300000000' }
    await correr({ tarjetaYaCobrada: true })
    expect(res.status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })

  it('Nexgo: autorización vacía pero con la referencia del procesador ⇒ pasa (Codex r1 #2)', async () => {
    req.body = { ...TARJETA, authorizationNumber: '' }
    await correr({ tarjetaYaCobrada: true })
    expect(next).toHaveBeenCalledWith()
  })

  it('con blumonSerialNumber en vez de merchantAccountId también pasa (TPV viejas)', async () => {
    req.body = { ...TARJETA, merchantAccountId: undefined, blumonSerialNumber: '2841548417' }
    await correr({ tarjetaYaCobrada: true })
    expect(next).toHaveBeenCalledWith()
  })

  it('sin sesión de terminal (panel o POS) ⇒ 403', async () => {
    delete req.authContext.terminalSerialNumber
    await correr({ tarjetaYaCobrada: true })
    expect(status).toHaveBeenCalledWith(403)
  })

  it('hacia otro negocio que el de su token ⇒ 403', async () => {
    req.params = { venueId: 'venue_otro' }
    await correr({ tarjetaYaCobrada: true })
    expect(status).toHaveBeenCalledWith(403)
    expect(req.cobroSinPermiso).toBeUndefined()
  })

  it('sin cuerpo ⇒ 403', async () => {
    req.body = undefined
    await correr({ tarjetaYaCobrada: true })
    expect(status).toHaveBeenCalledWith(403)
  })

  it('quien no es del negocio sigue con el 403 de membresía', async () => {
    ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue(null)
    ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ organizationId: 'org_otra' })
    await correr({ tarjetaYaCobrada: true })
    expect(status).toHaveBeenCalledWith(403)
    expect(next).not.toHaveBeenCalled()
  })

  it('quien SÍ tiene el permiso pasa sin marca (no hay aviso)', async () => {
    ;(permissionsLib.hasPermission as jest.Mock).mockReturnValue(true)
    await correr({ tarjetaYaCobrada: true })
    expect(next).toHaveBeenCalledWith()
    expect(req.cobroSinPermiso).toBeUndefined()
  })

  it('el reintento del mismo registro (misma llave) pasa igual: nunca 403 por el permiso', async () => {
    await correr({ tarjetaYaCobrada: true })
    await correr({ tarjetaYaCobrada: true })
    expect(next).toHaveBeenCalledTimes(2)
    expect(status).not.toHaveBeenCalled()
  })
})
