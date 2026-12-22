import { personSearchWhere } from '@/mcp/personSearch'

// Evaluador mínimo de la semántica de Prisma que usa el filtro (AND / OR / contains, insensible a mayúsculas).
type Where = Record<string, unknown>
function matches(where: Where, row: Record<string, string | null>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'AND') return (value as Where[]).every(w => matches(w, row))
    if (key === 'OR') return (value as Where[]).some(w => matches(w, row))
    if (key === 'id') return ((value as { in: string[] }).in ?? []).includes(row.id ?? '')
    // Como Postgres con LIKE/ILIKE: «\\» vuelve literal al siguiente carácter (el filtro escapa «_», «%» y «\\»).
    const { contains, equals, mode } = value as { contains?: string; equals?: string; mode?: string }
    const sinEscape = (s: string) => s.replace(/\\([\\%_])/g, '$1')
    const pliega = (s: string) => (mode === 'insensitive' ? s.toLowerCase() : s)
    const field = pliega(row[key] ?? '')
    return equals !== undefined ? field === pliega(sinEscape(equals)) : field.includes(pliega(sinEscape(contains ?? '')))
  })
}

const juan = { firstName: 'Juan Carlos', lastName: 'Pérez López', email: 'juan@correo.mx', phone: '5512345678' }
const ana = { firstName: 'Ana', lastName: 'Pérez', email: 'ana@correo.mx', phone: '5587654321' }

describe('búsqueda de personas por nombre', () => {
  it('encuentra por nombre y apellido juntos, que es como pregunta un dueño', () => {
    expect(matches(personSearchWhere('Juan Pérez'), juan)).toBe(true)
    expect(matches(personSearchWhere('juan carlos pérez'), juan)).toBe(true)
    expect(matches(personSearchWhere('  Juan   Pérez  '), juan)).toBe(true)
  })

  it('cada palabra debe aparecer: «Juan Pérez» no trae a Ana Pérez', () => {
    expect(matches(personSearchWhere('Juan Pérez'), ana)).toBe(false)
  })

  it('sigue encontrando por una sola palabra, en nombre o apellido', () => {
    expect(matches(personSearchWhere('Pérez'), juan)).toBe(true)
    expect(matches(personSearchWhere('Pérez'), ana)).toBe(true)
    expect(matches(personSearchWhere('Ana'), juan)).toBe(false)
  })

  it('con contacto, también encuentra por correo o teléfono completos', () => {
    expect(matches(personSearchWhere('juan@correo.mx', { contact: true }), juan)).toBe(true)
    expect(matches(personSearchWhere('5512345678', { contact: true }), juan)).toBe(true)
    expect(matches(personSearchWhere('Juan Pérez', { contact: true }), juan)).toBe(true)
    expect(matches(personSearchWhere('juan@correo.mx'), juan)).toBe(false)
  })

  it('«_» y «%» cuentan como letras, no como comodines: «j_doe@…» no cae sobre «jxdoe@…» (hz:4f44541a:D14)', () => {
    const where = personSearchWhere('j_doe%1@empresa.com', { contact: true }) as { OR: Where[] }
    expect(where.OR).toContainEqual({ email: { contains: 'j\\_doe\\%1@empresa.com', mode: 'insensitive' } })
    expect(JSON.stringify(where)).not.toMatch(/[^\\][_%]/)
    expect(matches(where, { ...ana, email: 'jxdoe%1@empresa.com' })).toBe(false)
    expect(matches(where, { ...ana, email: 'J_DOE%1@Empresa.com' })).toBe(true)
  })

  it('un pedazo de correo sigue buscando por pedazo', () => {
    expect(matches(personSearchWhere('perez@example', { contact: true }), { ...ana, email: 'mariana_perez@example.test' })).toBe(true)
    expect(matches(personSearchWhere('@correo.mx', { contact: true }), juan)).toBe(true)
  })

  it('un término en blanco no encuentra a nadie: una acción nunca cae sobre alguien que no se nombró', () => {
    for (const where of [personSearchWhere('   '), personSearchWhere('', { contact: true })]) {
      expect(matches(where as Where, juan)).toBe(false)
      expect(where).toEqual({ id: { in: [] } })
    }
  })
})
