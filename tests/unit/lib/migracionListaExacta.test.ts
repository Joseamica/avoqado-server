/**
 * Fase 3 de «Permisos como Square» (hz:e255fb63:D3): cada fila heredada se convierte en lista exacta sin que nadie gane ni
 * pierda un permiso, salvo los cambios declarados (la sesión del panel deja de ignorar las negaciones; las dos casillas del
 * catálogo de sucursal quedan como hoy contesta su ruta).
 */
import { StaffRole } from '@prisma/client'
import { expandWildcards, permissionListGrants } from '@/lib/permissions'
import { abrirComodines, efectivosDeFila, filaConcedeElCatalogoDeSucursal, permisosConocidos, SIN_PERMISOS } from '@/lib/permisosDelRol'
import { diferenciasPorLector, listaDeMigracion, quitarDeLista } from '@/lib/migracionListaExacta'

const heredada = (permissions: string[], deniedPermissions: string[] = []) => ({
  permissions,
  deniedPermissions,
  exactPermissions: [],
  exactSince: null,
})
/** Lo que hoy contesta la ruta del catálogo de sucursal para esa fila (la regla vigente). */
const catalogoDeHoy = (role: StaffRole, fila: ReturnType<typeof heredada>) => ({
  read: filaConcedeElCatalogoDeSucursal(role, fila, 'catalog-venue:read'),
  requestOverride: filaConcedeElCatalogoDeSucursal(role, fila, 'catalog-venue:request-override'),
})
const NIEGA = { read: false, requestOverride: false }
const CATALOGO = ['catalog-venue:read', 'catalog-venue:request-override']

describe('listaDeMigracion', () => {
  it('lista de migración = lo que concede hoy la regla general, con comodines tal cual', () => {
    const fila = heredada(['*:*'])
    expect(listaDeMigracion(StaffRole.OWNER, fila, catalogoDeHoy(StaffRole.OWNER, fila))).toEqual(['*:*'])
  })

  it('un GERENTE con sólo una negación: cambian sólo la sesión del panel y las dos casillas de catálogo (r1 #4, declarado)', () => {
    const fila = heredada([], ['sale-verifications:approve'])
    const lista = listaDeMigracion(StaffRole.MANAGER, fila, NIEGA)
    expect(permissionListGrants(lista, 'sale-verifications:approve')).toBe(false)
    for (const d of diferenciasPorLector(StaffRole.MANAGER, fila, NIEGA).filter(d => d.lector !== 'sesionDelPanel')) {
      expect(d.gana).toEqual([])
      expect(d.pierde.filter(p => !CATALOGO.includes(p))).toEqual([])
    }
  })

  it('el catálogo de sucursal contesta igual antes y después', () => {
    const fila = heredada(['menu:read'])
    expect(listaDeMigracion(StaffRole.MANAGER, fila, NIEGA)).not.toContain('catalog-venue:read')
    expect(diferenciasPorLector(StaffRole.MANAGER, fila, NIEGA).find(d => d.lector === 'catalogoDeSucursal')).toBeUndefined()
  })

  it('SUPERADMIN cuya fila hoy SÍ autoriza el catálogo lo conserva por nombre (r1 #5)', () => {
    const fila = heredada(['catalog-venue:read'])
    const lista = listaDeMigracion(StaffRole.SUPERADMIN, fila, { read: true, requestOverride: false })
    expect(lista).toContain('catalog-venue:read')
    expect(lista).not.toContain('catalog-venue:request-override')
  })

  it('la TPV de hoy se compara con expandWildcards, no con el lector nuevo (r1 #6)', () => {
    // Un puesto sin `payments:*`: en ADMIN el único `x:refund` conocido (`payments:refund`) ya llega por su `payments:*`.
    const fila = heredada(['*:refund'])
    const tpv = diferenciasPorLector(StaffRole.WAITER, fila, NIEGA).find(d => d.lector === 'tpv')
    expect(tpv?.gana).toContain('payments:refund')
    expect(diferenciasPorLector(StaffRole.WAITER, fila, NIEGA).find(d => d.lector === 'general')?.gana ?? []).toEqual([])
  })

  // Regresión: la conversión no cambia nada fuera de lo declarado, en filas típicas, con el catálogo que hoy contesta la ruta.
  it.each<[StaffRole, ReturnType<typeof heredada>]>([
    [StaffRole.WAITER, heredada([], ['inventory:read'])],
    [StaffRole.VIEWER, heredada(['orders:update'], ['inventory:read'])],
    [StaffRole.ADMIN, heredada(['*:*'], ['payments:create'])],
    [StaffRole.CASHIER, heredada(['menu:read', 'orders:*'])],
  ])('%s: con el catálogo de hoy nadie gana, la regla general y el PIN sólo pierden el catálogo, y su ruta no cambia', (rol, fila) => {
    const difs = diferenciasPorLector(rol, fila, catalogoDeHoy(rol, fila))
    expect(difs.find(d => d.lector === 'catalogoDeSucursal')).toBeUndefined()
    for (const d of difs.filter(d => d.lector === 'general' || d.lector === 'pin')) {
      expect(d.gana).toEqual([])
      expect(d.pierde.filter(p => !CATALOGO.includes(p))).toEqual([])
    }
    expect(listaDeMigracion(rol, fila, catalogoDeHoy(rol, fila))).not.toContain(SIN_PERMISOS)
  })

  it('sin negaciones ni catálogo de por medio, la lista es la de hoy tal cual', () => {
    const fila = heredada(['orders:*'])
    const hoy = efectivosDeFila(StaffRole.CASHIER, fila)
    expect(listaDeMigracion(StaffRole.CASHIER, fila, catalogoDeHoy(StaffRole.CASHIER, fila)).sort()).toEqual(
      hoy.filter(p => !CATALOGO.includes(p)).sort(),
    )
  })
})

describe('quitarDeLista', () => {
  it('abre el comodín que seguía dando la pieza y no pierde lo demás que cubría', () => {
    const lista = new Set(['orders:*'])
    quitarDeLista(lista, ['orders:update'])
    expect(lista.has('orders:update')).toBe(false)
    expect(lista.has('orders:*')).toBe(false)
    expect(lista.has('orders:delete')).toBe(true) // fuera del catálogo: también se conserva
  })

  it('`*:*` se abre en `recurso:*` de los demás recursos y en las piezas del recurso tocado', () => {
    const lista = new Set(['*:*'])
    quitarDeLista(lista, ['catalog-venue:request-override'])
    expect(lista.has('orders:*')).toBe(true)
    expect(lista.has('catalog-venue:read')).toBe(true)
    expect(permissionListGrants(lista, 'catalog-venue:request-override')).toBe(false)
  })
})

describe('abrirComodines', () => {
  it('abre `*:*`, `recurso:*` y `*:acción` contra lo conocido; concretos y SIN_PERMISOS pasan; ordenado y sin repetidos', () => {
    const abierta = abrirComodines(['*:refund', 'orders:*', 'menu:read', 'menu:read', SIN_PERMISOS])
    expect(abierta).toEqual([...new Set(abierta)].sort())
    expect(abierta).toContain('menu:read')
    expect(abierta).toContain(SIN_PERMISOS)
    expect(abierta).toContain('orders:delete')
    expect(abierta.some(p => p.includes('*'))).toBe(false)
    for (const p of permisosConocidos().filter(p => p.endsWith(':refund'))) expect(abierta).toContain(p)
    expect(abrirComodines(['*:*']).length).toBe(permisosConocidos().length)
  })

  it('expandWildcards deja `*:acción` como texto (por eso la TPV de hoy no lo ve)', () => {
    expect(expandWildcards(['*:refund'])).toEqual(['*:refund'])
  })
})

// Codex f3-código r1 #2: la foto mide también al CHATBOT con el filtro real de marca blanca de la sucursal.
describe('diferenciasPorLector · chatbot con la marca blanca de la sucursal', () => {
  const SIN_MARCA = { whiteLabelEnabled: false, featureAccess: {} }
  // Pedidos permitido, Inventario no (no viene en la configuración): el filtro quita `inventory:read`.
  const INVENTARIO_RESTRINGIDO = { whiteLabelEnabled: true, featureAccess: { AVOQADO_ORDERS: { allowed: true } } }

  it('sin datos de marca blanca no mide al chatbot (foto vieja)', () => {
    const fila = heredada([])
    expect(diferenciasPorLector(StaffRole.MANAGER, fila, catalogoDeHoy(StaffRole.MANAGER, fila)).map(d => d.lector)).not.toContain(
      'chatbot',
    )
  })

  it('🔴 marca blanca con Inventario restringido: hoy el chatbot recupera inventory:read por «Crear pedidos»; convertida, ya no', () => {
    const fila = heredada([])
    const chatbot = diferenciasPorLector(StaffRole.MANAGER, fila, catalogoDeHoy(StaffRole.MANAGER, fila), INVENTARIO_RESTRINGIDO).find(
      d => d.lector === 'chatbot',
    )
    expect(chatbot?.pierde).toContain('inventory:read')
    expect(chatbot?.gana).toEqual([])
  })

  it('sin marca blanca el chatbot cambia igual que la regla general: sólo las dos casillas del catálogo', () => {
    const fila = heredada(['orders:create'], ['payments:refund'])
    const difs = diferenciasPorLector(StaffRole.MANAGER, fila, NIEGA, SIN_MARCA)
    const chatbot = difs.find(d => d.lector === 'chatbot')
    expect(chatbot?.gana ?? []).toEqual([])
    expect((chatbot?.pierde ?? []).filter(p => !CATALOGO.includes(p))).toEqual([])
  })

  it('SUPERADMIN: el chatbot lo deja pasar antes y después (no cambia)', () => {
    const fila = heredada(['*:*'])
    const difs = diferenciasPorLector(StaffRole.SUPERADMIN, fila, catalogoDeHoy(StaffRole.SUPERADMIN, fila), INVENTARIO_RESTRINGIDO)
    expect(difs.find(d => d.lector === 'chatbot')).toBeUndefined()
  })
})
