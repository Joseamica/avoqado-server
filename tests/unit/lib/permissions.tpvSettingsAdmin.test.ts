import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, fabricaConcede } from '@/lib/permissions'
import { filaConcede } from '@/lib/permisosDelRol'
import { listaExacta } from '@tests/__helpers__/listaExacta'

/**
 * 🔴 Decisión del founder (15-oct-2026): el ADMINISTRADOR ve y edita los ajustes de CADA aparato
 * (`tpv-settings:read` / `tpv-settings:update`): los pasos del cobro (propina, estrellas, recibo) en la página
 * del dispositivo, la pestaña de configuración de la terminal y los ajustes que el POS cambia de su propia ficha.
 *
 * Antes era al revés de la jerarquía: el GERENTE sí podía y
 * el ADMINISTRADOR no. El comentario que lo justificaba («OWNER only - org-level TPV config») estaba viejo: estas
 * rutas son de UNA terminal amarrada a su venue; la configuración de la organización va por otras puertas (dueño
 * de la organización), y el ADMIN ya podía cambiar los ajustes de TODAS las terminales del venue con
 * `venues:update` (PUT /venues/:venueId/settings/tpv).
 */
describe('ADMIN y los ajustes de cada aparato (tpv-settings)', () => {
  it.each(['tpv-settings:read', 'tpv-settings:update'])('🔴 el ADMIN trae %s de fábrica', permiso => {
    expect(DEFAULT_PERMISSIONS[StaffRole.ADMIN]).toContain(permiso)
    expect(fabricaConcede(StaffRole.ADMIN, permiso)).toBe(true)
  })

  it('el venue puede QUITÁRSELO: lo que se excluye no regresa por otro lado', () => {
    expect(filaConcede(StaffRole.ADMIN, listaExacta(StaffRole.ADMIN, [], ['tpv-settings:update']), 'tpv-settings:update')).toBe(false)
  })

  it('el borrado de fábrica sigue siendo SÓLO del dueño (destructivo)', () => {
    expect(fabricaConcede(StaffRole.ADMIN, 'tpv-factory-reset:execute')).toBe(false)
    expect(fabricaConcede(StaffRole.OWNER, 'tpv-factory-reset:execute')).toBe(true)
  })

  it('regresión: gerente y dueño lo siguen teniendo; los roles de piso no', () => {
    expect(fabricaConcede(StaffRole.MANAGER, 'tpv-settings:update')).toBe(true)
    expect(fabricaConcede(StaffRole.OWNER, 'tpv-settings:update')).toBe(true)
    for (const rol of [StaffRole.CASHIER, StaffRole.WAITER, StaffRole.KITCHEN, StaffRole.HOST, StaffRole.VIEWER]) {
      expect(fabricaConcede(rol, 'tpv-settings:read')).toBe(false)
    }
  })
})
