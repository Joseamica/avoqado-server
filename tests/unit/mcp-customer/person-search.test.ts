import { personSearchWhere } from '@/mcp/personSearch'

// Evaluador mínimo de la semántica de Prisma que usa el filtro (AND / OR / contains, insensible a mayúsculas).
type Where = Record<string, unknown>
function matches(where: Where, row: Record<string, string | null>): boolean {
  return Object.entries(where).every(([key, value]) => {
    if (key === 'AND') return (value as Where[]).every(w => matches(w, row))
    if (key === 'OR') return (value as Where[]).some(w => matches(w, row))
    if (key === 'id') return ((value as { in: string[] }).in ?? []).includes(row.id ?? '')
    // Como Postgres con LIKE/ILIKE: «\\» vuelve literal al siguiente carácter (el filtro escapa «_», «%» y «\\»).
    const { contains, equals, mode, startsWith, endsWith, not } = value as Record<string, any>
    const sinEscape = (s: string) => s.replace(/\\([\\%_])/g, '$1')
    const pliega = (s: string) => (mode === 'insensitive' ? s.toLowerCase() : s)
    const field = pliega(row[key] ?? '')
    if (not && field.includes(not.contains)) return false
    if (startsWith !== undefined) return field.startsWith(pliega(startsWith))
    if (endsWith !== undefined) return field.endsWith(pliega(endsWith))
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

  // Quien no ve el contacto (hz:e255fb63:D1).
  it('🔴 sin contacto: cuentan TODAS las palabras, también en un nombre largo con número: la nota no cae en otra ficha (Codex código r4 #1)', () => {
    const vespertino = { firstName: 'Escuela Primaria 5 de Mayo', lastName: 'Turno Vespertino' }
    const busca = (t: string) => matches(personSearchWhere(t, { sinContacto: true }), vespertino)
    expect(busca('Escuela Primaria 5 de Mayo Turno Matutino')).toBe(false)
    expect(busca('escuela primaria 5 de mayo turno vespertino')).toBe(true)
  })

  it('sin contacto: un número encuentra la palabra completa, no el pedazo de un nombre que ES un teléfono o un correo', () => {
    const encuentra = (t: string, firstName: string, lastName: string | null = null) =>
      matches(personSearchWhere(t, { sinContacto: true }), { firstName, lastName })
    for (const [f, l] of [['Estudio 54'], ['Estudio', '54'], ['54 Estudio'], ['El 54 Estudio']] as [string, string?][])
      expect([f, encuentra('estudio 54', f, l)]).toEqual([f, true])
    expect(encuentra('Rosa 551', 'Rosa', '5512345678')).toBe(false)
    expect(encuentra('Rosa maria', 'Rosa', 'maria@correo.mx')).toBe(false)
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
