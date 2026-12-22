import { Prisma } from '@prisma/client'
import {
  resolveTenderForCharge,
  computeTenderCommission,
  normalizeTenderName,
  SYSTEM_TENDER_SEEDS,
  ensureSystemTenderTypes,
  createTenderType,
  updateTenderType,
  listTenderTypes,
} from '@/services/dashboard/tenderType.dashboard.service'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { prismaMock } from '../../../__helpers__/setup'
import { logAction } from '@/services/dashboard/activity-log.service'

jest.mock('@/services/dashboard/activity-log.service', () => ({
  __esModule: true,
  logAction: jest.fn().mockResolvedValue(undefined),
}))

const VENUE = 'venue-1'
const STAFF = 'staff-1'

/**
 * VenueTenderType catalog (slice A1) — the invariants here were the exact NO-GO findings
 * of the v1–v4 adversarial audits, so every one of them gets a regression test:
 * custom rows can NEVER pick their own baseMethod (always OTHER), money-semantic edits
 * append an immutable revision row in the SAME transaction, '99' is not a valid SAT
 * forma, system rows are immutable in their money semantics, and every lookup is
 * venue-scoped (composite identity).
 */
describe('tenderType.dashboard.service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.venueTenderType.create.mockImplementation(async (args: any) => ({ id: 'tt-1', revision: 1, ...args.data }))
    prismaMock.venueTenderTypeRevision.create.mockResolvedValue({ id: 'rev-1' })
    prismaMock.venueTenderType.count.mockResolvedValue(0)
    prismaMock.venueTenderType.findFirst.mockResolvedValue(null)
    prismaMock.venueTenderType.findMany.mockResolvedValue([])
    prismaMock.venueTenderType.updateMany.mockResolvedValue({ count: 1 })
  })

  describe('normalizeTenderName', () => {
    it('lowercases, trims, strips accents and collapses inner spaces', () => {
      expect(normalizeTenderName('  Über  Eats ')).toBe('uber eats')
      expect(normalizeTenderName('Tarjeta de crédito')).toBe('tarjeta de credito')
      expect(normalizeTenderName('UBER EATS')).toBe(normalizeTenderName('uber eats'))
    })
  })

  describe('createTenderType', () => {
    it('custom rows ALWAYS get baseMethod OTHER and a server-computed normalizedName', async () => {
      // Even a hostile caller passing baseMethod must not be able to override it.
      await createTenderType(VENUE, { name: '  Uber  Eats ', baseMethod: 'BANK_TRANSFER' } as any, STAFF)

      const data = prismaMock.venueTenderType.create.mock.calls[0][0].data
      expect(data.baseMethod).toBe('OTHER')
      expect(data.isSystem).toBe(false)
      expect(data.name).toBe('Uber Eats')
      expect(data.normalizedName).toBe('uber eats')
      expect(data.revision).toBe(1)
    })

    it('appends the frozen revision row (revision 1) in the same transaction', async () => {
      await createTenderType(VENUE, { name: 'Vale de despensa', countsAsPhysicalCash: true, satFormaPago: '05' }, STAFF)

      expect(prismaMock.$transaction).toHaveBeenCalled()
      const rev = prismaMock.venueTenderTypeRevision.create.mock.calls[0][0].data
      expect(rev).toMatchObject({
        venueId: VENUE,
        tenderTypeId: 'tt-1',
        revision: 1,
        countsAsPhysicalCash: true,
        satFormaPago: '05',
        createdBy: STAFF,
      })
    })

    it("rejects satFormaPago '99' and codes outside the SAT catalog", async () => {
      await expect(createTenderType(VENUE, { name: 'X', satFormaPago: '99' })).rejects.toThrow(BadRequestError)
      await expect(createTenderType(VENUE, { name: 'X', satFormaPago: '77' })).rejects.toThrow(BadRequestError)
      expect(prismaMock.venueTenderType.create).not.toHaveBeenCalled()
    })

    // hz:e1c9f36f:D4 (Codex r2 #2): la 31 dice que le pagaron a un intermediario; si el dinero entra al cajón, lo cobró el negocio.
    it('🔴 la 31 no va con «Entra al cajón de efectivo»: ni al crear ni al editar una de las dos cosas', async () => {
      const aviso = /Intermediario de pagos.*cajón/
      await expect(createTenderType(VENUE, { name: 'Rappi', countsAsPhysicalCash: true, satFormaPago: '31' })).rejects.toThrow(aviso)
      await expect(
        createTenderType(VENUE, { name: 'Rappi efectivo', countsAsPhysicalCash: true, satFormaPago: '01' }),
      ).resolves.toBeDefined()
      const rappi = {
        id: 'tt-1',
        venueId: VENUE,
        isSystem: false,
        revision: 1,
        name: 'Rappi',
        countsAsPhysicalCash: false,
        satFormaPago: '31',
      }
      prismaMock.venueTenderType.findFirst.mockResolvedValue(rappi as any)
      await expect(updateTenderType(VENUE, 'tt-1', 1, { countsAsPhysicalCash: true })).rejects.toThrow(aviso)
      await expect(updateTenderType(VENUE, 'tt-1', 1, { countsAsPhysicalCash: true, satFormaPago: '01' })).resolves.toBeDefined()
      await expect(updateTenderType(VENUE, 'tt-1', 1, { commissionPercent: 28 })).resolves.toBeDefined()
      prismaMock.venueTenderType.findFirst.mockResolvedValue({ ...rappi, countsAsPhysicalCash: true, satFormaPago: null } as any)
      await expect(updateTenderType(VENUE, 'tt-1', 1, { satFormaPago: '31' })).rejects.toThrow(aviso)
    })

    it('rejects commissionPercent outside 0..100', async () => {
      await expect(createTenderType(VENUE, { name: 'X', commissionPercent: 101 })).rejects.toThrow(BadRequestError)
      await expect(createTenderType(VENUE, { name: 'X', commissionPercent: -1 })).rejects.toThrow(BadRequestError)
    })

    it('maps the unique-name violation (P2002) to a ConflictError', async () => {
      prismaMock.venueTenderType.create.mockRejectedValue({ code: 'P2002' })

      await expect(createTenderType(VENUE, { name: 'Uber Eats' })).rejects.toThrow(ConflictError)
    })

    it('writes the audit trail entry', async () => {
      await createTenderType(VENUE, { name: 'Rappi' }, STAFF)

      expect(logAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'TENDER_TYPE_CREATED', entity: 'VenueTenderType', venueId: VENUE, staffId: STAFF }),
      )
    })
  })

  describe('updateTenderType', () => {
    const existingCustom = {
      id: 'tt-1',
      venueId: VENUE,
      isSystem: false,
      revision: 3,
      name: 'Uber Eats',
      countsAsPhysicalCash: false,
      captureTip: true,
      commissionPercent: null,
      satFormaPago: null,
    }

    it('is venue-scoped: a tender from another venue is NotFound, never touched', async () => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue(null)

      await expect(updateTenderType('venue-OTRO', 'tt-1', 3, { name: 'Hack' })).rejects.toThrow(NotFoundError)
      expect(prismaMock.venueTenderType.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'tt-1', venueId: 'venue-OTRO' } }),
      )
      expect(prismaMock.venueTenderType.updateMany).not.toHaveBeenCalled()
    })

    it('money-semantic edit: optimistic precondition on revision, bump, and frozen revision row', async () => {
      prismaMock.venueTenderType.findFirst
        .mockResolvedValueOnce(existingCustom as any) // existence check
        .mockResolvedValueOnce({ ...existingCustom, revision: 4, commissionPercent: '30.00' } as any) // re-read after bump
      await updateTenderType(VENUE, 'tt-1', 3, { commissionPercent: 30 }, STAFF)

      const um = prismaMock.venueTenderType.updateMany.mock.calls[0][0]
      expect(um.where).toMatchObject({ id: 'tt-1', venueId: VENUE, revision: 3 })
      expect(um.data.revision).toEqual({ increment: 1 })
      const rev = prismaMock.venueTenderTypeRevision.create.mock.calls[0][0].data
      expect(rev).toMatchObject({ tenderTypeId: 'tt-1', revision: 4, createdBy: STAFF })
    })

    it('presentation-only edit (order/section/showOnPos/active) does NOT bump nor append a revision', async () => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue(existingCustom as any)

      await updateTenderType(VENUE, 'tt-1', 3, { displayOrder: 7, posSection: 'PRIMARY' as any, active: false })

      const um = prismaMock.venueTenderType.updateMany.mock.calls[0][0]
      expect(um.data.revision).toBeUndefined()
      expect(prismaMock.venueTenderTypeRevision.create).not.toHaveBeenCalled()
    })

    it('a concurrent edit loses the optimistic race and gets a 409, not a silent overwrite', async () => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue(existingCustom as any)
      prismaMock.venueTenderType.updateMany.mockResolvedValue({ count: 0 })

      await expect(updateTenderType(VENUE, 'tt-1', 3, { name: 'Nuevo' })).rejects.toThrow(ConflictError)
      expect(prismaMock.venueTenderTypeRevision.create).not.toHaveBeenCalled()
    })

    it('system rows reject money-semantic edits but allow presentation edits', async () => {
      const system = { ...existingCustom, isSystem: true, name: 'Efectivo' }
      prismaMock.venueTenderType.findFirst.mockResolvedValue(system as any)

      await expect(updateTenderType(VENUE, 'tt-1', 3, { name: 'Cash money' })).rejects.toThrow(BadRequestError)
      await expect(updateTenderType(VENUE, 'tt-1', 3, { commissionPercent: 5 })).rejects.toThrow(BadRequestError)

      await updateTenderType(VENUE, 'tt-1', 3, { posSection: 'MORE' as any, displayOrder: 2 })
      expect(prismaMock.venueTenderType.updateMany).toHaveBeenCalledTimes(1)
    })

    // hz:9509ef76:D3: la ingesta y el efectivo de Rappi en el POS encuentran la forma del canal por su NOMBRE.
    describe('la forma de pago de un canal conectado no se renombra', () => {
      const rappi = { ...existingCustom, name: 'Rappi', normalizedName: 'rappi', systemKind: null }

      it('con Rappi conectado (o pendiente o desconectado: cualquier estado), cambiarle el nombre a «Rappi» se rechaza sin tocar nada', async () => {
        prismaMock.venueTenderType.findFirst.mockResolvedValue(rappi as any)
        prismaMock.deliveryChannelLink.findFirst.mockResolvedValue({ id: 'link-1' } as any)

        await expect(updateTenderType(VENUE, 'tt-1', 3, { name: 'Rappi 25%' })).rejects.toThrow(
          '«Rappi» es la forma de pago de tu conexión con Rappi: con ella se registran sus pedidos, aunque la conexión esté pendiente o desconectada',
        )
        expect(prismaMock.deliveryChannelLink.findFirst).toHaveBeenCalledWith(
          expect.objectContaining({ where: { venueId: VENUE, provider: 'RAPPI' } }),
        )
        expect(prismaMock.venueTenderType.updateMany).not.toHaveBeenCalled()
      })

      it('su comisión y su clave del SAT sí se cambian, aunque el panel mande el mismo nombre (o en otras mayúsculas)', async () => {
        prismaMock.venueTenderType.findFirst.mockResolvedValue(rappi as any)
        prismaMock.deliveryChannelLink.findFirst.mockResolvedValue({ id: 'link-1' } as any)

        await updateTenderType(VENUE, 'tt-1', 3, { name: ' RAPPI ', commissionPercent: 25, satFormaPago: '31' }, STAFF)
        expect(prismaMock.venueTenderType.updateMany).toHaveBeenCalledTimes(1)
      })

      it('sin la conexión de ese canal, una «Rappi» hecha a mano sí se renombra', async () => {
        prismaMock.venueTenderType.findFirst.mockResolvedValue(rappi as any)
        prismaMock.deliveryChannelLink.findFirst.mockResolvedValue(null)

        await updateTenderType(VENUE, 'tt-1', 3, { name: 'Rappi propio' }, STAFF)
        expect(prismaMock.venueTenderType.updateMany).toHaveBeenCalledTimes(1)
      })

      it('una forma que no se llama como ningún canal se renombra sin preguntar por conexiones', async () => {
        prismaMock.venueTenderType.findFirst.mockResolvedValue({ ...existingCustom, normalizedName: 'vale' } as any)

        await updateTenderType(VENUE, 'tt-1', 3, { name: 'Vale de despensa' }, STAFF)
        expect(prismaMock.deliveryChannelLink.findFirst).not.toHaveBeenCalled()
        expect(prismaMock.venueTenderType.updateMany).toHaveBeenCalledTimes(1)
      })
    })
  })

  describe('ensureSystemTenderTypes', () => {
    it('seeds the 4 system tenders with their frozen revision rows when missing', async () => {
      prismaMock.venueTenderType.count.mockResolvedValue(0)
      prismaMock.venueTenderType.findFirst.mockResolvedValue(null)

      await ensureSystemTenderTypes(VENUE)

      expect(prismaMock.venueTenderType.create).toHaveBeenCalledTimes(SYSTEM_TENDER_SEEDS.length)
      expect(prismaMock.venueTenderTypeRevision.create).toHaveBeenCalledTimes(SYSTEM_TENDER_SEEDS.length)
      const methods = prismaMock.venueTenderType.create.mock.calls.map((c: any) => c[0].data.baseMethod)
      expect(methods).toEqual(expect.arrayContaining(['CASH', 'CREDIT_CARD', 'DEBIT_CARD', 'BANK_TRANSFER']))
      // Cash is the only one that physically enters the drawer, and every system row is isSystem.
      const cash = prismaMock.venueTenderType.create.mock.calls.map((c: any) => c[0].data).find((d: any) => d.baseMethod === 'CASH')
      expect(cash.countsAsPhysicalCash).toBe(true)
      expect(cash.isSystem).toBe(true)
      expect(cash.satFormaPago).toBe('01')
    })

    it('fast-path: does nothing when the venue already has its system rows', async () => {
      prismaMock.venueTenderType.count.mockResolvedValue(SYSTEM_TENDER_SEEDS.length)

      await ensureSystemTenderTypes(VENUE)

      expect(prismaMock.venueTenderType.create).not.toHaveBeenCalled()
    })

    it('a concurrent seeder winning the race (P2002) is silently tolerated, never a 500', async () => {
      prismaMock.venueTenderType.count.mockResolvedValue(0)
      prismaMock.venueTenderType.findFirst.mockResolvedValue(null)
      prismaMock.venueTenderType.create.mockRejectedValue({ code: 'P2002' })

      await expect(ensureSystemTenderTypes(VENUE)).resolves.toBeUndefined()
    })
  })

  describe('listTenderTypes', () => {
    it('lazy-seeds first, then returns the venue catalog in stable section/order/id order', async () => {
      prismaMock.venueTenderType.count.mockResolvedValue(SYSTEM_TENDER_SEEDS.length)
      prismaMock.venueTenderType.findMany.mockResolvedValue([{ id: 'tt-1' }] as any)

      const out = await listTenderTypes(VENUE)

      expect(prismaMock.venueTenderType.count).toHaveBeenCalled() // ensure ran (fast-path)
      const q = prismaMock.venueTenderType.findMany.mock.calls[0][0]
      expect(q.where).toEqual({ venueId: VENUE })
      // Stable orderBy (paginación-inestable guard): id as final tiebreak.
      expect(q.orderBy[q.orderBy.length - 1]).toEqual({ id: 'asc' })
      expect(out).toMatchObject([{ id: 'tt-1' }])
    })

    // hz:e1c9f36f:D4: el panel enseña la misma clave con la que sale la factura, aunque nadie la haya guardado.
    it('🔴 «Rappi» sin clave se enseña con 31; lo que eligió el dueño, lo que entra al cajón y los demás nombres, tal cual', async () => {
      prismaMock.venueTenderType.count.mockResolvedValue(SYSTEM_TENDER_SEEDS.length)
      const fila = (normalizedName: string, satFormaPago: string | null, countsAsPhysicalCash = false) => ({
        normalizedName,
        satFormaPago,
        countsAsPhysicalCash,
      })
      prismaMock.venueTenderType.findMany.mockResolvedValue([
        fila('rappi', null),
        fila('uber eats', '04'),
        fila('didi food', null, true),
        fila('deliverect', null),
      ] as any)
      expect((await listTenderTypes(VENUE)).map(t => t.satFormaPago)).toEqual(['31', '04', null, null])
    })
  })

  /**
   * 🔴 El invariante P0 de la auditoría v4: al cobrar, el POS sólo dice CUÁL tender y
   * en QUÉ versión lo vio. Comisión, "entra al cajón" y forma SAT los resuelve el
   * SERVER desde la revisión congelada — un POS con bug no puede inventar dinero.
   */
  describe('resolveTenderForCharge — el servidor manda, no el cliente', () => {
    const rev = {
      revision: 2,
      name: 'Uber Eats',
      countsAsPhysicalCash: false,
      captureTip: false,
      commissionPercent: new Prisma.Decimal('30.00'),
      satFormaPago: null,
    }

    it('toma la semántica de la REVISIÓN, no del catálogo vigente', async () => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-1',
        baseMethod: 'OTHER',
        active: true,
        revision: 2,
        name: 'Uber Eats',
      } as any)
      prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValue(rev as any)

      const out = await resolveTenderForCharge(VENUE, 'tt-1', 2)

      expect(out).toMatchObject({
        method: 'OTHER',
        tenderLabel: 'Uber Eats',
        tenderCountsAsCash: false,
        tenderCaptureTip: false,
        tenderRevision: 2,
        fundsFlow: 'EXTERNAL_RECORDED',
      })
      // Pidió la revisión POR NÚMERO: un cobro encolado sin red conserva su semántica.
      expect(prismaMock.venueTenderTypeRevision.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ revision: 2, venueId: VENUE }) }),
      )
    })

    it('un vale que cuenta como efectivo entra al cajón (CASH_DRAWER)', async () => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-2',
        baseMethod: 'OTHER',
        active: true,
        revision: 2,
        name: 'Vale',
      } as any)
      prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValue({
        ...rev,
        name: 'Vale',
        countsAsPhysicalCash: true,
        satFormaPago: '05',
      } as any)

      const out = await resolveTenderForCharge(VENUE, 'tt-2', 2)

      expect(out.fundsFlow).toBe('CASH_DRAWER')
      expect(out.tenderCountsAsCash).toBe(true)
      expect(out.tenderSatFormaPago).toBe('05')
    })

    it('tender de OTRO venue: NotFound, nunca resuelve', async () => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue(null)

      await expect(resolveTenderForCharge('venue-OTRO', 'tt-1', 2)).rejects.toThrow(NotFoundError)
      expect(prismaMock.venueTenderTypeRevision.findFirst).not.toHaveBeenCalled()
    })

    it('🔴 revisión inexistente NO cae a la vigente — rechaza', async () => {
      // Adivinar con la revisión de hoy aplicaría una comisión que el cajero nunca vio.
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-1',
        baseMethod: 'OTHER',
        active: true,
        revision: 2,
        name: 'Uber Eats',
      } as any)
      prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValue(null)

      await expect(resolveTenderForCharge(VENUE, 'tt-1', 99)).rejects.toThrow(BadRequestError)
    })
  })

  describe('computeTenderCommission', () => {
    it('calcula sobre la VENTA (sin propina) con 2 decimales', () => {
      expect(computeTenderCommission(new Prisma.Decimal('30'), new Prisma.Decimal('100'))!.toString()).toBe('30')
      expect(computeTenderCommission(new Prisma.Decimal('30'), new Prisma.Decimal('45.55'))!.toString()).toBe('13.67')
    })

    it('sin comisión configurada devuelve null, no cero', () => {
      // null y 0 significan cosas distintas en el reporte: "no aplica" vs "0%".
      expect(computeTenderCommission(null, new Prisma.Decimal('100'))).toBeNull()
    })
  })

  describe('resolveTenderForCharge — candados temporales (hallazgo P0 del audit del código)', () => {
    it('🔴 tender DESACTIVADO se rechaza, aunque su revisión exista', async () => {
      // Antes se consultaba `active` y no se evaluaba: un POS rancio cobraba para siempre.
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-1',
        baseMethod: 'OTHER',
        active: false,
        revision: 2,
        name: 'Uber Eats',
      } as any)

      await expect(resolveTenderForCharge(VENUE, 'tt-1', 2)).rejects.toThrow(BadRequestError)
      expect(prismaMock.venueTenderTypeRevision.findFirst).not.toHaveBeenCalled()
    })

    it('🔴 revisión VIEJA se rechaza online (no se cobra con la comisión de ayer)', async () => {
      // El caso que costaba dinero: comisión 0% → 30%, y un POS sin refrescar seguía en 0%.
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-1',
        baseMethod: 'OTHER',
        active: true,
        revision: 3,
        name: 'Uber Eats',
      } as any)

      await expect(resolveTenderForCharge(VENUE, 'tt-1', 2)).rejects.toThrow(/cambió/)
      expect(prismaMock.venueTenderTypeRevision.findFirst).not.toHaveBeenCalled()
    })

    // hz:8ad87344:D2 (founder: «a»): esconderlo del punto de venta no sube la revisión, así que un POS con la lista vieja
    // lo seguía registrando. Online se rechaza igual que uno apagado; el panel no pasa por aquí.
    it('tender ESCONDIDO del punto de venta se rechaza online, aunque su revisión sea la vigente', async () => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-1',
        baseMethod: 'OTHER',
        active: true,
        showOnPos: false,
        revision: 2,
        name: 'Transferencia',
      } as any)

      await expect(resolveTenderForCharge(VENUE, 'tt-1', 2)).rejects.toThrow(
        'La forma de pago "Transferencia" ya no está disponible en el punto de venta. Refresca las formas de pago y elige otra.',
      )
      expect(prismaMock.venueTenderTypeRevision.findFirst).not.toHaveBeenCalled()
    })
  })

  describe('resolveTenderForCharge — modo REPLAY (la venta sin red YA ocurrió)', () => {
    const revVieja = {
      revision: 1,
      name: 'TEST',
      countsAsPhysicalCash: false,
      captureTip: true,
      commissionPercent: null,
      satFormaPago: null,
    }

    it('🔑 honra la revisión que el cajero vio, aunque el catálogo ya cambió', async () => {
      // Cobró a las 2pm con rev 1. A las 3pm el dueño subió la comisión (rev 2).
      // A las 4pm vuelve el internet: esa venta es legítima y NO se rechaza.
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-1',
        baseMethod: 'OTHER',
        active: true,
        revision: 2,
        name: 'TEST',
      } as any)
      prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValue(revVieja as any)

      const out = await resolveTenderForCharge(VENUE, 'tt-1', 1, undefined, 'replay')

      expect(out.tenderRevision).toBe(1)
      expect(out.tenderLabel).toBe('TEST')
    })

    it('honra la venta aunque el tipo se haya APAGADO después de cobrar', async () => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-1',
        baseMethod: 'OTHER',
        active: false,
        revision: 1,
        name: 'TEST',
      } as any)
      prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValue(revVieja as any)

      await expect(resolveTenderForCharge(VENUE, 'tt-1', 1, undefined, 'replay')).resolves.toMatchObject({ tenderLabel: 'TEST' })
    })

    it('honra la venta aunque el tipo se haya ESCONDIDO del punto de venta después de cobrar', async () => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-1',
        baseMethod: 'OTHER',
        active: true,
        showOnPos: false,
        revision: 1,
        name: 'TEST',
      } as any)
      prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValue(revVieja as any)

      await expect(resolveTenderForCharge(VENUE, 'tt-1', 1, undefined, 'replay')).resolves.toMatchObject({ tenderLabel: 'TEST' })
    })

    it('pero una referencia INVENTADA sigue rechazándose (cuarentena visible)', async () => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-1',
        baseMethod: 'OTHER',
        active: true,
        revision: 2,
        name: 'TEST',
      } as any)
      prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValue(null)

      await expect(resolveTenderForCharge(VENUE, 'tt-1', 77, undefined, 'replay')).rejects.toThrow(BadRequestError)
    })

    it('regresión: ONLINE sigue exigiendo la revisión vigente', async () => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-1',
        baseMethod: 'OTHER',
        active: true,
        revision: 2,
        name: 'TEST',
      } as any)

      await expect(resolveTenderForCharge(VENUE, 'tt-1', 1)).rejects.toThrow(/cambió/)
    })
  })
})

/**
 * Tarjetas de regalo (R4): el tender de sistema «Tarjeta de regalo» no es una semilla de las cuatro de siempre, nadie lo
 * edita ni lo apaga, y ningún cobro manual lo puede usar (sólo «Pagar con saldo», que lo pasa ya resuelto).
 */
describe('tenderType.dashboard.service — tender de sistema «Tarjeta de regalo»', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.venueTenderType.create.mockImplementation(async (args: any) => ({ id: 'tt-1', revision: 1, ...args.data }))
    prismaMock.venueTenderTypeRevision.create.mockResolvedValue({ id: 'rev-1' })
    prismaMock.venueTenderType.findFirst.mockReset()
    prismaMock.venueTenderTypeRevision.findFirst.mockReset()
    prismaMock.venueTenderType.updateMany.mockResolvedValue({ count: 1 })
  })

  it('la siembra cuenta SÓLO los de sistema con systemKind nulo: el de regalo no tapa una semilla faltante', async () => {
    prismaMock.venueTenderType.count.mockResolvedValue(3)
    prismaMock.venueTenderType.findFirst.mockResolvedValue(null)

    await ensureSystemTenderTypes(VENUE)

    expect(prismaMock.venueTenderType.count).toHaveBeenCalledWith({ where: { venueId: VENUE, isSystem: true, systemKind: null } })
    expect(prismaMock.venueTenderType.create).toHaveBeenCalledTimes(SYSTEM_TENDER_SEEDS.length)
  })

  it.each([{ showOnPos: true }, { active: false }, { name: 'Otro nombre' }, { displayOrder: 3 }, { linkedOrderSource: null }])(
    'updateTenderType rechaza %o sobre el tender de regalo y no escribe nada',
    async cambio => {
      prismaMock.venueTenderType.findFirst.mockResolvedValue({
        id: 'tt-gift',
        venueId: VENUE,
        isSystem: true,
        systemKind: 'GIFT_CARD',
        revision: 1,
        name: 'Tarjeta de regalo',
      })

      await expect(updateTenderType(VENUE, 'tt-gift', 1, cambio as any, STAFF)).rejects.toMatchObject({
        code: 'GIFT_CARD_TENDER_NOT_ALLOWED',
        statusCode: 400,
      })
      expect(prismaMock.venueTenderType.updateMany).not.toHaveBeenCalled()
      expect(logAction).not.toHaveBeenCalled()
    },
  )

  it.each(['online', 'replay'] as const)('resolveTenderForCharge rechaza el tender de regalo en modo %s', async mode => {
    prismaMock.venueTenderType.findFirst.mockResolvedValue({
      id: 'tt-gift',
      baseMethod: 'OTHER',
      active: true,
      revision: 1,
      name: 'Tarjeta de regalo',
      systemKind: 'GIFT_CARD',
    })

    await expect(resolveTenderForCharge(VENUE, 'tt-gift', 1, prismaMock, mode)).rejects.toMatchObject({
      code: 'GIFT_CARD_TENDER_NOT_ALLOWED',
      statusCode: 400,
    })
    expect(prismaMock.venueTenderTypeRevision.findFirst).not.toHaveBeenCalled()
  })

  it('resolveTenderForCharge pide systemKind al leer el tender (regresión: un tender normal sigue resolviendo)', async () => {
    prismaMock.venueTenderType.findFirst.mockResolvedValue({
      id: 'tt-1',
      baseMethod: 'OTHER',
      active: true,
      revision: 2,
      name: 'Uber Eats',
      systemKind: null,
    })
    prismaMock.venueTenderTypeRevision.findFirst.mockResolvedValue({
      revision: 2,
      name: 'Uber Eats',
      countsAsPhysicalCash: false,
      captureTip: false,
      commissionPercent: null,
      satFormaPago: null,
    })

    await expect(resolveTenderForCharge(VENUE, 'tt-1', 2)).resolves.toMatchObject({ tenderTypeId: 'tt-1', method: 'OTHER' })
    expect(prismaMock.venueTenderType.findFirst).toHaveBeenCalledWith({
      where: { id: 'tt-1', venueId: VENUE },
      select: { id: true, baseMethod: true, active: true, showOnPos: true, revision: true, name: true, systemKind: true },
    })
  })
})
