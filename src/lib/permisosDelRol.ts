import { type Prisma, StaffRole } from '@prisma/client'
import {
  DEFAULT_PERMISSIONS,
  PERMISSION_DEPENDENCIES,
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
 * - **heredada** (`exactCatalogVersion` nulo; todas las filas anteriores): `getEffectiveRolePermissions(rol, líneas, negadas)`, idéntico
 *   a como se evaluaba antes, lector por lector;
 * - **lista exacta** (`exactCatalogVersion` con número; la escribe sólo el editor de «Roles y permisos»): `exactPermissions` TAL CUAL. Se
 *   concede lo que la lista concede con la regla de comodines (`permissionListGrants`), SIN dependencias, SIN negaciones y SIN
 *   lo que la fábrica agregue después: un permiso nuevo le llega a una lista exacta sólo por una migración que lo decide.
 *
 * Quien lea la tabla lo hace con `SELECT_FILA_DE_ROL` y evalúa con `efectivosDeFila`/`filaConcede`. `FilaDeRol` exige las cuatro
 * columnas: TypeScript no deja pasar una fila leída a medias. `tests/unit/architecture/lectorUnicoDeRoles.test.ts` falla si
 * alguien lee la tabla o sus columnas por fuera.
 */
export const SELECT_FILA_DE_ROL = { permissions: true, deniedPermissions: true, exactPermissions: true, exactCatalogVersion: true } as const

export interface FilaDeRol {
  permissions: string[]
  deniedPermissions: string[]
  exactPermissions: string[]
  exactCatalogVersion: number | null
}

/**
 * Fase 1 (sólo lectura) = `false`: el SERVIDOR lee listas exactas pero rechaza `cambios`. La fase 1b lo prende cuando esta
 * versión ya está en producción, para que una reversión del SERVIDOR siempre caiga en una versión que las lee.
 */
export const ESCRITURA_DE_LISTA_EXACTA = false

export function esListaExacta(fila: FilaDeRol | null | undefined): boolean {
  return fila?.exactCatalogVersion != null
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

/**
 * La versión del catálogo de permisos. Cada lista exacta guarda la versión que el editor ENSEÑÓ al guardarla
 * (`exactCatalogVersion`): lo que cambió después en el catálogo le llega sólo por `CAMBIOS_DEL_CATALOGO`.
 *
 * 🔴 Agregar (o renombrar) un permiso = subir esta versión, poner su entrada en `CAMBIOS_DEL_CATALOGO` (aunque sea `'nadie'`) y
 * actualizar `tests/unit/architecture/permisosConocidos.json`. Lo exige `tests/unit/architecture/catalogoDePermisos.test.ts`.
 */
export const VERSION_DEL_CATALOGO = 1

export interface CambioDelCatalogo {
  /** La versión del catálogo en la que nació (o se renombró) el permiso. */
  version: number
  permiso: string
  /**
   * A qué listas exactas guardadas ANTES de esta versión se les da: `'nadie'`, o una regla sobre la lista guardada (p. ej. un
   * renombre: «a quien tenía el nombre viejo»; un permiso que se parte: «a quien tenía el permiso del que salió»).
   */
  seDaA: 'nadie' | ((lista: ReadonlySet<string>) => boolean)
  porque: string
}

/** Los permisos que nacieron después de la versión 1 y a quién le llegan (por orden de versión). */
export const CAMBIOS_DEL_CATALOGO: readonly CambioDelCatalogo[] = []

/** Lo que el rol puede hacer con esta fila (o sin fila). La ÚNICA manera de evaluar una fila de la tabla. */
export function efectivosDeFila(role: StaffRole, fila: FilaDeRol | null | undefined): string[] {
  if (role === StaffRole.SUPERADMIN || !fila || !esListaExacta(fila)) {
    return getEffectiveRolePermissions(role, fila?.permissions ?? null, fila?.deniedPermissions ?? null)
  }
  if (fila.exactPermissions.includes('*:*')) return ['*:*'] // «Todos los permisos»: también lo que nazca después, a propósito
  const lista = conLosCambiosDelCatalogo(fila.exactPermissions, fila.exactCatalogVersion ?? 0)
  return lista.length > 0 ? lista : [SIN_PERMISOS]
}

/** La lista guardada en la versión `version`, más lo que `cambios` le da de las versiones posteriores. */
export function conLosCambiosDelCatalogo(
  guardada: readonly string[],
  version: number,
  cambios: readonly CambioDelCatalogo[] = CAMBIOS_DEL_CATALOGO,
): string[] {
  const vista = new Set(guardada)
  const lista = new Set(guardada)
  for (const c of cambios) if (c.version > version && c.seDaA !== 'nadie' && c.seDaA(vista)) lista.add(c.permiso)
  return [...lista]
}

/**
 * EL candado de un puesto en un negocio: lo toman TODOS los que escriben su fila (editor nuevo, panel viejo, «Restablecer»,
 * scripts), dentro de su transacción y ANTES de leer la fila, así el modo (heredada o lista exacta) y la versión que se leen
 * son los que se escriben. `pg_advisory_xact_lock` (no usamos Redis); se suelta solo al terminar la transacción.
 */
export async function candadoDelPuesto(tx: Prisma.TransactionClient, venueId: string, role: StaffRole): Promise<void> {
  const llave = `puesto:${venueId}:${role}`
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${llave}))`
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
