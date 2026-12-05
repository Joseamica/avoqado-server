import { StaffRole } from '@prisma/client'
import { permissionListGrants } from './permissions'
import { apagadosAlPuesto, concedeElAsistente, filtrarPorMarcaBlanca, type MarcaBlancaDelPuesto } from '../services/access/marcaBlanca'
import {
  SIN_PERMISOS,
  efectivosDeFila,
  efectivosDeFilaParaLaSesionDelPanel,
  esListaExacta,
  filaComoListaExacta,
  filaConcede,
  filaConcedeElCatalogoDeSucursal,
  filaConcedeSinQueQuitarConceda,
  listaDeLaTpv,
  nombraLaCasillaDelCatalogo,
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
  return role === StaffRole.SUPERADMIN ? nombraLaCasillaDelCatalogo(lista, permiso) : permissionListGrants(lista, permiso)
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

export type Lector = 'general' | 'sesionDelPanel' | 'pin' | 'catalogoDeSucursal' | 'tpv' | 'chatbot'

/**
 * El chatbot, como lo evalúa hoy (`conversation-orchestrator` y `action-engine`): sobre la lista de `getUserAccess` ya filtrada por
 * la marca blanca de la sucursal, con `concedeElAsistente` (fila exacta tal cual; lo demás vuelve a sumar dependencias, salvo, con `*:*`,
 * lo que la sucursal le apaga al puesto); SUPERADMIN pasa siempre. Miembro sin Conjunto, como la ruta del catálogo.
 */
function lectorDelChatbot(role: StaffRole, fila: FilaDeRol, marca: MarcaBlancaDelPuesto): (p: string) => boolean {
  if (role === StaffRole.SUPERADMIN) return () => true
  const efectivos = efectivosDeFila(role, fila)
  const lista = filtrarPorMarcaBlanca(efectivos, role, marca)
  const apagados = efectivos.includes('*:*') ? apagadosAlPuesto(role, marca) : [] // como `getUserAccess`
  return p => concedeElAsistente(lista, esListaExacta(fila), apagados, p)
}

/** Qué concede cada lector a una fila, permiso por permiso (la TPV compara nombres exactos). */
function lectores(role: StaffRole, fila: FilaDeRol, marca?: MarcaBlancaDelPuesto): Partial<Record<Lector, (p: string) => boolean>> {
  const sesion = efectivosDeFilaParaLaSesionDelPanel(role, fila)
  const tpv = new Set(listaDeLaTpv(role, fila)) // la MISMA función que la ruta de la TPV
  return {
    general: p => filaConcede(role, fila, p),
    sesionDelPanel: p => permissionListGrants(sesion, p),
    pin: p => filaConcedeSinQueQuitarConceda(role, fila, p),
    // la ruta sólo pregunta por sus dos casillas
    catalogoDeSucursal: p =>
      (Object.values(CASILLAS_DEL_CATALOGO) as string[]).includes(p) && filaConcedeElCatalogoDeSucursal(role, fila, p),
    tpv: p => tpv.has(p),
    // Sin la marca blanca de la sucursal no se puede medir (Codex f3-código r1 #2): la foto vieja no lo trae.
    ...(marca ? { chatbot: lectorDelChatbot(role, fila, marca) } : {}),
  }
}

/**
 * Para cada lector, qué permisos conocidos gana o pierde la fila al convertirse con `listaDeMigracion`. Sólo devuelve los
 * lectores con diferencias. Con `marca` (la marca blanca REAL de la sucursal para ese puesto) también mide al chatbot.
 */
export function diferenciasPorLector(
  role: StaffRole,
  fila: FilaDeRol,
  catalogo: CatalogoDeHoy,
  marca?: MarcaBlancaDelPuesto,
): { lector: Lector; gana: string[]; pierde: string[] }[] {
  const hoy = lectores(role, fila, marca)
  const despues = lectores(role, filaComoListaExacta(fila, listaDeMigracion(role, fila, catalogo)), marca)
  const universo = permisosConocidos()
  return (Object.keys(hoy) as Lector[]).flatMap(lector => {
    const antes = hoy[lector]!
    const luego = despues[lector]!
    const gana = universo.filter(p => !antes(p) && luego(p))
    const pierde = universo.filter(p => antes(p) && !luego(p))
    return gana.length + pierde.length > 0 ? [{ lector, gana, pierde }] : []
  })
}
