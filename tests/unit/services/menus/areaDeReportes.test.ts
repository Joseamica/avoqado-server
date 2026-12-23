/**
 * «Área» de una categoría, sólo para reportes (hz:5fad4f26:D1, founder 1-dic-2026).
 *
 * Lo que protege: dos NOMBRES DE ÁREA que sólo difieren en mayúsculas, acentos o espacios son la misma (nunca conviven «Panaderia»
 * y «Panadería»); el área de un renglón del reporte se liga por el nombre EXACTO de su categoría («Té» y «Te» son dos), manda la
 * categoría vigente sobre una eliminada, las ventas sin categoría nunca reciben área (y una categoría real que se llame como su
 * etiqueta conserva la suya), y el área que se guarda se resuelve bajo un candado por negocio, dentro de la transacción que
 * escribe la categoría.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import logger from '@/config/logger'
import { PresupuestoDeEspera } from '@/utils/esperaDeCandados'
import {
  AREA_MAX,
  TOPE_CATEGORIAS,
  areaCanonica,
  areaDeLaCategoria,
  areasDelNegocio,
  areasPorNombreDeCategoria,
  areaBajoCandado,
  areasGuardadas,
  areasParaReporte,
  claveDeNombre,
  etiquetaDeSinCategoria,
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

describe('las ventas SIN categoría nunca reciben área; una categoría real que se llame igual, sí', () => {
  // El reporte ENSEÑA «Sin categorizar» (y el mix, «Sin categoría») en lo que no es de ninguna categoría, p. ej. un «Otro importe»
  // del POS. El área se liga por el DATO de la categoría: esas ventas llegan en `null`.
  const CATEGORIAS = [
    { name: 'Sin categorizar', reportArea: 'Panadería', deletedAt: null },
    { name: 'Sin categoría', reportArea: 'Cafetería', deletedAt: null },
    { name: 'Bizcochero', reportArea: 'Panadería', deletedAt: null },
  ]

  it('🔴 una categoría real llamada «Sin categorizar» o «Sin categoría» conserva su área (auditoría r3)', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce(CATEGORIAS)
    const areas = await areasDelNegocio('venue-1')

    expect(areaDeLaCategoria(areas, 'Sin categorizar')).toBe('Panadería')
    expect(areaDeLaCategoria(areas, 'Sin categoría')).toBe('Cafetería')
  })

  it('las ventas sin categoría (el dato en `null`, sin mandar o vacío) nunca reciben área', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce(CATEGORIAS)
    const areas = await areasDelNegocio('venue-1')

    expect(areaDeLaCategoria(areas, null)).toBeNull()
    expect(areaDeLaCategoria(areas, undefined)).toBeNull()
    expect(areaDeLaCategoria(areas, '')).toBeNull()
  })

  it('🔴 en el total por área, la categoría real suma a su área y las ventas sin categoría quedan «sin área»', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce(CATEGORIAS)
    const areas = await areasDelNegocio('venue-1')

    expect(
      totalesPorArea(
        [
          { category: 'Sin categoría', revenue: 500, quantity: 5 }, // la categoría real
          { category: null, revenue: 80, quantity: 2 }, // un «Otro importe»
          { category: 'Bizcochero', revenue: 100, quantity: 1 },
        ],
        areas,
      ).map(a => [a.reportArea, a.revenue, a.categories]),
    ).toEqual([
      ['Cafetería', 500, 1],
      ['Panadería', 100, 1],
      [null, 80, 1],
    ])
  })
})

describe('etiquetaDeSinCategoria', () => {
  it('la de siempre, mientras ninguna categoría real del reporte se llame así', () => {
    expect(etiquetaDeSinCategoria('Sin categorizar', ['Bizcochero', null, 'Francesero'])).toBe('Sin categorizar')
    expect(etiquetaDeSinCategoria('Sin categorizar', [])).toBe('Sin categorizar')
    // Con otras mayúsculas es otra categoría: no choca.
    expect(etiquetaDeSinCategoria('Sin categorizar', ['SIN CATEGORIZAR', null])).toBe('Sin categorizar')
  })

  it('🔴 si una categoría real se llama igual, las ventas sin categoría se enseñan «Ventas sin categoría» (auditoría r4)', () => {
    expect(etiquetaDeSinCategoria('Sin categorizar', ['Sin categorizar', null])).toBe('Ventas sin categoría')
    expect(etiquetaDeSinCategoria('Sin categoría', ['Bizcochero', 'Sin categoría', null])).toBe('Ventas sin categoría')
  })

  it('🔴 si también hay una categoría real «Ventas sin categoría», usa una etiqueta que nadie tenga: nunca dos renglones iguales (auditoría r5)', () => {
    expect(etiquetaDeSinCategoria('Sin categorizar', ['Sin categorizar', 'Ventas sin categoría', null])).toBe('Ventas sin categoría (2)')
    expect(etiquetaDeSinCategoria('Sin categorizar', ['Sin categorizar', 'Ventas sin categoría', 'Ventas sin categoría (2)', null])).toBe(
      'Ventas sin categoría (3)',
    )
  })
})

describe('areasParaReporte', () => {
  it('lee las áreas del negocio, completas', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([
      { name: 'Bizcochero', reportArea: 'Panadería', deletedAt: null },
      { name: 'Sin categorizar', reportArea: 'Panadería', deletedAt: null },
    ])

    expect([...(await areasParaReporte('venue-1', 'prueba'))!]).toEqual([
      ['Bizcochero', 'Panadería'],
      ['Sin categorizar', 'Panadería'],
    ])
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('un negocio sin áreas da un mapa vacío, que NO es lo mismo que una lectura que falló', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([{ name: 'Bizcochero', reportArea: null, deletedAt: null }])

    expect(await areasParaReporte('venue-1', 'prueba')).toEqual(new Map())
  })

  it('🔴 si la lectura falla NO truena: devuelve `null` (para que el reporte lo avise) y queda el aviso en el log', async () => {
    prismaMock.menuCategory.findMany.mockRejectedValueOnce(new Error('la base no contestó'))

    expect(await areasParaReporte('venue-1', 'ventas por categoría')).toBeNull()
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('el reporte sale sin áreas'),
      expect.objectContaining({ venueId: 'venue-1', donde: 'ventas por categoría' }),
    )
  })
})

describe('areasGuardadas', () => {
  it('las áreas del negocio como están escritas y sin repetir; cuentan las de categorías eliminadas (no filtra por `deletedAt`)', async () => {
    prismaMock.menuCategory.findMany.mockResolvedValueOnce([{ reportArea: 'Cafetería' }, { reportArea: 'Panadería' }])

    expect(await areasGuardadas(prismaMock, 'venue-1')).toEqual(['Cafetería', 'Panadería'])
    const consulta = prismaMock.menuCategory.findMany.mock.calls[0][0]
    expect(consulta.where).toEqual({ venueId: 'venue-1', reportArea: { not: null } })
    expect(consulta.distinct).toEqual(['reportArea'])
    expect(consulta.take).toBe(TOPE_CATEGORIAS)
  })
})

describe('areaBajoCandado', () => {
  /** El SQL de una llamada a `$queryRaw` como plantilla etiquetada, con sus valores intercalados. */
  const sqlDe = (llamada: unknown[]) => (llamada[0] as string[]).reduce((sql, trozo, i) => sql + (i ? String(llamada[i]) : '') + trozo, '')
  const esElCandado = (llamada: unknown[]) => sqlDe(llamada).includes('pg_advisory_xact_lock')
  /** Una transacción de mentira: anota en `orden` cuándo toma el candado y cuándo lee las áreas. */
  const transaccion = (orden: string[], alTomar: () => Promise<unknown> = async () => []) => {
    const tx = {
      $queryRaw: jest.fn(async (...llamada: unknown[]) => {
        if (!esElCandado(llamada)) return [{ previo: '0' }] // la espera de candados lee y restaura `lock_timeout`
        orden.push('candado')
        return alTomar()
      }),
      $executeRawUnsafe: jest.fn(async () => 0),
      menuCategory: {
        findMany: jest.fn(async () => {
          orden.push('leer')
          return [{ reportArea: 'Panadería' }]
        }),
      },
    }
    return tx
  }

  it('🔴 toma el candado del NEGOCIO y sólo DESPUÉS lee las áreas que ya existen, en la transacción que le pasan', async () => {
    const orden: string[] = []
    const tx = transaccion(orden)

    expect(await areaBajoCandado(tx as never, new PresupuestoDeEspera(6000), 'venue-1', 'panaderia', 'cat-1')).toBe('Panadería')

    expect(orden).toEqual(['candado', 'leer'])
    const candado = tx.$queryRaw.mock.calls.find(esElCandado)!
    // Del negocio (no de la categoría) y con `::text`: Prisma no sabe leer el `void` que devuelve.
    expect(sqlDe(candado)).toBe('SELECT pg_advisory_xact_lock(hashtextextended(area-de-reportes:venue-1, 0))::text')
    // La espera está acotada: antes de tomarlo fija `lock_timeout` con lo que le queda a la transacción.
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith("SET LOCAL lock_timeout = '6000ms'")
    expect(tx.menuCategory.findMany.mock.calls[0]).toEqual([
      expect.objectContaining({ where: { venueId: 'venue-1', reportArea: { not: null }, id: { not: 'cat-1' } } }),
    ])
    // Nada sale por fuera de esa transacción.
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.menuCategory.findMany).not.toHaveBeenCalled()
  })

  it.each([[null], [''], ['   ']])('con %p (quitar el área) también toma el candado, y no busca equivalentes', async valor => {
    const orden: string[] = []
    const tx = transaccion(orden)

    expect(await areaBajoCandado(tx as never, new PresupuestoDeEspera(6000), 'venue-1', valor)).toBeNull()

    expect(orden).toEqual(['candado'])
  })

  it('🔴 si el candado no se suelta a tiempo: 409 en español y no se lee ni se escribe nada', async () => {
    const orden: string[] = []
    const tx = transaccion(orden, async () => {
      throw Object.assign(new Error('canceling statement due to lock timeout'), { code: 'P2010', meta: { code: '55P03' } })
    })

    await expect(areaBajoCandado(tx as never, new PresupuestoDeEspera(6000), 'venue-1', 'Panadería')).rejects.toMatchObject({
      statusCode: 409,
      code: 'AREA_DE_REPORTES_OCUPADA',
      message: 'Alguien más está guardando un área de este negocio. Intenta de nuevo en un momento.',
    })
    expect(orden).toEqual(['candado'])
  })
})

it('el tope del nombre es de 40 caracteres', () => {
  expect(AREA_MAX).toBe(40)
})
