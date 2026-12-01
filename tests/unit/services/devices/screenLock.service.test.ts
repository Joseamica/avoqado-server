/**
 * Bloqueo de pantalla con PIN del POS — la única escritora del ajuste (`setScreenLock`).
 *
 * Lo que se prueba es lo que cuesta si sale mal: QUIÉN puede cambiarlo (sólo dueño, administrador o superadmin, con el rol
 * releído dentro de la transacción para la sucursal del aparato), SOBRE QUÉ aparato (el que sigue en esa sucursal) y que
 * cada cambio deje la bitácora con antes, después y de dónde vino.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import { getUserAccess } from '@/services/access/access.service'
import { SCREEN_LOCK_ADMIN_ONLY_MESSAGE, setScreenLock } from '@/services/devices/screenLock.service'

jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: jest.fn(),
}))

const VENUE = 'venue-a'
const OTRA = 'venue-b'
const TERMINAL = 'pos-1'
const mockedAccess = getUserAccess as jest.MockedFunction<typeof getUserAccess>

function aparato(over: Record<string, unknown> = {}) {
  return { id: TERMINAL, venueId: VENUE, type: 'POS_ANDROID', screenLockEnabled: false, screenLockMinutes: 2, ...over }
}

function conRol(role: string | null) {
  mockedAccess.mockImplementation((async () => {
    if (!role) throw new Error('sin acceso')
    return { role } as any
  }) as any)
}

beforeEach(() => {
  prismaMock.$queryRaw.mockResolvedValue([{ id: TERMINAL, venueId: VENUE }])
  prismaMock.terminal.findUnique.mockResolvedValue(aparato() as any)
  prismaMock.terminal.update.mockResolvedValue({} as any)
  conRol('ADMIN')
})

const actor = { staffId: 'staff-1', venueId: VENUE }

describe('setScreenLock — quién', () => {
  it.each(['OWNER', 'ADMIN', 'SUPERADMIN'])('%s: guarda', async role => {
    conRol(role)
    const r = await setScreenLock(TERMINAL, { enabled: true }, actor, 'DASHBOARD')
    expect(r).toMatchObject({ screenLockEnabled: true, screenLockMinutes: 2, changed: true })
    expect(prismaMock.terminal.update).toHaveBeenCalledWith({
      where: { id: TERMINAL, venueId: VENUE },
      data: { screenLockEnabled: true, screenLockMinutes: 2 },
    })
  })

  it.each(['MANAGER', 'CASHIER', 'WAITER', 'VIEWER'])('🔴 %s: 403 con el mensaje, y no se escribe nada', async role => {
    conRol(role)
    await expect(setScreenLock(TERMINAL, { enabled: true }, actor, 'POS')).rejects.toMatchObject({
      statusCode: 403,
      message: SCREEN_LOCK_ADMIN_ONLY_MESSAGE,
    })
    expect(SCREEN_LOCK_ADMIN_ONLY_MESSAGE).toBe('Sólo un administrador o propietario puede cambiar el bloqueo de pantalla')
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('sin acceso a la sucursal (el resolutor lanza): 403', async () => {
    conRol(null)
    await expect(setScreenLock(TERMINAL, { enabled: true }, actor, 'MCP')).rejects.toMatchObject({ statusCode: 403 })
  })

  it('🔴 el rol se relee DENTRO de la transacción y para la sucursal del aparato', async () => {
    await setScreenLock(TERMINAL, { minutes: 5 }, actor, 'DASHBOARD')
    expect(prismaMock.$transaction).toHaveBeenCalled()
    // El quinto argumento es el cliente de la transacción (aquí el mismo mock): leer fuera de ella no cuenta.
    expect(mockedAccess).toHaveBeenCalledWith('staff-1', VENUE, undefined, undefined, prismaMock)
  })
})

describe('setScreenLock — sobre qué', () => {
  it('🔴 el aparato ya es de otra sucursal: 409 y no se escribe', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ id: TERMINAL, venueId: OTRA }])
    await expect(setScreenLock(TERMINAL, { enabled: true }, actor, 'DASHBOARD')).rejects.toMatchObject({ statusCode: 409 })
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })

  it('🔴 se mudó entre la lectura y la escritura (la escritura acotada no encuentra la fila): 409', async () => {
    const { Prisma } = jest.requireActual('@prisma/client')
    prismaMock.terminal.update.mockRejectedValue(new Prisma.PrismaClientKnownRequestError('no', { code: 'P2025', clientVersion: 'x' }))
    await expect(setScreenLock(TERMINAL, { enabled: true }, actor, 'DASHBOARD')).rejects.toMatchObject({ statusCode: 409 })
  })

  it('no existe: 404', async () => {
    prismaMock.$queryRaw.mockResolvedValue([])
    await expect(setScreenLock(TERMINAL, { enabled: true }, actor, 'DASHBOARD')).rejects.toMatchObject({ statusCode: 404 })
  })

  it.each(['POS_ANDROID', 'POS_DESKTOP'])('%s: sí lo admite', async type => {
    prismaMock.terminal.findUnique.mockResolvedValue(aparato({ type }) as any)
    await expect(setScreenLock(TERMINAL, { enabled: true }, actor, 'DASHBOARD')).resolves.toMatchObject({ screenLockEnabled: true })
  })

  it.each(['POS_IOS', 'TPV_ANDROID', 'KDS'])('%s: no lo admite (422) y no se escribe', async type => {
    prismaMock.terminal.findUnique.mockResolvedValue(aparato({ type }) as any)
    await expect(setScreenLock(TERMINAL, { enabled: true }, actor, 'DASHBOARD')).rejects.toMatchObject({ statusCode: 422 })
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })

  it.each([0, 3, 15, -1])('minutos %s: 422 (sólo 1, 2, 5 o 10)', async minutes => {
    await expect(setScreenLock(TERMINAL, { minutes }, actor, 'DASHBOARD')).rejects.toMatchObject({ statusCode: 422 })
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })
})

describe('setScreenLock — bitácora', () => {
  it('deja antes, después y de dónde vino', async () => {
    await setScreenLock(TERMINAL, { enabled: true, minutes: 5 }, { ...actor, deviceUid: 'tablet-1' }, 'POS')
    expect(logAction).toHaveBeenCalledWith({
      staffId: 'staff-1',
      venueId: VENUE,
      action: 'TERMINAL_SCREEN_LOCK_UPDATED',
      entity: 'Terminal',
      entityId: TERMINAL,
      data: {
        antes: { screenLockEnabled: false, screenLockMinutes: 2 },
        despues: { screenLockEnabled: true, screenLockMinutes: 5 },
        source: 'POS',
        deviceUid: 'tablet-1',
      },
    })
  })

  it('lo mismo que ya tenía: no escribe ni deja bitácora', async () => {
    const r = await setScreenLock(TERMINAL, { enabled: false, minutes: 2 }, actor, 'DASHBOARD')
    expect(r).toMatchObject({ changed: false, screenLockEnabled: false, screenLockMinutes: 2 })
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
  })

  it('cambiar sólo los minutos conserva si estaba prendido', async () => {
    prismaMock.terminal.findUnique.mockResolvedValue(aparato({ screenLockEnabled: true }) as any)
    await setScreenLock(TERMINAL, { minutes: 10 }, actor, 'DASHBOARD')
    expect(prismaMock.terminal.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { screenLockEnabled: true, screenLockMinutes: 10 } }),
    )
  })
})
