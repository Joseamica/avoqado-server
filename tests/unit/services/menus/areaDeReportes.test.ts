/**
 * «Área» de una categoría, sólo para reportes (hz:5fad4f26:D1, founder 1-dic-2026).
 *
 * Lo que protege: dos nombres que sólo difieren en mayúsculas, acentos o espacios son la MISMA área (nunca conviven «Panaderia» y
 * «Panadería»), y el área de un renglón del reporte se liga por el nombre de su categoría sin mover ningún número.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import {
  AREA_MAX,
  TOPE_CATEGORIAS_CON_AREA,
  areaCanonica,
  areaDeLaCategoria,
  areasDelNegocio,
  areasPorNombreDeCategoria,
  claveDeNombre,
  limpiarArea,
  resolverAreaDeReportes,
  totalesPorArea,
} from '@/services/menus/areaDeReportes'

describe('claveDeNombre', () => {
  it.each([
    ['Panadería', 'panaderia'],
    ['  PANADERIA  ', 'panaderia'],
    ['Bebidas   Calientes', 'bebidas calientes'],
    ['Año Nuevo', 'ano nuevo'],
    ['Crème brûlée', 'creme brulee'],
  ])('%s → %s', (nombre, clave) => {
    expect(claveDeNombre(nombre)).toBe(clave)
  })
})

describe('limpiarArea', () => {
  it('quita los espacios de sobra y conserva mayúsculas y acentos', () => {
    expect(limpiarArea('  Panadería   Dulce ')).toBe('Panadería Dulce')
  })

  it.each([[''], ['   '], [null], [undefined]])('%p = sin área', valor => {
    expect(limpiarArea(valor as string | null | undefined)).toBeNull()
  })
})

describe('areaCanonica', () => {
  const existentes = ['Panadería', 'Cafetería']

  it('reusa la que ya existe, como está escrita, si sólo cambian mayúsculas, acentos o espacios', () => {
    expect(areaCanonica('panaderia', existentes)).toBe('Panadería')
    expect(areaCanonica('  PANADERÍA ', existentes)).toBe('Panadería')
    expect(areaCanonica('cafeteria', existentes)).toBe('Cafetería')
  })

  it('una que no existe se guarda limpia, tal como la escribieron', () => {
    expect(areaCanonica('  Barra  de   jugos ', existentes)).toBe('Barra de jugos')
  })

  it('vacía o null = sin área, aunque existan áreas', () => {
    expect(areaCanonica('   ', existentes)).toBeNull()
    expect(areaCanonica(null, existentes)).toBeNull()
  })
})

describe('areasPorNombreDeCategoria / areaDeLaCategoria', () => {
  const areas = areasPorNombreDeCategoria([
    { name: 'BIZCOCHERO', reportArea: 'Panadería' },
    { name: 'Francesero', reportArea: 'Panadería' },
    { name: 'Bebidas Calientes', reportArea: 'Cafetería' },
    { name: 'Souvenirs', reportArea: null },
  ])

  it('liga el renglón por el nombre de su categoría, sin importar mayúsculas, acentos ni espacios', () => {
    expect(areaDeLaCategoria(areas, 'Bizcochero')).toBe('Panadería')
    expect(areaDeLaCategoria(areas, 'FRANCESERO')).toBe('Panadería')
    expect(areaDeLaCategoria(areas, 'bebidas  calientes')).toBe('Cafetería')
  })

  it('una categoría sin área, una que ya no existe o «Sin categorizar» = null', () => {
    expect(areaDeLaCategoria(areas, 'Souvenirs')).toBeNull()
    expect(areaDeLaCategoria(areas, 'Pan dulce (nombre viejo)')).toBeNull()
    expect(areaDeLaCategoria(areas, 'Sin categorizar')).toBeNull()
    expect(areaDeLaCategoria(areas, null)).toBeNull()
  })

  it('con dos categorías del mismo nombre manda la que el dueño ve, no la eliminada', () => {
    const conEliminada = areasPorNombreDeCategoria([
      { name: 'Evento', reportArea: 'Vieja', deletedAt: new Date('2026-11-19') },
      { name: 'EVENTO', reportArea: 'Banquetes', deletedAt: null },
    ])
    expect(areaDeLaCategoria(conEliminada, 'Evento')).toBe('Banquetes')
    const alReves = areasPorNombreDeCategoria([
      { name: 'EVENTO', reportArea: 'Banquetes', deletedAt: null },
      { name: 'Evento', reportArea: 'Vieja', deletedAt: new Date('2026-11-19') },
    ])
    expect(areaDeLaCategoria(alReves, 'Evento')).toBe('Banquetes')
  })

  it('una eliminada conserva su área: sus ventas de antes siguen saliendo en el reporte', () => {
    const soloEliminada = areasPorNombreDeCategoria([{ name: 'Roscas', reportArea: 'Panadería', deletedAt: new Date('2026-11-19') }])
    expect(areaDeLaCategoria(soloEliminada, 'Roscas')).toBe('Panadería')
  })
})

describe('totalesPorArea', () => {
  const areas = areasPorNombreDeCategoria([
    { name: 'Bizcochero', reportArea: 'Panadería' },
    { name: 'Francesero', reportArea: 'Panadería' },
    { name: 'Bebidas calientes', reportArea: 'Cafetería' },
  ])
  const renglones = [
    { category: 'Bizcochero', revenue: 300, quantity: 30 },
    { category: 'Bebidas calientes', revenue: 500, quantity: 20 },
    { category: 'Francesero', revenue: 100, quantity: 10 },
    { category: 'Souvenirs', revenue: 100, quantity: 2 },
  ]

  it('suma por área, de mayor a menor, con «sin área» al final', () => {
    expect(totalesPorArea(renglones, areas)).toEqual([
      { reportArea: 'Cafetería', revenue: 500, quantity: 20, percentage: 50, categories: 1 },
      { reportArea: 'Panadería', revenue: 400, quantity: 40, percentage: 40, categories: 2 },
      { reportArea: null, revenue: 100, quantity: 2, percentage: 10, categories: 1 },
    ])
  })

  it('las áreas suman lo mismo que los renglones: el total general no cambia', () => {
    const total = renglones.reduce((s, r) => s + r.revenue, 0)
    expect(totalesPorArea(renglones, areas).reduce((s, a) => s + a.revenue, 0)).toBe(total)
  })

  it('«sin área» va al final aunque sea la que más vende', () => {
    const r = totalesPorArea([...renglones, { category: 'Otros', revenue: 9000, quantity: 1 }], areas)
    expect(r[r.length - 1].reportArea).toBeNull()
  })

  it('sin ventas no divide entre cero', () => {
    expect(totalesPorArea([], areas)).toEqual([])
    expect(totalesPorArea([{ category: 'Bizcochero', revenue: 0, quantity: 0 }], areas)[0].percentage).toBe(0)
  })
})

describe('areasDelNegocio', () => {
  it('lee sólo las categorías CON área de ESE negocio, con tope, y también las eliminadas', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([
      { name: 'Bizcochero', reportArea: 'Panadería', deletedAt: null },
      { name: 'Roscas', reportArea: 'Panadería', deletedAt: new Date('2026-11-19') },
    ])
    const areas = await areasDelNegocio('venue-1')

    expect(areaDeLaCategoria(areas, 'bizcochero')).toBe('Panadería')
    expect(areaDeLaCategoria(areas, 'Roscas')).toBe('Panadería')
    const consulta = prismaMock.menuCategory.findMany.mock.calls[0][0]
    expect(consulta.where).toEqual({ venueId: 'venue-1', reportArea: { not: null } })
    expect(consulta.take).toBe(TOPE_CATEGORIAS_CON_AREA)
    expect(consulta.where).not.toHaveProperty('deletedAt')
  })

  it('un negocio sin áreas da un mapa vacío', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([])
    expect((await areasDelNegocio('venue-1')).size).toBe(0)
  })
})

describe('resolverAreaDeReportes', () => {
  it('sin área (vacía o null) no consulta nada', async () => {
    expect(await resolverAreaDeReportes('venue-1', '  ')).toBeNull()
    expect(await resolverAreaDeReportes('venue-1', null)).toBeNull()
    expect(await resolverAreaDeReportes('venue-1', undefined)).toBeNull()
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
  })

  it('reusa la equivalente que el negocio ya tiene', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([{ reportArea: 'Cafetería' }, { reportArea: 'Panadería' }])
    expect(await resolverAreaDeReportes('venue-1', ' panaderia ')).toBe('Panadería')
    const consulta = prismaMock.menuCategory.findMany.mock.calls[0][0]
    expect(consulta.where).toEqual({ venueId: 'venue-1', reportArea: { not: null } })
    expect(consulta.distinct).toEqual(['reportArea'])
    expect(consulta.take).toBe(TOPE_CATEGORIAS_CON_AREA)
  })

  it('una nueva se guarda limpia', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([{ reportArea: 'Cafetería' }])
    expect(await resolverAreaDeReportes('venue-1', '  Barra   de jugos')).toBe('Barra de jugos')
  })

  it('al editar, el área de esa misma categoría no cuenta: la única de su área puede corregirle la ortografía', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([])
    expect(await resolverAreaDeReportes('venue-1', 'Panadería', 'cat-1')).toBe('Panadería')
    expect(prismaMock.menuCategory.findMany.mock.calls[0][0].where).toEqual({
      venueId: 'venue-1',
      reportArea: { not: null },
      id: { not: 'cat-1' },
    })
  })
})

it('el tope del nombre es de 40 caracteres', () => {
  expect(AREA_MAX).toBe(40)
})
