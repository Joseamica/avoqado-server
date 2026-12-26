import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, INDIVIDUAL_PERMISSIONS_BY_RESOURCE, ungrantablePermissions, fabricaConcede } from '@/lib/permissions'
import { filaConcede } from '@/lib/permisosDelRol'
import { listaExacta } from '@tests/__helpers__/listaExacta'

const PISO = [StaffRole.WAITER, StaffRole.CASHIER, StaffRole.KITCHEN, StaffRole.HOST, StaffRole.VIEWER]
const GERENTE_PARA_ARRIBA = [StaffRole.MANAGER, StaffRole.ADMIN, StaffRole.OWNER]

describe('permiso online-orders:manage', () => {
  it('lo tienen MANAGER, ADMIN y OWNER; no los roles de piso', () => {
    for (const role of GERENTE_PARA_ARRIBA) {
      expect(DEFAULT_PERMISSIONS[role]).toContain('online-orders:manage')
    }
    for (const role of PISO) {
      expect(DEFAULT_PERMISSIONS[role]).not.toContain('online-orders:manage')
    }
  })

  it('aceptar usa orders:update, que cocina y caja ya tienen (F3); cancelar pide orders:cancel-unpaid (R15)', () => {
    expect(DEFAULT_PERMISSIONS[StaffRole.KITCHEN]).toContain('orders:update')
    expect(DEFAULT_PERMISSIONS[StaffRole.CASHIER]).toEqual(expect.arrayContaining(['orders:update', 'orders:cancel-unpaid']))
    expect(DEFAULT_PERMISSIONS[StaffRole.KITCHEN]).not.toContain('orders:cancel-unpaid')
  })
})

describe('permiso online-orders:pause (decisión del founder, 16-oct: pausar desde el piso es de gerente para arriba)', () => {
  it('lo tienen MANAGER, ADMIN y OWNER por default; ningún rol de piso', () => {
    for (const role of GERENTE_PARA_ARRIBA) {
      expect(DEFAULT_PERMISSIONS[role]).toContain('online-orders:pause')
      expect(fabricaConcede(role, 'online-orders:pause')).toBe(true)
    }
    for (const role of PISO) {
      expect(DEFAULT_PERMISSIONS[role]).not.toContain('online-orders:pause')
      expect(fabricaConcede(role, 'online-orders:pause')).toBe(false)
    }
  })

  it('se puede dar a cualquier rol por permisos personalizados, y un gerente puede otorgarlo', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE['online-orders']).toContain('online-orders:pause')
    expect(filaConcede(StaffRole.CASHIER, listaExacta(StaffRole.CASHIER, ['online-orders:pause']), 'online-orders:pause')).toBe(true)
    for (const role of GERENTE_PARA_ARRIBA) expect(ungrantablePermissions(role, ['online-orders:pause'])).toEqual([])
  })
})
