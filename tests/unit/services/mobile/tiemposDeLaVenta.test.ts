/**
 * «Ventas» del POS (founder, 5-dic-2026): el detalle de una venta de mesa trae en qué tiempo iba cada producto y en qué orden,
 * para que el POS los agrupe («Inmediato», «Aperitivos», «Principales», «Postres» o los del negocio).
 */
import { tiempoDeCadaRenglon, tieneTiempos } from '@/services/mobile/tiemposDeLaVenta'

const DEFAULTS = [
  { id: 'immediate', label: 'Inmediato', kind: 'IMMEDIATE' },
  { id: 'appetizers', label: 'Aperitivos', kind: 'STANDARD' },
  { id: 'mains', label: 'Principales', kind: 'STANDARD' },
  { id: 'desserts', label: 'Postres', kind: 'STANDARD' },
]
const foto = (id: string, label: string, kind = 'STANDARD', extra: Record<string, unknown> = {}) => ({ id, label, kind, ...extra })

describe('tiempoDeCadaRenglon', () => {
  it('agrupa por el tiempo de la foto, en el orden del catálogo (Inmediato primero)', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'flan', course: 'Postres', serviceCourse: foto('desserts', 'Postres') },
        { id: 'refresco', course: null, serviceCourse: foto('immediate', 'Inmediato', 'IMMEDIATE') },
        { id: 'enchiladas', course: 'Principales', serviceCourse: foto('mains', 'Principales') },
        { id: 'guacamole', course: 'Aperitivos', serviceCourse: foto('appetizers', 'Aperitivos') },
      ],
      DEFAULTS,
    )
    expect(Object.fromEntries(tiempos)).toEqual({
      flan: { courseLabel: 'Postres', courseOrder: 3 },
      refresco: { courseLabel: 'Inmediato', courseOrder: 0 },
      enchiladas: { courseLabel: 'Principales', courseOrder: 2 },
      guacamole: { courseLabel: 'Aperitivos', courseOrder: 1 },
    })
  })

  it('el nombre es el de cuando se mandó aunque hoy se llame distinto; un tiempo borrado usa la posición de su foto', () => {
    const catalogoDeHoy = [DEFAULTS[0], { id: 'appetizers', label: 'Entradas', kind: 'STANDARD' }, DEFAULTS[2]]
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'a', course: 'Aperitivos', serviceCourse: foto('appetizers', 'Aperitivos') },
        {
          id: 'b',
          course: 'Tercer tiempo',
          serviceCourse: foto('t3', 'Tercer tiempo', 'STANDARD', { sortOrder: 3, preparationVersion: 1 }),
        },
      ],
      catalogoDeHoy,
    )
    expect(tiempos.get('a')).toEqual({ courseLabel: 'Aperitivos', courseOrder: 0 })
    expect(tiempos.get('b')).toEqual({ courseLabel: 'Tercer tiempo', courseOrder: 1 })
  })

  it('renglones viejos sin foto: el nombre guardado se busca en el catálogo; sin tiempo es Inmediato', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'x', course: 'principales' },
        { id: 'y', course: null },
      ],
      DEFAULTS,
    )
    expect(tiempos.get('x')).toEqual({ courseLabel: 'principales', courseOrder: 1 })
    expect(tiempos.get('y')).toEqual({ courseLabel: 'Inmediato', courseOrder: 0 })
  })

  it('un tiempo que ya no está en el catálogo («Plato 5») va al final, en el orden en que aparece', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'p6', course: 'Plato 6' },
        { id: 'p5', course: 'Plato 5' },
        { id: 'p6b', course: 'Plato 6' },
        { id: 'post', course: 'Postres', serviceCourse: foto('desserts', 'Postres') },
      ],
      DEFAULTS,
    )
    expect(tiempos.get('post')!.courseOrder).toBe(0)
    expect(tiempos.get('p6')!.courseOrder).toBe(1)
    expect(tiempos.get('p5')!.courseOrder).toBe(2)
    expect(tiempos.get('p6b')!.courseOrder).toBe(1)
  })

  it('sin catálogo (no se pudo leer) siguen agrupados, en el orden en que aparecen', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'a', course: null },
        { id: 'b', course: 'Principales' },
        { id: 'c', course: 'Aperitivos' },
      ],
      [],
    )
    expect(Object.fromEntries(tiempos)).toEqual({
      a: { courseLabel: 'Inmediato', courseOrder: 0 },
      b: { courseLabel: 'Principales', courseOrder: 1 },
      c: { courseLabel: 'Aperitivos', courseOrder: 2 },
    })
  })

  it('una foto que no se puede leer no tumba el detalle: cae al nombre guardado', () => {
    const tiempos = tiempoDeCadaRenglon([{ id: 'r', course: 'Postres', serviceCourse: { roto: true } }], DEFAULTS)
    expect(tiempos.get('r')).toEqual({ courseLabel: 'Postres', courseOrder: 0 })
  })

  it('A (founder, 5-dic): un tiempo renombrado a media cuenta sale con los DOS nombres, como dijeron las comandas', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'sopa', course: 'Aperitivos', serviceCourse: foto('appetizers', 'Aperitivos') },
        { id: 'pan', course: 'Entradas', serviceCourse: foto('appetizers', 'Entradas') },
        { id: 'flan', course: 'Postres', serviceCourse: foto('desserts', 'Postres') },
      ],
      [DEFAULTS[0], { id: 'appetizers', label: 'Entradas', kind: 'STANDARD' }, DEFAULTS[2], DEFAULTS[3]],
    )
    expect(tiempos.get('sopa')).toEqual({ courseLabel: 'Aperitivos', courseOrder: 0 })
    expect(tiempos.get('pan')).toEqual({ courseLabel: 'Entradas', courseOrder: 1 })
    expect(tiempos.get('flan')).toEqual({ courseLabel: 'Postres', courseOrder: 2 })
  })

  it('A: un nombre reutilizado junta lo que salió a cocina con ese nombre, venga de la app vieja o de la nueva (Codex r3 #1)', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'sopa', course: 'Aperitivos', serviceCourse: foto('appetizers', 'Aperitivos') },
        { id: 'pan', course: 'Aperitivos' },
        { id: 'queso', course: 'Aperitivos', serviceCourse: foto('t9', 'Aperitivos') },
      ],
      [DEFAULTS[0], { id: 'appetizers', label: 'Entradas', kind: 'STANDARD' }, { id: 't9', label: 'Aperitivos', kind: 'STANDARD' }],
    )
    expect(new Set(['sopa', 'pan', 'queso'].map(id => JSON.stringify(tiempos.get(id))))).toEqual(
      new Set([JSON.stringify({ courseLabel: 'Aperitivos', courseOrder: 0 })]),
    )
  })

  it('Codex r4 #1: «Inmediato» renombrado a media cuenta sale con sus dos nombres, los dos antes de los tiempos normales', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'agua', course: null, serviceCourse: foto('immediate', 'Inmediato', 'IMMEDIATE') },
        { id: 'refresco', course: null, serviceCourse: foto('immediate', 'Al momento', 'IMMEDIATE') },
        { id: 'sopa', course: 'Aperitivos', serviceCourse: foto('appetizers', 'Aperitivos') },
      ],
      [{ id: 'immediate', label: 'Al momento', kind: 'IMMEDIATE' }, DEFAULTS[1], DEFAULTS[2], DEFAULTS[3]],
    )
    expect(tiempos.get('agua')).toEqual({ courseLabel: 'Inmediato', courseOrder: 0 })
    expect(tiempos.get('refresco')).toEqual({ courseLabel: 'Al momento', courseOrder: 1 })
    expect(tiempos.get('sopa')).toEqual({ courseLabel: 'Aperitivos', courseOrder: 2 })
  })

  it('Codex r5: lo inmediato de una app vieja va con lo inmediato de la nueva de esa venta, aunque luego renombraran «Inmediato»', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'agua', course: null, serviceCourse: foto('immediate', 'Inmediato', 'IMMEDIATE') },
        { id: 'refresco', course: null },
        { id: 'sopa', course: 'Aperitivos' },
      ],
      [{ id: 'immediate', label: 'Al momento', kind: 'IMMEDIATE' }, DEFAULTS[1], DEFAULTS[2], DEFAULTS[3]],
    )
    expect(tiempos.get('agua')).toEqual({ courseLabel: 'Inmediato', courseOrder: 0 })
    expect(tiempos.get('refresco')).toEqual({ courseLabel: 'Inmediato', courseOrder: 0 })
    expect(tiempos.get('sopa')).toEqual({ courseLabel: 'Aperitivos', courseOrder: 1 })
  })

  it('Codex r4 #2: dos nombres que sólo cambian en mayúsculas no se juntan ni mueven al otro de lugar', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'flan', course: 'Postres', serviceCourse: foto('desserts', 'Postres') },
        { id: 'pastel', course: 'POSTRES', serviceCourse: foto('t7', 'POSTRES') },
        { id: 'papas', course: 'Principales', serviceCourse: foto('mains', 'Principales') },
      ],
      [DEFAULTS[0], { id: 't7', label: 'POSTRES', kind: 'STANDARD' }, DEFAULTS[2], { id: 'desserts', label: 'Dulces', kind: 'STANDARD' }],
    )
    expect(tiempos.get('pastel')).toEqual({ courseLabel: 'POSTRES', courseOrder: 0 })
    expect(tiempos.get('papas')).toEqual({ courseLabel: 'Principales', courseOrder: 1 })
    expect(tiempos.get('flan')).toEqual({ courseLabel: 'Postres', courseOrder: 2 })
  })

  it('Codex r1 #3: un tiempo normal que se llama «Inmediato» no se junta con lo que salió inmediato', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'agua', course: null, serviceCourse: foto('immediate', 'Inmediato', 'IMMEDIATE') },
        { id: 'pozole', course: 'Inmediato', serviceCourse: foto('t9', 'Inmediato') },
      ],
      [
        { id: 'immediate', label: 'Al momento', kind: 'IMMEDIATE' },
        { id: 't9', label: 'Inmediato', kind: 'STANDARD' },
      ],
    )
    expect(tiempos.get('agua')!.courseOrder).toBe(0)
    expect(tiempos.get('pozole')!.courseOrder).toBe(1)
  })

  it('Codex r1 #4: tiempos reordenados a media cuenta nunca empatan; manda el orden actual del negocio', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        {
          id: 'a1',
          course: 'Aperitivos',
          serviceCourse: foto('appetizers', 'Aperitivos', 'STANDARD', { preparationVersion: 1, sortOrder: 1 }),
        },
        {
          id: 'p1',
          course: 'Principales',
          serviceCourse: foto('mains', 'Principales', 'STANDARD', { preparationVersion: 1, sortOrder: 1 }),
        },
        {
          id: 'a2',
          course: 'Aperitivos',
          serviceCourse: foto('appetizers', 'Aperitivos', 'STANDARD', { preparationVersion: 1, sortOrder: 2 }),
        },
      ],
      [DEFAULTS[0], DEFAULTS[2], DEFAULTS[1], DEFAULTS[3]],
    )
    expect(tiempos.get('p1')!.courseOrder).toBe(0)
    expect(tiempos.get('a1')!.courseOrder).toBe(1)
    expect(tiempos.get('a2')!.courseOrder).toBe(1)
  })

  it('A: cada producto lleva su nombre; con el mismo lugar, va primero el que se MANDÓ primero aunque la base lo devuelva después', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'pan', course: 'Entradas', serviceCourse: foto('appetizers', 'Entradas'), createdAt: new Date('2026-12-05T20:10:00Z') },
        { id: 'sopa', course: 'Aperitivos', serviceCourse: foto('appetizers', 'Aperitivos'), createdAt: new Date('2026-12-05T20:00:00Z') },
      ],
      DEFAULTS,
    )
    expect(tiempos.get('sopa')).toEqual({ courseLabel: 'Aperitivos', courseOrder: 0 })
    expect(tiempos.get('pan')).toEqual({ courseLabel: 'Entradas', courseOrder: 1 })
  })

  it('Codex r2 #2: un tiempo borrado toma la MENOR posición guardada de sus productos, no la del primero', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'sopa', course: 'Aperitivos', serviceCourse: foto('viejo', 'Aperitivos'), createdAt: new Date('2026-12-05T20:00:00Z') },
        {
          id: 'pan',
          course: 'Aperitivos',
          serviceCourse: foto('viejo', 'Aperitivos', 'STANDARD', { preparationVersion: 1, sortOrder: 1 }),
          createdAt: new Date('2026-12-05T20:05:00Z'),
        },
        {
          id: 'tacos',
          course: 'Principales',
          serviceCourse: foto('otro', 'Principales', 'STANDARD', { preparationVersion: 1, sortOrder: 2 }),
          createdAt: new Date('2026-12-05T20:06:00Z'),
        },
      ],
      [DEFAULTS[0]],
    )
    expect(tiempos.get('sopa')!.courseOrder).toBe(0)
    expect(tiempos.get('pan')!.courseOrder).toBe(0)
    expect(tiempos.get('tacos')!.courseOrder).toBe(1)
  })

  it('un producto de una app vieja (sin foto) va con los de la app nueva que salieron con el mismo nombre, aunque ya lo renombraron', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'sopa', course: 'Aperitivos' },
        { id: 'pan', course: 'Aperitivos', serviceCourse: foto('appetizers', 'Aperitivos') },
      ],
      [DEFAULTS[0], { id: 'appetizers', label: 'Entradas', kind: 'STANDARD' }, DEFAULTS[2]],
    )
    expect(tiempos.get('sopa')).toEqual(tiempos.get('pan'))
    expect(tiempos.get('sopa')).toEqual({ courseLabel: 'Aperitivos', courseOrder: 0 })
  })

  it('regresión: una venta sin tiempos (mostrador, sólo Inmediato) no trae nada y el detalle queda como antes', () => {
    const renglones = [
      { id: 'a', course: null },
      { id: 'b', course: null, serviceCourse: foto('immediate', 'Inmediato', 'IMMEDIATE') },
    ]
    expect(tieneTiempos(renglones)).toBe(false)
    expect(tiempoDeCadaRenglon(renglones, DEFAULTS).size).toBe(0)
  })
})
