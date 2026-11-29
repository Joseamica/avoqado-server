/**
 * hz:6ee38407:D2 · dirección tras la auditoría de Codex del código r1 (28-nov-2026): «Terminar comanda» aprieta por la cocina los
 * botones de siempre (Liberar → Preparar → Listo, cada uno con su revisión y su bitácora), y un paso atrasado que ya está en la
 * historia se contesta como la primera vez. Estas pruebas corren los servicios reales sobre una cocina en memoria (filas, comandas y
 * bitácora), para recorrer Terminar → Deshacer → la cola atrasada tal como pasaría en la base.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { applyKitchenPreparation, finishPreparationTicket, recallPreparationTicket } from '@/services/kds/kitchenPreparation.service'
import type { PreparationCounts } from '@/services/kds/kitchenPreparation'

jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn() }))

const p = (o: Partial<PreparationCounts>): PreparationCounts => ({
  HELD: 0,
  PENDING: 0,
  PREPARING: 0,
  READY: 0,
  DELIVERED: 0,
  CANCELLED: 0,
  ...o,
})
const copia = <T>(v: T): T => JSON.parse(JSON.stringify(v))

type Fila = {
  id: string
  kdsOrderId: string
  orderItemId: string
  externalLineId: string
  productName: string
  quantity: number
  preparation: PreparationCounts
  preparationRevision: number
  removedAt: Date | null
}

/** Una cocina en memoria: lo que los servicios leen y escriben, con el CAS por revisión de verdad. */
function cocina(filas: Fila[]) {
  const comandas = new Map(
    [...new Set(filas.map(f => f.kdsOrderId))].map(id => [
      id,
      {
        id,
        venueId: 'venue-a',
        orderId: 'order-a',
        printStationId: `st-${id}`,
        sourceKey: `round:r:st-${id}`,
        preparationVersion: 1,
        status: 'NEW',
        kitchenDoneAt: null as Date | null,
        archivedAt: null as Date | null,
      },
    ]),
  )
  const bitacora: Array<{ action: string; data: any }> = []
  const conComanda = (f: Fila) => ({ ...copia(f), removedAt: f.removedAt, kdsOrder: { ...comandas.get(f.kdsOrderId)! } })
  prismaMock.$transaction.mockImplementation(async (cb: any) => cb(prismaMock))
  prismaMock.$queryRaw.mockResolvedValue([{ id: 'venue-a' }])
  prismaMock.order.findFirst.mockResolvedValue({ id: 'order-a', status: 'PENDING' })
  prismaMock.kdsOrder.findFirst.mockImplementation((async (a: any) => {
    const k = comandas.get(a.where.id)
    return k ? { ...k } : null
  }) as any)
  prismaMock.kdsOrder.updateMany.mockImplementation((async (a: any) => {
    Object.assign(comandas.get(a.where.id)!, a.data)
    return { count: 1 }
  }) as any)
  prismaMock.kdsOrderItem.findMany.mockImplementation((async (a: any) => {
    const w = a.where
    let r = filas
    if (w.OR) r = r.filter(f => w.OR.some((s: any) => s.id === f.id))
    if (w.orderItemId?.in) r = r.filter(f => w.orderItemId.in.includes(f.orderItemId))
    if (typeof w.kdsOrderId === 'string') r = r.filter(f => f.kdsOrderId === w.kdsOrderId)
    if (w.kdsOrderId?.in) r = r.filter(f => w.kdsOrderId.in.includes(f.kdsOrderId))
    return r.map(conComanda)
  }) as any)
  prismaMock.kdsOrderItem.groupBy.mockImplementation((async (a: any) =>
    a.where.orderItemId.in.map((id: string) => ({
      orderItemId: id,
      _count: { _all: filas.filter(f => f.orderItemId === id).length },
    }))) as any)
  prismaMock.kdsOrderItem.updateMany.mockImplementation((async (a: any) => {
    const f = filas.find(x => x.id === a.where.id && x.preparationRevision === a.where.preparationRevision && x.removedAt == null)
    if (!f) return { count: 0 }
    f.preparation = copia(a.data.preparation)
    f.preparationRevision += a.data.preparationRevision.increment
    return { count: 1 }
  }) as any)
  prismaMock.activityLog.create.mockImplementation((async (a: any) => {
    bitacora.push({ action: a.data.action, data: copia(a.data.data) })
    return { id: `log-${bitacora.length}` }
  }) as any)
  prismaMock.activityLog.findFirst.mockImplementation((async (a: any) => {
    const [{ id, revision }] = a.where.data.array_contains
    const hallada = [...bitacora]
      .reverse()
      .find(b => b.action === a.where.action && b.data.items.some((i: any) => i.id === id && i.revision === revision))
    return hallada ? { data: copia(hallada.data) } : null
  }) as any)
  Object.assign(prismaMock, { posSyncIntent: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) } })

  const fila = (id = 'line-a') => filas.find(f => f.id === id)!
  return {
    fila,
    comanda: (id = 'ticket-a') => comandas.get(id)!,
    bitacora,
    terminar: (ticket = 'ticket-a') =>
      finishPreparationTicket(
        'venue-a',
        ticket,
        'staff-cocina',
        filas.filter(f => f.kdsOrderId === ticket).map(f => ({ id: f.id, preparationRevision: f.preparationRevision })),
      ),
    deshacer: (ticket = 'ticket-a') =>
      recallPreparationTicket('venue-a', ticket, 'staff-cocina', comandas.get(ticket)!.kitchenDoneAt!.toISOString()),
    /** Un paso que llega por la cola (con su intento), como lo guardó una tablet sin red. */
    paso: (action: string, expectedRevision: number, quantity: number, ids: string[] = ['line-a']) =>
      applyKitchenPreparation(
        'venue-a',
        'order-a',
        { action, items: ids.map(id => ({ id, expectedRevision, quantity })) },
        'staff-tablet',
        `intent-${action}-${expectedRevision}-${ids.join('+')}`,
      ),
  }
}

const nueva = (over: Partial<Fila> = {}): Fila => ({
  id: 'line-a',
  kdsOrderId: 'ticket-a',
  orderItemId: 'item-a',
  externalLineId: 'sync:r:0',
  productName: 'Postre',
  quantity: 2,
  preparation: p({ HELD: 2 }),
  preparationRevision: 0,
  removedAt: null,
  ...over,
})

beforeEach(() => {
  jest.clearAllMocks()
  ;(venueHasFeatureAccess as jest.Mock).mockResolvedValue(true)
})

describe('«Terminar» aprieta los botones de siempre', () => {
  it('cada paso sube la revisión en 1 y deja su bitácora de siempre (Liberar, Preparar, Listo) marcada desdeTerminar', async () => {
    const k = cocina([nueva()])
    const r = await k.terminar()
    expect(r.items).toEqual([{ id: 'line-a', preparation: p({ READY: 2 }), preparationRevision: 3 }])
    expect(k.fila()).toMatchObject({ preparation: p({ READY: 2 }), preparationRevision: 3 })
    expect(k.bitacora.map(b => b.action)).toEqual(['KITCHEN_RELEASE', 'KITCHEN_START', 'KITCHEN_READY'])
    expect(k.bitacora.map(b => b.data.items)).toEqual([
      [expect.objectContaining({ id: 'line-a', revision: 1, before: p({ HELD: 2 }), after: p({ PENDING: 2 }) })],
      [expect.objectContaining({ id: 'line-a', revision: 2, before: p({ PENDING: 2 }), after: p({ PREPARING: 2 }) })],
      [expect.objectContaining({ id: 'line-a', revision: 3, before: p({ PREPARING: 2 }), after: p({ READY: 2 }) })],
    ])
    expect(k.bitacora.every(b => b.data.desdeTerminar === true)).toBe(true)
    expect(k.comanda()).toMatchObject({ status: 'READY', kitchenDoneAt: expect.any(Date) })
  })
})

// «Un solo jefe» (founder, 28-nov, tras Codex código r5): sin reconocimiento por historia. Un paso atrasado se porta como en develop,
// con UNA regla por estado: un «Liberar» de una fila que ya no tiene nada retenido no tiene nada que hacer y se contesta yaAplicada
// con la fila como está.
const busquedas = () => prismaMock.activityLog.findFirst.mock.calls.length
const desenlace = (k: ReturnType<typeof cocina>, action: string, rev: number, quantity = 2) =>
  k.paso(action, rev, quantity).then(
    r => ({ ack: r.items[0] }),
    e => ({ code: e.code }),
  )

describe('Codex código r1 #1: la cadena atrasada de otra tablet contra Terminar → Deshacer', () => {
  it('«Liberar» no tiene nada que liberar (ACK con la fila como está); «Preparar» y «Listo» conflicto; nada vuelve a cerrar', async () => {
    const k = cocina([nueva()])
    await k.terminar()
    await k.deshacer()
    expect(k.fila()).toMatchObject({ preparation: p({ PREPARING: 2 }), preparationRevision: 4 })
    prismaMock.activityLog.findFirst.mockClear()

    const res = [await desenlace(k, 'RELEASE', 0), await desenlace(k, 'START', 1), await desenlace(k, 'READY', 2)]
    expect(res).toEqual([
      { ack: { id: 'line-a', preparation: p({ PREPARING: 2 }), preparationRevision: 4, yaAplicada: true } },
      { code: 'PREPARATION_CONFLICT' },
      { code: 'PREPARATION_CONFLICT' },
    ])
    expect(busquedas()).toBe(0) // nadie lee la bitácora para un paso atrasado que develop no leía
    expect(k.fila()).toMatchObject({ preparation: p({ PREPARING: 2 }), preparationRevision: 4 })
    expect(k.comanda()).toMatchObject({ status: 'PREPARING', kitchenDoneAt: null })
  })

  it('sin «Deshacer»: «Liberar» ACK con la fila (rev 3), «Preparar» conflicto, «Listo» una revisión atrás como develop', async () => {
    const k = cocina([nueva()])
    await k.terminar()
    const res = [await desenlace(k, 'RELEASE', 0), await desenlace(k, 'START', 1), await desenlace(k, 'READY', 2)]
    expect(res).toEqual([
      { ack: { id: 'line-a', preparation: p({ READY: 2 }), preparationRevision: 3, yaAplicada: true } },
      { code: 'PREPARATION_CONFLICT' },
      { ack: { id: 'line-a', preparation: p({ READY: 2 }), preparationRevision: 3, yaAplicada: true } },
    ])
  })

  it('«Deshacer» y luego un paso que todavía tiene trabajo: igual que hoy (una revisión futura espera; la actual se aplica)', async () => {
    const k = cocina([nueva()])
    await k.terminar()
    await k.deshacer()
    await expect(k.paso('READY', 5, 2)).rejects.toMatchObject({ code: 'PREPARATION_REVISION_PENDING' })
    const r = await k.paso('READY', 4, 2)
    expect(r.items[0]).toEqual({ id: 'line-a', preparation: p({ READY: 2 }), preparationRevision: 5 })
  })
})

describe('«Liberar» de una fila sin nada retenido (la única regla nueva)', () => {
  it('el «Liberar» atrasado de la caja después de Terminar: yaAplicada con la fila actual, sin escribir ni leer la bitácora', async () => {
    const k = cocina([nueva()])
    await k.terminar()
    const antes = k.bitacora.length
    prismaMock.activityLog.findFirst.mockClear()
    const r = await k.paso('RELEASE', 0, 2)
    // Todos los renglones con yaAplicada: la caja no saca un segundo papel «LIBERAR».
    expect(r.items).toEqual([{ id: 'line-a', preparation: p({ READY: 2 }), preparationRevision: 3, yaAplicada: true }])
    expect(k.fila().preparationRevision).toBe(3)
    expect(k.bitacora).toHaveLength(antes)
    expect(busquedas()).toBe(0)
  })

  it('con una revisión FUTURA y nada retenido: ACK, no RETRY (esperar no cambia que no hay nada que liberar)', async () => {
    const k = cocina([nueva({ preparation: p({ PENDING: 2 }), preparationRevision: 1 })])
    expect(await desenlace(k, 'RELEASE', 5)).toEqual({
      ack: { id: 'line-a', preparation: p({ PENDING: 2 }), preparationRevision: 1, yaAplicada: true },
    })
  })

  it('con la revisión igual y nada retenido también es ACK sin escribir', async () => {
    const k = cocina([nueva({ preparation: p({ READY: 2 }), preparationRevision: 2 })])
    expect(await desenlace(k, 'RELEASE', 2)).toEqual({
      ack: { id: 'line-a', preparation: p({ READY: 2 }), preparationRevision: 2, yaAplicada: true },
    })
    expect(k.fila().preparationRevision).toBe(2)
  })

  it('con algo retenido (producto de dos estaciones que Terminar conservó) es exactamente develop', async () => {
    const k = cocina([
      nueva({ preparation: p({ HELD: 1, READY: 1 }), preparationRevision: 3 }),
      nueva({
        id: 'line-b',
        kdsOrderId: 'ticket-b',
        externalLineId: 'sync:r:1',
        preparation: p({ HELD: 1, PENDING: 1 }),
        preparationRevision: 1,
      }),
    ])
    // Revisión vieja: conflicto. Futura: espera. La de hoy: se aplica en las dos estaciones.
    await expect(k.paso('RELEASE', 0, 1, ['line-a', 'line-b'])).rejects.toMatchObject({ code: 'PREPARATION_CONFLICT' })
    await expect(
      applyKitchenPreparation(
        'venue-a',
        'order-a',
        {
          action: 'RELEASE',
          items: [
            { id: 'line-a', expectedRevision: 9, quantity: 1 },
            { id: 'line-b', expectedRevision: 1, quantity: 1 },
          ],
        },
        'staff-caja',
        'intent-futuro',
      ),
    ).rejects.toMatchObject({ code: 'PREPARATION_REVISION_PENDING' })
    const r = await applyKitchenPreparation(
      'venue-a',
      'order-a',
      {
        action: 'RELEASE',
        items: [
          { id: 'line-a', expectedRevision: 3, quantity: 1 },
          { id: 'line-b', expectedRevision: 1, quantity: 1 },
        ],
      },
      'staff-caja',
    )
    expect(r.items.map(i => [i.preparationRevision, i.yaAplicada])).toEqual([
      [4, undefined],
      [2, undefined],
    ])
  })
})

describe('una revisión futura con trabajo espera, como en develop (Codex r2 N3/N4)', () => {
  it('N3: los avances de la pieza retenida esperan y se aplican cuando la caja la libera', async () => {
    const k = cocina([
      nueva({ preparation: p({ HELD: 2 }) }),
      nueva({ id: 'line-b', kdsOrderId: 'ticket-b', externalLineId: 'sync:r:1', preparation: p({ HELD: 2 }) }),
    ])
    await k.paso('RELEASE', 0, 1, ['line-a', 'line-b'])
    await k.terminar()
    expect(k.fila()).toMatchObject({ preparation: p({ HELD: 1, READY: 1 }), preparationRevision: 3 })
    expect(await desenlace(k, 'START', 4, 1)).toEqual({ code: 'PREPARATION_REVISION_PENDING' })
    expect(await desenlace(k, 'READY', 5, 1)).toEqual({ code: 'PREPARATION_REVISION_PENDING' })
    await applyKitchenPreparation(
      'venue-a',
      'order-a',
      {
        action: 'RELEASE',
        items: [
          { id: 'line-a', expectedRevision: 3, quantity: 1 },
          { id: 'line-b', expectedRevision: 1, quantity: 1 },
        ],
      },
      'staff-caja',
    )
    expect((await k.paso('START', 4, 1)).items[0]).toMatchObject({ preparationRevision: 5 })
    expect((await k.paso('READY', 5, 1)).items[0]).toMatchObject({ preparation: p({ READY: 2 }), preparationRevision: 6 })
  })

  it('N4: un «Listo» que pide una revisión futura nunca recibe un ACK con una revisión menor', async () => {
    const k = cocina([nueva({ preparation: p({ PENDING: 2 }) })])
    await k.paso('START', 0, 2)
    await k.paso('READY', 1, 2)
    expect(await desenlace(k, 'READY', 3, 1)).toEqual({ code: 'PREPARATION_REVISION_PENDING' })
  })
})

describe('lo demás, como develop', () => {
  it('dos aparatos liberan 1 de 2 desde la misma revisión: el segundo es conflicto (aún hay algo retenido)', async () => {
    const k = cocina([nueva()])
    await k.paso('RELEASE', 0, 1)
    await expect(k.paso('RELEASE', 0, 1)).rejects.toMatchObject({ code: 'PREPARATION_CONFLICT' })
  })

  it('un «Preparar» atrasado no se da por hecho aunque Terminar escribió uno idéntico (cancelación en medio)', async () => {
    const k = cocina([nueva({ preparation: p({ PENDING: 2 }) })])
    await applyKitchenPreparation(
      'venue-a',
      'order-a',
      { action: 'CANCEL', reason: 'Se fue la mesa', items: [{ id: 'line-a', expectedRevision: 0, quantity: 1, from: 'PENDING' }] },
      'staff-caja',
    )
    await k.terminar()
    await expect(k.paso('START', 0, 1)).rejects.toMatchObject({ code: 'PREPARATION_CONFLICT' })
    await expect(k.paso('START', 1, 1)).rejects.toMatchObject({ code: 'PREPARATION_CONFLICT' })
  })

  it('Codex r5 #5 (develop): en la consulta que develop sí hace («Listo» una revisión atrás, ya cumplido) el error de la base sube', async () => {
    const k = cocina([nueva({ preparation: p({ PREPARING: 2 }) })])
    await k.paso('READY', 0, 2)
    prismaMock.activityLog.findFirst.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
    await expect(k.paso('READY', 0, 2)).rejects.toThrow('Connection terminated unexpectedly')
  })

  it('un producto anulado se rechaza como anulado (también un «Liberar» sin nada retenido)', async () => {
    const k = cocina([nueva()])
    await k.terminar()
    k.fila().removedAt = new Date()
    await expect(k.paso('READY', 2, 2)).rejects.toMatchObject({ code: 'PREPARATION_ITEM_REMOVED' })
    await expect(k.paso('RELEASE', 0, 2)).rejects.toMatchObject({ code: 'PREPARATION_ITEM_REMOVED' })
  })
})
