/**
 * Editar/borrar los permisos de un rol se autoriza con el rol REAL en ESE venue (el que dejó
 * `checkPermission` en `req.resolvedRole`), nunca con el del token (Codex H8, 24-sep).
 *
 * El token lleva el rol del venue en el que se emitió: un OWNER del venue A que es MANAGER en B
 * podía borrar en B los permisos personalizados de roles por encima de MANAGER.
 */
const borrar = jest.fn()
const actualizar = jest.fn()
const guardarCambios = jest.fn()
const leerTodo = jest.fn()
const getUserAccess = jest.fn()
jest.mock('../../../../src/services/access/access.service', () => ({
  ...jest.requireActual('../../../../src/services/access/access.service'),
  getUserAccess: (...a: unknown[]) => getUserAccess(...a),
}))
jest.mock('../../../../src/services/dashboard/rolePermission.service', () => ({
  ...jest.requireActual('../../../../src/services/dashboard/rolePermission.service'),
  deleteRolePermissions: (...a: unknown[]) => borrar(...a),
  updateRolePermissions: (...a: unknown[]) => actualizar(...a),
  guardarCambiosDelPuesto: (...a: unknown[]) => guardarCambios(...a),
  getAllRolePermissions: (...a: unknown[]) => leerTodo(...a),
}))

import {
  deleteRolePermissions,
  getAllRolePermissions,
  getRoleHierarchyInfo,
  updateRolePermissions,
} from '../../../../src/controllers/dashboard/rolePermission.controller'

function res() {
  return { status: jest.fn().mockReturnThis(), json: jest.fn() } as any
}

beforeEach(() => {
  jest.clearAllMocks()
  borrar.mockResolvedValue({ ok: true })
  actualizar.mockResolvedValue({ isCustom: true })
  guardarCambios.mockResolvedValue({ role: 'WAITER', permissions: ['menu:read'], listaExacta: true, cambio: true, version: 'v2' })
})

it('🔴 borrar usa el rol resuelto en el venue (MANAGER), no el del token (OWNER)', async () => {
  const req = {
    params: { venueId: 'venue-B', role: 'ADMIN' },
    authContext: { userId: 'u1', role: 'OWNER', venueId: 'venue-A' },
    resolvedRole: 'MANAGER',
  } as any
  await deleteRolePermissions(req, res(), jest.fn())
  // El 4º argumento es el autor del asiento de bitácora (hallazgo del /full-testing del 25-sep); el 5º, la versión (sin ella, como hoy).
  expect(borrar).toHaveBeenCalledWith('venue-B', 'ADMIN', 'MANAGER', 'u1', undefined, undefined)
})

it('🔴 sin rol resuelto se rechaza: nunca cae al rol del token', async () => {
  const next = jest.fn()
  const req = { params: { venueId: 'venue-B', role: 'ADMIN' }, authContext: { userId: 'u1', role: 'OWNER' } } as any
  await deleteRolePermissions(req, res(), next)
  expect(borrar).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledWith(expect.any(Error))
})

it('🔴 actualizar tampoco cae al rol del token si falta el resuelto', async () => {
  const next = jest.fn()
  const req = {
    params: { venueId: 'venue-B', role: 'ADMIN' },
    body: { permissions: ['menu:read'] },
    authContext: { userId: 'u1', role: 'OWNER' },
  } as any
  await updateRolePermissions(req, res(), next)
  expect(actualizar).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledWith(expect.any(Error))
})

it('la jerarquía reporta los roles modificables según el rol resuelto', async () => {
  const r = res()
  const req = { authContext: { userId: 'u1', role: 'OWNER' }, resolvedRole: 'MANAGER' } as any
  await getRoleHierarchyInfo(req, r, jest.fn())
  expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ userRole: 'MANAGER' }) }))
})

// «Permisos como Square» (hz:e255fb63:D3), fase 3: el editor nuevo manda `cambios` + `version` y se guarda como lista exacta.
const conCambios = (body: unknown) =>
  ({
    params: { venueId: 'venue-B', role: 'WAITER' },
    body,
    authContext: { userId: 'u1', role: 'OWNER', venueId: 'venue-A' },
    resolvedRole: 'MANAGER',
  }) as any

it('`cambios` va a guardarCambiosDelPuesto con el rol resuelto y la versión, no al camino viejo', async () => {
  const r = res()
  await updateRolePermissions(
    conCambios({ cambios: { marcar: ['menu:read'], desmarcar: [], accesoTotal: false }, version: 'fabrica' }),
    r,
    jest.fn(),
  )
  expect(guardarCambios).toHaveBeenCalledWith({
    venueId: 'venue-B',
    role: 'WAITER',
    cambios: { marcar: ['menu:read'], desmarcar: [], accesoTotal: false },
    version: 'fabrica',
    modifiedById: 'u1',
    modifierRole: 'MANAGER',
  })
  expect(actualizar).not.toHaveBeenCalled()
  expect(r.status).toHaveBeenCalledWith(200)
  expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: expect.objectContaining({ version: 'v2' }) }))
})

it('`cambios` sin versión o mal formados: 400 en español y no llega al servicio', async () => {
  for (const body of [
    { cambios: { marcar: ['menu:read'], desmarcar: [] } },
    { cambios: { marcar: 'menu:read', desmarcar: [] }, version: 'fabrica' },
    { cambios: { marcar: [], desmarcar: [], accesoTotal: 'sí' }, version: 'fabrica' },
  ]) {
    const r = res()
    await updateRolePermissions(conCambios(body), r, jest.fn())
    expect(r.status).toHaveBeenCalledWith(400)
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'CAMBIOS_INVALIDOS' }))
  }
  expect(guardarCambios).not.toHaveBeenCalled()
})

it('`cambios` sin rol resuelto se rechaza', async () => {
  const next = jest.fn()
  await updateRolePermissions(
    { ...conCambios({ cambios: { marcar: [], desmarcar: [] }, version: 'fabrica' }), resolvedRole: undefined },
    res(),
    next,
  )
  expect(guardarCambios).not.toHaveBeenCalled()
  expect(next).toHaveBeenCalledWith(expect.any(Error))
})

it('🔴 un comodín en `desmarcar` se rechaza (400, en español); en `marcar` sí se permite', async () => {
  for (const comodin of ['*:*', 'orders:*', '*:read']) {
    const r = res()
    await updateRolePermissions(conCambios({ cambios: { marcar: [], desmarcar: [comodin] }, version: 'fabrica' }), r, jest.fn())
    expect(r.status).toHaveBeenCalledWith(400)
    expect(r.json).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'CAMBIOS_INVALIDOS',
        error: 'Sólo se pueden quitar permisos uno por uno; para apagar «Todos los permisos» usa el interruptor.',
      }),
    )
  }
  expect(guardarCambios).not.toHaveBeenCalled()
  await updateRolePermissions(conCambios({ cambios: { marcar: ['orders:*'], desmarcar: [] }, version: 'fabrica' }), res(), jest.fn())
  expect(guardarCambios).toHaveBeenCalledTimes(1)
})

// «Permisos como Square», fase 3 (hz:e255fb63:D3): «Restablecer» del editor nuevo manda la versión que vio.
it('borrar con ?version= se la pasa al servicio; sin ella, como hoy', async () => {
  const req = (query: Record<string, unknown>) =>
    ({ params: { venueId: 'venue-B', role: 'WAITER' }, query, authContext: { userId: 'u1' }, resolvedRole: 'OWNER' }) as any
  await deleteRolePermissions(req({ version: '2026-12-04T10:00:00.000Z' }), res(), jest.fn())
  expect(borrar).toHaveBeenLastCalledWith('venue-B', 'WAITER', 'OWNER', 'u1', '2026-12-04T10:00:00.000Z', undefined)
  await deleteRolePermissions(req({}), res(), jest.fn())
  expect(borrar).toHaveBeenLastCalledWith('venue-B', 'WAITER', 'OWNER', 'u1', undefined, undefined)
})

it('borrar con una versión que no es texto (repetida o vacía) responde 400 y no llama al servicio', async () => {
  for (const version of [['a', 'b'], '']) {
    const r = res()
    await deleteRolePermissions(
      { params: { venueId: 'venue-B', role: 'WAITER' }, query: { version }, authContext: { userId: 'u1' }, resolvedRole: 'OWNER' } as any,
      r,
      jest.fn(),
    )
    expect(r.status).toHaveBeenCalledWith(400)
    // Codex f3-código r1: el panel lo distingue por su código, como el PUT (`CAMBIOS_INVALIDOS`).
    expect(r.json).toHaveBeenCalledWith({ error: 'La versión de los permisos no es válida. Recarga la página.', code: 'CAMBIOS_INVALIDOS' })
  }
  expect(borrar).not.toHaveBeenCalled()
})

describe('D12 rumbo C: la Apariencia viaja en el mismo PUT', () => {
  const req = (body: unknown) =>
    ({ params: { venueId: 'venue-B', role: 'WAITER' }, body, authContext: { userId: 'u1' }, resolvedRole: 'OWNER' }) as any

  it('pasa la Apariencia y su versión al servicio', async () => {
    const r = res()
    await updateRolePermissions(
      req({
        cambios: { marcar: [], desmarcar: [] },
        version: 'v1',
        apariencia: { displayName: 'Mesera', color: null },
        versionApariencia: 'a1',
      }),
      r,
      jest.fn(),
    )
    expect(guardarCambios).toHaveBeenCalledWith(
      expect.objectContaining({ apariencia: { displayName: 'Mesera', color: null }, versionApariencia: 'a1', version: 'v1' }),
    )
    expect(r.status).toHaveBeenCalledWith(200)
  })

  it('sin Apariencia, el servicio no la recibe (como hoy)', async () => {
    await updateRolePermissions(req({ cambios: { marcar: ['menu:read'], desmarcar: [] }, version: 'v1' }), res(), jest.fn())
    expect(guardarCambios.mock.calls[0][0]).not.toHaveProperty('apariencia')
  })

  it('una Apariencia con campos ajenos (isActive, sortOrder) es 400 CAMBIOS_INVALIDOS', async () => {
    const r = res()
    await updateRolePermissions(
      req({ cambios: { marcar: [], desmarcar: [] }, version: 'v1', apariencia: { isActive: false }, versionApariencia: 'a1' }),
      r,
      jest.fn(),
    )
    expect(r.status).toHaveBeenCalledWith(400)
    expect(r.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'CAMBIOS_INVALIDOS' }))
    expect(guardarCambios).not.toHaveBeenCalled()
  })
})

it('🔴 el GET enseña la Apariencia sólo a quien tiene «role-config:read» (Codex r18 #4)', async () => {
  leerTodo.mockResolvedValue([])
  const req = { params: { venueId: 'venue-B' }, authContext: { userId: 'u1' } } as any
  getUserAccess.mockResolvedValue({ role: 'ADMIN', corePermissions: ['settings:manage'] })
  await getAllRolePermissions(req, res(), jest.fn())
  expect(leerTodo).toHaveBeenLastCalledWith('venue-B', { verApariencia: false })
  getUserAccess.mockResolvedValue({ role: 'ADMIN', corePermissions: ['settings:manage', 'role-config:read'] })
  await getAllRolePermissions(req, res(), jest.fn())
  expect(leerTodo).toHaveBeenLastCalledWith('venue-B', { verApariencia: true })
})

it('borrar con ?versionApariencia= se la pasa al servicio (Codex r18 #1); vacía es 400', async () => {
  const req = (query: Record<string, unknown>) =>
    ({ params: { venueId: 'venue-B', role: 'WAITER' }, query, authContext: { userId: 'u1' }, resolvedRole: 'OWNER' }) as any
  await deleteRolePermissions(req({ version: 'v1', versionApariencia: 'fabrica' }), res(), jest.fn())
  expect(borrar).toHaveBeenLastCalledWith('venue-B', 'WAITER', 'OWNER', 'u1', 'v1', 'fabrica')
  const r = res()
  borrar.mockClear()
  await deleteRolePermissions(req({ version: 'v1', versionApariencia: '' }), r, jest.fn())
  expect(r.status).toHaveBeenCalledWith(400)
  expect(borrar).not.toHaveBeenCalled()
})

it('🔴 la respuesta del guardado no devuelve la Apariencia a quien no tiene «role-config:read»; la versión sí (Codex r19 #2)', async () => {
  const apariencia = { displayName: 'Mesera', description: null, color: null, showAsSeller: false }
  guardarCambios.mockResolvedValue({
    role: 'WAITER',
    permissions: [],
    listaExacta: true,
    cambio: false,
    version: 'v1',
    apariencia,
    versionApariencia: 'a1',
  })
  const pedir = () =>
    ({
      params: { venueId: 'venue-B', role: 'WAITER' },
      body: { cambios: { marcar: [], desmarcar: [] }, version: 'v1', apariencia: { displayName: 'Mesera' }, versionApariencia: 'a1' },
      authContext: { userId: 'u1' },
      resolvedRole: 'ADMIN',
    }) as any
  getUserAccess.mockResolvedValue({ role: 'ADMIN', corePermissions: ['settings:manage', 'role-config:update'] })
  const sinLeer = res()
  await updateRolePermissions(pedir(), sinLeer, jest.fn())
  const cuerpo = sinLeer.json.mock.calls[0][0]
  expect(cuerpo.data).not.toHaveProperty('apariencia')
  expect(cuerpo.data.versionApariencia).toBe('a1')
  getUserAccess.mockResolvedValue({ role: 'ADMIN', corePermissions: ['settings:manage', 'role-config:read', 'role-config:update'] })
  const conLeer = res()
  await updateRolePermissions(pedir(), conLeer, jest.fn())
  expect(conLeer.json.mock.calls[0][0].data.apariencia).toEqual(apariencia)
})

it('🔴 si la lectura de permisos tras guardar falla, contesta 200 sin la Apariencia (el guardado ya quedó; Codex r20 #7)', async () => {
  guardarCambios.mockResolvedValue({
    role: 'WAITER',
    permissions: [],
    listaExacta: true,
    cambio: true,
    version: 'v2',
    apariencia: { displayName: 'Mesera', description: null, color: null, showAsSeller: false },
    versionApariencia: 'a2',
  })
  getUserAccess.mockRejectedValue(new Error('conexión perdida'))
  const r = res()
  const next = jest.fn()
  await updateRolePermissions(
    {
      params: { venueId: 'venue-B', role: 'WAITER' },
      body: { cambios: { marcar: [], desmarcar: [] }, version: 'v1', apariencia: { displayName: 'Mesera' }, versionApariencia: 'a1' },
      authContext: { userId: 'u1' },
      resolvedRole: 'ADMIN',
    } as any,
    r,
    next,
  )
  expect(next).not.toHaveBeenCalled()
  expect(r.status).toHaveBeenCalledWith(200)
  const cuerpo = r.json.mock.calls[0][0]
  expect(cuerpo.data).not.toHaveProperty('apariencia')
  expect(cuerpo.data.versionApariencia).toBe('a2')
})
