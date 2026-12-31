import { BadRequestError, ConflictError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { logAction } from './activity-log.service'

/** La asignación de alguien dado de baja se queda guardada, pero ya no cuenta: ni atiende ni se enseña (hz:15ec4b14:D14). */
export const PROFESIONISTA_ACTIVO = { staffVenue: { active: true, staff: { active: true } } } as const

/**
 * El servicio que pide decir quién lo hace. Apagado, archivado o de otro tipo no sale en «Profesionistas por servicio»: si aun así se exigiera, una
 * cita ya hecha con él no se le podría dar a nadie (hz:15ec4b14:D14).
 */
export const PIDE_PROFESIONISTA = { type: 'APPOINTMENTS_SERVICE', active: true, deletedAt: null } as const

export interface ProductStaffResult {
  productId: string
  /** `false`: una cita con este servicio la puede atender cualquiera del equipo (`PIDE_PROFESIONISTA`). */
  requiresStaff: boolean
  staffVenueIds: string[]
  staff: Array<{ staffVenueId: string; staffId: string }>
  explicit: boolean
}

/** Devuelve si pide profesionista. */
async function requireAppointmentProduct(venueId: string, productId: string, deCualquierTipo = false): Promise<boolean> {
  const product = await prisma.product.findFirst({
    where: { id: productId, venueId, ...(deCualquierTipo ? {} : { type: PIDE_PROFESIONISTA.type }) },
    select: { type: true, active: true, deletedAt: true },
  })
  if (!product) throw new BadRequestError('El servicio de citas no pertenece a esta sucursal')
  return product.type === PIDE_PROFESIONISTA.type && product.active && !product.deletedAt
}

/** `deCualquierTipo`: el panel pregunta por el servicio de una cita ya hecha, que puede no ser «de citas». */
export async function getProductStaff(venueId: string, productId: string, deCualquierTipo = false): Promise<ProductStaffResult> {
  const requiresStaff = await requireAppointmentProduct(venueId, productId, deCualquierTipo)
  const rows = await prisma.productStaff.findMany({
    where: { productId, venueId, ...PROFESIONISTA_ACTIVO },
    select: { staffVenueId: true, staffVenue: { select: { staffId: true } } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  return {
    productId,
    requiresStaff,
    staffVenueIds: rows.map(row => row.staffVenueId),
    staff: rows.map(row => ({ staffVenueId: row.staffVenueId, staffId: row.staffVenue.staffId })),
    explicit: rows.length > 0,
  }
}

/** Los profesionistas pedidos, sin repetir y en su orden; uno que no sea miembro activo se rechaza. */
export async function profesionistasActivos(venueId: string, staffVenueIds: string[]) {
  const uniqueIds = [...new Set(staffVenueIds)]
  const members =
    uniqueIds.length === 0
      ? []
      : await prisma.staffVenue.findMany({
          where: { id: { in: uniqueIds }, venueId, active: true, staff: { active: true } },
          select: { id: true, staffId: true },
        })

  if (members.length !== uniqueIds.length) {
    throw new BadRequestError('Uno o más profesionistas no son miembros activos de esta sucursal')
  }

  const memberById = new Map(members.map(member => [member.id, member]))
  return uniqueIds.map(id => memberById.get(id)!)
}

const mismaLista = (a: string[], b: string[]) => [...new Set(a)].sort().join() === [...new Set(b)].sort().join()

/** `vistos`: la lista que tenía enfrente quien guarda. Sin ella (un panel de antes, el asistente), gana la que guarda al final. */
export async function replaceProductStaff(
  venueId: string,
  productId: string,
  staffVenueIds: string[],
  actorId: string,
  vistos?: string[],
): Promise<ProductStaffResult> {
  const requiresStaff = await requireAppointmentProduct(venueId, productId)
  const orderedMembers = await profesionistasActivos(venueId, staffVenueIds)

  await prisma.$transaction(async tx => {
    // De uno en uno por servicio: dos a la vez borraban lo de antes y dejaban la mezcla de las dos listas. NO KEY: no detiene sus ventas.
    await tx.$queryRaw`SELECT 1 FROM "Product" WHERE id = ${productId} AND "venueId" = ${venueId} FOR NO KEY UPDATE`
    if (vistos) {
      const filas = await tx.productStaff.findMany({
        where: { productId, venueId, ...PROFESIONISTA_ACTIVO },
        select: { staffVenueId: true },
        take: 501, // se guardan hasta 500: una más y ya no es la que se vio
      })
      const ahora = filas.map(fila => fila.staffVenueId)
      // Si ya quedó como se pide, es el mismo guardado repetido porque se perdió la respuesta.
      if (!mismaLista(ahora, vistos) && !mismaLista(ahora, staffVenueIds)) {
        throw new ConflictError(
          'La lista de este servicio cambió mientras la editabas. Revisa cómo quedó y vuelve a guardar.',
          'SERVICE_STAFF_CHANGED',
        )
      }
    }
    await tx.productStaff.deleteMany({ where: { productId, venueId } })
    if (orderedMembers.length > 0) {
      await tx.productStaff.createMany({
        data: orderedMembers.map(member => ({ productId, staffVenueId: member.id, venueId })),
      })
    }
  })

  void logAction({
    staffId: actorId,
    venueId,
    action: 'SERVICE_STAFF_UPDATED',
    entity: 'Product',
    entityId: productId,
  })

  return {
    productId,
    requiresStaff,
    staffVenueIds: orderedMembers.map(member => member.id),
    staff: orderedMembers.map(member => ({ staffVenueId: member.id, staffId: member.staffId })),
    explicit: orderedMembers.length > 0,
  }
}
