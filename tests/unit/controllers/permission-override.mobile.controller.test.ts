import { Request, Response, NextFunction } from 'express'
import { StaffRole } from '@prisma/client'
import { createOverride } from '@/controllers/mobile/permission-override.mobile.controller'
import * as service from '@/services/mobile/permission-override.mobile.service'
import { OverrideInvalidPinError, OverrideInsufficientError } from '@/services/mobile/permission-override.mobile.service'
import { logAction } from '@/services/dashboard/activity-log.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/services/mobile/permission-override.mobile.service', () => {
  const actual = jest.requireActual('@/services/mobile/permission-override.mobile.service')
  return { ...actual, createPermissionOverride: jest.fn() }
})

jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    staffVenue: { findUnique: jest.fn().mockResolvedValue({ id: 'sv_waiter' }), findFirst: jest.fn() },
    venueSettings: { findUnique: jest.fn() },
    venueRolePermission: { findUnique: jest.fn() },
    permissionOverride: { create: jest.fn() },
  },
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

describe('POST /mobile/venues/:venueId/permission-overrides', () => {
  let req: Partial<Request>
  let res: Partial<Response>
  let next: NextFunction
  let json: jest.Mock
  let status: jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    json = jest.fn()
    status = jest.fn(() => res as Response)
    res = { status, json } as any
    next = jest.fn()
    req = {
      params: { venueId: 'venue_1' },
      body: { pin: '1234567890', permission: 'orders:merge' },
      authContext: { userId: 'user_waiter', venueId: 'venue_1', role: 'WAITER' },
    } as any
  })

  it('201 con el token y quién autorizó', async () => {
    const expiresAt = new Date('2026-08-15T18:01:00.000Z')
    ;(service.createPermissionOverride as jest.Mock).mockResolvedValue({
      token: 'tok_abc',
      expiresAt,
      authorizedBy: { id: 'sv_manager', name: 'Laura Méndez' },
    })

    await createOverride(req as Request, res as Response, next)

    expect(status).toHaveBeenCalledWith(201)
    expect(json).toHaveBeenCalledWith({
      success: true,
      data: { token: 'tok_abc', expiresAt: expiresAt.toISOString(), authorizedBy: { id: 'sv_manager', name: 'Laura Méndez' } },
    })
  })

  it('401 OVERRIDE_INVALID_PIN cuando el código no existe', async () => {
    ;(service.createPermissionOverride as jest.Mock).mockRejectedValue(new OverrideInvalidPinError())
    await createOverride(req as Request, res as Response, next)
    expect(status).toHaveBeenCalledWith(401)
    expect(json).toHaveBeenCalledWith({ success: false, code: 'OVERRIDE_INVALID_PIN', message: 'Código incorrecto' })
  })

  it('403 OVERRIDE_INSUFFICIENT cuando el código existe pero no puede', async () => {
    ;(service.createPermissionOverride as jest.Mock).mockRejectedValue(new OverrideInsufficientError())
    await createOverride(req as Request, res as Response, next)
    expect(status).toHaveBeenCalledWith(403)
    expect(json).toHaveBeenCalledWith({
      success: false,
      code: 'OVERRIDE_INSUFFICIENT',
      message: 'Ese código tampoco tiene este permiso',
    })
  })

  it('🔴 un PIN válido SIN el permiso queda escrito en ActivityLog — es la señal de fraude interno', async () => {
    ;(service.createPermissionOverride as jest.Mock).mockRejectedValue(
      new OverrideInsufficientError({ staffVenueId: 'sv_cajero', role: StaffRole.CASHIER }),
    )

    await createOverride(req as Request, res as Response, next)

    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 'user_waiter',
        venueId: 'venue_1',
        action: 'PERMISSION_OVERRIDE_INSUFFICIENT',
        entity: 'permission',
        entityId: 'orders:merge',
        data: expect.objectContaining({
          permission: 'orders:merge',
          authorizedByStaffVenueId: 'sv_cajero',
          authorizerRole: StaffRole.CASHIER,
        }),
      }),
    )
  })

  it('🔴 el PIN NUNCA se escribe en la bitácora', async () => {
    ;(service.createPermissionOverride as jest.Mock).mockRejectedValue(
      new OverrideInsufficientError({ staffVenueId: 'sv_cajero', role: StaffRole.CASHIER }),
    )

    await createOverride(req as Request, res as Response, next)

    expect(JSON.stringify((logAction as jest.Mock).mock.calls[0][0])).not.toContain('1234567890')
  })

  it('un código inexistente NO escribe el intento insuficiente (ese es otro caso)', async () => {
    ;(service.createPermissionOverride as jest.Mock).mockRejectedValue(new OverrideInvalidPinError())
    await createOverride(req as Request, res as Response, next)
    expect(logAction).not.toHaveBeenCalled()
  })

  it('4d-3 · caja ya cerrada al dar el PIN de «Cerrar caja» → 409 CAJA_NO_ABIERTA en español', async () => {
    ;(service.createPermissionOverride as jest.Mock).mockRejectedValue(new service.CajaNoAbiertaParaCerrarError())
    await createOverride(req as Request, res as Response, next)
    expect(status).toHaveBeenCalledWith(409)
    expect(json).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'CAJA_NO_ABIERTA', message: 'Esa caja ya no está abierta. Vuelve a abrir Caja.' }),
    )
    expect(next).not.toHaveBeenCalled()
  })

  it('4d-3 · sin saber quién cierra → 400 CIERRE_SIN_QUIEN_LO_PIDE', async () => {
    ;(service.createPermissionOverride as jest.Mock).mockRejectedValue(new service.CierreSinQuienLoPideError())
    await createOverride(req as Request, res as Response, next)
    expect(status).toHaveBeenCalledWith(400)
    expect(json).toHaveBeenCalledWith(expect.objectContaining({ code: 'CIERRE_SIN_QUIEN_LO_PIDE' }))
  })

  it('un error inesperado va a next() — no se traga como 401', async () => {
    const boom = new Error('db down')
    ;(service.createPermissionOverride as jest.Mock).mockRejectedValue(boom)
    await createOverride(req as Request, res as Response, next)
    expect(next).toHaveBeenCalledWith(boom)
    expect(status).not.toHaveBeenCalled()
  })

  it('pasa el venueId de la ruta y el StaffVenue del bloqueado al servicio', async () => {
    ;(service.createPermissionOverride as jest.Mock).mockResolvedValue({
      token: 't',
      expiresAt: new Date(),
      authorizedBy: { id: 'x', name: 'y' },
    })
    await createOverride(req as Request, res as Response, next)
    expect(service.createPermissionOverride).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: 'venue_1', pin: '1234567890', permission: 'orders:merge', requestedById: 'sv_waiter' }),
    )
  })
})

/**
 * Permisos 4e-5 (hz:1c2e2347:D7): «Abrir cuenta» y «Cobrar la mesa de otro» valen al DARLAS y sólo le sirven a quien las pidió. Aquí corre
 * el servicio de verdad sobre una base simulada: lo que contesta la ruta, la fila que guarda y la bitácora.
 */
describe('4e-5 · el PIN del gerente en Mesas', () => {
  const { createPermissionOverride: deVerdad } = jest.requireActual('@/services/mobile/permission-override.mobile.service')
  const CUENTA = 'c' + 'a'.repeat(24)
  const CARGO = 'c' + 'b'.repeat(24)
  const ABRIR = ['tables:update', 'mesa:abrir:3f1c2a4e-9b7d-4c1e-8a2b-1d2e3f4a5b6c'] as const
  const COBRAR_AJENA = ['tables:pay-any', `cuenta:cobrar-ajena:${CUENTA}`] as const
  const LAS_OTRAS = [
    ['orders:comp', `cuenta:cortesia:${CUENTA}:7:45000`],
    ['orders:update', `cuenta:cargo:${CUENTA}:${CARGO}:45000`],
    ['orders:cancel-unpaid', `cuenta:cancelar:${CUENTA}`],
    ['orders:merge', undefined], // el PIN suelto
  ] as const
  const NO_SE_SABE_QUIEN = {
    status: 400,
    body: {
      success: false,
      code: 'CIERRE_SIN_QUIEN_LO_PIDE',
      message: 'No se pudo saber quién pide la autorización. Vuelve a entrar e inténtalo otra vez.',
    },
  }
  const membresia = prisma.staffVenue.findUnique as jest.Mock
  const buscaElPin = prisma.staffVenue.findFirst as jest.Mock
  const guarda = prisma.permissionOverride.create as jest.Mock

  beforeEach(() => {
    jest.clearAllMocks()
    ;(service.createPermissionOverride as jest.Mock).mockImplementation(deVerdad)
    membresia.mockResolvedValue({ id: 'sv_waiter', active: true, staff: { active: true } })
    buscaElPin.mockResolvedValue({
      id: 'sv_manager',
      role: StaffRole.MANAGER,
      permissionSetId: null,
      permissionSet: null,
      staff: { firstName: 'Gerente', lastName: 'Uno' },
    })
    ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ managerPinOverrideEnabled: true })
    ;(prisma.venueRolePermission.findUnique as jest.Mock).mockResolvedValue(null)
    guarda.mockImplementation(async ({ data }: any) => data)
  })

  const pedir = async ([permission, operationKey]: readonly [string, string | undefined]) => {
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() }
    const next = jest.fn()
    const req = {
      params: { venueId: 'venue_1' },
      body: { pin: '4321', permission, operationKey },
      // El puesto del token es viejo; el de esta sucursal lo dejó resuelto `requireVenueMembership` en la petición.
      authContext: { userId: 'user_waiter', venueId: 'venue_1', role: 'CASHIER' },
      __avqRoleCache: new Map([['user_waiter:venue_1', Promise.resolve({ role: 'WAITER', source: 'staffVenue' })]]),
      ip: '10.0.0.7',
      get: () => 'POS',
    }
    await createOverride(req as any, res as any, next)
    expect(next).not.toHaveBeenCalled()
    return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] }
  }
  const guardadas = () => guarda.mock.calls.map(([{ data }]) => [data.permission, data.operationKey ?? undefined, data.requestedById])

  it('abrir cuenta o cobrar ajena sin saber quién lo pide (la lectura de la membresía falla): 400, ninguna fila y ninguna línea de bitácora', async () => {
    membresia.mockRejectedValue(new Error('la base no contesta'))
    for (const cual of [ABRIR, COBRAR_AJENA]) expect(await pedir(cual)).toEqual(NO_SE_SABE_QUIEN)
    expect(buscaElPin).not.toHaveBeenCalled() // antes de mirar el PIN
    expect(guarda).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()

    // Las otras, como hoy: se crean sin saber quién.
    for (const cual of LAS_OTRAS) expect((await pedir(cual)).status).toBe(201)
    expect(guardadas()).toEqual(LAS_OTRAS.map(([permiso, llave]) => [permiso, llave, null]))
  })

  it.each([
    ['sin membresía', null, null],
    ['membresía apagada', { id: 'sv_waiter', active: false, staff: { active: true } }, 'sv_waiter'],
    ['persona apagada', { id: 'sv_waiter', active: true, staff: { active: false } }, 'sv_waiter'],
  ])('lo mismo con la membresía o la persona apagadas; las otras llaves, como hoy · %s', async (_caso, fila, comoHoy) => {
    membresia.mockResolvedValue(fila)
    for (const cual of [ABRIR, COBRAR_AJENA]) expect(await pedir(cual)).toEqual(NO_SE_SABE_QUIEN)
    expect(guarda).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()

    for (const cual of LAS_OTRAS) expect((await pedir(cual)).status).toBe(201)
    expect(guardadas()).toEqual(LAS_OTRAS.map(([permiso, llave]) => [permiso, llave, comoHoy]))
  })

  it('«Cerrar caja» sin saber quién lo pide conserva su texto', async () => {
    membresia.mockResolvedValue(null)
    const { status, body } = await pedir(['shifts:close', `cierre-caja:${CUENTA}:${CARGO}`])
    expect([status, body.message]).toEqual([400, 'No se pudo saber quién cierra la caja. Vuelve a entrar e inténtalo otra vez.'])
  })

  it('cobrar ajena: 201 y PERMISSION_OVERRIDE_USED con la cuenta y quién autorizó', async () => {
    const { status, body } = await pedir(COBRAR_AJENA)
    expect(status).toBe(201)
    expect(body).toEqual({
      success: true,
      data: { token: expect.any(String), expiresAt: expect.any(String), authorizedBy: { id: 'sv_manager', name: 'Gerente Uno' } },
    })
    expect(guardadas()).toEqual([[...COBRAR_AJENA, 'sv_waiter']])
    // Exacta: ni el PIN ni el token quedan en la bitácora.
    expect((logAction as jest.Mock).mock.calls).toEqual([
      [
        {
          staffId: 'user_waiter',
          venueId: 'venue_1',
          action: 'PERMISSION_OVERRIDE_USED',
          entity: 'Order',
          entityId: CUENTA,
          data: {
            permission: 'tables:pay-any',
            userRole: 'WAITER',
            authorizedByStaffVenueId: 'sv_manager',
            operationKey: `cuenta:cobrar-ajena:${CUENTA}`,
          },
          ipAddress: '10.0.0.7',
          userAgent: 'POS',
        },
      ],
    ])
  })

  it('la llave de cobrar ajena con otro permiso: 201 y ninguna línea de bitácora', async () => {
    const aMano = ['orders:comp', COBRAR_AJENA[1]] as const
    expect((await pedir(aMano)).status).toBe(201)
    expect(guardadas()).toEqual([[...aMano, 'sv_waiter']])
    expect(logAction).not.toHaveBeenCalled()
  })

  it('las otras llaves no la escriben al darla', async () => {
    const otras = [ABRIR, ...LAS_OTRAS]
    for (const cual of otras) expect((await pedir(cual)).status).toBe(201)
    expect(guardadas()).toEqual(otras.map(([permiso, llave]) => [permiso, llave, 'sv_waiter']))
    expect(logAction).not.toHaveBeenCalled()
  })
})
