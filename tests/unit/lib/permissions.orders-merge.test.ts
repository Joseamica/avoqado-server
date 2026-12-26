import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, INDIVIDUAL_PERMISSIONS_BY_RESOURCE, fabricaConcede } from '@/lib/permissions'

describe("permiso 'orders:merge'", () => {
  // 1. NUEVO
  it('está en el catálogo del recurso orders (asignable desde el editor de roles)', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE.orders).toContain('orders:merge')
  })

  it('MANAGER lo trae por default, explícito', () => {
    expect(DEFAULT_PERMISSIONS[StaffRole.MANAGER]).toContain('orders:merge')
    expect(fabricaConcede(StaffRole.MANAGER, 'orders:merge')).toBe(true)
  })

  it('ADMIN y OWNER lo traen por el wildcard orders:*', () => {
    expect(fabricaConcede(StaffRole.ADMIN, 'orders:merge')).toBe(true)
    expect(fabricaConcede(StaffRole.OWNER, 'orders:merge')).toBe(true)
  })

  it('SUPERADMIN lo trae por *:*', () => {
    expect(fabricaConcede(StaffRole.SUPERADMIN, 'orders:merge')).toBe(true)
  })

  it('🔴 WAITER y CASHIER NO lo traen — restringido desde el día uno', () => {
    expect(fabricaConcede(StaffRole.WAITER, 'orders:merge')).toBe(false)
    expect(fabricaConcede(StaffRole.CASHIER, 'orders:merge')).toBe(false)
  })

  it('HOST, KITCHEN y VIEWER tampoco', () => {
    expect(fabricaConcede(StaffRole.HOST, 'orders:merge')).toBe(false)
    expect(fabricaConcede(StaffRole.KITCHEN, 'orders:merge')).toBe(false)
    expect(fabricaConcede(StaffRole.VIEWER, 'orders:merge')).toBe(false)
  })

  // 2. REGRESIÓN: las otras 9 acciones de orders:update NO se movieron
  it('WAITER conserva orders:update — sólo merge se separó en v1', () => {
    expect(fabricaConcede(StaffRole.WAITER, 'orders:update')).toBe(true)
  })

  it('el resto del catálogo de orders sigue completo', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE.orders).toEqual(
      expect.arrayContaining(['orders:read', 'orders:create', 'orders:update', 'orders:cancel', 'orders:comp', 'orders:void']),
    )
  })
})
