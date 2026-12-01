import { createHash } from 'node:crypto'
import { StaffRole } from '@prisma/client'
import {
  DEFAULT_PERMISSIONS,
  PERMISSION_DEPENDENCIES,
  expandWildcards,
  getAllIndividualPermissions,
  getAllValidPermissions,
  getEffectiveRolePermissions,
  hasPermission,
  permissionListGrants,
  resolvePermissions,
} from './permissions'

/**
 * 🔴 EL LECTOR ÚNICO de `VenueRolePermission` (tarjeta hz:e255fb63:D3).
 *
 * Una fila tiene dos modos y evaluarla con la regla equivocada concede de más:
 * - **heredado** (sin sello, o con un sello que ya no cuadra; todas las filas anteriores): `getEffectiveRolePermissions(rol,
 *   líneas, negadas)`, idéntico a como se evaluaba antes;
 * - **lista exacta** (`exactListSeal` cuadra con `permissions` + `deniedPermissions`; la escribe sólo el editor de «Roles y
 *   permisos»): `permissions` TAL CUAL, sin dependencias ni negaciones, más lo que la fábrica del rol agregue y no esté en
 *   `decidedPermissions`. Si una versión anterior del servidor o un script reescribe la fila, el sello deja de cuadrar y la
 *   fila se lee como la escribió quien no conoce la lista exacta (Codex v4-r3 #1).
 *
 * Quien lea la tabla lo hace con `SELECT_FILA_DE_ROL` y evalúa con `efectivosDeFila`/`filaConcede`. `FilaDeRol` exige las
 * cuatro columnas, así TypeScript no deja pasar una fila leída a medias, y `tests/unit/architecture/lectorUnicoDeRoles.test.ts`
 * falla si alguien lee la tabla o sus arreglos por fuera.
 */
export const SELECT_FILA_DE_ROL = { permissions: true, deniedPermissions: true, exactListSeal: true, decidedPermissions: true } as const

export interface FilaDeRol {
  permissions: string[]
  deniedPermissions: string[]
  exactListSeal: string | null
  decidedPermissions: string[]
}

/** El sello de una lista exacta: lo que el editor escribió. Si alguien más reescribe las líneas o las negaciones, no cuadra. */
export function selloDeLista(permissions: readonly string[], deniedPermissions: readonly string[]): string {
  const texto = JSON.stringify([[...permissions].sort(), [...deniedPermissions].sort()])
  return 'v1:' + createHash('sha256').update(texto).digest('hex').slice(0, 32)
}

const sellosRevisados = new WeakMap<FilaDeRol, boolean>()
export function esListaExacta(fila: FilaDeRol | null | undefined): boolean {
  if (!fila?.exactListSeal) return false
  let cuadra = sellosRevisados.get(fila)
  if (cuadra === undefined) {
    cuadra = fila.exactListSeal === selloDeLista(fila.permissions, fila.deniedPermissions)
    sellosRevisados.set(fila, cuadra)
  }
  return cuadra
}

/**
 * Una lista exacta VACÍA no puede viajar como `[]`: las apps viejas leen `[]` como «el servidor no mandó permisos» y caen a
 * su lista por rol (Codex v4-r1 #9). Este valor no lo concede ningún candado.
 */
export const SIN_PERMISOS = 'sin-permisos:ninguno'

/**
 * Permisos que alguna ruta exige y que no están en el catálogo, la fábrica ni las dependencias: sólo llegan por un comodín
 * (`orders:*`, `*:*`). Al abrir un comodín para quitarle una pieza hay que conocerlos o se perderían con ella
 * (Codex v4-r1 #3). `tests/unit/architecture/lectorUnicoDeRoles.test.ts` falla si una ruta exige uno que no esté aquí.
 */
export const PERMISOS_FUERA_DEL_CATALOGO = [
  'system:manage',
  'system:config',
  'system:test',
  'mcp:write',
  'reviews:delete',
  'orders:delete',
  'payments:delete',
  'payments:update',
  'settlements:write',
  'tpv-commands:write',
  'tpv-commands:bulk',
  'tpv-commands:read',
  'tpv-commands:schedule',
  'tpv-commands:geofence',
  'delivery-channels:connect',
  // Nombres que el código usa como permiso (constantes, mapeos viejos) aunque no estén en el catálogo (Codex v4-r2 #2).
  'financialConnections:manage',
  'analytics:write',
  'commissions:write',
  'coupons:write',
  'customers:write',
  'discounts:write',
  'inventory:write',
  'menu:write',
  'orders:write',
  'payments:write',
  'reservations:write',
  'reviews:write',
  'shifts:manage',
  'shifts:write',
  'teams:write',
  'tpv:write',
] as const

const fabricas = new Map<StaffRole, string[]>()
/** La fábrica del rol, con dependencias y comodines abiertos al catálogo de hoy. */
export function fabricaAbierta(role: StaffRole): string[] {
  let f = fabricas.get(role)
  if (!f) {
    // Abierta del todo contra TODO lo conocido (no sólo el catálogo de casillas): así un comodín que la fábrica agregue
    // mañana trae también lo que sólo él da (`orders:delete`) y no revive una pieza que el dueño ya quitó (Codex v4-r3 #3,
    // v4-r4 #6).
    f = [
      ...new Set(
        Array.from(resolvePermissions(DEFAULT_PERMISSIONS[role] ?? [])).flatMap(p =>
          esComodin(p) ? individualesConocidos().filter(q => permissionListGrants([p], q)) : [p],
        ),
      ),
    ]
    fabricas.set(role, f)
  }
  return f
}

/** Lo que el rol puede hacer con esta fila (o sin fila). La ÚNICA manera de evaluar una fila de la tabla. */
export function efectivosDeFila(role: StaffRole, fila: FilaDeRol | null | undefined): string[] {
  if (role === StaffRole.SUPERADMIN || !fila || !esListaExacta(fila)) {
    return getEffectiveRolePermissions(role, fila?.permissions ?? null, fila?.deniedPermissions ?? null)
  }
  // `deniedPermissions` es la sombra para una versión anterior: aquí no se lee (una negación nueva escrita por otro rompe
  // el sello y la fila se lee como heredada).
  const decididos = new Set(fila.decidedPermissions)
  const lista = new Set([...fila.permissions, ...fabricaAbierta(role).filter(p => !decididos.has(p))])
  return lista.size > 0 ? [...lista] : [SIN_PERMISOS]
}

export function filaConcede(role: StaffRole, fila: FilaDeRol | null | undefined, permiso: string): boolean {
  return permissionListGrants(efectivosDeFila(role, fila), permiso)
}

/**
 * Para el PIN de autorización puntual (`permission-override.mobile.service.ts`, Codex B3b código r2 N1): en una fila HEREDADA,
 * aplicar las negaciones re-resuelve dependencias y podía HABILITAR un permiso que sin ellas se rechazaba; el PIN exige las
 * dos lecturas. Una lista exacta no tiene ese efecto: es lo que es.
 */
export function filaConcedeSinQueQuitarConceda(role: StaffRole, fila: FilaDeRol | null | undefined, permiso: string): boolean {
  if (!fila || esListaExacta(fila)) return filaConcede(role, fila, permiso)
  return hasPermission(role, fila.permissions, permiso) && hasPermission(role, fila.permissions, permiso, fila.deniedPermissions)
}

/**
 * Lo que la SESIÓN del panel (`auth.service`, `auth.dashboard.controller`) dice que el rol puede. En una fila heredada esas
 * dos lecturas siempre ignoraron las negaciones (deuda anotada el 1-dic): se conserva para que publicar no le cambie la
 * sesión a nadie (Codex v4-r1 #1). Una lista exacta se lee como es.
 */
export function efectivosDeFilaParaLaSesionDelPanel(role: StaffRole, fila: FilaDeRol | null | undefined): string[] {
  if (esListaExacta(fila)) return efectivosDeFila(role, fila)
  return getEffectiveRolePermissions(role, fila?.permissions ?? null)
}

const esComodin = (p: string) => p.split(':').includes('*')

/**
 * Quita `quitar` de una lista que puede traer comodines. Un comodín que seguía dando una pieza se abre:
 * - `*:*` → `recurso:*` de cada recurso conocido menos el de la pieza (lo futuro de esos recursos sigue llegando), y del
 *   recurso de la pieza, lo conocido menos ella;
 * - `recurso:*` o `*:acción` → lo conocido que cubría, menos la pieza.
 */
function quitarDeLista(lista: Set<string>, quitar: string[]): void {
  const fuera = new Set(quitar)
  for (const y of quitar) {
    lista.delete(y)
    for (const t of [...lista]) {
      if (!esComodin(t) || !permissionListGrants([t], y)) continue
      lista.delete(t)
      const recursoDeY = y.split(':')[0]
      const piezas =
        t === '*:*'
          ? [
              ...recursosConocidos()
                .filter(r => r !== recursoDeY)
                .map(r => `${r}:*`),
              ...individualesConocidos().filter(q => q.split(':')[0] === recursoDeY),
            ]
          : individualesConocidos().filter(q => permissionListGrants([t], q))
      for (const q of piezas) if (!fuera.has(q)) lista.add(q)
    }
  }
}

let universo: string[] | null = null
/** Todo permiso conocido: en esto se abre un comodín al quitarle una pieza. */
function permisosConocidos(): string[] {
  universo ??= [...new Set([...getAllIndividualPermissions(), ...getAllValidPermissions(), ...PERMISOS_FUERA_DEL_CATALOGO])]
  return universo
}
const individualesConocidos = () => permisosConocidos().filter(p => !esComodin(p))
let recursos: string[] | null = null
function recursosConocidos(): string[] {
  recursos ??= [...new Set(permisosConocidos().map(p => p.split(':')[0]))].filter(r => r !== '*')
  return recursos
}
export function esPermisoConocido(p: string): boolean {
  return permisosConocidos().includes(p)
}

/** Lo que `permiso` necesita, en cadena (incluido él mismo). */
export function cierre(permiso: string): string[] {
  const visto = new Set([permiso])
  const porVer = [permiso]
  while (porVer.length > 0) {
    for (const d of PERMISSION_DEPENDENCIES[porVer.pop()!] ?? []) {
      if (visto.has(d)) continue
      visto.add(d)
      porVer.push(d)
    }
  }
  return [...visto]
}

export interface CambiosDeCasillas {
  /** Casillas que el admin marcó (y `*:*` si prendió «Todos los permisos»). */
  marcar: string[]
  /** Casillas que desmarcó. */
  desmarcar: string[]
}

export type ListaExacta =
  | { cambio: false }
  | { cambio: true; permissions: string[]; decidedPermissions: string[]; deniedPermissions: string[]; exactListSeal: string }
  | { cambio: false; incluidos: { permiso: string; incluidoEn: string }[] }

/**
 * La lista exacta que deja el editor: lo efectivo de hoy con SÓLO los cambios de casillas.
 * - marcar X marca también lo que X necesita, en cadena (se ve marcado al reabrir: regla del 18-ago);
 * - desmarcar Y quita Y; si un comodín (`orders:*`, `*:export`, `*:*`) lo seguía dando, se abre en lo conocido menos Y;
 * - si una casilla que sigue marcada necesita Y, no se guarda: `incluidos` dice cuál (dos que se necesitan entre sí se
 *   quitan juntas);
 * - `decidedPermissions` = lo decidido antes + la fábrica de hoy + lo quitado (también las negaciones de una fila heredada),
 *   para que algo quitado no vuelva cuando la fábrica cambie (Codex v4-r1 #7);
 * - `deniedPermissions` = SOMBRA para una versión anterior del servidor, que no conoce la lista exacta: lo que la regla
 *   heredada le daría de más al rol con estas líneas (Codex v4-r1 #10). La lista exacta no la lee.
 */
export function listaExacta(role: StaffRole, fila: FilaDeRol | null | undefined, cambios: CambiosDeCasillas): ListaExacta {
  const { marcar } = cambios
  const antes = efectivosDeFila(role, fila).filter(p => p !== SIN_PERMISOS)
  // Dos nombres que se necesitan entre sí son la misma casilla (`features:update` ↔ `features:write`): se quitan juntos,
  // aunque el editor enseñe sólo uno (Codex v4-r3 #4).
  const desmarcar = [
    ...new Set(
      cambios.desmarcar.flatMap(y => [
        y,
        ...(PERMISSION_DEPENDENCIES[y] ?? []).filter(q => q !== y && (PERMISSION_DEPENDENCIES[q] ?? []).includes(y)),
      ]),
    ),
  ]
  const S = new Set(antes)
  // Apagar «Todos los permisos» quita el comodín ANTES de marcar: lo que el editor deja marcado se escribe pieza por pieza.
  if (desmarcar.includes('*:*')) S.delete('*:*')
  for (const x of marcar) {
    for (const p of x === '*:*' ? [x] : cierre(x)) if (!permissionListGrants(S, p)) S.add(p)
  }
  quitarDeLista(S, desmarcar)

  const incluidos = desmarcar.flatMap(y => {
    const en = Object.keys(PERMISSION_DEPENDENCIES).find(
      x => x !== y && PERMISSION_DEPENDENCIES[x].includes(y) && permissionListGrants(S, x),
    )
    return en ? [{ permiso: y, incluidoEn: en }] : []
  })
  if (incluidos.length > 0) return { cambio: false, incluidos }

  // Si nada cambió no se escribe (tampoco se convierte una fila heredada: seguiría igual).
  if (S.size === antes.length && antes.every(p => S.has(p))) return { cambio: false }

  const permissions = [...S]
  const decididosAntes = esListaExacta(fila) ? fila!.decidedPermissions : (fila?.deniedPermissions ?? [])
  const decidedPermissions = [...new Set([...decididosAntes, ...fabricaAbierta(role), ...desmarcar])]
  const heredadaDaria = resolvePermissions([...(DEFAULT_PERMISSIONS[role] ?? []), ...permissions])
  const deniedPermissions = permisosConocidos().filter(
    p => !esComodin(p) && permissionListGrants(heredadaDaria, p) && !permissionListGrants(permissions, p),
  )
  return { cambio: true, permissions, decidedPermissions, deniedPermissions, exactListSeal: selloDeLista(permissions, deniedPermissions) }
}
