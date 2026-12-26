/**
 * hz:a3cf9914:D29: `DEFAULT_PERMISSIONS` trae ESCRITO todo lo que concede cada puesto (ya no hay dependencias que se sumen al evaluar).
 * `fabricaCongelada.json` es lo que concedía cada puesto con el último cálculo con dependencias. Si a un puesto se le da o se
 * le quita algo A PROPÓSITO, se cambia también en el JSON, en el mismo cambio y con la decisión en el commit.
 */
import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, permisosDeFabrica } from '@/lib/permissions'
import congelada from './fabricaCongelada.json'

describe('la fábrica completa', () => {
  it.each(Object.keys(congelada) as Array<keyof typeof congelada>)('🔴 %s: ni un permiso de menos ni uno de más', role => {
    expect([...permisosDeFabrica(role)].sort()).toEqual([...congelada[role]].sort())
  })

  it('SUPERADMIN es «todo» y los demás puestos nunca', () => {
    expect(permisosDeFabrica(StaffRole.SUPERADMIN)).toEqual(['*:*'])
    for (const role of Object.values(StaffRole).filter(r => r !== StaffRole.SUPERADMIN)) {
      expect(permisosDeFabrica(role)).not.toContain('*:*')
    }
  })

  it('ningún puesto trae un permiso repetido', () => {
    for (const [role, lista] of Object.entries(DEFAULT_PERMISSIONS)) {
      expect([role, lista.filter((p, i) => lista.indexOf(p) !== i)]).toEqual([role, []])
    }
  })
})
