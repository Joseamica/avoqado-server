/**
 * 🔴 Ningún permiso nace sin decidir a quién le llega («Permisos como Square», tarjeta hz:e255fb63:D3).
 *
 * Una lista exacta (lo que el dueño dejó marcado en «Roles y permisos») no recibe sola lo que la fábrica agregue después: un
 * permiso nuevo le llega sólo por su entrada en `CAMBIOS_DEL_CATALOGO`. Esta prueba falla si alguien agrega, renombra o quita
 * un permiso conocido sin subir `VERSION_DEL_CATALOGO`, sin su entrada y sin guardar la lista en `permisosConocidos.json`.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { StaffRole } from '@prisma/client'
import {
  CAMBIOS_DEL_CATALOGO,
  SIN_PERMISOS,
  VERSION_DEL_CATALOGO,
  conLosCambiosDelCatalogo,
  efectivosDeFila,
  permisosConocidos,
} from '@/lib/permisosDelRol'

const GUARDADA: Record<string, string[]> = JSON.parse(readFileSync(join(__dirname, 'permisosConocidos.json'), 'utf8'))

describe('catálogo de permisos con versión', () => {
  it('lo conocido hoy es exactamente la lista guardada de la versión actual (si agregaste un permiso, sube la versión)', () => {
    expect(GUARDADA[VERSION_DEL_CATALOGO]).toBeDefined()
    expect([...permisosConocidos()].sort()).toEqual(GUARDADA[VERSION_DEL_CATALOGO])
  })

  it('cada permiso que nació en una versión tiene su entrada en CAMBIOS_DEL_CATALOGO, con esa versión', () => {
    const sinEntrada: string[] = []
    for (let v = 2; v <= VERSION_DEL_CATALOGO; v++) {
      const antes = new Set(GUARDADA[v - 1] ?? [])
      for (const p of GUARDADA[v] ?? []) {
        if (!antes.has(p) && !CAMBIOS_DEL_CATALOGO.some(c => c.version === v && c.permiso === p)) sinEntrada.push(`v${v}: ${p}`)
      }
    }
    expect(sinEntrada).toEqual([])
  })

  it('no se quita un permiso conocido (versiones viejas de las apps dependen de él; ver permissions-policy.md)', () => {
    const quitados: string[] = []
    for (let v = 2; v <= VERSION_DEL_CATALOGO; v++) {
      const ahora = new Set(GUARDADA[v] ?? [])
      for (const p of GUARDADA[v - 1] ?? []) if (!ahora.has(p)) quitados.push(`v${v}: ${p}`)
    }
    expect(quitados).toEqual([])
  })

  it('las entradas van en orden, con versión válida y permiso conocido', () => {
    const conocidos = new Set(permisosConocidos())
    CAMBIOS_DEL_CATALOGO.forEach((c, i) => {
      expect(c.version).toBeGreaterThanOrEqual(2)
      expect(c.version).toBeLessThanOrEqual(VERSION_DEL_CATALOGO)
      if (i > 0) expect(c.version).toBeGreaterThanOrEqual(CAMBIOS_DEL_CATALOGO[i - 1].version)
      expect(conocidos.has(c.permiso)).toBe(true)
    })
  })

  it('una lista exacta recibe lo nuevo sólo si se guardó antes de su versión, y nunca con «nadie»', () => {
    const cambios = [
      {
        version: 2,
        permiso: 'orders:read-team',
        seDaA: (l: ReadonlySet<string>) => l.has('orders:read'),
        porque: 'se parte de orders:read',
      },
      { version: 3, permiso: 'orders:renombrado', seDaA: (l: ReadonlySet<string>) => l.has('orders:viejo'), porque: 'renombre' },
      { version: 3, permiso: 'orders:nuevo-raro', seDaA: 'nadie' as const, porque: 'nadie lo recibe solo' },
    ]
    // guardada en v1 con orders:read y orders:viejo: recibe las dos, nunca la de «nadie»; el nombre viejo se queda
    expect(conLosCambiosDelCatalogo(['orders:read', 'orders:viejo'], 1, cambios).sort()).toEqual(
      ['orders:read', 'orders:read-team', 'orders:renombrado', 'orders:viejo'].sort(),
    )
    // guardada en v2 (el dueño ya VIO orders:read-team y lo dejó apagado): no vuelve; el renombre de v3 sí llega
    expect(conLosCambiosDelCatalogo(['orders:read', 'orders:viejo'], 2, cambios).sort()).toEqual(
      ['orders:read', 'orders:renombrado', 'orders:viejo'].sort(),
    )
    // sin el permiso del que salen, no llegan
    expect(conLosCambiosDelCatalogo(['menu:read'], 1, cambios)).toEqual(['menu:read'])
  })

  it('el lector único: lista exacta vacía viaja como SIN_PERMISOS y «Todos los permisos» es `*:*` solo', () => {
    const fila = (lista: string[]) => ({
      permissions: ['menu:read'],
      deniedPermissions: ['orders:read'],
      exactPermissions: lista,
      exactCatalogVersion: VERSION_DEL_CATALOGO,
    })
    expect(efectivosDeFila(StaffRole.WAITER, fila(['orders:read']))).toEqual(['orders:read'])
    expect(efectivosDeFila(StaffRole.WAITER, fila([]))).toEqual([SIN_PERMISOS])
    expect(efectivosDeFila(StaffRole.ADMIN, fila(['*:*', 'orders:read']))).toEqual(['*:*'])
  })
})
