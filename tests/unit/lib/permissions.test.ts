import { StaffRole } from '@prisma/client'
import {
  canAssignRole,
  evaluatePermissionList,
  ungrantablePermissions,
  expandWildcards,
  permisosDeFabrica,
  fabricaConcede,
} from '../../../src/lib/permissions'

describe('permissions', () => {
  describe('area-ticket counter operator', () => {
    it('allows a WAITER assigned to an area terminal to issue and deliver tickets', () => {
      expect(fabricaConcede(StaffRole.WAITER, 'area-tickets:issue')).toBe(true)
      expect(fabricaConcede(StaffRole.WAITER, 'area-tickets:deliver')).toBe(true)
    })

    it('does not let the area operator collect, cancel, or configure area tickets', () => {
      expect(fabricaConcede(StaffRole.WAITER, 'area-tickets:checkout')).toBe(false)
      expect(fabricaConcede(StaffRole.WAITER, 'area-tickets:cancel')).toBe(false)
      expect(fabricaConcede(StaffRole.WAITER, 'area-tickets:configure')).toBe(false)
    })

    it.each([StaffRole.ADMIN, StaffRole.OWNER])('lets %s operate and configure area tickets and scales', role => {
      expect(fabricaConcede(role, 'area-tickets:issue')).toBe(true)
      expect(fabricaConcede(role, 'area-tickets:configure')).toBe(true)
      expect(fabricaConcede(role, 'scale:use')).toBe(true)
      expect(fabricaConcede(role, 'scale:configure')).toBe(true)
    })
  })

  describe('discount application', () => {
    it('allows CASHIER through discounts:apply', () => {
      expect(fabricaConcede(StaffRole.CASHIER, 'discounts:apply')).toBe(true)
    })

    it('expands discounts:* to include discounts:apply', () => {
      expect(expandWildcards(['discounts:*'])).toContain('discounts:apply')
    })

    // hz:58b9ff48:D2: un conjunto es lista exacta; el alias viejo ya no concede el nombre nuevo por dependencia (como en un puesto
    // de lista exacta). En producción no había ningún conjunto al cambiarlo.
    it('a permission set with the legacy tpv-orders:discount name does not grant discounts:apply by dependency', () => {
      expect(evaluatePermissionList(['tpv-orders:discount'], 'discounts:apply')).toBe(false)
    })
  })

  describe('evaluatePermissionList', () => {
    // hz:58b9ff48:D2: lo que no se marcó no se concede (antes sumaba las dependencias del mapa viejo).
    it('🔴 does not add hidden dependencies (exact list)', () => {
      expect(evaluatePermissionList(['discounts:apply'], 'orders:update')).toBe(false)
      expect(evaluatePermissionList(['reservations:*'], 'self-service:check-in')).toBe(false)
    })

    it('the grant ceiling of a caller is still its full factory role', () => {
      for (const nivel of ['CASHIER', 'MANAGER'] as const) {
        expect(ungrantablePermissions(StaffRole.MANAGER, [...permisosDeFabrica(nivel)])).toEqual([])
      }
      expect(ungrantablePermissions(StaffRole.ADMIN, permisosDeFabrica(StaffRole.ADMIN))).toEqual([])
    })

    it('honors resource wildcards without merging role defaults', () => {
      expect(evaluatePermissionList(['discounts:*'], 'discounts:apply')).toBe(true)
    })

    it('does not grant unrelated role-default permissions', () => {
      expect(evaluatePermissionList(['discounts:read'], 'orders:update')).toBe(false)
    })
  })

  describe('canAssignRole (privilege-escalation guard)', () => {
    // NEW BEHAVIOR: blocks the escalation vectors
    it('blocks an OWNER from assigning SUPERADMIN (platform takeover vector)', () => {
      expect(canAssignRole(StaffRole.OWNER, StaffRole.SUPERADMIN)).toBe(false)
    })

    it('blocks a MANAGER from assigning OWNER (self-promotion vector)', () => {
      expect(canAssignRole(StaffRole.MANAGER, StaffRole.OWNER)).toBe(false)
    })

    it('blocks a MANAGER from assigning ADMIN', () => {
      expect(canAssignRole(StaffRole.MANAGER, StaffRole.ADMIN)).toBe(false)
    })

    it('blocks an ADMIN from assigning OWNER', () => {
      expect(canAssignRole(StaffRole.ADMIN, StaffRole.OWNER)).toBe(false)
    })

    it('only a SUPERADMIN may assign SUPERADMIN', () => {
      expect(canAssignRole(StaffRole.SUPERADMIN, StaffRole.SUPERADMIN)).toBe(true)
    })

    // REGRESSION: legitimate assignments must still work
    it('allows an OWNER to assign a co-OWNER', () => {
      expect(canAssignRole(StaffRole.OWNER, StaffRole.OWNER)).toBe(true)
    })

    it('allows an OWNER to assign ADMIN / MANAGER / lower', () => {
      expect(canAssignRole(StaffRole.OWNER, StaffRole.ADMIN)).toBe(true)
      expect(canAssignRole(StaffRole.OWNER, StaffRole.MANAGER)).toBe(true)
      expect(canAssignRole(StaffRole.OWNER, StaffRole.WAITER)).toBe(true)
    })

    it('allows an ADMIN to assign ADMIN and below', () => {
      expect(canAssignRole(StaffRole.ADMIN, StaffRole.ADMIN)).toBe(true)
      expect(canAssignRole(StaffRole.ADMIN, StaffRole.MANAGER)).toBe(true)
    })

    it('allows a MANAGER to invite a WAITER (legit team op preserved)', () => {
      expect(canAssignRole(StaffRole.MANAGER, StaffRole.WAITER)).toBe(true)
      expect(canAssignRole(StaffRole.MANAGER, StaffRole.CASHIER)).toBe(true)
    })
  })
})
