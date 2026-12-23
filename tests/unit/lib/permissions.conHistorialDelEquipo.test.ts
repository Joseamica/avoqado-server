import { conHistorialDelEquipo, evaluatePermissionList } from '@/lib/permissions'

// Un conjunto de permisos REEMPLAZA al rol y `orders:read-all` nació de fábrica. Un panel que no conoce el permiso (versión
// anterior, o una pestaña abierta desde antes de publicar) guarda la lista sin él: sin esta regla, esa cajera o gerente
// dejaría de ver las ventas del equipo sin que nadie lo decidiera. Quitarlo tiene que ser explícito.
describe('conjuntos de permisos: el historial del equipo sólo se quita a propósito', () => {
  it('🔴 una lista que lee cuentas y no trae el permiso lo recibe (panel que no lo conoce)', () => {
    const lista = ['orders:read', 'products:read']
    expect(conHistorialDelEquipo(lista, false)).toEqual(['orders:read', 'products:read', 'orders:read-all'])
  })

  it('también si lee la lista de cobros o por un comodín que no lo concede', () => {
    for (const puerta of ['payments:read', '*:read']) {
      expect(evaluatePermissionList([puerta], 'orders:read-all')).toBe(false)
      expect(conHistorialDelEquipo([puerta], false)).toEqual([puerta, 'orders:read-all'])
    }
  })

  // hz:58b9ff48:D2: un conjunto es lista exacta. Cobrar o «Cobrar después» ya no abren cuentas por dependencia: sin «Ver cuentas» ni
  // «Ver pagos» no hay historial que recortar, así que no se agrega nada.
  it('🔴 lo que antes abría cuentas sólo por una dependencia escondida ya no recibe nada', () => {
    for (const puerta of ['payments:create', 'tpv-payments:pay-later']) {
      expect(conHistorialDelEquipo([puerta], false)).toEqual([puerta])
    }
  })

  it('si ya lo concede (con su nombre o por comodín) la lista queda igual', () => {
    for (const lista of [['orders:read', 'orders:read-all'], ['orders:*'], ['*:*']]) {
      expect(conHistorialDelEquipo(lista, false)).toBe(lista)
    }
  })

  it('una lista que no abre ni cuentas ni cobros no recibe nada', () => {
    const lista = ['products:read', 'menu:read']
    expect(evaluatePermissionList(lista, 'orders:read')).toBe(false)
    expect(evaluatePermissionList(lista, 'payments:read')).toBe(false)
    expect(conHistorialDelEquipo(lista, false)).toBe(lista)
  })

  it('quitado a propósito: la lista se respeta tal cual', () => {
    const lista = ['orders:read', 'payments:create']
    expect(conHistorialDelEquipo(lista, true)).toBe(lista)
  })

  // Al EDITAR manda lo que el conjunto ya tenía guardado: quien guarda sin decir nada no cambia el historial del equipo.
  describe('al editar un conjunto que ya existe', () => {
    const nueva = ['orders:read', 'products:read']

    it('🔴 si ya estaba restringido, se queda restringido (una pestaña vieja o cambiar el nombre no se lo devuelve)', () => {
      expect(conHistorialDelEquipo(nueva, false, ['orders:read'])).toBe(nueva)
    })

    it('si lo tenía (con su nombre o por comodín) y la lista nueva no lo trae, se conserva', () => {
      expect(conHistorialDelEquipo(nueva, false, ['orders:read', 'orders:read-all'])).toEqual([...nueva, 'orders:read-all'])
      expect(conHistorialDelEquipo(nueva, false, ['orders:*'])).toEqual([...nueva, 'orders:read-all'])
    })

    it('si antes no abría cuentas ni cobros y ahora sí, lo recibe (no estaba restringido: no leía nada)', () => {
      expect(conHistorialDelEquipo(nueva, false, ['products:read'])).toEqual([...nueva, 'orders:read-all'])
    })

    it('quitarlo a propósito lo quita, lo tuviera o no', () => {
      expect(conHistorialDelEquipo(nueva, true, ['orders:read', 'orders:read-all'])).toBe(nueva)
    })
  })
})
