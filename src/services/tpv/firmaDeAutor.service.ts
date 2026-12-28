import type { Request } from 'express'
import { staffHasPermissionInVenue } from '../../middlewares/checkPermission.middleware'
import { leerFirmaDeAutorTpv } from '../../security'
import { concesionCortada } from '../../utils/passwordChangeGuard'

/**
 * hz:14c40593:D7: quién hizo sin red lo que ahora sube la terminal, según la firma que recibió al entrar con su PIN (`firmarAutorTpv`).
 * `null` = no se puede creer (no viene, no es de esta terminal, venció, o esa persona cerró sus sesiones o cambió su contraseña después) y todo
 * queda como antes: con quien está adentro. Un error de la base lanza: la terminal reintenta.
 */
export async function autorDeLaOperacion(
  firma: unknown,
  sesion: { venueId: string; terminalSerialNumber?: string },
): Promise<string | null> {
  const autor = leerFirmaDeAutorTpv(firma, sesion)
  return autor && !(await concesionCortada(autor.staffId, autor.emitida)) ? autor.staffId : null
}

/**
 * La caja abierta sin red la sube quien está adentro. Si esa persona no puede abrir caja, basta que pueda quien la abrió: sin esto la apertura
 * no entraba y el efectivo cobrado con ella esperaba detrás. Sólo cuenta si la apertura dice que la abrió quien firma.
 */
export async function abrioLaCajaQuienPuede(req: Request, venueId: string): Promise<boolean> {
  const { firmaDeAutor, staffId, operationId, isOfflineReplay } = req.body ?? {}
  if (!operationId || isOfflineReplay !== true) return false
  const autor = await autorDeLaOperacion(firmaDeAutor, { venueId, terminalSerialNumber: req.authContext?.terminalSerialNumber })
  if (!autor || autor !== staffId) return false
  return staffHasPermissionInVenue({ staffId: autor, venueId, permission: 'tpv-shifts:create' })
}
