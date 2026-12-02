/**
 * Negarle `sale-verifications:approve` a MANAGER (los supervisores) en las tiendas de PlayTelecom (spec 2026-10-30 §5.8, plan A10).
 * El plan es puro; el resolver de permisos es el real, para que «negado» quiera decir que de verdad ya no aprueba.
 */
import { StaffRole } from '@prisma/client'

import { evaluatePermissionList, hasPermission } from '@/lib/permissions'
import { filaConcede } from '@/lib/permisosDelRol'
import {
  APPROVE,
  MANUAL_SALES,
  managersWithApproveSet,
  managersWithManualSales,
  planDenyApprove,
} from '../../../scripts/negar-aprobar-a-supervisores'

const REVIEW = 'sale-verifications:review'

describe('planDenyApprove', () => {
  const plan = planDenyApprove(
    ['t-sin-fila', 't-con-negados', 't-ya-negado', 't-solo-admin'],
    [
      { venueId: 't-con-negados', role: 'MANAGER', deniedPermissions: ['orders:create'] },
      { venueId: 't-ya-negado', role: 'MANAGER', deniedPermissions: [APPROVE, 'menu:update'] },
      { venueId: 't-solo-admin', role: 'ADMIN', deniedPermissions: [] },
    ],
  )

  it('agrega approve a MANAGER en cada tienda sin borrar lo que ya tenía negado', () => {
    expect(plan.toUpdate).toEqual([{ venueId: 't-con-negados', deniedPermissions: ['orders:create', APPROVE] }])
  })

  it('la tienda sin fila de MANAGER (aunque tenga la de otro rol) se crea con approve negado', () => {
    expect(plan.toCreate).toEqual(['t-sin-fila', 't-solo-admin'])
  })

  it('la tienda donde ya está negado no se toca (se puede repetir)', () => {
    expect(plan.alreadyDenied).toEqual(['t-ya-negado'])
    const otraVez = planDenyApprove(['t-ya-negado'], [{ venueId: 't-ya-negado', role: 'MANAGER', deniedPermissions: [APPROVE] }])
    expect(otraVez).toEqual({ toCreate: [], toUpdate: [], alreadyDenied: ['t-ya-negado'], exactas: [] })
  })

  it('con el resolver real, el MANAGER ya no aprueba pero sigue viendo las ventas', () => {
    for (const denied of [[APPROVE], plan.toUpdate[0].deniedPermissions]) {
      expect(hasPermission(StaffRole.MANAGER, [], APPROVE, denied)).toBe(false)
      expect(hasPermission(StaffRole.MANAGER, [], REVIEW, denied)).toBe(true)
    }
  })

  // «Permisos como Square» (hz:e255fb63:D3): una fila que el dueño guardó con el editor nuevo no se toca; sólo se reporta.
  it('la fila de MANAGER guardada como lista exacta no se toca: se reporta', () => {
    const conExacta = planDenyApprove(
      ['t-exacta'],
      [{ venueId: 't-exacta', role: 'MANAGER', deniedPermissions: [], exactSince: new Date("2026-12-02") }],
    )
    expect(conExacta).toEqual({ toCreate: [], toUpdate: [], alreadyDenied: [], exactas: ['t-exacta'] })
  })

  // Regresión: sin la negación, MANAGER aprueba como hoy (A4 le dio approve por default).
  it('sin negación MANAGER conserva approve', () => {
    expect(hasPermission(StaffRole.MANAGER, [], APPROVE, [])).toBe(true)
  })
})

describe('managersWithApproveSet', () => {
  const fila = (role: string, permissions: string[] | null) => ({ role, permissionSet: permissions ? { permissions } : null })

  it('reporta al MANAGER cuyo conjunto propio concede approve o review, también por comodín', () => {
    const filas = [
      fila('MANAGER', [REVIEW]),
      fila('MANAGER', [APPROVE]),
      fila('MANAGER', ['sale-verifications:*']),
      fila('MANAGER', ['*:*']),
      fila('MANAGER', ['orders:read']),
      fila('MANAGER', null),
      fila('WAITER', [REVIEW]),
    ]
    expect(managersWithApproveSet(filas, evaluatePermissionList)).toEqual(filas.slice(0, 4))
  })
})

// A11b punto 9: Ventas externas crea ventas ya aprobadas; el MANAGER que la puede usar sigue aprobando por ahí. Sólo se reporta.
describe('managersWithManualSales', () => {
  const fila = (venueId: string, role: string, permissions: string[], deniedPermissions: string[] = []) => ({
    venueId,
    role,
    permissions,
    deniedPermissions,
    exactPermissions: [] as string[],
    exactSince: null as Date | null,
  })
  const persona = (role: string, permissions: string[] | null) => ({ role, permissionSet: permissions ? { permissions } : null })

  it('reporta las tiendas cuya fila de MANAGER lo concede (también por comodín) y no la que lo niega', () => {
    const filas = [
      fila('t-agrega', 'MANAGER', [MANUAL_SALES]),
      fila('t-comodin', 'MANAGER', ['manual-sales:*']),
      fila('t-niega', 'MANAGER', [MANUAL_SALES], [MANUAL_SALES]),
      fila('t-default', 'MANAGER', []), // MANAGER no lo trae por default
      fila('t-otro-rol', 'ADMIN', [MANUAL_SALES]),
      { ...fila('t-exacta', 'MANAGER', []), exactPermissions: [MANUAL_SALES], exactSince: new Date("2026-12-02") },
      { ...fila('t-exacta-sin', 'MANAGER', [MANUAL_SALES]), exactPermissions: ['orders:read'], exactSince: new Date("2026-12-02") },
    ]
    expect(managersWithManualSales(filas, [], filaConcede, evaluatePermissionList).venueIds).toEqual(['t-agrega', 't-comodin', 't-exacta'])
  })

  it('reporta al MANAGER cuyo PermissionSet lo concede; sin conjunto u otro rol, no', () => {
    const personas = [
      persona('MANAGER', [MANUAL_SALES]),
      persona('MANAGER', ['*:*']),
      persona('MANAGER', ['orders:read']),
      persona('MANAGER', null),
      persona('WAITER', [MANUAL_SALES]),
    ]
    expect(managersWithManualSales([], personas, filaConcede, evaluatePermissionList).withSet).toEqual(personas.slice(0, 2))
  })
})
