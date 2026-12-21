/**
 * Task 8 de «Permisos como Square» (hz:e255fb63:D3): la TPV compara nombres EXACTOS. En una fila de lista exacta un `*:acción`
 * (p. ej. `*:refund`) le llegaba como texto que no puede usar; ahora se abre en los nombres concretos conocidos. Una fila
 * heredada recibe exactamente la lista de hoy (`expandWildcards` sobre lo efectivo), así publicar no cambia nada antes del script.
 */
import { StaffRole } from '@prisma/client'
import { expandWildcards } from '@/lib/permissions'
import {
  abrirComodines,
  conNombresViejosDeLaTerminal,
  efectivosDeFila,
  listaDeLaTpv,
  permisosConocidos,
  type FilaDeRol,
} from '@/lib/permisosDelRol'

const exacta = (exactPermissions: string[]): FilaDeRol => ({
  permissions: [],
  deniedPermissions: [],
  exactPermissions,
  exactSince: new Date('2026-12-04T12:00:00.000Z'),
})
const heredada = (permissions: string[], deniedPermissions: string[] = []): FilaDeRol => ({
  permissions,
  deniedPermissions,
  exactPermissions: [],
  exactSince: null,
})

/**
 * Lo que piden las versiones admitidas de la TPV, pegado de
 * `git -C avoqado-tpv grep -ho 'hasPermission("[^"]*")' origin/main -- '*.kt' | sort -u` (4-dic-2026). Fuera del código Kotlin
 * sólo aparece `tpv-payments:refund`, en documentación: ninguna pantalla lo pide.
 */
const NOMBRES_DE_LA_TPV = [
  'coupons:redeem',
  'discounts:apply',
  'giftCards:redeem',
  'inventory:org-manage',
  'orders:cancel-unpaid',
  'orders:update',
  'payments:create',
  'payments:refund',
  'shifts:close',
  'shifts:create',
  'shifts:read',
  'tables:pay-any',
  'tpv-kiosk:enable',
  'tpv-orders:comp',
  'tpv-shifts:close',
  'tpv-shifts:create',
  'tpv-terminal:settings',
]

describe('abrirComodines', () => {
  it('*:export se abre en cada recurso:export conocido', () => {
    const esperados = permisosConocidos().filter(p => p.endsWith(':export'))
    expect(esperados.length).toBeGreaterThan(0)
    expect(abrirComodines(['*:export'])).toEqual(esperados.sort())
  })

  it('*:* incluye orders:delete y tpv-commands:read', () => {
    const abierta = abrirComodines(['*:*'])
    expect(abierta).toEqual(expect.arrayContaining(['orders:delete', 'tpv-commands:read']))
    expect(abierta.some(p => p.includes('*'))).toBe(false)
  })
})

describe('listaDeLaTpv', () => {
  it('fila exacta: *:refund llega como nombres concretos, nunca como texto', () => {
    const lista = listaDeLaTpv(StaffRole.WAITER, exacta(['orders:read', '*:refund']))
    expect(lista).toEqual(expect.arrayContaining(['orders:read', 'payments:refund']))
    expect(lista.filter(p => p.startsWith('*:'))).toEqual([])
  })

  it('fila exacta: sigue pasando por expandWildcards (recurso:* y *:* como hoy)', () => {
    expect(listaDeLaTpv(StaffRole.OWNER, exacta(['*:*']))).toEqual(expandWildcards(['*:*']))
    expect(listaDeLaTpv(StaffRole.WAITER, exacta(['shifts:*']))).toEqual(expandWildcards(['shifts:*']))
    // `*:*` en una fila exacta nunca suma nombres de más, aunque traiga también un `*:acción`
    expect(listaDeLaTpv(StaffRole.OWNER, exacta(['*:*', '*:export']))).toEqual(expandWildcards(['*:*']))
  })

  it('una fila heredada recibe exactamente lo mismo que hoy', () => {
    for (const [role, fila] of [
      [StaffRole.WAITER, heredada(['*:export'])],
      [StaffRole.MANAGER, heredada(['*:refund'], ['orders:update'])],
      [StaffRole.OWNER, heredada([])],
      [StaffRole.CASHIER, null],
    ] as const) {
      expect(listaDeLaTpv(role, fila)).toEqual(expandWildcards(efectivosDeFila(role, fila)))
    }
  })

  it('los nombres que piden las versiones admitidas de la TPV llegan literales', () => {
    // Lo que la ruta le manda a la terminal: la lista y, desde 4d, el nombre viejo de la cortesía si trae `orders:comp`.
    const aLaTpv = (role: StaffRole, fila: FilaDeRol) => conNombresViejosDeLaTerminal(listaDeLaTpv(role, fila))
    for (const nombre of NOMBRES_DE_LA_TPV) {
      const accion = nombre.split(':')[1]
      expect(aLaTpv(StaffRole.WAITER, exacta([`*:${accion}`]))).toContain(nombre)
    }
    expect(aLaTpv(StaffRole.OWNER, exacta(['*:*']))).toEqual(expect.arrayContaining(NOMBRES_DE_LA_TPV))
  })
})
