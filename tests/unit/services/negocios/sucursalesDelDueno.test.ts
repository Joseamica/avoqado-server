import { organizacionesDelDueno } from '@/services/negocios/sucursalesDelDueno'

const membresia = (organizationId: string, role: string) => ({ organizationId, role })
const ficha = (organizationId: string, role = 'OWNER') => ({ role, venue: { organizationId } })

describe('organizacionesDelDueno', () => {
  it('con filas OWNER de organización: sólo ésas', () => {
    expect(
      organizacionesDelDueno([membresia('a', 'OWNER'), membresia('b', 'MEMBER'), membresia('c', 'OWNER')], [ficha('a'), ficha('b')]),
    ).toEqual(['a', 'c'])
  })

  it('sin ninguna: las organizaciones de sus fichas OWNER con membresía activa, sin repetir', () => {
    expect(
      organizacionesDelDueno(
        [membresia('a', 'MEMBER'), membresia('b', 'ADMIN'), membresia('c', 'MEMBER')],
        [ficha('b'), ficha('a'), ficha('b'), ficha('c', 'WAITER')],
      ),
    ).toEqual(['b', 'a'])
  })

  it('ficha OWNER sin membresía activa: esa organización no se abre completa', () => {
    expect(organizacionesDelDueno([membresia('a', 'MEMBER')], [ficha('b'), ficha('a')])).toEqual(['a'])
    expect(organizacionesDelDueno([], [ficha('b')])).toEqual([])
  })
})
