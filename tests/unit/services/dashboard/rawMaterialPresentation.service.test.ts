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

  // CEDIS fase 2 (hz:5e629f81:D4): lo que dice la remisión por cada caja, cono o kilo. Misma regla de conservar que el empaque vacío.
  describe('setPresentations — precio de surtido', () => {
    beforeEach(() => {
      prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'PIECE' })
      prismaMock.rawMaterialPresentation.deleteMany.mockResolvedValue({ count: 0 })
      prismaMock.rawMaterialPresentation.createMany.mockResolvedValue({ count: 1 })
      prismaMock.rawMaterialPresentation.findMany
        .mockResolvedValueOnce([{ name: 'caja', tareWeight: null, transferPrice: new Decimal(600) }])
        .mockResolvedValue([{ name: 'caja', factorToBase: new Decimal(360), tareWeight: null, transferPrice: new Decimal(600) }])
    })
    const guardado = () => (prismaMock.rawMaterialPresentation.createMany.mock.calls[0][0] as any).data[0].transferPrice

    it.each([
      ['lo guarda, en cualquier unidad', { transferPrice: 900.5 }, '900.5'],
      ['cero es un precio', { transferPrice: 0 }, '0'],
      ['sin el dato (pestaña vieja) CONSERVA el guardado', {}, '600'],
      ['null lo quita a propósito', { transferPrice: null }, null],
    ])('%s', async (_caso, campo, queda) => {
      await setPresentations(VENUE, RM, [{ name: 'caja', factorToBase: 360, ...campo }], 'staff-1')
      expect(guardado()).toBe(queda)
    })

    // Codex r2 #5: la pestaña abierta antes de que existiera el precio.
    it('cambiarle el nombre desde una pestaña vieja no borra el precio en silencio: pide recargar', async () => {
      await expect(setPresentations(VENUE, RM, [{ name: 'caja grande', factorToBase: 360 }], 'staff-1')).rejects.toMatchObject({
        statusCode: 409,
        message: expect.stringMatching(/«caja» tiene precio de surtido.*Recarga/),
      })
      expect(prismaMock.rawMaterialPresentation.deleteMany).not.toHaveBeenCalled()
      await setPresentations(VENUE, RM, [{ name: 'caja grande', factorToBase: 360, transferPrice: null }], 'staff-1')
      expect(guardado()).toBeNull()
    })

    // Codex r3 F: el panel ya no manda un precio que nadie tocó. Quitar la caja no es cambiarle el nombre.
    it('quitar una que tiene precio, dejando otra sin tocar, se guarda', async () => {
      prismaMock.rawMaterialPresentation.findMany.mockReset()
      prismaMock.rawMaterialPresentation.findMany
        .mockResolvedValueOnce([
          { name: 'caja', tareWeight: null, transferPrice: new Decimal(600) },
          { name: 'cono', tareWeight: null, transferPrice: new Decimal(60) },
        ])
        .mockResolvedValue([])
      await setPresentations(VENUE, RM, [{ name: 'cono', factorToBase: 30 }], 'staff-1')
      expect(guardado()).toBe('60')
    })

    // Codex r4 #4: quitar la caja y agregar otra, diciendo algún precio, no es la pestaña vieja.
    it('quitar una con precio y agregar otra, cambiando el precio de una tercera, se guarda', async () => {
      prismaMock.rawMaterialPresentation.findMany.mockReset()
      prismaMock.rawMaterialPresentation.findMany
        .mockResolvedValueOnce([
          { name: 'caja', factorToBase: new Decimal(360), tareWeight: null, transferPrice: new Decimal(840) },
          { name: 'cono', factorToBase: new Decimal(30), tareWeight: null, transferPrice: new Decimal(40) },
        ])
        .mockResolvedValue([])
      await setPresentations(
        VENUE,
        RM,
        [
          { name: 'costal', factorToBase: 10 },
          { name: 'cono', factorToBase: 30, transferPrice: 42 },
        ],
        'staff-1',
      )
      expect(guardado()).toBeNull()
    })

    // Codex r3 F y r4 #2: el panel reemplaza TODO, así que dice qué lista tenía a la vista.
    describe('con la lista que se tenía a la vista', () => {
      const enLaBase = (...filas: Record<string, unknown>[]) => {
        prismaMock.rawMaterialPresentation.findMany.mockReset()
        prismaMock.rawMaterialPresentation.findMany.mockResolvedValueOnce(filas).mockResolvedValue([])
      }
      const caja = { name: 'caja', factorToBase: 360, tareWeight: null, transferPrice: null }
      const enBase = { name: 'caja', factorToBase: new Decimal('360.000000'), tareWeight: null, transferPrice: null }
      const guardar = (quiere: Record<string, unknown>[], vio: Record<string, unknown>[]) =>
        setPresentations(VENUE, RM, quiere as never, 'staff-1', vio as never)

      it.each([
        [
          'otro le puso precio y aquí sólo cambia el nombre',
          [{ ...enBase, transferPrice: new Decimal(840) }],
          [{ ...caja, name: 'caja grande' }],
        ],
        ['otro cambió cuánto trae', [{ ...enBase, factorToBase: new Decimal(400) }], [{ ...caja, transferPrice: 600 }]],
        ['otro la hizo la de compra', [{ ...enBase, isPurchase: true }], [{ ...caja, transferPrice: 600 }]],
        ['otro agregó una', [enBase, { ...enBase, name: 'cono' }], [{ ...caja, transferPrice: 600 }]],
        ['otro la quitó', [], [{ ...caja, transferPrice: 600 }]],
      ])('%s: no guarda nada y lo dice', async (_caso, base, quiere) => {
        enLaBase(...base)
        await expect(guardar(quiere, [caja])).rejects.toMatchObject({ statusCode: 409, code: 'PRESENTATIONS_CHANGED' })
        expect(prismaMock.rawMaterialPresentation.deleteMany).not.toHaveBeenCalled()
      })

      it('si nadie la movió, guarda (también un cambio de nombre sin precio), sin importar el orden', async () => {
        enLaBase({ ...enBase, transferPrice: new Decimal('600.00') }, { ...enBase, name: 'cono' })
        await guardar(
          [{ ...caja, name: 'caja grande' }],
          [
            { ...caja, name: 'cono' },
            { ...caja, transferPrice: 600 },
          ],
        )
        expect(guardado()).toBeNull()
      })

      it('repetir el mismo guardado tras perder la respuesta no es un choque', async () => {
        enLaBase({ ...enBase, transferPrice: new Decimal(600) })
        await guardar([{ ...caja, transferPrice: 600 }], [caja])
        expect(guardado()).toBe('600')
      })

      // Codex r5 #1: la base guarda 6 decimales; lo tecleado con más no puede parecer el cambio de otra persona.
      it.each([
        ['cuánto trae', { factorToBase: 21.9605004 }, { factorToBase: new Decimal('21.960500') }],
        ['cuánto trae, a la mitad', { factorToBase: 21.9605005 }, { factorToBase: new Decimal('21.960501') }],
        ['el empaque', { tareWeight: 0.5000004 }, { tareWeight: new Decimal('0.500000') }],
      ])('repetirlo con más decimales de los que se guardan tampoco (%s)', async (_caso, tecleado, quedo) => {
        prismaMock.rawMaterial.findFirst.mockResolvedValue({ id: RM, unit: 'KILOGRAM' })
        enLaBase({ ...enBase, ...quedo })
        await expect(guardar([{ ...caja, ...tecleado }], [{ ...caja, factorToBase: 5 }])).resolves.toBeDefined()
      })
    })

    it('rechaza uno negativo sin borrar nada, y lo guardado queda en la bitácora', async () => {
      await expect(setPresentations(VENUE, RM, [{ name: 'caja', factorToBase: 360, transferPrice: -1 }], 'staff-1')).rejects.toThrow(
        /precio de surtido/i,
      )
      expect(prismaMock.rawMaterialPresentation.deleteMany).not.toHaveBeenCalled()
      await setPresentations(VENUE, RM, [{ name: 'caja', factorToBase: 360 }], 'staff-1')
      expect(logActionMock.mock.calls[0][0].data.presentations[0]).toEqual(expect.objectContaining({ transferPrice: '600' }))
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
