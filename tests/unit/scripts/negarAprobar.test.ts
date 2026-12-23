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
  negarBajoCandado,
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
      [{ venueId: 't-exacta', role: 'MANAGER', deniedPermissions: [], exactSince: new Date('2026-12-02') }],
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
      { ...fila('t-exacta', 'MANAGER', []), exactPermissions: [MANUAL_SALES], exactSince: new Date('2026-12-02') },
      { ...fila('t-exacta-sin', 'MANAGER', [MANUAL_SALES]), exactPermissions: ['orders:read'], exactSince: new Date('2026-12-02') },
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

// hz:e255fb63:D3 (Codex v6-r2 #11, f1-r3 #1 y #3): la escritura toma los candados, RELEE y decide bajo ellos, y devuelve sólo lo
// que la base de verdad escribió.
describe('negarBajoCandado', () => {
  const tx = (abierta = false) => {
    const orden: string[] = []
    const t = {
      // la marca de la fase 3: antes del script de la lista exacta no está puesta
      platformSettings: {
        findUnique: jest.fn(async () => (orden.push('marca'), abierta ? { listasExactasDesde: new Date('2026-12-04T10:00:00Z') } : null)),
      },
      // el candado: apartar la tabla (ROW EXCLUSIVE) y los candados de puesto, como UN paso
      $executeRaw: jest.fn(async (sql: readonly string[]) => (sql.join('?').includes('LOCK TABLE') || orden.push('candado'), 1)),
      // las tiendas que siguen existiendo (bloqueadas contra un borrado): por defecto, todas las pedidas
      $queryRaw: jest.fn(async (_sql: unknown, ids: string[]) => (orden.push('vivas'), ids.map(id => ({ id })))),
      venueRolePermission: {
        findMany: jest.fn(async () => (orden.push('relee'), [] as unknown[])),
        createManyAndReturn: jest.fn(
          async (a: { data: { venueId: string }[] }) => (orden.push('crea'), a.data.map(d => ({ venueId: d.venueId }))),
        ),
        updateManyAndReturn: jest.fn(async () => (orden.push('agrega'), [] as { venueId: string }[])),
      },
    }
    return { t, orden }
  }

  it('candado → relee → escribe, en ese orden', async () => {
    const { t, orden } = tx()
    t.venueRolePermission.findMany.mockImplementation(
      async () => (orden.push('relee'), [{ venueId: 't-2', role: 'MANAGER', deniedPermissions: [], exactSince: null }]),
    )
    t.venueRolePermission.updateManyAndReturn.mockImplementation(async () => (orden.push('agrega'), [{ venueId: 't-2' }]))
    const r = await negarBajoCandado(t as never, { toCreate: ['t-1'], toUpdate: [{ venueId: 't-2' }] }, 'firma')
    expect(orden).toEqual(['candado', 'marca', 'vivas', 'relee', 'crea', 'agrega'])
    expect(r).toEqual({ creadas: ['t-1'], agregadas: ['t-2'], exactas: [], sinEscribir: [] })
  })

  it('lo que alguien guardó entre la simulación y el candado cuenta: una tienda que ya es lista exacta no se crea ni se toca', async () => {
    const { t } = tx()
    t.venueRolePermission.findMany.mockResolvedValue([
      { venueId: 't-1', role: 'MANAGER', deniedPermissions: [], exactSince: new Date() },
    ] as never)
    const r = await negarBajoCandado(t as never, { toCreate: ['t-1'], toUpdate: [] }, 'firma')
    expect(t.venueRolePermission.createManyAndReturn).not.toHaveBeenCalled()
    expect(r).toEqual({ creadas: [], agregadas: [], exactas: ['t-1'], sinEscribir: [] })
  })

  it('si la base no escribió una fila (la tienda se borró a la mitad), no se cuenta', async () => {
    const { t } = tx()
    t.venueRolePermission.findMany.mockResolvedValue([
      { venueId: 't-2', role: 'MANAGER', deniedPermissions: [], exactSince: null },
    ] as never)
    const r = await negarBajoCandado(t as never, { toCreate: [], toUpdate: [{ venueId: 't-2' }] }, 'firma')
    expect(r.agregadas).toEqual([])
  })

  it('una tienda borrada antes del candado no se crea ni tumba a las demás (Codex f1-r4 #1)', async () => {
    const { t } = tx()
    t.$queryRaw.mockResolvedValue([{ id: 't-viva' }] as never)
    t.venueRolePermission.findMany.mockResolvedValue([] as never)
    const r = await negarBajoCandado(t as never, { toCreate: ['t-borrada', 't-viva'], toUpdate: [] }, 'firma')
    expect(t.venueRolePermission.createManyAndReturn.mock.calls[0][0].data.map((d: { venueId: string }) => d.venueId)).toEqual(['t-viva'])
    expect(r.creadas).toEqual(['t-viva'])
  })

  // «Permisos como Square», fase 3 (hz:e255fb63:D3): después del script de la lista exacta ya no existe la fila heredada.
  it('con la escritura nueva abierta no escribe nada: reporta las listas exactas y lo que habría creado o agregado', async () => {
    const { t, orden } = tx(true)
    t.venueRolePermission.findMany.mockImplementation(
      async () => (
        orden.push('relee'),
        [
          { venueId: 't-2', role: 'MANAGER', deniedPermissions: [], exactSince: null },
          {
            venueId: 't-3',
            role: 'MANAGER',
            permissions: [],
            deniedPermissions: [],
            exactPermissions: ['menu:read'],
            exactSince: new Date(),
          },
        ]
      ),
    )
    const r = await negarBajoCandado(t as never, { toCreate: ['t-1'], toUpdate: [{ venueId: 't-2' }, { venueId: 't-3' }] }, 'firma')
    expect(t.venueRolePermission.createManyAndReturn).not.toHaveBeenCalled()
    expect(t.venueRolePermission.updateManyAndReturn).not.toHaveBeenCalled()
    expect(orden.indexOf('candado')).toBeLessThan(orden.indexOf('marca'))
    expect(r).toEqual({ creadas: [], agregadas: [], exactas: ['t-3'], sinEscribir: ['t-1', 't-2'] })
  })
})
