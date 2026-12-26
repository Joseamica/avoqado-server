/**
 * «Permisos como Square», fase 3 (hz:e255fb63:D3, dirección A): el corte en un solo paso.
 *
 * El PUT viejo y el «Restablecer» sin versión reciben 409; con versión, «Restablecer» escribe lo que la fábrica del puesto concede
 * hoy, con la misma validación de lo sensible que el PUT nuevo. Sin la marca `PlatformSettings.listasExactasDesde` nadie escribe.
 */
const getUserAccess = jest.fn()
jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: (...a: unknown[]) => getUserAccess(...a),
}))

import { StaffRole } from '@prisma/client'
import { listaExacta } from '@tests/__helpers__/listaExacta'
import { prismaMock } from '@tests/__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'
import {
  deleteRolePermissions,
  guardarCambiosDelPuesto,
  versionDeFabrica,
  versionDelPuesto,
} from '@/services/dashboard/rolePermission.service'
import { CRITICAL_PERMISSIONS, permissionListGrants, permisosDeFabrica } from '@/lib/permissions'
import { escrituraAbierta, filaConcede, filaConcedeElCatalogoDeSucursal, permisosConocidos, type FilaDeRol } from '@/lib/permisosDelRol'

const VENUE_ID = 'venue-1'
type Fila = FilaDeRol & { updatedAt: Date }
let filas: Partial<Record<StaffRole, Fila>> = {}
let reloj = Date.parse('2026-12-04T10:00:00.000Z')
let abierta = true

const exacta = (lista: string[]): Fila => ({ exactPermissions: lista, updatedAt: new Date(reloj) })
const version = (role: StaffRole) => versionDelPuesto(filas[role] ?? null, role)
const persona = (corePermissions: string[], role: StaffRole = StaffRole.OWNER) => getUserAccess.mockResolvedValue({ role, corePermissions })

const restablecer = (role: StaffRole, v?: string, modifierRole: StaffRole = StaffRole.OWNER) =>
  deleteRolePermissions(VENUE_ID, role, modifierRole, 'quien-edita', v)
beforeEach(() => {
  filas = {}
  abierta = true
  prismaMock.$executeRaw.mockResolvedValue(1 as any)
  prismaMock.platformSettings.findUnique.mockImplementation(async () => (abierta ? { listasExactasDesde: new Date(reloj) } : null))
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID } as any)
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'quien-edita' } as any)
  prismaMock.venueRolePermission.findUnique.mockImplementation(
    async (args: any) => filas[args.where.venueId_role.role as StaffRole] ?? null,
  )
  prismaMock.venueRolePermission.upsert.mockImplementation(async (args: any) => {
    const role = args.where.venueId_role.role as StaffRole
    reloj += 1000
    const datos = filas[role] ? args.update : args.create
    filas[role] = { ...filas[role], ...datos, updatedAt: new Date(reloj) } as Fila
    return { ...filas[role], role, modifier: null }
  })
  prismaMock.venueRolePermission.deleteMany.mockImplementation(async (args: any) => {
    const habia = filas[args.where.role as StaffRole] ? 1 : 0
    delete filas[args.where.role as StaffRole]
    return { count: habia }
  })
  persona(permisosDeFabrica(StaffRole.OWNER))
})

const escrituras = () =>
  prismaMock.venueRolePermission.upsert.mock.calls.length + prismaMock.venueRolePermission.deleteMany.mock.calls.length

describe('escrituraAbierta', () => {
  it('lee la base en cada llamada (sin memoria en el proceso)', async () => {
    abierta = false
    expect(await escrituraAbierta(prismaMock as any)).toBe(false)
    abierta = true
    expect(await escrituraAbierta(prismaMock as any)).toBe(true)
    expect(prismaMock.platformSettings.findUnique).toHaveBeenCalledTimes(2)
  })
})

describe('sin la marca de escritura', () => {
  it('guardar cambios responde 409 EDITOR_DESACTUALIZADO y no escribe', async () => {
    abierta = false
    await expect(
      guardarCambiosDelPuesto({
        venueId: VENUE_ID,
        role: StaffRole.WAITER,
        cambios: { marcar: ['menu:read'], desmarcar: [] },
        version: versionDeFabrica(StaffRole.WAITER),
        modifiedById: 'quien-edita',
        modifierRole: StaffRole.OWNER,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EDITOR_DESACTUALIZADO' })
    expect(escrituras()).toBe(0)
  })

  it('«Restablecer» también, con la versión vigente', async () => {
    abierta = false
    await expect(restablecer(StaffRole.WAITER, versionDeFabrica(StaffRole.WAITER))).rejects.toMatchObject({
      statusCode: 409,
      code: 'EDITOR_DESACTUALIZADO',
    })
    expect(escrituras()).toBe(0)
  })
})

describe('«Restablecer» (DELETE)', () => {
  it('sin versión (panel viejo): 409 PUESTO_CON_LISTA_EXACTA y no escribe', async () => {
    filas.WAITER = exacta(['menu:read'])
    await expect(restablecer(StaffRole.WAITER)).rejects.toMatchObject({ statusCode: 409, code: 'PUESTO_CON_LISTA_EXACTA' })
    await expect(restablecer(StaffRole.CASHIER)).rejects.toMatchObject({ statusCode: 409, code: 'PUESTO_CON_LISTA_EXACTA' })
    expect(escrituras()).toBe(0)
  })

  it('con versión vigente escribe la fábrica como lista exacta, avanza la versión y deja ROLE_PERMISSIONS_RESET', async () => {
    filas.WAITER = exacta(['menu:read'])
    const vista = version(StaffRole.WAITER)
    const r = await restablecer(StaffRole.WAITER, vista)
    expect(prismaMock.venueRolePermission.deleteMany).not.toHaveBeenCalled()
    expect(filas.WAITER).toBeDefined()
    expect(r).toMatchObject({ role: StaffRole.WAITER, listaExacta: true, version: version(StaffRole.WAITER) })
    expect(r.version).not.toBe(vista)
    for (const p of permisosConocidos()) {
      expect([p, filaConcede(StaffRole.WAITER, filas.WAITER, p)]).toEqual([p, filaConcede(StaffRole.WAITER, null, p)])
    }
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 'quien-edita',
        venueId: VENUE_ID,
        action: 'ROLE_PERMISSIONS_RESET',
        entity: 'VenueRolePermission',
      }),
    )
  })

  it('🔴 guardado viejo tras Restablecer recibe 409 (puesto que empezó sin fila)', async () => {
    await restablecer(StaffRole.VIEWER, versionDeFabrica(StaffRole.VIEWER))
    expect(filas.VIEWER).toBeDefined()
    await expect(
      guardarCambiosDelPuesto({
        venueId: VENUE_ID,
        role: StaffRole.VIEWER,
        cambios: { marcar: [], desmarcar: ['menu:read'] },
        version: versionDeFabrica(StaffRole.VIEWER),
        modifiedById: 'quien-edita',
        modifierRole: StaffRole.OWNER,
      }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'EDITOR_DESACTUALIZADO' })
  })

  it('🔴 Restablecer que devolvería orders:delete a quien edita sin él responde 403 y no escribe', async () => {
    filas.ADMIN = exacta(['orders:read', 'settings:read'])
    persona(['orders:read', 'settings:manage', 'settings:read'])
    expect(permissionListGrants(permisosDeFabrica(StaffRole.ADMIN), 'orders:delete')).toBe(true)
    await expect(restablecer(StaffRole.ADMIN, version(StaffRole.ADMIN))).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringContaining('orders:delete'),
    })
    expect(escrituras()).toBe(0)
  })

  // hz:30cef9bc:D1 (Codex r1): «Programar comandos» y «Gestionar geovallas» dejaron de ser casilla (nada ejecuta sus reglas). Antes,
  // como casillas, «Restablecer» las devolvía sin pedirlas a quien edita; fuera del editor no se ven, así que tampoco pueden frenarlo.
  it('🔴 Restablecer que devuelve programar comandos y geovallas (por tpv:*) no pide que quien edita los tenga', async () => {
    const sinLasDos = permisosConocidos().filter(
      p => filaConcede(StaffRole.ADMIN, null, p) && !['tpv:command:schedule', 'tpv:command:geofence'].includes(p),
    )
    filas.ADMIN = exacta(sinLasDos)
    persona(sinLasDos)
    await expect(restablecer(StaffRole.ADMIN, version(StaffRole.ADMIN))).resolves.toMatchObject({ listaExacta: true })
    expect(filaConcede(StaffRole.ADMIN, filas.ADMIN, 'tpv:command:schedule')).toBe(true)
  })

  it('Restablecer de GERENTE concede lo mismo que la fábrica de hoy: regla general, cortesía del POS (orders:comp), PIN y catálogo', async () => {
    filas.MANAGER = { ...listaExacta(StaffRole.MANAGER, [], ['orders:comp', 'catalog-venue:read']), updatedAt: new Date(reloj) }
    await restablecer(StaffRole.MANAGER, version(StaffRole.MANAGER))
    const fila = filas.MANAGER!
    for (const p of permisosConocidos()) {
      expect([p, filaConcede(StaffRole.MANAGER, fila, p)]).toEqual([p, filaConcede(StaffRole.MANAGER, null, p)])
    }
    expect(filaConcede(StaffRole.MANAGER, fila, 'orders:comp')).toBe(true)
    for (const p of ['catalog-venue:read', 'catalog-venue:request-override']) {
      expect([p, filaConcedeElCatalogoDeSucursal(StaffRole.MANAGER, fila, p)]).toEqual([
        p,
        filaConcedeElCatalogoDeSucursal(StaffRole.MANAGER, null, p),
      ])
    }
  })

  it('Restablecer de DUEÑO conserva settings:read', async () => {
    filas.OWNER = exacta(['orders:read'])
    await restablecer(StaffRole.OWNER, version(StaffRole.OWNER), StaffRole.SUPERADMIN)
    expect(filaConcede(StaffRole.OWNER, filas.OWNER, 'settings:read')).toBe(true)
  })

  it.each([
    [StaffRole.ADMIN, StaffRole.ADMIN],
    [StaffRole.OWNER, StaffRole.OWNER],
  ])('Restablecer de %s hecho por %s conserva los permisos críticos (nadie se queda fuera de Ajustes)', async (role, quien) => {
    filas[role] = exacta(['orders:read'])
    await restablecer(role, version(role), quien)
    for (const critico of CRITICAL_PERMISSIONS) expect([critico, filaConcede(role, filas[role], critico)]).toEqual([critico, true])
  })

  it('DELETE con versión vieja: 409 EDITOR_DESACTUALIZADO y no escribe', async () => {
    filas.WAITER = exacta(['menu:read'])
    await expect(restablecer(StaffRole.WAITER, '2026-01-01T00:00:00.000Z')).rejects.toMatchObject({
      statusCode: 409,
      code: 'EDITOR_DESACTUALIZADO',
      message: 'Recarga la página: los permisos cambiaron desde que la abriste.',
    })
    expect(escrituras()).toBe(0)
  })

  it('SUPERADMIN no se restablece como lista exacta: 400 PUESTO_NO_EDITABLE', async () => {
    await expect(restablecer(StaffRole.SUPERADMIN, versionDeFabrica(StaffRole.SUPERADMIN), StaffRole.SUPERADMIN)).rejects.toMatchObject({
      statusCode: 400,
      code: 'PUESTO_NO_EDITABLE',
    })
    expect(escrituras()).toBe(0)
  })

  it('Restablecer de un puesto que ya es su fábrica exacta no escribe ni deja ActivityLog, y contesta éxito con su versión', async () => {
    const vista = version(StaffRole.WAITER)
    await restablecer(StaffRole.WAITER, vista)
    const tras = version(StaffRole.WAITER)
    jest.mocked(logAction).mockClear()
    prismaMock.venueRolePermission.upsert.mockClear()
    const r = await restablecer(StaffRole.WAITER, tras)
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
    expect(logAction).not.toHaveBeenCalled()
    expect(r).toMatchObject({ role: StaffRole.WAITER, listaExacta: true, version: tras })
  })

  it('updatedAt explícito: max(ahora, el anterior + 1 ms), en Restablecer y en el guardado del editor', async () => {
    const futuro = new Date(Date.now() + 3_600_000)
    filas.WAITER = { ...exacta(['menu:read']), updatedAt: futuro }
    await restablecer(StaffRole.WAITER, version(StaffRole.WAITER))
    const reset = prismaMock.venueRolePermission.upsert.mock.calls[0][0] as any
    expect(reset.update.updatedAt).toEqual(new Date(futuro.getTime() + 1))
    expect(reset.create.updatedAt).toEqual(new Date(futuro.getTime() + 1))

    const antes = Date.now()
    // Un permiso que el puesto no tiene de fábrica y quien edita sí: el guardado cambia algo y escribe.
    const nuevoPermiso = permisosDeFabrica(StaffRole.OWNER).find(x => !x.includes('*') && !filaConcede(StaffRole.HOST, null, x))!
    await guardarCambiosDelPuesto({
      venueId: VENUE_ID,
      role: StaffRole.HOST,
      cambios: { marcar: [nuevoPermiso], desmarcar: [] },
      version: versionDeFabrica(StaffRole.HOST),
      modifiedById: 'quien-edita',
      modifierRole: StaffRole.OWNER,
    })
    const nuevo = prismaMock.venueRolePermission.upsert.mock.calls[1][0] as any
    expect(nuevo.create.updatedAt.getTime()).toBeGreaterThanOrEqual(antes)
    expect(nuevo.create.updatedAt).toEqual(nuevo.update.updatedAt)

    const pasado = new Date('2020-01-01T00:00:00.000Z')
    filas.CASHIER = { ...exacta(['menu:read']), updatedAt: pasado }
    await guardarCambiosDelPuesto({
      venueId: VENUE_ID,
      role: StaffRole.CASHIER,
      cambios: { marcar: ['orders:read'], desmarcar: [] },
      version: version(StaffRole.CASHIER),
      modifiedById: 'quien-edita',
      modifierRole: StaffRole.OWNER,
    })
    expect((prismaMock.venueRolePermission.upsert.mock.calls[2][0] as any).update.updatedAt.getTime()).toBeGreaterThanOrEqual(antes)
  })

  it('toma el candado del puesto (aparta la tabla) antes de leer la marca y la fila', async () => {
    await restablecer(StaffRole.WAITER, versionDeFabrica(StaffRole.WAITER))
    const sql = prismaMock.$executeRaw.mock.calls.map((c: any[]) => c[0].join('?'))
    expect(sql[0]).toContain('LOCK TABLE "VenueRolePermission" IN ROW EXCLUSIVE MODE')
    const orden = (m: jest.Mock) => m.mock.invocationCallOrder[0]
    expect(orden(prismaMock.$executeRaw)).toBeLessThan(orden(prismaMock.platformSettings.findUnique))
    expect(orden(prismaMock.platformSettings.findUnique)).toBeLessThan(orden(prismaMock.venueRolePermission.findUnique))
  })
})
