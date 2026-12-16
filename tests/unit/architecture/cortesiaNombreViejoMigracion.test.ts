import { readFileSync } from 'fs'
import { join } from 'path'

/**
 * Permisos 4d (Codex 4d código r3 #3): lo guardado con sólo `tpv-orders:comp` recibe `orders:comp`, que es el que hoy concede la
 * cortesía (regla 5: un renombre va con su migración). Se probó contra una copia de la base dentro de una transacción deshecha.
 */
const SQL = readFileSync(
  join(__dirname, '../../../prisma/migrations/20261215190000_cortesia_con_el_nombre_de_su_ruta/migration.sql'),
  'utf8',
)

describe('migración: la cortesía guardada con el nombre viejo recibe el que concede', () => {
  it.each([
    ['PermissionSet', 'permissions'],
    ['VenueRolePermission', 'exactPermissions'],
  ])('%s.%s: agrega orders:comp sólo donde está el viejo y falta el nuevo (idempotente)', (tabla, columna) => {
    const c = columna === 'permissions' ? 'permissions' : `"${columna}"`
    expect(SQL).toContain(
      `UPDATE "${tabla}"\nSET ${columna === 'permissions' ? 'permissions' : `"${columna}"`} = array_append(${c}, 'orders:comp')`,
    )
    expect(SQL).toContain(`WHERE 'tpv-orders:comp' = ANY(${c}) AND NOT ('orders:comp' = ANY(${c}));`)
  })

  it('no quita el nombre viejo ni toca otra cosa', () => {
    expect(SQL).not.toMatch(/array_remove|DELETE|DROP|ALTER/i)
  })
})
