/**
 * D12, rumbo C (founder, 7-dic): «Guardar Cambios» de «Roles y permisos» manda la Apariencia del puesto (nombre, descripción,
 * color, vendedor) y sus casillas en UNA petición. El SERVIDOR las guarda en una sola transacción con el candado del puesto y
 * una versión por parte (`version` de las casillas, `versionApariencia` de la Apariencia): si cualquiera cambió desde que el
 * editor leyó, 409 y nada se escribe. Las rutas viejas (`/role-config`, `permissions`) no cambian.
 */
const getUserAccess = jest.fn()
jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: (...a: unknown[]) => getUserAccess(...a),
}))

import { StaffRole } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  deleteRolePermissions,
  getAllRolePermissions,
  guardarCambiosDelPuesto,
  versionDeFabrica,
  versionDelPuesto,
} from '@/services/dashboard/rolePermission.service'
import { getEffectiveRolePermissions } from '@/lib/permissions'
import type { FilaDeRol } from '@/lib/permisosDelRol'

const VENUE_ID = 'venue-1'
type Fila = FilaDeRol & { updatedAt: Date }
type Config = {
  role: StaffRole
  displayName: string
  description: string | null
  color: string | null
  showAsSeller: boolean
  isActive: boolean
  sortOrder: number
  updatedAt: Date
}
let filas: Partial<Record<StaffRole, Fila>> = {}
let configs: Partial<Record<StaffRole, Config>> = {}
let reloj = Date.parse('2026-12-07T10:00:00.000Z')

const exacta = (lista: string[]): Fila => ({
  permissions: [],
  deniedPermissions: [],
  exactPermissions: lista,
  exactSince: new Date(reloj),
  updatedAt: new Date(reloj),
})
const config = (role: StaffRole, datos: Partial<Config> = {}): Config => ({
  role,
  displayName: 'Promotor',
  description: null,
  color: null,
  showAsSeller: true,
  isActive: true,
  sortOrder: 4,
  updatedAt: new Date(reloj),
  ...datos,
})
const version = (role: StaffRole) => versionDelPuesto(filas[role] ?? null, role)
const versionApariencia = (role: StaffRole) => configs[role]?.updatedAt.toISOString() ?? 'fabrica'

type Apariencia = { displayName?: string; description?: string; color?: string | null; showAsSeller?: boolean }
const guardar = (
  role: StaffRole,
  cambios: { marcar: string[]; desmarcar: string[] },
  apariencia?: Apariencia,
  vs: { version?: string; versionApariencia?: string } = {},
) =>
  guardarCambiosDelPuesto({
    venueId: VENUE_ID,
    role,
    cambios,
    version: vs.version ?? version(role),
    modifiedById: 'quien-edita',
    modifierRole: StaffRole.OWNER,
    ...(apariencia ? { apariencia, versionApariencia: 'versionApariencia' in vs ? vs.versionApariencia : versionApariencia(role) } : {}),
  })

beforeEach(() => {
  filas = {}
  configs = {}
  prismaMock.platformSettings.findUnique.mockResolvedValue({ listasExactasDesde: new Date('2026-12-04T09:00:00.000Z') })
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID, type: 'RESTAURANT' })
  prismaMock.venueRolePermission.findUnique.mockImplementation(
    async (args: any) => filas[args.where.venueId_role.role as StaffRole] ?? null,
  )
  prismaMock.venueRolePermission.upsert.mockImplementation(async (args: any) => {
    const role = args.where.venueId_role.role as StaffRole
    reloj += 1000
    filas[role] = {
      ...(filas[role] ?? { permissions: [], deniedPermissions: [] }),
      ...(filas[role] ? args.update : args.create),
      updatedAt: new Date(reloj),
    }
    return { updatedAt: filas[role]!.updatedAt }
  })
  prismaMock.venueRoleConfig.findUnique.mockImplementation(async (args: any) => configs[args.where.venueId_role.role as StaffRole] ?? null)
  prismaMock.venueRoleConfig.upsert.mockImplementation(async (args: any) => {
    const role = args.where.venueId_role.role as StaffRole
    const datos = configs[role] ? args.update : args.create
    configs[role] = { ...(configs[role] ?? config(role)), ...datos }
    return configs[role]
  })
  getUserAccess.mockResolvedValue({ role: StaffRole.OWNER, corePermissions: getEffectiveRolePermissions(StaffRole.OWNER, null) })
})

const escritosDePermisos = () => prismaMock.venueRolePermission.upsert.mock.calls.length
const escritosDeApariencia = () => prismaMock.venueRoleConfig.upsert.mock.calls.length

describe('guardarCambiosDelPuesto con Apariencia (rumbo C)', () => {
  it('🔴 sólo Apariencia: la guarda, avanza su versión y no toca las casillas', async () => {
    filas.CASHIER = exacta(['orders:read'])
    configs.CASHIER = config(StaffRole.CASHIER)
    const antes = versionApariencia(StaffRole.CASHIER)
    const r = await guardar(StaffRole.CASHIER, { marcar: [], desmarcar: [] }, { displayName: 'Cajera  ' })
    expect(escritosDePermisos()).toBe(0)
    expect(configs.CASHIER!.displayName).toBe('Cajera')
    expect(r.versionApariencia).not.toBe(antes)
    expect(r.versionApariencia).toBe(configs.CASHIER!.updatedAt.toISOString())
    expect(r.version).toBe(version(StaffRole.CASHIER))
    expect(r.apariencia).toMatchObject({ displayName: 'Cajera' })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'ROLE_CONFIGS_UPDATED', staffId: 'quien-edita', venueId: VENUE_ID }),
    )
  })

  it('🔴 casillas y Apariencia juntas: las dos dentro de la misma transacción y del candado del puesto', async () => {
    filas.WAITER = exacta(['orders:read', 'menu:read'])
    await guardar(StaffRole.WAITER, { marcar: [], desmarcar: ['menu:read'] }, { displayName: 'Mesera', color: '#22C55E' })
    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(filas.WAITER!.exactPermissions).toEqual(['orders:read'])
    expect(configs.WAITER).toMatchObject({ displayName: 'Mesera', color: '#22C55E' })
    const orden = (m: jest.Mock) => m.mock.invocationCallOrder[0]
    expect(orden(prismaMock.$executeRaw)).toBeLessThan(orden(prismaMock.venueRoleConfig.findUnique))
  })

  it('🔴 otra persona guardó la Apariencia: 409 y no escribe NI casillas NI Apariencia', async () => {
    filas.WAITER = exacta(['orders:read', 'menu:read'])
    configs.WAITER = config(StaffRole.WAITER)
    const vieja = versionApariencia(StaffRole.WAITER)
    configs.WAITER = config(StaffRole.WAITER, { displayName: 'Otro', updatedAt: new Date(reloj + 5000) })
    await expect(
      guardar(StaffRole.WAITER, { marcar: [], desmarcar: ['menu:read'] }, { displayName: 'Mesera' }, { versionApariencia: vieja }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EDITOR_DESACTUALIZADO' })
    expect(escritosDePermisos()).toBe(0)
    expect(escritosDeApariencia()).toBe(0)
  })

  it('🔴 otra persona guardó las casillas: 409 y la Apariencia no se escribe', async () => {
    filas.WAITER = exacta(['orders:read'])
    await expect(
      guardar(StaffRole.WAITER, { marcar: [], desmarcar: [] }, { displayName: 'Mesera' }, { version: versionDeFabrica(StaffRole.WAITER) }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EDITOR_DESACTUALIZADO' })
    expect(escritosDeApariencia()).toBe(0)
  })

  it('🔴 respuesta perdida: el reintento idéntico recibe 409 (nunca se aplica dos veces)', async () => {
    configs.HOST = config(StaffRole.HOST)
    filas.HOST = exacta(['reservations:read'])
    const vs = { version: version(StaffRole.HOST), versionApariencia: versionApariencia(StaffRole.HOST) }
    await guardar(StaffRole.HOST, { marcar: [], desmarcar: [] }, { description: 'Recibe' }, vs)
    await expect(guardar(StaffRole.HOST, { marcar: [], desmarcar: [] }, { description: 'Recibe' }, vs)).rejects.toMatchObject({
      statusCode: 409,
    })
    expect(escritosDeApariencia()).toBe(1)
  })

  it('una casilla que no se puede quitar (400 PERMISO_NECESARIO) tampoco deja escrita la Apariencia', async () => {
    filas.WAITER = exacta(['tpv:create', 'tpv:read'])
    await expect(guardar(StaffRole.WAITER, { marcar: [], desmarcar: ['tpv:read'] }, { displayName: 'Mesera' })).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(escritosDeApariencia()).toBe(0)
  })

  it('Apariencia sin su versión: 400 y no escribe', async () => {
    await expect(
      guardar(StaffRole.WAITER, { marcar: [], desmarcar: [] }, { displayName: 'Mesera' }, { versionApariencia: undefined }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'CAMBIOS_INVALIDOS' })
    expect(escritosDeApariencia()).toBe(0)
  })

  it('🔴 quien edita sin «role-config:update» no cambia la Apariencia (403) ni las casillas del mismo guardado', async () => {
    filas.WAITER = exacta(['orders:read', 'menu:read'])
    getUserAccess.mockResolvedValue({ role: StaffRole.MANAGER, corePermissions: ['settings:manage', 'role-config:read'] })
    await expect(guardar(StaffRole.WAITER, { marcar: [], desmarcar: ['menu:read'] }, { displayName: 'Mesera' })).rejects.toMatchObject({
      statusCode: 403,
    })
    expect(escritosDePermisos()).toBe(0)
    expect(escritosDeApariencia()).toBe(0)
  })

  it('descripción vacía se guarda como sin descripción; color null quita el color; nombre vacío es 400', async () => {
    configs.KITCHEN = config(StaffRole.KITCHEN, { description: 'Algo', color: '#EF4444' })
    await guardar(StaffRole.KITCHEN, { marcar: [], desmarcar: [] }, { description: '   ', color: null })
    expect(configs.KITCHEN).toMatchObject({ description: null, color: null })
    await expect(guardar(StaffRole.KITCHEN, { marcar: [], desmarcar: [] }, { displayName: '  ' })).rejects.toMatchObject({
      statusCode: 400,
    })
  })

  it('Apariencia igual a la guardada: no escribe ni avanza la versión', async () => {
    configs.VIEWER = config(StaffRole.VIEWER, { displayName: 'Inversionista' })
    const r = await guardar(StaffRole.VIEWER, { marcar: [], desmarcar: [] }, { displayName: 'Inversionista ' })
    expect(escritosDeApariencia()).toBe(0)
    expect(r.versionApariencia).toBe(versionApariencia(StaffRole.VIEWER))
    expect(logAction).not.toHaveBeenCalled()
  })

  it('puesto sin Apariencia propia: versión «fabrica»; crearla sin nombre usa el nombre de su giro', async () => {
    const r = await guardar(StaffRole.WAITER, { marcar: [], desmarcar: [] }, { showAsSeller: false })
    const args = prismaMock.venueRoleConfig.upsert.mock.calls[0][0] as any
    expect(args.create).toMatchObject({ role: StaffRole.WAITER, showAsSeller: false, isActive: true })
    expect(typeof args.create.displayName).toBe('string')
    expect(args.create.displayName.length).toBeGreaterThan(0)
    expect(r.versionApariencia).not.toBe('fabrica')
  })

  it('SUPERADMIN sigue sin guardarse por esta ruta', async () => {
    await expect(guardar(StaffRole.SUPERADMIN, { marcar: [], desmarcar: [] }, { displayName: 'Raíz' })).rejects.toMatchObject({
      code: 'PUESTO_NO_EDITABLE',
    })
    expect(escritosDeApariencia()).toBe(0)
  })

  it('sin Apariencia en el cuerpo se comporta como hoy y no lee ni escribe la Apariencia', async () => {
    filas.WAITER = exacta(['orders:read', 'menu:read'])
    const r = await guardar(StaffRole.WAITER, { marcar: [], desmarcar: ['menu:read'] })
    expect(prismaMock.venueRoleConfig.findUnique).not.toHaveBeenCalled()
    expect(escritosDeApariencia()).toBe(0)
    expect(r).toMatchObject({ cambio: true })
  })
})

describe('getAllRolePermissions trae la Apariencia de cada puesto (rumbo C)', () => {
  it('🔴 Apariencia y su versión en el mismo GET; sin fila, los nombres del giro y «fabrica»', async () => {
    prismaMock.venueRolePermission.findMany.mockResolvedValue([])
    prismaMock.staffVenue.groupBy.mockResolvedValue([])
    prismaMock.venueRoleConfig.findMany.mockResolvedValue([config(StaffRole.CASHIER, { displayName: 'Promotor', color: '#3B82F6' })])
    const lista = await getAllRolePermissions(VENUE_ID)
    const cajero = lista.find(r => r.role === StaffRole.CASHIER)!
    expect(cajero.apariencia).toEqual({ displayName: 'Promotor', description: null, color: '#3B82F6', showAsSeller: true })
    expect(cajero.versionApariencia).toBe(new Date(reloj).toISOString())
    const mesero = lista.find(r => r.role === StaffRole.WAITER)!
    expect(mesero.versionApariencia).toBe('fabrica')
    expect(mesero.apariencia!.displayName.length).toBeGreaterThan(0)
    expect(mesero.apariencia).toMatchObject({ description: null, color: null, showAsSeller: true })
  })

  it('🔴 casillas y Apariencia se leen en UNA foto de la base (Codex r18 #10): misma transacción, lectura repetible', async () => {
    prismaMock.venueRolePermission.findMany.mockResolvedValue([])
    prismaMock.staffVenue.groupBy.mockResolvedValue([])
    prismaMock.venueRoleConfig.findMany.mockResolvedValue([])
    prismaMock.$transaction.mockClear()
    await getAllRolePermissions(VENUE_ID)
    const opciones = prismaMock.$transaction.mock.calls.map((c: any[]) => c[1])
    expect(opciones).toContainEqual({ isolationLevel: 'RepeatableRead' })
  })

  it('🔴 la lectura espera a un guardado del puesto que ya está escribiendo (Codex r19 #6): candado compartido ANTES de la foto', async () => {
    prismaMock.venueRolePermission.findMany.mockResolvedValue([])
    prismaMock.staffVenue.groupBy.mockResolvedValue([])
    prismaMock.venueRoleConfig.findMany.mockResolvedValue([])
    prismaMock.$executeRaw.mockClear()
    const orden: string[] = []
    prismaMock.$executeRaw.mockImplementation(((...a: any[]) => {
      if (String(a[0]?.join?.('') ?? a[0]).includes('pg_advisory_xact_lock_shared')) orden.push('candado')
      return Promise.resolve(1)
    }) as any)
    prismaMock.venueRolePermission.findMany.mockImplementation((() => {
      orden.push('lectura')
      return Promise.resolve([])
    }) as any)
    await getAllRolePermissions(VENUE_ID)
    expect(orden[0]).toBe('candado')
    expect(orden).toContain('lectura')
    const llamada = prismaMock.$executeRaw.mock.calls.find((c: any[]) => String(c[0].join('')).includes('pg_advisory_xact_lock_shared'))!
    expect(llamada.slice(1).flat()).toEqual(expect.arrayContaining([`puesto:${VENUE_ID}:${StaffRole.WAITER}`]))
  })

  it('🔴 sin permiso de leer la Apariencia (Codex r18 #4): no la enseña, sólo su versión', async () => {
    prismaMock.venueRolePermission.findMany.mockResolvedValue([])
    prismaMock.staffVenue.groupBy.mockResolvedValue([])
    prismaMock.venueRoleConfig.findMany.mockResolvedValue([config(StaffRole.CASHIER, { description: 'Turno de noche' })])
    const lista = await getAllRolePermissions(VENUE_ID, { verApariencia: false })
    const cajero = lista.find(r => r.role === StaffRole.CASHIER)!
    expect(cajero).not.toHaveProperty('apariencia')
    expect(cajero.versionApariencia).toBe(new Date(reloj).toISOString())
  })
})

describe('la versión de la Apariencia también frena lo que no la cambia (Codex r18 #1)', () => {
  it('🔴 guardar SÓLO casillas con la versión de Apariencia que leyó: si otra persona renombró el puesto, 409 y nada se escribe', async () => {
    filas.CASHIER = exacta(['orders:read'])
    configs.CASHIER = config(StaffRole.CASHIER)
    const leida = versionApariencia(StaffRole.CASHIER)
    reloj += 5000
    configs.CASHIER = config(StaffRole.CASHIER, { displayName: 'Encargada', updatedAt: new Date(reloj) })
    await expect(
      guardarCambiosDelPuesto({
        venueId: VENUE_ID,
        role: StaffRole.CASHIER,
        cambios: { marcar: ['tpv:read'], desmarcar: [] },
        version: version(StaffRole.CASHIER),
        versionApariencia: leida,
        modifiedById: 'quien-edita',
        modifierRole: StaffRole.OWNER,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EDITOR_DESACTUALIZADO' })
    expect(escritosDePermisos()).toBe(0)
    expect(escritosDeApariencia()).toBe(0)
  })

  it('guardar SÓLO casillas con la versión de Apariencia al día: guarda las casillas y no toca la Apariencia', async () => {
    filas.CASHIER = exacta(['orders:read'])
    const r = await guardarCambiosDelPuesto({
      venueId: VENUE_ID,
      role: StaffRole.CASHIER,
      cambios: { marcar: ['tpv:read'], desmarcar: [] },
      version: version(StaffRole.CASHIER),
      versionApariencia: 'fabrica',
      modifiedById: 'quien-edita',
      modifierRole: StaffRole.OWNER,
    })
    expect(r).toMatchObject({ cambio: true })
    expect(r).not.toHaveProperty('apariencia')
    expect(escritosDeApariencia()).toBe(0)
  })

  it('🔴 «Restablecer» con la versión de Apariencia que leyó: si otra persona renombró el puesto, 409', async () => {
    filas.CASHIER = exacta(['orders:read'])
    configs.CASHIER = config(StaffRole.CASHIER, { updatedAt: new Date(reloj + 9000) })
    await expect(
      deleteRolePermissions(VENUE_ID, StaffRole.CASHIER, StaffRole.OWNER, 'quien-edita', version(StaffRole.CASHIER), 'fabrica'),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EDITOR_DESACTUALIZADO' })
    expect(escritosDePermisos()).toBe(0)
  })
})
