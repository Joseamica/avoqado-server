/**
 * 4d (hz:a3cf9914:D28): la cortesía tiene UN nombre, el de su ruta (`orders:comp`), como el POS de ANDROID. El editor ya no
 * enseña la casilla `tpv-orders:comp`; la terminal instalada, que todavía busca ese nombre, lo recibe sólo si su puesto tiene
 * `orders:comp`. Así desmarcar «Cortesía» la apaga en el panel, el POS y las dos terminales, y nunca se ve un botón que da 403.
 */
import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, INDIVIDUAL_PERMISSIONS_BY_RESOURCE, evaluatePermissionList, hasPermission } from '@/lib/permissions'
import { DEPENDENCIAS_DEL_EDITOR } from '@/lib/dependenciasDelEditor'
import {
  PERMISOS_FUERA_DEL_CATALOGO,
  conNombresViejosDeLaTerminal,
  listaDeLaTpv,
  listaTrasCambios,
  type FilaDeRol,
} from '@/lib/permisosDelRol'

const exacta = (lista: string[]): FilaDeRol => ({
  permissions: [],
  deniedPermissions: [],
  exactPermissions: lista,
  exactSince: new Date('2026-12-02'),
})
const delCatalogo = () => Object.values(INDIVIDUAL_PERMISSIONS_BY_RESOURCE).flat()

describe('cortesía: la terminal sigue a la ruta (`orders:comp`)', () => {
  it('con `orders:comp` la terminal instalada también recibe el nombre viejo', () => {
    expect(conNombresViejosDeLaTerminal(['orders:read', 'orders:comp'])).toEqual(['orders:read', 'orders:comp', 'tpv-orders:comp'])
  })

  it('el nombre viejo solo, sin el de la ruta, no llega (la ruta contestaría 403)', () => {
    expect(conNombresViejosDeLaTerminal(['orders:read', 'tpv-orders:comp'])).toEqual(['orders:read'])
  })

  it('no repite el nombre viejo si ya venía', () => {
    expect(conNombresViejosDeLaTerminal(['orders:comp', 'tpv-orders:comp'])).toEqual(['orders:comp', 'tpv-orders:comp'])
  })

  it('un dueño con «Todos los permisos» sigue viendo la cortesía en la terminal instalada', () => {
    const lista = conNombresViejosDeLaTerminal(listaDeLaTpv(StaffRole.OWNER, exacta(['*:*'])))
    expect(lista).toEqual(expect.arrayContaining(['orders:comp', 'tpv-orders:comp']))
  })

  it('un gerente de fábrica la sigue teniendo en las dos terminales', () => {
    const lista = conNombresViejosDeLaTerminal(listaDeLaTpv(StaffRole.MANAGER, null))
    expect(lista).toEqual(expect.arrayContaining(['orders:comp', 'tpv-orders:comp']))
  })

  it('un puesto sin la casilla de cortesía no la ve en ninguna terminal', () => {
    const lista = conNombresViejosDeLaTerminal(listaDeLaTpv(StaffRole.MANAGER, exacta(['orders:read', 'tpv-orders:comp'])))
    expect(lista).not.toContain('orders:comp')
    expect(lista).not.toContain('tpv-orders:comp')
  })

  // Codex código r1 #2: un conjunto que conserva el nombre viejo oculto (el editor no lo enseña) y al que el dueño le apagó
  // «Cortesía» no la regala por la puerta de atrás: ni en la ruta, ni en la lista que baja a las terminales.
  it('el nombre viejo guardado en un conjunto no concede la cortesía', () => {
    const conjunto = ['orders:read', 'tpv-orders:comp']
    expect(evaluatePermissionList(conjunto, 'orders:comp')).toBe(false)
    expect(hasPermission(StaffRole.WAITER, conjunto, 'orders:comp')).toBe(false)
  })

  it('el gerente de fábrica tiene la cortesía directa, sin el nombre viejo', () => {
    expect(hasPermission(StaffRole.MANAGER, null, 'orders:comp')).toBe(true)
    expect(evaluatePermissionList(['tpv-orders:comp'], 'orders:read')).toBe(false)
  })

  it('el editor enseña una sola casilla de cortesía y el nombre viejo sigue conocido', () => {
    expect(delCatalogo()).toContain('orders:comp')
    expect(delCatalogo()).not.toContain('tpv-orders:comp')
    expect(PERMISOS_FUERA_DEL_CATALOGO).toContain('tpv-orders:comp')
    expect(DEPENDENCIAS_DEL_EDITOR['tpv-orders:comp']).toBeUndefined()
  })

  // Opción 3 (founder, 15-dic): el nombre viejo NUNCA se guarda. Sale hacia la terminal instalada con la MISMA decisión que la
  // ruta (`orders:comp`), comodines incluidos: un conjunto guarda `*:comp` o `orders:*` sin abrirlos.
  it.each([['*:comp'], ['orders:*'], ['*:*']])('con el comodín %s la terminal instalada también recibe el nombre viejo', comodin => {
    expect(evaluatePermissionList([comodin], 'orders:comp')).toBe(true)
    expect(conNombresViejosDeLaTerminal([comodin])).toContain('tpv-orders:comp')
  })

  it('ningún puesto de fábrica guarda el nombre viejo (lo guardaría el primer «Guardar Cambios» de ese puesto)', () => {
    expect(Object.values(DEFAULT_PERMISSIONS).flat()).not.toContain('tpv-orders:comp')
  })

  it('el gerente, el administrador y el dueño de fábrica la siguen teniendo en las dos terminales', () => {
    for (const role of [StaffRole.MANAGER, StaffRole.ADMIN, StaffRole.OWNER]) {
      expect(conNombresViejosDeLaTerminal(listaDeLaTpv(role, null))).toEqual(expect.arrayContaining(['orders:comp', 'tpv-orders:comp']))
    }
  })
})

// Codex 4d código r4 #1: «Todos los permisos» apagado o un comodín abierto armaban la lista con todo lo conocido, y el nombre viejo
// es conocido (`PERMISOS_FUERA_DEL_CATALOGO`). Ningún guardado de un puesto lo escribe; lo que ya traía guardado se va al guardar.
describe('guardar un puesto nunca escribe el nombre viejo de la cortesía', () => {
  const lista = (r: ReturnType<typeof listaTrasCambios>) => {
    if (!('lista' in r)) throw new Error(`esperaba lista: ${JSON.stringify(r)}`)
    return r.lista
  }

  it('apagar «Todos los permisos» conserva la cortesía con su nombre, sin el viejo', () => {
    const r = lista(listaTrasCambios(['*:*'], { marcar: [], desmarcar: [], accesoTotal: false }, StaffRole.ADMIN))
    expect(r).toContain('orders:comp')
    expect(r).not.toContain('tpv-orders:comp')
  })

  it('quitar otra casilla de un comodín de la terminal no hace aparecer el nombre viejo', () => {
    const r = lista(listaTrasCambios(['tpv-orders:*', 'orders:comp'], { marcar: [], desmarcar: ['tpv-orders:void'] }, StaffRole.MANAGER))
    expect(r).not.toContain('tpv-orders:comp')
    expect(r).not.toContain('tpv-orders:void')
  })

  it('una fila que ya lo traía guardado lo pierde al guardar otra casilla, y la cortesía sigue', () => {
    const r = lista(listaTrasCambios(['orders:read', 'orders:comp', 'tpv-orders:comp'], { marcar: ['menu:read'], desmarcar: [] }))
    expect(r).toEqual(expect.arrayContaining(['orders:read', 'orders:comp', 'menu:read']))
    expect(r).not.toContain('tpv-orders:comp')
  })
})
