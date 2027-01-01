/**
 * 🔴 Ningún permiso nace sin que alguien decida a quién le llega («Permisos como Square», tarjeta hz:e255fb63:D3).
 *
 * Una lista exacta (lo que el dueño dejó marcado en «Roles y permisos») no recibe sola lo que la fábrica agregue después: un
 * permiso nuevo empieza APAGADO en las listas guardadas (salvo «Todos los permisos» y los comodines que lo cubran). Si a algunos
 * puestos ya guardados se les debe dar, se escribe una migración de datos idempotente que lo decida (como `orders:merge`,
 * 20260816001826, y `orders:read-all`, 20261130200000).
 *
 * Esta prueba sólo obliga a darse cuenta: si agregas un permiso conocido, actualiza `permisosConocidos.json` después de decidir.
 * Y nunca se quita un nombre conocido: versiones viejas de las apps (la terminal compara nombres exactos) dependen de él.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { permisosConocidos } from '@/lib/permisosDelRol'
import { getAllIndividualPermissions, SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION } from '@/lib/permissions'

const GUARDADA: string[] = JSON.parse(readFileSync(join(__dirname, 'permisosConocidos.json'), 'utf8'))

describe('permisos conocidos', () => {
  it('ninguno nuevo sin decidir a quién le llega (decide y actualiza permisosConocidos.json)', () => {
    const nuevos = permisosConocidos().filter(p => !GUARDADA.includes(p))
    expect(nuevos).toEqual([])
  })

  it('no se quita ninguno conocido', () => {
    const quitados = GUARDADA.filter(p => !permisosConocidos().includes(p))
    expect(quitados).toEqual([])
  })

  it('lo que no tiene casilla hasta que exista su función no sale en «Roles y permisos»', () => {
    const casillas = getAllIndividualPermissions()
    expect(SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION.filter(p => casillas.includes(p))).toEqual([])
  })

  it('🔴 permissions.ts no importa nada más del servidor: `check:permissions` del DASHBOARD lo lee solo y tronaba (hz:e255fb63:D1)', () => {
    const codigo = readFileSync(join(__dirname, '../../../src/lib/permissions.ts'), 'utf8')
    expect([...codigo.matchAll(/(?:\bfrom |\bimport |\brequire\()'([^'\n]+)'/g)].map(m => m[1])).toEqual(['@prisma/client'])
  })
})
