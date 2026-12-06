/**
 * hz:a66e7173:D10 — al recibir una compra o un traslado, las recetas con ese insumo se recalculan solas, DESPUÉS del commit.
 * Antes `Recipe.totalCost` se quedaba con el costo viejo, y «Aplicar precio sugerido» y Rentabilidad lo usaban. Lo ya vendido
 * no se toca: sólo se reescribe el costo guardado de la receta.
 */
import prisma from '@/utils/prismaClient'
import { recalculateRecipeCost } from '@/services/dashboard/recipe.service'
import { recalcularRecetasDeInsumos, recalcularRecetasDeInsumosSinEsperar } from '@/services/dashboard/costRecalculationTrigger.service'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { recipe: { findMany: jest.fn() } },
}))
jest.mock('@/services/dashboard/recipe.service', () => ({ recalculateRecipeCost: jest.fn() }))

const findMany = prisma.recipe.findMany as jest.Mock
const recalcular = recalculateRecipeCost as jest.Mock

beforeEach(() => {
  findMany.mockReset()
  recalcular.mockReset().mockResolvedValue({})
})

describe('recalcular las recetas de los insumos cuyo costo cambió (hz:a66e7173:D10)', () => {
  it('busca sólo recetas del negocio que usan esos insumos y recalcula cada una', async () => {
    findMany.mockResolvedValueOnce([{ id: 'r1' }, { id: 'r2' }])
    await recalcularRecetasDeInsumos('venue-1', ['rm-1', 'rm-2', 'rm-1'])
    const where = findMany.mock.calls[0][0].where
    expect(where.product).toEqual({ venueId: 'venue-1' })
    expect(where.lines.some.rawMaterialId.in).toEqual(['rm-1', 'rm-2'])
    expect(recalcular.mock.calls.map(c => c[0])).toEqual(['r1', 'r2'])
  })

  it('sin insumos no consulta nada', async () => {
    await recalcularRecetasDeInsumos('venue-1', [])
    expect(findMany).not.toHaveBeenCalled()
  })

  it('recorre todas las páginas, con tope y orden estable (nada se queda viejo en silencio)', async () => {
    const pagina = (desde: number, n: number) => Array.from({ length: n }, (_, i) => ({ id: `r${String(desde + i).padStart(4, '0')}` }))
    findMany.mockResolvedValueOnce(pagina(0, 200)).mockResolvedValueOnce(pagina(200, 3))
    await recalcularRecetasDeInsumos('venue-1', ['rm-1'])
    expect(findMany).toHaveBeenCalledTimes(2)
    expect(findMany.mock.calls[0][0]).toMatchObject({ take: 200, orderBy: { id: 'asc' } })
    expect(findMany.mock.calls[1][0]).toMatchObject({ cursor: { id: 'r0199' }, skip: 1 })
    expect(recalcular).toHaveBeenCalledTimes(203)
  })

  describe('fallos (Codex r3 #10 y r4 #3)', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())
    const pasajero = (code: string) => Object.assign(new Error(`fallo pasajero ${code}`), { code })

    it('un fallo pasajero de una receta se reintenta y la receta sí queda al día', async () => {
      findMany.mockResolvedValueOnce([{ id: 'r1' }, { id: 'r2' }])
      recalcular.mockRejectedValueOnce(pasajero('P2034'))
      const hecho = recalcularRecetasDeInsumos('venue-1', ['rm-1'])
      await jest.advanceTimersByTimeAsync(1500)
      await expect(hecho).resolves.toBeUndefined()
      expect(recalcular.mock.calls.map(c => c[0])).toEqual(['r1', 'r1', 'r2'])
    })

    it('un fallo pasajero al leer la página se reintenta y no abandona las recetas', async () => {
      findMany.mockRejectedValueOnce(pasajero('P1017')).mockResolvedValueOnce([{ id: 'r1' }])
      const hecho = recalcularRecetasDeInsumos('venue-1', ['rm-1'])
      await jest.advanceTimersByTimeAsync(1500)
      await hecho
      expect(recalcular.mock.calls.map(c => c[0])).toEqual(['r1'])
    })

    it('una receta con un error permanente (renglón inválido, 422) no se reintenta ni retrasa a las demás', async () => {
      findMany.mockResolvedValueOnce([{ id: 'r1' }, { id: 'r2' }])
      recalcular.mockImplementation(async (id: string) => {
        if (id === 'r1') throw new Error('INVALID_LINE_QUANTITY')
        return {}
      })
      await expect(recalcularRecetasDeInsumos('venue-1', ['rm-1'])).resolves.toBeUndefined()
      expect(recalcular.mock.calls.map(c => c[0])).toEqual(['r1', 'r2'])
    })

    it('un fallo pasajero que no se quita se intenta 3 veces y no frena a las demás', async () => {
      findMany.mockResolvedValueOnce([{ id: 'r1' }, { id: 'r2' }])
      recalcular.mockImplementation(async (id: string) => {
        if (id === 'r1') throw pasajero('P2034')
        return {}
      })
      const hecho = recalcularRecetasDeInsumos('venue-1', ['rm-1'])
      await jest.advanceTimersByTimeAsync(1500)
      await expect(hecho).resolves.toBeUndefined()
      expect(recalcular.mock.calls.map(c => c[0])).toEqual(['r1', 'r1', 'r1', 'r2'])
    })

    it('la versión sin esperar nunca lanza, aunque la base falle siempre', async () => {
      findMany.mockRejectedValue(pasajero('P1001'))
      expect(() => recalcularRecetasDeInsumosSinEsperar('venue-1', ['rm-1'])).not.toThrow()
      await jest.advanceTimersByTimeAsync(1500)
      expect(findMany).toHaveBeenCalledTimes(3)
    })
  })
})
