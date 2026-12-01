/**
 * Guardar un rol sin revivir permisos quitados (tarjeta hz:e255fb63:D3, dirección «A» del founder el 1-dic: «lo que se ve
 * es lo que se guarda»).
 *
 * El editor manda SÓLO las casillas que movió (`cambios`); el SERVIDOR guarda la fila como LISTA EXACTA con `listaExacta`
 * (src/lib/permisosDelRol.ts) y la valida: quien da `*:*`/`system:*` tiene que tenerlos (como PERSONA), el rol propio
 * conserva sus 4 críticos, y quitar algo que otra casilla marcada necesita se rechaza diciendo cuál. Un panel viejo sobre
 * una fila exacta recibe 409; sobre una heredada, sigue por el camino de siempre.
 */
const getUserAccess = jest.fn()
jest.mock('@/services/access/access.service', () => ({
  ...jest.requireActual('@/services/access/access.service'),
  getUserAccess: (...a: unknown[]) => getUserAccess(...a),
}))

import { getAllRolePermissions, guardarCambiosDeCasillas, updateRolePermissions } from '@/services/dashboard/rolePermission.service'
import { prismaMock } from '@tests/__helpers__/setup'
import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, expandWildcards, getEffectiveRolePermissions, permissionListGrants } from '@/lib/permissions'
import { efectivosDeFila, esListaExacta, filaConcede, selloDeLista, type FilaDeRol } from '@/lib/permisosDelRol'

const VENUE_ID = 'venue-1'
const heredada = (permissions: string[], deniedPermissions: string[] = []): FilaDeRol => ({
  permissions,
  deniedPermissions,
  exactListSeal: null,
  decidedPermissions: [],
})
/** La fila guardada de cada rol en la base simulada. */
let filas: Partial<Record<StaffRole, FilaDeRol>> = {}
/** Lo que la PERSONA que edita puede hacer (lo que contesta `getUserAccess`). */
const persona = (corePermissions: string[], role: StaffRole = StaffRole.OWNER) =>
  getUserAccess.mockResolvedValue({ role, corePermissions } as any)
const escrito = () => (prismaMock.venueRolePermission.upsert.mock.calls[0]?.[0] as any)?.update as FilaDeRol | undefined

beforeEach(() => {
  filas = {}
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID } as any)
  prismaMock.staff.findUnique.mockResolvedValue({ id: 'quien-edita' } as any)
  prismaMock.venueRolePermission.findUnique.mockImplementation(
    async (args: any) => (filas[args.where.venueId_role.role as StaffRole] ?? null) as any,
  )
  prismaMock.venueRolePermission.deleteMany.mockResolvedValue({ count: 1 } as any)
  prismaMock.venueRolePermission.upsert.mockImplementation(
    async (args: any) => ({ role: args.create.role, permissions: args.create.permissions, modifier: null, updatedAt: new Date() }) as any,
  )
  persona(getEffectiveRolePermissions(StaffRole.OWNER, null))
})

describe('guardarCambiosDeCasillas — lista exacta', () => {
  it('🔴 caso 1: ADMIN con «registrar cobros» quitado; desmarcar otra casilla lo deja quitado', async () => {
    filas.ADMIN = heredada([], ['payments:create'])
    await guardarCambiosDeCasillas(VENUE_ID, StaffRole.ADMIN, { marcar: [], desmarcar: ['orders:merge'] }, 'quien-edita', StaffRole.OWNER)
    const fila = escrito()!
    expect(esListaExacta(fila)).toBe(true)
    expect(filaConcede(StaffRole.ADMIN, fila, 'payments:create')).toBe(false)
    expect(filaConcede(StaffRole.ADMIN, fila, 'orders:merge')).toBe(false)
  })

  it('quitar algo que otra casilla marcada necesita: 400 diciendo cuál, sin escribir', async () => {
    filas.VIEWER = heredada(['orders:merge'])
    await expect(
      guardarCambiosDeCasillas(VENUE_ID, StaffRole.VIEWER, { marcar: [], desmarcar: ['orders:update'] }, 'quien-edita', StaffRole.OWNER),
    ).rejects.toThrow(/«orders:update» viene incluido en «orders:merge»/)
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
  })

  it('sin cambios reales no escribe', async () => {
    filas.ADMIN = heredada(['*:*'])
    const r = await guardarCambiosDeCasillas(
      VENUE_ID,
      StaffRole.ADMIN,
      { marcar: ['orders:merge'], desmarcar: [] },
      'quien-edita',
      StaffRole.OWNER,
    )
    expect(r).toMatchObject({ sinCambios: true })
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
  })

  it('🔴 prender «Todos los permisos» pide tenerlo como PERSONA (un DUEÑO no lo tiene)', async () => {
    await expect(
      guardarCambiosDeCasillas(VENUE_ID, StaffRole.MANAGER, { marcar: ['*:*'], desmarcar: [] }, 'quien-edita', StaffRole.OWNER),
    ).rejects.toThrow(/No puedes otorgar permisos que tú no posees: \*:\*/)
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
  })

  it('🔴 un rol con `*:*` que conserva sus permisos de sistema no pide tenerlos al quitarle una casilla', async () => {
    filas.ADMIN = heredada(['*:*'])
    await guardarCambiosDeCasillas(VENUE_ID, StaffRole.ADMIN, { marcar: [], desmarcar: ['orders:merge'] }, 'quien-edita', StaffRole.OWNER)
    expect(filaConcede(StaffRole.ADMIN, escrito()!, 'system:manage')).toBe(true)
  })

  it('🔴 (v4-r2 #1) un comodín sensible nuevo (`system:*`) pide tenerlo aunque ya tenga algún permiso de sistema', async () => {
    persona([...getEffectiveRolePermissions(StaffRole.OWNER, null), 'system:manage', 'system:config', 'system:test'])
    await expect(
      guardarCambiosDeCasillas(VENUE_ID, StaffRole.MANAGER, { marcar: ['system:*'], desmarcar: [] }, 'quien-edita', StaffRole.OWNER),
    ).rejects.toThrow(/No puedes otorgar permisos que tú no posees: system:\*/)
  })

  it('(v4-r2 #3) el editor pinta lo que da un comodín por acción', async () => {
    prismaMock.venueRolePermission.findMany.mockResolvedValue([
      {
        role: StaffRole.VIEWER,
        permissions: ['*:export'],
        deniedPermissions: [],
        exactListSeal: null,
        decidedPermissions: [],
        modifier: null,
        updatedAt: new Date(),
      },
    ] as any)
    prismaMock.staffVenue.groupBy.mockResolvedValue([] as any)
    const viewer = (await getAllRolePermissions(VENUE_ID)).find(r => r.role === StaffRole.VIEWER)!
    expect(viewer.permissions).toContain('analytics:export')
  })

  it('(v4-r3 #5) un rol con `*:*` lo dice: el editor prende «Todos los permisos»', async () => {
    prismaMock.venueRolePermission.findMany.mockResolvedValue([
      {
        role: StaffRole.ADMIN,
        permissions: ['*:*'],
        deniedPermissions: [],
        exactListSeal: null,
        decidedPermissions: [],
        modifier: null,
        updatedAt: new Date(),
      },
    ] as any)
    prismaMock.staffVenue.groupBy.mockResolvedValue([] as any)
    const admin = (await getAllRolePermissions(VENUE_ID)).find(r => r.role === StaffRole.ADMIN)!
    expect(admin.accesoTotal).toBe(true)
    // …sin meter `*:*` en `permissions`: un panel viejo rehace la lista con su catálogo y perdería lo que no tiene casilla
    expect(admin.permissions).not.toContain('*:*')
    expect(admin.permissions).toContain('sim-custody:assign-to-promoter')
  })

  it('(v4-r2 #5) avisa qué casilla necesita un permiso que el editor no enseña', async () => {
    prismaMock.venueRolePermission.findMany.mockResolvedValue([
      {
        role: StaffRole.ADMIN,
        permissions: ['serialized-inventory:change-category'],
        deniedPermissions: [],
        exactListSeal: null,
        decidedPermissions: [],
        modifier: null,
        updatedAt: new Date(),
      },
    ] as any)
    prismaMock.staffVenue.groupBy.mockResolvedValue([] as any)
    const admin = (await getAllRolePermissions(VENUE_ID)).find(r => r.role === StaffRole.ADMIN)!
    expect(admin.incluidoEn['inventory:org-manage']).toBe('serialized-inventory:change-category')
  })

  it('🔴 lo que el rol GANA en sistema lo mide con la persona: su Conjunto de Permisos manda sobre su rol', async () => {
    // Su rol ADMIN tiene `*:*` en este venue, pero la persona lleva un conjunto que sólo da ajustes.
    filas.ADMIN = heredada(['*:*'])
    persona(['settings:manage', 'settings:read', 'teams:read', 'teams:update'], StaffRole.ADMIN)
    await expect(
      guardarCambiosDeCasillas(VENUE_ID, StaffRole.MANAGER, { marcar: ['*:*'], desmarcar: [] }, 'quien-edita', StaffRole.ADMIN),
    ).rejects.toThrow(/No puedes otorgar permisos que tú no posees/)
  })

  it('el ADMIN guarda su propio rol desmarcando algo que no es crítico', async () => {
    persona(getEffectiveRolePermissions(StaffRole.ADMIN, null), StaffRole.ADMIN)
    await guardarCambiosDeCasillas(VENUE_ID, StaffRole.ADMIN, { marcar: [], desmarcar: ['orders:merge'] }, 'quien-edita', StaffRole.ADMIN)
    expect(prismaMock.venueRolePermission.upsert).toHaveBeenCalledTimes(1)
  })

  it('el ADMIN no puede quitarse un permiso crítico', async () => {
    persona(getEffectiveRolePermissions(StaffRole.ADMIN, null), StaffRole.ADMIN)
    await expect(
      guardarCambiosDeCasillas(VENUE_ID, StaffRole.ADMIN, { marcar: [], desmarcar: ['teams:update'] }, 'quien-edita', StaffRole.ADMIN),
    ).rejects.toThrow(/teams:update/)
  })

  it('cambios con un nombre mal escrito se rechazan', async () => {
    await expect(
      guardarCambiosDeCasillas(VENUE_ID, StaffRole.VIEWER, { marcar: ['sin-dos-puntos'], desmarcar: [] }, 'quien-edita', StaffRole.OWNER),
    ).rejects.toThrow(/Invalid permission format/)
  })
})

describe('updateRolePermissions — el panel viejo', () => {
  it('🔴 sobre una fila en lista exacta contesta 409 y no la reescribe en modo heredado', async () => {
    filas.VIEWER = {
      permissions: ['orders:read'],
      deniedPermissions: [],
      exactListSeal: selloDeLista(['orders:read'], []),
      decidedPermissions: [],
    }
    await expect(updateRolePermissions(VENUE_ID, StaffRole.VIEWER, ['orders:read'], 'quien-edita', StaffRole.OWNER, [])).rejects.toThrow(
      /Recarga la página/,
    )
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
  })

  it('sobre una fila heredada, el ADMIN guarda su rol: los críticos se miden sobre lo efectivo', async () => {
    await updateRolePermissions(VENUE_ID, StaffRole.ADMIN, [], 'quien-edita', StaffRole.ADMIN, ['orders:comp'])
    expect(prismaMock.venueRolePermission.upsert).toHaveBeenCalledTimes(1)
  })

  it('negarse `settings:manage` en el rol propio se sigue rechazando', async () => {
    await expect(updateRolePermissions(VENUE_ID, StaffRole.ADMIN, [], 'quien-edita', StaffRole.ADMIN, ['settings:manage'])).rejects.toThrow(
      /Cannot remove critical permissions from your own role: settings:manage/,
    )
  })

  it('control: la pestaña vieja que manda la lista completa sin negaciones sigue guardando', async () => {
    const completa = expandWildcards(getEffectiveRolePermissions(StaffRole.ADMIN, null, null))
    await updateRolePermissions(VENUE_ID, StaffRole.ADMIN, completa, 'quien-edita', StaffRole.ADMIN, [])
    expect(prismaMock.venueRolePermission.upsert).toHaveBeenCalledTimes(1)
  })

  it('líneas iguales a las de fábrica CON negaciones: se guarda la fila, no se borra', async () => {
    await updateRolePermissions(VENUE_ID, StaffRole.VIEWER, [...DEFAULT_PERMISSIONS[StaffRole.VIEWER]], 'quien-edita', StaffRole.OWNER, [
      'reviews:read',
    ])
    expect(prismaMock.venueRolePermission.deleteMany).not.toHaveBeenCalled()
    expect(prismaMock.venueRolePermission.upsert).toHaveBeenCalledTimes(1)
  })
})

describe('getAllRolePermissions — lo que el editor pinta', () => {
  it('una fila en lista exacta se pinta tal cual (por el lector único)', async () => {
    const exacta: FilaDeRol = {
      permissions: ['orders:read', 'orders:update'],
      deniedPermissions: [],
      exactListSeal: selloDeLista(['orders:read', 'orders:update'], []),
      decidedPermissions: [],
    }
    prismaMock.venueRolePermission.findMany.mockResolvedValue([
      { role: StaffRole.VIEWER, ...exacta, modifier: null, updatedAt: new Date() },
    ] as any)
    prismaMock.staffVenue.groupBy.mockResolvedValue([] as any)
    const roles = await getAllRolePermissions(VENUE_ID)
    const viewer = roles.find(r => r.role === StaffRole.VIEWER)!
    expect(viewer.permissions).toEqual(expandWildcards(efectivosDeFila(StaffRole.VIEWER, exacta)))
    expect(permissionListGrants(viewer.permissions, 'inventory:read')).toBe(false)
  })
})
