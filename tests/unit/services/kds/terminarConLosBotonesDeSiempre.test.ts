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

describe('Codex código r1 #1 y r4: la cadena atrasada de otra tablet contra Terminar → Deshacer', () => {
  // La consulta a la bitácora que hace el SERVIDOR: cuántas veces se buscó un renglón de esta acción.
  const busquedas = (action: string) =>
    prismaMock.activityLog.findFirst.mock.calls.filter((c: any[]) => c[0].where.action === `KITCHEN_${action}`).length
  const desenlace = (k: ReturnType<typeof cocina>, action: string, rev: number) =>
    k.paso(action, rev, 2).then(
      r => ({ ack: r.items[0] }),
      e => ({ code: e.code }),
    )

  it('ningún paso vuelve a cerrar la comanda: «Liberar» es la liberación de Terminar; «Preparar» y «Listo» como en develop (conflicto)', async () => {
    const k = cocina([nueva()])
    await k.terminar()
    await k.deshacer()
    expect(k.fila()).toMatchObject({ preparation: p({ PREPARING: 2 }), preparationRevision: 4 })
    prismaMock.activityLog.findFirst.mockClear()

    const res = [await desenlace(k, 'RELEASE', 0), await desenlace(k, 'START', 1), await desenlace(k, 'READY', 2)]
    expect(res).toEqual([
      { ack: { id: 'line-a', preparation: p({ PENDING: 2 }), preparationRevision: 1, yaAplicada: true } },
      { code: 'PREPARATION_CONFLICT' },
      { code: 'PREPARATION_CONFLICT' },
    ])
    // Un «Preparar» o «Listo» atrasado ya no consulta la bitácora (Codex código r4 #1 y #2): conflicto inmediato, como develop.
    expect(busquedas('START') + busquedas('READY')).toBe(0)
    // «Deshacer» manda: la fila y la comanda siguen como las dejó.
    expect(k.fila()).toMatchObject({ preparation: p({ PREPARING: 2 }), preparationRevision: 4 })
    expect(k.comanda()).toMatchObject({ status: 'PREPARING', kitchenDoneAt: null })
  })

  it('sin «Deshacer», la misma cadena: «Liberar» rev 1, «Preparar» conflicto y «Listo» justo una revisión atrás como develop (rev 3)', async () => {
    const k = cocina([nueva()])
    await k.terminar()
    const res = [await desenlace(k, 'RELEASE', 0), await desenlace(k, 'START', 1), await desenlace(k, 'READY', 2)]
    expect(res).toEqual([
      { ack: { id: 'line-a', preparation: p({ PENDING: 2 }), preparationRevision: 1, yaAplicada: true } },
      { code: 'PREPARATION_CONFLICT' },
      { ack: { id: 'line-a', preparation: p({ READY: 2 }), preparationRevision: 3, yaAplicada: true } },
    ])
    expect(k.fila().preparationRevision).toBe(3)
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

describe('el «Liberar» atrasado de la caja después de Terminar', () => {
  it('se contesta yaAplicada con la revisión de la liberación (sin segundo papel), sin escribir', async () => {
    const k = cocina([nueva()])
    await k.terminar()
    const antes = k.bitacora.length
    const r = await k.paso('RELEASE', 0, 2)
    expect(r.items).toEqual([{ id: 'line-a', preparation: p({ PENDING: 2 }), preparationRevision: 1, yaAplicada: true }])
    expect(k.fila().preparationRevision).toBe(3)
    expect(k.bitacora).toHaveLength(antes)
  })
})

describe('Codex código r1 #3 y r2 N3/N4: una revisión futura siempre espera, como en develop', () => {
  const dosEstaciones = (cantidad: number) =>
    cocina([
      nueva({ quantity: cantidad, preparation: p({ HELD: cantidad }) }),
      nueva({ id: 'line-b', kdsOrderId: 'ticket-b', externalLineId: 'sync:r:1', quantity: cantidad, preparation: p({ HELD: cantidad }) }),
    ])
  const desenlace = (k: ReturnType<typeof cocina>, action: string, rev: number) =>
    k.paso(action, rev, 1).then(
      r => ({ ack: r.items[0] }),
      e => ({ code: e.code }),
    )

  it('N3: los avances de la pieza retenida no se dan por hechos; esperan y se aplican cuando la caja la libera', async () => {
    const k = dosEstaciones(2)
    await k.paso('RELEASE', 0, 1, ['line-a', 'line-b']) // la caja libera 1 de 2 en sus dos estaciones
    await k.terminar() // la estación A termina la pieza liberada; la retenida se queda
    expect(k.fila()).toMatchObject({ preparation: p({ HELD: 1, READY: 1 }), preparationRevision: 3 })
    // La tablet de A, sin red, ya había visto liberar la segunda pieza y la avanzó: Preparar(4) y Listo(5).
    expect(await desenlace(k, 'START', 4)).toEqual({ code: 'PREPARATION_REVISION_PENDING' })
    expect(await desenlace(k, 'READY', 5)).toEqual({ code: 'PREPARATION_REVISION_PENDING' })
    expect(k.fila()).toMatchObject({ preparation: p({ HELD: 1, READY: 1 }), preparationRevision: 3 })
    // La caja libera la segunda pieza en sus dos estaciones; los avances que esperaban se aplican y no se pierde nada.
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

  it('N4: un «Listo» que pide una revisión futura nunca recibe un ACK con una revisión menor (espera, como en develop)', async () => {
    const k = cocina([nueva({ preparation: p({ PENDING: 2 }) })])
    await k.paso('START', 0, 2) // otra cocina prepara y marca listas las dos (revisión 2)
    await k.paso('READY', 1, 2)
    expect(await desenlace(k, 'READY', 3)).toEqual({ code: 'PREPARATION_REVISION_PENDING' })
    expect(k.fila()).toMatchObject({ preparation: p({ READY: 2 }), preparationRevision: 2 })
  })

  it('#3: la cola pieza por pieza contra Terminar: lo distinto se rechaza y la revisión futura espera (deuda anotada)', async () => {
    const k = dosEstaciones(3)
    await k.paso('RELEASE', 0, 2, ['line-a', 'line-b'])
    const t = await k.terminar()
    expect(t).toMatchObject({ terminada: false, pendientesDeLiberar: ['Postre'] })
    expect(k.fila()).toMatchObject({ preparation: p({ HELD: 1, READY: 2 }), preparationRevision: 3 })
    const res = [
      await desenlace(k, 'START', 1),
      await desenlace(k, 'READY', 2),
      await desenlace(k, 'START', 3),
      await desenlace(k, 'READY', 4),
    ]
    expect(res).toEqual([
      { code: 'PREPARATION_CONFLICT' },
      { code: 'PREPARATION_CONFLICT' },
      { code: 'PREPARATION_CONFLICT' },
      { code: 'PREPARATION_REVISION_PENDING' },
    ])
  })
})

describe('el reconocedor por historia no se vuelve un perdón general', () => {
  it('dos aparatos liberan 1 de 2 desde la misma revisión: el segundo sigue siendo conflicto (no se sabe si era otra pieza)', async () => {
    const k = cocina([nueva()])
    await k.paso('RELEASE', 0, 1)
    await expect(k.paso('RELEASE', 0, 1)).rejects.toMatchObject({ code: 'PREPARATION_CONFLICT' })
  })

  it('un paso distinto del que está en la historia (otra cantidad u origen) sigue siendo conflicto', async () => {
    const k = cocina([nueva()])
    await k.terminar()
    await expect(k.paso('START', 1, 1)).rejects.toMatchObject({ code: 'PREPARATION_CONFLICT' })
    await expect(
      applyKitchenPreparation(
        'venue-a',
        'order-a',
        { action: 'READY', items: [{ id: 'line-a', expectedRevision: 2, quantity: 2, from: 'PENDING' }] },
        'staff-tablet',
        'intent-x',
      ),
    ).rejects.toMatchObject({ code: 'PREPARATION_CONFLICT' })
  })

  it('Codex r4 #3 (develop): una liberación vieja que NO escribió Terminar, con otro avance después, sigue siendo conflicto', async () => {
    const k = cocina([nueva()])
    await k.paso('RELEASE', 0, 2)
    await k.paso('START', 1, 1)
    await expect(k.paso('RELEASE', 0, 2)).rejects.toMatchObject({ code: 'PREPARATION_CONFLICT' })
  })

  it('develop: la misma liberación repetida justo después (revisión + 1) sigue respondiendo bien, con la revisión actual', async () => {
    const k = cocina([nueva()])
    await k.paso('RELEASE', 0, 2)
    expect((await k.paso('RELEASE', 0, 2)).items[0]).toEqual({
      id: 'line-a',
      preparation: p({ PENDING: 2 }),
      preparationRevision: 1,
      yaAplicada: true,
    })
  })

  it('Codex r3 R3-3: si falla la consulta del «Liberar» atrasado contra Terminar, es el conflicto de develop, no RETRY', async () => {
    const k = cocina([nueva()])
    await k.terminar()
    prismaMock.activityLog.findFirst.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
    await expect(k.paso('RELEASE', 0, 2)).rejects.toMatchObject({ code: 'PREPARATION_CONFLICT' })
  })

  it('Codex r4 #1 (R3-2): un «Preparar» atrasado no se da por hecho aunque Terminar escribió uno idéntico (cancelación en medio)', async () => {
    const k = cocina([nueva({ preparation: p({ PENDING: 2 }) })])
    // Una pantalla sin red guardó «Preparar 1» (0) y «Preparar 1» (1). La caja cancela una pieza y la cocina termina la otra.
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

  it('Codex r5 #5 (develop): en la consulta que develop sí hacía (revisión + 1, ya cumplido), el error de la base sigue subiendo', async () => {
    const k = cocina([nueva()])
    await k.paso('RELEASE', 0, 2)
    prismaMock.activityLog.findFirst.mockRejectedValueOnce(new Error('Connection terminated unexpectedly'))
    await expect(k.paso('RELEASE', 0, 2)).rejects.toThrow('Connection terminated unexpectedly')
  })

  it('un producto anulado después se rechaza como anulado, aunque su paso esté en la historia', async () => {
    const k = cocina([nueva()])
    await k.terminar()
    k.fila().removedAt = new Date()
    await expect(k.paso('READY', 2, 2)).rejects.toMatchObject({ code: 'PREPARATION_ITEM_REMOVED' })
  })
})
