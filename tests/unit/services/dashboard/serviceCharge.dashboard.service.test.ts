import { Prisma } from '@prisma/client'
import { createServiceCharge, listServiceChargeCatalog, updateServiceCharge } from '@/services/dashboard/serviceCharge.dashboard.service'
import { createServiceChargeBodySchema, updateServiceChargeBodySchema } from '@/schemas/dashboard/serviceCharge.schema'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { logAction } from '@/services/dashboard/activity-log.service'
import { prismaMock } from '../../../__helpers__/setup'

jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn().mockResolvedValue(undefined) }))

const VENUE = 'venue-1'
const STAFF = 'staff-1'
const VISTO = new Date('2026-12-23T18:00:00.000Z')
const fila = (over: Record<string, unknown> = {}) => ({
  id: 'sc-1',
  venueId: VENUE,
  name: 'Descorche',
  type: 'FIXED_AMOUNT',
  value: new Prisma.Decimal('250.0000'),
  taxable: true,
  autoApplyMinCovers: null,
  active: true,
  createdAt: VISTO,
  updatedAt: VISTO,
  ...over,
})

/** hz:bbceb700:D9 · el alta y la edición de los «Cobros por servicio» (descorche, servicio por grupo). */
describe('serviceCharge.dashboard.service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$transaction.mockImplementation(async (fn: any) => fn(prismaMock))
    prismaMock.serviceCharge.findMany.mockResolvedValue([])
    prismaMock.serviceCharge.findFirst.mockResolvedValue(fila())
    prismaMock.serviceCharge.findFirstOrThrow.mockResolvedValue(fila())
    prismaMock.serviceCharge.create.mockImplementation(async ({ data }: any) => fila({ ...data, value: new Prisma.Decimal(data.value) }))
    prismaMock.serviceCharge.updateMany.mockResolvedValue({ count: 1 })
  })

  describe('alta', () => {
    it('guarda el nombre limpio, el valor en pesos y siempre con IVA', async () => {
      const r = await createServiceCharge(
        VENUE,
        { name: '  Descorche   vino ', type: 'FIXED_AMOUNT', value: 250.5, taxable: false } as any,
        STAFF,
      )
      const { data } = prismaMock.serviceCharge.create.mock.calls[0][0]
      expect(data).toMatchObject({ venueId: VENUE, name: 'Descorche vino', type: 'FIXED_AMOUNT', taxable: true, autoApplyMinCovers: null })
      expect(data.value.toString()).toBe('250.5')
      expect(r).toMatchObject({ value: 250.5, active: true })
    })

    it('no deja dos activos con el mismo nombre, sin contar mayúsculas ni acentos', async () => {
      prismaMock.serviceCharge.findMany.mockResolvedValue([fila({ name: 'Servicio de Café' })])
      await expect(createServiceCharge(VENUE, { name: 'servicio de cafe', type: 'PERCENTAGE', value: 10 }, STAFF)).rejects.toThrow(
        ConflictError,
      )
      expect(prismaMock.serviceCharge.create).not.toHaveBeenCalled()
    })

    it('uno apagado con el mismo nombre no estorba', async () => {
      prismaMock.serviceCharge.findMany.mockResolvedValue([fila({ active: false })])
      await expect(createServiceCharge(VENUE, { name: 'Descorche', type: 'FIXED_AMOUNT', value: 300 }, STAFF)).resolves.toBeDefined()
    })

    it('se detiene en 50 por sucursal', async () => {
      prismaMock.serviceCharge.findMany.mockResolvedValue(Array.from({ length: 50 }, (_, i) => fila({ id: `x${i}`, name: `Cobro ${i}` })))
      await expect(createServiceCharge(VENUE, { name: 'Otro', type: 'PERCENTAGE', value: 10 }, STAFF)).rejects.toThrow(/50/)
    })

    it('revisa el nombre con el candado de la sucursal ya tomado y sólo en esa sucursal', async () => {
      await createServiceCharge(VENUE, { name: 'Pastel', type: 'FIXED_AMOUNT', value: 80 }, STAFF)
      expect(prismaMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(prismaMock.serviceCharge.findMany.mock.invocationCallOrder[0])
      expect(prismaMock.serviceCharge.findMany.mock.calls[0][0].where).toEqual({ venueId: VENUE })
    })

    it('deja su renglón en la bitácora', async () => {
      await createServiceCharge(VENUE, { name: 'Grupos', type: 'PERCENTAGE', value: 10, autoApplyMinCovers: 8 }, STAFF)
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'SERVICE_CHARGE_CREATED',
          staffId: STAFF,
          venueId: VENUE,
          data: expect.objectContaining({ name: 'Grupos', value: 10, autoApplyMinCovers: 8 }),
        }),
      )
    })
  })

  describe('edición', () => {
    it('escribe sólo si nadie lo cambió desde que lo vio', async () => {
      await updateServiceCharge(VENUE, 'sc-1', VISTO, { value: 300 }, STAFF)
      expect(prismaMock.serviceCharge.updateMany.mock.calls[0][0].where).toEqual({ id: 'sc-1', venueId: VENUE, updatedAt: VISTO })
      prismaMock.serviceCharge.updateMany.mockResolvedValue({ count: 0 })
      await expect(updateServiceCharge(VENUE, 'sc-1', VISTO, { value: 300 }, STAFF)).rejects.toThrow(/Alguien más cambió/)
    })

    it('el de otra sucursal no existe', async () => {
      prismaMock.serviceCharge.findFirst.mockResolvedValue(null)
      await expect(updateServiceCharge(VENUE, 'ajeno', VISTO, { value: 1 }, STAFF)).rejects.toThrow(NotFoundError)
    })

    it('reactivar revisa otra vez el nombre', async () => {
      prismaMock.serviceCharge.findFirst.mockResolvedValue(fila({ active: false }))
      prismaMock.serviceCharge.findMany.mockResolvedValue([fila({ active: false }), fila({ id: 'sc-2' })])
      await expect(updateServiceCharge(VENUE, 'sc-1', VISTO, { active: true }, STAFF)).rejects.toThrow(ConflictError)
    })

    it('apagar no revisa el nombre: siempre se puede', async () => {
      prismaMock.serviceCharge.findMany.mockResolvedValue([fila(), fila({ id: 'sc-2' })])
      await expect(updateServiceCharge(VENUE, 'sc-1', VISTO, { active: false }, STAFF)).resolves.toBeDefined()
    })

    it('pasar de pesos a % revisa el valor que queda, aunque no se mande', async () => {
      await expect(updateServiceCharge(VENUE, 'sc-1', VISTO, { type: 'PERCENTAGE' }, STAFF)).rejects.toThrow(BadRequestError)
      expect(prismaMock.serviceCharge.updateMany).not.toHaveBeenCalled()
    })

    it('vaciar «desde cuántas personas» lo deja a mano', async () => {
      prismaMock.serviceCharge.findFirst.mockResolvedValue(fila({ autoApplyMinCovers: 8 }))
      await updateServiceCharge(VENUE, 'sc-1', VISTO, { autoApplyMinCovers: null }, STAFF)
      expect(prismaMock.serviceCharge.updateMany.mock.calls[0][0].data).toEqual({ autoApplyMinCovers: null })
    })

    it('la bitácora dice lo de antes y lo de después', async () => {
      await updateServiceCharge(VENUE, 'sc-1', VISTO, { value: 300 }, STAFF)
      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({
          action: 'SERVICE_CHARGE_UPDATED',
          data: expect.objectContaining({ antes: { value: 250 }, despues: { value: 300 } }),
        }),
      )
    })
  })

  it('la lista trae también los apagados, con tope', async () => {
    prismaMock.serviceCharge.findMany.mockResolvedValue([fila(), fila({ id: 'sc-2', active: false })])
    const r = await listServiceChargeCatalog(VENUE)
    expect(r.map(x => x.active)).toEqual([true, false])
    expect(prismaMock.serviceCharge.findMany.mock.calls[0][0]).toMatchObject({ where: { venueId: VENUE }, take: expect.any(Number) })
  })

  describe('límites de lo que se captura', () => {
    const base = { name: 'X', type: 'PERCENTAGE' as const, value: 10 }
    it.each([
      ['% de 100', { ...base, value: 100 }, true],
      ['% de 101', { ...base, value: 101 }, false],
      ['% de 12.5', { ...base, value: 12.5 }, false],
      ['% de 0.5', { ...base, value: 0.5 }, false],
      ['cero', { ...base, value: 0 }, false],
      ['negativo', { ...base, value: -5 }, false],
      ['tres decimales', { ...base, type: 'FIXED_AMOUNT', value: 10.005 }, false],
      ['un centavo', { ...base, type: 'FIXED_AMOUNT', value: 0.01 }, true],
      ['99,999.99 pesos', { ...base, type: 'FIXED_AMOUNT', value: 99999.99 }, true],
      ['100,000 pesos', { ...base, type: 'FIXED_AMOUNT', value: 100000 }, false],
      ['texto', { ...base, value: '10' }, false],
      ['nombre en blanco', { ...base, name: '   ' }, false],
      ['nombre de 61', { ...base, name: 'x'.repeat(61) }, false],
      ['desde 1 persona', { ...base, autoApplyMinCovers: 1 }, true],
      ['desde 0 personas', { ...base, autoApplyMinCovers: 0 }, false],
      ['desde 2.5 personas', { ...base, autoApplyMinCovers: 2.5 }, false],
      ['desde 201 personas', { ...base, autoApplyMinCovers: 201 }, false],
      ['a mano', { ...base, autoApplyMinCovers: null }, true],
    ])('%s', (_caso, body, ok) => expect(createServiceChargeBodySchema.safeParse(body).success).toBe(ok))
    it.each([
      'Propina',
      'PROPINA 15%',
      'Servicio (propina sugerida)',
      'Própinas',
      'Tip',
      'Group gratuity',
      'Propina15%',
      'Propina_15',
      'Tip15',
    ])('«%s» es propina: no se guarda', name => {
      const alta = createServiceChargeBodySchema.safeParse({ name, type: 'PERCENTAGE', value: 15 })
      expect(alta.error?.issues[0].message).toMatch(/^La propina es voluntaria/)
      expect(updateServiceChargeBodySchema.safeParse({ expectedUpdatedAt: VISTO.toISOString(), name }).success).toBe(false)
    })
    it.each(['Servicio de grupo', 'Tipi para fiestas', 'Propinoteca', 'Descorche'])('«%s» sí', name =>
      expect(createServiceChargeBodySchema.safeParse({ name, type: 'PERCENTAGE', value: 15 }).success).toBe(true),
    )

    it('editar exige lo que vio quien edita, y algo que cambiar', () => {
      expect(updateServiceChargeBodySchema.safeParse({ value: 5 }).success).toBe(false)
      expect(updateServiceChargeBodySchema.safeParse({ expectedUpdatedAt: VISTO.toISOString() }).success).toBe(false)
      expect(updateServiceChargeBodySchema.safeParse({ expectedUpdatedAt: VISTO.toISOString(), value: 5 }).success).toBe(true)
    })
  })
})
