/**
 * hz:a3cf9914:D29: `DEFAULT_PERMISSIONS` trae ESCRITO todo lo que concede cada puesto (ya no hay dependencias que se sumen al evaluar).
 * `fabricaCongelada.json` es lo que concedía cada puesto con el último cálculo con dependencias: nadie debe perder nada de ahí.
 * Si a un puesto se le quita algo A PROPÓSITO, se quita también del JSON, en el mismo cambio y con la decisión en el commit.
 */
import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, fabricaConcede, permisosDeFabrica } from '@/lib/permissions'
import congelada from './fabricaCongelada.json'

describe('la fábrica completa', () => {
  it.each(Object.keys(congelada) as Array<keyof typeof congelada>)('🔴 %s conserva todo lo que ya concedía', role => {
    const falta = congelada[role].filter(p => !(p.endsWith(':*') ? permisosDeFabrica(role).includes(p) : fabricaConcede(role, p)))
    expect(falta).toEqual([])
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
