import type { Request } from 'express'
import { ForbiddenError } from '../../errors/AppError'
import { staffHasPermissionInVenue } from '../../middlewares/checkPermission.middleware'
import { leerFirmaDeAutorTpv } from '../../security'
import { concesionCortada } from '../../utils/passwordChangeGuard'
import prisma from '../../utils/prismaClient'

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

/**
 * hz:f41aa8e2:D1: la caja que una terminal abrió o cerró sin red es de la sucursal donde entró, aunque ya la hayan movido a otra. Lo prueba su
 * sesión, que sólo se firma con la terminal en esa sucursal. También vale si la terminal hoy es de aquí: hasta la 2.25.1 la activación a distancia
 * le cambia la sucursal sin cerrar la sesión anterior. Estas rutas dejan pasar a quien trabaja en dos sucursales: sin esto, desde la terminal de
 * una se abriría la caja de la otra.
 */
export async function exigirTerminalDeLaSucursal(req: Request, venueId: string): Promise<void> {
  if (req.authContext?.venueId === venueId) return
  const serialNumber = req.authContext?.terminalSerialNumber
  const esDeAqui = serialNumber && (await prisma.terminal.findFirst({ where: { venueId, serialNumber }, select: { id: true } }))
  if (!esDeAqui) throw new ForbiddenError('La terminal autenticada no pertenece a este negocio')
}
