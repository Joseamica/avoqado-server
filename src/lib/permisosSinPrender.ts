import { PERMISO_VER_CONTACTO } from './contactoDelCliente'

export const PERMISO_ENTRAR_AL_PANEL = 'panel:access'

/**
 * Los dos permisos que se prenden el mismo día (hz:e255fb63:D1). Hasta entonces este servidor los ACEPTA y conserva en una lista que ya los
 * traiga (publicación a medias, regreso de versión), pero no son casillas ni los da la fábrica.
 */
export const PERMISOS_SIN_PRENDER: readonly string[] = [PERMISO_VER_CONTACTO, PERMISO_ENTRAR_AL_PANEL]

/** Quien guarda otra casilla, duplica o asigna un conjunto que ya los traía no los está otorgando: no cuentan contra el techo de su puesto. */
export const sinLosQueYaTraia = (antes: readonly string[], lista: readonly string[]): string[] =>
  lista.filter(p => !PERMISOS_SIN_PRENDER.includes(p) || !antes.includes(p))
