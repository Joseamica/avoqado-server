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

/** El acceso que devuelve el resolutor: el rol y los permisos EFECTIVOS (por defecto, con `tpv-settings:update`). */
function conRol(role: string | null, corePermissions: string[] = ['tpv:read', 'tpv-settings:read', 'tpv-settings:update']) {
  mockedAccess.mockImplementation((async () => {
    if (!role) throw new Error('sin acceso')
    return { role, corePermissions } as any
  }) as any)
}

/** El candado de la fila de la terminal y, aparte, el de lo que decide el permiso de la persona (sus filas, FOR SHARE). */
let filaDeLaTerminal: { id: string; venueId: string }
const sqlDe = (a: any) => (Array.isArray(a) ? a.join('?') : String(a?.strings?.join('?') ?? a?.sql ?? a))

beforeEach(() => {
  filaDeLaTerminal = { id: TERMINAL, venueId: VENUE }
  prismaMock.$queryRaw.mockImplementation((async (q: any) => {
    const sql = sqlDe(q)
    if (sql.includes('"Terminal"')) return [filaDeLaTerminal]
    if (sql.includes('"StaffVenue"')) return [{ role: 'ADMIN', permissionSetId: null }]
    return []
  }) as any)
  prismaMock.terminal.findUnique.mockResolvedValue(aparato() as any)
  prismaMock.terminal.update.mockResolvedValue({} as any)
  prismaMock.activityLog.create.mockResolvedValue({} as any)
  prismaMock.$transaction.mockImplementation(((cb: any) => cb(prismaMock)) as any)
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

  // Codex bloqueo r1 #6: la puerta revisó el permiso al entrar; si el DUEÑO se lo retira mientras la petición espera, la escritura
  // común lo vuelve a revisar con la MISMA lectura del rol, y ya no guarda.
  it('🔴 ADMIN a quien le retiraron `tpv-settings:update`: 403 y no se escribe', async () => {
    conRol('ADMIN', ['tpv:read', 'tpv-settings:read'])
    await expect(setScreenLock(TERMINAL, { enabled: true }, actor, 'DASHBOARD')).rejects.toMatchObject({
      statusCode: 403,
      message: SCREEN_LOCK_ADMIN_ONLY_MESSAGE,
    })
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
  })

  // Codex bloqueo r2 (regresión de 96a204e15): los FOR SHARE sobre la persona invertían el orden de candados contra el borrado de
  // una sucursal de prueba y no protegían una fila nueva. Se quitan: la escritura sólo toma el candado del aparato y relee el acceso.
  it('🔴 sin candados nuevos: sólo la fila del aparato, y después la lectura del acceso', async () => {
    const orden: string[] = []
    prismaMock.$queryRaw.mockImplementation((async (q: any) => {
      const sql = sqlDe(q)
      if (sql.includes('"Terminal"')) return orden.push('terminal'), [filaDeLaTerminal]
      return orden.push(`otra consulta cruda: ${sql.slice(0, 60)}`), []
    }) as any)
    mockedAccess.mockImplementation((async () => {
      orden.push('acceso')
      return { role: 'ADMIN', corePermissions: ['tpv-settings:update'] }
    }) as any)
    await setScreenLock(TERMINAL, { enabled: true }, actor, 'DASHBOARD')
    expect(orden).toEqual(['terminal', 'acceso'])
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
    filaDeLaTerminal = { id: TERMINAL, venueId: OTRA }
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
  // Codex bloqueo r2 #9: la bitácora va DENTRO de la transacción de la escritura, antes de contestar. Si no, el SERVIDOR
  // confirmaba el guardado antes de que existiera el renglón y «Último cambio» del DASHBOARD podía quedarse en el anterior.
  it('🔴 deja antes, después y de dónde vino, en la MISMA transacción y después de escribir (no la bitácora suelta)', async () => {
    const orden: string[] = []
    prismaMock.terminal.update.mockImplementation((async () => (orden.push('escritura'), {})) as any)
    prismaMock.activityLog.create.mockImplementation((async () => (orden.push('bitácora'), {})) as any)
    prismaMock.$transaction.mockImplementation((async (cb: any) => {
      orden.push('abre')
      const r = await cb(prismaMock)
      orden.push('confirma')
      return r
    }) as any)

    await setScreenLock(TERMINAL, { enabled: true, minutes: 5 }, { ...actor, deviceUid: 'tablet-1' }, 'POS')

    expect(orden).toEqual(['abre', 'escritura', 'bitácora', 'confirma'])
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith({
      data: {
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
      },
    })
    expect(logAction).not.toHaveBeenCalled()
  })

  it('🔴 si la bitácora no se puede escribir, el guardado no se confirma (lanza y la transacción se deshace)', async () => {
    prismaMock.activityLog.create.mockRejectedValue(new Error('base caída'))
    await expect(setScreenLock(TERMINAL, { enabled: true }, actor, 'DASHBOARD')).rejects.toThrow('base caída')
  })

  it('lo mismo que ya tenía: no escribe ni deja bitácora', async () => {
    const r = await setScreenLock(TERMINAL, { enabled: false, minutes: 2 }, actor, 'DASHBOARD')
    expect(r).toMatchObject({ changed: false, screenLockEnabled: false, screenLockMinutes: 2 })
    expect(prismaMock.terminal.update).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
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
