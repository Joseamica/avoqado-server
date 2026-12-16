import { NextFunction, Request, Response } from 'express'
import { ConflictError } from '../errors/AppError'
import { NOMBRES_QUE_NO_SE_GUARDAN } from '../lib/permisosDelRol'

/**
 * El editor de permisos del DASHBOARD que puede guardar casillas (Permisos como Square 4d-1, opción 3 del founder, 15-dic;
 * hz:a3cf9914:D28). El panel manda `editorDePermisos` al guardar un puesto o un conjunto, y aquí se exige éste o uno más nuevo.
 *
 * 🔴 Sube SÓLO cuando una casilla CAMBIA DE SIGNIFICADO (como en 4d: «Cortesía» ahora vale también en la terminal, y la casilla
 * vieja de la terminal desapareció). Agregar una casilla nueva NO lo sube: una pestaña vieja simplemente no la enseña.
 * Al subirlo, sube también `EDITOR_DE_PERMISOS` del DASHBOARD (`src/lib/permissions/editorDePermisos.ts`) en el mismo cambio.
 */
export const EDITOR_DE_PERMISOS = 2

/**
 * Código propio y no `EDITOR_DESACTUALIZADO`: aquí no basta con volver a leer el puesto (el «Recargar» del editor sólo relee), hay
 * que cargar el panel nuevo. Un panel de antes de 4d enseña igual este texto: decide por el 409, no por el código.
 */
export const panelDesactualizado = () =>
  new ConflictError('Hay una versión nueva del panel: recarga la página del navegador para guardar los permisos.', 'PANEL_DESACTUALIZADO')

/**
 * Va después del permiso y ANTES de validar el cuerpo (la validación quita los campos que no conoce). Una pestaña abierta antes de
 * publicar enseña casillas con el significado de antes: guardar desde ahí cambiaría algo distinto de lo que el dueño ve, así que
 * recibe «recarga la página del navegador» y no se escribe nada. El nombre viejo de la cortesía tampoco se acepta nunca: ya no se guarda.
 * Cambiar sólo el nombre o el color de un conjunto no toca casillas y pasa.
 */
export function exigirEditorDePermisosAlDia(req: Request, _res: Response, next: NextFunction): void {
  const cuerpo = req.body ?? {}
  const listas = [cuerpo.cambios?.marcar, cuerpo.cambios?.desmarcar, cuerpo.permissions, cuerpo.basePermissions].filter(Array.isArray)
  if (cuerpo.cambios === undefined && listas.length === 0) return next()
  const alDia = typeof cuerpo.editorDePermisos === 'number' && cuerpo.editorDePermisos >= EDITOR_DE_PERMISOS
  const traeNombreViejo = listas.some((l: unknown[]) => l.some(p => NOMBRES_QUE_NO_SE_GUARDAN.includes(p as string)))
  next(alDia && !traeNombreViejo ? undefined : panelDesactualizado())
}
