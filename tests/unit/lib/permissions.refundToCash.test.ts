/**
 * `payments:refund-to-cash` — devolver en EFECTIVO un cobro que no fue en efectivo (founder, 1-oct-2026).
 *
 * Gerencia sí (MANAGER, ADMIN, OWNER; SUPERADMIN por comodín); de CASHIER para abajo no. Sin el permiso no se
 * bloquea: el servidor da el 403 de siempre y el POS pide el código de un encargado.
 */
import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, INDIVIDUAL_PERMISSIONS_BY_RESOURCE, fabricaConcede } from '@/lib/permissions'
import { filaConcede } from '@/lib/permisosDelRol'
import { listaExacta } from '@tests/__helpers__/listaExacta'

const REFUND_TO_CASH = 'payments:refund-to-cash'

describe('payments:refund-to-cash', () => {
  it('MANAGER lo trae de fábrica, escrito en su lista', () => {
    expect(DEFAULT_PERMISSIONS[StaffRole.MANAGER]).toContain(REFUND_TO_CASH)
  })

  it('MANAGER, ADMIN, OWNER y SUPERADMIN lo tienen', () => {
    for (const rol of [StaffRole.MANAGER, StaffRole.ADMIN, StaffRole.OWNER, StaffRole.SUPERADMIN]) {
      expect(fabricaConcede(rol, REFUND_TO_CASH)).toBe(true)
    }
  })

  it('🔴 de CASHIER para abajo NO — aunque el cajero sí reembolsa', () => {
    for (const rol of [StaffRole.CASHIER, StaffRole.WAITER, StaffRole.KITCHEN, StaffRole.HOST, StaffRole.VIEWER]) {
      expect(fabricaConcede(rol, REFUND_TO_CASH)).toBe(false)
    }
    expect(fabricaConcede(StaffRole.CASHIER, 'payments:refund')).toBe(true)
  })

  it('aparece en el catálogo individual, junto a payments:refund', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE.payments).toContain(REFUND_TO_CASH)
  })

  it('el dueño puede quitárselo al gerente', () => {
    expect(filaConcede(StaffRole.MANAGER, listaExacta(StaffRole.MANAGER, [], [REFUND_TO_CASH]), REFUND_TO_CASH)).toBe(false)
  })
})
