import { Decimal } from '@prisma/client/runtime/library'
import { prismaMock } from '@tests/__helpers__/setup'

const logActionMock = jest.fn().mockResolvedValue(undefined)
jest.mock('@/services/dashboard/activity-log.service', () => ({
  __esModule: true,
  logAction: (...args: unknown[]) => logActionMock(...args),
}))

import { getPresentationSet, listPresentations, setPresentations } from '@/services/dashboard/rawMaterialPresentation.service'

describe('rawMaterialPresentation.service', () => {
  const VENUE = 'venue-1'
  const RM = 'rm-huevo'

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  })

  describe('getPresentationSet — alimenta al resolver puro', () => {
    it('arma el set desde la unidad base + presentaciones', async () => {
      prismaMock.rawMaterial.findUnique.mockResolvedValue({
        unit: 'PIECE',
        presentations: [
          { name: 'caja', factorToBase: new Decimal(360) },
          { name: 'cono', factorToBase: new Decimal(30) },
        ],
      })

      const set = await getPresentationSet(RM)

      expect(set).toEqual({
        baseUnit: 'PIECE',
        presentations: [
          { name: 'caja', factorToBase: expect.anything() },
          { name: 'cono', factorToBase: expect.anything() },
        ],
      })
    })

    it('REGRESIÓN: insumo SIN presentaciones devuelve null (el caller sigue con convertUnit de hoy)', async () => {
      prismaMock.rawMaterial.findUnique.mockResolvedValue({ unit: 'KILOGRAM', presentations: [] })
      await expect(getPresentationSet(RM)).resolves.toBeNull()
    })

    it('insumo inexistente devuelve null, no revienta', async () => {
      prismaMock.rawMaterial.findUnique.mockResolvedValue(null)
      await expect(getPresentationSet(RM)).resolves.toBeNull()
    })
  })

  describe('setPresentations — reemplazo validado', () => {
    beforeEach(() => {
      prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'PIECE' })
      prismaMock.rawMaterialPresentation.deleteMany.mockResolvedValue({ count: 0 })
      prismaMock.rawMaterialPresentation.createMany.mockResolvedValue({ count: 2 })
      prismaMock.rawMaterialPresentation.findMany.mockResolvedValue([
        { id: 'p1', name: 'caja', factorToBase: new Decimal(360), isPurchase: true, isDefaultOut: false },
      ])
    })

    it('dos presentaciones no pueden venir de la misma: 400 sin tocar la base (hz:2f62da98:D2)', async () => {
      await expect(
        setPresentations(VENUE, RM, [
          { name: 'caja A', factorToBase: 360, previousName: 'caja' },
          { name: 'caja B', factorToBase: 180, previousName: 'caja' },
        ]),
      ).rejects.toMatchObject({ statusCode: 400 })
      expect(prismaMock.rawMaterialPresentation.deleteMany).not.toHaveBeenCalled()
    })

    it('REGRESIÓN: toma candado de fila del insumo ANTES de borrar (replace-all atómico)', async () => {
      // Sin el `FOR UPDATE`, dos guardados simultáneos del mismo insumo se
      // intercalan en READ COMMITTED y el resultado es la UNIÓN de ambos sets
      // en vez del reemplazo: una presentación borrada por el usuario "revive".
      const order: string[] = []
      prismaMock.$queryRaw.mockImplementation(async () => {
        order.push('lock')
        return []
      })
      prismaMock.rawMaterialPresentation.deleteMany.mockImplementation(async () => {
        order.push('delete')
        return { count: 0 }
      })

      await setPresentations(VENUE, RM, [{ name: 'caja', factorToBase: 360 }], 'staff-1')

      expect(prismaMock.$queryRaw).toHaveBeenCalled()
      expect(order).toEqual(['lock', 'delete'])
    })

    it('guarda el set y audita en ActivityLog', async () => {
      await setPresentations(
        VENUE,
        RM,
        [
          { name: 'caja', factorToBase: 360, isPurchase: true },
          { name: 'cono', factorToBase: 30 },
        ],
        'staff-1',
      )

      expect(prismaMock.rawMaterialPresentation.deleteMany).toHaveBeenCalledWith({ where: { rawMaterialId: RM, venueId: VENUE } })
      expect(prismaMock.rawMaterialPresentation.createMany).toHaveBeenCalled()
      expect(logActionMock).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'RAW_MATERIAL_PRESENTATIONS_UPDATED',
          entity: 'RawMaterial',
          entityId: RM,
          venueId: VENUE,
          staffId: 'staff-1',
        }),
      )
    })

    it('un set vacío limpia las presentaciones (vuelve al comportamiento legacy)', async () => {
      await setPresentations(VENUE, RM, [], 'staff-1')
      expect(prismaMock.rawMaterialPresentation.deleteMany).toHaveBeenCalled()
      expect(prismaMock.rawMaterialPresentation.createMany).not.toHaveBeenCalled()
    })

    it('VALIDA ANTES DE BORRAR: un factor inválido no toca la base', async () => {
      await expect(setPresentations(VENUE, RM, [{ name: 'caja', factorToBase: 0 }], 'staff-1')).rejects.toThrow(/mayor que cero/i)
      expect(prismaMock.rawMaterialPresentation.deleteMany).not.toHaveBeenCalled()
    })

    it('rechaza nombres duplicados sin borrar', async () => {
      await expect(
        setPresentations(
          VENUE,
          RM,
          [
            { name: 'caja', factorToBase: 360 },
            { name: 'caja', factorToBase: 12 },
          ],
          'staff-1',
        ),
      ).rejects.toThrow(/duplicada/i)
      expect(prismaMock.rawMaterialPresentation.deleteMany).not.toHaveBeenCalled()
    })

    it('rechaza dos unidades de compra', async () => {
      await expect(
        setPresentations(
          VENUE,
          RM,
          [
            { name: 'caja', factorToBase: 360, isPurchase: true },
            { name: 'cono', factorToBase: 30, isPurchase: true },
          ],
          'staff-1',
        ),
      ).rejects.toThrow(/una presentación puede ser la unidad de compra/i)
      expect(prismaMock.rawMaterialPresentation.deleteMany).not.toHaveBeenCalled()
    })

    it('TENANT ISOLATION: insumo de otro venue → 404 y cero writes', async () => {
      prismaMock.rawMaterial.findFirst.mockResolvedValue(null)
      await expect(setPresentations('venue-ajeno', RM, [{ name: 'caja', factorToBase: 360 }], 'staff-1')).rejects.toThrow(/no encontrado/i)
      expect(prismaMock.rawMaterialPresentation.deleteMany).not.toHaveBeenCalled()
      expect(logActionMock).not.toHaveBeenCalled()
    })
  })

  // CEDIS fase 1 (hz:8c61d087:D1): «Empaque vacío» = lo que pesa el empaque solo (el cartón de la caja), en la unidad base. Con él
  // el almacenista recibe pesando: bruto − empaques × empaque vacío = lo que entra.
  describe('setPresentations — empaque vacío (tara)', () => {
    const KG = 'KILOGRAM'
    beforeEach(() => {
      prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: KG })
      prismaMock.rawMaterialPresentation.deleteMany.mockResolvedValue({ count: 0 })
      prismaMock.rawMaterialPresentation.createMany.mockResolvedValue({ count: 1 })
    })
    const guardado = () => (prismaMock.rawMaterialPresentation.createMany.mock.calls[0][0] as any).data

    it('guarda el empaque vacío de una presentación de un insumo por peso', async () => {
      prismaMock.rawMaterialPresentation.findMany.mockResolvedValue([])
      await setPresentations(VENUE, RM, [{ name: 'caja', factorToBase: 21.9, tareWeight: 2 }], 'staff-1')
      expect(guardado()).toEqual([expect.objectContaining({ name: 'caja', tareWeight: '2' })])
    })

    it('sin el dato (pestaña vieja del panel o MCP) CONSERVA el empaque vacío ya guardado de esa presentación', async () => {
      // La pestaña vieja manda la lista completa sin `tareWeight`: el reemplazo no puede borrar en silencio lo que otro capturó.
      prismaMock.rawMaterialPresentation.findMany
        .mockResolvedValueOnce([{ name: 'caja', tareWeight: new Decimal(2) }])
        .mockResolvedValue([])
      await setPresentations(
        VENUE,
        RM,
        [
          { name: 'caja', factorToBase: 21.9 },
          { name: 'cono', factorToBase: 1.825 },
        ],
        'staff-1',
      )
      expect(guardado()).toEqual([
        expect.objectContaining({ name: 'caja', tareWeight: '2' }),
        expect.objectContaining({ name: 'cono', tareWeight: null }),
      ])
    })

    it('null lo quita a propósito', async () => {
      prismaMock.rawMaterialPresentation.findMany
        .mockResolvedValueOnce([{ name: 'caja', tareWeight: new Decimal(2) }])
        .mockResolvedValue([])
      await setPresentations(VENUE, RM, [{ name: 'caja', factorToBase: 21.9, tareWeight: null }], 'staff-1')
      expect(guardado()).toEqual([expect.objectContaining({ name: 'caja', tareWeight: null })])
    })

    it('rechaza empaque vacío en un insumo que NO se mide por peso, sin borrar nada', async () => {
      prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'PIECE' })
      await expect(setPresentations(VENUE, RM, [{ name: 'caja', factorToBase: 360, tareWeight: 2 }], 'staff-1')).rejects.toThrow(
        /sólo.*peso/i,
      )
      expect(prismaMock.rawMaterialPresentation.deleteMany).not.toHaveBeenCalled()
    })

    it('rechaza un empaque vacío negativo, sin borrar nada', async () => {
      await expect(setPresentations(VENUE, RM, [{ name: 'caja', factorToBase: 21.9, tareWeight: -1 }], 'staff-1')).rejects.toThrow(
        /empaque vacío/i,
      )
      expect(prismaMock.rawMaterialPresentation.deleteMany).not.toHaveBeenCalled()
    })

    it('REGRESIÓN: un insumo por pieza sin empaque vacío se guarda como siempre', async () => {
      prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'PIECE' })
      prismaMock.rawMaterialPresentation.findMany.mockResolvedValue([])
      await setPresentations(VENUE, RM, [{ name: 'caja', factorToBase: 360 }], 'staff-1')
      expect(guardado()).toEqual([expect.objectContaining({ name: 'caja', tareWeight: null })])
    })
  })

  describe('listPresentations', () => {
    it('filtra por venue (tenant isolation)', async () => {
      prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'PIECE' })
      prismaMock.rawMaterialPresentation.findMany.mockResolvedValue([])

      await listPresentations(VENUE, RM)

      expect(prismaMock.rawMaterialPresentation.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { rawMaterialId: RM, venueId: VENUE } }),
      )
    })
  })
})
