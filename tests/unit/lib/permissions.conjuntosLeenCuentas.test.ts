import { readFileSync } from 'fs'
import path from 'path'
import { INDIVIDUAL_PERMISSIONS_BY_RESOURCE, evaluatePermissionList } from '@/lib/permissions'

// Un conjunto de permisos REEMPLAZA al rol, así que no recibe `orders:read-all` por los defaults. La migración se lo agrega a
// todo conjunto que hoy conceda `orders:read` o `payments:read` (por sí, por dependencia o por comodín). Esta prueba ata la lista escrita en el
// SQL al evaluador real: si mañana un permiso nuevo implica `orders:read`, truena hasta que la migración lo traiga.
const SQL = path.join(__dirname, '../../../prisma/migrations/20261130200000_orders_read_all_en_conjuntos/migration.sql')

function listaDelSql(): string[] {
  const sql = readFileSync(SQL, 'utf8')
  const tramo = sql.split('-- <CONCEDEN_ORDERS_READ>')[1]?.split('-- </CONCEDEN_ORDERS_READ>')[0] ?? ''
  return [...tramo.matchAll(/'([^']+)'/g)].map(m => m[1]).sort()
}

function concedenHoy(): string[] {
  const universo = new Set<string>(['*:*', '*:read'])
  for (const [recurso, lista] of Object.entries(INDIVIDUAL_PERMISSIONS_BY_RESOURCE)) {
    universo.add(`${recurso}:*`)
    for (const p of lista) universo.add(p)
  }
  // Las dos puertas de las listas que recorta el permiso: `orders:read` (cuentas) y `payments:read` (cobros de la TPV).
  return [...universo]
    .filter(p => evaluatePermissionList([p], 'orders:read') || evaluatePermissionList([p], 'payments:read'))
    .sort()
}

describe('migración: los conjuntos de permisos que hoy leen cuentas conservan el historial de todo el equipo', () => {
  it('la lista del SQL es exactamente la que concede orders:read o payments:read según el evaluador', () => {
    expect(listaDelSql()).toEqual(concedenHoy())
  })

  it('incluye los comodines que el evaluador acepta (*:read no concede orders:read-all por sí solo)', () => {
    expect(concedenHoy()).toEqual(expect.arrayContaining(['*:read', 'payments:create', 'orders:create']))
    expect(evaluatePermissionList(['*:read'], 'orders:read-all')).toBe(false)
  })
})
