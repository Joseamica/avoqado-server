import { OrgRole, type Prisma } from '@prisma/client'

/**
 * Cuándo cuenta el registro de alguien en la organización (ADMIN o VIEWER, que sólo pone SOPORTE): mientras tenga una sucursal ACTIVA en ella,
 * lo mismo que pide el panel para entrar. Sin ninguna está dada de baja, aunque su sesión o su Claude sigan conectados (hz:52db422d:D1). Vuelve
 * al reactivarla. A la dueña no se le pide: manda por su registro.
 */
export const duenaOConSucursalActiva = (organizationId: string): Prisma.StaffOrganizationWhereInput => ({
  OR: [{ role: OrgRole.OWNER }, { staff: { venues: { some: { active: true, venue: { organizationId } } } } }],
})
