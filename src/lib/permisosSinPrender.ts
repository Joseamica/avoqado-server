import { PERMISOS_SIN_PRENDER } from './permissions'

export const PERMISO_ENTRAR_AL_PANEL = 'panel:access'

/** Quien guarda otra casilla, duplica o asigna un conjunto que ya los traía no los está otorgando: no cuentan contra el techo de su puesto. */
export const sinLosQueYaTraia = (antes: readonly string[], lista: readonly string[]): string[] =>
  lista.filter(p => !PERMISOS_SIN_PRENDER.includes(p) || !antes.includes(p))
