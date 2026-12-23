import { type Prisma, type PrismaClient, StaffRole } from '@prisma/client'
import { loQueNecesita, losQueLoNecesitan } from './dependenciasDelEditor'
import {
  DEFAULT_PERMISSIONS,
  PERMISSION_DEPENDENCIES,
  concedeConDependencias,
  expandWildcards,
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
 * ¿Ya se guarda la lista exacta desde el editor (`cambios`)? Sí desde que el script de la fase 3 convirtió todos los puestos y
 * puso `PlatformSettings.listasExactasDesde` (marca de un solo sentido: sólo la escriben ese script y, donde faltaba, la migración
 * de la fase 3c, que valida que no queda ninguna heredada). Se lee en CADA guardado, dentro de la transacción del escritor y
 * DESPUÉS de `candadoDelPuesto`: así espera al paso del script y lee la marca ya confirmada.
 */
export async function escrituraAbierta(tx: Prisma.TransactionClient): Promise<boolean> {
  const fila = await tx.platformSettings.findUnique({ where: { id: 'default' }, select: { listasExactasDesde: true } })
  return fila?.listasExactasDesde != null
}

export function esListaExacta(fila: FilaDeRol | null | undefined): boolean {
  return fila?.exactSince != null
}

/**
 * Una lista exacta VACÍA no puede viajar como `[]`: el POS (ANDROID/WINDOWS, `RoleManager.kt:412`) e iOS leen `[]` como «el
 * servidor no mandó permisos» y caen a su lista por rol. Este valor no lo concede ningún candado.
 */
export const SIN_PERMISOS = 'sin-permisos:ninguno'

/**
 * Marca fija de `/health` que sólo trae el SERVIDOR que ya sabe de listas exactas (3a). El script de la fase 3 la exige en cada
 * respuesta antes de `--aplicar` (Codex f3-código r1 #1). Aditiva: no cambia nada más de `/health`.
 */
export const MARCA_DE_SALUD = { listasExactas: 1 } as const

/**
 * Sin casilla hasta que exista la función (hz:30cef9bc:D1, 18-dic-2026): nada ejecuta las reglas de comandos programados ni de
 * geovallas y no hay pantalla. Sus rutas los siguen pidiendo; sólo llegan por comodín (`tpv:*` del ADMIN, `*:*`). No son
 * «sensibles» al guardar o restablecer un puesto: como casillas nunca lo fueron, y lo que no se ve no puede frenar al dueño.
 */
export const SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION = ['tpv:command:schedule', 'tpv:command:geofence'] as const

/**
 * Permisos que alguna ruta exige y que no están en el catálogo, la fábrica ni las dependencias: sólo llegan por un comodín
 * (`orders:*`, `*:*`). Al abrir un comodín para quitarle una pieza hay que conocerlos o se perderían con ella (A-2: el ADMIN
 * perdía `orders:delete`). `tests/unit/architecture/lectorUnicoDeRoles.test.ts` falla si una ruta exige uno que no se conozca.
 */
export const PERMISOS_FUERA_DEL_CATALOGO = [
  // La cortesía de las terminales instaladas: sigue a `orders:comp` (`conNombresViejosDeLaTerminal`, 4d). No es casilla y no se guarda.
  'tpv-orders:comp',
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
  ...SIN_CASILLA_HASTA_QUE_EXISTA_LA_FUNCION,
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

/**
 * Una lectura que espera a los guardados de los puestos que YA están escribiendo (Codex r19 #6): toma y suelta el candado compartido
 * de cada puesto en su propia transacción, antes de la foto. Así «Recargar» tras una respuesta perdida no enseña lo de antes mientras
 * ese guardado sigue en curso. No estorba a otras lecturas; sólo espera a un escritor que ya tiene el candado.
 */
export async function esperarEscritoresDePuestos(cliente: Pick<PrismaClient, '$transaction'>, venueId: string): Promise<void> {
  const llaves = Object.values(StaffRole)
    .map(r => `puesto:${venueId}:${r}`)
    .sort()
  await cliente.$transaction(
    tx => tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext(llave)) FROM unnest(${llaves}::text[]) AS llave ORDER BY llave`,
  )
}

/** Los candados de varios puestos en UNA consulta y en orden estable (para no trabarse con otro escritor ni con el reloj). */
export async function candadosDePuestos(tx: Prisma.TransactionClient, venueIds: readonly string[], role: StaffRole): Promise<void> {
  const llaves = [...new Set(venueIds)].sort().map(v => `puesto:${v}:${role}`)
  if (llaves.length === 0) return
  // Sólo choca con el EXCLUSIVE que toma el script de la migración (~1 s): un escritor nunca decide con la fila heredada y
  // escribe encima de la ya convertida. No estorba a otros escritores ni a ninguna lectura.
  await tx.$executeRaw`LOCK TABLE "VenueRolePermission" IN ROW EXCLUSIVE MODE`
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
  if (!esListaExacta(fila)) return concedeConDependencias(fila.permissions, permiso) && filaConcede(role, fila, permiso)
  return role === StaffRole.SUPERADMIN ? nombraLaCasillaDelCatalogo(fila.exactPermissions, permiso) : filaConcede(role, fila, permiso)
}

/**
 * SUPERADMIN en una lista exacta: la ruta del catálogo de sucursal le pide la casilla POR NOMBRE (o `catalog-venue:*`); su `*:*`
 * no basta, igual que nunca hereda su comodín de plataforma ahí (Task 8, punto 2). La migración usa la misma regla.
 */
export function nombraLaCasillaDelCatalogo(lista: Iterable<string>, permiso: string): boolean {
  const nombres = new Set(lista)
  return nombres.has(permiso) || nombres.has('catalog-venue:*')
}

/**
 * La lista de nombres literales que recibe la TPV (`tpv.routes.ts`) para un rol sin Conjunto de Permisos: `expandWildcards` sobre
 * lo efectivo, como siempre. En una fila de LISTA EXACTA, además, cada `*:acción` (que `expandWildcards` deja como texto que la
 * TPV no sabe leer) se abre en los nombres conocidos que cubre. Una fila heredada recibe exactamente lo de antes: publicar esto no
 * cambia nada hasta que el script convierte las filas.
 */
export function listaDeLaTpv(role: StaffRole, fila: FilaDeRol | null | undefined): string[] {
  const efectivos = efectivosDeFila(role, fila)
  return esListaExacta(fila) ? literalesDeListaExacta(efectivos) : expandWildcards(efectivos)
}

/** Una lista exacta (puesto o Conjunto de Permisos) en nombres literales para la TPV: `expandWildcards` y cada `*:acción` abierto. */
export function literalesDeListaExacta(lista: string[]): string[] {
  const deAccion = lista.filter(p => p.startsWith('*:') && p !== '*:*')
  if (deAccion.length === 0) return expandWildcards(lista)
  return [...new Set([...expandWildcards(lista).filter(p => !deAccion.includes(p)), ...abrirComodines(deAccion)])].sort()
}

/**
 * Nombres que sólo buscan las terminales ya instaladas, cada uno con el de su ruta (4d, hz:a3cf9914:D28). La TPV nueva, el POS
 * y la ruta piden el de la derecha; la TPV instalada, el de la izquierda. El de la izquierda ya no concede nada y ningún
 * escritor lo guarda (opción 3 del founder, 15-dic): `sinNombresQueNoSeGuardan` lo quita de toda lista antes de escribirla, y
 * sólo se genera en la lista que baja a la terminal, con la MISMA decisión que la ruta. Las filas que ya lo traen lo pierden al
 * guardarse; la limpieza de las demás y el candado de la base van en la fase 6 (D29), cuando ya no corra un servidor que lo
 * mande guardado a la terminal (Codex 4d código r4 #2).
 */
const NOMBRE_VIEJO_DE_LA_TERMINAL: Readonly<Record<string, string>> = { 'tpv-orders:comp': 'orders:comp' }
export const NOMBRES_QUE_NO_SE_GUARDAN: readonly string[] = Object.keys(NOMBRE_VIEJO_DE_LA_TERMINAL)

/** La lista sin los nombres que sólo genera la terminal: lo que se guarda (y con lo que se compara lo guardado). */
export const sinNombresQueNoSeGuardan = (lista: readonly string[]): string[] => lista.filter(p => !NOMBRES_QUE_NO_SE_GUARDAN.includes(p))

/** La lista que baja a la terminal: trae el nombre viejo si, y sólo si, la lista concede el de la ruta (comodines incluidos). */
export function conNombresViejosDeLaTerminal(lista: string[]): string[] {
  const sinViejos = sinNombresQueNoSeGuardan(lista)
  return [...sinViejos, ...NOMBRES_QUE_NO_SE_GUARDAN.filter(viejo => permissionListGrants(sinViejos, NOMBRE_VIEJO_DE_LA_TERMINAL[viejo]))]
}

let recursos: string[] | null = null
function recursosConocidos(): string[] {
  recursos ??= [...new Set([...getAllValidPermissions(), ...permisosConocidos()].map(p => p.split(':')[0]))].filter(r => r !== '*')
  return recursos
}

/**
 * Quita `quitar` de una lista que puede traer comodines. Un comodín que seguía dando una pieza se abre:
 * - `*:*` → `recurso:*` de cada recurso conocido menos el de la pieza (lo futuro de esos recursos sigue llegando), y del
 *   recurso de la pieza, lo conocido menos ella;
 * - `recurso:*` o `*:acción` → lo conocido que cubría, menos la pieza.
 */
export function quitarDeLista(lista: Set<string>, quitar: string[]): void {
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
              ...permisosConocidos().filter(q => q.split(':')[0] === recursoDeY),
            ]
          : permisosConocidos().filter(q => permissionListGrants([t], q))
      for (const q of piezas) if (!fuera.has(q)) lista.add(q)
    }
  }
}

/** Lo que el editor de «Roles y permisos» manda: SÓLO las casillas que el dueño tocó (nunca todas las visibles). */
export interface CambiosDeCasillas {
  marcar: string[]
  desmarcar: string[]
  /** `true` prende «Todos los permisos»; `false` lo apaga conservando todo lo demás. */
  accesoTotal?: boolean
}

const CASILLAS_DEL_CATALOGO_DE_SUCURSAL = ['catalog-venue:read', 'catalog-venue:request-override']

/**
 * La lista exacta que resulta de aplicar `cambios` sobre lo guardado (`antes`, leído bajo `candadoDelPuesto`). Reglas
 * («Guardar desde el editor nuevo», hz:e255fb63:D3):
 * - `accesoTotal: true` → `['*:*']`; `false` sobre `*:*` → todo lo conocido (también lo de fuera del catálogo), salvo las dos
 *   casillas del catálogo de sucursal en SUPERADMIN, que sólo quedan si ya estaban por nombre.
 * - marcar X → entra X y lo que necesita (`loQueNecesita`); si el editor no mandó una dependencia que lo guardado tampoco da,
 *   su mapa está viejo → `EDITOR_DESACTUALIZADO`.
 * - desmarcar Y → `quitarDeLista` (abre el comodín que lo daba).
 * - si queda X y se desmarcó algo que X necesita → `PERMISO_NECESARIO`: el SERVIDOR no apaga nada por su cuenta. Una
 *   contradicción que ya estaba guardada (X sin Y) no bloquea.
 */
export function listaTrasCambios(
  antes: string[],
  cambios: CambiosDeCasillas,
  rol?: StaffRole,
):
  | { lista: string[] }
  | { error: 'PERMISO_NECESARIO'; permiso: string; loNecesita: string }
  | { error: 'EDITOR_DESACTUALIZADO'; falta: string } {
  const guardado = antes.filter(p => p !== SIN_PERMISOS)
  const daba = (p: string) => permissionListGrants(guardado, p)
  const s = new Set(guardado)

  if (cambios.accesoTotal === true) {
    s.clear()
    s.add('*:*')
  } else if (cambios.accesoTotal === false && s.has('*:*')) {
    s.delete('*:*')
    for (const p of permisosConocidos()) {
      const soloPorNombre = rol === StaffRole.SUPERADMIN && CASILLAS_DEL_CATALOGO_DE_SUCURSAL.includes(p)
      if (!soloPorNombre || guardado.includes(p)) s.add(p)
    }
  }

  for (const x of cambios.marcar) {
    const falta = loQueNecesita(x).find(d => !cambios.marcar.includes(d) && !daba(d))
    if (falta) return { error: 'EDITOR_DESACTUALIZADO', falta }
    for (const p of [x, ...loQueNecesita(x)]) if (!permissionListGrants([...s], p)) s.add(p)
  }

  quitarDeLista(s, cambios.desmarcar)

  // Ni «Todos los permisos» apagado ni un comodín abierto guardan el nombre viejo de la terminal (Codex 4d código r4 #1).
  const queda = sinNombresQueNoSeGuardan([...s])
  for (const y of cambios.desmarcar) {
    const x = losQueLoNecesitan(y).find(x => permissionListGrants(queda, x) && !(daba(x) && !daba(y)))
    if (x) return { error: 'PERMISO_NECESARIO', permiso: y, loNecesita: x }
  }
  return { lista: queda.sort() }
}
