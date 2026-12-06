/**
 * hz:ddfcd1d0:D4, regla 3 del spec: prender «Al vender, restar también los ingredientes de su receta» se valida con el producto YA
 * escrito (su candado tomado) y en la misma transacción. Apagarla, o guardar sin cambiarla, nunca falla.
 */
import AppError from '@/errors/AppError'
import { asegurarCasilla } from '@/services/inventory/casillaDeLaReceta'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'

jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn() }))

const conPlan = venueHasFeatureAccess as jest.Mock

function txCon(producto: Record<string, unknown> | null, pareja: { id: string } | null = null) {
  return {
    product: { findUnique: jest.fn().mockResolvedValue(producto) },
    shopifyVariantLink: { findFirst: jest.fn().mockResolvedValue(pareja) },
  } as any
}

const concha = (cambios: Record<string, unknown> = {}) => ({
  deductRecipeOnSale: true,
  inventoryMethod: 'QUANTITY',
  trackInventory: true,
  soldByWeight: false,
  inventory: { id: 'inv-1' },
  recipe: { lines: [{ id: 'l1' }] },
  ...cambios,
})

async function falla(p: Promise<unknown>) {
  const e = await p.then(
    () => null,
    (err: unknown) => err,
  )
  expect(e).toBeInstanceOf(AppError)
  return e as AppError
}

describe('asegurarCasilla (hz:ddfcd1d0:D4)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    conPlan.mockResolvedValue(true)
  })

  it('prenderla en una pieza con inventario, receta obligatoria, plan y sin Shopify: pasa y dice que cambió', async () => {
    await expect(asegurarCasilla(txCon(concha()), { venueId: 'v', productId: 'p', antes: false })).resolves.toEqual({
      cambio: true,
      ahora: true,
    })
  })

  it('sin el plan (control de inventario): 403 con qué falta', async () => {
    conPlan.mockResolvedValue(false)
    const e = await falla(asegurarCasilla(txCon(concha()), { venueId: 'v', productId: 'p', antes: false }))
    expect(e.statusCode).toBe(403)
    expect(e.code).toBe('RECIPE_DEDUCTION_REQUIRES_PLAN')
    expect(conPlan).toHaveBeenCalledWith('v', 'INVENTORY_TRACKING')
  })

  it('el trigger la apagó (no es pieza, es por kilo o sin inventario): 409', async () => {
    const e = await falla(
      asegurarCasilla(txCon(concha({ deductRecipeOnSale: false, soldByWeight: true })), {
        venueId: 'v',
        productId: 'p',
        antes: false,
        pedida: true,
      }),
    )
    expect(e.statusCode).toBe(409)
    expect(e.code).toBe('RECIPE_DEDUCTION_NOT_PIECE')
  })

  it('sin fila de inventario: 409', async () => {
    const e = await falla(asegurarCasilla(txCon(concha({ inventory: null })), { venueId: 'v', productId: 'p', antes: false }))
    expect(e.code).toBe('RECIPE_DEDUCTION_NOT_PIECE')
  })

  it('sin ingrediente obligatorio en su receta: 409', async () => {
    const e = await falla(asegurarCasilla(txCon(concha({ recipe: { lines: [] } })), { venueId: 'v', productId: 'p', antes: false }))
    expect(e.code).toBe('RECIPE_DEDUCTION_NEEDS_RECIPE')
  })

  it('ligado a Shopify (pareja viva): 409', async () => {
    const e = await falla(asegurarCasilla(txCon(concha(), { id: 'par' }), { venueId: 'v', productId: 'p', antes: false }))
    expect(e.code).toBe('RECIPE_DEDUCTION_SHOPIFY')
  })

  // Regresión: apagarla o no tocarla nunca falla (aunque el plan haya vencido)
  it('apagarla: pasa sin revisar plan ni receta', async () => {
    conPlan.mockResolvedValue(false)
    const r = await asegurarCasilla(txCon(concha({ deductRecipeOnSale: false, recipe: null })), {
      venueId: 'v',
      productId: 'p',
      antes: true,
    })
    expect(r).toEqual({ cambio: true, ahora: false })
    expect(conPlan).not.toHaveBeenCalled()
  })

  it('ya estaba prendida y sigue: no vuelve a cobrar el plan', async () => {
    conPlan.mockResolvedValue(false)
    await expect(asegurarCasilla(txCon(concha()), { venueId: 'v', productId: 'p', antes: true })).resolves.toEqual({
      cambio: false,
      ahora: true,
    })
  })
})
