/**
 * «Permisos como Square», fase 3 (hz:e255fb63:D3): el editor manda SÓLO las casillas que el dueño tocó y el SERVIDOR las
 * aplica sobre lo guardado (`listaTrasCambios`). No apaga nada por su cuenta: si falta una dependencia, lo dice.
 */
import { StaffRole } from '@prisma/client'
import { loQueNecesita } from '@/lib/dependenciasDelEditor'
import { permissionListGrants } from '@/lib/permissions'
import { listaTrasCambios, NOMBRES_QUE_NO_SE_GUARDAN, permisosConocidos } from '@/lib/permisosDelRol'

const lista = (r: ReturnType<typeof listaTrasCambios>): string[] => {
  if (!('lista' in r)) throw new Error(`esperaba lista, llegó ${JSON.stringify(r)}`)
  return r.lista
}

describe('listaTrasCambios', () => {
  it('marcar Fusionar cuentas trae lo que necesita', () => {
    const r = lista(listaTrasCambios(['orders:read'], { marcar: ['orders:merge', ...loQueNecesita('orders:merge')], desmarcar: [] }))
    expect(r).toContain('orders:merge')
    for (const d of loQueNecesita('orders:merge')) expect(r).toContain(d)
  })

  it('editor desactualizado: marca algo sin mandar lo que necesita y lo guardado no lo da', () => {
    expect(listaTrasCambios([], { marcar: ['orders:merge'], desmarcar: [] })).toEqual({
      error: 'EDITOR_DESACTUALIZADO',
      falta: 'orders:read',
    })
  })

  it('lo que necesita y ya concede lo guardado (también por comodín) no hace falta mandarlo', () => {
    const r = lista(listaTrasCambios(['orders:*', 'tables:read'], { marcar: ['orders:merge'], desmarcar: [] }))
    expect(r.sort()).toEqual(['orders:*', 'tables:read'])
  })

  it('quitar algo que otra casilla marcada necesita: lo dice y no apaga nada', () => {
    expect(listaTrasCambios(['payments:refund', 'payments:read'], { marcar: [], desmarcar: ['payments:read'] })).toEqual({
      error: 'PERMISO_NECESARIO',
      permiso: 'payments:read',
      loNecesita: 'payments:refund',
    })
    const r = lista(listaTrasCambios(['payments:refund', 'payments:read'], { marcar: [], desmarcar: ['payments:read', 'payments:refund'] }))
    expect(r).not.toContain('payments:read')
    expect(r).not.toContain('payments:refund')
  })

  it('quitar una pieza de un comodín que otra pieza necesita también se detiene', () => {
    expect(listaTrasCambios(['payments:*'], { marcar: [], desmarcar: ['payments:read'] })).toMatchObject({
      error: 'PERMISO_NECESARIO',
      permiso: 'payments:read',
    })
  })

  it('marcar y desmarcar a la vez lo que la marcada necesita se detiene', () => {
    expect(listaTrasCambios([], { marcar: ['payments:refund', 'payments:read'], desmarcar: ['payments:read'] })).toMatchObject({
      error: 'PERMISO_NECESARIO',
      permiso: 'payments:read',
      loNecesita: 'payments:refund',
    })
  })

  it('quitar de *:* una pieza que otra necesita (Reembolsar ← Reembolsar en efectivo) se detiene', () => {
    expect(listaTrasCambios(['*:*'], { marcar: [], desmarcar: ['payments:refund'] })).toEqual({
      error: 'PERMISO_NECESARIO',
      permiso: 'payments:refund',
      loNecesita: 'payments:refund-to-cash',
    })
  })

  it('quitar una pieza de *:* conserva lo de fuera del catálogo', () => {
    const r = lista(listaTrasCambios(['*:*'], { marcar: [], desmarcar: ['payments:refund-to-cash', 'payments:refund'] }))
    expect(permissionListGrants(r, 'orders:delete')).toBe(true)
    expect(permissionListGrants(r, 'payments:refund')).toBe(false)
    expect(permissionListGrants(r, 'payments:read')).toBe(true)
    expect(permissionListGrants(r, '*:*')).toBe(false)
  })

  it('contradicción vieja no bloquea: lo guardado ya tenía X sin lo que necesita', () => {
    // `payments:refund` necesita `payments:read`, y lo guardado no lo tiene
    const r = lista(listaTrasCambios(['payments:refund'], { marcar: ['menu:read'], desmarcar: [] }))
    expect(r.sort()).toEqual(['menu:read', 'payments:refund'])
    // tampoco al desmarcar otra cosa
    expect(lista(listaTrasCambios(['payments:refund', 'menu:read'], { marcar: [], desmarcar: ['menu:read'] }))).toEqual(['payments:refund'])
  })

  it('apagar «Todos los permisos» conserva todo lo conocido, también lo oculto', () => {
    const r = lista(listaTrasCambios(['*:*'], { accesoTotal: false, marcar: [], desmarcar: [] }))
    expect(r).not.toContain('*:*')
    expect(r).toContain('orders:delete')
    // 4d-1: el nombre viejo de la cortesía de la terminal nunca se guarda (sólo sale en la respuesta a la TPV).
    const seGuardan = permisosConocidos().filter(p => !NOMBRES_QUE_NO_SE_GUARDAN.includes(p))
    for (const p of seGuardan) expect(permissionListGrants(r, p)).toBe(true)
    expect(r).not.toContain('tpv-orders:comp')
    const sinUno = lista(listaTrasCambios(['*:*'], { accesoTotal: false, marcar: [], desmarcar: ['payments:refund-to-cash'] }))
    expect(seGuardan.filter(p => !permissionListGrants(sinUno, p))).toEqual(['payments:refund-to-cash'])
  })

  it('SUPERADMIN al apagar «Todos»: las dos casillas del catálogo de sucursal sólo si ya estaban por nombre', () => {
    const sin = lista(listaTrasCambios(['*:*'], { accesoTotal: false, marcar: [], desmarcar: [] }, StaffRole.SUPERADMIN))
    expect(sin).not.toContain('catalog-venue:read')
    expect(sin).not.toContain('catalog-venue:request-override')
    const con = lista(
      listaTrasCambios(['*:*', 'catalog-venue:read'], { accesoTotal: false, marcar: [], desmarcar: [] }, StaffRole.SUPERADMIN),
    )
    expect(con).toContain('catalog-venue:read')
    expect(con).not.toContain('catalog-venue:request-override')
  })

  it('prender «Todos los permisos» deja sólo *:*', () => {
    expect(lista(listaTrasCambios(['menu:read'], { accesoTotal: true, marcar: [], desmarcar: [] }))).toEqual(['*:*'])
  })

  it('lista vacía: desmarcar todo deja []', () => {
    expect(lista(listaTrasCambios(['menu:read'], { marcar: [], desmarcar: ['menu:read'] }))).toEqual([])
  })

  it('sin cambios reales la lista es la misma', () => {
    expect(lista(listaTrasCambios(['*:*'], { marcar: ['orders:merge'], desmarcar: [] }))).toEqual(['*:*'])
  })
})
