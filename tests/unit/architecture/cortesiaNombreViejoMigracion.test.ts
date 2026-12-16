import { readFileSync } from 'fs'
import { join } from 'path'

/**
 * Permisos 4d-1, opción 3 (founder, 15-dic; hz:a3cf9914:D28): la cortesía tiene un solo nombre, el de su ruta. La migración sólo
 * le da `orders:comp` a quien guardó el nombre viejo sin el nuevo (regla 5). A propósito NO borra el viejo ni pone candado: el
 * servidor anterior, que sigue contestando a las terminales mientras se publica, lo manda guardado (Codex 4d código r4 #2). Se
 * prueba contra Postgres en `tests/integration/permisos/cortesiaUnSoloNombre.migracion.integration.test.ts`.
 */
const SQL = readFileSync(
  join(__dirname, '../../../prisma/migrations/20261216100000_cortesia_da_el_nombre_de_su_ruta/migration.sql'),
  'utf8',
)

describe('migración: quien tenía la cortesía con el nombre viejo recibe el de su ruta', () => {
  it.each([
    ['PermissionSet', 'permissions'],
    ['VenueRolePermission', '"exactPermissions"'],
  ])('%s: agrega el nombre nuevo sólo donde está el viejo sin el nuevo, y avanza la fecha', (tabla, c) => {
    expect(SQL).toContain(`UPDATE "${tabla}"\nSET ${c} = array_append(${c}, 'orders:comp'),`)
    expect(SQL).toContain(`WHERE 'tpv-orders:comp' = ANY(${c})\n  AND NOT ('orders:comp' = ANY(${c}));`)
  })

  it('no le quita nada a nadie ni pone candado mientras corre el servidor anterior', () => {
    const sinComentarios = SQL.replace(/--.*$/gm, '')
    expect(sinComentarios).not.toMatch(/DELETE|DROP|TRUNCATE|array_remove|CONSTRAINT|LOCK/i)
  })
})
