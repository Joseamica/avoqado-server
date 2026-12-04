/**
 * Role Permission Service — privilege-escalation guard (SECURITY)
 *
 * Regression for the permission-editor escalation: updateRolePermissions validated
 * hierarchy (canModifyRole) and self-lockout, but did NOT verify that the granted
 * permissions were a subset of the MODIFIER's own. An ADMIN (who can modify the
 * ADMIN role) could therefore add `system:manage` / `*:*` to the ADMIN role and
 * reach the /dashboard/superadmin/* namespace (gated by system:manage).
 *
 * The guard: a modifier can only grant permissions they themselves already hold.
 */
import {
  deleteRolePermissions,
  getAllRolePermissions,
  getRoleHierarchyInfo,
  getRolePermissionsParaElEditor,
  updateRolePermissions,
} from '@/services/dashboard/rolePermission.service'
import { prismaMock } from '@tests/__helpers__/setup'
import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS } from '@/lib/permissions'
import { DEPENDENCIAS_DEL_EDITOR } from '@/lib/dependenciasDelEditor'

const VENUE_ID = 'venue-1'

describe('updateRolePermissions — grant-subset guard', () => {
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID } as any)
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'modifier-staff' } as any)
    // No custom row for the modifier's own role → falls back to DEFAULT_PERMISSIONS.
    prismaMock.venueRolePermission.findUnique.mockResolvedValue(null as any)
    prismaMock.venueRolePermission.deleteMany.mockResolvedValue({ count: 0 } as any)
  })

  it('blocks an ADMIN from granting system:manage (superadmin-namespace escalation)', async () => {
    await expect(
      updateRolePermissions(VENUE_ID, StaffRole.ADMIN, ['teams:read', 'system:manage'], 'modifier-staff', StaffRole.ADMIN),
    ).rejects.toThrow(/No puedes otorgar permisos que tú no posees/i)
  })

  it('blocks an ADMIN from granting the *:* wildcard', async () => {
    await expect(updateRolePermissions(VENUE_ID, StaffRole.ADMIN, ['*:*'], 'modifier-staff', StaffRole.ADMIN)).rejects.toThrow(
      /No puedes otorgar permisos que tú no posees/i,
    )
  })

  it('allows an OWNER (holds *:*) to edit a lower role without the escalation error', async () => {
    // OWNER holds *:* so any grant is within their own set. Using the MANAGER
    // defaults hits the deterministic "revert to defaults" branch (deleteMany),
    // proving the subset guard did not over-block a legitimate edit.
    const result = await updateRolePermissions(
      VENUE_ID,
      StaffRole.MANAGER,
      [...DEFAULT_PERMISSIONS[StaffRole.MANAGER]],
      'owner-staff',
      StaffRole.OWNER,
    )
    expect(result.isCustom).toBe(false)
  })

  /**
   * 🔴 Hermano del P1 #2 de Codex (B3b, código r1): la guarda leía los permisos PROPIOS del que edita sin
   * `deniedPermissions`. Si el negocio le dio `system:manage` al rol ADMIN y después se lo QUITÓ, `checkPermission`
   * ya no se lo reconoce — pero aquí seguía contando como suyo, y ese ADMIN podía otorgárselo a otro rol.
   */
  it('🔴 un permiso que el negocio le QUITÓ al rol del que edita ya no cuenta como suyo: no lo puede otorgar', async () => {
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({
      permissions: ['system:manage'],
      deniedPermissions: ['system:manage'],
    } as any)
    await expect(
      updateRolePermissions(VENUE_ID, StaffRole.MANAGER, ['teams:read', 'system:manage'], 'modifier-staff', StaffRole.ADMIN),
    ).rejects.toThrow(/No puedes otorgar permisos que tú no posees: system:manage/i)
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
  })

  it('control: con el mismo permiso SIN quitar, la guarda lo reconoce como suyo y deja guardar', async () => {
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({ permissions: ['system:manage'], deniedPermissions: [] } as any)
    prismaMock.venueRolePermission.upsert.mockResolvedValue({
      role: StaffRole.MANAGER,
      permissions: ['teams:read', 'system:manage'],
      deniedPermissions: [],
      modifier: null,
    } as any)
    await expect(
      updateRolePermissions(VENUE_ID, StaffRole.MANAGER, ['teams:read', 'system:manage'], 'modifier-staff', StaffRole.ADMIN),
    ).resolves.toBeDefined()
    expect(prismaMock.venueRolePermission.upsert).toHaveBeenCalledTimes(1)
  })
})

/**
 * «Permisos como Square» (hz:e255fb63:D3): el panel VIEJO (manda la lista completa) escribe bajo el candado del puesto, y nunca
 * sobre un puesto que el editor nuevo ya guardó como lista exacta: lo reescribiría con la regla vieja.
 */
describe('updateRolePermissions — panel viejo y lista exacta', () => {
  const filaExacta = { permissions: [], deniedPermissions: [], exactPermissions: ['orders:read'], exactSince: new Date('2026-12-02') }
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID } as any)
    prismaMock.staff.findUnique.mockResolvedValue({ id: 'owner-staff' } as any)
    prismaMock.$executeRaw.mockResolvedValue(1 as any)
    prismaMock.venueRolePermission.findUnique.mockImplementation(((args: any) =>
      Promise.resolve(args.where.venueId_role.role === StaffRole.WAITER ? filaExacta : null)) as any)
  })

  it('409 y no escribe si el puesto ya es lista exacta', async () => {
    await expect(
      updateRolePermissions(VENUE_ID, StaffRole.WAITER, ['orders:read', 'menu:read'], 'owner-staff', StaffRole.OWNER),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PUESTO_CON_LISTA_EXACTA' })
    expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
    expect(prismaMock.venueRolePermission.deleteMany).not.toHaveBeenCalled()
  })

  it('toma el candado del puesto antes de leer y escribir', async () => {
    prismaMock.venueRolePermission.findUnique.mockResolvedValue(null as any)
    prismaMock.venueRolePermission.upsert.mockResolvedValue({ role: StaffRole.WAITER, permissions: ['menu:read'], modifier: null } as any)
    await updateRolePermissions(VENUE_ID, StaffRole.WAITER, ['menu:read'], 'owner-staff', StaffRole.OWNER)
    expect(prismaMock.$executeRaw).toHaveBeenCalled()
    // primero aparta la tabla (ROW EXCLUSIVE), luego el candado del puesto
    expect(prismaMock.$executeRaw.mock.calls[0][0].join('?')).toContain('LOCK TABLE "VenueRolePermission"')
    expect(prismaMock.$executeRaw.mock.calls[1][1]).toEqual([`puesto:${VENUE_ID}:WAITER`])
  })

  it('«Restablecer» (panel viejo, sin versión) tampoco borra una lista exacta: 409', async () => {
    await expect(deleteRolePermissions(VENUE_ID, StaffRole.WAITER, StaffRole.OWNER, 'owner-staff')).rejects.toMatchObject({
      statusCode: 409,
      code: 'PUESTO_CON_LISTA_EXACTA',
    })
    expect(prismaMock.venueRolePermission.deleteMany).not.toHaveBeenCalled()
  })

  it('con una lista exacta el panel viejo recibe 409 aunque mande `*:*` (no un 403 que no explica nada)', async () => {
    await expect(updateRolePermissions(VENUE_ID, StaffRole.WAITER, ['*:*'], 'owner-staff', StaffRole.ADMIN)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PUESTO_CON_LISTA_EXACTA',
    })
  })

  it('el orden al escribir: candado → relee la fila → escribe, en la misma transacción', async () => {
    prismaMock.venueRolePermission.findUnique.mockResolvedValue(null as any)
    prismaMock.venueRolePermission.upsert.mockResolvedValue({ role: StaffRole.WAITER, permissions: ['menu:read'], modifier: null } as any)
    await updateRolePermissions(VENUE_ID, StaffRole.WAITER, ['menu:read'], 'owner-staff', StaffRole.OWNER)
    const candado = prismaMock.$executeRaw.mock.invocationCallOrder[0]
    const lecturas = prismaMock.venueRolePermission.findUnique.mock.invocationCallOrder
    const escritura = prismaMock.venueRolePermission.upsert.mock.invocationCallOrder[0]
    expect(lecturas.some((l: number) => l > candado && l < escritura)).toBe(true)
  })

  // Codex f1-r4 #3: la revisión BAJO candado es la que manda. Fuera de la transacción la fila parece heredada; dentro (otro
  // cliente) ya es lista exacta: 409 y cero escrituras, en el guardado y en «Restablecer».
  describe('la fila cambió a lista exacta entre la primera lectura y el candado', () => {
    const conTransaccionQueVeExacta = () => {
      // La fila «se vuelve» exacta justo cuando se toma el candado: si el servicio leyera ANTES del candado vería una heredada y
      // escribiría; así la prueba fija el orden candado → relee → decide (Codex f1-r5 #2).
      let candadoTomado = false
      const tx = {
        $executeRaw: jest.fn(async () => {
          candadoTomado = true
          return 1
        }),
        // antes del script (la marca de la fase 3 sin poner): manda lo que se lee de la fila bajo el candado
        platformSettings: { findUnique: jest.fn(async () => null) },
        venueRolePermission: {
          findUnique: jest.fn(async () => (candadoTomado ? filaExacta : null)),
          upsert: jest.fn(),
          deleteMany: jest.fn(),
        },
      }
      prismaMock.venueRolePermission.findUnique.mockResolvedValue(null as any) // fuera: heredada (sin fila)
      ;(prismaMock.$transaction as jest.Mock).mockImplementationOnce((cb: any) => cb(tx))
      return tx
    }

    it('guardar: 409, candado tomado y nada escrito', async () => {
      const tx = conTransaccionQueVeExacta()
      await expect(updateRolePermissions(VENUE_ID, StaffRole.WAITER, ['menu:read'], 'owner-staff', StaffRole.OWNER)).rejects.toMatchObject({
        statusCode: 409,
        code: 'PUESTO_CON_LISTA_EXACTA',
      })
      expect(tx.$executeRaw).toHaveBeenCalled()
      expect(tx.venueRolePermission.upsert).not.toHaveBeenCalled()
      expect(tx.venueRolePermission.deleteMany).not.toHaveBeenCalled()
      expect(prismaMock.venueRolePermission.upsert).not.toHaveBeenCalled()
    })

    it('restablecer: 409, candado tomado y nada borrado', async () => {
      const tx = conTransaccionQueVeExacta()
      await expect(deleteRolePermissions(VENUE_ID, StaffRole.WAITER, StaffRole.OWNER, 'owner-staff')).rejects.toMatchObject({
        statusCode: 409,
        code: 'PUESTO_CON_LISTA_EXACTA',
      })
      expect(tx.$executeRaw).toHaveBeenCalled()
      expect(tx.venueRolePermission.deleteMany).not.toHaveBeenCalled()
      expect(prismaMock.venueRolePermission.deleteMany).not.toHaveBeenCalled()
    })
  })
})

/** «Permisos como Square» (hz:e255fb63:D3), fase 3: lo que el GET le dice al editor nuevo. */
describe('GET de «Roles y permisos» — lo que el editor necesita saber', () => {
  const filaExacta = (lista: string[]) => ({
    permissions: [],
    deniedPermissions: [],
    exactPermissions: lista,
    exactSince: new Date('2026-12-02'),
    updatedAt: new Date('2026-12-03T10:00:00.000Z'),
    modifier: null,
  })
  const marca = (abierta: boolean) =>
    prismaMock.platformSettings.findUnique.mockResolvedValue(abierta ? { listasExactasDesde: new Date('2026-12-01') } : null)
  const todos = async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID } as any)
    prismaMock.staffVenue.groupBy.mockResolvedValue([] as any)
    return getAllRolePermissions(VENUE_ID)
  }
  const de = (r: Awaited<ReturnType<typeof todos>>, role: StaffRole) => r.find(x => x.role === role)!

  // Sin marca blanca por default; los casos de marca blanca la ponen.
  const conMarcaBlanca = (config: unknown | null) => {
    prismaMock.venue.findMany.mockResolvedValue([{ id: VENUE_ID, organizationId: 'org-1' }] as any)
    prismaMock.venueModule.findMany.mockResolvedValue((config ? [{ venueId: VENUE_ID, enabled: true, config }] : []) as any)
    prismaMock.organizationModule.findMany.mockResolvedValue([] as any)
  }
  beforeEach(() => {
    prismaMock.venueRolePermission.findMany.mockResolvedValue([] as any)
    conMarcaBlanca(null)
  })

  // Codex f3-código r1 #4: el editor avisa qué casillas la marca blanca de la sucursal deja sin efecto para cada puesto.
  describe('quitaLaMarcaBlanca', () => {
    const SOLO_PEDIDOS = {
      enabledFeatures: [{ code: 'AVOQADO_ORDERS', source: 'avoqado', access: { allowedRoles: ['MANAGER'], dataScope: 'venue' } }],
    }

    it('sin marca blanca no viene (ningún puesto)', async () => {
      marca(true)
      for (const r of await todos()) expect(r).not.toHaveProperty('quitaLaMarcaBlanca')
    })

    it('con marca blanca trae, por puesto, los permisos conocidos que el filtro quita (nunca a SUPERADMIN)', async () => {
      marca(true)
      conMarcaBlanca(SOLO_PEDIDOS)
      const r = await todos()
      const gerente = (de(r, StaffRole.MANAGER) as any).quitaLaMarcaBlanca as string[]
      expect(gerente).toContain('inventory:read') // Inventario no viene en la configuración
      expect(gerente).not.toContain('orders:read') // Pedidos sí, para MANAGER
      expect((de(r, StaffRole.WAITER) as any).quitaLaMarcaBlanca).toContain('orders:read') // Pedidos no es para WAITER
      expect(de(r, StaffRole.SUPERADMIN)).not.toHaveProperty('quitaLaMarcaBlanca')
      expect(gerente).toEqual([...gerente].sort())
    })

    it('la ruta individual también lo trae', async () => {
      marca(true)
      conMarcaBlanca(SOLO_PEDIDOS)
      prismaMock.venueRolePermission.findUnique.mockResolvedValue({ ...filaExacta(['orders:read']), role: StaffRole.WAITER } as any)
      const r: any = await getRolePermissionsParaElEditor(VENUE_ID, StaffRole.WAITER)
      expect(r.quitaLaMarcaBlanca).toContain('orders:read')
    })
  })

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

  it('la ruta individual de una fila exacta no devuelve las columnas viejas', async () => {
    marca(true)
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({
      ...filaExacta(['orders:read']),
      role: StaffRole.WAITER,
      permissions: ['viejo:congelado'],
    } as any)
    const r: any = await getRolePermissionsParaElEditor(VENUE_ID, StaffRole.WAITER)
    expect(r.permissions).toEqual(['orders:read'])
    expect(r.listaExacta).toBe(true)
    expect(r.admiteCambios).toBe(true)
    expect(r.version).toBe('2026-12-03T10:00:00.000Z')
  })

  it('la ruta individual de una fila heredada conserva sus permissions guardados y su modifier', async () => {
    marca(false)
    const modifier = { id: 'm-1', firstName: 'Ana', lastName: 'López', email: 'a@example.test' }
    prismaMock.venueRolePermission.findUnique.mockResolvedValue({
      role: StaffRole.WAITER,
      permissions: ['menu:read'],
      deniedPermissions: ['orders:create'],
      exactPermissions: [],
      exactSince: null,
      updatedAt: new Date('2026-12-03T10:00:00.000Z'),
      modifier,
    } as any)
    const r: any = await getRolePermissionsParaElEditor(VENUE_ID, StaffRole.WAITER)
    expect(r.permissions).toEqual(['menu:read'])
    expect(r.modifier).toEqual(modifier)
    expect(r.listaExacta).toBe(false)
    expect(r.admiteCambios).toBe(false)
    expect(r.version).toBe('2026-12-03T10:00:00.000Z')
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
