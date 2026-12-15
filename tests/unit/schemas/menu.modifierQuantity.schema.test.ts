/**
 * La cantidad de inventario de un extra debe sobrevivir a la columna Decimal(12,3) (hz:7dc9092c:D6).
 *
 * Un extra configurado con 0.0004 kg pasaba `.positive()` y Postgres lo guardaba como 0.000: el extra dejaba de
 * descontar del almacén sin aviso. Se rechaza al guardar con el mismo redondeo de la base, como ya pasa en las recetas.
 */
import { ConfigureModifierInventorySchema, CreateModifierSchema, UpdateModifierSchema } from '@/schemas/dashboard/menu.schema'

const VENUE_ID = 'clzzzzzzzzzzzzzzzzzzzzzzz'
const GROUP_ID = 'clyyyyyyyyyyyyyyyyyyyyyyy'
const MODIFIER_ID = 'clwwwwwwwwwwwwwwwwwwwwwww'
const RAW_MATERIAL_ID = 'clxxxxxxxxxxxxxxxxxxxxxxx'

const crear = (quantityPerUnit: number | null | undefined) =>
  CreateModifierSchema.safeParse({
    params: { venueId: VENUE_ID, modifierGroupId: GROUP_ID },
    body: { name: 'Extra queso', price: 10, rawMaterialId: RAW_MATERIAL_ID, quantityPerUnit, unit: 'KILOGRAM' },
  })

const editar = (quantityPerUnit: number | null | undefined) =>
  UpdateModifierSchema.safeParse({
    params: { venueId: VENUE_ID, modifierGroupId: GROUP_ID, modifierId: MODIFIER_ID },
    body: { quantityPerUnit },
  })

const configurar = (quantityPerUnit: number) =>
  ConfigureModifierInventorySchema.safeParse({
    params: { venueId: VENUE_ID, modifierGroupId: GROUP_ID, modifierId: MODIFIER_ID },
    body: { rawMaterialId: RAW_MATERIAL_ID, quantityPerUnit, unit: 'KILOGRAM', inventoryMode: 'ADDITION' },
  })

const mensaje = (r: { success: boolean; error?: { issues: Array<{ message: string }> } }) => r.error?.issues[0]?.message

describe('cantidad de inventario de un extra (Decimal 12,3)', () => {
  describe.each([
    ['crear', crear],
    ['editar', editar],
    ['configurar', configurar],
  ] as const)('%s', (_nombre, parse) => {
    it('🔴 rechaza una cantidad que se guardaría como 0.000, con un mensaje que dice qué hacer', () => {
      const r = parse(0.0004)
      expect(r.success).toBe(false)
      expect(mensaje(r)).toBe(
        'La cantidad se guarda con 3 decimales: usa al menos 0.001 (o cambia la unidad del extra, por ejemplo de kg a g)',
      )
    })

    it('acepta 0.0005 (la base lo redondea a 0.001) y 0.001', () => {
      expect(parse(0.0005).success).toBe(true)
      expect(parse(0.001).success).toBe(true)
    })

    // Regresión: lo que ya pasaba sigue pasando, y cero o negativo sigue con su mensaje de siempre.
    it('sigue aceptando cantidades normales y rechazando cero o negativas', () => {
      expect(parse(0.25).success).toBe(true)
      expect(parse(12.5).success).toBe(true)
      expect(mensaje(parse(0))).toBe('La cantidad debe ser mayor a cero')
      expect(mensaje(parse(-1))).toBe('La cantidad debe ser mayor a cero')
    })

    // Full-testing del 14-dic: con 0 o −1 salían DOS avisos juntos («mayor a cero, La cantidad se guarda con 3 decimales…»).
    it('cero o negativo dice UN solo aviso: el de mayor a cero', () => {
      expect(parse(0).error?.issues).toHaveLength(1)
      expect(parse(-1).error?.issues).toHaveLength(1)
    })

    // hz:090f52b0:D2: Decimal(12,3) guarda hasta 999,999,999.999; más grande, la base contestaba un 500 («error inesperado»).
    it('🔴 rechaza una cantidad que no cabe en la columna, con un aviso claro', () => {
      const r = parse(1e12)
      expect(r.success).toBe(false)
      expect(mensaje(r)).toBe('La cantidad es demasiado grande: el máximo es 999,999,999.999')
      expect(parse(999999999.9996).success).toBe(false) // la base la redondearía a 1,000,000,000.000
    })

    it('acepta la cantidad más grande que cabe', () => {
      expect(parse(999999999.999).success).toBe(true)
    })
  })

  it('crear y editar siguen aceptando un extra sin cantidad (null u omitido)', () => {
    expect(crear(null).success).toBe(true)
    expect(crear(undefined).success).toBe(true)
    expect(editar(null).success).toBe(true)
    expect(editar(undefined).success).toBe(true)
  })
})
