/**
 * Tarjeta de sellos, fase 1: el dueño elige qué da sello (productos y categorías) y qué producto o categoría se regala.
 * Las reglas viven en `updateLoyaltyConfig` porque por ahí entran el panel, el MCP y cualquier cliente futuro.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('../../../../src/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn().mockResolvedValue(true) }))

import { updateLoyaltyConfig } from '../../../../src/services/dashboard/loyalty.dashboard.service'
import { UpdateLoyaltyConfigSchema } from '../../../../src/schemas/dashboard/loyalty.schema'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'
import { BadRequestError } from '../../../../src/errors/AppError'

const cfg = (o: Record<string, unknown> = {}) =>
  ({
    id: 'c',
    venueId: 'v1',
    active: true,
    pointsPerDollar: new Decimal(1),
    redemptionRate: new Decimal(0.01),
    stampsEnabled: false,
    stampRewardType: 'FREE_PRODUCT',
    stampRewardValue: null,
    stampRewardProductId: null,
    stampRewardCategoryId: null,
    ...o,
  }) as any

/** Todos los ids existen en el negocio y ninguna categoría está borrada, salvo que la prueba diga otra cosa. */
const catalogoSano = () => {
  prismaMock.product.count.mockImplementation((async ({ where }: any) => where.id.in.length) as never)
  prismaMock.menuCategory.count.mockImplementation((async ({ where }: any) => (where.deletedAt ? 0 : where.id.in.length)) as never)
}

describe('qué da sello y qué se regala (configuración)', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg())
    prismaMock.loyaltyConfig.update.mockImplementation((async ({ data }: any) => cfg(data)) as never)
    prismaMock.product.findFirst.mockResolvedValue({ id: 'p-premio' } as never)
    prismaMock.product.findMany.mockResolvedValue([] as never)
    catalogoSano()
  })

  it('guarda qué da sello con la foto de la categoría', async () => {
    prismaMock.product.findMany.mockResolvedValue([{ id: 'p-a' }, { id: 'p-b' }] as never)

    await updateLoyaltyConfig('v1', { stampEarnProductIds: ['p1', 'p2'], stampEarnCategoryIds: ['c1'] }, 'staff-1')

    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId: 'v1' },
        data: { stampEarnProductIds: ['p1', 'p2'], stampEarnCategoryIds: ['c1'], stampEarnCategoryProductIds: ['p-a', 'p-b'] },
      }),
    )
    // La foto se toma de los productos de ESTE negocio en esas categorías.
    expect(prismaMock.product.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: 'v1', categoryId: { in: ['c1'] } } }),
    )
  })

  it('quitar todas las categorías vacía también la foto', async () => {
    await updateLoyaltyConfig('v1', { stampEarnCategoryIds: [] })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { stampEarnCategoryIds: [], stampEarnCategoryProductIds: [] } }),
    )
  })

  it('no recalcula la foto si no se tocan las categorías, y quita repetidos', async () => {
    await updateLoyaltyConfig('v1', { stampEarnProductIds: ['p1', 'p1', 'p2'] })
    expect(prismaMock.product.findMany).not.toHaveBeenCalled()
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledWith(expect.objectContaining({ data: { stampEarnProductIds: ['p1', 'p2'] } }))
  })

  it('rechaza un producto de otro negocio', async () => {
    prismaMock.product.count.mockResolvedValue(1 as never) // pide 2, sólo uno es de este negocio
    await expect(updateLoyaltyConfig('v1', { stampEarnProductIds: ['p1', 'ajeno'] })).rejects.toThrow(BadRequestError)
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('rechaza una categoría de otro negocio', async () => {
    prismaMock.menuCategory.count.mockResolvedValue(0 as never)
    await expect(updateLoyaltyConfig('v1', { stampEarnCategoryIds: ['ajena'] })).rejects.toThrow(BadRequestError)
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('rechaza una categoría borrada', async () => {
    prismaMock.menuCategory.count.mockImplementation((async ({ where }: any) => (where.deletedAt ? 1 : where.id.in.length)) as never)
    await expect(updateLoyaltyConfig('v1', { stampEarnCategoryIds: ['c-borrada'] })).rejects.toThrow('ya fue borrada')
    // H1 (Codex código r1): la categoría del PREMIO dice qué hacer.
    await expect(updateLoyaltyConfig('v1', { stampRewardCategoryId: 'c-borrada' })).rejects.toThrow(
      'Esa categoría ya no existe: elige otra',
    )
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('guarda la categoría del premio', async () => {
    await updateLoyaltyConfig('v1', { stampRewardCategoryId: 'c-cafes' })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledWith(expect.objectContaining({ data: { stampRewardCategoryId: 'c-cafes' } }))
  })

  it('rechaza producto y categoría a la vez', async () => {
    await expect(updateLoyaltyConfig('v1', { stampRewardProductId: 'p1', stampRewardCategoryId: 'c1' })).rejects.toThrow(
      'Elige un producto o una categoría, no los dos',
    )

    // Tampoco se queda con los dos si el negocio ya tenía producto y ahora sólo manda la categoría.
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampRewardProductId: 'p-viejo' }))
    await expect(updateLoyaltyConfig('v1', { stampRewardCategoryId: 'c1' })).rejects.toThrow(
      'Elige un producto o una categoría, no los dos',
    )

    // Cambiar de uno al otro limpiando el anterior sí pasa.
    await updateLoyaltyConfig('v1', { stampRewardCategoryId: 'c1', stampRewardProductId: null })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
  })

  it('exige qué se regala al tocar un premio de producto gratis', async () => {
    // «Tocar el premio» = mandar la llave del producto o de la categoría (aunque sea null): quien la manda conoce el premio nuevo.
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true }))
    await expect(updateLoyaltyConfig('v1', { stampRewardProductId: null })).rejects.toThrow('Elige qué se regala')
    await expect(updateLoyaltyConfig('v1', { stampRewardCategoryId: null })).rejects.toThrow('Elige qué se regala')

    // Quitar el producto sin poner categoría deja el premio vacío.
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true, stampRewardProductId: 'p-viejo' }))
    await expect(updateLoyaltyConfig('v1', { stampRewardProductId: null })).rejects.toThrow('Elige qué se regala')

    // Con producto o con categoría, pasa.
    await updateLoyaltyConfig('v1', { stampRewardLabel: 'Un café gratis', stampRewardProductId: 'p-premio' })
    await updateLoyaltyConfig('v1', { stampRewardLabel: 'Un café gratis', stampRewardCategoryId: 'c-cafes', stampRewardProductId: null })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(2)
  })

  it('un panel nuevo que manda el premio vacío recibe «Elige qué se regala»', async () => {
    // El panel nuevo manda todo el premio en cada guardado: tipo, etiqueta y las dos llaves (aquí, ambas vacías).
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: false }))
    await expect(
      updateLoyaltyConfig('v1', {
        stampsEnabled: true,
        stampRewardType: 'FREE_PRODUCT' as any,
        stampRewardLabel: 'Un café gratis',
        stampRewardProductId: null,
        stampRewardCategoryId: null,
      }),
    ).rejects.toThrow('Elige qué se regala')
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('un panel viejo que no manda el premio sigue guardando', async () => {
    // El panel y el MCP de antes mandan `stampsEnabled` + `stampRewardType: FREE_PRODUCT` + etiqueta y no conocen producto ni categoría:
    // sin ninguna de las dos llaves se comporta como siempre («lo más caro»), prendido o apagado, con o sin premio guardado.
    for (const stampsEnabled of [false, true]) {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled }))
      await updateLoyaltyConfig('v1', {
        stampsEnabled: true,
        stampsRequired: 7,
        stampRewardType: 'FREE_PRODUCT' as any,
        stampRewardLabel: 'Un café gratis',
      })
      await updateLoyaltyConfig('v1', { stampRewardLabel: 'Un café gratis' })
      await updateLoyaltyConfig('v1', { stampRewardType: 'FREE_PRODUCT' as any })
    }
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(6)
  })

  it('con los sellos apagados o con otro tipo de premio no exige qué se regala', async () => {
    await updateLoyaltyConfig('v1', { stampRewardLabel: 'Un café gratis' }) // sellos apagados
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(
      cfg({ stampsEnabled: true, stampRewardType: 'PERCENTAGE', stampRewardValue: new Decimal(10) }),
    )
    await updateLoyaltyConfig('v1', { stampRewardLabel: '10 % de descuento' })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(2)
  })

  it('un guardado que no toca el premio sigue pasando', async () => {
    // Un negocio de hoy: sellos prendidos, producto gratis, sin producto ni categoría ("lo más caro").
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true }))
    await updateLoyaltyConfig('v1', { stampsRequired: 8 })
    await updateLoyaltyConfig('v1', { maxStampsPerDay: 2, stampEarnProductIds: ['p1'] })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(2)
  })

  it('escribe ActivityLog con staffId', async () => {
    await updateLoyaltyConfig(
      'v1',
      { stampEarnProductIds: ['p1'], stampEarnCategoryIds: ['c1'], stampRewardCategoryId: 'c-cafes' },
      'staff-1',
    )

    expect(logAction).toHaveBeenCalledWith(
      expect.objectContaining({
        venueId: 'v1',
        action: 'LOYALTY_CONFIG_UPDATED',
        staffId: 'staff-1',
        data: expect.objectContaining({
          stampEarnProductIds: ['p1'],
          stampEarnCategoryIds: ['c1'],
          stampRewardCategoryId: 'c-cafes',
        }),
      }),
    )
  })

  it('el zod del panel deja pasar las listas nuevas y acota a 200', () => {
    const body = (b: unknown) => UpdateLoyaltyConfigSchema.safeParse({ body: b })
    expect(body({ stampEarnProductIds: ['p1'], stampEarnCategoryIds: ['c1'], stampRewardCategoryId: null }).success).toBe(true)
    expect(body({ stampRewardCategoryId: 'c1' }).success).toBe(true)
    const demasiados = Array.from({ length: 201 }, (_, i) => `p${i}`)
    const r = body({ stampEarnProductIds: demasiados })
    expect(r.success).toBe(false)
    expect(JSON.stringify((r as any).error.issues)).toContain('Pueden dar sello hasta 200 productos')
    expect(JSON.stringify((body({ stampEarnCategoryIds: demasiados }) as any).error.issues)).toContain(
      'Pueden dar sello hasta 200 categorías',
    )
  })

  it('el zod del panel rechaza un id vacío del premio (null es «ninguno»; «» no es un id)', () => {
    const body = (b: unknown) => UpdateLoyaltyConfigSchema.safeParse({ body: b })
    expect(body({ stampRewardProductId: '' }).success).toBe(false)
    expect(body({ stampRewardCategoryId: '' }).success).toBe(false)
    expect(body({ stampRewardProductId: null, stampRewardCategoryId: null }).success).toBe(true)
  })

  // El MCP (y los scripts) no pasan por el zod del panel: el tope vive también en el servicio.
  it('el servicio también acota a 200 productos y 200 categorías (quita repetidos antes de contar)', async () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `x${i}`)

    await expect(updateLoyaltyConfig('v1', { stampEarnProductIds: ids(201) })).rejects.toThrow('Pueden dar sello hasta 200 productos')
    await expect(updateLoyaltyConfig('v1', { stampEarnCategoryIds: ids(201) })).rejects.toThrow('Pueden dar sello hasta 200 categorías')
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()

    // 200 justos pasan, y 300 entradas con sólo 200 distintas también (el tope es de ids distintos).
    await updateLoyaltyConfig('v1', { stampEarnProductIds: [...ids(200), ...ids(100)] })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
  })

  it("un id vacío del premio ('') se guarda como null, nunca como llave vacía", async () => {
    await updateLoyaltyConfig('v1', { stampRewardCategoryId: '', stampRewardProductId: '' } as any)

    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { stampRewardCategoryId: null, stampRewardProductId: null } }),
    )
    expect(prismaMock.product.findFirst).not.toHaveBeenCalled() // no busca un producto «»
  })
})

/**
 * Codex código r1 · H1 (hz:ca384958:D2): un premio configurado nunca vuelve a «lo más caro». Al guardar, no se acepta como premio lo que
 * nunca podría ser la pieza: un producto archivado, uno que se vende por peso o una categoría borrada.
 */
describe('H1 · el premio no acepta lo que ya no se vende', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true }))
    prismaMock.loyaltyConfig.update.mockImplementation((async ({ data }: any) => cfg(data)) as never)
    prismaMock.product.findMany.mockResolvedValue([] as never)
    catalogoSano()
  })

  it('un producto archivado ⇒ 400 «Ese producto ya no se vende: elige otro», sin guardar', async () => {
    prismaMock.product.findFirst.mockResolvedValue({ id: 'p-archivado', deletedAt: new Date(), soldByWeight: false } as never)
    await expect(updateLoyaltyConfig('v1', { stampRewardProductId: 'p-archivado' })).rejects.toThrow(
      new BadRequestError('Ese producto ya no se vende: elige otro'),
    )
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('un producto que se vende por peso ⇒ 400, sin guardar (nunca sería la pieza)', async () => {
    prismaMock.product.findFirst.mockResolvedValue({ id: 'p-jamon', deletedAt: null, soldByWeight: true } as never)
    await expect(updateLoyaltyConfig('v1', { stampRewardProductId: 'p-jamon' })).rejects.toThrow(
      new BadRequestError('Ese producto se vende por peso y no se puede regalar: elige otro'),
    )
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('un producto vivo y por pieza se guarda', async () => {
    prismaMock.product.findFirst.mockResolvedValue({ id: 'p-cafe', deletedAt: null, soldByWeight: false } as never)
    await updateLoyaltyConfig('v1', { stampRewardProductId: 'p-cafe' })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
  })

  it('una categoría borrada como premio ⇒ 400 «Esa categoría ya no existe: elige otra»', async () => {
    prismaMock.menuCategory.count.mockImplementation((async ({ where }: any) => (where.deletedAt ? 1 : 1)) as never)
    await expect(updateLoyaltyConfig('v1', { stampRewardCategoryId: 'c-borrada' })).rejects.toThrow(
      new BadRequestError('Esa categoría ya no existe: elige otra'),
    )
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })
})

/**
 * Codex código r1 · H3 (hz:ca384958:D2): dos guardados a la vez (el panel pone el producto; el MCP, la categoría) validaban la exclusión
 * contra la fila de ANTES y los dos guardaban. La exclusión se vuelve a validar con la fila leída bajo el candado (`FOR UPDATE`).
 */
describe('H3 · producto y categoría a la vez por dos guardados simultáneos', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true }))
    prismaMock.loyaltyConfig.update.mockImplementation((async ({ data }: any) => cfg(data)) as never)
    prismaMock.product.findFirst.mockResolvedValue({ id: 'p-cafe', deletedAt: null, soldByWeight: false } as never)
    prismaMock.product.findMany.mockResolvedValue([] as never)
    catalogoSano()
  })

  it('🔴 la fila bloqueada ya trae la categoría y el cuerpo manda el producto ⇒ 400 y no se escribe', async () => {
    // Antes del candado la fila estaba vacía (pasa la validación previa); bajo el candado, otro guardado ya puso la categoría.
    prismaMock.$queryRaw.mockResolvedValue([
      { active: true, pointsExpireDays: null, stampRewardProductId: null, stampRewardCategoryId: 'c-postres' },
    ] as never)

    await expect(updateLoyaltyConfig('v1', { stampRewardProductId: 'p-cafe' })).rejects.toThrow(
      new BadRequestError('Elige un producto o una categoría, no los dos: cámbialo en Lealtad › Tarjeta de sellos'),
    )
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('cambiar de uno al otro limpiando el anterior sigue pasando con la fila bloqueada', async () => {
    prismaMock.$queryRaw.mockResolvedValue([
      { active: true, pointsExpireDays: null, stampRewardProductId: null, stampRewardCategoryId: 'c-postres' },
    ] as never)
    await updateLoyaltyConfig('v1', { stampRewardProductId: 'p-cafe', stampRewardCategoryId: null })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
  })
})

/**
 * Ronda 2 de Codex r1 (hz:ca384958:D2): la guarda de H1 sólo aplica a lo que se ELIGE ahora. El panel nuevo reenvía el id guardado en
 * cada guardado: si el producto (o la categoría) del premio se archivó después de guardarlo, reenviarlo SIN CAMBIOS sigue guardando, y
 * apagar los sellos nunca se bloquea. Elegir uno archivado NUEVO sigue siendo 400.
 */
describe('Ronda 2 · reenviar el premio ya guardado que después se archivó', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    // Desde R2 se valida con la fila bloqueada: sin una distinta, es la misma que la leída (no la que dejó la prueba de H3).
    prismaMock.$queryRaw.mockResolvedValue(undefined as never)
    prismaMock.loyaltyConfig.update.mockImplementation((async ({ data }: any) => cfg(data)) as never)
    prismaMock.product.findMany.mockResolvedValue([] as never)
    prismaMock.product.findFirst.mockResolvedValue({ id: 'x', deletedAt: new Date('2026-11-01'), soldByWeight: false } as never)
    catalogoSano()
  })

  it('🔴 reenviar el mismo producto ya archivado ⇒ guarda', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true, stampRewardProductId: 'p-archivado' }))
    await updateLoyaltyConfig('v1', { stampRewardProductId: 'p-archivado', stampRewardCategoryId: null, stampRewardLabel: 'Café gratis' })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
  })

  it('🔴 apagar los sellos con él ⇒ guarda', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true, stampRewardProductId: 'p-archivado' }))
    await updateLoyaltyConfig('v1', { stampsEnabled: false, stampRewardProductId: 'p-archivado', stampRewardCategoryId: null })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
  })

  it('elegir uno archivado NUEVO ⇒ 400 como hoy', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true, stampRewardProductId: 'p-archivado' }))
    await expect(updateLoyaltyConfig('v1', { stampRewardProductId: 'p-otro-archivado' })).rejects.toThrow(
      new BadRequestError('Ese producto ya no se vende: elige otro'),
    )
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('🔴 la misma categoría ya borrada reenviada ⇒ guarda; una categoría borrada NUEVA ⇒ 400', async () => {
    prismaMock.menuCategory.count.mockImplementation((async ({ where }: any) =>
      where.deletedAt ? 1 : (where.id?.in?.length ?? 1)) as never)
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true, stampRewardCategoryId: 'c-borrada' }))

    await updateLoyaltyConfig('v1', { stampsEnabled: false, stampRewardCategoryId: 'c-borrada', stampRewardProductId: null })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)

    await expect(updateLoyaltyConfig('v1', { stampRewardCategoryId: 'c-otra-borrada' })).rejects.toThrow(
      new BadRequestError('Esa categoría ya no existe: elige otra'),
    )
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
  })
})

/**
 * Ronda 3 · R1 de Codex código r2 (hz:ca384958:D2): el panel reenvía las listas de «qué da sello» en cada guardado. Una categoría que se
 * borró (o un producto cuya fila ya no existe) DESPUÉS de guardarla no puede impedir guardar ni apagar: sólo lo AGREGADO respecto a lo
 * guardado pasa por la pertenencia y por «borrada». Agregar uno borrado NUEVO sigue en 400.
 */
describe('Ronda 3 · R1 · un id viejo de «qué da sello» no impide guardar ni apagar', () => {
  const GUARDADO = { stampsEnabled: true, stampEarnCategoryIds: ['c-borrada', 'c1'], stampEarnProductIds: ['p-sin-fila', 'p1'] }

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue(undefined as never) // sin fila bloqueada distinta: manda la leída
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg(GUARDADO))
    prismaMock.loyaltyConfig.update.mockImplementation((async ({ data }: any) => cfg(data)) as never)
    prismaMock.product.findMany.mockResolvedValue([] as never)
    // «c-borrada» y «c-otra-borrada» están borradas; «p-sin-fila» y «p-otro-sin-fila» ya no tienen fila.
    const borradas = ['c-borrada', 'c-otra-borrada']
    const sinFila = ['p-sin-fila', 'p-otro-sin-fila']
    prismaMock.menuCategory.count.mockImplementation((async ({ where }: any) =>
      where.deletedAt ? where.id.in.filter((id: string) => borradas.includes(id)).length : where.id.in.length) as never)
    prismaMock.product.count.mockImplementation(
      (async ({ where }: any) => where.id.in.filter((id: string) => !sinFila.includes(id)).length) as never,
    )
  })

  it('🔴 reenviar las listas con una categoría borrada y un producto sin fila ⇒ guarda', async () => {
    await updateLoyaltyConfig('v1', { stampEarnCategoryIds: ['c-borrada', 'c1'], stampEarnProductIds: ['p-sin-fila', 'p1'] })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
  })

  it('🔴 apagar los sellos con ellas ⇒ guarda', async () => {
    await updateLoyaltyConfig('v1', {
      stampsEnabled: false,
      stampEarnCategoryIds: ['c-borrada', 'c1'],
      stampEarnProductIds: ['p-sin-fila', 'p1'],
    })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
  })

  it('agregar una categoría borrada NUEVA ⇒ 400 como hoy', async () => {
    await expect(updateLoyaltyConfig('v1', { stampEarnCategoryIds: ['c-borrada', 'c1', 'c-otra-borrada'] })).rejects.toThrow(
      new BadRequestError('Una de las categorías elegidas ya fue borrada'),
    )
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('agregar un producto sin fila NUEVO ⇒ 400 como hoy', async () => {
    await expect(updateLoyaltyConfig('v1', { stampEarnProductIds: ['p-sin-fila', 'p1', 'p-otro-sin-fila'] })).rejects.toThrow(
      'Algún producto no existe o no es de este negocio',
    )
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })
})

/**
 * Ronda 3 · R2 de Codex código r2 (hz:ca384958:D2): «¿cambió el id?» y el estado final (premio completo, exclusión, ids nuevos) se
 * deciden con la fila leída BAJO el candado (`FOR UPDATE`), con el mismo validador. Con la fila de antes, un guardado que reenvía el
 * premio viejo archivado lo restauraba sobre el que otro acababa de poner, o prendía los sellos sin pieza.
 */
describe('Ronda 3 · R2 · guardados simultáneos: se valida con la fila bloqueada', () => {
  const filaBloqueada = (o: Record<string, unknown>) =>
    prismaMock.$queryRaw.mockResolvedValue([
      {
        active: true,
        pointsExpireDays: null,
        stampsEnabled: false,
        stampRewardType: 'FREE_PRODUCT',
        stampRewardValue: null,
        stampRewardProductId: null,
        stampRewardCategoryId: null,
        stampEarnProductIds: [],
        stampEarnCategoryIds: [],
        ...o,
      },
    ] as never)

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.loyaltyConfig.update.mockImplementation((async ({ data }: any) => cfg(data)) as never)
    prismaMock.product.findMany.mockResolvedValue([] as never)
    catalogoSano()
  })

  it('🔴 la fila bloqueada ya trae otro premio y el cuerpo reenvía el viejo archivado ⇒ 400', async () => {
    // Antes del candado, el premio guardado era el viejo (reenviarlo «sin cambios» pasaba); bajo el candado, otro guardado ya puso uno nuevo.
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true, stampRewardProductId: 'p-viejo' }))
    filaBloqueada({ stampsEnabled: true, stampRewardProductId: 'p-nuevo' })
    prismaMock.product.findFirst.mockResolvedValue({ id: 'p-viejo', deletedAt: new Date('2026-11-01'), soldByWeight: false } as never)

    await expect(updateLoyaltyConfig('v1', { stampRewardProductId: 'p-viejo', stampRewardCategoryId: null })).rejects.toThrow(
      new BadRequestError('Ese producto ya no se vende: elige otro'),
    )
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('🔴 la fila bloqueada quedó sin pieza y el cuerpo prende ⇒ 400 «Elige qué se regala»', async () => {
    // Antes del candado tenía su producto; bajo el candado, otro guardado (con la tarjeta apagada) quitó la pieza.
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: false, stampRewardProductId: 'p1' }))
    filaBloqueada({ stampsEnabled: false, stampRewardProductId: null })

    await expect(updateLoyaltyConfig('v1', { stampsEnabled: true, stampRewardCategoryId: null })).rejects.toThrow(
      new BadRequestError('Elige qué se regala'),
    )
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('con la fila bloqueada igual a la leída, reenviar el mismo premio archivado sigue guardando', async () => {
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true, stampRewardProductId: 'p-viejo' }))
    filaBloqueada({ stampsEnabled: true, stampRewardProductId: 'p-viejo' })
    prismaMock.product.findFirst.mockResolvedValue({ id: 'p-viejo', deletedAt: new Date('2026-11-01'), soldByWeight: false } as never)

    await updateLoyaltyConfig('v1', { stampRewardProductId: 'p-viejo', stampRewardCategoryId: null })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
  })
})

/**
 * Ronda 3 · R4 de Codex código r2 (hz:ca384958:D2): un producto PAUSADO (`active=false`, sin archivar) no sale en el catálogo de la caja:
 * elegirlo como premio NUEVO es 400, con el mismo texto que archivado. Reenviar el ya guardado que se pausó después sigue guardando, y
 * los premios ya ganados no cambian.
 */
describe('Ronda 3 · R4 · producto pausado como premio', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockResolvedValue(undefined as never)
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true, stampRewardProductId: 'p-pausado' }))
    prismaMock.loyaltyConfig.update.mockImplementation((async ({ data }: any) => cfg(data)) as never)
    prismaMock.product.findMany.mockResolvedValue([] as never)
    prismaMock.product.findFirst.mockResolvedValue({ id: 'x', active: false, deletedAt: null, soldByWeight: false } as never)
    catalogoSano()
  })

  it('🔴 elegir uno pausado NUEVO ⇒ 400 «Ese producto ya no se vende: elige otro»', async () => {
    await expect(updateLoyaltyConfig('v1', { stampRewardProductId: 'p-otro-pausado', stampRewardCategoryId: null })).rejects.toThrow(
      new BadRequestError('Ese producto ya no se vende: elige otro'),
    )
    expect(prismaMock.product.findFirst.mock.calls[0][0]).toMatchObject({ select: { active: true } })
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  it('reenviar el que se pausó después ⇒ guarda', async () => {
    await updateLoyaltyConfig('v1', { stampRewardProductId: 'p-pausado', stampRewardCategoryId: null })
    expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
  })
})
