import { prismaMock } from '../../../__helpers__/setup'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import {
  applyKitchenPreparation,
  finishPreparationTicket,
  listKitchenPreparation,
  preparationCapabilities,
} from '@/services/kds/kitchenPreparation.service'
import { accionYaCumplida, initialPreparation } from '@/services/kds/kitchenPreparation'

jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn() }))
const line = {
  id: 'line-a',
  kdsOrderId: 'ticket-a',
  orderItemId: 'item-a',
  externalLineId: 'sync:round-a:0',
  quantity: 2,
  preparation: initialPreparation(2, 'STANDARD'),
  preparationRevision: 0,
  kdsOrder: { id: 'ticket-a', venueId: 'venue-a', orderId: 'order-a', printStationId: 'station-a', preparationVersion: 1 },
}
const input = { action: 'RELEASE', items: [{ id: 'line-a', expectedRevision: 0, quantity: 1 }] }
const preparationIntent = { updateMany: jest.fn() }

describe('persisted kitchen preparation', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    Object.assign(prismaMock, { posSyncIntent: preparationIntent })
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(true)
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'venue-a' }])
    prismaMock.order.findFirst.mockResolvedValue({ id: 'order-a', status: 'PENDING' })
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([line])
    prismaMock.kdsOrderItem.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.kdsOrder.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.activityLog.create.mockResolvedValue({ id: 'audit-a' })
    prismaMock.kdsOrderItem.groupBy.mockResolvedValue([{ orderItemId: 'item-a', _count: { _all: 2 } }])
    prismaMock.kdsOrderItem.count.mockResolvedValue(0)
  })
  it('updates selected quantities using a revision CAS and audits the actor in the same transaction', async () => {
    const result = await applyKitchenPreparation('venue-a', 'order-a', input, 'staff-a')
    expect(result.items[0]).toMatchObject({ id: 'line-a', preparationRevision: 1, preparation: { HELD: 1, PENDING: 1 } })
    expect(prismaMock.kdsOrderItem.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        // D15: la escritura también exige que la fila no esté anulada (Codex r2 #1).
        where: expect.objectContaining({
          id: 'line-a',
          preparationRevision: 0,
          removedAt: null,
          kdsOrder: { venueId: 'venue-a', orderId: 'order-a' },
        }),
      }),
    )
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ venueId: 'venue-a', staffId: 'staff-a', action: 'KITCHEN_RELEASE' }) }),
    )
  })
  it('D15: lo anulado en la caja no regresa a la cocina (ni «Reabrir» ni ninguna acción), y no se reintenta', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([
      {
        ...line,
        removedAt: new Date(),
        productName: 'ANULADO · Agua',
        preparation: { ...initialPreparation(2, 'STANDARD'), HELD: 0, CANCELLED: 2 },
      },
    ])
    const reabrir = { action: 'REOPEN', reason: 'Se equivocó', items: [{ id: 'line-a', expectedRevision: 0, quantity: 1 }] }
    await expect(applyKitchenPreparation('venue-a', 'order-a', reabrir, 'staff-a')).rejects.toMatchObject({
      statusCode: 409,
      code: 'PREPARATION_ITEM_REMOVED',
    })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })
  it('Codex r5 #5: si la base falla al leer la bitácora de una liberación repetida, el error sube (la cola lo reintenta), no es conflicto', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([
      { ...line, preparation: { ...initialPreparation(2, 'STANDARD'), HELD: 0, PENDING: 2 }, preparationRevision: 1 },
    ])
    prismaMock.activityLog.findFirst.mockRejectedValue(new Error('Connection terminated unexpectedly'))
    const otraVez = { action: 'RELEASE', items: [{ id: 'line-a', expectedRevision: 0, quantity: 2 }] }
    await expect(applyKitchenPreparation('venue-a', 'order-a', otraVez, 'staff-a')).rejects.toThrow('Connection terminated unexpectedly')
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
  })
  it('checks Pro before entering a mutation transaction', async () => {
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(false)
    await expect(applyKitchenPreparation('venue-a', 'order-a', input, 'staff-a')).rejects.toMatchObject({ statusCode: 403 })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('retains an unresolved provisional account before entering a mutation transaction', async () => {
    const provisional = {
      action: 'START',
      items: [{ externalId: 'sync:round-a:0', sourceKey: 'round:round-a:station-a', expectedRevision: 0, quantity: 1 }],
    }
    await expect(applyKitchenPreparation('venue-a', '', provisional, 'staff-a', 'intent-a')).rejects.toMatchObject({
      code: 'PREPARATION_DEPENDENCY_PENDING',
    })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })
  it('does not defer missing canonical accounts or invalid payloads', async () => {
    prismaMock.order.findFirst.mockResolvedValue(null)
    await expect(applyKitchenPreparation('venue-a', '', input, 'staff-a', 'intent-a')).rejects.toMatchObject({ statusCode: 404 })
    await expect(applyKitchenPreparation('venue-a', '', { ...input, action: 'INVALID' }, 'staff-a', 'intent-a')).rejects.toMatchObject({
      code: 'PREPARATION_PAYLOAD_INVALID',
    })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('checks Pro even when the provisional account is not authored yet', async () => {
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(false)
    await expect(
      applyKitchenPreparation(
        'venue-a',
        '',
        {
          action: 'START',
          items: [{ externalId: 'sync:round-a:0', sourceKey: 'round:round-a:station-a', expectedRevision: 0, quantity: 1 }],
        },
        'staff-a',
        'intent-a',
      ),
    ).rejects.toMatchObject({ statusCode: 403, code: 'FEATURE_ACCESS_REQUIRED' })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('advertises independent replay explicitly while retaining the Pro capability gate', async () => {
    await expect(preparationCapabilities('venue-a')).resolves.toMatchObject({
      version: 1,
      replayLaneVersion: 1,
      enabled: true,
      maxItems: 100,
    })
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(false)
    await expect(preparationCapabilities('venue-a')).resolves.toMatchObject({
      version: 1,
      replayLaneVersion: 1,
      enabled: false,
    })
  })
  it('rejects obsolete revision, missing lines and wrong tenant before writing anything', async () => {
    await expect(
      applyKitchenPreparation('venue-a', 'order-a', { ...input, items: [{ ...input.items[0], expectedRevision: 2 }] }, 'staff-a'),
    ).rejects.toMatchObject({ code: 'PREPARATION_CONFLICT' })
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
    await expect(applyKitchenPreparation('venue-a', 'order-a', input, 'staff-a')).rejects.toMatchObject({
      code: 'PREPARATION_ITEMS_CHANGED',
    })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
  })
  it('a failed CAS throws so the whole transaction rolls back', async () => {
    prismaMock.kdsOrderItem.updateMany.mockResolvedValue({ count: 0 })
    await expect(applyKitchenPreparation('venue-a', 'order-a', input, 'staff-a')).rejects.toMatchObject({ code: 'PREPARATION_CONFLICT' })
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })
  it('keeps an offline action pending while its earlier product revision has not arrived', async () => {
    await expect(
      applyKitchenPreparation(
        'venue-a',
        'order-a',
        {
          ...input,
          items: [{ ...input.items[0], expectedRevision: 2 }],
        },
        'staff-a',
        'intent-a',
      ),
    ).rejects.toMatchObject({ code: 'PREPARATION_REVISION_PENDING' })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })
  it('keeps a provisional offline product pending until its kitchen ticket is authored', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
    await expect(
      applyKitchenPreparation(
        'venue-a',
        'order-a',
        {
          action: 'RELEASE',
          items: [
            {
              externalId: 'sync:round-a:0',
              sourceKey: 'round:round-a:station-a',
              stationId: 'station-a',
              expectedRevision: 0,
              quantity: 1,
            },
          ],
        },
        'staff-a',
        'intent-a',
      ),
    ).rejects.toMatchObject({ code: 'PREPARATION_DEPENDENCY_PENDING' })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })
  it('keeps provisional preparation pending before its account arrives, without weakening canonical tenant checks', async () => {
    prismaMock.order.findFirst.mockResolvedValue(null)
    await expect(
      applyKitchenPreparation(
        'venue-a',
        'local-order-a',
        {
          action: 'START',
          items: [
            {
              externalId: 'sync:round-a:0',
              sourceKey: 'round:round-a:station-a',
              stationId: 'station-a',
              expectedRevision: 0,
              quantity: 1,
            },
          ],
        },
        'staff-a',
        'intent-a',
      ),
    ).rejects.toMatchObject({ code: 'PREPARATION_DEPENDENCY_PENDING' })
    await expect(applyKitchenPreparation('venue-a', 'order-other-venue', input, 'staff-a', 'intent-a')).rejects.toMatchObject({
      statusCode: 404,
    })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })
  it('does not retry forever when a provisional product was authored into a different station', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
    prismaMock.kdsOrderItem.count.mockResolvedValue(1)
    await expect(
      applyKitchenPreparation(
        'venue-a',
        'order-a',
        {
          action: 'START',
          items: [
            {
              externalId: 'sync:round-a:0',
              sourceKey: 'round:round-a:old-station',
              stationId: 'old-station',
              expectedRevision: 0,
              quantity: 1,
            },
          ],
        },
        'staff-a',
        'intent-a',
      ),
    ).rejects.toMatchObject({ code: 'PREPARATION_ITEMS_CHANGED' })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
  })
  it('still rejects a missing canonical product and an obsolete offline revision permanently', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([])
    await expect(applyKitchenPreparation('venue-a', 'order-a', input, 'staff-a', 'intent-a')).rejects.toMatchObject({
      code: 'PREPARATION_ITEMS_CHANGED',
    })
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([{ ...line, preparationRevision: 2 }])
    await expect(applyKitchenPreparation('venue-a', 'order-a', input, 'staff-a', 'intent-a')).rejects.toMatchObject({
      code: 'PREPARATION_CONFLICT',
    })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
  })
  it('financially completed orders retain their held products', async () => {
    prismaMock.order.findFirst.mockResolvedValue({ id: 'order-a', status: 'COMPLETED' })
    await expect(applyKitchenPreparation('venue-a', 'order-a', input, 'staff-a')).resolves.toBeDefined()
    expect(prismaMock.order.update).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })
  it('requires every station for floor actions, preventing premature delivery', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValueOnce([line]).mockResolvedValueOnce([{ id: line.id }, { id: 'line-b' }])
    await expect(applyKitchenPreparation('venue-a', 'order-a', input, 'staff-a')).rejects.toMatchObject({
      code: 'PREPARATION_STATIONS_REQUIRED',
    })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
  })
  it('D17: la cocina libera SU estación de un producto de dos estaciones (Codex r5 #5); el interruptor se revisa en la operación', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([line])
    prismaMock.$queryRaw.mockResolvedValueOnce([{ id: 'venue-a' }]).mockResolvedValueOnce([{ kitchenCanReleaseCourses: true }])
    await expect(applyKitchenPreparation('venue-a', 'order-a', input, 'staff-k', undefined, true)).resolves.toBeDefined()
    expect(prismaMock.kdsOrderItem.updateMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ data: expect.objectContaining({ liberadoDesdeLaCocina: true }) }) }),
    )
  })
  it('does not treat a legacy ticket as per-product preparation', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([
      { ...line, preparation: null, kdsOrder: { ...line.kdsOrder, preparationVersion: 0 } },
    ])
    await expect(applyKitchenPreparation('venue-a', 'order-a', input, 'staff-a')).rejects.toMatchObject({
      code: 'PREPARATION_VERSION_REQUIRED',
    })
  })
  it('requires the same floor quantity at every station of a product', async () => {
    const second = { ...line, id: 'line-b', kdsOrderId: 'ticket-b' }
    prismaMock.kdsOrderItem.findMany.mockResolvedValueOnce([line, second]).mockResolvedValueOnce([line, second])
    await expect(
      applyKitchenPreparation(
        'venue-a',
        'order-a',
        {
          action: 'RELEASE',
          items: [input.items[0], { id: 'line-b', expectedRevision: 0, quantity: 2 }],
        },
        'staff-a',
      ),
    ).rejects.toMatchObject({ code: 'PREPARATION_STATION_QUANTITY' })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
  })
  it('uses server-clamped, stable pagination with a true total', async () => {
    prismaMock.kdsOrderItem.count.mockResolvedValue(120)
    const result = await listKitchenPreparation('venue-a', { orderId: 'order-a', limit: 99999, cursor: 'previous' })
    expect(result).toMatchObject({ total: 120, limit: 100 })
    expect(result.items[0]).toMatchObject({ stationCount: 2 })
    expect(prismaMock.kdsOrderItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 101,
        orderBy: { id: 'asc' },
        cursor: { id: 'previous' },
        skip: 1,
        where: expect.objectContaining({ kdsOrder: expect.objectContaining({ venueId: 'venue-a', orderId: 'order-a' }) }),
      }),
    )
  })
  it('rejects malformed and oversized batches without silently dropping products', async () => {
    await expect(applyKitchenPreparation('venue-a', 'order-a', { action: 'RELEASE', items: [] }, 'staff-a')).rejects.toMatchObject({
      statusCode: 400,
    })
    await expect(
      applyKitchenPreparation('venue-a', 'order-a', { action: 'RELEASE', items: Array(101).fill(input.items[0]) }, 'staff-a'),
    ).rejects.toMatchObject({ statusCode: 400 })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
  it('returns modifier names as an array for the native clients', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([{ ...line, modifiers: '["Sin azúcar","Leche de avena"]' }])
    prismaMock.kdsOrderItem.count.mockResolvedValue(1)
    const result = await listKitchenPreparation('venue-a')
    expect(result.items[0].modifiers).toEqual(['Sin azúcar', 'Leche de avena'])
  })
  it('keeps active and completed history in separate, tenant-scoped pages', async () => {
    prismaMock.kdsOrderItem.count.mockResolvedValue(1)
    await listKitchenPreparation('venue-a', { history: true } as any)
    expect(prismaMock.kdsOrderItem.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { kdsOrder: { venueId: 'venue-a', preparationVersion: 1, status: 'COMPLETED' } },
        take: 51,
      }),
    )
  })
  it('commits the durable ACK in the same transaction as preparation, before the outer replay response', async () => {
    preparationIntent.updateMany.mockResolvedValue({ count: 1 })
    const result = await (applyKitchenPreparation as any)('venue-a', 'order-a', input, 'staff-a', 'intent-a')
    expect(preparationIntent.updateMany).toHaveBeenCalledWith({
      where: { venueId: 'venue-a', idempotencyKey: 'intent-a', staffId: 'staff-a', type: 'KDS_ITEM_PROGRESS', status: 'PROCESSING' },
      data: { status: 'ACKED', errorCode: null, resultJson: result },
    })
  })
  it('advertises urgency separately so a newer POS does not enqueue it against an older backend', async () => {
    await expect(preparationCapabilities('venue-a')).resolves.toMatchObject({ version: 1, urgencyVersion: 1, enabled: true })
  })
  it('persists an exact urgent selection, its original request and actor with the same durable ACK', async () => {
    preparationIntent.updateMany.mockResolvedValue({ count: 1 })
    const result = await applyKitchenPreparation('venue-a', 'order-a', { ...input, action: 'URGENT' }, 'staff-a', 'urgent-a')
    expect(result.items[0]).toMatchObject({
      preparationRevision: 1,
      preparation: { HELD: 0, PENDING: 2, urgency: { requestId: 'urgent-a', acknowledged: false } },
    })
    expect(prismaMock.activityLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          staffId: 'staff-a',
          venueId: 'venue-a',
          action: 'KITCHEN_URGENT',
        }),
      }),
    )
    expect(preparationIntent.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'ACKED',
          resultJson: result,
        }),
      }),
    )
  })
  it('changes only priority when a selected station is already preparing', async () => {
    const preparing = { ...line, preparation: { HELD: 0, PENDING: 0, PREPARING: 2, READY: 0, DELIVERED: 0, CANCELLED: 0 } }
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([preparing])
    const result = await applyKitchenPreparation('venue-a', 'order-a', { ...input, action: 'URGENT' }, 'staff-a')
    expect(result.items[0].preparation).toMatchObject(preparing.preparation)
    expect(result.items[0].preparation.urgency).toMatchObject({ acknowledged: false })
    expect(prismaMock.order.update).not.toHaveBeenCalled()
    expect(prismaMock.payment.create).not.toHaveBeenCalled()
  })
  it('does not allow urgency to silently finish a ready product', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([
      { ...line, preparation: { HELD: 0, PENDING: 0, PREPARING: 0, READY: 2, DELIVERED: 0, CANCELLED: 0 } },
    ])
    await expect(applyKitchenPreparation('venue-a', 'order-a', { ...input, action: 'URGENT' }, 'staff-a')).rejects.toMatchObject({
      code: 'PREPARATION_CONFLICT',
    })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
  })
})

describe('accionYaCumplida (QA del conjunto: dos aparatos piden lo mismo casi a la vez)', () => {
  const c = (o: Partial<Record<'HELD' | 'PENDING' | 'PREPARING' | 'READY' | 'DELIVERED' | 'CANCELLED', number>>) => ({
    HELD: 0,
    PENDING: 0,
    PREPARING: 0,
    READY: 0,
    DELIVERED: 0,
    CANCELLED: 0,
    ...o,
  })
  it('liberar: ya no queda nada retenido y lo pedido ya salió (aunque la cocina ya lo empezara)', () => {
    expect(accionYaCumplida('RELEASE', c({ PENDING: 2 }), 2)).toBe(true)
    expect(accionYaCumplida('RELEASE', c({ PREPARING: 1, READY: 1 }), 2)).toBe(true)
  })
  it('liberar: con algo retenido (liberación parcial) o cancelado en medio sigue siendo conflicto', () => {
    expect(accionYaCumplida('RELEASE', c({ HELD: 1, PENDING: 1 }), 1)).toBe(false)
    expect(accionYaCumplida('RELEASE', c({ CANCELLED: 2 }), 2)).toBe(false)
  })
  it('marcar listo: nada preparando y lo pedido ya está listo o entregado; otras acciones nunca', () => {
    expect(accionYaCumplida('READY', c({ READY: 1, DELIVERED: 1 }), 2)).toBe(true)
    expect(accionYaCumplida('READY', c({ PREPARING: 1, READY: 1 }), 1)).toBe(false)
    expect(accionYaCumplida('START', c({ PREPARING: 2 }), 2)).toBe(false)
    expect(accionYaCumplida('CANCEL', c({ CANCELLED: 2 }), 2)).toBe(false)
  })
})

// hz:6ee38407:D2 · «Terminar comanda» desde la pantalla de cocina (sólo con internet, una transacción).
describe('finishPreparationTicket', () => {
  type Prep = Partial<Record<'HELD' | 'PENDING' | 'PREPARING' | 'READY' | 'DELIVERED' | 'CANCELLED', number>>
  const p = (o: Prep) => ({ HELD: 0, PENDING: 0, PREPARING: 0, READY: 0, DELIVERED: 0, CANCELLED: 0, ...o })
  const qty = (o: Prep) => Object.values(o).reduce((n, v) => n + (v ?? 0), 0)
  const fila = (id: string, prep: Prep, extra: Record<string, unknown> = {}) => ({
    id,
    orderItemId: `oi-${id}`,
    productName: `Producto ${id}`,
    quantity: qty(prep),
    preparation: p(prep),
    preparationRevision: 3,
    removedAt: null,
    ...extra,
  })
  const vistas = (rows: Array<{ id: string; preparationRevision: number }>) =>
    rows.map(r => ({ id: r.id, preparationRevision: r.preparationRevision }))
  const preparar = (rows: any[], estaciones: Array<{ orderItemId: string; _count: { _all: number } }> = []) => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue(rows)
    prismaMock.kdsOrderItem.groupBy.mockResolvedValue(estaciones)
  }
  beforeEach(() => {
    jest.clearAllMocks()
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(true)
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'venue-a' }])
    prismaMock.kdsOrder.findFirst.mockReset()
    prismaMock.kdsOrder.findFirst
      .mockResolvedValueOnce({ orderId: 'order-a' })
      .mockResolvedValueOnce({ id: 'ticket-a', kitchenDoneAt: null, archivedAt: null })
    prismaMock.order.findFirst.mockResolvedValue({ status: 'PENDING' })
    prismaMock.kdsOrderItem.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.kdsOrder.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.activityLog.create.mockResolvedValue({ id: 'log' })
  })

  it('termina todas las filas vigentes (más de 100), salta las anuladas, deja la comanda READY y escribe KITCHEN_FINISH', async () => {
    const vivas = Array.from({ length: 101 }, (_, i) => fila(`f${String(i).padStart(3, '0')}`, { HELD: 1, PENDING: 1 }))
    const anulada = fila('anulada', { CANCELLED: 1 }, { removedAt: new Date(), productName: 'ANULADO · Agua', preparationRevision: 9 })
    preparar([...vivas, anulada])
    const r = await finishPreparationTicket('venue-a', 'ticket-a', 'staff-k', vistas(vivas))
    expect(r).toMatchObject({ kdsOrderId: 'ticket-a', orderId: 'order-a', terminada: true, pendientesDeLiberar: [] })
    expect(r.items).toHaveLength(101)
    expect(r.items[0]).toEqual({ id: 'f000', preparation: p({ READY: 2 }), preparationRevision: 4 })
    expect(prismaMock.kdsOrderItem.updateMany).toHaveBeenCalledTimes(101)
    expect(prismaMock.kdsOrderItem.updateMany).toHaveBeenCalledWith({
      where: { id: 'f000', preparationRevision: 3, removedAt: null, kdsOrder: { venueId: 'venue-a', orderId: 'order-a' } },
      data: { preparation: p({ READY: 2 }), preparationRevision: { increment: 1 } },
    })
    expect(prismaMock.kdsOrderItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { kdsOrderId: 'ticket-a', kdsOrder: { venueId: 'venue-a', orderId: 'order-a' } }, take: 5001 }),
    )
    expect(prismaMock.kdsOrder.updateMany).toHaveBeenCalledWith({
      where: { id: 'ticket-a', venueId: 'venue-a', preparationVersion: 1 },
      data: expect.objectContaining({ status: 'READY', kitchenDoneAt: expect.any(Date), archivedAt: null }),
    })
    const log = prismaMock.activityLog.create.mock.calls[0][0].data as any
    expect(log).toMatchObject({
      venueId: 'venue-a',
      staffId: 'staff-k',
      action: 'KITCHEN_FINISH',
      entity: 'KdsOrderItem',
      entityId: 'order-a',
    })
    expect(log.data.items).toHaveLength(101)
    expect(log.data.items[0]).toMatchObject({ id: 'f000', revision: 4, before: p({ HELD: 1, PENDING: 1 }), after: p({ READY: 2 }) })
  })

  it('ya terminada: responde terminada sin escribir nada ni dejar bitácora (aunque lo visto sea viejo)', async () => {
    preparar([fila('a', { READY: 1 }), fila('b', { DELIVERED: 2 })])
    const r = await finishPreparationTicket('venue-a', 'ticket-a', 'staff-k', [])
    expect(r).toMatchObject({ terminada: true, pendientesDeLiberar: [] })
    expect(r.items).toEqual([
      { id: 'a', preparation: p({ READY: 1 }), preparationRevision: 3 },
      { id: 'b', preparation: p({ DELIVERED: 2 }), preparationRevision: 3 },
    ])
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.kdsOrder.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('regla F: un producto de varias estaciones conserva su retenido, lo dice en pendientesDeLiberar y la comanda no termina', async () => {
    const postre = fila('postre', { HELD: 1, PENDING: 1 })
    const taco = fila('taco', { PREPARING: 2 })
    preparar([postre, taco], [{ orderItemId: 'oi-postre', _count: { _all: 2 } }])
    const r = await finishPreparationTicket('venue-a', 'ticket-a', 'staff-k', vistas([postre, taco]))
    expect(r).toMatchObject({ terminada: false, pendientesDeLiberar: ['Producto postre'] })
    expect(r.items).toEqual([
      { id: 'postre', preparation: p({ HELD: 1, READY: 1 }), preparationRevision: 4 },
      { id: 'taco', preparation: p({ READY: 2 }), preparationRevision: 4 },
    ])
    // El conteo de hermanas se hace dentro de la transacción, en todas las estaciones (no el recortado del tablero).
    expect(prismaMock.kdsOrderItem.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ['orderItemId'],
        where: { orderItemId: { in: ['oi-postre', 'oi-taco'] }, kdsOrder: { venueId: 'venue-a', preparationVersion: 1 } },
      }),
    )
    expect(prismaMock.kdsOrder.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'NEW', kitchenDoneAt: null }) }),
    )
  })

  it('regla F: si sólo queda el retenido de varias estaciones, no escribe y dice qué falta liberar', async () => {
    preparar([fila('postre', { HELD: 1, READY: 1 })], [{ orderItemId: 'oi-postre', _count: { _all: 2 } }])
    const r = await finishPreparationTicket('venue-a', 'ticket-a', 'staff-k', [])
    expect(r).toMatchObject({ terminada: false, pendientesDeLiberar: ['Producto postre'] })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('regla B: si una fila cambió de revisión desde que la cocina la vio (otro «Deshacer»), 409 KDS_FINISH_STALE sin escribir', async () => {
    const a = fila('a', { PREPARING: 1 })
    preparar([a, fila('b', { PENDING: 1 })])
    await expect(
      finishPreparationTicket('venue-a', 'ticket-a', 'staff-k', [
        { id: 'a', preparationRevision: 3 },
        { id: 'b', preparationRevision: 2 },
      ]),
    ).rejects.toMatchObject({ statusCode: 409, code: 'KDS_FINISH_STALE', message: 'La comanda cambió. Revisa el tablero.' })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('regla B: una fila nueva que la cocina no vio también es «la comanda cambió»', async () => {
    const a = fila('a', { PREPARING: 1 })
    preparar([a, fila('nueva', { PENDING: 1 })])
    await expect(finishPreparationTicket('venue-a', 'ticket-a', 'staff-k', vistas([a]))).rejects.toMatchObject({
      code: 'KDS_FINISH_STALE',
    })
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
  })

  it('un producto anulado se salta aunque su revisión haya cambiado (no falla)', async () => {
    const a = fila('a', { PENDING: 1 })
    preparar([a, fila('x', { CANCELLED: 1 }, { removedAt: new Date(), preparationRevision: 8 })])
    const r = await finishPreparationTicket('venue-a', 'ticket-a', 'staff-k', [...vistas([a]), { id: 'x', preparationRevision: 3 }])
    expect(r).toMatchObject({ terminada: true })
    expect(r.items.map(i => i.id)).toEqual(['a'])
    expect(prismaMock.kdsOrderItem.updateMany).toHaveBeenCalledTimes(1)
  })

  it('cuenta anulada → PREPARATION_ORDER_CANCELLED; comanda v0 o de otro negocio → NotFound', async () => {
    preparar([fila('a', { PENDING: 1 })])
    prismaMock.order.findFirst.mockResolvedValue({ status: 'CANCELLED' })
    await expect(finishPreparationTicket('venue-a', 'ticket-a', 'staff-k', [])).rejects.toMatchObject({
      code: 'PREPARATION_ORDER_CANCELLED',
    })
    prismaMock.kdsOrder.findFirst.mockReset()
    prismaMock.kdsOrder.findFirst.mockResolvedValue(null)
    await expect(finishPreparationTicket('venue-b', 'ticket-a', 'staff-k', [])).rejects.toMatchObject({ statusCode: 404 })
    expect(prismaMock.kdsOrder.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'ticket-a', venueId: 'venue-b', preparationVersion: 1 } }),
    )
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
  })

  it('otra escritura entre la lectura y el CAS → PREPARATION_CONFLICT (la tablet relee) y nada queda en la bitácora', async () => {
    const a = fila('a', { PENDING: 1 })
    preparar([a])
    prismaMock.kdsOrderItem.updateMany.mockResolvedValue({ count: 0 })
    await expect(finishPreparationTicket('venue-a', 'ticket-a', 'staff-k', vistas([a]))).rejects.toMatchObject({
      code: 'PREPARATION_CONFLICT',
    })
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
  })

  it('sin Pro + Pantalla de cocina no entra a la transacción', async () => {
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(false)
    await expect(finishPreparationTicket('venue-a', 'ticket-a', 'staff-k', [])).rejects.toMatchObject({ statusCode: 403 })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })
})

// hz:6ee38407:D2 regla A: avances atrasados de otra tablet que «Terminar comanda» ya cumplió.
describe('avances tardíos ya cumplidos por «Terminar comanda»', () => {
  const p = (o: Record<string, number>) => ({ HELD: 0, PENDING: 0, PREPARING: 0, READY: 0, DELIVERED: 0, CANCELLED: 0, ...o })
  // FINISH: HELD 2 → READY 2, revisión 0 → 1.
  const terminada = { ...line, preparation: p({ READY: 2 }), preparationRevision: 1 }
  const bitacoraDelFinish = { data: { items: [{ id: 'line-a', revision: 1, before: p({ HELD: 2 }), after: p({ READY: 2 }) }] } }
  const paso = (action: string, expectedRevision: number) => ({ action, items: [{ id: 'line-a', expectedRevision, quantity: 2 }] })
  beforeEach(() => {
    jest.clearAllMocks()
    Object.assign(prismaMock, { posSyncIntent: preparationIntent })
    preparationIntent.updateMany.mockResolvedValue({ count: 1 })
    ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(true)
    prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
    prismaMock.$queryRaw.mockResolvedValue([{ id: 'venue-a' }])
    prismaMock.order.findFirst.mockResolvedValue({ id: 'order-a', status: 'PENDING' })
    prismaMock.kdsOrderItem.updateMany.mockResolvedValue({ count: 1 })
  })

  it('la cadena encolada «Liberar(0) → Preparar(1) → Listo(2)» se reconoce completa: ACK sin cambios y sin pausar la fila', async () => {
    // Liberar pide todas las estaciones del producto: la segunda lectura es la de sus hermanas.
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([terminada])
    prismaMock.activityLog.findFirst.mockImplementation(async (args: any) =>
      args.where.action === 'KITCHEN_FINISH' ? bitacoraDelFinish : null,
    )
    for (const [i, [action, rev]] of (
      [
        ['RELEASE', 0],
        ['START', 1],
        ['READY', 2],
      ] as const
    ).entries()) {
      const r = await applyKitchenPreparation('venue-a', 'order-a', paso(action, rev), 'staff-k', `intent-${i}`)
      expect(r.items).toEqual([{ id: 'line-a', preparation: p({ READY: 2 }), preparationRevision: 1, yaAplicada: true }])
    }
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.create).not.toHaveBeenCalled()
    expect(prismaMock.activityLog.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          venueId: 'venue-a',
          entityId: 'order-a',
          action: 'KITCHEN_FINISH',
          data: { path: ['items'], array_contains: [{ id: 'line-a', revision: 1 }] },
        }),
      }),
    )
    expect(preparationIntent.updateMany).toHaveBeenCalledTimes(3)
  })

  it('con un «Deshacer» después del FINISH (la última escritura ya no es el FINISH), siguen su regla de hoy', async () => {
    const deshecha = { ...line, preparation: p({ PREPARING: 2 }), preparationRevision: 2 }
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([deshecha])
    prismaMock.activityLog.findFirst.mockResolvedValue(null)
    await expect(applyKitchenPreparation('venue-a', 'order-a', paso('RELEASE', 0), 'staff-k', 'i-0')).rejects.toMatchObject({
      code: 'PREPARATION_CONFLICT',
    })
    await expect(applyKitchenPreparation('venue-a', 'order-a', paso('READY', 3), 'staff-k', 'i-2')).rejects.toMatchObject({
      code: 'PREPARATION_REVISION_PENDING',
    })
  })

  it('sin un FINISH en la bitácora, un START viejo sobre un producto listo sigue siendo conflicto (el perdón general no se amplía)', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([terminada])
    prismaMock.activityLog.findFirst.mockResolvedValue(null)
    await expect(applyKitchenPreparation('venue-a', 'order-a', paso('START', 0), 'staff-k', 'i-1')).rejects.toMatchObject({
      code: 'PREPARATION_CONFLICT',
    })
  })

  it('un producto anulado después del FINISH se rechaza como anulado, no se perdona', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([{ ...terminada, removedAt: new Date() }])
    prismaMock.activityLog.findFirst.mockResolvedValue(bitacoraDelFinish)
    await expect(applyKitchenPreparation('venue-a', 'order-a', paso('READY', 2), 'staff-k', 'i-2')).rejects.toMatchObject({
      code: 'PREPARATION_ITEM_REMOVED',
    })
  })

  it('el «Liberar» de la caja con varias filas, todas cumplidas por FINISH, contesta todas con yaAplicada', async () => {
    const b = { ...terminada, id: 'line-b', orderItemId: 'item-b' }
    prismaMock.kdsOrderItem.findMany.mockResolvedValueOnce([terminada, b]).mockResolvedValueOnce([{ id: 'line-a' }, { id: 'line-b' }])
    prismaMock.activityLog.findFirst.mockResolvedValue({
      data: { items: [...bitacoraDelFinish.data.items, { id: 'line-b', revision: 1, before: p({ HELD: 2 }), after: p({ READY: 2 }) }] },
    })
    const r = await applyKitchenPreparation(
      'venue-a',
      'order-a',
      {
        action: 'RELEASE',
        items: [
          { id: 'line-a', expectedRevision: 0, quantity: 2 },
          { id: 'line-b', expectedRevision: 0, quantity: 2 },
        ],
      },
      'staff-caja',
      'intent-caja',
    )
    expect(r.items.map(i => i.yaAplicada)).toEqual([true, true])
    expect(prismaMock.kdsOrderItem.updateMany).not.toHaveBeenCalled()
  })

  it('si lo pedido no pasó por el FINISH (una parte se canceló antes), sigue siendo conflicto', async () => {
    prismaMock.kdsOrderItem.findMany.mockResolvedValue([{ ...terminada, preparation: p({ READY: 1, CANCELLED: 1 }) }])
    prismaMock.activityLog.findFirst.mockResolvedValue(bitacoraDelFinish)
    await expect(applyKitchenPreparation('venue-a', 'order-a', paso('START', 0), 'staff-k', 'i-1')).rejects.toMatchObject({
      code: 'PREPARATION_CONFLICT',
    })
  })
})
