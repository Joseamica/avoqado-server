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

  it('el orden guardado en la foto gana, y el nombre es el de cuando se mandó aunque hoy se llame distinto', () => {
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
    expect(tiempos.get('a')).toEqual({ courseLabel: 'Aperitivos', courseOrder: 1 })
    expect(tiempos.get('b')).toEqual({ courseLabel: 'Tercer tiempo', courseOrder: 3 })
  })

  it('renglones viejos sin foto: el nombre guardado se busca en el catálogo; sin tiempo es Inmediato', () => {
    const tiempos = tiempoDeCadaRenglon(
      [
        { id: 'x', course: 'principales' },
        { id: 'y', course: null },
      ],
      DEFAULTS,
    )
    expect(tiempos.get('x')).toEqual({ courseLabel: 'principales', courseOrder: 2 })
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
    expect(tiempos.get('p6')!.courseOrder).toBe(4)
    expect(tiempos.get('p5')!.courseOrder).toBe(5)
    expect(tiempos.get('p6b')!.courseOrder).toBe(4)
    expect(tiempos.get('post')!.courseOrder).toBe(3)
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
    expect(tiempos.get('r')).toEqual({ courseLabel: 'Postres', courseOrder: 3 })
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
