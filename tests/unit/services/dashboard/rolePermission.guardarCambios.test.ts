/**
 * «Permisos como Square», fase 3 (hz:e255fb63:D3): el editor nuevo guarda `cambios` sobre lo guardado, como LISTA EXACTA.
 * Porta los casos de `rolePermission.guardarSinRevivir.test.ts` (#704) a la forma de la fase 3: `version` contra dos pestañas
 * y reintentos, lo sensible medido con la PERSONA que edita (`getUserAccess`, el lector de `checkPermission`) y la escritura
 * sólo con la marca `listasExactasDesde`.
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
  guardarCambiosDelPuesto,
  huellaDelCatalogoPara,
  versionDeFabrica,
  versionDelPuesto,
} from '@/services/dashboard/rolePermission.service'
import { getEffectiveRolePermissions, permissionListGrants } from '@/lib/permissions'
import { SIN_PERMISOS, efectivosDeFila, filaConcede, type FilaDeRol } from '@/lib/permisosDelRol'

const VENUE_ID = 'venue-1'
type Fila = FilaDeRol & { updatedAt: Date }
let filas: Partial<Record<StaffRole, Fila>> = {}
let reloj = Date.parse('2026-12-04T10:00:00.000Z')

const exacta = (lista: string[]): Fila => ({
  permissions: [],
  deniedPermissions: [],
  exactPermissions: lista,
  exactSince: new Date(reloj),
  updatedAt: new Date(reloj),
})
const version = (role: StaffRole) => versionDelPuesto(filas[role] ?? null, role)
const persona = (corePermissions: string[], role: StaffRole = StaffRole.OWNER) => getUserAccess.mockResolvedValue({ role, corePermissions })

const guardar = (
  role: StaffRole,
  cambios: { marcar: string[]; desmarcar: string[]; accesoTotal?: boolean },
  v: string = version(role),
  modifierRole: StaffRole = StaffRole.OWNER,
) => guardarCambiosDelPuesto({ venueId: VENUE_ID, role, cambios, version: v, modifiedById: 'quien-edita', modifierRole })

beforeEach(() => {
  filas = {}
  prismaMock.platformSettings.findUnique.mockResolvedValue({ listasExactasDesde: new Date('2026-12-04T09:00:00.000Z') })
  prismaMock.venueRolePermission.findUnique.mockImplementation(
    async (args: any) => filas[args.where.venueId_role.role as StaffRole] ?? null,
  )
  prismaMock.venueRolePermission.upsert.mockImplementation(async (args: any) => {
    const role = args.where.venueId_role.role as StaffRole
    reloj += 1000
    const datos = filas[role] ? args.update : args.create
    filas[role] = {
      ...(filas[role] ?? { permissions: [], deniedPermissions: [] }),
      ...datos,
      updatedAt: new Date(reloj),
    } as Fila
    return { updatedAt: new Date(reloj) }
  })
  persona(getEffectiveRolePermissions(StaffRole.OWNER, null))
})

const escritos = () => prismaMock.venueRolePermission.upsert.mock.calls.length

describe('guardarCambiosDelPuesto', () => {
  it('una pestaña de antes de 4d que marca la cortesía con el nombre viejo marca la casilla que concede (Codex 4d código r2)', async () => {
    filas.CASHIER = exacta(['orders:read', 'orders:create'])
    await guardar(StaffRole.CASHIER, { marcar: ['tpv-orders:comp'], desmarcar: [] })
    expect(filas.CASHIER!.exactPermissions).toContain('orders:comp')
    expect(filas.CASHIER!.exactPermissions).not.toContain('tpv-orders:comp')
  })

  it('una pestaña de antes de 4d que desmarca SÓLO el nombre viejo deja la casilla que concede, que sigue marcada (Codex 4d código r3 #2)', async () => {
    filas.CASHIER = exacta(['orders:read', 'orders:comp', 'tpv-orders:comp'])
    await guardar(StaffRole.CASHIER, { marcar: [], desmarcar: ['tpv-orders:comp'] })
    expect(filas.CASHIER!.exactPermissions).toContain('orders:comp')
    expect(filas.CASHIER!.exactPermissions).not.toContain('tpv-orders:comp')

    await guardar(StaffRole.CASHIER, { marcar: [], desmarcar: ['orders:comp'] })
    expect(filas.CASHIER!.exactPermissions).not.toContain('orders:comp')
  })

  it('🔴 caso del Mesero: desmarcar una casilla deja exactamente lo marcado, como lista exacta', async () => {
    filas.WAITER = exacta(['orders:read', 'menu:read', 'tables:read'])
    const r = await guardar(StaffRole.WAITER, { marcar: [], desmarcar: ['tables:read'] })
    expect(r).toMatchObject({ role: StaffRole.WAITER, listaExacta: true, cambio: true })
    expect(filas.WAITER!.exactPermissions).toEqual(['menu:read', 'orders:read'])
    expect(filas.WAITER!.exactSince).toBeInstanceOf(Date)
    expect(r.version).toBe(versionDelPuesto(filas.WAITER!, StaffRole.WAITER))
    expect(r.version.startsWith(filas.WAITER!.updatedAt.toISOString() + '|')).toBe(true)
  })

  it('un puesto sin fila parte de lo que la fábrica concede hoy; las columnas viejas quedan en []', async () => {
    await guardar(StaffRole.VIEWER, { marcar: [], desmarcar: ['reviews:read'] }, versionDeFabrica(StaffRole.VIEWER))
    const args = prismaMock.venueRolePermission.upsert.mock.calls[0][0] as any
    expect(args.create.permissions).toEqual([])
    expect(args.create.deniedPermissions).toEqual([])
    const antes = getEffectiveRolePermissions(StaffRole.VIEWER, null)
    const despues = efectivosDeFila(StaffRole.VIEWER, filas.VIEWER)
    expect(permissionListGrants(despues, 'reviews:read')).toBe(false)
    expect(antes.filter(p => p !== 'reviews:read').every(p => permissionListGrants(despues, p))).toBe(true)
  })

  it('sin cambios reales no escribe ni deja bitácora', async () => {
    filas.ADMIN = exacta(['*:*'])
    const r = await guardar(StaffRole.ADMIN, { marcar: ['orders:merge'], desmarcar: [] })
    expect(r).toMatchObject({ cambio: false, version: version(StaffRole.ADMIN) })
    expect(escritos()).toBe(0)
    expect(logAction).not.toHaveBeenCalled()
  })

  it('ActivityLog escrito con lo que se tocó y el tamaño antes y después', async () => {
    filas.WAITER = exacta(['orders:read', 'menu:read'])
    await guardar(StaffRole.WAITER, { marcar: [], desmarcar: ['menu:read'] })
    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        staffId: 'quien-edita',
        venueId: VENUE_ID,
        action: 'ROLE_PERMISSIONS_UPDATED',
        entity: 'VenueRolePermission',
        data: { role: StaffRole.WAITER, marcar: [], desmarcar: ['menu:read'], antes: 2, despues: 1 },
      }),
    )
  })

  it('🔴 toma el candado del puesto (que aparta la tabla) antes de leer la marca y la fila', async () => {
    filas.WAITER = exacta(['orders:read'])
    await guardar(StaffRole.WAITER, { marcar: ['menu:read'], desmarcar: [] })
    const sql = prismaMock.$executeRaw.mock.calls.map((c: any[]) => c[0].join('?'))
    expect(sql[0]).toContain('LOCK TABLE "VenueRolePermission" IN ROW EXCLUSIVE MODE')
    expect(sql[1]).toContain('pg_advisory_xact_lock')
    const orden = (m: jest.Mock) => m.mock.invocationCallOrder[0]
    expect(orden(prismaMock.$executeRaw)).toBeLessThan(orden(prismaMock.platformSettings.findUnique))
    expect(orden(prismaMock.platformSettings.findUnique)).toBeLessThan(orden(prismaMock.venueRolePermission.findUnique))
  })

  it('sin escritura abierta responde 409 EDITOR_DESACTUALIZADO y no escribe', async () => {
    prismaMock.platformSettings.findUnique.mockResolvedValue(null)
    await expect(guardar(StaffRole.WAITER, { marcar: ['menu:read'], desmarcar: [] })).rejects.toMatchObject({
      statusCode: 409,
      code: 'EDITOR_DESACTUALIZADO',
      message: 'Recarga la página: los permisos cambiaron desde que la abriste.',
    })
    prismaMock.platformSettings.findUnique.mockResolvedValue({ listasExactasDesde: null })
    await expect(guardar(StaffRole.WAITER, { marcar: ['menu:read'], desmarcar: [] })).rejects.toMatchObject({ statusCode: 409 })
    expect(escritos()).toBe(0)
  })

  it('🔴 segunda pestaña con versión vieja: 409 y no deshace lo que guardó la primera', async () => {
    filas.MANAGER = exacta(['payments:read', 'orders:read'])
    const vistaPorLasDos = version(StaffRole.MANAGER)
    await guardar(StaffRole.MANAGER, { marcar: [], desmarcar: ['payments:read'] }, vistaPorLasDos)
    await expect(guardar(StaffRole.MANAGER, { marcar: ['menu:read'], desmarcar: [] }, vistaPorLasDos)).rejects.toMatchObject({
      statusCode: 409,
      code: 'EDITOR_DESACTUALIZADO',
    })
    expect(filaConcede(StaffRole.MANAGER, filas.MANAGER, 'payments:read')).toBe(false)
    expect(filaConcede(StaffRole.MANAGER, filas.MANAGER, 'menu:read')).toBe(false)
  })

  it('hz:a3cf9914:D28 (4c, Codex r2 #10): una pestaña de un puesto de fábrica abierta antes de publicar permisos nuevos recibe 409 y no escribe', async () => {
    // El panel abierto antes de la publicación trae la versión de antes ('fabrica') y el mapa de dependencias viejo.
    await expect(guardar(StaffRole.MANAGER, { marcar: [], desmarcar: ['payments:read'] }, 'fabrica')).rejects.toMatchObject({
      statusCode: 409,
      code: 'EDITOR_DESACTUALIZADO',
    })
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
    // La versión nueva lleva la huella del catálogo y de las dependencias; un puesto con fila sigue con su `updatedAt`.
    expect(versionDeFabrica(StaffRole.MANAGER)).toMatch(/^fabrica:[0-9a-f]{12}$/)
    expect(versionDeFabrica(StaffRole.MANAGER)).toBe(versionDeFabrica(StaffRole.MANAGER))
    expect(versionDeFabrica(StaffRole.MANAGER)).not.toBe(versionDeFabrica(StaffRole.WAITER))
  })

  it('hz:a3cf9914:D28 (4c, Codex r3 #8): un puesto CON fila abierto antes de publicar (manda sólo su updatedAt) recibe 409 y no escribe', async () => {
    // Una lista con `*:*` no la toca la migración: su `updatedAt` no cambia y antes el panel viejo pasaba con dependencias viejas.
    filas.ADMIN = exacta(['*:*'])
    const delPanelViejo = filas.ADMIN.updatedAt.toISOString()
    await expect(guardar(StaffRole.ADMIN, { marcar: [], desmarcar: ['payments:read'] }, delPanelViejo)).rejects.toMatchObject({
      statusCode: 409,
      code: 'EDITOR_DESACTUALIZADO',
    })
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
  })

  it('hz:a3cf9914:D28 (4c, Codex r3 #8): la huella del catálogo no cambia por el orden en que se escribieron las claves', () => {
    const deps = { 'b:uno': ['a:leer', 'a:ver'], 'a:dos': ['a:leer'] }
    const alReves = { 'a:dos': ['a:leer'], 'b:uno': ['a:ver', 'a:leer'] }
    expect(huellaDelCatalogoPara(['a:leer', 'a:ver', 'b:uno'], deps)).toBe(huellaDelCatalogoPara(['b:uno', 'a:ver', 'a:leer'], alReves))
    expect(huellaDelCatalogoPara(['a:leer'], deps)).not.toBe(huellaDelCatalogoPara(['a:leer'], { ...deps, 'c:tres': ['a:leer'] }))
  })

  it('🔴 reintento tras respuesta perdida no revive lo que otro quitó', async () => {
    filas.MANAGER = exacta(['payments:read'])
    const vA = version(StaffRole.MANAGER)
    const cambiosDeA = { marcar: ['payments:refund'], desmarcar: [] }
    await guardar(StaffRole.MANAGER, cambiosDeA, vA) // A guarda; su respuesta se pierde
    await guardar(StaffRole.MANAGER, { marcar: [], desmarcar: ['payments:refund'] }) // B lo quita
    await expect(guardar(StaffRole.MANAGER, cambiosDeA, vA)).rejects.toMatchObject({ statusCode: 409 }) // A reintenta
    expect(filaConcede(StaffRole.MANAGER, filas.MANAGER, 'payments:refund')).toBe(false)
  })

  it('quitar algo que otra casilla marcada necesita: 400 PERMISO_NECESARIO diciendo cuál, sin escribir', async () => {
    filas.MANAGER = exacta(['payments:refund', 'payments:read'])
    await expect(guardar(StaffRole.MANAGER, { marcar: [], desmarcar: ['payments:read'] })).rejects.toMatchObject({
      statusCode: 400,
      code: 'PERMISO_NECESARIO',
      message: 'No se puede quitar «payments:read»: lo necesita «payments:refund». Quita las dos.',
      details: { permiso: 'payments:read', loNecesita: 'payments:refund' },
    })
    expect(escritos()).toBe(0)
  })

  it('el editor que no mandó una dependencia: 409 EDITOR_DESACTUALIZADO', async () => {
    filas.WAITER = exacta([])
    await expect(guardar(StaffRole.WAITER, { marcar: ['orders:merge'], desmarcar: [] })).rejects.toMatchObject({
      statusCode: 409,
      code: 'EDITOR_DESACTUALIZADO',
    })
    expect(escritos()).toBe(0)
  })

  it('🔴 apagar «Todos los permisos» conserva lo oculto; con una casilla quitada, sólo pierde ésa', async () => {
    filas.ADMIN = exacta(['*:*'])
    await guardar(StaffRole.ADMIN, { accesoTotal: false, marcar: [], desmarcar: [] })
    const lista = filas.ADMIN!.exactPermissions
    expect(lista).not.toContain('*:*')
    expect(filaConcede(StaffRole.ADMIN, filas.ADMIN, 'orders:delete')).toBe(true)
    expect(filaConcede(StaffRole.ADMIN, filas.ADMIN, 'system:manage')).toBe(true)

    filas.ADMIN = exacta(['*:*'])
    await guardar(StaffRole.ADMIN, { accesoTotal: false, marcar: [], desmarcar: ['payments:refund-to-cash'] })
    expect(filaConcede(StaffRole.ADMIN, filas.ADMIN, 'payments:refund-to-cash')).toBe(false)
    expect(filaConcede(StaffRole.ADMIN, filas.ADMIN, 'orders:delete')).toBe(true)
  })

  it('🔴 «Todos los permisos» sólo si quien edita lo tiene: un ADMIN sin *:* recibe 403', async () => {
    persona(getEffectiveRolePermissions(StaffRole.ADMIN, null), StaffRole.ADMIN)
    filas.MANAGER = exacta(['orders:read'])
    await expect(guardar(StaffRole.MANAGER, { marcar: ['*:*'], desmarcar: [] }, undefined, StaffRole.ADMIN)).rejects.toMatchObject({
      statusCode: 403,
    })
    await expect(
      guardar(StaffRole.MANAGER, { accesoTotal: true, marcar: [], desmarcar: [] }, undefined, StaffRole.ADMIN),
    ).rejects.toMatchObject({ statusCode: 403 })
    expect(escritos()).toBe(0)
  })

  it('🔴 lo de fuera del catálogo que el puesto GANA por comodín pide tenerlo', async () => {
    persona(['menu:read', 'settings:manage'], StaffRole.ADMIN)
    filas.WAITER = exacta([])
    await expect(guardar(StaffRole.WAITER, { marcar: ['orders:*'], desmarcar: [] }, undefined, StaffRole.ADMIN)).rejects.toThrow(
      /orders:delete/,
    )
  })

  it('un puesto con *:* que conserva lo sensible no pide tenerlo al quitarle una casilla', async () => {
    persona(getEffectiveRolePermissions(StaffRole.OWNER, null))
    filas.ADMIN = exacta(['*:*'])
    await guardar(StaffRole.ADMIN, { marcar: [], desmarcar: ['orders:merge'] })
    expect(filaConcede(StaffRole.ADMIN, filas.ADMIN, 'system:manage')).toBe(true)
    expect(filaConcede(StaffRole.ADMIN, filas.ADMIN, 'orders:merge')).toBe(false)
  })

  it('🔴 quien edita por Conjunto: sin `system:config` no da `system:*`; con un Conjunto que lo trae, guarda', async () => {
    filas.MANAGER = exacta(['orders:read'])
    persona(['settings:manage', 'system:manage', 'system:test'], StaffRole.ADMIN)
    await expect(guardar(StaffRole.MANAGER, { marcar: ['system:*'], desmarcar: [] }, undefined, StaffRole.ADMIN)).rejects.toThrow(
      /system:config/,
    )
    expect(escritos()).toBe(0)
    expect(getUserAccess).toHaveBeenCalledWith('quien-edita', VENUE_ID, undefined, undefined, expect.anything())

    persona(['settings:manage', 'system:*'], StaffRole.ADMIN)
    await guardar(StaffRole.MANAGER, { marcar: ['system:*'], desmarcar: [] }, undefined, StaffRole.ADMIN)
    expect(filaConcede(StaffRole.MANAGER, filas.MANAGER, 'system:config')).toBe(true)
  })

  it('jerarquía: un ADMIN no edita al DUEÑO', async () => {
    await expect(
      guardar(StaffRole.OWNER, { marcar: [], desmarcar: ['menu:read'] }, versionDeFabrica(StaffRole.OWNER), StaffRole.ADMIN),
    ).rejects.toMatchObject({
      statusCode: 403,
    })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('quien edita su propio puesto no se quita un permiso crítico', async () => {
    persona(getEffectiveRolePermissions(StaffRole.ADMIN, null), StaffRole.ADMIN)
    filas.ADMIN = exacta(['settings:manage', 'settings:read', 'teams:read', 'teams:update', 'orders:merge', 'orders:read', 'tables:read'])
    await expect(guardar(StaffRole.ADMIN, { marcar: [], desmarcar: ['teams:update'] }, undefined, StaffRole.ADMIN)).rejects.toThrow(
      /teams:update/,
    )
    await guardar(StaffRole.ADMIN, { marcar: [], desmarcar: ['orders:merge'] }, undefined, StaffRole.ADMIN)
    expect(escritos()).toBe(1)
  })

  it('🔴 el puesto SUPERADMIN no se edita aquí (su lista exacta nadie la lee): 400 PUESTO_NO_EDITABLE sin escribir', async () => {
    persona(['*:*'], StaffRole.SUPERADMIN)
    await expect(
      guardar(StaffRole.SUPERADMIN, { marcar: [], desmarcar: ['menu:read'] }, versionDeFabrica(StaffRole.SUPERADMIN), StaffRole.SUPERADMIN),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'PUESTO_NO_EDITABLE',
      message: 'Este puesto no se edita desde «Roles y permisos».',
    })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(escritos()).toBe(0)
  })

  it('un nombre desconocido o mal escrito se rechaza con 400', async () => {
    await expect(
      guardar(StaffRole.VIEWER, { marcar: ['sin-dos-puntos'], desmarcar: [] }, versionDeFabrica(StaffRole.VIEWER)),
    ).rejects.toMatchObject({
      statusCode: 400,
    })
    await expect(
      guardar(StaffRole.VIEWER, { marcar: [SIN_PERMISOS], desmarcar: [] }, versionDeFabrica(StaffRole.VIEWER)),
    ).rejects.toMatchObject({
      statusCode: 400,
    })
    await expect(
      guardar(StaffRole.VIEWER, { marcar: ['inventado:hoy'], desmarcar: [] }, versionDeFabrica(StaffRole.VIEWER)),
    ).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(escritos()).toBe(0)
  })

  it('🔴 lista vacía: quitar todo guarda [] y las apps reciben sin-permisos:ninguno', async () => {
    filas.WAITER = exacta(['orders:read', 'menu:read'])
    const r = await guardar(StaffRole.WAITER, { marcar: [], desmarcar: ['orders:read', 'menu:read'] })
    expect(filas.WAITER!.exactPermissions).toEqual([])
    expect(efectivosDeFila(StaffRole.WAITER, filas.WAITER)).toEqual([SIN_PERMISOS])
    expect(r.permissions).toEqual([])
  })
})
