/**
 * «Área» de una categoría, sólo para reportes (hz:5fad4f26:D1, founder 1-dic-2026).
 *
 * Lo que protege: dos NOMBRES DE ÁREA que sólo difieren en mayúsculas, acentos o espacios son la misma (nunca conviven «Panaderia»
 * y «Panadería»); el área de un renglón del reporte se liga por el nombre EXACTO de su categoría («Té» y «Te» son dos), manda la
 * categoría vigente sobre una eliminada, y guardar un área resuelve y escribe bajo un candado por negocio.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import {
  AREA_MAX,
  TOPE_CATEGORIAS,
  areaCanonica,
  areaDeLaCategoria,
  areasDelNegocio,
  areasPorNombreDeCategoria,
  claveDeNombre,
  guardarAreaDeReportes,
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

  it('liga el renglón por el nombre EXACTO de su categoría', () => {
    expect(areaDeLaCategoria(areas, 'BIZCOCHERO')).toBe('Panadería')
    expect(areaDeLaCategoria(areas, 'Francesero')).toBe('Panadería')
    expect(areaDeLaCategoria(areas, 'Bebidas Calientes')).toBe('Cafetería')
  })

  it('otro uso de mayúsculas, acentos o espacios es OTRO renglón del reporte: no hereda el área', () => {
    expect(areaDeLaCategoria(areas, 'Bizcochero')).toBeNull()
    expect(areaDeLaCategoria(areas, 'FRANCESERO')).toBeNull()
    expect(areaDeLaCategoria(areas, 'Bebidas  Calientes')).toBeNull()
  })

  it('«Té» y «Te» son dos categorías distintas y cada una lleva su área', () => {
    const dos = areasPorNombreDeCategoria([
      { name: 'Té', reportArea: 'Cafetería' },
      { name: 'Te', reportArea: 'Barra' },
    ])
    expect(areaDeLaCategoria(dos, 'Té')).toBe('Cafetería')
    expect(areaDeLaCategoria(dos, 'Te')).toBe('Barra')
  })

  it('una categoría sin área, una que ya no existe (renombrada) o «Sin categorizar» = null', () => {
    expect(areaDeLaCategoria(areas, 'Souvenirs')).toBeNull()
    expect(areaDeLaCategoria(areas, 'Pan dulce (nombre viejo)')).toBeNull()
    expect(areaDeLaCategoria(areas, 'Sin categorizar')).toBeNull()
    expect(areaDeLaCategoria(areas, null)).toBeNull()
  })

  it('con dos categorías del mismo nombre manda la que el dueño ve, no la eliminada (en cualquier orden)', () => {
    const eliminada = { name: 'Evento', reportArea: 'Vieja', deletedAt: new Date('2026-11-19') }
    const vigente = { name: 'Evento', reportArea: 'Banquetes', deletedAt: null }
    expect(areaDeLaCategoria(areasPorNombreDeCategoria([eliminada, vigente]), 'Evento')).toBe('Banquetes')
    expect(areaDeLaCategoria(areasPorNombreDeCategoria([vigente, eliminada]), 'Evento')).toBe('Banquetes')
  })

  it('🔴 la vigente SIN área le gana a una eliminada con área: el renglón queda sin área', () => {
    const eliminada = { name: 'Evento', reportArea: 'Banquetes', deletedAt: new Date('2026-11-19') }
    const vigente = { name: 'Evento', reportArea: null, deletedAt: null }
    expect(areaDeLaCategoria(areasPorNombreDeCategoria([eliminada, vigente]), 'Evento')).toBeNull()
    expect(areaDeLaCategoria(areasPorNombreDeCategoria([vigente, eliminada]), 'Evento')).toBeNull()
    expect(areasPorNombreDeCategoria([eliminada, vigente]).size).toBe(0)
  })

  it('una eliminada conserva su área: sus ventas de antes siguen saliendo en el reporte', () => {
    const soloEliminada = areasPorNombreDeCategoria([{ name: 'Roscas', reportArea: 'Panadería', deletedAt: new Date('2026-11-19') }])
    expect(areaDeLaCategoria(soloEliminada, 'Roscas')).toBe('Panadería')
  })

  it('dos eliminadas del mismo nombre que no dicen lo mismo: el renglón queda sin área (no se adivina)', () => {
    const ayer = new Date('2026-11-19')
    const distintas = areasPorNombreDeCategoria([
      { name: 'Roscas', reportArea: 'Panadería', deletedAt: ayer },
      { name: 'Roscas', reportArea: 'Temporada', deletedAt: ayer },
      { name: 'Roscas', reportArea: 'Panadería', deletedAt: ayer },
    ])
    expect(areaDeLaCategoria(distintas, 'Roscas')).toBeNull()
    const iguales = areasPorNombreDeCategoria([
      { name: 'Roscas', reportArea: 'Panadería', deletedAt: ayer },
      { name: 'Roscas', reportArea: 'Panadería', deletedAt: ayer },
    ])
    expect(areaDeLaCategoria(iguales, 'Roscas')).toBe('Panadería')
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

  it('🔴 cada renglón se redondea a centavos ANTES de sumar: dos de $1.004 dan $2.00, no $2.01', () => {
    const porPeso = [
      { category: 'Bizcochero', revenue: 1.004, quantity: 1 },
      { category: 'Francesero', revenue: 1.004, quantity: 1 },
    ]
    expect(totalesPorArea(porPeso, areas)).toEqual([{ reportArea: 'Panadería', revenue: 2, quantity: 2, percentage: 100, categories: 2 }])
  })

  it('no arrastra centavos de flotante: 0.1 + 0.2 es 0.30 exacto', () => {
    const [panaderia] = totalesPorArea(
      [
        { category: 'Bizcochero', revenue: 0.1, quantity: 1 },
        { category: 'Francesero', revenue: 0.2, quantity: 1 },
      ],
      areas,
    )
    expect(panaderia.revenue).toBe(0.3)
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
  it('lee TODAS las categorías de ESE negocio (con y sin área, vigentes y eliminadas), con tope', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([
      { name: 'Bizcochero', reportArea: 'Panadería', deletedAt: null },
      { name: 'Roscas', reportArea: 'Panadería', deletedAt: new Date('2026-11-19') },
      { name: 'Evento', reportArea: 'Banquetes', deletedAt: new Date('2026-11-19') },
      { name: 'Evento', reportArea: null, deletedAt: null },
    ])
    const areas = await areasDelNegocio('venue-1')

    expect(areaDeLaCategoria(areas, 'Bizcochero')).toBe('Panadería')
    expect(areaDeLaCategoria(areas, 'Roscas')).toBe('Panadería')
    expect(areaDeLaCategoria(areas, 'Evento')).toBeNull()
    const consulta = prismaMock.menuCategory.findMany.mock.calls[0][0]
    // Sin filtrar por área ni por eliminada: hace falta la vigente sin área para que no le gane una eliminada con área.
    expect(consulta.where).toEqual({ venueId: 'venue-1' })
    expect(consulta.select).toEqual({ name: true, reportArea: true, deletedAt: true })
    expect(consulta.take).toBe(TOPE_CATEGORIAS)
  })

  it('un negocio sin áreas da un mapa vacío', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([{ name: 'Bizcochero', reportArea: null, deletedAt: null }])
    expect((await areasDelNegocio('venue-1')).size).toBe(0)
  })

  it('el tope es de 10,000 categorías', () => {
    expect(TOPE_CATEGORIAS).toBe(10_000)
  })
})

describe('resolverAreaDeReportes', () => {
  it('sin área (vacía o null) no consulta nada', async () => {
    expect(await resolverAreaDeReportes(prismaMock, 'venue-1', '  ')).toBeNull()
    expect(await resolverAreaDeReportes(prismaMock, 'venue-1', null)).toBeNull()
    expect(await resolverAreaDeReportes(prismaMock, 'venue-1', undefined)).toBeNull()
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
  })

  it('reusa la equivalente que el negocio ya tiene', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([{ reportArea: 'Cafetería' }, { reportArea: 'Panadería' }])
    expect(await resolverAreaDeReportes(prismaMock, 'venue-1', ' panaderia ')).toBe('Panadería')
    const consulta = prismaMock.menuCategory.findMany.mock.calls[0][0]
    expect(consulta.where).toEqual({ venueId: 'venue-1', reportArea: { not: null } })
    expect(consulta.distinct).toEqual(['reportArea'])
    expect(consulta.take).toBe(TOPE_CATEGORIAS)
  })

  it('una nueva se guarda limpia', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([{ reportArea: 'Cafetería' }])
    expect(await resolverAreaDeReportes(prismaMock, 'venue-1', '  Barra   de jugos')).toBe('Barra de jugos')
  })

  it('el área de la misma categoría no cuenta: la única de su área puede corregirle la ortografía', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([])
    expect(await resolverAreaDeReportes(prismaMock, 'venue-1', 'Panadería', 'cat-1')).toBe('Panadería')
    expect(prismaMock.menuCategory.findMany.mock.calls[0][0].where).toEqual({
      venueId: 'venue-1',
      reportArea: { not: null },
      id: { not: 'cat-1' },
    })
  })
})

describe('guardarAreaDeReportes', () => {
  /** El SQL de una llamada a `$queryRaw` como plantilla etiquetada, con sus valores intercalados. */
  const sqlDe = (llamada: unknown[]) => (llamada[0] as string[]).reduce((sql, trozo, i) => sql + (i ? String(llamada[i]) : '') + trozo, '')

  it('🔴 toma el candado del negocio, DESPUÉS resuelve la equivalente y al final escribe, todo en una transacción', async () => {
    const orden: string[] = []
    prismaMock.$queryRaw.mockImplementationOnce(async () => void orden.push('candado'))
    prismaMock.menuCategory.findMany.mockImplementationOnce(async () => {
      orden.push('leer')
      return [{ reportArea: 'Panadería' }]
    })
    prismaMock.menuCategory.update.mockImplementationOnce(async () => void orden.push('escribir'))

    expect(await guardarAreaDeReportes('venue-1', 'cat-1', 'panaderia')).toBe('Panadería')

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(orden).toEqual(['candado', 'leer', 'escribir'])
    const sql = sqlDe(prismaMock.$queryRaw.mock.calls[0])
    // El candado es del NEGOCIO (no de la categoría) y lleva `::text`: Prisma no sabe leer el `void` que devuelve.
    expect(sql).toBe('SELECT pg_advisory_xact_lock(hashtextextended(area-de-reportes:venue-1, 0))::text')
    expect(prismaMock.menuCategory.update).toHaveBeenCalledWith({
      where: { id: 'cat-1', venueId: 'venue-1' },
      data: { reportArea: 'Panadería' },
    })
  })

  it.each([[null], [''], ['   ']])('con %p la deja sin área (bajo el mismo candado) y no busca equivalentes', async valor => {
    prismaMock.menuCategory.update.mockResolvedValueOnce({})

    expect(await guardarAreaDeReportes('venue-1', 'cat-1', valor)).toBeNull()

    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
    expect(prismaMock.menuCategory.update).toHaveBeenCalledWith({ where: { id: 'cat-1', venueId: 'venue-1' }, data: { reportArea: null } })
  })
})

it('el tope del nombre es de 40 caracteres', () => {
  expect(AREA_MAX).toBe(40)
})
