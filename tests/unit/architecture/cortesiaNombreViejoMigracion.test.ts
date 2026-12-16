import { readFileSync } from 'fs'
import { join } from 'path'

/**
 * Permisos 4d-1, opción 3 (founder, 15-dic; hz:a3cf9914:D28): la cortesía se guarda con UN solo nombre, el de su ruta.
 * La migración cambia una vez lo guardado (`tpv-orders:comp` → `orders:comp`, sin repetir) y la base prohíbe guardar el viejo.
 * La conversión y el candado se prueban contra Postgres en `tests/integration/permisos/cortesiaUnSoloNombre.migracion.integration.test.ts`.
 */
const SQL = readFileSync(join(__dirname, '../../../prisma/migrations/20261216100000_cortesia_un_solo_nombre/migration.sql'), 'utf8')

describe('migración: la cortesía se guarda con un solo nombre', () => {
  it.each([
    ['PermissionSet', 'permissions'],
    ['VenueRolePermission', '"exactPermissions"'],
  ])('%s: cambia el viejo por el nuevo sólo donde está el viejo, y avanza la fecha (un editor abierto antes recarga)', (tabla, c) => {
    expect(SQL).toContain(`UPDATE "${tabla}"`)
    expect(SQL).toContain(
      `SET ${c} = array_remove(CASE WHEN 'orders:comp' = ANY(${c}) THEN ${c} ELSE array_append(${c}, 'orders:comp') END, 'tpv-orders:comp'),`,
    )
    expect(SQL).toContain(`WHERE 'tpv-orders:comp' = ANY(${c});`)
  })

  it.each([
    ['PermissionSet', 'permissions'],
    ['VenueRolePermission', '"exactPermissions"'],
  ])('%s: la base ya no deja guardar el nombre viejo', (tabla, c) => {
    expect(SQL).toContain(
      `ALTER TABLE "${tabla}" ADD CONSTRAINT "${tabla}_cortesia_un_solo_nombre" CHECK (NOT ('tpv-orders:comp' = ANY(${c})));`,
    )
  })

  it('no borra filas ni toca otra cosa', () => {
    expect(SQL).not.toMatch(/DELETE|DROP|TRUNCATE/i)
  })
})
