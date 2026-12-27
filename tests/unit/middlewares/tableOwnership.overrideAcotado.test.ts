/**
 * `staffCanManageAllTables` con override PARAMETRIZADO — el comportamiento, no el cableado.
 *
 * El archivo hermano (`tableOwnership.cobroDeMesaAjena.test.ts`) prueba QUÉ lista monta
 * cada ruta. Éste prueba que la función efectivamente la HONRA: sin él, el middleware
 * podía ignorar el parámetro y seguir preguntando siempre por `tables:manage-all` — una
 * ablación que no tumbaba ningún test (por eso existe este archivo).
 *
 * Corre contra el catálogo REAL de permisos (`@/lib/permissions` sin mockear): sólo se
 * mockea Prisma.
 */

import { StaffRole } from '@prisma/client'
import {
  checkTableOwnership,
  DEFAULT_OWNERSHIP_OVERRIDES,
  PAYMENT_OWNERSHIP_OVERRIDES,
  staffCanManageAllTables,
} from '@/middlewares/checkTableOwnership.middleware'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    // La persona existe y está ACTIVA (H2: sin eso el resolutor niega). Función normal: sobrevive a los reset de mocks.
    staff: { findUnique: async () => ({ active: true }) },
    venueSettings: { findUnique: jest.fn() },
    order: { findFirst: jest.fn(), findMany: jest.fn() },
    staffVenue: { findFirst: jest.fn(), findUnique: jest.fn() },
    venue: { findUnique: jest.fn() },
    // Con una fila menor que OWNER, el resolutor pregunta en UNA consulta si es dueña de la org del venue (P2-6).
    staffOrganization: { findUnique: jest.fn(), findFirst: jest.fn(async () => null) },
    venueRolePermission: { findUnique: jest.fn() },
    permissionOverride: { findFirst: jest.fn() },
  },
}))

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

const VENUE = 'venue-1'
const USER = 'staff-cajero'

/**
 * El rol se lee de `StaffVenue`, NO del token.
 *
 * Este comentario decía antes: "el rol llega por el token (mismo venue), así que no hace
 * falta más DB que el probe de SUPERADMIN" — y eso describía exactamente el hueco de
 * seguridad que se cerró el 2026-08-18: `resolveUserRoleForVenue` devolvía el rol del JWT
 * sin mirar la base, así que ni aplicaba el `PermissionSet` del empleado ni se enteraba de
 * que lo habían dado de baja. Ahora consulta, y el mock refleja al mismo empleado.
 */
const puedeSaltarse = (role: StaffRole, overrides: readonly string[]) => {
  ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue({
    role,
    active: true,
    permissionSetId: null,
    permissionSet: null,
  })
  return staffCanManageAllTables(USER, VENUE, VENUE, role, overrides)
}

describe('El override que se le pasa es el que se evalúa', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // No es SUPERADMIN y el venue no tiene permisos personalizados.
    ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue(null)
    ;(prisma.venueRolePermission.findUnique as jest.Mock).mockResolvedValue(null)
  })

  it('🔴 CASHIER con el override DEFAULT no se salta la propiedad de mesa', async () => {
    await expect(puedeSaltarse(StaffRole.CASHIER, DEFAULT_OWNERSHIP_OVERRIDES)).resolves.toBe(false)
  })

  it('CASHIER con el override de COBRO sí — es el arreglo del caso #4', async () => {
    await expect(puedeSaltarse(StaffRole.CASHIER, PAYMENT_OWNERSHIP_OVERRIDES)).resolves.toBe(true)
  })

  it('WAITER no se salta la propiedad ni siquiera con el override de cobro', async () => {
    await expect(puedeSaltarse(StaffRole.WAITER, PAYMENT_OWNERSHIP_OVERRIDES)).resolves.toBe(false)
  })

  it.each([StaffRole.MANAGER, StaffRole.ADMIN, StaffRole.OWNER])('%s se salta con cualquiera de los dos', async role => {
    await expect(puedeSaltarse(role, DEFAULT_OWNERSHIP_OVERRIDES)).resolves.toBe(true)
    await expect(puedeSaltarse(role, PAYMENT_OWNERSHIP_OVERRIDES)).resolves.toBe(true)
  })

  it('sin pasar override, el default sigue siendo tables:manage-all (compatibilidad)', async () => {
    // Se declara el rol en la base para CADA caso: `jest.clearAllMocks()` limpia las
    // llamadas pero NO las implementaciones, así que sin esto el segundo caso heredaría
    // el `mockResolvedValue` del primero y el test mediría el rol equivocado.
    const conRol = (role: StaffRole) =>
      (prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue({ role, active: true, permissionSetId: null, permissionSet: null })

    conRol(StaffRole.CASHIER)
    await expect(staffCanManageAllTables(USER, VENUE, VENUE, StaffRole.CASHIER)).resolves.toBe(false)
    conRol(StaffRole.MANAGER)
    await expect(staffCanManageAllTables(USER, VENUE, VENUE, StaffRole.MANAGER)).resolves.toBe(true)
  })

  it('un rol personalizado al que se le dio tables:pay-any liquida cheques ajenos', async () => {
    // El editor de roles guarda la lista EXPANDIDA sin wildcard.
    ;(prisma.venueRolePermission.findUnique as jest.Mock).mockResolvedValue({
      exactPermissions: ['payments:create', 'payments:read', 'orders:read', 'tables:read', 'tables:pay-any'],
    })
    await expect(puedeSaltarse(StaffRole.WAITER, PAYMENT_OWNERSHIP_OVERRIDES)).resolves.toBe(true)
    await expect(puedeSaltarse(StaffRole.WAITER, DEFAULT_OWNERSHIP_OVERRIDES)).resolves.toBe(false)
  })

  it('SUPERADMIN pasa siempre, sin mirar la lista', async () => {
    ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue({ id: 'sv-1' })
    await expect(puedeSaltarse(StaffRole.VIEWER, DEFAULT_OWNERSHIP_OVERRIDES)).resolves.toBe(true)
  })
})

describe('La otra rama: PermissionSet (lista efectiva que REEMPLAZA al rol)', () => {
  // Sin token de este venue, el rol y su PermissionSet salen de StaffVenue. Esta rama
  // no pasa por `filaConcede` sino por `evaluatePermissionList`, y también tiene que
  // honrar el override recibido.
  const conPermissionSet = (permissions: string[]) =>
    (prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue({
      role: StaffRole.CASHIER,
      active: true,
      permissionSetId: 'ps-1',
      permissionSet: { permissions },
    })

  beforeEach(() => {
    jest.clearAllMocks()
    ;(prisma.staffVenue.findFirst as jest.Mock).mockResolvedValue(null)
  })

  it('con tables:pay-any en su lista efectiva, liquida el cheque ajeno', async () => {
    conPermissionSet(['payments:create', 'tables:read', 'tables:pay-any'])
    await expect(staffCanManageAllTables(USER, VENUE, undefined, undefined, PAYMENT_OWNERSHIP_OVERRIDES)).resolves.toBe(true)
  })

  it('🔴 esa misma lista NO se salta el candado en las rutas que EDITAN la mesa', async () => {
    conPermissionSet(['payments:create', 'tables:read', 'tables:pay-any'])
    await expect(staffCanManageAllTables(USER, VENUE, undefined, undefined, DEFAULT_OWNERSHIP_OVERRIDES)).resolves.toBe(false)
  })

  it('sin ninguno de los dos permisos, no se salta nada', async () => {
    conPermissionSet(['payments:create', 'tables:read'])
    await expect(staffCanManageAllTables(USER, VENUE, undefined, undefined, PAYMENT_OWNERSHIP_OVERRIDES)).resolves.toBe(false)
  })
})

describe('Permisos 4e-5 (hz:1c2e2347:D7) · el PIN del gerente para cobrar ESTA mesa ajena', () => {
  const CUENTA = 'ckm1cuentadeotromesero0001'
  const buscarPin = prisma.permissionOverride.findFirst as jest.Mock

  /** Pasa por el candado de `/pay` una cuenta de otro mesero, con el PIN aceptado o no. */
  const pasar = async (role: StaffRole, opciones: Parameters<typeof checkTableOwnership>[2], source: 'order' | 'table' = 'order') => {
    ;(prisma.staffVenue.findUnique as jest.Mock).mockResolvedValue({ role, active: true, permissionSetId: null, permissionSet: null })
    const req: any = {
      authContext: { userId: USER, venueId: VENUE, role },
      params: { venueId: VENUE, orderId: CUENTA, tableId: 'mesa-1' },
      // Un cobro de la cola vieja: sin PIN pasaría con la marca de la mesa ajena.
      body: { amount: 10000, isOfflineReplay: true },
    }
    const res: any = { locals: {}, status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() }
    const next = jest.fn()
    await checkTableOwnership(source, PAYMENT_OWNERSHIP_OVERRIDES, opciones)(req, res, next)
    return { res, paso: next.mock.calls.length === 1, estado: res.status.mock.calls[0]?.[0] }
  }

  beforeEach(() => {
    jest.clearAllMocks()
    const deOtro = { tableId: 'mesa-1', servedById: 'staff-otro', servedBy: { firstName: 'Otro', lastName: 'Mesero' } }
    ;(prisma.venueSettings.findUnique as jest.Mock).mockResolvedValue({ enforceTableOwnership: true })
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue(deOtro)
    ;(prisma.order.findMany as jest.Mock).mockResolvedValue([deOtro])
    ;(prisma.venueRolePermission.findUnique as jest.Mock).mockResolvedValue(null)
    // Quien no es superadmin, y su membresía en esta sucursal.
    ;(prisma.staffVenue.findFirst as jest.Mock).mockImplementation(async ({ where }: any) =>
      where.staffId === USER && where.venueId === VENUE && !where.role ? { id: 'sv-cajero' } : null,
    )
    buscarPin.mockReset().mockResolvedValue({ id: 'pin-1' })
  })

  it('busca UNA vez: de esta sucursal, esta cuenta, este permiso y esta persona, de los últimos 60 días, sin mirar si venció', async () => {
    const antes = Date.now()
    const r = await pasar(StaffRole.WAITER, { pinDeMesaAjena: true })
    expect([r.paso, r.estado]).toEqual([true, undefined])
    expect(buscarPin).toHaveBeenCalledTimes(1)
    const { where } = buscarPin.mock.calls[0][0]
    expect(where).toEqual({
      venueId: VENUE,
      permission: 'tables:pay-any',
      operationKey: `cuenta:cobrar-ajena:${CUENTA}`,
      requestedById: 'sv-cajero',
      createdAt: { gte: expect.any(Date) },
    })
    const dias = (antes - where.createdAt.gte.getTime()) / 86_400_000
    expect(Math.round(dias)).toBe(60)
  })

  it('sin PIN, el 403 de hoy', async () => {
    buscarPin.mockResolvedValue(null)
    const r = await pasar(StaffRole.WAITER, { pinDeMesaAjena: true })
    expect([r.paso, r.estado]).toEqual([false, 403])
    expect(r.res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'TABLE_OWNED_BY_OTHER' }))
  })

  it('quien ya puede cobrarla no paga la consulta', async () => {
    expect((await pasar(StaffRole.CASHIER, { pinDeMesaAjena: true })).paso).toBe(true)
    expect(buscarPin).not.toHaveBeenCalled()
  })

  it.each([
    ['una ruta que no lo acepta', {}, 'order'],
    ['liberar o abrir la mesa', { pinDeMesaAjena: true }, 'table'],
  ] as const)('%s ni lo busca: 403', async (_que, opciones, source) => {
    expect((await pasar(StaffRole.WAITER, opciones, source)).estado).toBe(403)
    expect(buscarPin).not.toHaveBeenCalled()
  })

  it('ya pasó con su PIN: bajo el candado del cobro contesta el mismo «sí» sin volver a preguntarle nada a la base', async () => {
    const { res } = await pasar(StaffRole.WAITER, { dineroCapturado: true, pinDeMesaAjena: true })
    expect(res.locals.mesaAjena).toBeUndefined()
    jest.clearAllMocks()
    buscarPin.mockResolvedValue(null)
    await expect(res.locals.propiedadDeMesa.puedeCobrarAjena()).resolves.toBe(true)
    for (const consulta of [buscarPin, prisma.staffVenue.findFirst, prisma.staffVenue.findUnique, prisma.venueRolePermission.findUnique]) {
      expect(consulta).not.toHaveBeenCalled()
    }
  })

  it('la mesa era suya al pasar y cambió de dueño en esa ventana: bajo el candado sí se pregunta, y un «no» no se recuerda', async () => {
    ;(prisma.order.findFirst as jest.Mock).mockResolvedValue({ tableId: 'mesa-1', servedById: USER, servedBy: null })
    const { res, paso } = await pasar(StaffRole.WAITER, { dineroCapturado: true, pinDeMesaAjena: true })
    expect(paso).toBe(true)
    expect(buscarPin).not.toHaveBeenCalled()
    buscarPin.mockResolvedValueOnce(null)
    await expect(res.locals.propiedadDeMesa.puedeCobrarAjena()).resolves.toBe(false)
    await expect(res.locals.propiedadDeMesa.puedeCobrarAjena()).resolves.toBe(true)
    expect(buscarPin).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['el PIN', StaffRole.WAITER, 'PIN del gerente'],
    ['su permiso', StaffRole.CASHIER, '[tables:manage-all, tables:pay-any]'],
  ])('el log dice que lo dejó pasar %s', async (_que, role, dice) => {
    await pasar(role, { pinDeMesaAjena: true })
    expect((logger.debug as jest.Mock).mock.calls.map(([linea]) => linea)).toEqual([
      `checkTableOwnership: override ${dice} para ${USER} en venue ${VENUE}`,
    ])
  })

  it('la base falla al buscarlo: 500, nunca un «no» ni un «sí»', async () => {
    buscarPin.mockRejectedValue(new Error('sin base'))
    const r = await pasar(StaffRole.WAITER, { pinDeMesaAjena: true })
    expect([r.paso, r.estado]).toEqual([false, 500])
  })
})
