/**
 * hz:090f52b0:D1: lo que se aparta al emitir un vale con un extra de SUSTITUCIÓN sigue la MISMA regla que el cobro
 * (`buildUnreservedAreaOrderInventoryDemands`) y la venta normal (`deductStockForRecipe`): la sustitución sólo cuenta si reemplaza un
 * renglón variable, no opcional, de la receta ligado a su grupo, y si trae insumo y cantidad; si no, se aparta la base. Importa sobre
 * todo para el cobro en otra caja (ruta externa), que descuenta al emitir exactamente lo que se aparta.
 */
import { Prisma } from '@prisma/client'
import { buildReservationSpecs } from '@/services/mobile/areaTicketV7.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const venueId = 'venue-1'
const base = { id: 'raw-base', name: 'Base', unit: 'GRAM' }

const sustitucion = (over: Record<string, unknown> = {}) => ({
  id: 'mod-sust',
  groupId: 'g-relleno',
  inventoryMode: 'SUBSTITUTION',
  rawMaterial: { id: 'raw-sust', name: 'Sustituto', unit: 'GRAM' },
  quantityPerUnit: new Prisma.Decimal('40'),
  unit: 'GRAM',
  linkedProduct: null,
  ...over,
})
const conReceta = (linea: Record<string, unknown>) => ({
  id: 'p-1',
  name: 'Platillo',
  trackInventory: true,
  inventoryMethod: 'RECIPE',
  inventory: null,
  recipe: {
    portionYield: 1,
    lines: [
      {
        quantity: new Prisma.Decimal('100'),
        unit: 'GRAM',
        isOptional: false,
        isVariable: false,
        linkedModifierGroupId: null,
        rawMaterial: base,
        ...linea,
      },
    ],
  },
})

async function apartado(producto: unknown, extra: unknown, cantidad = '1') {
  prismaMock.product.findMany.mockResolvedValue([producto] as any)
  prismaMock.modifier.findMany.mockResolvedValue([extra] as any)
  const specs = await buildReservationSpecs(
    venueId,
    [{ clientLineId: 'l1', modifierIds: [(extra as any).id] }] as any,
    [{ productId: 'p-1', quantity: cantidad, weightKg: null }] as any,
  )
  return Object.fromEntries(specs.map((s: any) => [s.inventoryId, s.quantityBaseUnits.toString()]))
}

describe('Vale con un extra de sustitución: lo que se aparta (hz:090f52b0:D1)', () => {
  beforeEach(() => jest.clearAllMocks())

  it('producto por piezas: sólo se aparta la pieza, no el insumo de la sustitución', async () => {
    const porPiezas = {
      id: 'p-1',
      name: 'Paquete',
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { id: 'inv-1' },
      recipe: null,
    }
    expect(await apartado(porPiezas, sustitucion())).toEqual({ 'inv-1': '1' })
  })

  it('receta sin renglón ligado al grupo: se aparta la base, no el sustituto', async () => {
    expect(await apartado(conReceta({}), sustitucion())).toEqual({ 'raw-base': '100' })
  })

  it('renglón variable ligado pero OPCIONAL: no se aparta nada (la venta normal se salta los opcionales)', async () => {
    expect(await apartado(conReceta({ isOptional: true, isVariable: true, linkedModifierGroupId: 'g-relleno' }), sustitucion())).toEqual({})
  })

  it('sustitución sin insumo en el grupo ligado: se aparta la base (el cobro la descuenta)', async () => {
    const sinInsumo = sustitucion({ rawMaterial: null, quantityPerUnit: null, unit: null })
    expect(await apartado(conReceta({ isVariable: true, linkedModifierGroupId: 'g-relleno' }), sinInsumo)).toEqual({ 'raw-base': '100' })
  })

  it('sustitución sin unidad: se aparta con la unidad del insumo, como la descuenta el cobro', async () => {
    const sinUnidad = sustitucion({ unit: null })
    expect(await apartado(conReceta({ isVariable: true, linkedModifierGroupId: 'g-relleno' }), sinUnidad, '2')).toEqual({
      'raw-sust': '80',
    })
  })

  it('regresión: renglón variable ligado y no opcional: se aparta el sustituto en vez de la base', async () => {
    expect(await apartado(conReceta({ isVariable: true, linkedModifierGroupId: 'g-relleno' }), sustitucion(), '2')).toEqual({
      'raw-sust': '80',
    })
  })

  it('una ADICIÓN sin unidad se aparta con la unidad del insumo, como la descuenta el cobro', async () => {
    const porPiezas = {
      id: 'p-1',
      name: 'Paquete',
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { id: 'inv-1' },
      recipe: null,
    }
    expect(await apartado(porPiezas, sustitucion({ inventoryMode: 'ADDITION', unit: null }))).toEqual({ 'inv-1': '1', 'raw-sust': '40' })
  })

  it('regresión: una ADICIÓN en un producto por piezas se sigue apartando', async () => {
    const porPiezas = {
      id: 'p-1',
      name: 'Paquete',
      trackInventory: true,
      inventoryMethod: 'QUANTITY',
      inventory: { id: 'inv-1' },
      recipe: null,
    }
    expect(await apartado(porPiezas, sustitucion({ inventoryMode: 'ADDITION' }))).toEqual({ 'inv-1': '1', 'raw-sust': '40' })
  })
})

describe('Vale con un extra de sustitución: lo que encontró Codex r1 (hz:090f52b0:D1)', () => {
  beforeEach(() => jest.clearAllMocks())

  const dosRenglonesLigados = () => {
    const producto = conReceta({ isVariable: true, linkedModifierGroupId: 'g-relleno' }) as any
    producto.recipe.lines.push({ ...producto.recipe.lines[0], rawMaterial: { id: 'raw-base-2', name: 'Base 2', unit: 'GRAM' } })
    return producto
  }

  it('#1: una sustitución que reemplaza dos renglones del mismo grupo se aparta UNA vez, como la descuenta el cobro', async () => {
    expect(await apartado(dosRenglonesLigados(), sustitucion())).toEqual({ 'raw-sust': '40' })
  })

  it('#1: la misma sustitución elegida dos veces se aparta dos veces (una por vez)', async () => {
    prismaMock.product.findMany.mockResolvedValue([dosRenglonesLigados()] as any)
    prismaMock.modifier.findMany.mockResolvedValue([sustitucion()] as any)
    const specs = await buildReservationSpecs(
      venueId,
      [{ clientLineId: 'l1', modifierIds: ['mod-sust', 'mod-sust'] }] as any,
      [{ productId: 'p-1', quantity: '1', weightKg: null }] as any,
    )
    expect(Object.fromEntries(specs.map((s: any) => [s.inventoryId, s.quantityBaseUnits.toString()]))).toEqual({ 'raw-sust': '80' })
  })

  it('#2: un extra viejo guardado en 0 no crea un apartado de 0 (trabaría el vale), ni de adición ni de sustitución', async () => {
    const enCero = { quantityPerUnit: new Prisma.Decimal('0'), unit: null }
    expect(await apartado(conReceta({}), sustitucion({ inventoryMode: 'ADDITION', ...enCero }))).toEqual({ 'raw-base': '100' })
    expect(await apartado(conReceta({ isVariable: true, linkedModifierGroupId: 'g-relleno' }), sustitucion(enCero))).toEqual({})
  })

  it('Codex r2 #3: un renglón de receta guardado en 0 no crea un apartado de 0 (con método o con el método vacío)', async () => {
    const enCero = { quantity: new Prisma.Decimal('0') }
    expect(await apartado(conReceta(enCero), sustitucion({ inventoryMode: 'ADDITION', quantityPerUnit: null }))).toEqual({})
    expect(await apartado({ ...conReceta(enCero), inventoryMethod: null }, sustitucion({ quantityPerUnit: null }))).toEqual({})
  })

  it('#3: un producto que rastrea inventario con el método vacío y receta se aparta por receta, como la venta normal', async () => {
    const legado = { ...conReceta({ isVariable: true, linkedModifierGroupId: 'g-relleno' }), inventoryMethod: null }
    expect(await apartado(legado, sustitucion())).toEqual({ 'raw-sust': '40' })
    expect(await apartado({ ...conReceta({}), inventoryMethod: null }, sustitucion({ inventoryMode: 'ADDITION' }))).toEqual({
      'raw-base': '100',
      'raw-sust': '40',
    })
  })
})
