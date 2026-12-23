// «Ver el historial de ventas de todo el equipo (POS y terminal)» — `orders:read-all`, como Square.
//
// Decide el ALCANCE de las listas de cuentas y cobros del POS y de la TPV. Sin el permiso, la persona ve lo que aún debe
// dinero de todos (para poder cobrarlo, también si alguien lo marcó «Completado») y, del historial, sólo lo suyo. El detalle
// por id, el panel web, los reportes, la caja y la pestaña «Ventas» del POS no pasan por aquí: tienen sus propios permisos.
//
// Quién decide es `tienePermisoEnElVenue`, la misma regla que `checkPermission`; el POS no decide nada.
import { Prisma } from '@prisma/client'
import { Request } from 'express'
import { tienePermisoEnElVenue } from '@/middlewares/permissionFlag.middleware'

export const PERMISO_HISTORIAL_DE_TODOS = 'orders:read-all'

export type AlcanceDeHistorial = { todo: true } | { todo: false; staffId: string }

/**
 * Si el permiso no se puede resolver (falla la base), el error SUBE y la lista no se contesta: la app dice que no cargó.
 * Antes devolvía «sólo lo suyo», y quien sí tiene el permiso veía una lista recortada o vacía que no se distingue de una buena.
 * Sigue sin enseñar nada de más: sin respuesta no hay filas.
 */
export async function alcanceDeHistorialDeLaPeticion(req: Request, venueId: string): Promise<AlcanceDeHistorial> {
  const staffId: string = (req as any).authContext?.userId
  if (await tienePermisoEnElVenue(req, venueId, PERMISO_HISTORIAL_DE_TODOS)) return { todo: true }
  return { todo: false, staffId }
}

/** A su nombre (la creó o la atiende como vendedor o mesero) o le hizo un cobro de venta. Un reembolso no la vuelve suya. */
export function whereCuentaPropia(staffId: string): Prisma.OrderWhereInput {
  return {
    OR: [
      { createdById: staffId },
      { servedById: staffId },
      { payments: { some: { processedById: staffId, status: 'COMPLETED', OR: [{ type: null }, { type: { not: 'REFUND' } }] } } },
    ],
  }
}

/** Lo que aún debe dinero se ve siempre (es la operación); del resto, sólo lo propio. */
const AUN_DEBE: Prisma.OrderWhereInput = { paymentStatus: { in: ['PENDING', 'PARTIAL'] }, status: { not: 'CANCELLED' } }

export function whereOrdenesVisibles(alcance: AlcanceDeHistorial): Prisma.OrderWhereInput {
  if (alcance.todo) return {}
  return { OR: [AUN_DEBE, whereCuentaPropia(alcance.staffId)] }
}

/** Los cobros que procesó (también sus reembolsos) o los de una cuenta propia. */
export function wherePagosVisibles(alcance: AlcanceDeHistorial): Prisma.PaymentWhereInput {
  if (alcance.todo) return {}
  return { OR: [{ processedById: alcance.staffId }, { order: whereCuentaPropia(alcance.staffId) }] }
}
