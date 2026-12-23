/**
 * hz:5fad4f26:D8 (founder «Aquí», 1-dic-2026). Un grupo obligatorio cuyo mínimo la caja no puede cumplir deja sin vender los
 * productos que lo llevan. El SERVIDOR lo rechaza en todos los caminos que lo pueden provocar: crear el grupo, editarlo (mínimo,
 * obligatorio, varias, repetir, máximo), apagar o quitar una opción y bajarle el tope de veces a una opción.
 */
import {
  ajustarRepeticionDelGrupo,
  assignModifierGroupToProduct,
  createModifierGroup,
  deleteModifier,
  updateModifier,
  updateModifierGroup,
} from '@/services/dashboard/menu.dashboard.service'
import { motivoDeMinimoInalcanzable, rechazoPorMinimo, seleccionesPosibles } from '@/services/menus/minimoDelGrupo'
import { prismaMock } from '../../../__helpers__/setup'

const venueId = 'cjld2cjxh0000qzrmn831i7rn'
const groupId = 'cjld2cjxh0001qzrmn831i7ro'
const entera = 'cjld2cjxh0002qzrmn831i7rp'
const deslactosada = 'cjld2cjxh0003qzrmn831i7rq'

const regla = (
  r: Partial<{ required: boolean; allowMultiple: boolean; allowRepeat: boolean; minSelections: number; maxSelections: number | null }>,
) => ({
  required: true,
  allowMultiple: true,
  allowRepeat: false,
  minSelections: 1,
  maxSelections: null as number | null,
  ...r,
})
const op = (active = true, maxQuantity: number | null = null) => ({ active, maxQuantity })

describe('D8 · cuántas veces se puede elegir en la caja', () => {
  it('cuenta como la caja: una sola si no es de varias, cada opción una vez, o hasta su tope si se repite', () => {
    expect(seleccionesPosibles(regla({ allowMultiple: false }), [op(), op()])).toBe(1)
    expect(seleccionesPosibles(regla({}), [op(), op(), op(false)])).toBe(2)
    expect(seleccionesPosibles(regla({ allowRepeat: true }), [op(true, 2), op(true, 3)])).toBe(5)
    expect(seleccionesPosibles(regla({ allowRepeat: true }), [op(true, 2), op(true, null)])).toBe(Infinity)
    expect(seleccionesPosibles(regla({ allowRepeat: true, maxSelections: 3 }), [op(true, null)])).toBe(3)
    expect(seleccionesPosibles(regla({}), [op(false)])).toBe(0)
  })

  it('el caso de la tarjeta: «Leches» obligatorio con una opción y mínimo 2 no se puede vender', () => {
    expect(motivoDeMinimoInalcanzable(regla({ minSelections: 2 }), [op()])).toBe(
      'La caja no podría vender los productos con este grupo: pide elegir 2 y con estas opciones sólo se pueden elegir 1. Agrega opciones o baja el mínimo.',
    )
  })

  it('con repetición, mínimo 2 con una sola opción sí se puede (2 de Cochinita)', () => {
    expect(motivoDeMinimoInalcanzable(regla({ minSelections: 2, allowRepeat: true }), [op()])).toBeNull()
  })

  it('un grupo opcional sin mínimo nunca traba la venta', () => {
    expect(motivoDeMinimoInalcanzable(regla({ required: false, minSelections: 0 }), [])).toBeNull()
  })

  it('la TPV aplica el mínimo aunque el grupo sea opcional, y el combo pide 1 a un obligatorio con mínimo 0 (Codex r1)', () => {
    expect(motivoDeMinimoInalcanzable(regla({ required: false, minSelections: 2 }), [op()])).not.toBeNull()
    expect(motivoDeMinimoInalcanzable(regla({ required: true, minSelections: 0 }), [op(false)])).not.toBeNull()
    expect(motivoDeMinimoInalcanzable(regla({ required: true, minSelections: 0 }), [op()])).toBeNull()
  })

  it('obligatorio sin ninguna opción activa: lo dice así', () => {
    expect(motivoDeMinimoInalcanzable(regla({}), [op(false)])).toBe(
      'Un grupo obligatorio necesita al menos una opción activa: sin ella la caja no puede vender los productos que lo llevan.',
    )
  })

  it('un grupo que YA estaba mal se puede seguir editando mientras no empeore', () => {
    const mal = { grupo: regla({ minSelections: 3 }), opciones: [op()] }
    expect(rechazoPorMinimo(mal, mal)).toBeNull()
    expect(rechazoPorMinimo(mal, { grupo: regla({ minSelections: 3 }), opciones: [op(), op()] })).toBeNull()
    expect(rechazoPorMinimo(mal, { grupo: regla({ minSelections: 4 }), opciones: [op()] })).not.toBeNull()
    expect(rechazoPorMinimo(mal, { grupo: regla({ minSelections: 3 }), opciones: [op(false)] })).not.toBeNull()
  })
})

describe('D8 · el SERVIDOR lo rechaza en cada camino', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.modifierGroup.findFirst.mockResolvedValue({ id: groupId, venueId, active: true } as any)
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      required: true,
      allowMultiple: true,
      allowRepeat: false,
      minSelections: 1,
      maxSelections: null,
    } as any)
    prismaMock.modifier.findMany.mockResolvedValue([{ id: entera, active: true, maxQuantity: null }] as any)
    prismaMock.modifier.findFirst.mockResolvedValue({ id: entera, groupId, name: 'Entera', active: true, maxQuantity: null } as any)
    prismaMock.modifierGroup.update.mockResolvedValue({ id: groupId, name: 'Leches', modifiers: [] } as any)
    prismaMock.modifier.update.mockResolvedValue({ id: entera, name: 'Entera' } as any)
  })

  it('subir el mínimo de «Leches» a 2 con una sola opción: 400 y no se guarda', async () => {
    await expect(updateModifierGroup(venueId, groupId, { minSelections: 2 } as any)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('pide elegir 2'),
    })
    expect(prismaMock.modifierGroup.update).not.toHaveBeenCalled()
  })

  it('con dos opciones, mínimo 2 sí se guarda', async () => {
    prismaMock.modifier.findMany.mockResolvedValue([
      { id: entera, active: true, maxQuantity: null },
      { id: deslactosada, active: true, maxQuantity: null },
    ] as any)

    await expect(updateModifierGroup(venueId, groupId, { minSelections: 2 } as any)).resolves.toBeDefined()
    expect(prismaMock.modifierGroup.update).toHaveBeenCalled()
  })

  it('quitar «repetir» cuando el mínimo dependía de repetir: 400', async () => {
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      required: true,
      allowMultiple: true,
      allowRepeat: true,
      minSelections: 3,
      maxSelections: 3,
    } as any)

    await expect(updateModifierGroup(venueId, groupId, { allowRepeat: false } as any)).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.modifierGroup.update).not.toHaveBeenCalled()
  })

  it('cambiar sólo el nombre no revisa nada (un grupo viejo mal armado se puede renombrar)', async () => {
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      required: true,
      allowMultiple: true,
      allowRepeat: false,
      minSelections: 3,
      maxSelections: null,
    } as any)

    await expect(updateModifierGroup(venueId, groupId, { name: 'Leches y bebidas' } as any)).resolves.toBeDefined()
  })

  it('apagar la única opción de un grupo obligatorio: 400 y no se apaga', async () => {
    await expect(updateModifier(venueId, groupId, entera, { active: false } as any)).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.modifier.update).not.toHaveBeenCalled()
  })

  it('quitar (archivar) la única opción de un grupo obligatorio: 400 y no se archiva', async () => {
    await expect(deleteModifier(venueId, groupId, entera)).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.modifier.update).not.toHaveBeenCalled()
  })

  it('bajarle el tope de veces a la opción que sostenía el mínimo: 400', async () => {
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      required: true,
      allowMultiple: true,
      allowRepeat: true,
      minSelections: 3,
      maxSelections: null,
    } as any)

    await expect(updateModifier(venueId, groupId, entera, { maxQuantity: 2 } as any)).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.modifier.update).not.toHaveBeenCalled()
  })

  it('cambiar el precio de una opción no revisa nada', async () => {
    await expect(updateModifier(venueId, groupId, entera, { price: 12 } as any)).resolves.toBeDefined()
    expect(prismaMock.modifier.update).toHaveBeenCalled()
  })

  it('crear un grupo obligatorio con mínimo 3 y dos opciones que no se repiten: 400 y no se crea', async () => {
    await expect(
      createModifierGroup(venueId, {
        name: 'Salsas',
        required: true,
        allowMultiple: true,
        allowRepeat: false,
        minSelections: 3,
        maxSelections: 3,
        modifiers: [
          { name: 'Verde', price: 0 },
          { name: 'Roja', price: 0 },
        ],
      } as any),
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.modifierGroup.create).not.toHaveBeenCalled()
  })

  it('pasar de varias a selección única opcional sin mandar «Mín» baja un mínimo de 2 a 0 (el POS lo oculta, Codex r2 a r4)', async () => {
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      required: true,
      allowMultiple: true,
      allowRepeat: false,
      minSelections: 2,
      maxSelections: 3,
    } as any)

    await expect(updateModifierGroup(venueId, groupId, { required: false, allowMultiple: false } as any)).resolves.toBeDefined()
    expect((prismaMock.modifierGroup.update.mock.calls[0][0] as any).data.minSelections).toBe(0)
  })

  it('pasar de varias a selección única OBLIGATORIA sin mandar «Mín» baja un mínimo de 2 a 1', async () => {
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      required: true,
      allowMultiple: true,
      allowRepeat: false,
      minSelections: 2,
      maxSelections: 3,
    } as any)

    await expect(updateModifierGroup(venueId, groupId, { allowMultiple: false } as any)).resolves.toBeDefined()
    expect((prismaMock.modifierGroup.update.mock.calls[0][0] as any).data.minSelections).toBe(1)
  })

  it('renombrar un grupo que ya era de una sola opción no le toca el mínimo (la TPV lo sigue pidiendo, Codex r3)', async () => {
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      required: false,
      allowMultiple: false,
      allowRepeat: false,
      minSelections: 1,
      maxSelections: 1,
    } as any)

    await expect(
      updateModifierGroup(venueId, groupId, { name: 'Salsa', required: false, allowMultiple: false } as any),
    ).resolves.toBeDefined()
    expect('minSelections' in (prismaMock.modifierGroup.update.mock.calls[0][0] as any).data).toBe(false)
  })

  it('repetición y topes van juntos: un grupo heredado que mejora se guarda aunque siga sin alcanzar', async () => {
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      required: true,
      allowMultiple: true,
      allowRepeat: true,
      minSelections: 5,
      maxSelections: null,
    } as any)
    prismaMock.modifier.findMany.mockResolvedValue([
      { id: entera, active: true, maxQuantity: 2 },
      { id: deslactosada, active: true, maxQuantity: 1 },
    ] as any)
    prismaMock.modifier.updateMany.mockResolvedValue({ count: 1 } as any)
    prismaMock.modifier.count.mockResolvedValue(2 as any)

    await expect(
      ajustarRepeticionDelGrupo(venueId, groupId, {
        topes: [
          { id: entera, maxQuantity: 1 },
          { id: deslactosada, maxQuantity: 3 },
        ],
      }),
    ).resolves.toBeUndefined()
    expect(prismaMock.modifier.updateMany).toHaveBeenCalledTimes(2)
  })

  it('repetición y topes: lo que deja elegir MENOS en un grupo obligatorio se rechaza sin escribir nada', async () => {
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      required: true,
      allowMultiple: true,
      allowRepeat: true,
      minSelections: 3,
      maxSelections: null,
    } as any)

    await expect(ajustarRepeticionDelGrupo(venueId, groupId, { allowRepeat: false, topes: [] })).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.modifierGroup.update).not.toHaveBeenCalled()
    expect(prismaMock.modifier.updateMany).not.toHaveBeenCalled()
  })

  it('repetición y topes: si alguien archivó la opción en medio, 404 con ese motivo y no escribe (Codex r3 y r4)', async () => {
    prismaMock.modifier.count.mockResolvedValue(0 as any)

    await expect(ajustarRepeticionDelGrupo(venueId, groupId, { topes: [{ id: entera, maxQuantity: 3 }] })).rejects.toMatchObject({
      statusCode: 404,
    })
    expect(prismaMock.modifier.updateMany).not.toHaveBeenCalled()
  })
})

// hz:5fad4f26:D10 (Codex r1 #4): el ajuste automático del mínimo es para quien OMITE el máximo (el POS oculta «Mín» y «Máx» al apagar
// «Permitir múltiples»). Quien manda el máximo (el DASHBOARD) ve los dos números: bajarlo a 1 con un mínimo de 2 se rechaza, no se
// corrige en silencio.
describe('D10 · bajar el máximo no baja el mínimo en silencio', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.modifierGroup.findFirst.mockResolvedValue({ id: groupId, venueId, active: true } as any)
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      required: true,
      allowMultiple: true,
      allowRepeat: false,
      minSelections: 2,
      maxSelections: 3,
    } as any)
    prismaMock.modifier.findMany.mockResolvedValue([
      { id: entera, active: true, maxQuantity: null },
      { id: deslactosada, active: true, maxQuantity: null },
    ] as any)
    prismaMock.modifierGroup.update.mockResolvedValue({ id: groupId, name: 'Leches', modifiers: [] } as any)
  })

  it('🔴 con el máximo en la petición (DASHBOARD): máximo 1 con mínimo 2 → 400 y no se guarda', async () => {
    await expect(updateModifierGroup(venueId, groupId, { allowMultiple: false, maxSelections: 1 } as any)).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(prismaMock.modifierGroup.update).not.toHaveBeenCalled()
  })

  it('sin el máximo (el POS lo oculta): el ajuste de hoy sigue, el mínimo de 2 baja a 1', async () => {
    await expect(updateModifierGroup(venueId, groupId, { allowMultiple: false } as any)).resolves.toBeDefined()
    expect((prismaMock.modifierGroup.update.mock.calls[0][0] as any).data.minSelections).toBe(1)
  })
})

// hz:5fad4f26:D10 (Codex r1 #2): renombrar un grupo heredado que ya no se puede vender sigue permitido; ligarlo a OTRO producto no,
// porque ese producto quedaría sin vender («Falta elegir: Salsas» en la caja).
describe('D10 · ligar un grupo que no se puede vender a otro producto', () => {
  const productId = 'cjld2cjxh0004qzrmn831i7rs'
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue([{ id: venueId, productGroupId: null }] as any) // negocio y producto suelto (FOR SHARE)
    prismaMock.modifierGroup.findFirst.mockResolvedValue({ id: groupId, venueId, active: true } as any)
    prismaMock.productModifierGroup.findUnique.mockResolvedValue(null)
    prismaMock.productModifierGroup.findFirst.mockResolvedValue(null)
    prismaMock.productModifierGroup.create.mockImplementation(({ data }: any) => Promise.resolve(data))
    prismaMock.modifier.findMany.mockResolvedValue([{ id: entera, active: true, maxQuantity: null }] as any)
  })

  it('🔴 «Salsas» pide 4 y sólo deja elegir 1: ligarlo a «Tacos» → 400 con el motivo y no se liga', async () => {
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      name: 'Salsas',
      required: true,
      allowMultiple: true,
      allowRepeat: false,
      minSelections: 4,
      maxSelections: 2,
    } as any)

    await expect(assignModifierGroupToProduct(venueId, productId, { modifierGroupId: groupId } as any)).rejects.toMatchObject({
      statusCode: 400,
      message: expect.stringContaining('«Salsas»'),
    })
    expect(prismaMock.productModifierGroup.create).not.toHaveBeenCalled()
  })

  it('un grupo que sí se puede vender se liga como hoy', async () => {
    prismaMock.modifierGroup.findUnique.mockResolvedValue({
      name: 'Salsas',
      required: true,
      allowMultiple: true,
      allowRepeat: false,
      minSelections: 1,
      maxSelections: 2,
    } as any)

    await expect(assignModifierGroupToProduct(venueId, productId, { modifierGroupId: groupId } as any)).resolves.toBeDefined()
    expect(prismaMock.productModifierGroup.create).toHaveBeenCalled()
  })
})
