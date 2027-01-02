import { faltasDeLosExtras, type GrupoDelProducto } from '../../../../src/services/menus/extrasDeLaVenta'

/**
 * hz:5fad4f26:D13: al crear una venta, el SERVIDOR revisa los límites de cada grupo de extras del producto. Sólo rechaza lo que
 * ninguna caja de hoy deja armar con el catálogo vigente (la más permisiva manda), para no tumbar ventas que la caja sí permite.
 */
const grupo = (over: Partial<GrupoDelProducto> = {}): GrupoDelProducto => ({
  id: 'g-salsas',
  name: 'Salsas',
  active: true,
  required: false,
  allowMultiple: true,
  allowRepeat: false,
  minSelections: 0,
  maxSelections: null,
  ...over,
})
const extra = (id: string, groupId = 'g-salsas', maxQuantity: number | null = null) => ({ id, groupId, maxQuantity })

describe('faltasDeLosExtras (D13)', () => {
  // 1. Lo nuevo: lo que se rechaza
  it('el caso de la tarjeta: «Verde ×2» con máximo 1 se rechaza, con el nombre del grupo y qué hacer', () => {
    const faltas = faltasDeLosExtras([grupo({ maxSelections: 1 })], [extra('verde'), extra('roja')])
    expect(faltas).toHaveLength(1)
    expect(faltas[0]).toContain('«Salsas»')
    expect(faltas[0]).toContain('máximo 1')
    expect(faltas[0]).toContain('2')
  })

  it('la misma opción repetida cuenta para el máximo del grupo', () => {
    const g = grupo({ maxSelections: 1, allowRepeat: true })
    expect(faltasDeLosExtras([g], [extra('verde'), extra('verde')])).toHaveLength(1)
  })

  it('un grupo obligatorio vacío se rechaza', () => {
    const faltas = faltasDeLosExtras([grupo({ name: 'Tortilla', required: true, minSelections: 1 })], [])
    expect(faltas).toHaveLength(1)
    expect(faltas[0]).toContain('«Tortilla»')
  })

  it('un obligatorio con mínimo 2 y una sola elección se rechaza', () => {
    const faltas = faltasDeLosExtras([grupo({ required: true, minSelections: 2 })], [extra('verde')])
    expect(faltas).toHaveLength(1)
    expect(faltas[0]).toContain('mínimo 2')
  })

  it('con repetición, una opción por encima de su tope propio se rechaza', () => {
    const g = grupo({ allowRepeat: true, maxSelections: 5 })
    const faltas = faltasDeLosExtras([g], [extra('verde', 'g-salsas', 2), extra('verde', 'g-salsas', 2), extra('verde', 'g-salsas', 2)])
    expect(faltas).toHaveLength(1)
    expect(faltas[0]).toContain('máximo 2')
  })

  it('junta las faltas de varios grupos', () => {
    const grupos = [grupo({ maxSelections: 1 }), grupo({ id: 'g-tortilla', name: 'Tortilla', required: true, minSelections: 1 })]
    expect(faltasDeLosExtras(grupos, [extra('verde'), extra('roja')])).toHaveLength(2)
  })

  // 2. Lo que sigue pasando (lo que alguna caja de hoy deja armar)
  it('dentro de los límites no hay faltas', () => {
    const grupos = [grupo({ maxSelections: 2 }), grupo({ id: 'g-tortilla', name: 'Tortilla', required: true, minSelections: 1 })]
    expect(faltasDeLosExtras(grupos, [extra('verde'), extra('roja'), extra('maiz', 'g-tortilla')])).toEqual([])
  })

  it('sin máximo, cualquier cantidad pasa', () => {
    expect(faltasDeLosExtras([grupo()], [extra('a'), extra('b'), extra('c'), extra('d')])).toEqual([])
  })

  // hz:a66e7173:D18: la TPV deja elegir una en «elige una» aunque el menú importado traiga máximo 0: rechazarla dejaba el producto sin vender.
  it('«elige una» con máximo 0 (menú importado): una pasa y dos no', () => {
    const g = grupo({ allowMultiple: false, maxSelections: 0, required: true, minSelections: 1 })
    expect(faltasDeLosExtras([g], [extra('verde')])).toEqual([])
    expect(faltasDeLosExtras([g], [extra('verde'), extra('roja')])[0]).toContain('máximo 1')
  })

  it('un opcional con mínimo no se exige (el POS de ANDROID sólo pide el mínimo si el grupo es obligatorio)', () => {
    expect(faltasDeLosExtras([grupo({ required: false, minSelections: 2 })], [])).toEqual([])
  })

  it('un obligatorio con mínimo 0 (datos viejos) no se exige: ni la TPV ni el POS lo piden', () => {
    expect(faltasDeLosExtras([grupo({ required: true, minSelections: 0 })], [])).toEqual([])
  })

  // El DUEÑO pasa el grupo de «varias» a «elige una» desde la tablet: el máximo de antes (3, o ninguno) se queda guardado.
  it.each([null, 3])('«elige una» es una aunque el máximo guardado sea %s', maxSelections => {
    const g = grupo({ allowMultiple: false, maxSelections })
    expect(faltasDeLosExtras([g], [extra('verde')])).toEqual([])
    expect(faltasDeLosExtras([g], [extra('verde'), extra('roja')])[0]).toContain('máximo 1')
  })

  it('una opción repetida sin «repetir» no se rechaza por sí sola (versiones viejas); sólo cuenta para el máximo', () => {
    expect(faltasDeLosExtras([grupo({ allowRepeat: false, maxSelections: 3 })], [extra('verde'), extra('verde')])).toEqual([])
  })

  it('un grupo apagado no se revisa', () => {
    expect(faltasDeLosExtras([grupo({ active: false, required: true, minSelections: 1 })], [])).toEqual([])
  })

  it('un extra de un grupo que el producto no tiene no cuenta para ningún grupo del producto', () => {
    expect(faltasDeLosExtras([grupo({ maxSelections: 1 })], [extra('verde'), extra('queso', 'g-otro')])).toEqual([])
  })

  it('sin grupos no hay faltas', () => {
    expect(faltasDeLosExtras([], [extra('verde')])).toEqual([])
  })
})
