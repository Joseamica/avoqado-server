import { NextFunction, Request, Response } from 'express'
import { ConflictError } from '../errors/AppError'

/**
 * El editor de permisos del DASHBOARD que puede guardar casillas (Permisos como Square 4d-1, opción 3 del founder, 15-dic;
 * hz:a3cf9914:D28). El panel manda `editorDePermisos` al guardar un puesto o un conjunto, y aquí se exige éste o uno más nuevo.
 *
 * 🔴 Sube SÓLO cuando una casilla CAMBIA DE SIGNIFICADO (como en 4d: «Cortesía» ahora vale también en la terminal, y la casilla
 * vieja de la terminal desapareció). Agregar una casilla nueva NO lo sube: una pestaña vieja simplemente no la enseña.
 * Al subirlo, sube también `EDITOR_DE_PERMISOS` del DASHBOARD (`src/lib/permissions/editorDePermisos.ts`) en el mismo cambio.
 * 3 (hz:58b9ff48:D2): en un Conjunto de Permisos cada casilla concede sólo lo suyo (lista exacta), ya no lo que el mapa viejo le
 * sumaba sin verse; una pestaña de antes abría los niveles sin sus dependencias marcadas.
 * 4 (hz:e255fb63:D1): ver el contacto del cliente y entrar al panel dejaron de venir incluidos y son casillas; una pestaña de antes
 * crearía un conjunto sin ellas sin que el dueño lo viera.
 */
export const EDITOR_DE_PERMISOS = 4

/**
 * Código propio y no `EDITOR_DESACTUALIZADO`: aquí no basta con volver a leer el puesto (el «Recargar» del editor sólo relee), hay
 * que cargar el panel nuevo. Un panel de antes de 4d enseña igual este texto: decide por el 409, no por el código.
 */
export const panelDesactualizado = () =>
  new ConflictError('Hay una versión nueva del panel: recarga la página del navegador para guardar los permisos.', 'PANEL_DESACTUALIZADO')

/**
 * Va después del permiso y ANTES de validar el cuerpo (la validación quita los campos que no conoce). Una pestaña abierta antes de
 * publicar enseña casillas con el significado de antes: guardar desde ahí cambiaría algo distinto de lo que el dueño ve, así que
 * recibe «recarga la página del navegador» y no se escribe nada. Cambiar sólo el nombre o el color de un conjunto no toca casillas
 * y pasa. El nombre viejo de la cortesía NO se rechaza aquí: un conjunto que ya lo traía guardado lo devuelve el panel de hoy en su
 * lista (lo rechazaría para siempre, Codex 4d código r4); lo quitan los servicios antes de escribir (`sinNombresQueNoSeGuardan`).
 * «Revertir» (DELETE, sin cuerpo) lo manda en la dirección: una pestaña de antes no dice lo que ese botón apaga (hz:e255fb63:D1).
 */
export function exigirEditorDePermisosAlDia(req: Request, _res: Response, next: NextFunction): void {
  if (req.method === 'DELETE') return next(Number(req.query.editorDePermisos) >= EDITOR_DE_PERMISOS ? undefined : panelDesactualizado())
  const cuerpo = req.body ?? {}
  const listas = [cuerpo.cambios?.marcar, cuerpo.cambios?.desmarcar, cuerpo.permissions, cuerpo.basePermissions].filter(Array.isArray)
  if (cuerpo.cambios === undefined && listas.length === 0) return next()
  const alDia = typeof cuerpo.editorDePermisos === 'number' && cuerpo.editorDePermisos >= EDITOR_DE_PERMISOS
  next(alDia ? undefined : panelDesactualizado())
}
