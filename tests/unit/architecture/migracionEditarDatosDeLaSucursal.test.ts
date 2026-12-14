/**
 * hz:a3cf9914:D31 (Codex r1 #7): la migración `20261214120000_permiso_editar_datos_de_la_sucursal` le da «Editar datos de la sucursal»
 * a toda lista que HOY guarda los datos (le concede `venues:manage`). Qué lo concede no se adivina: se mide con el evaluador real, por
 * tipo de lista, y la migración debe nombrar exactamente esos permisos (más los que ya cubren el nuevo y por eso se excluyen).
 * Si alguien agrega un alias o un comodín que conceda `venues:manage`, esta prueba falla hasta que la migración (o una nueva) lo cubra.
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import { StaffRole } from '@prisma/client'
import { evaluatePermissionList } from '@/lib/permissions'
import { filaConcede, permisosConocidos } from '@/lib/permisosDelRol'

const SQL = readFileSync(
  join(__dirname, '../../../prisma/migrations/20261214120000_permiso_editar_datos_de_la_sucursal/migration.sql'),
  'utf8',
)
const COMODINES = ['*:*', '*:manage', 'venues:*', 'billing:*', '*:update', '*:read']
const candidatos = [...new Set([...permisosConocidos(), ...COMODINES])]
const exacta = (lista: string[]) => ({ permissions: [], deniedPermissions: [], exactPermissions: lista, exactSince: new Date() })
const heredada = (lista: string[]) => ({ permissions: lista, deniedPermissions: [], exactPermissions: [], exactSince: null })
const cubre = (p: string) => ['venues:edit-info', 'venues:*', '*:*'].includes(p)

/** Los `ARRAY[...]` de disparo de cada UPDATE, en orden: heredada, exacta, conjunto. */
const disparos = [...SQL.matchAll(/&& ARRAY\[([^\]]+)\]::TEXT\[\]\n/g)].map(m => m[1].split(',').map(x => x.trim().replace(/'/g, '')))

describe('migración «Editar datos de la sucursal»: a quién se lo da', () => {
  it('tiene tres disparos (heredada, exacta, conjunto)', () => {
    expect(disparos).toHaveLength(3)
  })

  it.each([
    ['heredada', 0, (p: string) => filaConcede(StaffRole.MANAGER, heredada([p]) as any, 'venues:manage')],
    ['exacta', 1, (p: string) => filaConcede(StaffRole.MANAGER, exacta([p]) as any, 'venues:manage')],
    ['conjunto', 2, (p: string) => evaluatePermissionList([p], 'venues:manage')],
  ])('%s: el disparo es exactamente lo que concede venues:manage sin cubrir ya el permiso nuevo', (_tipo, i, concede) => {
    const esperado = candidatos.filter(p => concede(p) && !cubre(p)).sort()
    expect([...disparos[i as number]].sort()).toEqual(esperado)
  })

  it('🔴 una lista exacta lo recibe sólo si ya lee la sucursal (Codex r2 #3): el disparo de lectura es lo que concede venues:read', () => {
    const lectura = [...SQL.matchAll(/AND \("exactPermissions" && ARRAY\[([^\]]+)\]::TEXT\[\]\)/g)].map(m =>
      m[1].split(',').map(x => x.trim().replace(/'/g, '')),
    )
    expect(lectura).toHaveLength(1)
    const concedenLectura = candidatos
      .filter(p => filaConcede(StaffRole.MANAGER, exacta([p]) as any, 'venues:read') && !['venues:*', '*:*'].includes(p))
      .sort()
    expect([...lectura[0]].sort()).toEqual(concedenLectura)
  })

  it('lo que ya cubre el permiso nuevo de verdad lo cubre', () => {
    for (const p of ['venues:edit-info', 'venues:*', '*:*']) {
      expect(filaConcede(StaffRole.MANAGER, exacta([p]) as any, 'venues:edit-info')).toBe(true)
      expect(evaluatePermissionList([p], 'venues:edit-info')).toBe(true)
    }
  })

  it('🔴 un conjunto con «Editar datos de la sucursal» también lee la sucursal (la pantalla no da 403) (Codex r1 #8)', () => {
    expect(evaluatePermissionList(['venues:edit-info'], 'venues:read')).toBe(true)
  })
})
