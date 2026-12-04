import { StaffRole } from '@prisma/client'
import { expandWildcards, permissionListGrants } from './permissions'
import {
  SIN_PERMISOS,
  abrirComodines,
  efectivosDeFila,
  efectivosDeFilaParaLaSesionDelPanel,
  filaComoListaExacta,
  filaConcede,
  filaConcedeElCatalogoDeSucursal,
  filaConcedeSinQueQuitarConceda,
  permisosConocidos,
  quitarDeLista,
  type FilaDeRol,
} from './permisosDelRol'

/** Vive en `permisosDelRol.ts` (lo usa también el editor, `listaTrasCambios`); se re-exporta para la migración. */
export { quitarDeLista }

/**
 * Fase 3 de «Permisos como Square» (hz:e255fb63:D3): convertir cada fila heredada en lista exacta sin que nadie gane ni pierda
 * un permiso, salvo los cambios declarados. Aquí sólo se calcula y se mide; escribir es del script de la fase.
 */

const CASILLAS_DEL_CATALOGO = { read: 'catalog-venue:read', requestOverride: 'catalog-venue:request-override' } as const
type CatalogoDeHoy = { read: boolean; requestOverride: boolean }

/**
 * ¿La lista concede `permiso` en la ruta del catálogo de sucursal? SUPERADMIN sólo con el nombre (o `catalog-venue:*`): ahí su
 * `*:*` no basta (Task 8, punto 2).
 */
function nombraElCatalogo(role: StaffRole, lista: ReadonlySet<string>, permiso: string): boolean {
  return role === StaffRole.SUPERADMIN ? lista.has(permiso) || lista.has('catalog-venue:*') : permissionListGrants(lista, permiso)
}

/**
 * La lista exacta de una fila heredada: lo que hoy concede la regla general (`efectivosDeFila`, comodines tal cual, sin
 * `SIN_PERMISOS`), con las dos casillas del catálogo de sucursal fijadas a lo que hoy contesta su ruta (`catalogo`): si la ruta
 * las niega se quitan; si las concede y la lista no las nombra (SUPERADMIN con `*:*`, r1 #5), se agregan por nombre.
 */
export function listaDeMigracion(role: StaffRole, fila: FilaDeRol, catalogo: CatalogoDeHoy): string[] {
  const lista = new Set(efectivosDeFila(role, fila).filter(p => p !== SIN_PERMISOS))
  for (const k of ['read', 'requestOverride'] as const) {
    const permiso = CASILLAS_DEL_CATALOGO[k]
    if (!catalogo[k]) quitarDeLista(lista, [permiso])
    else if (!nombraElCatalogo(role, lista, permiso)) lista.add(permiso)
  }
  return [...lista]
}

export type Lector = 'general' | 'sesionDelPanel' | 'pin' | 'catalogoDeSucursal' | 'tpv'

/** La lista que recibe la TPV (`tpv.routes.ts`). Fila exacta: además se abren los `*:acción`, que `expandWildcards` deja como texto. */
function listaDeLaTpv(role: StaffRole, fila: FilaDeRol, abrirAccion: boolean): Set<string> {
  const efectivos = efectivosDeFila(role, fila)
  const deAccion = abrirAccion ? efectivos.filter(p => p.startsWith('*:') && p !== '*:*') : []
  return new Set([...expandWildcards(efectivos), ...(deAccion.length > 0 ? abrirComodines(deAccion) : [])])
}

/** Qué concede cada lector a una fila, permiso por permiso (la TPV compara nombres exactos). */
function lectores(role: StaffRole, fila: FilaDeRol, tpvAbreAccion: boolean): Record<Lector, (p: string) => boolean> {
  const sesion = efectivosDeFilaParaLaSesionDelPanel(role, fila)
  const tpv = listaDeLaTpv(role, fila, tpvAbreAccion)
  return {
    general: p => filaConcede(role, fila, p),
    sesionDelPanel: p => permissionListGrants(sesion, p),
    pin: p => filaConcedeSinQueQuitarConceda(role, fila, p),
    // la ruta sólo pregunta por sus dos casillas
    catalogoDeSucursal: p =>
      (Object.values(CASILLAS_DEL_CATALOGO) as string[]).includes(p) && filaConcedeElCatalogoDeSucursal(role, fila, p),
    tpv: p => tpv.has(p),
  }
}

/**
 * Para cada lector, qué permisos conocidos gana o pierde la fila al convertirse con `listaDeMigracion`. Sólo devuelve los
 * lectores con diferencias.
 */
export function diferenciasPorLector(
  role: StaffRole,
  fila: FilaDeRol,
  catalogo: CatalogoDeHoy,
): { lector: Lector; gana: string[]; pierde: string[] }[] {
  const hoy = lectores(role, fila, false)
  const despues = lectores(role, filaComoListaExacta(fila, listaDeMigracion(role, fila, catalogo)), true)
  const universo = permisosConocidos()
  return (Object.keys(hoy) as Lector[]).flatMap(lector => {
    const gana = universo.filter(p => !hoy[lector](p) && despues[lector](p))
    const pierde = universo.filter(p => hoy[lector](p) && !despues[lector](p))
    return gana.length + pierde.length > 0 ? [{ lector, gana, pierde }] : []
  })
}
