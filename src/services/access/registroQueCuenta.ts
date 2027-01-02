import { OrgRole, StaffRole, type Prisma } from '@prisma/client'

/**
 * Cuándo cuenta el registro de alguien en la organización. ADMIN y VIEWER sólo los pone SOPORTE y nadie del negocio los ve, así que mandan
 * sus puestos en las sucursales, que es lo que la dueña sí cambia:
 * - ADMIN, mientras sea Administradora (o más) en alguna sucursal activa. Bajarla de puesto también le quita administrar la organización, sea
 *   por donde sea que la bajen o que regrese (founder, 2-ene-2027, «A»; hz:4ee4657b:D3); al volver a subirla, lo recupera.
 * - Lo demás, mientras tenga alguna sucursal activa: sin ninguna está dada de baja, aunque su sesión o su Claude sigan conectados
 *   (hz:52db422d:D1).
 * - A la dueña no se le pide nada: manda por su registro.
 */
export const registroQueCuenta = (organizationId: string): Prisma.StaffOrganizationWhereInput => {
  const activaDe = (puesto: Prisma.StaffVenueWhereInput) => ({
    staff: { venues: { some: { ...puesto, active: true, venue: { organizationId } } } },
  })
  return {
    OR: [
      { role: OrgRole.OWNER },
      { role: OrgRole.ADMIN, ...activaDe({ role: { in: [StaffRole.SUPERADMIN, StaffRole.OWNER, StaffRole.ADMIN] } }) },
      { role: { not: OrgRole.ADMIN }, ...activaDe({}) },
    ],
  }
}
