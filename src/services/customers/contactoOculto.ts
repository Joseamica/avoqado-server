import { StaffRole } from '@prisma/client'
import logger from '@/config/logger'
import { ForbiddenError } from '@/errors/AppError'
import { contactoSePuedeOcultar, esContacto, NOMBRE_DE_QUIEN_NO_TIENE, PERMISO_VER_CONTACTO } from '@/lib/contactoDelCliente'
import { permissionListGrants } from '@/lib/permissions'
import { getUserAccess } from '@/services/access/access.service'
import { phonesMatch } from '@/utils/phone'

const vacio = (v: unknown) => v === null || (typeof v === 'string' && v.trim() === '')

interface Contacto {
  phone?: string | null
  email?: string | null
  firstName?: string | null
  lastName?: string | null
}

const mismoTelefono = (a: string, b: string) => a.replace(/\D/g, '') === b.replace(/\D/g, '') || phonesMatch(a, b)
const mismoCorreo = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()

/**
 * ¿Esa persona ve el contacto de los clientes de ese negocio? Para lo que no tiene la petición a la mano: el asistente del panel. Con
 * petición, `veElContacto(req)`. Mientras nada se oculta contesta que sí sin leer nada; falla CERRADO.
 */
export async function personaVeElContacto(staffId: string | null | undefined, venueId: string): Promise<boolean> {
  if (!contactoSePuedeOcultar()) return true
  if (!staffId) return false
  try {
    const { role, corePermissions } = await getUserAccess(staffId, venueId)
    return role === StaffRole.SUPERADMIN || permissionListGrants(corePermissions, PERMISO_VER_CONTACTO)
  } catch (error) {
    logger.error('No se pudo leer si ve el contacto del cliente: se trata como que no', { error })
    return false
  }
}

/** Nombre y apellido para una frase o una celda; con `sinContacto`, el que sea un teléfono o un correo sale «Cliente». */
export function nombreDelCliente(c: { firstName?: string | null; lastName?: string | null }, sinContacto = false): string {
  const visible = (p?: string | null) => (sinContacto && p && esContacto(p) ? NOMBRE_DE_QUIEN_NO_TIENE : p || '')
  return `${visible(c.firstName)} ${visible(c.lastName)}`.trim()
}

/**
 * Lo que sí cambia quien edita a un cliente sin ver su contacto (hz:e255fb63:D1): puede llenar el que falta, nunca reemplazar el que ya
 * hay. El mismo dato escrito de otra forma, o el nombre que se le enseñó tapado («Cliente»), no es un cambio.
 */
export function sinPisarLoOculto<T extends Contacto>(ficha: Contacto, data: T): T {
  const cambios = { ...data }
  if (vacio(data.phone) || (data.phone && ficha.phone && mismoTelefono(data.phone, ficha.phone))) delete cambios.phone
  if (vacio(data.email) || (data.email && ficha.email && mismoCorreo(data.email, ficha.email))) delete cambios.email
  if ((cambios.phone && ficha.phone) || (cambios.email && ficha.email)) {
    const cual = cambios.phone && ficha.phone ? 'teléfono' : 'correo'
    throw new ForbiddenError(`Este cliente ya tiene un ${cual} guardado. Pídele a un gerente que lo cambie.`, 'CONTACTO_OCULTO')
  }
  for (const campo of ['firstName', 'lastName'] as const) {
    if (data[campo] === NOMBRE_DE_QUIEN_NO_TIENE && ficha[campo] && esContacto(ficha[campo])) delete cambios[campo]
  }
  return cambios
}
