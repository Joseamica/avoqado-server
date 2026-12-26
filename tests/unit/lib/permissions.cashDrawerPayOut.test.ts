import { StaffRole } from '@prisma/client'
import { INDIVIDUAL_PERMISSIONS_BY_RESOURCE, fabricaConcede } from '@/lib/permissions'
import { filaConcede } from '@/lib/permisosDelRol'
import { listaExacta } from '@tests/__helpers__/listaExacta'

const P = 'cash-drawer:pay-out'

describe('permiso cash-drawer:pay-out (retiro de caja con gerente)', () => {
  it.each(['MANAGER', 'ADMIN', 'OWNER', 'SUPERADMIN'])('%s retira de fábrica', role => {
    expect(fabricaConcede(role as StaffRole, P)).toBe(true)
  })

  it.each(['CASHIER', 'WAITER', 'HOST', 'KITCHEN', 'VIEWER'])('%s no retira de fábrica', role => {
    expect(fabricaConcede(role as StaffRole, P)).toBe(false)
  })

  it('un negocio se lo puede dar al cajero', () => {
    expect(filaConcede('CASHIER' as StaffRole, listaExacta('CASHIER' as StaffRole, [P]), P)).toBe(true)
  })

  it('un negocio se lo puede quitar al gerente y nada lo devuelve', () => {
    expect(filaConcede('MANAGER' as StaffRole, listaExacta('MANAGER' as StaffRole, [], [P]), P)).toBe(false)
  })

  it('está en el catálogo de la caja', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE['cash-drawer']).toEqual(expect.arrayContaining(['cash-drawer:view-expected', P]))
  })
})
