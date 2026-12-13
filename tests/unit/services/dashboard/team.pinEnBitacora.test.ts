/**
 * hz:4f44541a:D6 — El PIN es la llave para autorizar en la caja. Cambiarlo desde «Equipo» no dejaba rastro en la bitácora (sólo el
 * rol y el «activo»), y el candado de rango de D3 rechazaba con 403 sin escribir `PERMISSION_DENIED`: si alguien se ponía el PIN de
 * otro, o lo intentaba, no quedaba quién ni cuándo. Ahora queda `PIN_UPDATED` (la acción que ya escribe el PIN de la organización)
 * y `PERMISSION_DENIED`, y en ninguno va el PIN.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { StaffRole } from '@prisma/client'
import { inviteTeamMember, removeTeamMember, updateTeamMember } from '@/services/dashboard/team.dashboard.service'
import { exigirRangoSobreConjunto } from '@/services/access/rangoEnLaSucursal'
import { getContext, runWithContext } from '@/observability/executionContext'
import logger from '@/config/logger'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendTeamInvitation: jest.fn().mockResolvedValue(true) } }))
jest.mock('@/services/dashboard/venueRoleConfig.dashboard.service', () => ({ getRoleDisplayName: jest.fn().mockResolvedValue('Mesero') }))

const VENUE = 'cvenue000000000000000000a'
const ORG = 'corg00000000000000000000a'
const OBJETIVO = 'csvobjetivo00000000000000'
const STAFF_OBJETIVO = 'cstobjetivo00000000000000'
const QUIEN_CAMBIA = 'cstquiencambia00000000000'
const PIN_VIEJO = '4821'
const PIN_NUEVO = '739154'

function fila(role: StaffRole, pin: string | null = PIN_VIEJO) {
  return {
    id: OBJETIVO,
    staffId: STAFF_OBJETIVO,
    venueId: VENUE,
    role,
    active: true,
    pin,
    pinVersion: 7,
    startDate: new Date('2026-01-01T00:00:00.000Z'),
    endDate: null,
    staff: { id: STAFF_OBJETIVO, firstName: 'Ana', lastName: 'Prueba', email: 'a@x.mx', active: true },
    permissionSet: null,
  }
}

function objetivo(role: StaffRole, pin: string | null = PIN_VIEJO) {
  // La búsqueda de «¿ese PIN ya lo usa otra persona?» (lleva `pin` en el where) contesta que está libre.
  prismaMock.staffVenue.findFirst.mockImplementation(((args: any) => Promise.resolve(args?.where?.pin ? null : fila(role, pin))) as any)
  prismaMock.staffVenue.update.mockResolvedValue(fila(role, pin) as any)
  prismaMock.staffOrganization.findUnique.mockResolvedValue(null)
}

// `logAction` está simulado para todas las pruebas (setup.ts): se lee lo que se le pidió escribir.
const escrito = () => (logAction as jest.Mock).mock.calls.map(([a]) => a)
const filas = (accion: string) => escrito().filter(a => a.action === accion)
/** Lo que se escribió en la bitácora y en el log, en texto: ahí no puede aparecer ningún PIN. */
/** La fila del rechazo se escribe sin que el 403 la espere: se deja correr lo pendiente antes de mirarla. */
const sinPendientes = () => new Promise(r => setImmediate(r))
const todoLoEscrito = () => JSON.stringify([escrito(), (logger.info as jest.Mock).mock.calls])

beforeEach(() => {
  prismaMock.venue.findUnique.mockResolvedValue({ organizationId: ORG } as any)
  prismaMock.staffVenue.count.mockResolvedValue(3)
  prismaMock.staffVenue.findFirst.mockReset()
  prismaMock.staff.findFirst.mockResolvedValue(null)
  ;(logger.info as jest.Mock).mockClear()
})

describe('PIN_UPDATED: cambiar el PIN desde «Equipo» deja quién y cuándo', () => {
  it('el DUEÑO le pone PIN nuevo a un MESERO: una fila, a nombre de quien cambia, sin el PIN', async () => {
    objetivo(StaffRole.WAITER)
    await updateTeamMember(VENUE, OBJETIVO, { pin: PIN_NUEVO, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.OWNER } as any)

    expect(filas('PIN_UPDATED')).toHaveLength(1)
    expect(logAction).toHaveBeenCalledWith({
      staffId: QUIEN_CAMBIA,
      venueId: VENUE,
      action: 'PIN_UPDATED',
      entity: 'Staff',
      entityId: STAFF_OBJETIVO,
      data: { nombre: 'Ana Prueba' },
    })
    expect(todoLoEscrito()).not.toContain(PIN_NUEVO)
    expect(todoLoEscrito()).not.toContain(PIN_VIEJO)
  })

  it('quitarle el PIN también queda', async () => {
    objetivo(StaffRole.WAITER)
    await updateTeamMember(VENUE, OBJETIVO, { pin: '', performedBy: QUIEN_CAMBIA, callerRole: StaffRole.OWNER } as any)
    expect(filas('PIN_UPDATED')).toHaveLength(1)
    expect(todoLoEscrito()).not.toContain(PIN_VIEJO)
  })

  it('guardar el MISMO PIN que ya tenía (o seguir sin PIN) no escribe nada', async () => {
    objetivo(StaffRole.WAITER)
    await updateTeamMember(VENUE, OBJETIVO, { pin: PIN_VIEJO, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.OWNER } as any)
    objetivo(StaffRole.WAITER, null)
    await updateTeamMember(VENUE, OBJETIVO, { pin: '', performedBy: QUIEN_CAMBIA, callerRole: StaffRole.OWNER } as any)
    expect(filas('PIN_UPDATED')).toHaveLength(0)
  })

  it('cambiar sólo el rol no escribe PIN_UPDATED', async () => {
    objetivo(StaffRole.WAITER)
    await updateTeamMember(VENUE, OBJETIVO, { role: StaffRole.CASHIER, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.OWNER } as any)
    expect(filas('PIN_UPDATED')).toHaveLength(0)
    expect(filas('ROLE_CHANGED')).toHaveLength(1)
  })
})

describe('PERMISSION_DENIED: el 403 del candado de rango deja rastro', () => {
  it('un GERENTE intenta cambiarle el PIN al DUEÑO: 403 y una fila a su nombre, sin el PIN', async () => {
    objetivo(StaffRole.OWNER)
    await expect(
      updateTeamMember(VENUE, OBJETIVO, { pin: PIN_NUEVO, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.MANAGER } as any),
    ).rejects.toThrow('No puedes cambiar a alguien con un rol mayor al tuyo.')

    await sinPendientes()
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
    expect(filas('PERMISSION_DENIED')).toHaveLength(1)
    expect(logAction).toHaveBeenCalledWith({
      staffId: QUIEN_CAMBIA,
      venueId: VENUE,
      action: 'PERMISSION_DENIED',
      entity: 'StaffVenue',
      entityId: OBJETIVO,
      // Sin el nombre, el dueño leía «Permiso denegado · Empleado en la sucursal · cmtwfpb9…» y no sabía con quién fue.
      data: { nombre: 'Ana Prueba', motivo: 'No puedes cambiar a alguien con un rol mayor al tuyo.', userRole: StaffRole.MANAGER },
    })
    expect(filas('PIN_UPDATED')).toHaveLength(0)
    expect(todoLoEscrito()).not.toContain(PIN_NUEVO)
  })

  it('un DUEÑO rechazado por un superadmin no deja fila: «rol mayor» a un dueño delataría el cargo oculto (Codex r1 #4)', async () => {
    objetivo(StaffRole.SUPERADMIN)
    await expect(
      updateTeamMember(VENUE, OBJETIVO, { pin: PIN_NUEVO, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.OWNER } as any),
    ).rejects.toThrow('No puedes cambiar a alguien con un rol mayor al tuyo.')
    await sinPendientes()
    expect(filas('PERMISSION_DENIED')).toHaveLength(0)
  })

  it('un ADMIN rechazado por un superadmin sí deja fila, sin el rango (el panel lo enseña como dueño)', async () => {
    objetivo(StaffRole.SUPERADMIN)
    await expect(
      updateTeamMember(VENUE, OBJETIVO, { pin: PIN_NUEVO, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.ADMIN } as any),
    ).rejects.toThrow()
    await sinPendientes()
    expect(filas('PERMISSION_DENIED')).toHaveLength(1)
    expect(JSON.stringify(filas('PERMISSION_DENIED'))).not.toContain('SUPERADMIN')
  })

  it('la fila se escribe fuera del freno de la petición del MCP (no la cuenta como trabajo vivo; Codex r1 #5)', async () => {
    objetivo(StaffRole.OWNER)
    let frenoAlEscribir: unknown = 'sin llamar'
    ;(logAction as jest.Mock).mockImplementationOnce(() => {
      frenoAlEscribir = getContext()?.cancellation
      return Promise.resolve()
    })
    const cancellation = { signal: new AbortController().signal, hasWritten: false, refused: false }
    await runWithContext({ correlationId: 'c3', source: 'mcp', entrypoint: 'tool', userId: QUIEN_CAMBIA, cancellation } as any, () =>
      expect(
        updateTeamMember(VENUE, OBJETIVO, { pin: PIN_NUEVO, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.MANAGER } as any),
      ).rejects.toThrow(),
    )
    await sinPendientes()
    expect(filas('PERMISSION_DENIED')).toHaveLength(1)
    expect(frenoAlEscribir).toBeUndefined()
  })

  it('quitar del equipo (DELETE) toma a quien pide de la petición en curso', async () => {
    objetivo(StaffRole.ADMIN)
    await runWithContext({ correlationId: 'c1', source: 'http', entrypoint: 'DELETE /team/:id', userId: QUIEN_CAMBIA }, () =>
      expect(removeTeamMember(VENUE, OBJETIVO, StaffRole.MANAGER)).rejects.toThrow(),
    )
    await sinPendientes()
    expect(filas('PERMISSION_DENIED')).toHaveLength(1)
    expect(filas('PERMISSION_DENIED')[0]).toMatchObject({ staffId: QUIEN_CAMBIA, entityId: OBJETIVO })
  })

  it('el conjunto de permisos que usa alguien de rango mayor también deja su fila', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-dueno' } as any)
    prismaMock.permissionSet.findFirst.mockResolvedValue({ name: 'Caja de noche' } as any)
    await runWithContext({ correlationId: 'c2', source: 'http', entrypoint: 'PUT /permission-sets/:id', userId: QUIEN_CAMBIA }, () =>
      expect(exigirRangoSobreConjunto(VENUE, 'cpermset00000000000000000', StaffRole.MANAGER)).rejects.toThrow(),
    )
    await sinPendientes()
    expect(filas('PERMISSION_DENIED')).toHaveLength(1)
    expect(filas('PERMISSION_DENIED')[0]).toMatchObject({
      staffId: QUIEN_CAMBIA,
      venueId: VENUE,
      entity: 'permission-set',
      entityId: 'cpermset00000000000000000',
      data: { nombre: 'Caja de noche', motivo: expect.stringContaining('Este conjunto'), userRole: StaffRole.MANAGER },
    })
  })

  it('un DUEÑO rechazado por un conjunto sólo puede deberse a un superadmin: no deja fila (Codex r1 #4)', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({ id: 'sv-superadmin' } as any)
    await expect(exigirRangoSobreConjunto(VENUE, 'cpermset00000000000000000', StaffRole.OWNER)).rejects.toThrow()
    await sinPendientes()
    expect(filas('PERMISSION_DENIED')).toHaveLength(0)
  })

  it('si leer el nombre falla, el 403 y su fila salen igual (sin nombre)', async () => {
    objetivo(StaffRole.OWNER)
    const leer = prismaMock.staffVenue.findFirst.getMockImplementation()!
    prismaMock.staffVenue.findFirst.mockImplementation(((args: any) =>
      args?.select?.staff ? Promise.reject(new Error('sin base')) : leer(args)) as any)
    await expect(
      updateTeamMember(VENUE, OBJETIVO, { pin: PIN_NUEVO, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.MANAGER } as any),
    ).rejects.toThrow('No puedes cambiar a alguien con un rol mayor al tuyo.')
    await sinPendientes()
    expect(filas('PERMISSION_DENIED')).toHaveLength(1)
    expect(filas('PERMISSION_DENIED')[0].data).toEqual({
      motivo: 'No puedes cambiar a alguien con un rol mayor al tuyo.',
      userRole: StaffRole.MANAGER,
    })
  })

  it('el 403 no espera a leer el nombre: aunque esa lectura se cuelgue, el rechazo sale (Codex r2 #4)', async () => {
    objetivo(StaffRole.OWNER)
    const leer = prismaMock.staffVenue.findFirst.getMockImplementation()!
    prismaMock.staffVenue.findFirst.mockImplementation(((args: any) => (args?.select?.staff ? new Promise(() => {}) : leer(args))) as any)
    await expect(
      updateTeamMember(VENUE, OBJETIVO, { pin: PIN_NUEVO, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.MANAGER } as any),
    ).rejects.toThrow('No puedes cambiar a alguien con un rol mayor al tuyo.')
  })

  it('lo que sí se puede no escribe PERMISSION_DENIED', async () => {
    objetivo(StaffRole.WAITER)
    await updateTeamMember(VENUE, OBJETIVO, { pin: PIN_NUEVO, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.MANAGER } as any)
    await sinPendientes()
    expect(filas('PERMISSION_DENIED')).toHaveLength(0)
  })
})

describe('Dos guardados del PIN a la vez dejan UNA fila (Codex r1 #1)', () => {
  it('el guardado lleva la versión del PIN que se leyó: si otro lo cambió en medio, no pisa ni escribe', async () => {
    objetivo(StaffRole.WAITER)
    prismaMock.staffVenue.update.mockRejectedValueOnce(Object.assign(new Error('no encontrado'), { code: 'P2025' }))
    await expect(
      updateTeamMember(VENUE, OBJETIVO, { pin: PIN_NUEVO, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.OWNER } as any),
    ).rejects.toThrow('Esta persona cambió mientras guardabas. Abre su ficha otra vez.')
    expect(prismaMock.staffVenue.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ pinVersion: 7 }) }),
    )
    expect(filas('PIN_UPDATED')).toHaveLength(0)
  })

  it('sin PIN en el guardado, no se exige su versión (el rol sigue como antes)', async () => {
    objetivo(StaffRole.WAITER)
    await updateTeamMember(VENUE, OBJETIVO, { role: StaffRole.CASHIER, performedBy: QUIEN_CAMBIA, callerRole: StaffRole.OWNER } as any)
    expect(prismaMock.staffVenue.update.mock.calls[0][0].where).not.toHaveProperty('pinVersion')
  })
})

describe('«Agregar al equipo» con PIN también deja rastro (Codex r1 #3)', () => {
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({
      id: VENUE,
      slug: 'v',
      name: 'Sucursal',
      organizationId: ORG,
      seatCapExempt: true,
    } as any)
    prismaMock.staff.findUnique.mockResolvedValue({ firstName: 'Quien', lastName: 'Agrega' } as any)
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
    prismaMock.invitation.findFirst.mockResolvedValue(null)
    prismaMock.invitation.create.mockResolvedValue({ id: 'cinv0000000000000000000000', email: 'x@y.mx', role: StaffRole.WAITER } as any)
    prismaMock.staff.create.mockResolvedValue({ id: STAFF_OBJETIVO, email: 'x@y.mx' } as any)
    prismaMock.staffOrganization.upsert.mockResolvedValue({} as any)
    prismaMock.staffVenue.upsert.mockResolvedValue({ id: OBJETIVO } as any)
    prismaMock.invitation.update.mockResolvedValue({} as any)
  })

  it('una fila STAFF_CREATED a nombre de quien agrega, que dice si quedó con PIN, sin el PIN', async () => {
    await inviteTeamMember(VENUE, QUIEN_CAMBIA, {
      firstName: 'Ana',
      lastName: 'Prueba',
      role: StaffRole.WAITER,
      type: 'tpv-only',
      pin: PIN_NUEVO,
    } as any)
    expect(filas('STAFF_CREATED')).toHaveLength(1)
    expect(filas('STAFF_CREATED')[0]).toEqual({
      staffId: QUIEN_CAMBIA,
      venueId: VENUE,
      action: 'STAFF_CREATED',
      entity: 'Staff',
      entityId: STAFF_OBJETIVO,
      data: { nombre: 'Ana Prueba', role: StaffRole.WAITER, conPin: true },
    })
    expect(todoLoEscrito()).not.toContain(PIN_NUEVO)
  })

  it('agregar a todas las sucursales deja una fila en la bitácora de cada una, y dice dónde quedó sin PIN (estaba ocupado)', async () => {
    const OTRA = 'cvenue000000000000000000b'
    prismaMock.venue.findMany.mockResolvedValue([
      { id: VENUE, name: 'Sucursal' },
      { id: OTRA, name: 'Otra' },
    ] as any)
    // En la otra sucursal el PIN ya lo usa alguien: ahí se agrega sin PIN.
    prismaMock.staffVenue.findFirst.mockImplementation(((args: any) =>
      Promise.resolve(args?.where?.venueId === OTRA && args?.where?.pin ? { staff: { firstName: 'X', lastName: 'Y' } } : null)) as any)
    await inviteTeamMember(VENUE, QUIEN_CAMBIA, {
      firstName: 'Ana',
      lastName: 'Prueba',
      role: StaffRole.ADMIN,
      type: 'tpv-only',
      pin: PIN_NUEVO,
      inviteToAllVenues: true,
    } as any)
    expect(filas('STAFF_CREATED').map(f => [f.venueId, f.data.conPin])).toEqual([
      [VENUE, true],
      [OTRA, false],
    ])
    expect(todoLoEscrito()).not.toContain(PIN_NUEVO)
  })

  it('si una sucursal posterior rechaza el alta, la que ya quedó con PIN deja su fila igual (Codex r2 #3)', async () => {
    prismaMock.venue.findMany.mockResolvedValue([
      { id: VENUE, name: 'Sucursal' },
      { id: 'cvenue000000000000000000b', name: 'Otra' },
    ] as any)
    prismaMock.staffVenue.upsert.mockResolvedValueOnce({ id: OBJETIVO } as any).mockRejectedValueOnce(new Error('cupo lleno'))
    await expect(
      inviteTeamMember(VENUE, QUIEN_CAMBIA, {
        firstName: 'Ana',
        lastName: 'Prueba',
        role: StaffRole.ADMIN,
        type: 'tpv-only',
        pin: PIN_NUEVO,
        inviteToAllVenues: true,
      } as any),
    ).rejects.toThrow('cupo lleno')
    expect(filas('STAFF_CREATED')).toHaveLength(1)
    expect(filas('STAFF_CREATED')[0].data).toEqual({ nombre: 'Ana Prueba', role: StaffRole.ADMIN, conPin: true })
  })

  it('la fila del alta se escribe fuera del freno de la petición del MCP (Codex r2 #5)', async () => {
    let frenoAlEscribir: unknown = 'sin llamar'
    ;(logAction as jest.Mock).mockImplementationOnce(() => {
      frenoAlEscribir = getContext()?.cancellation
      return Promise.resolve()
    })
    const cancellation = { signal: new AbortController().signal, hasWritten: false, refused: false }
    await runWithContext({ correlationId: 'c4', source: 'mcp', entrypoint: 'tool', userId: QUIEN_CAMBIA, cancellation } as any, () =>
      inviteTeamMember(VENUE, QUIEN_CAMBIA, {
        firstName: 'Ana',
        lastName: 'Prueba',
        role: StaffRole.WAITER,
        type: 'tpv-only',
        pin: PIN_NUEVO,
      } as any),
    )
    expect(filas('STAFF_CREATED')).toHaveLength(1)
    expect(frenoAlEscribir).toBeUndefined()
  })
})
