/**
 * Reinvitar a una persona que ya tiene asignaciones NO borra ni revive PINs:
 * - activa: conserva su PIN (principal sin PIN nuevo, o secundaria)
 * - dada de baja: se queda sin PIN (un PIN viejo no revive)
 * - suspendida por tope de plazas (deactivatedBySeatCap): al ACEPTAR vuelve sin PIN, como una baja (decisión A del
 *   founder, 30-nov); la restauración automática de cupos sí lo conserva. La marca se limpia al reactivarse
 * - conservar = NO escribir el campo `pin` (reescribir el leído podía deshacer un cambio del dueño hecho mientras tanto)
 * - el PIN repetido ignora la fila de la propia persona y cuenta activas e inactivas de OTRAS
 * - si dos aceptan el mismo PIN a la vez y la base frena a la segunda (P2002), es el mismo 409 que la consulta
 * - la escritura sólo aplica si la fila sigue como se leyó: si el dueño la cambió mientras tanto, 409 y no se pisa nada
 */

import { InvitationStatus, Prisma, StaffRole } from '@prisma/client'

jest.mock('../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

const mockStaffVenueUpdateMany = jest.fn().mockResolvedValue({ count: 1 })
const mockStaffVenueFindFirst = jest.fn()
const mockStaffVenueFindMany = jest.fn()
// Las sucursales que da la invitación, ya retenidas (hz:f5c19a81:D1).
const mockSucursales = jest.fn()
let mockInvitationPermissions: any = null
let mockConContratosNuevos = false

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    // Antes de la transacción se busca la contraseña por comprobar (hz:99e19f75:D13): su contraseña es la buena.
    invitation: { findFirst: jest.fn().mockResolvedValue({ email: 'ana@test.com' }) },
    staff: { findUnique: jest.fn().mockResolvedValue({ id: 'staff-1', password: 'hash', lockedUntil: null, venues: [] }) },
    $transaction: jest.fn(async (cb: any) =>
      cb({
        $queryRaw: mockSucursales,
        invitation: {
          findFirst: jest.fn().mockImplementation(async () => ({
            id: 'inv-1',
            token: 'tok',
            email: 'ana@test.com',
            role: StaffRole.WAITER,
            status: InvitationStatus.PENDING,
            expiresAt: new Date(Date.now() + 86400000),
            organizationId: 'org-1',
            venueId: 'venue-1',
            invitedById: 'inviter-1',
            permissions: mockInvitationPermissions,
            organization: { id: 'org-1', name: 'Org' },
            venue: { id: 'venue-1', name: 'Sucursal', conContratosNuevos: mockConContratosNuevos },
          })),
          updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        },
        staff: {
          findUnique: jest.fn().mockResolvedValue({
            id: 'staff-1',
            email: 'ana@test.com',
            password: 'hash',
            firstName: 'Ana',
            lastName: 'López',
            venues: [],
            organizations: [{ organizationId: 'org-1' }],
          }),
          update: jest.fn().mockResolvedValue({ id: 'staff-1', email: 'ana@test.com', firstName: 'Ana', lastName: 'López' }),
        },
        staffVenue: {
          findFirst: mockStaffVenueFindFirst,
          findMany: mockStaffVenueFindMany,
          updateMany: mockStaffVenueUpdateMany,
          create: jest.fn().mockResolvedValue({}),
        },
        staffOrganization: { create: jest.fn(), update: jest.fn(), updateMany: jest.fn() },
      }),
    ),
  },
}))

jest.mock('bcrypt', () => ({ hash: jest.fn().mockResolvedValue('h') }))
jest.mock('../../../src/services/auth/comprobarContrasena', () => ({ comprobarContrasena: jest.fn().mockResolvedValue(true) }))
jest.mock('../../../src/jwt.service', () => ({
  generateAccessToken: jest.fn().mockReturnValue('a'),
  generateRefreshToken: jest.fn().mockReturnValue('r'),
}))
jest.mock('../../../src/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))
jest.mock('../../../src/services/dashboard/venueRoleConfig.dashboard.service', () => ({
  getRoleDisplayName: jest.fn().mockResolvedValue(null),
}))
jest.mock('../../../src/services/staffOrganization.service', () => ({
  createStaffOrganizationMembership: jest.fn().mockResolvedValue(undefined),
  getPrimaryOrganizationId: jest.fn().mockResolvedValue('org-1'),
  getOrganizationIdFromVenue: jest.fn().mockResolvedValue('org-1'),
}))
jest.mock('../../../src/services/access/seatCap.service', () => ({
  assertCanAddSeatsBulk: jest.fn().mockResolvedValue(undefined),
  lockSeatCap: jest.fn().mockResolvedValue(undefined),
}))
// Planes libres (D8): aceptar ya no lo consulta (la marca del negocio decide); se deja para comprobar que no se llama.
jest.mock('../../../src/services/planesLibres/planQueManda', () => ({ contratosNuevosQueMandan: jest.fn().mockResolvedValue(new Map()) }))

import { acceptInvitation } from '../../../src/services/invitation.service'

const fila = (venueId: string, extra: Record<string, any> = {}) => ({
  id: `sv-${venueId}`,
  staffId: 'staff-1',
  venueId,
  role: StaffRole.WAITER,
  active: true,
  pin: null,
  deactivatedBySeatCap: false,
  permissionSetId: null,
  ...extra,
})

const aceptar = (pin?: string) => acceptInvitation('tok', { password: 'Zorro-verde-42', ...(pin ? { pin } : {}) })
const datosEscritos = (venueId: string) => mockStaffVenueUpdateMany.mock.calls.find(c => c[0].where.id === `sv-${venueId}`)?.[0].data
const pinEscrito = (venueId: string) => datosEscritos(venueId)?.pin

describe('Invitación: PINs de asignaciones existentes', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockInvitationPermissions = null
    mockConContratosNuevos = false
    mockSucursales.mockResolvedValue([{ id: 'venue-1' }])
    mockStaffVenueFindFirst.mockResolvedValue(null)
    mockStaffVenueFindMany.mockResolvedValue([])
    mockStaffVenueUpdateMany.mockResolvedValue({ count: 1 })
  })

  it('(a) principal activa con PIN y aceptación sin PIN: conserva el suyo sin reescribirlo', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { pin: '4821' })])
    await aceptar()
    expect(datosEscritos('venue-1')).not.toHaveProperty('pin')
  })

  it('(b) principal activa que reescribe su mismo PIN: sin conflicto, conserva 4821', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { pin: '4821' })])
    await aceptar('4821')
    expect(mockStaffVenueFindFirst.mock.calls[0][0].where).toMatchObject({ staffId: { not: 'staff-1' } })
    expect(mockStaffVenueFindFirst.mock.calls[0][0].where).not.toHaveProperty('active')
    expect(pinEscrito('venue-1')).toBe('4821')
  })

  it('principal activa SIN PIN y aceptación sin PIN: no escribe `pin` (no borra uno que el dueño acaba de poner)', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1')])
    await aceptar()
    expect(datosEscritos('venue-1')).not.toHaveProperty('pin')
  })

  it('(c) secundaria activa con PIN: lo conserva al reinvitar a todas', async () => {
    mockInvitationPermissions = { inviteToAllVenues: true }
    mockSucursales.mockResolvedValue([{ id: 'venue-1' }, { id: 'venue-2' }])
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1'), fila('venue-2', { pin: '5555' })])
    await aceptar()
    expect(datosEscritos('venue-2')).not.toHaveProperty('pin')
  })

  it('(d) secundaria dada de baja con PIN viejo que se reactiva: queda sin PIN', async () => {
    mockInvitationPermissions = { inviteToAllVenues: true }
    mockSucursales.mockResolvedValue([{ id: 'venue-1' }, { id: 'venue-2' }])
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1'), fila('venue-2', { active: false, pin: '7777' })])
    await aceptar()
    expect(pinEscrito('venue-2')).toBeNull()
  })

  // D8 (Codex b1b r29 #1): sin contratos nuevos en el negocio (la marca viene con la invitación), aceptar es develop: ni otra lectura
  // antes de contar ni un conteo por la ficha principal que vuelve.
  it('planes libres apagado: la ficha principal inactiva vuelve sin consultar contratos nuevos ni contar (como develop)', async () => {
    const { assertCanAddSeatsBulk } = jest.requireMock('../../../src/services/access/seatCap.service')
    const { contratosNuevosQueMandan } = jest.requireMock('../../../src/services/planesLibres/planQueManda')
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { active: false })])
    await aceptar()
    expect(contratosNuevosQueMandan).not.toHaveBeenCalled()
    expect(assertCanAddSeatsBulk).not.toHaveBeenCalled()
  })

  it('con contratos nuevos en el negocio: la ficha principal que vuelve se cuenta como reactivación (B4, r5 #2)', async () => {
    const { assertCanAddSeatsBulk } = jest.requireMock('../../../src/services/access/seatCap.service')
    mockConContratosNuevos = true
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { active: false })])
    await aceptar()
    expect(assertCanAddSeatsBulk).toHaveBeenCalledWith([], {
      primaryVenueId: 'venue-1',
      excludeInvitationId: 'inv-1',
      reactivaciones: ['venue-1'],
      db: expect.anything(),
    })
  })

  it('hz:6aeee04e:D1: «a todas» que prende una ficha apagada en OTRA sucursal cuenta ese lugar del plan', async () => {
    const { lockSeatCap, assertCanAddSeatsBulk } = jest.requireMock('../../../src/services/access/seatCap.service')
    mockInvitationPermissions = { inviteToAllVenues: true }
    mockSucursales.mockResolvedValue([{ id: 'venue-1' }, { id: 'venue-2' }, { id: 'venue-3' }])
    mockStaffVenueFindMany.mockResolvedValue([
      fila('venue-1', { active: false }), // la principal: su invitación ya reservaba el lugar
      fila('venue-2', { active: false }), // otra sucursal: vuelve a ocupar uno
      fila('venue-3'), // ya activa: no cambia nada
    ])
    await aceptar()
    // El candado va sobre TODAS las que toca (Codex r1 #2); sólo se cuenta la que gana un lugar.
    expect(lockSeatCap).toHaveBeenCalledWith(expect.anything(), ['venue-1', 'venue-2', 'venue-3'])
    expect(assertCanAddSeatsBulk).toHaveBeenCalledWith(['venue-2'], {
      primaryVenueId: 'venue-1',
      excludeInvitationId: 'inv-1',
      db: lockSeatCap.mock.calls[0][0], // la misma conexión que el candado (hz:fcd47470:D2)
    })
  })

  it('hz:6aeee04e:D1: en el milisegundo EXACTO del vencimiento tampoco pasa (el conteo ya no la cuenta; Codex r2 #4)', async () => {
    const { lockSeatCap } = jest.requireMock('../../../src/services/access/seatCap.service')
    const prisma = jest.requireMock('../../../src/utils/prismaClient').default
    const vence = new Date(Date.now() + 60_000)
    // La invitación vence en 1 min; al tomar el candado el reloj marca justo ese instante.
    const original = prisma.$transaction.getMockImplementation()
    prisma.$transaction.mockImplementationOnce(async (cb: any) =>
      original(async (tx: any) => {
        const findFirst = tx.invitation.findFirst
        tx.invitation.findFirst = async (...a: any[]) => ({ ...(await findFirst(...a)), expiresAt: vence })
        return cb(tx)
      }),
    )
    lockSeatCap.mockImplementationOnce(async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] })
      jest.setSystemTime(vence)
    })
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { active: false })])
    try {
      await expect(aceptar()).rejects.toMatchObject({ statusCode: 410 })
    } finally {
      jest.useRealTimers()
    }
    expect(mockStaffVenueUpdateMany).not.toHaveBeenCalled()
  })

  it('hz:6aeee04e:D1: la invitación que vence mientras se esperaba el candado ya no reservaba lugar: 410 y nada escrito', async () => {
    const { lockSeatCap } = jest.requireMock('../../../src/services/access/seatCap.service')
    // Al tomar el candado, el reloj ya pasó el vencimiento (la invitación vence mañana: se adelanta dos días). Sólo el reloj:
    // los temporizadores siguen reales.
    lockSeatCap.mockImplementationOnce(async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'] })
      jest.setSystemTime(Date.now() + 2 * 86400000)
    })
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { active: false })])
    try {
      await expect(aceptar()).rejects.toMatchObject({ statusCode: 410 })
    } finally {
      jest.useRealTimers()
    }
    expect(mockStaffVenueUpdateMany).not.toHaveBeenCalled()
  })

  it('hz:6aeee04e:D1: con esa otra sucursal llena, no se acepta nada (403 del tope, ninguna ficha escrita)', async () => {
    const { assertCanAddSeatsBulk } = jest.requireMock('../../../src/services/access/seatCap.service')
    const { ForbiddenError } = jest.requireActual('../../../src/errors/AppError')
    assertCanAddSeatsBulk.mockRejectedValueOnce(new ForbiddenError('Llegaste al límite', 'SEAT_CAP_REACHED'))
    mockInvitationPermissions = { inviteToAllVenues: true }
    mockSucursales.mockResolvedValue([{ id: 'venue-1' }, { id: 'venue-2' }])
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1'), fila('venue-2', { active: false })])
    await expect(aceptar()).rejects.toMatchObject({ code: 'SEAT_CAP_REACHED' })
    expect(mockStaffVenueUpdateMany).not.toHaveBeenCalled()
  })

  it('D15: reactivar una ficha existente también toma el candado del tope (no se cruza con un «Activar» a mano)', async () => {
    const { lockSeatCap, assertCanAddSeatsBulk } = jest.requireMock('../../../src/services/access/seatCap.service')
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { active: false, pin: '7777' })])
    await aceptar()
    expect(lockSeatCap).toHaveBeenCalledWith(expect.anything(), ['venue-1'])
    // Sólo se cuenta un lugar NUEVO: la ficha que vuelve ocupa el que su invitación ya reservaba.
    expect(assertCanAddSeatsBulk).not.toHaveBeenCalled()
  })

  it('(e) principal con PIN nuevo: se escribe', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { pin: '4821' })])
    await aceptar('9090')
    expect(pinEscrito('venue-1')).toBe('9090')
  })

  it('decisión A: suspendida por cupo vuelve SIN su PIN viejo al aceptar y se le quita la marca', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { active: false, deactivatedBySeatCap: true, pin: '4821' })])
    await aceptar()
    expect(datosEscritos('venue-1')).toMatchObject({ active: true, pin: null, deactivatedBySeatCap: false })
  })

  it('decisión A: con la marca de cupo vieja tras una baja manual («Desactivar» de Organización), el PIN tampoco revive', async () => {
    const row: any = fila('venue-1', { active: false, deactivatedBySeatCap: true, pin: '4821' })
    mockStaffVenueFindMany.mockImplementation(async () => [{ ...row }])
    mockStaffVenueUpdateMany.mockImplementation(async ({ data }: any) => (Object.assign(row, data), { count: 1 }))
    await aceptar()
    expect(row).toMatchObject({ active: true, pin: null, deactivatedBySeatCap: false })
  })

  it('principal que fue baja real y no trae PIN nuevo: null', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { active: false, pin: '4821' })])
    await aceptar()
    expect(pinEscrito('venue-1')).toBeNull()
  })

  it('PIN de otra persona (activa o inactiva) en la sucursal: 409', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1')])
    mockStaffVenueFindFirst.mockResolvedValue({ id: 'otra', staffId: 'staff-2', active: false })
    await expect(aceptar('1234')).rejects.toMatchObject({ statusCode: 409 })
  })

  it('dos aceptan el mismo PIN a la vez y la base frena a la segunda (P2002 en venueId+pin): 409 «PIN no disponible»', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1')])
    mockStaffVenueUpdateMany.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { modelName: 'StaffVenue', target: ['venueId', 'pin'] },
      }),
    )
    await expect(aceptar('1234')).rejects.toMatchObject({ statusCode: 409, message: 'PIN no disponible. Por favor, elige otro diferente.' })
  })

  it('un P2002 de OTRO único no se disfraza de PIN no disponible', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1')])
    mockStaffVenueUpdateMany.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { modelName: 'StaffVenue', target: ['staffId', 'venueId'] },
      }),
    )
    await expect(aceptar('1234')).rejects.toMatchObject({ code: 'P2002' })
  })

  it('la escritura va condicionada a lo que se leyó (activa, marca de cupo, PIN, rol y conjunto de permisos)', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { pin: '4821' })])
    await aceptar()
    const where = mockStaffVenueUpdateMany.mock.calls[0][0].where
    expect(where).toEqual({
      id: 'sv-venue-1',
      active: true,
      deactivatedBySeatCap: false,
      pin: '4821',
      role: StaffRole.WAITER,
      permissionSetId: null,
    })
  })

  it('el dueño guardó un conjunto de permisos mientras se aceptaba una fila inactiva: 409 y no se borra su conjunto', async () => {
    const leida = fila('venue-1', { active: false })
    // En la base, el dueño ya guardó «Conjunto de Permisos» después de la lectura.
    const enLaBase: any = { ...leida, permissionSetId: 'ps-nuevo' }
    mockStaffVenueFindMany.mockResolvedValue([leida])
    mockStaffVenueUpdateMany.mockImplementation(async ({ where, data }: any) => {
      const coincide = Object.entries(where).every(([k, v]) => enLaBase[k] === v)
      if (!coincide) return { count: 0 }
      Object.assign(enLaBase, data)
      return { count: 1 }
    })
    await expect(aceptar()).rejects.toMatchObject({ statusCode: 409 })
    expect(enLaBase).toMatchObject({ permissionSetId: 'ps-nuevo', active: false })
  })

  it('el dueño la apagó mientras se aceptaba (la fila ya no es la que se leyó): 409, vuelve a intentar', async () => {
    mockStaffVenueFindMany.mockResolvedValue([fila('venue-1', { pin: '4821' })])
    mockStaffVenueUpdateMany.mockResolvedValue({ count: 0 })
    await expect(aceptar()).rejects.toMatchObject({
      statusCode: 409,
      message: 'Tu acceso a esta sucursal cambió mientras aceptabas la invitación. Vuelve a intentarlo.',
    })
  })
})
