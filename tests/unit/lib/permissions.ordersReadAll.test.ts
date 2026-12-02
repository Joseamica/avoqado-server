import { StaffRole } from '@prisma/client'
import {
  DEFAULT_PERMISSIONS,
  INDIVIDUAL_PERMISSIONS_BY_RESOURCE,
  PERMISSION_DEPENDENCIES,
  hasPermission,
  resolvePermissions,
} from '@/lib/permissions'

// «Ver el historial de ventas de todo el equipo (POS y terminal)». Como Square: viene prendido para todo rol que hoy lee
// cuentas, así que ningún negocio cambia al publicar; el dueño lo apaga por rol y esa persona ve sólo su historial.
const NUEVO = 'orders:read-all'

describe("permiso 'orders:read-all'", () => {
  it.each([
    StaffRole.VIEWER,
    StaffRole.HOST,
    StaffRole.KITCHEN,
    StaffRole.WAITER,
    StaffRole.CASHIER,
    StaffRole.MANAGER,
    StaffRole.ADMIN,
    StaffRole.OWNER,
  ])('%s lo trae de fábrica (nadie pierde nada al publicar)', role => {
    expect(hasPermission(role, null, NUEVO)).toBe(true)
  })

  it('un ADMIN con lista propia sin comodín lo conserva: la lista SUMA a los de fábrica', () => {
    expect(hasPermission(StaffRole.ADMIN, ['payments:create'], NUEVO)).toBe(true)
  })

  it('está en el catálogo del recurso orders (asignable desde el editor de roles)', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE.orders).toContain(NUEVO)
  })

  it('🔴 sólo decide el alcance: no implica orders:read (no devuelve una lectura que el dueño quitó)', () => {
    expect([...resolvePermissions([NUEVO])]).toEqual([NUEVO])
    // Un VIEWER al que el dueño le quitó todo lo demás: conservar sólo el permiso nuevo no le devuelve la lectura.
    const todoLoDemas = DEFAULT_PERMISSIONS[StaffRole.VIEWER].filter(p => p !== NUEVO)
    expect(hasPermission(StaffRole.VIEWER, [], 'orders:read', todoLoDemas)).toBe(false)
  })

  it('🔴 ningún otro permiso lo implica (si no, no se podría apagar)', () => {
    const loArrastran = Object.entries(PERMISSION_DEPENDENCIES)
      .filter(([permiso, implica]) => permiso !== NUEVO && implica.includes(NUEVO))
      .map(([permiso]) => permiso)
    expect(loArrastran).toEqual([])
  })

  it('apagarlo al MESERO lo quita y le deja orders:read (sigue trabajando)', () => {
    expect(hasPermission(StaffRole.WAITER, [], NUEVO, [NUEVO])).toBe(false)
    expect(hasPermission(StaffRole.WAITER, [], 'orders:read', [NUEVO])).toBe(true)
  })

  it('apagarlo al ADMIN muerde aunque lo traiga por el comodín orders:*', () => {
    expect(hasPermission(StaffRole.ADMIN, null, NUEVO, [NUEVO])).toBe(false)
    expect(hasPermission(StaffRole.ADMIN, null, 'orders:read', [NUEVO])).toBe(true)
  })
})
