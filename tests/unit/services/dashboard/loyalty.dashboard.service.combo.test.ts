/**
 * Tarjeta de sellos, fase 2 (hz:ca384958:D3), S1: el premio combo (2 a 5 partes) en la configuración, cerrado hasta el encendido.
 * Las reglas viven en `updateLoyaltyConfig` / `validarProgramaDeSellos`: por ahí entran el panel y la vista previa del MCP.
 */
import { Decimal } from '@prisma/client/runtime/library'
import { Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('../../../../src/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('../../../../src/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn().mockResolvedValue(true) }))

import {
  getLoyaltyConfig,
  updateLoyaltyConfig,
  validarProgramaDeSellos,
} from '../../../../src/services/dashboard/loyalty.dashboard.service'
import { logAction } from '../../../../src/services/dashboard/activity-log.service'
import { COMBO_MIN_APP_VERSION } from '../../../../src/services/loyalty/cajasDeLaTarjetaDeSellos'

const cfg = (o: Record<string, unknown> = {}) =>
  ({
    id: 'c',
    venueId: 'v1',
    active: true,
    pointsPerDollar: new Decimal(1),
    redemptionRate: new Decimal(0.01),
    stampsEnabled: true,
    stampRewardType: 'FREE_PRODUCT',
    stampRewardValue: null,
    stampRewardProductId: null,
    stampRewardCategoryId: null,
    stampRewardParts: null,
    ...o,
  }) as any

const PAN = { tipo: 'PRODUCTO', productId: 'p-pan' }
const CAFES = { tipo: 'CATEGORIA', categoryId: 'c-cafes' }
const COMBO = [PAN, CAFES]

type ProductoFila = { id: string; active?: boolean; deletedAt?: Date | null; soldByWeight?: boolean }
/** Los productos del negocio que la prueba dice; el resto «no existe». */
const productosDelNegocio = (filas: ProductoFila[]) =>
  prismaMock.product.findMany.mockImplementation((async ({ where }: any) =>
    where?.id?.in
      ? filas.filter(f => where.id.in.includes(f.id)).map(f => ({ active: true, deletedAt: null, soldByWeight: false, name: f.id, ...f }))
      : []) as never)
const catalogoSano = () => {
  prismaMock.menuCategory.count.mockImplementation((async ({ where }: any) =>
    where.deletedAt || where.active === false ? 0 : where.id.in.length) as never)
}
const datosEscritos = () => (prismaMock.loyaltyConfig.update.mock.calls[0][0] as any).data

const MINIMAS = { ...COMBO_MIN_APP_VERSION }
const encender = () => Object.assign(COMBO_MIN_APP_VERSION, { POS_ANDROID: '2.26.0', POS_DESKTOP: '2.26.0' })

describe('combo en la configuración', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$queryRaw.mockReset()
    Object.assign(COMBO_MIN_APP_VERSION, MINIMAS)
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg())
    prismaMock.loyaltyConfig.update.mockImplementation((async ({ data }: any) => cfg(data)) as never)
    prismaMock.terminal.groupBy.mockResolvedValue([] as never)
    prismaMock.terminal.findMany.mockResolvedValue([] as never)
    productosDelNegocio([{ id: 'p-pan' }, { id: 'p-nuevo' }])
    prismaMock.product.findFirst.mockResolvedValue({ id: 'p-nuevo', active: true, deletedAt: null, soldByWeight: false } as never)
    catalogoSano()
  })
  afterAll(() => Object.assign(COMBO_MIN_APP_VERSION, MINIMAS))

  it('con la mínima en null rechaza el combo aunque no haya cajas activas', async () => {
    Object.assign(COMBO_MIN_APP_VERSION, { POS_ANDROID: null, POS_DESKTOP: null })
    await expect(updateLoyaltyConfig('v1', { stampRewardParts: COMBO as any }, 'staff-1')).rejects.toMatchObject({
      message: 'Los combos todavía no están disponibles',
      code: 'STAMP_COMBO_NOT_AVAILABLE',
    })
    expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
  })

  describe('con la mínima puesta (después del encendido)', () => {
    beforeEach(encender)

    it('guarda un combo de producto + categoría y lo devuelve con sus nombres', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampRewardProductId: 'p-viejo' }))
      await updateLoyaltyConfig('v1', { stampRewardParts: COMBO as any }, 'staff-1')
      // Excluyente: el producto suelto que había se limpia con el combo.
      expect(datosEscritos()).toEqual({ stampRewardParts: COMBO, stampRewardProductId: null })

      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampRewardParts: COMBO }))
      prismaMock.product.findMany.mockResolvedValue([{ id: 'p-pan', name: 'Pan', deletedAt: null }] as never)
      prismaMock.menuCategory.findMany.mockResolvedValue([{ id: 'c-cafes', name: 'Cafés', deletedAt: null }] as never)
      const lectura = await getLoyaltyConfig('v1')
      expect(lectura.stampRewardParts).toEqual([
        { tipo: 'PRODUCTO', productId: 'p-pan', name: 'Pan', archived: false },
        { tipo: 'CATEGORIA', categoryId: 'c-cafes', name: 'Cafés', archived: false },
      ])
    })

    it('rechaza combo y stampRewardProductId (o categoría) en la MISMA edición', async () => {
      await expect(updateLoyaltyConfig('v1', { stampRewardParts: COMBO as any, stampRewardProductId: 'p-nuevo' })).rejects.toThrow(
        'Elige un producto, una categoría o un combo, no varios',
      )
      await expect(updateLoyaltyConfig('v1', { stampRewardParts: COMBO as any, stampRewardCategoryId: 'c-cafes' })).rejects.toThrow(
        'Elige un producto, una categoría o un combo, no varios',
      )
      // Con null (limpiarlos) sí pasa.
      await updateLoyaltyConfig('v1', { stampRewardParts: COMBO as any, stampRewardProductId: null, stampRewardCategoryId: null })
      expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
    })

    it('un combo sólo va con «Un producto gratis»', async () => {
      await expect(updateLoyaltyConfig('v1', { stampRewardParts: COMBO as any, stampRewardType: 'PERCENTAGE' as any })).rejects.toThrow()
      expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
    })

    it('con un combo guardado, una edición con stampRewardProductId y sin stampRewardParts (el MCP certificado) quita el combo, también en la vista previa', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampRewardParts: COMBO }))
      await updateLoyaltyConfig('v1', { stampRewardProductId: 'p-nuevo' }, 'staff-1')
      expect(datosEscritos()).toEqual({ stampRewardProductId: 'p-nuevo', stampRewardParts: Prisma.DbNull })

      // La vista previa del MCP llama al mismo validador y lee de su resultado qué va a pasar con el combo.
      const previa = await validarProgramaDeSellos(
        'v1',
        { stampRewardProductId: 'p-nuevo' },
        async () => cfg({ stampRewardParts: COMBO }),
        prismaMock as any,
      )
      expect(previa.stampRewardParts).toBeNull()
      const intacta = await validarProgramaDeSellos(
        'v1',
        { stampRewardLabel: 'x' },
        async () => cfg({ stampRewardParts: COMBO }),
        prismaMock as any,
      )
      expect(intacta.stampRewardParts).toBeUndefined()
    })

    it('cambiar a FIXED_AMOUNT o PERCENTAGE quita el combo', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampRewardParts: COMBO }))
      await updateLoyaltyConfig('v1', { stampRewardType: 'FIXED_AMOUNT' as any, stampRewardValue: 20 })
      expect(datosEscritos()).toMatchObject({ stampRewardParts: Prisma.DbNull })
      prismaMock.loyaltyConfig.update.mockClear()
      await updateLoyaltyConfig('v1', { stampRewardType: 'PERCENTAGE' as any, stampRewardValue: 10 })
      expect(datosEscritos()).toMatchObject({ stampRewardParts: Prisma.DbNull })
    })

    it('una edición que no toca el premio conserva el combo y no pasa por el candado de encendido', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampRewardParts: COMBO }))
      prismaMock.terminal.groupBy.mockResolvedValue([{ type: 'POS_IOS', version: '1.0', _count: { _all: 1 } }] as never)
      await updateLoyaltyConfig('v1', { stampRewardLabel: 'Combo del día', stampsRequired: 8 })
      expect(datosEscritos()).toEqual({ stampRewardLabel: 'Combo del día', stampsRequired: 8 })
      expect(prismaMock.terminal.groupBy).not.toHaveBeenCalled()
    })

    it('rechaza un combo de 1 o de 6 partes', async () => {
      await expect(updateLoyaltyConfig('v1', { stampRewardParts: [PAN] as any })).rejects.toThrow('Un combo lleva de 2 a 5 partes')
      await expect(updateLoyaltyConfig('v1', { stampRewardParts: Array(6).fill(PAN) as any })).rejects.toThrow(
        'Un combo lleva de 2 a 5 partes',
      )
      expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
    })

    it('rechaza una parte de otro negocio, pausada, archivada o por peso SÓLO si es nueva respecto a lo guardado', async () => {
      const con = (p: ProductoFila) => {
        productosDelNegocio([{ id: 'p-pan' }, p])
        return updateLoyaltyConfig('v1', { stampRewardParts: [PAN, { tipo: 'PRODUCTO', productId: p.id }] as any })
      }
      await expect(updateLoyaltyConfig('v1', { stampRewardParts: [PAN, { tipo: 'PRODUCTO', productId: 'ajeno' }] as any })).rejects.toThrow(
        'El producto del premio no pertenece a este negocio',
      )
      await expect(con({ id: 'p-pausado', active: false })).rejects.toThrow('Ese producto ya no se vende')
      await expect(con({ id: 'p-archivado', deletedAt: new Date() })).rejects.toThrow('Ese producto ya no se vende')
      await expect(con({ id: 'p-peso', soldByWeight: true })).rejects.toThrow('por peso')
      prismaMock.menuCategory.count.mockImplementation((async ({ where }: any) => (where.deletedAt ? 1 : where.id.in.length)) as never)
      await expect(
        updateLoyaltyConfig('v1', { stampRewardParts: [PAN, { tipo: 'CATEGORIA', categoryId: 'c-borrada' }] as any }),
      ).rejects.toThrow('Esa categoría ya no existe')
      // Codex r2 #2: una categoría pausada (inactiva) tampoco entra como parte nueva.
      prismaMock.menuCategory.count.mockImplementation((async ({ where }: any) =>
        where.active === false ? 1 : where.deletedAt ? 0 : where.id.in.length) as never)
      await expect(
        updateLoyaltyConfig('v1', { stampRewardParts: [PAN, { tipo: 'CATEGORIA', categoryId: 'c-pausada' }] as any }),
      ).rejects.toThrow('Esa categoría está pausada')
      prismaMock.menuCategory.count.mockResolvedValue(0 as never)
      await expect(
        updateLoyaltyConfig('v1', { stampRewardParts: [PAN, { tipo: 'CATEGORIA', categoryId: 'c-ajena' }] as any }),
      ).rejects.toThrow()
      expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()

      // Lo que YA estaba guardado no se vuelve a juzgar: el panel reenvía el combo y el pan pudo archivarse después.
      catalogoSano()
      productosDelNegocio([{ id: 'p-pan', deletedAt: new Date(), active: false }, { id: 'p-nuevo' }])
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampRewardParts: COMBO }))
      await updateLoyaltyConfig('v1', { stampRewardParts: [PAN, CAFES, { tipo: 'PRODUCTO', productId: 'p-nuevo' }] as any })
      expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
    })

    it('Codex r3 #2: repetir una parte ya guardada cuenta como NUEVA cada vez que pasa de las que había (categoría pausada o producto archivado)', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampRewardParts: COMBO }))
      prismaMock.$queryRaw.mockResolvedValue([cfg({ stampRewardParts: COMBO })] as never)
      prismaMock.menuCategory.count.mockImplementation((async ({ where }: any) =>
        where.active === false ? 1 : where.deletedAt ? 0 : where.id.in.length) as never)
      await expect(updateLoyaltyConfig('v1', { stampRewardParts: [PAN, CAFES, CAFES] as any })).rejects.toThrow(
        'Esa categoría está pausada',
      )
      productosDelNegocio([{ id: 'p-pan', deletedAt: new Date() }])
      await expect(updateLoyaltyConfig('v1', { stampRewardParts: [PAN, PAN, CAFES] as any })).rejects.toThrow('Ese producto ya no se vende')
      expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
      // Reenviar las mismas, aunque estén pausadas o archivadas, sigue guardando.
      await updateLoyaltyConfig('v1', { stampRewardParts: [CAFES, PAN] as any })
      expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
    })

    it('valida el estado final bajo el candado', async () => {
      // Antes del candado no había combo; bajo el candado otro ya guardó este mismo (con el pan archivado): no es «nuevo».
      productosDelNegocio([{ id: 'p-pan', deletedAt: new Date() }])
      prismaMock.$queryRaw.mockResolvedValue([cfg({ stampRewardParts: COMBO })] as never)
      await updateLoyaltyConfig('v1', { stampRewardParts: COMBO as any })
      expect(prismaMock.$queryRaw).toHaveBeenCalled()
      expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
      // Y las partes iguales a las guardadas bajo el candado no cuentan como cambio: no pasan por el candado de encendido.
      expect(prismaMock.terminal.groupBy).not.toHaveBeenCalled()
    })

    it('con una caja vieja activa rechaza con la lista y la mínima y no escribe', async () => {
      prismaMock.terminal.groupBy.mockResolvedValue([
        { type: 'POS_ANDROID', version: '2.26.1', _count: { _all: 2 } },
        { type: 'POS_ANDROID', version: '2.25.60', _count: { _all: 1 } },
      ] as never)
      prismaMock.terminal.findMany.mockResolvedValue([{ name: 'Barra', type: 'POS_ANDROID', version: '2.25.60' }] as never)
      const error: any = await updateLoyaltyConfig('v1', { stampRewardParts: COMBO as any }).catch(e => e)
      expect(error.code).toBe('STAMP_COMBO_OUTDATED_TERMINALS')
      expect(error.message).toBe('Actualiza estas cajas antes de guardar un combo: Barra')
      expect(error.details).toEqual({
        cajas: [{ name: 'Barra', platform: 'POS_ANDROID', appVersion: '2.25.60' }],
        minVersion: { POS_ANDROID: '2.26.0', POS_IOS: null, POS_DESKTOP: '2.26.0' },
        total: 1,
      })
      expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
    })

    it('con 250 cajas al día y una vieja que no cabría en la lista de 200 también rechaza y la nombra', async () => {
      prismaMock.terminal.groupBy.mockResolvedValue([
        { type: 'POS_ANDROID', version: '2.26.1', _count: { _all: 250 } },
        { type: 'POS_DESKTOP', version: '2.25.1-escritorio', _count: { _all: 1 } },
      ] as never)
      prismaMock.terminal.findMany.mockResolvedValue([{ name: 'Zeta', type: 'POS_DESKTOP', version: '2.25.1-escritorio' }] as never)
      await expect(updateLoyaltyConfig('v1', { stampRewardParts: COMBO as any })).rejects.toThrow('Zeta')
    })

    it('apagar y volver a prender Sellos con un combo guardado y una caja vieja activa rechaza', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: false, stampRewardParts: COMBO }))
      prismaMock.terminal.groupBy.mockResolvedValue([{ type: 'POS_ANDROID', version: '2.25.60', _count: { _all: 1 } }] as never)
      prismaMock.terminal.findMany.mockResolvedValue([{ name: 'Barra', type: 'POS_ANDROID', version: '2.25.60' }] as never)
      await expect(updateLoyaltyConfig('v1', { stampsEnabled: true })).rejects.toMatchObject({ code: 'STAMP_COMBO_OUTDATED_TERMINALS' })
      expect(prismaMock.loyaltyConfig.update).not.toHaveBeenCalled()
      // Y apagarlo nunca se bloquea.
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampsEnabled: true, stampRewardParts: COMBO }))
      await updateLoyaltyConfig('v1', { stampsEnabled: false })
      expect(prismaMock.loyaltyConfig.update).toHaveBeenCalledTimes(1)
    })

    it('una caja no vista en 30 días no cuenta, y una iOS activa sí', async () => {
      await updateLoyaltyConfig('v1', { stampRewardParts: COMBO as any }) // la consulta no trae las inactivas: groupBy vacío
      const where = (prismaMock.terminal.groupBy.mock.calls[0][0] as any).where
      expect(where.lastHeartbeat.gte).toBeInstanceOf(Date)
      expect(where.status).toEqual({ not: 'RETIRED' })

      prismaMock.terminal.groupBy.mockResolvedValue([{ type: 'POS_IOS', version: '1.15.12', _count: { _all: 1 } }] as never)
      prismaMock.terminal.findMany.mockResolvedValue([{ name: 'iPad', type: 'POS_IOS', version: '1.15.12' }] as never)
      await expect(updateLoyaltyConfig('v1', { stampRewardParts: [PAN, CAFES, PAN] as any })).rejects.toMatchObject({
        code: 'STAMP_COMBO_OUTDATED_TERMINALS',
      })
    })

    it('cambiar el combo después no toca un premio ya nacido', async () => {
      const congeladas = [{ tipo: 'PRODUCTO', productId: 'p-pan', nombre: 'Pan' }]
      const premio = { id: 'rw1', status: 'PENDING', parts: congeladas }
      prismaMock.stampReward.findUnique.mockResolvedValue(premio as never)
      prismaMock.stampReward.findFirst.mockResolvedValue(premio as never)
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampRewardParts: COMBO }))
      const otro = [PAN, { tipo: 'PRODUCTO', productId: 'p-nuevo' }]

      await updateLoyaltyConfig('v1', { stampRewardParts: otro as any }, 'staff-1')

      expect(datosEscritos()).toEqual({ stampRewardParts: otro })
      expect(prismaMock.stampReward.update).not.toHaveBeenCalled()
      expect(prismaMock.stampReward.updateMany).not.toHaveBeenCalled()
      expect(premio.parts).toBe(congeladas)
    })

    it('guardar el combo deja ActivityLog con staffId y las partes antes y después', async () => {
      await updateLoyaltyConfig('v1', { stampRewardParts: COMBO as any }, 'staff-1')
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          staffId: 'staff-1',
          data: expect.objectContaining({ stampRewardParts: { antes: null, despues: COMBO } }),
        }),
      )
    })

    it('stampRewardParts: null quita el combo (sin candado)', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue(cfg({ stampRewardParts: COMBO }))
      prismaMock.terminal.groupBy.mockResolvedValue([{ type: 'POS_IOS', version: '1.0', _count: { _all: 1 } }] as never)
      await updateLoyaltyConfig('v1', { stampRewardParts: null }, 'staff-1')
      expect(datosEscritos()).toEqual({ stampRewardParts: Prisma.DbNull })
      expect(prismaMock.terminal.groupBy).not.toHaveBeenCalled()
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ stampRewardParts: { antes: COMBO, despues: null } }) }),
      )
    })
  })
})
