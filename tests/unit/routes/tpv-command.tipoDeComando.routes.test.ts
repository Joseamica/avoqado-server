import express, { type NextFunction, type Request, type Response } from 'express'
import request from 'supertest'

import { prismaMock } from '@tests/__helpers__/setup'
import { listaExacta } from '@tests/__helpers__/listaExacta'
import { logAction } from '@/services/dashboard/activity-log.service'

/**
 * 🔴 Cada casilla de comandos limita en el SERVIDOR (hz:30cef9bc:D2).
 *
 * Antes, las rutas que encolan un comando sólo pedían `tpv:command`: quitarle «Bloquear» o «Reiniciar» a un puesto no
 * cambiaba nada, y un gerente podía mandar «Apagar» (que de fábrica es de ADMIN para arriba), «instalar versión»,
 * «activar a distancia», «reactivar» o «cambiar comercio» con la consola del navegador.
 *
 * La autorización que se prueba es la REAL: ni `checkPermission` ni el resolvedor del venue están simulados. Sólo se
 * simulan la autenticación (un header de prueba), la capa de datos y el último paso que encola el comando.
 */

const sendCommandMock = jest.fn()
const getTerminalHealthMock = jest.fn()
const executeCommandMock = jest.fn()
const executeBulkCommandMock = jest.fn()
const sendCommandToTerminalMock = jest.fn()

jest.mock('@/services/tpv/tpv-health.service', () => ({
  tpvHealthService: {
    sendCommand: (...args: unknown[]) => sendCommandMock(...args),
    getTerminalHealth: (...args: unknown[]) => getTerminalHealthMock(...args),
  },
}))

jest.mock('@/services/tpv/command-execution.service', () => ({
  ...jest.requireActual('@/services/tpv/command-execution.service'),
  tpvCommandExecutionService: {
    executeCommand: (...args: unknown[]) => executeCommandMock(...args),
    executeBulkCommand: (...args: unknown[]) => executeBulkCommandMock(...args),
    sendCommandToTerminal: (...args: unknown[]) => sendCommandToTerminalMock(...args),
  },
}))

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: Request, res: Response, next: NextFunction) => {
    const raw = req.headers['x-test-auth-context']
    const value = Array.isArray(raw) ? raw[0] : raw
    if (!value) {
      res.status(401).json({ message: 'No autorizado' })
      return
    }
    ;(req as any).authContext = JSON.parse(value)
    next()
  },
}))

import dashboardRoutes from '@/routes/dashboard.routes'
import { exigirPermisoDelTipoDeComando } from '@/middlewares/permisoDelTipoDeComando.middleware'

const ORG = 'org-a'
const VENUE = 'venue-a'
const TERMINAL = {
  id: 'terminal-a',
  venueId: VENUE,
  serialNumber: 'AVQD-A-001',
  lastHeartbeat: new Date('2026-12-18T17:00:00.000Z'),
}

const MEMBRESIAS: Record<string, string> = {
  'admin-a': 'ADMIN',
  'manager-a': 'MANAGER',
  'owner-a': 'OWNER',
}
const SUPERADMINS = new Set(['super-1'])

/** Lo que el venue guardó por puesto (`VenueRolePermission`): se cambia por prueba. */
let puestos: Record<string, ReturnType<typeof listaExacta>> = {}

function makeApp() {
  const app = express()
  app.use(express.json())
  app.use('/api/v1/dashboard', dashboardRoutes)
  app.use((error: any, _req: Request, res: Response, _next: NextFunction) => {
    res.status(error.statusCode ?? 500).json({ message: error.message, code: error.code })
  })
  return app
}

function como(userId: string, tokenRole: string) {
  return {
    'x-test-auth-context': JSON.stringify({ userId, venueId: VENUE, orgId: ORG, role: tokenRole }),
    'x-venue-id': VENUE,
  }
}

function post(path: string, headers: Record<string, string>, body: unknown) {
  return request(makeApp())
    .post(`/api/v1/dashboard${path}`)
    .set(headers)
    .send(body as any)
}

/**
 * Un gerente al que el dueño le quitó «Enviar comandos remotos» y le dejó las casillas. Se arma quitándolo de la lista
 * exacta: `listaExacta(..., denied)` lo revive por la dependencia vieja de cada casilla (el error que la lista exacta corrige).
 */
function gerenteSinMandoGeneral() {
  const fila = listaExacta('MANAGER' as any, [])
  return { ...fila, exactPermissions: fila.exactPermissions.filter(p => p !== 'tpv:command') }
}

function denegaciones() {
  return (logAction as jest.Mock).mock.calls.filter(([p]) => p?.action === 'PERMISSION_DENIED')
}

beforeEach(() => {
  jest.clearAllMocks()
  puestos = {}

  sendCommandMock.mockResolvedValue({ commandId: 'cmd-new' })
  getTerminalHealthMock.mockResolvedValue({ status: 'ACTIVE' })
  executeCommandMock.mockResolvedValue({ commandId: 'cmd-new', queued: true })
  executeBulkCommandMock.mockResolvedValue({ operationId: 'op-1', successCount: 1, failedCount: 0 })
  sendCommandToTerminalMock.mockResolvedValue(undefined)

  prismaMock.terminal.findFirst.mockResolvedValue(TERMINAL as any)
  prismaMock.terminal.findUnique.mockImplementation((({ where }: any) =>
    Promise.resolve(where?.id === TERMINAL.id ? { ...TERMINAL, venue: { id: VENUE, organizationId: ORG } } : null)) as any)
  prismaMock.terminal.updateMany.mockResolvedValue({ count: 1 } as any)

  prismaMock.staff.findUnique.mockResolvedValue({ active: true, firstName: 'Ana', lastName: 'Prueba' } as any)
  prismaMock.staffVenue.findFirst.mockImplementation((({ where }: any) => {
    if (where?.role === 'SUPERADMIN') return Promise.resolve(SUPERADMINS.has(where?.staffId) ? { id: 'sv-super' } : null)
    if (where?.venue?.organizationId === ORG && MEMBRESIAS[where?.staffId]) return Promise.resolve({ id: `sv-${where.staffId}` })
    return Promise.resolve(null)
  }) as any)
  prismaMock.staffVenue.findUnique.mockImplementation((({ where }: any) => {
    const { staffId, venueId } = where?.staffId_venueId ?? {}
    const role = venueId === VENUE ? MEMBRESIAS[staffId] : undefined
    return Promise.resolve(role ? { role, active: true, permissionSetId: null, permissionSet: null } : null)
  }) as any)
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE, organizationId: ORG } as any)
  prismaMock.staffOrganization.findFirst.mockResolvedValue(null)
  prismaMock.staffOrganization.findUnique.mockResolvedValue(null)
  prismaMock.venueRolePermission.findUnique.mockImplementation((({ where }: any) => {
    const { venueId, role } = where?.venueId_role ?? {}
    return Promise.resolve(venueId === VENUE ? (puestos[role] ?? null) : null)
  }) as any)
  prismaMock.venueSettings.findUnique.mockResolvedValue(null)
})

const CASILLAS: Array<[string, string, string]> = [
  ['LOCK', 'tpv:command:lock', 'Bloquear'],
  ['UNLOCK', 'tpv:command:lock', 'Bloquear'],
  ['MAINTENANCE_MODE', 'tpv:command:maintenance', 'Modo Mantenimiento'],
  ['EXIT_MAINTENANCE', 'tpv:command:maintenance', 'Modo Mantenimiento'],
  ['RESTART', 'tpv:command:restart', 'Reiniciar'],
  ['UPDATE_CONFIG', 'tpv:command:config', 'Configurar Remotamente'],
]
const SOLO_AVOQADO = [
  'INSTALL_VERSION',
  'REMOTE_ACTIVATE',
  'REACTIVATE',
  'UPDATE_MERCHANT',
  'FETCH_ANGELPAY_MERCHANTS',
  'SCHEDULE',
  'GEOFENCE_TRIGGER',
  'TIME_RULE',
]
const SIN_CASILLA = ['CLEAR_CACHE', 'SYNC_DATA', 'REFRESH_MENU', 'REQUEST_UPDATE', 'FORCE_UPDATE']

describe.each([
  ['POST /tpv/:terminalId/command (la que usa el panel)', `/tpv/${TERMINAL.id}/command`],
  ['POST /venues/:venueId/tpv/:terminalId/command', `/venues/${VENUE}/tpv/${TERMINAL.id}/command`],
])('%s', (_label, ruta) => {
  it.each(CASILLAS)('🔴 %s pide la casilla %s: un gerente al que se la quitaron recibe 403 y no se encola', async (comando, casilla) => {
    puestos.MANAGER = listaExacta('MANAGER' as any, [], [casilla])

    const res = await post(ruta, como('manager-a', 'MANAGER'), { command: comando })

    // El 403 de siempre de `checkPermission` (las apps ya lo conocen), con la casilla que falta.
    expect(res.status).toBe(403)
    expect(res.body.required).toBe(casilla)
    expect(sendCommandMock).not.toHaveBeenCalled()
    expect(prismaMock.terminal.updateMany).not.toHaveBeenCalled()
    expect(denegaciones()).toHaveLength(1)
    expect(denegaciones()[0][0]).toMatchObject({ staffId: 'manager-a', venueId: VENUE, entityId: casilla })
  })

  it.each(CASILLAS)(
    '🔴 la casilla basta sola (lo que el dueño marcó en el editor): %s con %s y sin «Enviar comandos remotos»',
    async (comando, casilla) => {
      getTerminalHealthMock.mockResolvedValue({ status: comando === 'EXIT_MAINTENANCE' ? 'MAINTENANCE' : 'ACTIVE' })
      puestos.MANAGER = gerenteSinMandoGeneral()
      expect(puestos.MANAGER.exactPermissions).toContain(casilla)
      expect(puestos.MANAGER.exactPermissions).not.toContain('tpv:command')

      const res = await post(ruta, como('manager-a', 'MANAGER'), { command: comando })

      expect(res.status).toBe(200)
      expect(sendCommandMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: comando }))
    },
  )

  it('🔴 …y sin «Enviar comandos remotos» no manda los comandos que no tienen casilla propia', async () => {
    puestos.MANAGER = gerenteSinMandoGeneral()

    const res = await post(ruta, como('manager-a', 'MANAGER'), { command: 'CLEAR_CACHE' })

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('tpv:command')
    expect(sendCommandMock).not.toHaveBeenCalled()
  })

  it.each(CASILLAS)('el gerente de fábrica sigue mandando %s', async comando => {
    // El controlador revisa el estado: sólo se sale del modo mantenimiento si la terminal está en él.
    getTerminalHealthMock.mockResolvedValue({ status: comando === 'EXIT_MAINTENANCE' ? 'MAINTENANCE' : 'ACTIVE' })
    const res = await post(ruta, como('manager-a', 'MANAGER'), { command: comando })

    expect(res.status).toBe(200)
    expect(sendCommandMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: comando }))
    expect(denegaciones()).toHaveLength(0)
  })

  it('🔴 «Apagar» es de ADMIN para arriba: el gerente de fábrica no puede', async () => {
    const res = await post(ruta, como('manager-a', 'MANAGER'), { command: 'SHUTDOWN' })

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('tpv:command:shutdown')
    expect(sendCommandMock).not.toHaveBeenCalled()
  })

  it('…el ADMIN sí apaga, y si el negocio le da «Apagar» al gerente, el gerente también', async () => {
    expect((await post(ruta, como('admin-a', 'ADMIN'), { command: 'SHUTDOWN' })).status).toBe(200)

    puestos.MANAGER = listaExacta('MANAGER' as any, ['tpv:command:shutdown'])
    expect((await post(ruta, como('manager-a', 'MANAGER'), { command: 'SHUTDOWN' })).status).toBe(200)
    expect(sendCommandMock).toHaveBeenCalledTimes(2)
  })

  it.each(SOLO_AVOQADO)('🔴 %s sólo lo manda Avoqado: ni el gerente, ni el ADMIN, ni el dueño', async comando => {
    for (const [userId, rol] of [
      ['manager-a', 'MANAGER'],
      ['admin-a', 'ADMIN'],
      ['owner-a', 'OWNER'],
    ]) {
      const res = await post(ruta, como(userId, rol), { command: comando, payload: { versionCode: 99 } })
      expect(res.status).toBe(403)
      expect(res.body.code).toBe('TPV_COMMAND_SUPERADMIN_ONLY')
    }
    expect(sendCommandMock).not.toHaveBeenCalled()
    expect(prismaMock.terminal.updateMany).not.toHaveBeenCalled()
  })

  it('el superadmin de verdad sí instala versión', async () => {
    const res = await post(ruta, como('super-1', 'SUPERADMIN'), { command: 'INSTALL_VERSION', payload: { versionCode: 99 } })

    expect(res.status).toBe(200)
    expect(sendCommandMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ type: 'INSTALL_VERSION' }))
  })

  it('🔴 sin distinguir mayúsculas ni espacios: « shutdown » también pide «Apagar»', async () => {
    const res = await post(ruta, como('manager-a', 'MANAGER'), { command: ' shutdown ' })

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('tpv:command:shutdown')
    expect(sendCommandMock).not.toHaveBeenCalled()
  })

  it('🔴 un tipo que nadie conoce falla cerrado (sólo Avoqado), y queda en la bitácora sin la query', async () => {
    const res = await request(makeApp())
      .post(`/api/v1/dashboard${ruta}?codigo=secreto`)
      .set(como('admin-a', 'ADMIN'))
      .send({ command: 'ALGO_NUEVO' })

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('TPV_COMMAND_SUPERADMIN_ONLY')
    expect(denegaciones()).toHaveLength(1)
    expect(denegaciones()[0][0].data.path).not.toContain('secreto')
  })

  it('sin tipo, pide el mando general de siempre', async () => {
    puestos.MANAGER = gerenteSinMandoGeneral()

    const res = await post(ruta, como('manager-a', 'MANAGER'), {})

    expect(res.status).toBe(403)
    expect(res.body.required).toBe('tpv:command')
    expect(sendCommandMock).not.toHaveBeenCalled()
  })

  // ---- REGRESIÓN: lo demás no cambia ----

  it.each(SIN_CASILLA)('%s sigue pidiendo sólo «Enviar comandos»', async comando => {
    puestos.MANAGER = listaExacta(
      'MANAGER' as any,
      [],
      ['tpv:command:lock', 'tpv:command:maintenance', 'tpv:command:restart', 'tpv:command:config'],
    )

    const res = await post(ruta, como('manager-a', 'MANAGER'), { command: comando })

    expect(res.status).toBe(200)
    expect(denegaciones()).toHaveLength(0)
  })

  it('el borrado de fábrica sigue siendo del dueño (su propio candado, intacto)', async () => {
    const gerente = await post(ruta, como('manager-a', 'MANAGER'), { command: 'FACTORY_RESET' })
    expect(gerente.status).toBe(403)
    expect(gerente.body.code).toBe('FACTORY_RESET_OWNER_ONLY')

    const dueno = await post(ruta, como('owner-a', 'OWNER'), { command: 'FACTORY_RESET' })
    expect(dueno.status).toBe(200)
  })
})

describe('POST /venues/:venueId/tpv-commands (registro de comandos)', () => {
  const ruta = `/venues/${VENUE}/tpv-commands`

  it('🔴 con `tpv-commands:write` pero sin «Apagar», el gerente no apaga', async () => {
    puestos.MANAGER = listaExacta('MANAGER' as any, ['tpv-commands:write'])

    const res = await post(ruta, como('manager-a', 'MANAGER'), {
      terminalId: TERMINAL.id,
      commandType: 'SHUTDOWN',
      confirmationPin: '1234',
    })

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('TPV_COMMAND_PERMISSION_REQUIRED')
    expect(executeCommandMock).not.toHaveBeenCalled()
  })

  it('🔴 ni instala versión', async () => {
    puestos.ADMIN = listaExacta('ADMIN' as any, ['tpv-commands:write'])

    const res = await post(ruta, como('admin-a', 'ADMIN'), {
      terminalId: TERMINAL.id,
      commandType: 'INSTALL_VERSION',
      payload: { versionCode: 99 },
    })

    expect(res.status).toBe(403)
    expect(executeCommandMock).not.toHaveBeenCalled()
  })

  it('…y con ese mismo permiso sigue mandando un LOCK', async () => {
    puestos.MANAGER = listaExacta('MANAGER' as any, ['tpv-commands:write'])

    const res = await post(ruta, como('manager-a', 'MANAGER'), { terminalId: TERMINAL.id, commandType: 'LOCK' })

    expect(res.status).toBe(201)
    expect(executeCommandMock).toHaveBeenCalledWith(expect.objectContaining({ commandType: 'LOCK' }))
  })
})

describe('POST /venues/:venueId/tpv-commands/:commandId/retry (re-armar es volver a mandar)', () => {
  const ruta = `/venues/${VENUE}/tpv-commands/cmd-1/retry`

  function comandoFallido(commandType: string) {
    prismaMock.tpvCommandQueue.findUnique.mockResolvedValue({
      id: 'cmd-1',
      venueId: VENUE,
      terminalId: TERMINAL.id,
      status: 'FAILED',
      commandType,
    } as any)
    prismaMock.tpvCommandQueue.updateMany.mockResolvedValue({ count: 1 } as any)
  }

  it('🔴 con `tpv-commands:write` pero sin «Apagar», no re-arma un SHUTDOWN', async () => {
    puestos.MANAGER = listaExacta('MANAGER' as any, ['tpv-commands:write'])
    comandoFallido('SHUTDOWN')

    const res = await post(ruta, como('manager-a', 'MANAGER'), {})

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('TPV_COMMAND_PERMISSION_REQUIRED')
    expect(prismaMock.tpvCommandQueue.updateMany).not.toHaveBeenCalled()
    expect(sendCommandToTerminalMock).not.toHaveBeenCalled()
  })

  it('…pero sí re-arma un LOCK', async () => {
    puestos.MANAGER = listaExacta('MANAGER' as any, ['tpv-commands:write'])
    comandoFallido('LOCK')

    const res = await post(ruta, como('manager-a', 'MANAGER'), {})

    expect(res.status).toBe(200)
    expect(sendCommandToTerminalMock).toHaveBeenCalledWith('cmd-1')
  })
})

describe('POST /venues/:venueId/tpv-commands/bulk (comandos masivos)', () => {
  const ruta = `/venues/${VENUE}/tpv-commands/bulk`
  // «Enviar comandos masivos» + «Enviar comandos remotos» (lo pide la ruta desde hz:58b9ff48:D1), sin ninguna casilla por tipo.
  const conMasivosSinCasillas = () => ({
    ...listaExacta('ADMIN' as any, []),
    exactPermissions: ['tpv:read', 'tpv:command', 'tpv:command:bulk'],
  })

  it('🔴 en lote, «Bloquear» también pide su casilla', async () => {
    puestos.ADMIN = conMasivosSinCasillas()

    const res = await post(ruta, como('admin-a', 'ADMIN'), { terminalIds: [TERMINAL.id], commandType: 'LOCK' })

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('TPV_COMMAND_PERMISSION_REQUIRED')
    expect(executeBulkCommandMock).not.toHaveBeenCalled()
  })

  it('🔴 en lote, instalar versión sólo lo manda Avoqado (ni el dueño)', async () => {
    const res = await post(ruta, como('owner-a', 'OWNER'), {
      terminalIds: [TERMINAL.id],
      commandType: 'INSTALL_VERSION',
      payload: { versionCode: 99 },
    })

    expect(res.status).toBe(403)
    expect(res.body.code).toBe('TPV_COMMAND_SUPERADMIN_ONLY')
    expect(executeBulkCommandMock).not.toHaveBeenCalled()
  })

  it('en lote, los comandos sin casilla propia siguen pasando con masivos + «Enviar comandos remotos»', async () => {
    puestos.ADMIN = conMasivosSinCasillas()

    const res = await post(ruta, como('admin-a', 'ADMIN'), { terminalIds: [TERMINAL.id], commandType: 'SYNC_DATA' })

    expect(res.status).toBe(201)
    expect(executeBulkCommandMock).toHaveBeenCalledWith(expect.objectContaining({ commandType: 'SYNC_DATA' }))
  })

  it('el ADMIN de fábrica sigue bloqueando en lote', async () => {
    const res = await post(ruta, como('admin-a', 'ADMIN'), { terminalIds: [TERMINAL.id], commandType: 'LOCK' })

    expect(res.status).toBe(201)
    expect(executeBulkCommandMock).toHaveBeenCalledWith(expect.objectContaining({ commandType: 'LOCK' }))
  })

  it('el superadmin de verdad sí instala versión en lote', async () => {
    const res = await post(ruta, como('super-1', 'SUPERADMIN'), {
      terminalIds: [TERMINAL.id],
      commandType: 'INSTALL_VERSION',
      payload: { versionCode: 99 },
    })

    expect(res.status).toBe(201)
    expect(executeBulkCommandMock).toHaveBeenCalledWith(expect.objectContaining({ commandType: 'INSTALL_VERSION' }))
  })
})

describe('🔴 una sola foto del puesto: el dueño cambia el puesto a media petición (Codex r4)', () => {
  // La ruta revisa su permiso con una lectura y el candado del tipo con otra. Si el dueño cambia el puesto entre las dos, la
  // petición no puede pasar con el permiso de la ruta del puesto VIEJO y la casilla del NUEVO: ninguno de los dos lo permitía.
  function puestoQueCambia(antes: string[], despues: string[]) {
    let lecturas = 0
    prismaMock.venueRolePermission.findUnique.mockImplementation((() => {
      lecturas += 1
      const lista = lecturas === 1 ? antes : despues
      return Promise.resolve({ ...listaExacta('ADMIN' as any, []), exactPermissions: lista })
    }) as any)
  }

  it('lote: masivos del puesto viejo + «Bloquear» del nuevo no bloquean', async () => {
    puestoQueCambia(['tpv:read', 'tpv:command', 'tpv:command:bulk'], ['tpv:read', 'tpv:command:lock'])

    const res = await post(`/venues/${VENUE}/tpv-commands/bulk`, como('admin-a', 'ADMIN'), {
      terminalIds: [TERMINAL.id],
      commandType: 'LOCK',
    })

    expect(res.status).toBe(403)
    expect(executeBulkCommandMock).not.toHaveBeenCalled()
  })

  it('registro de comandos: el permiso de la ruta del puesto viejo + «Bloquear» del nuevo no bloquean', async () => {
    puestoQueCambia(['tpv:read', 'tpv-commands:write'], ['tpv:read', 'tpv:command:lock'])

    const res = await post(`/venues/${VENUE}/tpv-commands`, como('admin-a', 'ADMIN'), { terminalId: TERMINAL.id, commandType: 'LOCK' })

    expect(res.status).toBe(403)
    expect(executeCommandMock).not.toHaveBeenCalled()
  })

  it('…y si el puesto no cambia, la misma petición pasa', async () => {
    puestoQueCambia(['tpv:read', 'tpv-commands:write', 'tpv:command:lock'], ['tpv:read', 'tpv-commands:write', 'tpv:command:lock'])

    const res = await post(`/venues/${VENUE}/tpv-commands`, como('admin-a', 'ADMIN'), { terminalId: TERMINAL.id, commandType: 'LOCK' })

    expect(res.status).toBe(201)
  })
})

describe('exigirPermisoDelTipoDeComando: impersonación', () => {
  it('🔴 un superadmin que impersona a un gerente NO pasa como superadmin', async () => {
    const req = {
      authContext: { userId: 'super-1', venueId: VENUE, orgId: ORG, role: 'MANAGER', isImpersonating: true },
      method: 'POST',
      originalUrl: '/x',
      headers: {},
      get: () => undefined,
    } as any

    await expect(exigirPermisoDelTipoDeComando(req, VENUE, 'INSTALL_VERSION')).rejects.toMatchObject({
      code: 'TPV_COMMAND_SUPERADMIN_ONLY',
    })
  })
})
