import { type Prisma, StaffRole } from '@prisma/client'
import {
  DEFAULT_PERMISSIONS,
  PERMISSION_DEPENDENCIES,
  evaluatePermissionList,
  getAllIndividualPermissions,
  getAllValidPermissions,
  getEffectiveRolePermissions,
  hasPermission,
  permissionListGrants,
} from './permissions'

/**
 * 🔴 EL LECTOR ÚNICO de `VenueRolePermission` («Permisos como Square», tarjeta hz:e255fb63:D3).
 *
 * Una fila tiene dos modos y evaluarla con la regla equivocada concede de más:
 * - **heredada** (`exactSince` nulo; todas las filas anteriores): `getEffectiveRolePermissions(rol, líneas, negadas)`, idéntico
 *   a como se evaluaba antes, lector por lector;
 * - **lista exacta** (`exactSince` con fecha; la escribe sólo el editor de «Roles y permisos»): `exactPermissions` TAL CUAL. Se
 *   concede lo que la lista concede con la regla de comodines (`permissionListGrants`), SIN dependencias, SIN negaciones y SIN
 *   lo que la fábrica agregue después: un permiso nuevo empieza apagado (salvo «Todos» y los comodines que lo cubran); si a
 *   algunos puestos se les debe dar, lo decide una migración de datos.
 *
 * Quien lea la tabla lo hace con `SELECT_FILA_DE_ROL` y evalúa con `efectivosDeFila`/`filaConcede`. `FilaDeRol` exige las cuatro
 * columnas: TypeScript no deja pasar una fila leída a medias. `tests/unit/architecture/lectorUnicoDeRoles.test.ts` falla si
 * alguien lee la tabla o sus columnas por fuera.
 */
export const SELECT_FILA_DE_ROL = { permissions: true, deniedPermissions: true, exactPermissions: true, exactSince: true } as const

export interface FilaDeRol {
  permissions: string[]
  deniedPermissions: string[]
  exactPermissions: string[]
  exactSince: Date | null
}

/**
 * Fase 1 (sólo lectura) = `false`: el SERVIDOR lee listas exactas pero rechaza `cambios`. La fase 1b lo prende cuando esta
 * versión ya está en producción, para que una reversión del SERVIDOR siempre caiga en una versión que las lee.
 */
export const ESCRITURA_DE_LISTA_EXACTA = false

export function esListaExacta(fila: FilaDeRol | null | undefined): boolean {
  return fila?.exactSince != null
}

/**
 * Una lista exacta VACÍA no puede viajar como `[]`: el POS (ANDROID/WINDOWS, `RoleManager.kt:412`) e iOS leen `[]` como «el
 * servidor no mandó permisos» y caen a su lista por rol. Este valor no lo concede ningún candado.
 */
export const SIN_PERMISOS = 'sin-permisos:ninguno'

/**
 * Permisos que alguna ruta exige y que no están en el catálogo, la fábrica ni las dependencias: sólo llegan por un comodín
 * (`orders:*`, `*:*`). Al abrir un comodín para quitarle una pieza hay que conocerlos o se perderían con ella (A-2: el ADMIN
 * perdía `orders:delete`). `tests/unit/architecture/lectorUnicoDeRoles.test.ts` falla si una ruta exige uno que no se conozca.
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
  // Los pide una ruta y sólo llegan por fábrica, dependencia o comodín (Codex v6-r2 #12).
  'venues:manage',
  'attendance:org-manage',
  'features:write',
  // Nombres que el código usa como permiso (constantes, mapeos viejos) aunque no estén en el catálogo.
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

export const esComodin = (p: string): boolean => p.split(':').includes('*')

let universo: string[] | null = null
/** Todo permiso CONCRETO conocido: catálogo, fábrica, dependencias y lo de fuera del catálogo. */
export function permisosConocidos(): string[] {
  universo ??= [
    ...new Set([
      ...getAllIndividualPermissions(),
      ...getAllValidPermissions(),
      ...PERMISOS_FUERA_DEL_CATALOGO,
      ...Object.values(DEFAULT_PERMISSIONS).flat(),
      ...Object.entries(PERMISSION_DEPENDENCIES).flatMap(([k, v]) => [k, ...v]),
    ]),
  ].filter(p => !esComodin(p))
  return universo
}

export function esPermisoConocido(p: string): boolean {
  return permisosConocidos().includes(p)
}

/** Lo que el rol puede hacer con esta fila (o sin fila). La ÚNICA manera de evaluar una fila de la tabla. */
export function efectivosDeFila(role: StaffRole, fila: FilaDeRol | null | undefined): string[] {
  if (role === StaffRole.SUPERADMIN || !fila || !esListaExacta(fila)) {
    return getEffectiveRolePermissions(role, fila?.permissions ?? null, fila?.deniedPermissions ?? null)
  }
  if (fila.exactPermissions.includes('*:*')) return ['*:*'] // «Todos los permisos»: también lo que nazca después, a propósito
  return fila.exactPermissions.length > 0 ? [...fila.exactPermissions] : [SIN_PERMISOS]
}

/**
 * EL candado de un puesto en un negocio: lo toman TODOS los que escriben su fila (editor nuevo, panel viejo, «Restablecer»,
 * scripts), dentro de su transacción y ANTES de leer la fila, así el modo (heredada o lista exacta) y la versión que se leen
 * son los que se escriben. `pg_advisory_xact_lock` (no usamos Redis); se suelta solo al terminar la transacción.
 */
export async function candadoDelPuesto(tx: Prisma.TransactionClient, venueId: string, role: StaffRole): Promise<void> {
  await candadosDePuestos(tx, [venueId], role)
}

/** Los candados de varios puestos en UNA consulta y en orden estable (para no trabarse con otro escritor ni con el reloj). */
export async function candadosDePuestos(tx: Prisma.TransactionClient, venueIds: readonly string[], role: StaffRole): Promise<void> {
  const llaves = [...new Set(venueIds)].sort().map(v => `puesto:${v}:${role}`)
  if (llaves.length === 0) return
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(llave)) FROM unnest(${llaves}::text[]) AS llave ORDER BY llave`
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
 * Lo que la SESIÓN del panel (`auth.service`, `auth.dashboard.controller`) dice que el rol puede. En una fila heredada esas dos
 * lecturas siempre ignoraron las negaciones (deuda anotada el 1-dic): se conserva para que publicar no le cambie la sesión a
 * nadie (Codex v4-r1 #1). Una lista exacta se lee como es.
 */
export function efectivosDeFilaParaLaSesionDelPanel(role: StaffRole, fila: FilaDeRol | null | undefined): string[] {
  if (esListaExacta(fila)) return efectivosDeFila(role, fila)
  return getEffectiveRolePermissions(role, fila?.permissions ?? null)
}

/**
 * Cada comodín (`*:*`, `recurso:*`, `*:acción`) abierto en los permisos CONCRETOS conocidos que cubre; los concretos y
 * `SIN_PERMISOS` pasan igual. Ordenado y sin repetidos. Para quien necesita nombres literales (la TPV, las casillas del editor).
 */
export function abrirComodines(lista: string[]): string[] {
  const comodines = lista.filter(esComodin)
  return [...new Set([...lista.filter(p => !esComodin(p)), ...permisosConocidos().filter(p => permissionListGrants(comodines, p))])].sort()
}

/** La fila como quedaría escrita en lista exacta (para medir una conversión antes de escribirla). */
export function filaComoListaExacta(fila: FilaDeRol, lista: string[]): FilaDeRol {
  return { ...fila, exactPermissions: lista, exactSince: new Date() }
}

/**
 * La regla de la ruta del catálogo de sucursal (`catalogOverrideRead.service.ts`) para quien NO tiene Conjunto de Permisos.
 * - Una fila guardada manda aunque esté vacía; una HEREDADA además debe nombrar el permiso en sus líneas (sin la fábrica) y
 *   respetar lo QUITADO, como `checkPermission`. Una lista exacta YA es la lista completa.
 * - Sin fila, SUPERADMIN no entra: esta ruta nunca hereda su comodín de plataforma.
 */
export function filaConcedeElCatalogoDeSucursal(role: StaffRole, fila: FilaDeRol | null | undefined, permiso: string): boolean {
  if (!fila) return role !== StaffRole.SUPERADMIN && filaConcede(role, null, permiso)
  return (esListaExacta(fila) || evaluatePermissionList(fila.permissions, permiso)) && filaConcede(role, fila, permiso)
}
