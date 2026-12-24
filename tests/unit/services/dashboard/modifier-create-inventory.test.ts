import { Prisma } from '@prisma/client'
import { CreateModifierSchema, UpdateModifierSchema } from '@/schemas/dashboard/menu.schema'
import { createModifier, updateModifier } from '@/services/dashboard/menu.dashboard.service'
import { prismaMock } from '../../../__helpers__/setup'

const params = {
  venueId: 'cjld2cjxh0000qzrmn831i7rn',
  modifierGroupId: 'cjld2cjxh0001qzrmn831i7ro',
  modifierId: 'cjld2cjxh0002qzrmn831i7rp',
}
const RAW_MATERIAL_ID = 'cjld2cjxh0003qzrmn831i7rq'

// Lo que manda el dashboard al CREAR un extra con «Track Inventory» y duración.
const altaDelDashboard = {
  name: 'Gel',
  price: 120,
  durationMin: 20,
  active: true,
  rawMaterialId: RAW_MATERIAL_ID,
  quantityPerUnit: 2,
  unit: 'GRAM',
  inventoryMode: 'ADDITION',
}
const parseAlta = (body: any) => CreateModifierSchema.parse({ params, body }).body
const parseEdicion = (body: any) => UpdateModifierSchema.parse({ params, body }).body

describe('Extras: inventario y duración al crear y editar (CFG-01)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.modifierGroup.findFirst.mockResolvedValue({ id: params.modifierGroupId } as any)
    prismaMock.modifier.findFirst.mockResolvedValue({ id: params.modifierId, rawMaterialId: null, quantityPerUnit: null } as any)
    prismaMock.modifier.create.mockImplementation((args: any) => Promise.resolve({ id: 'nuevo', ...args.data }) as any)
    prismaMock.modifier.update.mockImplementation((args: any) => Promise.resolve({ id: params.modifierId, ...args.data }) as any)
    prismaMock.rawMaterial.findFirst.mockResolvedValue({
      id: RAW_MATERIAL_ID,
      unit: 'GRAM',
      avgCostPerUnit: new Prisma.Decimal('10'),
    } as any)
  })

  it('el schema del alta conserva materia prima, cantidad, unidad, modo y duración', () => {
    expect(parseAlta(altaDelDashboard)).toMatchObject({
      durationMin: 20,
      rawMaterialId: RAW_MATERIAL_ID,
      quantityPerUnit: 2,
      unit: 'GRAM',
      inventoryMode: 'ADDITION',
    })
  })

  it('createModifier guarda inventario y duración en UNA escritura, con el costo de la edición (promedio × cantidad)', async () => {
    await createModifier(params.venueId, params.modifierGroupId, parseAlta(altaDelDashboard))
    expect(prismaMock.modifier.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.modifier.update).not.toHaveBeenCalled()
    const data = (prismaMock.modifier.create.mock.calls[0][0] as any).data
    expect(data.durationMin).toBe(20)
    expect(data.rawMaterial).toEqual({ connect: { id: RAW_MATERIAL_ID } })
    expect(data.quantityPerUnit).toBe(2)
    expect(data.unit).toBe('GRAM')
    expect(data.inventoryMode).toBe('ADDITION')
    expect(data.cost.toString()).toBe('20')
  })

  it('el alta rechaza una materia prima de OTRO negocio y no crea nada', async () => {
    prismaMock.rawMaterial.findFirst.mockResolvedValue(null)
    await expect(createModifier(params.venueId, params.modifierGroupId, parseAlta(altaDelDashboard))).rejects.toThrow(
      'No se encontró este insumo: pudo borrarse o archivarse. Actualiza la pantalla.',
    )
    expect(prismaMock.rawMaterial.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: RAW_MATERIAL_ID, venueId: params.venueId } }),
    )
    expect(prismaMock.modifier.create).not.toHaveBeenCalled()
  })

  // hz:090f52b0:D2: Modifier.cost es Decimal(10,4). 200,000 × $10 = $2,000,000 cabe como cantidad pero no como costo: era un 500.
  it('un costo que no cabe (cantidad × costo del insumo) da un aviso claro y no crea nada', async () => {
    await expect(
      createModifier(params.venueId, params.modifierGroupId, parseAlta({ ...altaDelDashboard, quantityPerUnit: 200000 })),
    ).rejects.toMatchObject({ statusCode: 400, code: 'MODIFIER_COST_TOO_LARGE' })
    expect(prismaMock.modifier.create).not.toHaveBeenCalled()
  })

  // hz:00e03653:D10: el insumo cuesta $100 por KILO y el extra usa 30 GRAMOS: $3, no $3,000. Al vender ya se descontaban 0.03 kg.
  describe('el costo convierte la cantidad a la unidad del insumo', () => {
    const quesoEnKilos = { id: RAW_MATERIAL_ID, unit: 'KILOGRAM', avgCostPerUnit: new Prisma.Decimal('100') } as any
    const guardado = {
      id: params.modifierId,
      rawMaterialId: RAW_MATERIAL_ID,
      quantityPerUnit: new Prisma.Decimal('30'),
      unit: 'GRAM',
    } as any
    const costoAlEditar = async (cambio: any) => {
      await updateModifier(params.venueId, params.modifierGroupId, params.modifierId, parseEdicion(cambio))
      return (prismaMock.modifier.update.mock.calls[0][0] as any).data
    }
    beforeEach(() => {
      prismaMock.rawMaterial.findFirst.mockResolvedValue(quesoEnKilos)
      prismaMock.rawMaterial.findUnique.mockResolvedValue(quesoEnKilos)
      prismaMock.modifier.findFirst.mockResolvedValue(guardado)
    })

    it('al crear', async () => {
      await createModifier(params.venueId, params.modifierGroupId, parseAlta({ ...altaDelDashboard, quantityPerUnit: 30 }))
      expect((prismaMock.modifier.create.mock.calls[0][0] as any).data.cost.toString()).toBe('3')
    })

    it('al crear sin unidad propia, la cantidad va en la del insumo', async () => {
      await createModifier(params.venueId, params.modifierGroupId, parseAlta({ ...altaDelDashboard, quantityPerUnit: 0.03, unit: null }))
      expect((prismaMock.modifier.create.mock.calls[0][0] as any).data.cost.toString()).toBe('3')
    })

    it('200,000 g de un insumo en kilos sí caben: son 200 kg, no 200,000', async () => {
      await createModifier(params.venueId, params.modifierGroupId, parseAlta({ ...altaDelDashboard, quantityPerUnit: 200000 }))
      expect((prismaMock.modifier.create.mock.calls[0][0] as any).data.cost.toString()).toBe('20000')
    })

    it('con una unidad que no se puede convertir (30 ml de algo en kilos) queda sin costo, no con uno inventado', async () => {
      await createModifier(
        params.venueId,
        params.modifierGroupId,
        parseAlta({ ...altaDelDashboard, quantityPerUnit: 30, unit: 'MILLILITER' }),
      )
      expect((prismaMock.modifier.create.mock.calls[0][0] as any).data.cost).toBeNull()
    })

    it('al editar todo junto, como lo manda el panel', async () => {
      const data = await costoAlEditar({ rawMaterialId: RAW_MATERIAL_ID, quantityPerUnit: 60, unit: 'GRAM', inventoryMode: 'ADDITION' })
      expect(data.cost.toString()).toBe('6')
    })

    it('al editar sólo la cantidad, usa la unidad guardada', async () => {
      expect((await costoAlEditar({ quantityPerUnit: 60 })).cost.toString()).toBe('6')
    })

    it('al editar sólo la unidad, el costo se recalcula', async () => {
      expect((await costoAlEditar({ unit: 'KILOGRAM' })).cost.toString()).toBe('3000')
    })

    it('al pasar a una unidad que no se puede convertir, no deja el costo viejo', async () => {
      expect((await costoAlEditar({ unit: 'MILLILITER' })).cost).toBeNull()
    })

    it('quitar el insumo deja el extra sin costo aunque la cantidad y la unidad sigan viajando', async () => {
      expect((await costoAlEditar({ rawMaterialId: null, quantityPerUnit: 30, unit: 'GRAM' })).cost).toBeNull()
    })

    it('cambiar sólo el precio no toca el costo', async () => {
      expect('cost' in (await costoAlEditar({ price: 25 }))).toBe(false)
    })
  })

  it('regresión: un alta sin inventario ni duración queda como antes', async () => {
    await createModifier(params.venueId, params.modifierGroupId, parseAlta({ name: 'Shot', price: 15 }))
    const data = (prismaMock.modifier.create.mock.calls[0][0] as any).data
    expect(data.durationMin ?? null).toBeNull()
    expect('rawMaterial' in data).toBe(false)
    expect('cost' in data).toBe(false)
    expect(prismaMock.rawMaterial.findFirst).not.toHaveBeenCalled()
  })

  it('la edición guarda la duración, la borra con null y no la toca si no viene', async () => {
    await updateModifier(params.venueId, params.modifierGroupId, params.modifierId, parseEdicion({ durationMin: 30 }))
    await updateModifier(params.venueId, params.modifierGroupId, params.modifierId, parseEdicion({ durationMin: null }))
    await updateModifier(params.venueId, params.modifierGroupId, params.modifierId, parseEdicion({ name: 'Gel doble' }))
    const calls = prismaMock.modifier.update.mock.calls as any[]
    expect(calls[0][0].data.durationMin).toBe(30)
    expect(calls[1][0].data.durationMin).toBeNull()
    expect('durationMin' in calls[2][0].data).toBe(false)
  })

  it('una duración negativa, con decimales o de más de 480 min se rechaza al crear y al editar', () => {
    for (const durationMin of [-5, 12.5, 481]) {
      expect(CreateModifierSchema.safeParse({ params, body: { name: 'Gel', price: 0, durationMin } }).success).toBe(false)
      expect(UpdateModifierSchema.safeParse({ params, body: { durationMin } }).success).toBe(false)
    }
  })
})
