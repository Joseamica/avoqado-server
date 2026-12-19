import { readFileSync } from 'fs'
import path from 'path'
import { INDIVIDUAL_PERMISSIONS_BY_RESOURCE, concedeConDependencias, evaluatePermissionList } from '@/lib/permissions'

// Un conjunto de permisos REEMPLAZA al rol, así que no recibe `orders:read-all` por los defaults. La migración se lo agrega a
// todo conjunto que entonces concedía `orders:read` o `payments:read` (por sí, por dependencia o por comodín). Esta prueba ata la lista escrita
// en el SQL al cálculo con el que se aplicó (`concedeConDependencias`): desde hz:58b9ff48:D2 un conjunto es lista exacta y ya no suma
// dependencias, pero la migración ya corrió con aquel cálculo y no se edita.
const SQL = path.join(__dirname, '../../../prisma/migrations/20261130200000_orders_read_all_en_conjuntos/migration.sql')

function listaDelSql(): string[] {
  const sql = readFileSync(SQL, 'utf8')
  const tramo = sql.split('-- <CONCEDEN_ORDERS_READ>')[1]?.split('-- </CONCEDEN_ORDERS_READ>')[0] ?? ''
  return [...tramo.matchAll(/'([^']+)'/g)].map(m => m[1]).sort()
}

// Casillas que salieron del catálogo DESPUÉS de esta migración (ya aplicada, no se edita): un conjunto guardado todavía puede traerlas.
// 4d (hz:a3cf9914:D28): la cortesía de la terminal sigue a `orders:comp` y ya no es casilla.
const SALIERON_DEL_CATALOGO = ['tpv-orders:comp']

function concedenHoy(): string[] {
  const universo = new Set<string>(['*:*', '*:read', ...SALIERON_DEL_CATALOGO])
  for (const [recurso, lista] of Object.entries(INDIVIDUAL_PERMISSIONS_BY_RESOURCE)) {
    universo.add(`${recurso}:*`)
    for (const p of lista) universo.add(p)
  }
  // Las dos puertas de las listas que recorta el permiso: `orders:read` (cuentas) y `payments:read` (cobros de la TPV).
  return [...universo].filter(p => concedeConDependencias([p], 'orders:read') || concedeConDependencias([p], 'payments:read')).sort()
}

// Lo que la concedía CUANDO se aplicó y hoy ya no: desde 4d (Codex código r1 #2) `tpv-orders:comp` dejó de implicar `orders:read`
// (era alias de `orders:comp`). La migración ya corrió: que lo trajera no dio nada de más, porque ese nombre también daba cuentas.
const CONCEDIA_AL_APLICARSE = ['tpv-orders:comp']

describe('migración: los conjuntos de permisos que hoy leen cuentas conservan el historial de todo el equipo', () => {
  it('la lista del SQL es exactamente la que concede orders:read o payments:read según el evaluador', () => {
    expect(listaDelSql()).toEqual([...new Set([...concedenHoy(), ...CONCEDIA_AL_APLICARSE])].sort())
    for (const p of CONCEDIA_AL_APLICARSE) expect(concedenHoy()).not.toContain(p)
  })

  it('incluye los comodines que el evaluador acepta (*:read no concede orders:read-all por sí solo)', () => {
    expect(concedenHoy()).toEqual(expect.arrayContaining(['*:read', 'payments:create', 'orders:create']))
    expect(evaluatePermissionList(['*:read'], 'orders:read-all')).toBe(false)
  })
})
