// «Ver el historial de ventas de todo el equipo (POS y terminal)» — `orders:read-all`, como Square.
//
// Decide el ALCANCE de las listas de cuentas y cobros del POS y de la TPV. Sin el permiso, la persona ve lo que aún debe
// dinero de todos (para poder cobrarlo, también si alguien lo marcó «Completado») y, del historial, sólo lo suyo. El detalle
// por id, el panel web, los reportes, la caja y la pestaña «Ventas» del POS no pasan por aquí: tienen sus propios permisos.
//
// Quién decide es `tienePermisoEnElVenue`, la misma regla que `checkPermission`; el POS no decide nada.
import { Prisma } from '@prisma/client'
import { Request } from 'express'
import logger from '@/config/logger'
import { tienePermisoEnElVenue } from '@/middlewares/permissionFlag.middleware'

export const PERMISO_HISTORIAL_DE_TODOS = 'orders:read-all'

export type AlcanceDeHistorial = { todo: true } | { todo: false; staffId: string }

/** Falla CERRADO: sin poder resolver el permiso, la persona ve sólo lo suyo. */
export async function alcanceDeHistorialDeLaPeticion(req: Request, venueId: string): Promise<AlcanceDeHistorial> {
  const staffId: string = (req as any).authContext?.userId
  try {
    if (await tienePermisoEnElVenue(req, venueId, PERMISO_HISTORIAL_DE_TODOS)) return { todo: true }
  } catch (error) {
    logger.warn('alcanceDeHistorial: no se pudo resolver el permiso, se muestra sólo lo propio', {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
  }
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
