/** Servicio de permisos por puesto: lo que contesta al panel viejo y lo que el GET le dice al editor. */
import {
  deleteRolePermissions,
  getAllRolePermissions,
  getRoleHierarchyInfo,
  getRolePermissionsParaElEditor,
  updateRolePermissions,
} from '@/services/dashboard/rolePermission.service'
import { prismaMock } from '@tests/__helpers__/setup'
import { StaffRole } from '@prisma/client'
import { DEPENDENCIAS_DEL_EDITOR } from '@/lib/dependenciasDelEditor'

const VENUE_ID = 'venue-1'

/** El panel viejo manda la lista completa: ya no se escribe así. Siempre contesta «recarga», nunca escribe. */
describe('panel viejo (PUT con la lista completa y «Restablecer» sin versión)', () => {
  const guardar = (role: StaffRole, quien: StaffRole) => updateRolePermissions(VENUE_ID, role, 'quien-edita', quien)
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID } as any)
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'quien-edita' } as any)
    prismaMock.$executeRaw.mockResolvedValue(1 as any)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue(null as any)
  })
  afterEach(() => {
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
    expect(prismaMock.venueRolePermission.deleteMany).not.toHaveBeenCalled()
  })

  it('409 PUESTO_CON_LISTA_EXACTA, con el texto que pide recargar', async () => {
    await expect(guardar(StaffRole.WAITER, StaffRole.OWNER)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PUESTO_CON_LISTA_EXACTA',
      message: 'Recarga la página: este puesto ya se guardó con la versión nueva de «Roles y permisos».',
    })
  })

  it('SUPERADMIN: 400 PUESTO_NO_EDITABLE, como el PUT nuevo', async () => {
    await expect(guardar(StaffRole.SUPERADMIN, StaffRole.SUPERADMIN)).rejects.toMatchObject({
      statusCode: 400,
      code: 'PUESTO_NO_EDITABLE',
      message: 'Este puesto no se edita desde «Roles y permisos».',
    })
  })

  it('un puesto que quien edita no puede modificar: 403, no 409', async () => {
    await expect(guardar(StaffRole.OWNER, StaffRole.ADMIN)).rejects.toMatchObject({ statusCode: 403 })
  })

  it('«Restablecer» sin versión: 409 y no borra', async () => {
    await expect(deleteRolePermissions(VENUE_ID, StaffRole.WAITER, StaffRole.OWNER, 'quien-edita')).rejects.toMatchObject({
      statusCode: 409,
      code: 'PUESTO_CON_LISTA_EXACTA',
    })
  })
})

/** «Permisos como Square» (hz:e255fb63:D3), fase 3: lo que el GET le dice al editor nuevo. */
describe('GET de «Roles y permisos» — lo que el editor necesita saber', () => {
  const filaExacta = (lista: string[]) => ({ exactPermissions: lista, updatedAt: new Date('2026-12-03T10:00:00.000Z') })
  const marca = (abierta: boolean) =>
    prismaMock.platformSettings.findUnique.mockResolvedValue(abierta ? { listasExactasDesde: new Date('2026-12-01') } : null)
  const todos = async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID } as any)
    prismaMock.staffVenue.groupBy.mockResolvedValue([] as any)
    prismaMock.venueRoleConfig.findMany.mockResolvedValue([] as any)
    return getAllRolePermissions(VENUE_ID)
  }
  const de = (r: Awaited<ReturnType<typeof todos>>, role: StaffRole) => r.find(x => x.role === role)!

  beforeEach(() => prismaMock.venueRolePermission.findMany.mockResolvedValue([] as any))

  it('admiteCambios sigue la escritura abierta (y nunca en SUPERADMIN)', async () => {
    marca(true)
    const abierta = await todos()
    expect(de(abierta, StaffRole.WAITER).admiteCambios).toBe(true)
    expect(de(abierta, StaffRole.SUPERADMIN).admiteCambios).toBe(false)
    marca(false)
    expect(de(await todos(), StaffRole.WAITER).admiteCambios).toBe(false)
  })

  it('lee la marca ANTES que las filas', async () => {
    marca(true)
    await todos()
    expect(prismaMock.platformSettings.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
      prismaMock.venueRolePermission.findMany.mock.invocationCallOrder[0],
    )
  })

  it('accesoTotal sólo cuando la lista trae *:* (SUPERADMIN y una fila exacta con *:*); el OWNER de fábrica es lista explícita', async () => {
    marca(true)
    prismaMock.venueRolePermission.findMany.mockResolvedValue([{ role: StaffRole.MANAGER, ...filaExacta(['*:*']) }] as any)
    const r = await todos()
    expect(de(r, StaffRole.SUPERADMIN).accesoTotal).toBe(true)
    expect(de(r, StaffRole.MANAGER).accesoTotal).toBe(true)
    expect(de(r, StaffRole.OWNER).accesoTotal).toBe(false)
    expect(de(r, StaffRole.WAITER).accesoTotal).toBe(false)
  })

  it('permisosAbiertos abre *:refund en los permisos concretos', async () => {
    marca(true)
    prismaMock.venueRolePermission.findMany.mockResolvedValue([{ role: StaffRole.CASHIER, ...filaExacta(['*:refund']) }] as any)
    const abiertos = de(await todos(), StaffRole.CASHIER).permisosAbiertos
    expect(abiertos).toContain('payments:refund')
    expect(abiertos).not.toContain('*:refund')
  })

  it('la ruta individual conserva los campos que ya leía el panel (permissions, deniedPermissions, exactSince)', async () => {
    marca(true)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({
      ...filaExacta(['orders:read']),
      role: StaffRole.WAITER,
      modifier: null,
    } as any)
    const r: any = await getRolePermissionsParaElEditor(VENUE_ID, StaffRole.WAITER)
    expect(r.permissions).toEqual(['orders:read'])
    expect(r.deniedPermissions).toEqual([])
    expect(r.exactSince).toEqual(new Date('2026-12-03T10:00:00.000Z'))
    expect(r.listaExacta).toBe(true)
    expect(r.admiteCambios).toBe(true)
    expect(r.version).toMatch(/^2026-12-03T10:00:00\.000Z\|[0-9a-f]{12}$/) // fecha de la fila + huella del catálogo (4c, Codex r3)
  })

  it('la ruta individual de un puesto sin fila devuelve null (como getRolePermissions)', async () => {
    marca(true)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue(null as any)
    expect(await getRolePermissionsParaElEditor(VENUE_ID, StaffRole.WAITER)).toBeNull()
  })

  it('la ruta individual lee la marca ANTES que la fila', async () => {
    marca(true)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({ ...filaExacta(['orders:read']), role: StaffRole.WAITER } as any)
    await getRolePermissionsParaElEditor(VENUE_ID, StaffRole.WAITER)
    const orden = (m: jest.Mock) => m.mock.invocationCallOrder[0]
    expect(orden(prismaMock.platformSettings.findUnique)).toBeLessThan(orden(prismaMock.venueRolePermission.findUnique))
  })

  it('la jerarquía trae dependenciasDelEditor', () => {
    expect(getRoleHierarchyInfo().dependenciasDelEditor).toBe(DEPENDENCIAS_DEL_EDITOR)
  })
})
