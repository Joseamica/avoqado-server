import { nombreSinContacto } from '@/services/shared/customerSearch'
import { sinComodines } from '@/utils/mismoNombre'

/**
 * Filtro de Prisma para buscar a una persona (cliente o miembro del equipo) por lo que escribe un dueño.
 * Cada palabra tiene que aparecer en el nombre o en el apellido: «Juan Pérez» encuentra a Juan Carlos Pérez López
 * aunque ningún campo contenga la frase completa. Con `contact`, el término completo también se busca en correo
 * y teléfono. Un término en blanco no encuentra a nadie: las herramientas que actúan sobre el único resultado nunca
 * deben caer sobre una persona que no se nombró. «_» y «%» cuentan como letras (`sinComodines`): con un solo resultado la
 * herramienta escribe en esa ficha, y «j_doe@…» no debe caer sobre «jxdoe@…» (hz:4f44541a:D14). Que un correo
 * completo caiga en otro que lo contiene («ana@…» en «mariana@…») es de la búsqueda por pedazo, no del comodín: hz:a6cda48e:D2.
 */
export function personSearchWhere(term: string, opts: { contact?: boolean; sinContacto?: boolean } = {}) {
  const trimmed = term.trim()
  const words = trimmed.split(/\s+/).filter(Boolean)
  if (words.length === 0) return { id: { in: [] as string[] } }
  if (opts.sinContacto)
    return {
      AND: words.map(word => ({
        OR: [nombreSinContacto('firstName', sinComodines(word)), nombreSinContacto('lastName', sinComodines(word))],
      })),
    }
  const nombre = (word: string) => ({ contains: sinComodines(word), mode: 'insensitive' as const })
  const byName = {
    AND: words.map(word => ({
      OR: [{ firstName: nombre(word) }, { lastName: nombre(word) }],
    })),
  }
  if (!opts.contact) return byName
  return {
    OR: [
      byName,
      { email: { contains: sinComodines(trimmed), mode: 'insensitive' as const } },
      { phone: { contains: sinComodines(trimmed) } },
    ],
  }
}
