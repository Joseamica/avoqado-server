import { DeliveryOrderEventStatus } from '@prisma/client'

// ── Mocks ────────────────────────────────────────────────────────────────────
// prisma.deliveryOrderEvent is already registered as a mock model by the global
// setup (tests/__helpers__/setup.ts) — no local jest.mock('@/utils/prismaClient')
// needed (pattern: tests/unit/services/delivery-channels/deliveryOrderIngestion.test.ts).

jest.mock('@/utils/retry', () => ({
  __esModule: true,
  retry: jest.fn((fn: () => Promise<any>) => fn()),
  shouldRetryDbConnectionError: jest.fn(),
}))

jest.mock('@/services/delivery-channels/providers/deliverect/deliverect.mapper', () => ({
  parseDeliverectOrder: jest.fn(),
}))

jest.mock('@/services/delivery-channels/core/deliveryOrderIngestion.service', () => ({
  ingestDeliveryOrder: jest.fn(),
}))

jest.mock('@/services/delivery-channels/core/deliveryWebhookEvent.service', () => ({
  markEventResult: jest.fn(),
}))

jest.mock('@/services/delivery-channels/providers/uber-eats/uber.eventProcessor', () => ({
  processUberEvent: jest.fn(),
  CAMBIO_SIN_CONFIRMAR: 'CAMBIO_SIN_CONFIRMAR',
}))
jest.mock('@/services/delivery-channels/providers/rappi/rappi.eventProcessor', () => ({
  processRappiEvent: jest.fn(),
}))

import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'
import { parseDeliverectOrder } from '@/services/delivery-channels/providers/deliverect/deliverect.mapper'
import { ingestDeliveryOrder } from '@/services/delivery-channels/core/deliveryOrderIngestion.service'
import { markEventResult } from '@/services/delivery-channels/core/deliveryWebhookEvent.service'
import { processUberEvent } from '@/services/delivery-channels/providers/uber-eats/uber.eventProcessor'
import { processRappiEvent } from '@/services/delivery-channels/providers/rappi/rappi.eventProcessor'
import * as jobContext from '@/observability/jobContext'
import { DeliveryWebhookReconciliationJob } from '@/jobs/delivery-webhook-reconciliation.job'

const mockedFindMany = (prisma as any).deliveryOrderEvent.findMany as jest.Mock
const mockedUpdateMany = (prisma as any).deliveryOrderEvent.updateMany as jest.Mock
const mockedUpdate = (prisma as any).deliveryOrderEvent.update as jest.Mock
const mockedRetry = retry as jest.Mock
const mockedParse = parseDeliverectOrder as jest.Mock
const mockedIngest = ingestDeliveryOrder as jest.Mock
const mockedMarkEventResult = markEventResult as jest.Mock
const mockedProcessUber = processUberEvent as jest.Mock
const mockedProcessRappi = processRappiEvent as jest.Mock

// ── Fixtures ──────────────────────────────────────────────────────────────────

const NOW = new Date('2026-07-18T12:00:00.000Z').getTime()
const activeLink: any = { id: 'link_1', venueId: 'venue_1', provider: 'DELIVERECT' }

function makeEvent(overrides: Partial<any> = {}) {
  return {
    id: 'evt_1',
    provider: 'DELIVERECT',
    externalEventId: 'ext_1',
    eventType: 'order',
    status: DeliveryOrderEventStatus.FAILED,
    error: 'some previous ingestion error',
    channelLinkId: 'link_1',
    channelLink: activeLink,
    venueId: 'venue_1',
    payload: { channelOrderId: 'ext_1', items: [] },
    orderId: null,
    receivedAt: new Date(NOW - 3600_000), // 1h ago — within both FAILED and RECEIVED windows
    processedAt: null,
    attemptCount: 0,
    nextAttemptAt: null,
    ...overrides,
  }
}

/** Evalúa el `where` REAL del job sobre una tabla en memoria (sólo los operadores que usa). */
const cumple = (f: any, w: any): boolean =>
  Object.entries(w ?? {}).every(([k, v]: [string, any]) => {
    if (k === 'AND') return v.every((x: any) => cumple(f, x))
    if (k === 'OR') return v.some((x: any) => cumple(f, x))
    if (k === 'NOT') return !cumple(f, v)
    const x = f[k]
    if (v === null) return x == null
    if (typeof v !== 'object' || v instanceof Date) return x === v
    return Object.entries(v).every(([op, arg]: [string, any]) => {
      const n = (d: any) => (d instanceof Date ? d.getTime() : d)
      if (op === 'in') return arg.includes(x)
      if (op === 'notIn') return x != null && !arg.includes(x)
      if (op === 'gte') return x != null && n(x) >= n(arg)
      if (op === 'lt') return x != null && n(x) < n(arg)
      if (op === 'lte') return x != null && n(x) <= n(arg)
      throw new Error(`operador no soportado en la prueba: ${op}`)
    })
  })

describe('DeliveryWebhookReconciliationJob', () => {
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockReturnValue(NOW)
    ;[
      mockedFindMany,
      mockedUpdateMany,
      mockedUpdate,
      mockedRetry,
      mockedParse,
      mockedIngest,
      mockedMarkEventResult,
      mockedProcessUber,
      mockedProcessRappi,
    ].forEach(m => m.mockReset())
    mockedRetry.mockImplementation((fn: () => Promise<any>) => fn())
    // N-5: una pasada hace hasta TRES lecturas (carril urgente, carril de seguimiento, barrido de
    // 24 h); la que una prueba no siembra contesta vacía.
    mockedFindMany.mockResolvedValue([])
    mockedUpdateMany.mockResolvedValue({ count: 0 })
    mockedUpdate.mockResolvedValue({})
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  // ── New behavior ─────────────────────────────────────────────────────────

  it('reprocesses a FAILED event younger than 24h: re-parses the payload, re-ingests, marks PROCESSED with the resulting orderId', async () => {
    const event = makeEvent({ id: 'evt_failed', status: DeliveryOrderEventStatus.FAILED })
    mockedFindMany.mockResolvedValueOnce([event]).mockResolvedValueOnce([])
    const normalized = { externalId: 'ext_1', raw: event.payload }
    mockedParse.mockReturnValue(normalized)
    mockedIngest.mockResolvedValue({ order: { id: 'order_1' }, created: false })

    const result = await new DeliveryWebhookReconciliationJob().runOnce()

    expect(mockedParse).toHaveBeenCalledWith(Buffer.from(JSON.stringify(event.payload)), activeLink)
    expect(mockedIngest).toHaveBeenCalledWith(normalized, activeLink)
    expect(mockedMarkEventResult).toHaveBeenCalledWith('evt_failed', DeliveryOrderEventStatus.PROCESSED, 'order_1')
    expect(result).toEqual({ reprocessed: 1, orphaned: 0 })
  })

  it('reprocesses a stuck RECEIVED event older than 10min: idempotent re-ingest recovers the Task 5 bookkeeping failure → PROCESSED, no duplicate', async () => {
    const event = makeEvent({
      id: 'evt_received_stuck',
      status: DeliveryOrderEventStatus.RECEIVED,
      error: null,
      receivedAt: new Date(NOW - 15 * 60_000), // 15 min ago, > 10 min threshold
    })
    mockedFindMany.mockResolvedValueOnce([event]).mockResolvedValueOnce([])
    mockedParse.mockReturnValue({ externalId: 'ext_1', raw: event.payload })
    // The order already exists (ingestDeliveryOrder upserts by venueId_externalId) —
    // this is exactly the recovery path: re-ingest is a no-op on the Order/Payment,
    // and the job's markEventResult(PROCESSED) writes the bookkeeping that failed originally.
    mockedIngest.mockResolvedValue({ order: { id: 'order_existing' }, created: false })

    const result = await new DeliveryWebhookReconciliationJob().runOnce()

    expect(mockedIngest).toHaveBeenCalledTimes(1)
    expect(mockedMarkEventResult).toHaveBeenCalledWith('evt_received_stuck', DeliveryOrderEventStatus.PROCESSED, 'order_existing')
    expect(result.reprocessed).toBe(1)
  })

  it('does NOT touch a RECEIVED event younger than 10 minutes — the scan query excludes it via the receivedAt upper bound', async () => {
    mockedFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await new DeliveryWebhookReconciliationJob().runOnce()

    const scanWhere = mockedFindMany.mock.calls[0][0].where
    const statusOr = scanWhere.AND.find((c: any) => Array.isArray(c.OR) && c.OR[0].status).OR
    const receivedClause = statusOr.find((c: any) => c.status === DeliveryOrderEventStatus.RECEIVED)
    expect(receivedClause.receivedAt.lt).toEqual(new Date(NOW - 10 * 60_000))
    // A 2-minute-old RECEIVED event would NOT satisfy `receivedAt < now-10min` —
    // excluded by construction, proving it can never be returned by this query.
    const freshReceivedAt = new Date(NOW - 2 * 60_000)
    expect(freshReceivedAt.getTime() < receivedClause.receivedAt.lt.getTime()).toBe(false)
    expect(mockedIngest).not.toHaveBeenCalled()
    expect(mockedMarkEventResult).not.toHaveBeenCalled()
  })

  it('the scan query only ever targets FAILED and RECEIVED (never DUPLICATE/PROCESSED)', async () => {
    mockedFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await new DeliveryWebhookReconciliationJob().runOnce()

    const scanWhere = mockedFindMany.mock.calls[0][0].where
    const statusOr = scanWhere.AND.find((c: any) => Array.isArray(c.OR) && c.OR[0].status).OR
    expect(statusOr).toHaveLength(2)
    expect(statusOr.map((c: any) => c.status).sort()).toEqual([DeliveryOrderEventStatus.FAILED, DeliveryOrderEventStatus.RECEIVED].sort())
  })

  it('🔴 el scan sólo selecciona proveedores que este job SABE reconciliar', async () => {
    // Regresión real (2026-08-20): sin filtro, eventos UBER_EATS entraban a
    // `parseDeliverectOrder`, fallaban con "payload sin channelOrderId/items", reintentaban
    // cada 2 min por 24 h y se descartaban. Un pedido REAL de Uber se perdería en silencio.
    // El filtro NO es la lista de proveedores que existen: es la de los que tienen camino
    // propio abajo. Uno seleccionado sin camino cae al parser equivocado; uno con camino y
    // sin seleccionar se queda sin ningún reintento. Los dos lados se amplían JUNTOS.
    mockedFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await new DeliveryWebhookReconciliationJob().runOnce()

    const scanWhere = mockedFindMany.mock.calls[0][0].where
    const filtroProveedor = scanWhere.AND.find((c: any) => c.provider !== undefined)
    expect(filtroProveedor).toBeDefined()
    expect(filtroProveedor.provider.in.sort()).toEqual(['DELIVERECT', 'RAPPI', 'UBER_EATS'])
  })

  it('channelLinkId null (channel link deleted) → marked ORPHANED immediately, regardless of age, WITH the per-event 🚨 ops alert', async () => {
    const event = makeEvent({
      id: 'evt_orphan_immediate',
      channelLink: null,
      channelLinkId: null,
      receivedAt: new Date(NOW - 5 * 60_000), // fresh — immediate orphan doesn't wait for the 24h TTL
    })
    mockedFindMany.mockResolvedValueOnce([event]).mockResolvedValueOnce([])
    mockedUpdateMany.mockResolvedValueOnce({ count: 1 })
    ;(logger.error as jest.Mock).mockClear()

    const result = await new DeliveryWebhookReconciliationJob().runOnce()

    expect(mockedParse).not.toHaveBeenCalled()
    expect(mockedIngest).not.toHaveBeenCalled()
    // Tarea 9: un UPDATE condicionado (sigue FAILED/RECEIVED y sin reclamo vigente), no un `update` por id a ciegas.
    expect(mockedMarkEventResult).not.toHaveBeenCalled()
    expect(mockedUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'evt_orphan_immediate', status: { in: ['FAILED', 'RECEIVED'] } }),
      data: { status: DeliveryOrderEventStatus.FAILED, error: 'ORPHANED', processedAt: expect.any(Date) },
    })
    // BetterStack alerts on the '🚨 [Delivery recon] ORPHANED' pattern — the immediate
    // orphan (deleted channel link) must fire the SAME per-event alert as the 24h sweep,
    // otherwise a venue disabling its integration orphans events with zero ops visibility.
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('🚨 [Delivery recon] ORPHANED'),
      expect.objectContaining({
        eventId: 'evt_orphan_immediate',
        provider: 'DELIVERECT',
        externalEventId: 'ext_1',
        venueId: 'venue_1',
        reason: 'CHANNEL_LINK_DELETED',
      }),
    )
    expect(result).toEqual({ reprocessed: 0, orphaned: 1 })
  })

  // Pendiente de la revisión de la Tarea 8, cerrado en la Tarea 9: el ORPHANED inmediato era un `update` por id SIN condición.
  // Podía regresar a FAILED/ORPHANED un evento que otro proceso acababa de dejar PROCESSED, o dejarlo PROCESSED con
  // `error = 'ORPHANED'` y un 🚨 falso. Ahora protege lo mismo que el barrido de 24 h, más el reclamo vigente.
  describe('🔴 el ORPHANED inmediato (sin vínculo) no pisa lo que otro terminó o tiene reclamado', () => {
    const sinVinculo = (over: Partial<any> = {}) =>
      makeEvent({
        id: 'evt_sin_vinculo',
        provider: 'RAPPI',
        eventType: 'NEW_ORDER',
        channelLink: null,
        channelLinkId: null,
        receivedAt: new Date(NOW - 5 * 60_000),
        ...over,
      })
    /** La base en memoria: las lecturas Y el UPDATE respetan su `where`. `trasLeer` corre después de leer los carriles. */
    const tabla = (filas: any[], trasLeer: () => void = () => {}) => {
      mockedFindMany.mockImplementation(async (args: any) => {
        const res = filas.filter(f => cumple(f, args.where)).map(f => ({ ...f }))
        if (!args.select) trasLeer() // los carriles leen con `include`; el barrido de 24 h, con `select`
        return res.slice(0, args.take ?? res.length)
      })
      mockedUpdateMany.mockImplementation(async ({ where, data }: any) => {
        const tocadas = filas.filter(f => cumple(f, where))
        tocadas.forEach(f => Object.assign(f, data))
        return { count: tocadas.length }
      })
    }
    const huerfanos = () =>
      (logger.error as jest.Mock).mock.calls.filter(([m]) => String(m).includes('🚨 [Delivery recon] ORPHANED delivery event'))

    beforeEach(() => (logger.error as jest.Mock).mockClear())

    it.each([
      ['PROCESSED (lo terminó la petición viva)', { status: DeliveryOrderEventStatus.PROCESSED, error: null, orderId: 'ord_1' }],
      ['con un error terminal', { status: DeliveryOrderEventStatus.FAILED, error: 'PEDIDO_YA_NO_ACTIVO' }],
    ])('si otro lo deja %s entre la lectura y la escritura, se queda así y sin 🚨', async (_caso, despues) => {
      const fila = sinVinculo()
      tabla([fila], () => Object.assign(fila, despues))

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(fila).toMatchObject(despues)
      expect(result.orphaned).toBe(0)
      expect(huerfanos()).toHaveLength(0)
    })

    it('con un reclamo VIGENTE no se toca: lo termina su dueño', async () => {
      const fila = sinVinculo({ claimToken: 'tok-de-otro', lockedUntil: new Date(NOW + 30_000) })
      tabla([fila])

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(fila).toMatchObject({ status: DeliveryOrderEventStatus.FAILED, error: 'some previous ingestion error' })
      expect(result.orphaned).toBe(0)
      expect(huerfanos()).toHaveLength(0)
    })

    it('con un reclamo VENCIDO (su dueño murió) sí queda ORPHANED, con su 🚨', async () => {
      const fila = sinVinculo({ claimToken: 'tok-muerto', lockedUntil: new Date(NOW - 1_000) })
      tabla([fila])

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(fila).toMatchObject({ status: DeliveryOrderEventStatus.FAILED, error: 'ORPHANED' })
      expect(result.orphaned).toBe(1)
      expect(huerfanos()).toHaveLength(1)
    })
  })

  it.each([
    ['ACEPTACION_INCIERTA', 'un pedido de Rappi que quedó así no se vuelve a tomar (registrarlo sería a ciegas)'],
    ['CANCELADO_ANTES_DE_REGISTRAR', 'Rappi ya canceló el pedido antes de registrarlo: reintentarlo lo aceptaría (Tarea 10)'],
    [
      'VARIANTE_BLOQUE_2B',
      'efectivo con repartidor propio o para recoger: lo resuelve el bloque 2b, reintentarlo no cambia nada (Tarea 12)',
    ],
    ['VARIANTE_SIN_CALIBRAR', 'una variante sin calibrar no se registra con dinero adivinado (Tarea 12)'],
  ])('%s es terminal: %s', async error => {
    const incierto = makeEvent({
      id: 'evt_incierto',
      provider: 'RAPPI',
      eventType: 'NEW_ORDER',
      channelLink: { ...activeLink, id: 'link_rappi', provider: 'RAPPI' },
      channelLinkId: 'link_rappi',
      error,
    })
    mockedFindMany.mockImplementation(async (args: any) => [incierto].filter(f => cumple(f, args.where)))

    const job = new DeliveryWebhookReconciliationJob()
    await job.runOnce()
    await job.reprocesarCarrilRappi()

    expect(mockedProcessRappi).not.toHaveBeenCalled()
  })

  it('an event that fails again during reprocessing is left FAILED (no markEventResult write) but its attemptCount/backoff bookkeeping IS updated, so the next pass retries it later', async () => {
    const event = makeEvent({ id: 'evt_throws' })
    mockedFindMany.mockResolvedValueOnce([event]).mockResolvedValueOnce([])
    mockedParse.mockReturnValue({ externalId: 'ext_1', raw: event.payload })
    mockedIngest.mockRejectedValue(new Error('venue not found'))

    const result = await new DeliveryWebhookReconciliationJob().runOnce()

    expect(mockedMarkEventResult).not.toHaveBeenCalled()
    expect(mockedUpdate).toHaveBeenCalledWith({
      where: { id: 'evt_throws' },
      data: { attemptCount: 1, nextAttemptAt: expect.any(Date) },
    })
    expect(result).toEqual({ reprocessed: 0, orphaned: 0 })
  })

  // ── Fix B2 (audit §10.2): backoff + skip-poison ─────────────────────────

  it('Fix B2: agenda un nextAttemptAt FUTURO al fallar — el evento no vuelve a ser seleccionable de inmediato (backoff exponencial)', async () => {
    const event = makeEvent({ id: 'evt_backoff', attemptCount: 2 })
    mockedFindMany.mockResolvedValueOnce([event]).mockResolvedValueOnce([])
    mockedParse.mockReturnValue({ externalId: 'ext_1', raw: event.payload })
    mockedIngest.mockRejectedValue(new Error('boom'))

    await new DeliveryWebhookReconciliationJob().runOnce()

    const call = mockedUpdate.mock.calls[0][0]
    expect(call.where).toEqual({ id: 'evt_backoff' })
    expect(call.data.attemptCount).toBe(3)
    expect(call.data.nextAttemptAt).toBeInstanceOf(Date)
    expect(call.data.nextAttemptAt.getTime()).toBeGreaterThan(NOW)
  })

  it('Fix B2: un evento con attemptCount >= MAX_ATTEMPTS (10) NO se selecciona — poison events nunca vuelven a intentarse', async () => {
    mockedFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await new DeliveryWebhookReconciliationJob().runOnce()

    const scanWhere = mockedFindMany.mock.calls[0][0].where
    expect(scanWhere.AND).toContainEqual({ attemptCount: { lt: 10 } })
  })

  it('Fix B2: el query de selección respeta la ventana de backoff — solo nextAttemptAt <= now O null', async () => {
    mockedFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await new DeliveryWebhookReconciliationJob().runOnce()

    const scanWhere = mockedFindMany.mock.calls[0][0].where
    expect(scanWhere.AND).toContainEqual({ OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: new Date(NOW) } }] })
  })

  it('Fix B2: un evento que llega a MAX_ATTEMPTS (10) al fallar se vuelve poison — queda FAILED, nextAttemptAt null, se loguea UNA vez con el patrón 🚨 POISON', async () => {
    const event = makeEvent({ id: 'evt_poison', attemptCount: 9 }) // this failure is the 10th attempt
    mockedFindMany.mockResolvedValueOnce([event]).mockResolvedValueOnce([])
    mockedParse.mockReturnValue({ externalId: 'ext_1', raw: event.payload })
    mockedIngest.mockRejectedValue(new Error('permanently broken payload'))
    ;(logger.error as jest.Mock).mockClear()

    const result = await new DeliveryWebhookReconciliationJob().runOnce()

    expect(mockedUpdate).toHaveBeenCalledWith({ where: { id: 'evt_poison' }, data: { attemptCount: 10, nextAttemptAt: null } })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('🚨 [Delivery recon] POISON'),
      expect.objectContaining({ eventId: 'evt_poison', attemptCount: 10 }),
    )
    expect(result).toEqual({ reprocessed: 0, orphaned: 0 })
  })

  it('Fix B2: si el bookkeeping de attemptCount/nextAttemptAt falla, NO tumba el resto del batch (misma garantía de aislamiento por-evento)', async () => {
    const bad = makeEvent({ id: 'evt_bad_bookkeeping' })
    const good = makeEvent({ id: 'evt_good' })
    mockedFindMany.mockResolvedValueOnce([bad, good]).mockResolvedValueOnce([])
    mockedParse.mockReturnValue({ externalId: 'ext_1', raw: {} })
    mockedIngest.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ order: { id: 'order_good' }, created: false })
    mockedUpdate.mockRejectedValueOnce(new Error('DB write failed'))

    const result = await new DeliveryWebhookReconciliationJob().runOnce()

    expect(mockedMarkEventResult).toHaveBeenCalledWith('evt_good', DeliveryOrderEventStatus.PROCESSED, 'order_good')
    expect(result.reprocessed).toBe(1)
  })

  it('one event failing does not break the rest of the batch (per-event catch)', async () => {
    const bad = makeEvent({ id: 'evt_bad' })
    const good = makeEvent({ id: 'evt_good' })
    mockedFindMany.mockResolvedValueOnce([bad, good]).mockResolvedValueOnce([])
    mockedParse.mockReturnValue({ externalId: 'ext_1', raw: {} })
    mockedIngest.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({ order: { id: 'order_good' }, created: false })

    const result = await new DeliveryWebhookReconciliationJob().runOnce()

    expect(mockedMarkEventResult).toHaveBeenCalledTimes(1)
    expect(mockedMarkEventResult).toHaveBeenCalledWith('evt_good', DeliveryOrderEventStatus.PROCESSED, 'order_good')
    expect(result.reprocessed).toBe(1)
  })

  it('sweeps a FAILED event older than 24h to ORPHANED, excluded from the scan by age (never handed to parse/ingest)', async () => {
    const staleEvent = {
      id: 'evt_stale',
      provider: 'DELIVERECT',
      externalEventId: 'ext_stale',
      status: DeliveryOrderEventStatus.FAILED,
      venueId: 'venue_1',
      receivedAt: new Date(NOW - 25 * 3600_000), // 25h ago
    }
    mockedFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([staleEvent])
    mockedUpdateMany.mockResolvedValue({ count: 1 })

    const result = await new DeliveryWebhookReconciliationJob().runOnce()

    expect(mockedParse).not.toHaveBeenCalled()
    // Fix 4 (audit): the cutoff/exclusion + take-cap now live on the FETCH (markOrphaned's
    // own findMany, the 3rd findMany call in the pass: after the two lanes, N-5) — the bulk update is scoped to
    // exactly the fetched batch's ids (see below), not this broader where.
    const orphanFetchWhere = mockedFindMany.mock.calls[2][0].where
    expect(orphanFetchWhere.OR).toEqual([
      { error: null },
      {
        error: {
          notIn: [
            'ORPHANED',
            'PEDIDO_YA_NO_ACTIVO',
            'CHANNEL_DISABLED',
            'ACEPTACION_INCIERTA',
            'CANCELADO_ANTES_DE_REGISTRAR',
            'VARIANTE_BLOQUE_2B',
            'VARIANTE_SIN_CALIBRAR',
          ],
        },
      },
    ])
    expect(orphanFetchWhere.receivedAt.lt).toEqual(new Date(NOW - 24 * 3600_000))
    expect(mockedFindMany.mock.calls[2][0].take).toBe(50)
    // The bulk flip is scoped to EXACTLY the fetched (and logged) batch — never the broader
    // orphanWhere — so a row is never marked ORPHANED without first getting its per-event alert.
    // R1: and it KEEPS the eligibility predicates, so a row resolved between SELECT and UPDATE isn't flipped back.
    const orphanUpdateWhere = mockedUpdateMany.mock.calls[0][0].where
    expect(orphanUpdateWhere).toEqual({ ...orphanFetchWhere, id: { in: ['evt_stale'] } })
    expect(mockedUpdateMany.mock.calls[0][0].data).toMatchObject({ status: DeliveryOrderEventStatus.FAILED, error: 'ORPHANED' })
    expect(result.orphaned).toBe(1)
  })

  it('Fix 4 (audit): caps the orphan sweep fetch at BATCH_SIZE, and scopes the bulk update to exactly that fetched batch (never the wider backlog)', async () => {
    const batch = Array.from({ length: 50 }, (_, i) => ({
      id: `evt_stale_${i}`,
      provider: 'DELIVERECT',
      externalEventId: `ext_stale_${i}`,
      status: DeliveryOrderEventStatus.FAILED,
      venueId: 'venue_1',
      receivedAt: new Date(NOW - 25 * 3600_000),
    }))
    mockedFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce(batch)
    mockedUpdateMany.mockResolvedValue({ count: 50 })

    const result = await new DeliveryWebhookReconciliationJob().runOnce()

    // The fetch that feeds the sweep is capped at BATCH_SIZE, same as the rest of the job —
    // an unbounded findMany here would load the ENTIRE expired backlog into memory in one
    // pass (possible memory burst) and emit one logger.error per row in one shot.
    expect(mockedFindMany.mock.calls[2][0].take).toBe(50)
    // The bulk flip never targets more than what was actually fetched/logged this pass —
    // a backlog bigger than BATCH_SIZE finishes across subsequent 2-minute passes instead
    // of being swept unbounded in one shot.
    expect(mockedUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { ...mockedFindMany.mock.calls[2][0].where, id: { in: batch.map(row => row.id) } } }),
    )
    expect(result.orphaned).toBe(50)
  })

  it('never re-touches a row already marked ORPHANED — both the scan and the sweep exclude error:"ORPHANED" (no infinite loop)', async () => {
    mockedFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await new DeliveryWebhookReconciliationJob().runOnce()

    const scanWhere = mockedFindMany.mock.calls[0][0].where
    const nullSafeErrorGuard = scanWhere.AND.find((c: any) => Array.isArray(c.OR) && 'error' in (c.OR[0] ?? {}))
    const terminales = [
      'ORPHANED',
      'PEDIDO_YA_NO_ACTIVO',
      'CHANNEL_DISABLED',
      'ACEPTACION_INCIERTA',
      'CANCELADO_ANTES_DE_REGISTRAR',
      'VARIANTE_BLOQUE_2B',
      'VARIANTE_SIN_CALIBRAR',
    ]
    expect(nullSafeErrorGuard.OR).toEqual([{ error: null }, { error: { notIn: terminales } }])
    // markOrphaned's own lookup query is the third findMany call in the pass (after the two lanes, N-5).
    const orphanLookupWhere = mockedFindMany.mock.calls[2][0].where
    expect(orphanLookupWhere.OR).toEqual([{ error: null }, { error: { notIn: terminales } }])
  })

  it('scans oldest-first and caps the batch at 50', async () => {
    mockedFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await new DeliveryWebhookReconciliationJob().runOnce()

    const args = mockedFindMany.mock.calls[0][0]
    expect(args.take).toBe(50)
    expect(args.orderBy).toEqual({ receivedAt: 'asc' })
    expect(args.include).toEqual({ channelLink: true })
  })

  it('wraps the initial scan read in retry(shouldRetryDbConnectionError)', async () => {
    mockedFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    await new DeliveryWebhookReconciliationJob().runOnce()

    expect(mockedRetry).toHaveBeenCalledWith(
      expect.any(Function),
      expect.objectContaining({ shouldRetry: shouldRetryDbConnectionError, context: 'deliveryWebhookReconciliation.scan' }),
    )
  })

  it('a transient failure on the scan read reports zero counters without crashing the cron', async () => {
    mockedRetry.mockRejectedValueOnce(new Error('connection lost'))

    await expect(new DeliveryWebhookReconciliationJob().runOnce()).resolves.toEqual({ reprocessed: 0, orphaned: 0 })
  })

  it('quiet pass when there is nothing to reconcile (no updateMany call on the empty-orphan early return)', async () => {
    mockedFindMany.mockResolvedValueOnce([]).mockResolvedValueOnce([])

    const result = await new DeliveryWebhookReconciliationJob().runOnce()

    expect(result).toEqual({ reprocessed: 0, orphaned: 0 })
    expect(mockedUpdateMany).not.toHaveBeenCalled()
  })

  // ── Regression / lifecycle ───────────────────────────────────────────────

  it('uses the anti-stampede cron pattern (45 */2 * * * *, never :00) and a 50-row batch', () => {
    const job = new DeliveryWebhookReconciliationJob()
    expect((job as any).CRON_PATTERN).toBe('45 */2 * * * *')
    expect((job as any).BATCH_SIZE).toBe(50)
  })

  it('stop() is safe to call before start(), and start()/stop() are idempotent', () => {
    const job = new DeliveryWebhookReconciliationJob()
    expect(() => job.stop()).not.toThrow()
    expect(() => {
      job.start()
      job.start()
      job.stop()
      job.stop()
    }).not.toThrow()
  })
  // ── UBER: reconciliación por su propio camino ────────────────────────────────────────
  //
  // El webhook de Uber contesta 200 y procesa en segundo plano (`void processUberEvent`),
  // así que ante un fallo NADIE lo reintentaba: el pedido ya estaba ACEPTADO en Uber —el
  // cliente esperando su comida— pero nunca llegaba a la cocina. Este job es el único
  // reintento que existe, y hasta ahora sólo miraba a Deliverect.
  describe('Uber Eats', () => {
    const uberLink: any = { id: 'link_u', venueId: 'venue_u', provider: 'UBER_EATS', externalLocationId: 'store_u' }

    const eventoUber = (overrides: Partial<any> = {}) =>
      makeEvent({
        id: 'evt_uber',
        provider: 'UBER_EATS',
        externalEventId: 'ev-uber-1',
        eventType: 'orders.notification',
        channelLinkId: 'link_u',
        channelLink: uberLink,
        venueId: 'venue_u',
        payload: { event_type: 'orders.notification', meta: { user_id: 'store_u' } },
        ...overrides,
      })

    it('🔴 lo reprocesa por SU camino, nunca con el parser de Deliverect', async () => {
      // Pasarlo por `parseDeliverectOrder` reventaría con "payload sin channelOrderId" y
      // el pedido moriría reintentando hasta el barrido de 24 h.
      mockedFindMany.mockResolvedValueOnce([eventoUber()]).mockResolvedValueOnce([])
      mockedProcessUber.mockResolvedValueOnce({ outcome: 'PROCESSED', orderId: 'ord_u', accepted: true })

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(mockedProcessUber).toHaveBeenCalledWith('evt_uber')
      expect(mockedParse).not.toHaveBeenCalled()
      expect(result.reprocessed).toBe(1)
    })

    it('🔴 un cambio de pedido RECONCILIADO cuenta como resuelto: no agenda backoff', async () => {
      // El procesador ya marcó el evento PROCESSED; si el job no reconoce el desenlace lo trata
      // como fallo transitorio y agenda un reintento de algo que ya terminó.
      mockedFindMany.mockResolvedValueOnce([eventoUber({ eventType: 'order.fulfillment_issues.resolved' })]).mockResolvedValueOnce([])
      mockedProcessUber.mockResolvedValueOnce({ outcome: 'RECONCILED', orderId: 'ord_u' })

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(result.reprocessed).toBe(1)
      expect(mockedUpdate).not.toHaveBeenCalled()
    })

    it.each(['RELEASED', 'SCHEDULED', 'CANCELLED', 'MENU_SENT', 'REPORT'])('%s también es un final: ni backoff ni error', async outcome => {
      mockedFindMany.mockResolvedValueOnce([eventoUber({ eventType: 'orders.release' })]).mockResolvedValueOnce([])
      mockedProcessUber.mockResolvedValueOnce({ outcome, orderId: 'ord_u' })

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(result.reprocessed).toBe(1)
      expect(mockedUpdate).not.toHaveBeenCalled()
    })

    it('🔴 pedido que Uber YA CANCELÓ: es terminal, no se reintenta más', async () => {
      // Medido el 2026-08-20: pasado el plazo Uber responde "The order is no longer active".
      // Reintentar no lo resucita — sólo ocuparía un lugar del lote cada 2 minutos.
      mockedFindMany.mockResolvedValueOnce([eventoUber()]).mockResolvedValueOnce([])
      mockedProcessUber.mockResolvedValueOnce({ outcome: 'FAILED', accepted: false, error: 'PEDIDO_YA_NO_ACTIVO' })

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(result.reprocessed).toBe(0)
      expect(mockedUpdate).not.toHaveBeenCalled() // ni siquiera agenda backoff: es definitivo
    })

    it('un fallo TRANSITORIO sí agenda backoff, como cualquier otro proveedor', async () => {
      mockedFindMany.mockResolvedValueOnce([eventoUber()]).mockResolvedValueOnce([])
      mockedProcessUber.mockResolvedValueOnce({ outcome: 'FAILED', error: 'ECONNRESET al traer el pedido' })

      await new DeliveryWebhookReconciliationJob().runOnce()

      expect(mockedProcessUber).toHaveBeenCalledWith('evt_uber') // por SU camino, no por el ajeno
      expect(mockedParse).not.toHaveBeenCalled()
      expect(mockedUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'evt_uber' },
          data: expect.objectContaining({ attemptCount: 1, nextAttemptAt: expect.any(Date) }),
        }),
      )
    })

    it('P1-2: el presupuesto de reintentos del job alcanza la vida del aviso (3 h) antes de volverlo POISON', () => {
      // Si el backoff o MAX_ATTEMPTS cambian y el job se rinde antes, el aviso muere como POISON sin la
      // incidencia de «cambio sin confirmar» que el procesador levanta al agotarse la vida del pedido.
      const job = new DeliveryWebhookReconciliationJob() as unknown as { backoffMs(n: number): number; MAX_ATTEMPTS: number }
      let esperaMs = 0
      for (let n = 1; n < job.MAX_ATTEMPTS; n++) esperaMs += job.backoffMs(n)
      expect(esperaMs).toBeGreaterThan(3 * 3_600_000)
    })

    it.each(['CAMBIO_SIN_CONFIRMAR'])('P1-2: %s se relee con backoff, y es una espera (warn), no una falla', async motivo => {
      mockedFindMany.mockResolvedValueOnce([eventoUber({ eventType: 'order.fulfillment_issues.resolved' })]).mockResolvedValueOnce([])
      mockedProcessUber.mockResolvedValueOnce({ outcome: 'FAILED', orderId: 'ord_u', error: motivo })
      const errores = jest.spyOn(logger, 'error')
      const avisos = jest.spyOn(logger, 'warn')

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(result.reprocessed).toBe(0)
      expect(mockedUpdate).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'evt_uber' },
          data: expect.objectContaining({ attemptCount: 1, nextAttemptAt: expect.any(Date) }),
        }),
      )
      expect(errores.mock.calls.some(([m]) => String(m).includes('Failed to reprocess event'))).toBe(false)
      expect(avisos.mock.calls.some(([m]) => String(m).includes('cambio de pedido aún sin reflejar'))).toBe(true)
    })

    it('P1-3: un store.deprovisioned SIN vínculo va al procesador (registra la revocación), no se tira como ORPHANED', async () => {
      // Codex, 2ª pasada: con el job real salía `reprocessed: 0, orphaned: 1` y cero llamadas al
      // procesador — la revocación de una tienda aún sin vínculo se perdía y una conexión en curso
      // podía re-otorgarla.
      const revocacion = eventoUber({
        eventType: 'store.deprovisioned',
        channelLinkId: null,
        channelLink: null,
        payload: { event_type: 'store.deprovisioned', meta: { user_id: 'store_sin_vinculo' } },
      })
      mockedFindMany.mockResolvedValueOnce([revocacion]).mockResolvedValueOnce([])
      mockedProcessUber.mockResolvedValueOnce({ outcome: 'STORE_STATE' })

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(mockedProcessUber).toHaveBeenCalledWith('evt_uber')
      expect(result).toEqual({ reprocessed: 1, orphaned: 0 })
      expect(mockedMarkEventResult).not.toHaveBeenCalled()
      expect(mockedUpdate).not.toHaveBeenCalled() // STORE_STATE es éxito: sin backoff
    })

    it('P1-3: cualquier OTRO evento sin vínculo sigue siendo ORPHANED de inmediato', async () => {
      mockedFindMany.mockResolvedValueOnce([eventoUber({ channelLinkId: null, channelLink: null })]).mockResolvedValueOnce([])
      mockedUpdateMany.mockResolvedValueOnce({ count: 1 })

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(mockedProcessUber).not.toHaveBeenCalled()
      expect(result.orphaned).toBe(1)
    })

    describe('N-5: carriles — un pedido nuevo nunca espera detrás de las relecturas de seguimiento', () => {
      /** Una tabla de eventos que respeta el filtro de carril (eventType), el orden por antigüedad y el `take`. */
      const conTabla = (filas: any[]) =>
        mockedFindMany.mockImplementation(async (args: any) => {
          if (args.where?.receivedAt?.lt) return [] // barrido de 24 h
          const carril = (args.where?.AND ?? []).find((c: any) => c.eventType)?.eventType
          return filas
            .filter(f => !carril || (carril.in ? carril.in.includes(f.eventType) : !carril.notIn.includes(f.eventType)))
            .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime())
            .slice(0, args.take)
        })
      const seguimientos = Array.from({ length: 50 }, (_, i) =>
        eventoUber({
          id: `evt_seg_${i}`,
          // Los dos avisos de cambio de Uber van por el mismo carril (hz:0a8a6dbd:D6).
          eventType: i % 2 ? 'orders.customer_order_edit' : 'order.fulfillment_issues.resolved',
          error: 'CAMBIO_SIN_CONFIRMAR',
          receivedAt: new Date(NOW - 90 * 60_000 + i * 1000), // TODOS más viejos que el pedido nuevo
        }),
      )
      const nuevo = eventoUber({
        id: 'evt_nuevo',
        eventType: 'orders.notification',
        error: 'ECONNRESET',
        receivedAt: new Date(NOW - 60_000),
      })

      it('Codex r4: 50 relecturas viejas y lentas + 1 pedido nuevo que falló ⇒ el pedido va PRIMERO en el primer tick', async () => {
        conTabla([...seguimientos, nuevo])
        let reloj = NOW
        jest.spyOn(Date, 'now').mockImplementation(() => reloj)
        mockedProcessUber.mockImplementation(async (id: string) => {
          reloj += 4_000 // cada GET de seguimiento tarda 4 s
          return id === 'evt_nuevo' ? { outcome: 'PROCESSED', orderId: 'ord_n' } : { outcome: 'FAILED', error: 'CAMBIO_SIN_CONFIRMAR' }
        })

        const result = await new DeliveryWebhookReconciliationJob().runOnce()

        expect(mockedProcessUber.mock.calls[0][0]).toBe('evt_nuevo')
        expect(result.reprocessed).toBe(1)
        // Las relecturas sólo usan el sobrante, con tope: la pasada no se come el siguiente tick.
        const relecturas = mockedProcessUber.mock.calls.filter(c => c[0] !== 'evt_nuevo').length
        expect(relecturas).toBeGreaterThan(0)
        expect(relecturas).toBeLessThanOrEqual(10)
      })

      it('el próximo intento se calcula al TERMINAR cada evento, no al iniciar el lote', async () => {
        conTabla(seguimientos.slice(0, 3))
        let reloj = NOW
        jest.spyOn(Date, 'now').mockImplementation(() => reloj)
        mockedProcessUber.mockImplementation(async () => {
          reloj += 4_000
          return { outcome: 'FAILED', error: 'CAMBIO_SIN_CONFIRMAR' }
        })

        await new DeliveryWebhookReconciliationJob().runOnce()

        const proximos = mockedUpdate.mock.calls.map(c => (c[0].data.nextAttemptAt as Date).getTime())
        expect(proximos).toHaveLength(3)
        // attemptCount 1 ⇒ 2 min de espera contados desde que terminó CADA uno (4 s, 8 s, 12 s).
        expect(proximos).toEqual([1, 2, 3].map(k => NOW + k * 4_000 + 2 * 60_000))
      })
    })

    describe('N-8: el seguimiento tiene presupuesto garantizado y no caduca sin haber tenido turno', () => {
      const tabla = (filas: any[]) =>
        mockedFindMany.mockImplementation(async (args: any) =>
          filas
            .filter(f => cumple(f, args.where))
            .sort((a, b) => a.receivedAt.getTime() - b.receivedAt.getTime())
            .slice(0, args.take ?? filas.length),
        )
      const seguimiento = (over: Partial<any> = {}) =>
        eventoUber({ id: 'evt_seg', eventType: 'order.fulfillment_issues.resolved', error: 'CAMBIO_SIN_CONFIRMAR', ...over })

      it('50 urgentes elegibles en CADA pasada + 1 seguimiento ⇒ el seguimiento se relee en la primera, después de los urgentes', async () => {
        const urgentes = Array.from({ length: 50 }, (_, i) =>
          eventoUber({ id: `evt_urg_${i}`, eventType: 'orders.notification', receivedAt: new Date(NOW - 30 * 60_000 + i * 1000) }),
        )
        tabla([...urgentes, seguimiento({ receivedAt: new Date(NOW - 20 * 60_000) })])
        mockedProcessUber.mockImplementation(async (id: string) =>
          id === 'evt_seg' ? { outcome: 'FAILED', error: 'CAMBIO_SIN_CONFIRMAR' } : { outcome: 'FAILED', error: 'ECONNRESET' },
        )

        await new DeliveryWebhookReconciliationJob().runOnce()

        const orden = mockedProcessUber.mock.calls.map(c => c[0])
        expect(orden).toContain('evt_seg')
        expect(orden.indexOf('evt_seg')).toBe(50) // los 50 urgentes van primero
      })

      it('un seguimiento que nunca tuvo un intento no se descarta por antigüedad: el barrido no lo toca y el carril lo lee', async () => {
        const viejo = new Date(NOW - 25 * 3600_000)
        tabla([
          seguimiento({ id: 'evt_seg_viejo', receivedAt: viejo, attemptCount: 0 }),
          eventoUber({ id: 'evt_urg_viejo', eventType: 'orders.notification', receivedAt: viejo }), // control
        ])
        mockedProcessUber.mockResolvedValue({ outcome: 'RECONCILED', orderId: 'ord_u' })
        mockedUpdateMany.mockResolvedValue({ count: 1 })

        await new DeliveryWebhookReconciliationJob().runOnce()

        expect(mockedProcessUber.mock.calls.map(c => c[0])).toEqual(['evt_seg_viejo'])
        const huerfanos = mockedUpdateMany.mock.calls.flatMap(c => c[0].where.id.in)
        expect(huerfanos).toEqual(['evt_urg_viejo'])
      })
    })

    it('🔴 el barrido de 24 h también alcanza a Uber: nada se queda colgado para siempre', async () => {
      // Antes el barrido excluía a Uber a propósito, porque el scan no lo procesaba y
      // descartarlo habría sido perder la venta. Ahora que SÍ se procesa, tiene que poder
      // caducar como todos: si no, un payload roto vive eternamente en la cola.
      mockedFindMany
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([eventoUber({ receivedAt: new Date(NOW - 25 * 3600_000) })])
      mockedUpdateMany.mockResolvedValueOnce({ count: 1 })

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      // El mock devuelve la fila pase lo que pase, así que lo que de verdad prueba esto es
      // el WHERE: es el filtro —no el mock— lo que decide si Uber caduca o vive para siempre.
      const barridoWhere = mockedFindMany.mock.calls[2][0].where
      expect(barridoWhere.provider.in).toContain('UBER_EATS')
      expect(result.orphaned).toBe(1)
    })
  })

  describe('Rappi', () => {
    it('reprocesa por el procesador de Rappi, nunca por el parser de Deliverect', async () => {
      const event = makeEvent({
        id: 'evt_rappi',
        provider: 'RAPPI',
        externalEventId: 'rappi-event-1',
        channelLink: { ...activeLink, id: 'link_rappi', provider: 'RAPPI' },
        channelLinkId: 'link_rappi',
        payload: { order_detail: { order_id: 'rappi-order-1' } },
      })
      mockedFindMany.mockResolvedValueOnce([event]).mockResolvedValueOnce([])
      mockedProcessRappi.mockResolvedValueOnce({ outcome: 'PROCESSED', orderId: 'ord_rappi', accepted: true })

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(mockedProcessRappi).toHaveBeenCalledWith('evt_rappi')
      expect(mockedParse).not.toHaveBeenCalled()
      expect(result.reprocessed).toBe(1)
    })

    const rappiSinVinculo = (eventType: string) =>
      makeEvent({
        id: 'evt_rappi',
        provider: 'RAPPI',
        eventType,
        channelLinkId: null,
        channelLink: null,
        payload: { batchId: 'b-1', results: [] },
      })

    it('🔴 R9: un STORE_PROVISIONING_STATUS SIN vínculo va al procesador — su cuerpo nunca trae tienda, no es huérfano', async () => {
      // Si se tirara como ORPHANED, un aviso que falló una vez ya nunca confirmaría sus tiendas. Lo toma SU carril
      // (la pasada de pedidos ya no lo selecciona, ver N1).
      mockedFindMany.mockResolvedValueOnce([rappiSinVinculo('STORE_PROVISIONING_STATUS')])
      mockedProcessRappi.mockResolvedValueOnce({ outcome: 'STORE_STATE' })

      expect(await new DeliveryWebhookReconciliationJob().reprocesarAprovisionamientos()).toBe(1)

      const carril = mockedFindMany.mock.calls[0][0].where.AND.find((c: any) => c.eventType)
      expect(carril.eventType).toEqual({ in: ['STORE_PROVISIONING_STATUS'] })
      expect(mockedProcessRappi).toHaveBeenCalledWith('evt_rappi')
      expect(mockedMarkEventResult).not.toHaveBeenCalled()
    })

    // R1: con los carriles separados, el barrido de 24 h de la pasada de pedidos podía tomar un aviso que el carril de
    // aprovisionamiento seguía procesando, y su UPDATE (sólo por id) devolvía a FAILED/ORPHANED uno ya PROCESSED.
    describe('R1: el barrido de 24 h de los avisos de aprovisionamiento', () => {
      const viejo = () => ({
        ...rappiSinVinculo('STORE_PROVISIONING_STATUS'),
        id: 'evt_aprov_viejo',
        status: DeliveryOrderEventStatus.FAILED,
        error: 'PROVISIONING_SUBSCRIBE_FAILED',
        attemptCount: 3,
        receivedAt: new Date(NOW - 25 * 3600_000),
        nextAttemptAt: new Date(NOW + 30 * 60_000), // en backoff: el carril no lo reprocesa en esta vuelta
      })
      /** La base en memoria: las lecturas Y el UPDATE del barrido respetan su `where`. */
      const tablaViva = (filas: any[], alLeerElBarrido: () => void = () => {}) => {
        mockedFindMany.mockImplementation(async (args: any) => {
          const res = filas.filter(f => cumple(f, args.where)).map(f => ({ ...f }))
          if (args.select) alLeerElBarrido() // el SELECT del barrido ya salió; su UPDATE todavía no
          return res.slice(0, args.take ?? res.length)
        })
        mockedUpdateMany.mockImplementation(async ({ where, data }: any) => {
          const tocadas = filas.filter(f => cumple(f, where))
          tocadas.forEach(f => Object.assign(f, data))
          return { count: tocadas.length }
        })
      }

      it('la pasada de pedidos NO lo selecciona; lo barre su propio carril, al terminar su vuelta', async () => {
        const aviso = viejo()
        tablaViva([aviso])
        const job = new DeliveryWebhookReconciliationJob()

        await job.runOnce()
        expect(aviso).toMatchObject({ status: 'FAILED', error: 'PROVISIONING_SUBSCRIBE_FAILED' })
        const barridoDePedidos = mockedFindMany.mock.calls.find(c => c[0].select)![0].where
        expect(barridoDePedidos.eventType).toEqual({ notIn: ['STORE_PROVISIONING_STATUS'] })

        await job.reprocesarAprovisionamientos()
        expect(aviso).toMatchObject({ status: 'FAILED', error: 'ORPHANED' })
      })

      it('🔴 si el procesador lo deja PROCESSED entre el SELECT y el UPDATE del barrido, se queda PROCESSED', async () => {
        const aviso = viejo()
        tablaViva([aviso], () => Object.assign(aviso, { status: DeliveryOrderEventStatus.PROCESSED, error: null }))

        await new DeliveryWebhookReconciliationJob().reprocesarAprovisionamientos()

        expect(aviso).toMatchObject({ status: 'PROCESSED', error: null })
      })
    })

    // N1: confirmar un lote suscribe cada tienda a sus webhooks (hasta 20 × 10 PUT: minutos). Dentro de la pasada de
    // pedidos, su `enCurso` saltaba los ticks siguientes y un pedido que falló DESPUÉS vencía antes de recuperarse.
    it('🔴 con la suscripción de un aviso colgada, el SIGUIENTE tick procesa el pedido que falló después', async () => {
      const job = new DeliveryWebhookReconciliationJob()
      const tick = () => (job as unknown as { tick(): Promise<void> }).tick()
      const vaciar = async () => {
        for (let k = 0; k < 5; k++) await new Promise(r => setImmediate(r))
      }
      const aviso = { ...rappiSinVinculo('STORE_PROVISIONING_STATUS'), id: 'evt_aprov', receivedAt: new Date(NOW - 60 * 60_000) }
      const pedido = makeEvent({
        id: 'evt_pedido',
        provider: 'RAPPI',
        eventType: 'NEW_ORDER',
        channelLink: { ...activeLink, id: 'link_rappi', provider: 'RAPPI' },
        channelLinkId: 'link_rappi',
        receivedAt: new Date(NOW - 60_000),
      })
      const tabla: any[] = [aviso]
      mockedFindMany.mockImplementation(async (args: any) => {
        if (args.where?.receivedAt?.lt) return [] // barrido de 24 h
        const carril = (args.where?.AND ?? []).find((c: any) => c.eventType)?.eventType
        return tabla.filter(f => (carril.in ? carril.in.includes(f.eventType) : !carril.notIn.includes(f.eventType)))
      })
      let soltar!: (r: unknown) => void
      mockedProcessRappi.mockImplementation((id: string) =>
        id === 'evt_aprov' ? new Promise(r => (soltar = r)) : Promise.resolve({ outcome: 'PROCESSED', orderId: 'ord_r' }),
      )

      // El tick devuelve la promesa de sus carriles: el registro de jobs en vuelo lo ve mientras el aviso cuelga.
      let primerTickTermino = false
      void tick().then(() => (primerTickTermino = true))
      await vaciar()
      expect(mockedProcessRappi.mock.calls.map(c => c[0])).toEqual(['evt_aprov']) // la suscripción sigue colgada

      tabla.push(pedido) // el pedido falla DESPUÉS de esa pasada
      void tick()
      await vaciar()
      // El pedido ya se procesó con el aviso todavía colgado, y el aviso no se volvió a tomar (su propio candado).
      expect(mockedProcessRappi.mock.calls.map(c => c[0])).toEqual(['evt_aprov', 'evt_pedido'])
      expect(mockedMarkEventResult).not.toHaveBeenCalled()
      expect(primerTickTermino).toBe(false)

      soltar({ outcome: 'STORE_STATE' })
      await vaciar()
      expect(primerTickTermino).toBe(true)
      mockedProcessRappi.mockResolvedValue({ outcome: 'STORE_STATE' })
      expect(await job.reprocesarAprovisionamientos()).toBe(1) // suelto el candado, el carril vuelve a correr
    })

    it('cualquier OTRO evento de Rappi sin vínculo sigue siendo ORPHANED de inmediato', async () => {
      mockedFindMany.mockResolvedValueOnce([rappiSinVinculo('NEW_ORDER')]).mockResolvedValueOnce([])
      mockedUpdateMany.mockResolvedValueOnce({ count: 1 })

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(mockedProcessRappi).not.toHaveBeenCalled()
      expect(result.orphaned).toBe(1)
    })

    // ── Tarea 8: el reclamo del evento y el carril propio de Rappi (≤ 90 s) ─────────────────
    it('🔴 IN_FLIGHT (otro proceso lo tiene reclamado) no cuenta como intento ni programa espera', async () => {
      const event = makeEvent({
        id: 'evt_rappi',
        provider: 'RAPPI',
        eventType: 'NEW_ORDER',
        channelLink: { ...activeLink, id: 'link_rappi', provider: 'RAPPI' },
        channelLinkId: 'link_rappi',
      })
      mockedFindMany.mockResolvedValueOnce([event]).mockResolvedValueOnce([])
      mockedProcessRappi.mockResolvedValueOnce({ outcome: 'IN_FLIGHT' })
      const errores = jest.spyOn(logger, 'error')

      const result = await new DeliveryWebhookReconciliationJob().runOnce()

      expect(result).toEqual({ reprocessed: 0, orphaned: 0 })
      expect(mockedUpdate).not.toHaveBeenCalled() // ni attemptCount ni nextAttemptAt
      expect(mockedMarkEventResult).not.toHaveBeenCalled()
      expect(errores.mock.calls.some(([m]) => String(m).includes('Failed to reprocess'))).toBe(false)
    })

    // Tarea 10: la cancelación que llegó antes de que existiera la venta, con su NEW_ORDER todavía por registrarse.
    describe('CANCELACION_EN_ESPERA (Tarea 10)', () => {
      const enEspera = (over: Partial<any> = {}) =>
        makeEvent({
          id: 'evt_cancel',
          provider: 'RAPPI',
          eventType: 'ORDER_EVENT_CANCEL',
          channelLink: { ...activeLink, id: 'link_rappi', provider: 'RAPPI' },
          channelLinkId: 'link_rappi',
          error: 'CANCELACION_EN_ESPERA',
          ...over,
        })

      it('🔴 NO es terminal: la pasada la vuelve a tomar', async () => {
        mockedFindMany.mockImplementation(async (args: any) => [enEspera()].filter(f => cumple(f, args.where)))
        mockedProcessRappi.mockResolvedValue({ outcome: 'CANCELLED', orderId: 'ord_rappi' })

        const result = await new DeliveryWebhookReconciliationJob().runOnce()

        expect(mockedProcessRappi).toHaveBeenCalledWith('evt_cancel')
        expect(result.reprocessed).toBe(1)
      })

      it('🔴 se reintenta con la espera normal (2 min la primera vez), sin POISON, y es una espera (warn), no una falla', async () => {
        mockedFindMany.mockImplementation(async (args: any) => [enEspera()].filter(f => cumple(f, args.where)))
        mockedProcessRappi.mockResolvedValue({ outcome: 'FAILED', error: 'CANCELACION_EN_ESPERA' })
        const errores = jest.spyOn(logger, 'error')
        const avisos = jest.spyOn(logger, 'warn')

        const result = await new DeliveryWebhookReconciliationJob().runOnce()

        expect(result.reprocessed).toBe(0)
        expect(mockedUpdate).toHaveBeenCalledWith({
          where: { id: 'evt_cancel' },
          data: { attemptCount: 1, nextAttemptAt: new Date(NOW + 2 * 60_000) },
        })
        expect(errores.mock.calls.some(([m]) => String(m).includes('POISON'))).toBe(false)
        expect(errores.mock.calls.some(([m]) => String(m).includes('Failed to reprocess event'))).toBe(false)
        expect(avisos).toHaveBeenCalledWith(
          expect.stringContaining('cancelación espera'),
          expect.objectContaining({ eventId: 'evt_cancel', attemptCount: 1 }),
        )
      })

      it('con su presupuesto agotado sí se vuelve POISON, como cualquier otro (no espera para siempre)', async () => {
        mockedFindMany.mockImplementation(async (args: any) => [enEspera({ attemptCount: 9 })].filter(f => cumple(f, args.where)))
        mockedProcessRappi.mockResolvedValue({ outcome: 'FAILED', error: 'CANCELACION_EN_ESPERA' })
        const errores = jest.spyOn(logger, 'error')

        await new DeliveryWebhookReconciliationJob().runOnce()

        expect(mockedUpdate).toHaveBeenCalledWith({ where: { id: 'evt_cancel' }, data: { attemptCount: 10, nextAttemptAt: null } })
        expect(errores.mock.calls.some(([m]) => String(m).includes('POISON'))).toBe(true)
      })
    })

    // Tarea 11: el pedido de Rappi se aceptó y se registró, pero su comanda no nació. No es terminal: se reintenta con la
    // espera normal y el reintento la repone (sin volver a aceptar: está la marca). Es una falla de verdad, no una espera.
    describe('COMANDA_NO_CREADA (Tarea 11)', () => {
      const sinComanda = (over: Partial<any> = {}) =>
        makeEvent({
          id: 'evt_sin_comanda',
          provider: 'RAPPI',
          eventType: 'NEW_ORDER',
          channelLink: { ...activeLink, id: 'link_rappi', provider: 'RAPPI' },
          channelLinkId: 'link_rappi',
          error: 'COMANDA_NO_CREADA',
          ...over,
        })

      it('🔴 NO es terminal: la pasada la vuelve a tomar y, con la comanda repuesta, queda resuelta', async () => {
        mockedFindMany.mockImplementation(async (args: any) => [sinComanda()].filter(f => cumple(f, args.where)))
        mockedProcessRappi.mockResolvedValue({ outcome: 'PROCESSED', orderId: 'ord_rappi', accepted: true })

        const result = await new DeliveryWebhookReconciliationJob().runOnce()

        expect(mockedProcessRappi).toHaveBeenCalledWith('evt_sin_comanda')
        expect(result.reprocessed).toBe(1)
      })

      it('🔴 si vuelve a fallar se reintenta con la espera normal (2 min la primera vez), como falla (error) y sin POISON', async () => {
        mockedFindMany.mockImplementation(async (args: any) => [sinComanda()].filter(f => cumple(f, args.where)))
        mockedProcessRappi.mockResolvedValue({ outcome: 'FAILED', orderId: 'ord_rappi', accepted: true, error: 'COMANDA_NO_CREADA' })
        const errores = jest.spyOn(logger, 'error')

        const result = await new DeliveryWebhookReconciliationJob().runOnce()

        expect(result.reprocessed).toBe(0)
        expect(mockedUpdate).toHaveBeenCalledWith({
          where: { id: 'evt_sin_comanda' },
          data: { attemptCount: 1, nextAttemptAt: new Date(NOW + 2 * 60_000) },
        })
        expect(errores.mock.calls.some(([m]) => String(m).includes('POISON'))).toBe(false)
        expect(errores).toHaveBeenCalledWith(
          expect.stringContaining('Failed to reprocess event'),
          expect.objectContaining({ eventId: 'evt_sin_comanda', attemptCount: 1, error: 'COMANDA_NO_CREADA' }),
        )
      })
    })

    // Codex b1 #2: el historial de Rappi no se pudo leer (timeout, 5xx, cuerpo ilegible) tras un 400 al aceptar. No es
    // terminal: el pedido pudo quedar aceptado. Se reintenta con la espera normal; si el historial no vuelve nunca, el
    // presupuesto del job se agota y queda POISON con su 🚨 (nunca se registra a ciegas ni se reintenta para siempre).
    describe('HISTORIAL_NO_LEIDO (Codex b1 #2)', () => {
      const sinHistorial = (over: Partial<any> = {}) =>
        makeEvent({
          id: 'evt_sin_historial',
          provider: 'RAPPI',
          eventType: 'NEW_ORDER',
          channelLink: { ...activeLink, id: 'link_rappi', provider: 'RAPPI' },
          channelLinkId: 'link_rappi',
          error: 'HISTORIAL_NO_LEIDO',
          ...over,
        })

      it('🔴 NO es terminal: la pasada la vuelve a tomar y, con el historial de vuelta, queda resuelta', async () => {
        mockedFindMany.mockImplementation(async (args: any) => [sinHistorial()].filter(f => cumple(f, args.where)))
        mockedProcessRappi.mockResolvedValue({ outcome: 'PROCESSED', orderId: 'ord_rappi', accepted: true })

        const result = await new DeliveryWebhookReconciliationJob().runOnce()

        expect(mockedProcessRappi).toHaveBeenCalledWith('evt_sin_historial')
        expect(result.reprocessed).toBe(1)
      })

      it('si el historial sigue caído se reintenta con la espera normal (2 min la primera vez), sin POISON', async () => {
        mockedFindMany.mockImplementation(async (args: any) => [sinHistorial()].filter(f => cumple(f, args.where)))
        mockedProcessRappi.mockResolvedValue({ outcome: 'FAILED', error: 'HISTORIAL_NO_LEIDO' })
        const errores = jest.spyOn(logger, 'error')

        const result = await new DeliveryWebhookReconciliationJob().runOnce()

        expect(result.reprocessed).toBe(0)
        expect(mockedUpdate).toHaveBeenCalledWith({
          where: { id: 'evt_sin_historial' },
          data: { attemptCount: 1, nextAttemptAt: new Date(NOW + 2 * 60_000) },
        })
        expect(errores.mock.calls.some(([m]) => String(m).includes('POISON'))).toBe(false)
      })

      it('🔴 con el historial caído para siempre, el décimo intento lo deja POISON con 🚨 y ya no se vuelve a tomar', async () => {
        mockedFindMany.mockImplementation(async (args: any) => [sinHistorial({ attemptCount: 9 })].filter(f => cumple(f, args.where)))
        mockedProcessRappi.mockResolvedValue({ outcome: 'FAILED', error: 'HISTORIAL_NO_LEIDO' })
        const errores = jest.spyOn(logger, 'error')

        await new DeliveryWebhookReconciliationJob().runOnce()

        expect(mockedUpdate).toHaveBeenCalledWith({ where: { id: 'evt_sin_historial' }, data: { attemptCount: 10, nextAttemptAt: null } })
        expect(errores).toHaveBeenCalledWith(
          expect.stringContaining('🚨 [Delivery recon] POISON'),
          expect.objectContaining({ eventId: 'evt_sin_historial', attemptCount: 10 }),
        )

        // Con el tope alcanzado, ni la pasada general ni el carril de Rappi lo vuelven a tomar.
        mockedProcessRappi.mockClear()
        mockedFindMany.mockImplementation(async (args: any) => [sinHistorial({ attemptCount: 10 })].filter(f => cumple(f, args.where)))
        const job = new DeliveryWebhookReconciliationJob()
        await job.runOnce()
        await job.reprocesarCarrilRappi()
        expect(mockedProcessRappi).not.toHaveBeenCalled()
      })

      it('el presupuesto: ~5 h de reintentos (2+4+8+16+32+60×4 min) antes de rendirse', () => {
        const job = new DeliveryWebhookReconciliationJob() as unknown as { backoffMs(n: number): number; MAX_ATTEMPTS: number }
        let esperaMs = 0
        for (let n = 1; n < job.MAX_ATTEMPTS; n++) esperaMs += job.backoffMs(n)
        expect(esperaMs).toBe(302 * 60_000)
      })
    })

    describe('carril propio de Rappi (cada 30 s)', () => {
      const evRappi = (id: string, over: Partial<any> = {}) =>
        makeEvent({
          id,
          provider: 'RAPPI',
          eventType: 'NEW_ORDER',
          status: DeliveryOrderEventStatus.RECEIVED,
          error: null,
          channelLink: { ...activeLink, id: 'link_rappi', provider: 'RAPPI' },
          channelLinkId: 'link_rappi',
          receivedAt: new Date(NOW - 50_000),
          ...over,
        })
      /** Una tabla en memoria que respeta el `where` REAL del carril y su `take`. */
      const tabla = (filas: any[]) =>
        mockedFindMany.mockImplementation(async (args: any) => filas.filter(f => cumple(f, args.where)).slice(0, args.take ?? filas.length))
      const vaciar = async () => {
        for (let k = 0; k < 10; k++) await new Promise(r => setImmediate(r))
      }

      it('corre cada 30 s en :15 y :45 (nunca en :00), con 45 s de antigüedad mínima, 10 por vuelta y 5 a la vez', () => {
        const job = new DeliveryWebhookReconciliationJob() as any
        expect(job.RAPPI_CRON).toBe('15,45 * * * * *')
        expect(job.RAPPI_RECEIVED_MIN_AGE_MS).toBe(45_000)
        expect(job.RAPPI_POR_VUELTA).toBe(10)
        expect(job.RAPPI_EN_PARALELO).toBe(5)
      })

      it('start() registra el carril con su propio cron y nombre; stop() lo detiene junto con la pasada general', () => {
        const falsos: Array<{ start: jest.Mock; stop: jest.Mock }> = []
        const programar = jest.spyOn(jobContext, 'scheduleJob').mockImplementation((() => {
          const f = { start: jest.fn(), stop: jest.fn() }
          falsos.push(f)
          return f
        }) as any)
        const job = new DeliveryWebhookReconciliationJob()

        job.start()
        job.start() // idempotente: no registra dos veces

        expect(programar.mock.calls.map(c => [c[0], c[1]])).toEqual([
          ['delivery-webhook-reconciliation', '45 */2 * * * *'],
          ['delivery-webhook-reconciliation-rappi', '15,45 * * * * *'],
        ])
        expect(falsos.every(f => f.start.mock.calls.length === 1)).toBe(true)

        job.stop()
        job.stop()
        expect(falsos.every(f => f.stop.mock.calls.length === 1)).toBe(true)
      })

      it('🔴 toma un evento de Rappi en RECEIVED con 50 s y nunca uno de Uber ni un STORE_PROVISIONING_STATUS', async () => {
        tabla([
          evRappi('evt_rappi_50s'),
          evRappi('evt_uber_50s', { provider: 'UBER_EATS', eventType: 'orders.notification' }),
          evRappi('evt_aprov_50s', { eventType: 'STORE_PROVISIONING_STATUS', channelLink: null, channelLinkId: null }),
          evRappi('evt_rappi_30s', { receivedAt: new Date(NOW - 30_000) }), // todavía puede estar en su petición viva
          evRappi('evt_rappi_failed', { status: DeliveryOrderEventStatus.FAILED, error: 'ACCEPT_500' }), // lo lleva la pasada general
          evRappi('evt_rappi_25h', { receivedAt: new Date(NOW - 25 * 3600_000) }), // ya es del barrido de 24 h
          evRappi('evt_rappi_procesado', { status: DeliveryOrderEventStatus.PROCESSED }),
        ])
        mockedProcessRappi.mockResolvedValue({ outcome: 'PROCESSED', orderId: 'ord_r' })

        const resueltos = await new DeliveryWebhookReconciliationJob().reprocesarCarrilRappi()

        expect(mockedProcessRappi.mock.calls.map(c => c[0])).toEqual(['evt_rappi_50s'])
        expect(mockedProcessUber).not.toHaveBeenCalled()
        expect(resueltos).toBe(1)
        const args = mockedFindMany.mock.calls[0][0]
        expect(args.take).toBe(10)
        // La lectura de entrada va con el reintento de conexión (regla de los crons).
        expect(mockedRetry).toHaveBeenCalledWith(
          expect.any(Function),
          expect.objectContaining({ shouldRetry: shouldRetryDbConnectionError }),
        )
      })

      it('lee sólo lo que necesita y por antigüedad: tope 10 aunque haya más', async () => {
        tabla(Array.from({ length: 14 }, (_, i) => evRappi(`evt_${i}`, { receivedAt: new Date(NOW - 60_000 - i * 1000) })))
        mockedProcessRappi.mockResolvedValue({ outcome: 'PROCESSED', orderId: 'ord_r' })

        expect(await new DeliveryWebhookReconciliationJob().reprocesarCarrilRappi()).toBe(10)
        expect(mockedFindMany.mock.calls[0][0].orderBy).toEqual([{ receivedAt: 'asc' }, { id: 'asc' }])
      })

      it('🔴 con 6 eventos, el sexto empieza en cuanto termina el primero de los cinco, sin esperar al grupo', async () => {
        tabla(Array.from({ length: 6 }, (_, i) => evRappi(`evt_${i + 1}`, { receivedAt: new Date(NOW - 60_000 + i * 1000) })))
        const soltar: Record<string, (r: unknown) => void> = {}
        mockedProcessRappi.mockImplementation((id: string) => new Promise(r => (soltar[id] = r)))

        const vuelta = new DeliveryWebhookReconciliationJob().reprocesarCarrilRappi()
        await vaciar()
        expect(mockedProcessRappi.mock.calls.map(c => c[0])).toEqual(['evt_1', 'evt_2', 'evt_3', 'evt_4', 'evt_5'])

        soltar.evt_1({ outcome: 'PROCESSED', orderId: 'o1' })
        await vaciar()
        // Entró el sexto con los otros cuatro todavía en vuelo.
        expect(mockedProcessRappi.mock.calls.map(c => c[0])).toEqual(['evt_1', 'evt_2', 'evt_3', 'evt_4', 'evt_5', 'evt_6'])

        for (const id of ['evt_2', 'evt_3', 'evt_4', 'evt_5', 'evt_6']) soltar[id]({ outcome: 'PROCESSED', orderId: id })
        await expect(vuelta).resolves.toBe(6)
      })

      it('IN_FLIGHT en el carril tampoco cuenta como intento ni programa espera', async () => {
        tabla([evRappi('evt_rappi_50s')])
        mockedProcessRappi.mockResolvedValue({ outcome: 'IN_FLIGHT' })

        expect(await new DeliveryWebhookReconciliationJob().reprocesarCarrilRappi()).toBe(0)
        expect(mockedUpdate).not.toHaveBeenCalled()
      })

      it('un FAILED en el carril sí agenda su espera, igual que en la pasada general', async () => {
        tabla([evRappi('evt_rappi_50s')])
        mockedProcessRappi.mockResolvedValue({ outcome: 'FAILED', error: 'ACCEPT_500' })

        expect(await new DeliveryWebhookReconciliationJob().reprocesarCarrilRappi()).toBe(0)
        expect(mockedUpdate).toHaveBeenCalledWith({
          where: { id: 'evt_rappi_50s' },
          data: { attemptCount: 1, nextAttemptAt: expect.any(Date) },
        })
      })

      it('un evento sin vínculo va al procesador (que lo cierra bajo su reclamo), nunca a un ORPHANED sin reclamo', async () => {
        tabla([evRappi('evt_sin_vinculo', { channelLink: null, channelLinkId: null })])
        mockedProcessRappi.mockResolvedValue({ outcome: 'ORPHANED' })

        await new DeliveryWebhookReconciliationJob().reprocesarCarrilRappi()

        expect(mockedProcessRappi).toHaveBeenCalledWith('evt_sin_vinculo')
        expect(mockedMarkEventResult).not.toHaveBeenCalled()
      })

      it('una vuelta a la vez (su propio candado), y el candado se suelta aunque la vuelta truene', async () => {
        const job = new DeliveryWebhookReconciliationJob()
        let soltar!: (r: unknown) => void
        mockedFindMany.mockImplementationOnce(() => new Promise(r => (soltar = r)))

        const primera = job.reprocesarCarrilRappi()
        expect(await job.reprocesarCarrilRappi()).toBe(0) // la segunda no entra
        expect(mockedFindMany).toHaveBeenCalledTimes(1)
        soltar([])
        await expect(primera).resolves.toBe(0)

        mockedFindMany.mockRejectedValueOnce(new Error('la base se cayó'))
        await expect(job.reprocesarCarrilRappi()).resolves.toBe(0) // truena por dentro, no lanza
        mockedFindMany.mockResolvedValueOnce([])
        await job.reprocesarCarrilRappi()
        expect(mockedFindMany).toHaveBeenCalledTimes(3) // y la siguiente sí corre
      })

      it('la pasada general no cambia: el tick de 2 min corre pedidos y aprovisionamiento, nunca el carril de Rappi', async () => {
        const job = new DeliveryWebhookReconciliationJob()
        const carrilRappi = jest.spyOn(job, 'reprocesarCarrilRappi')

        await (job as unknown as { tick(): Promise<void> }).tick()

        expect(carrilRappi).not.toHaveBeenCalled()
        // Su lectura urgente conserva los 10 min para RECEIVED y no se restringe a un proveedor.
        const urgente = mockedFindMany.mock.calls[0][0].where
        const statusOr = urgente.AND.find((c: any) => Array.isArray(c.OR) && c.OR[0].status).OR
        expect(statusOr.find((c: any) => c.status === DeliveryOrderEventStatus.RECEIVED).receivedAt.lt).toEqual(new Date(NOW - 10 * 60_000))
        expect(urgente.AND.find((c: any) => c.provider !== undefined).provider.in.sort()).toEqual(['DELIVERECT', 'RAPPI', 'UBER_EATS'])
      })
    })
  })
})

describe('los carriles del tick nunca fallan en silencio', () => {
  it('si un carril rechaza, se registra con logger.error y el nombre del carril (antes `allSettled` se lo tragaba)', async () => {
    const job = new DeliveryWebhookReconciliationJob()
    jest.spyOn(job, 'runOnce').mockRejectedValueOnce(new Error('se cayó la pasada'))
    jest.spyOn(job, 'reprocesarAprovisionamientos').mockResolvedValueOnce(0)
    const errores = jest.spyOn(logger, 'error')

    await expect((job as unknown as { tick(): Promise<void> }).tick()).resolves.toBeUndefined()

    expect(errores).toHaveBeenCalledWith(
      expect.stringContaining('carril'),
      expect.objectContaining({ carril: 'pedidos', error: 'se cayó la pasada' }),
    )
    expect(errores.mock.calls.some(c => (c as unknown[])[1] && ((c as unknown[])[1] as any).carril === 'aprovisionamiento')).toBe(false)
  })

  it('lo mismo con el tick del carril de Rappi', async () => {
    const job = new DeliveryWebhookReconciliationJob()
    jest.spyOn(job, 'reprocesarCarrilRappi').mockRejectedValueOnce(new Error('se cayó el carril'))
    const errores = jest.spyOn(logger, 'error')

    await expect((job as unknown as { tickRappi(): Promise<void> }).tickRappi()).resolves.toBeUndefined()

    expect(errores).toHaveBeenCalledWith(expect.stringContaining('carril'), expect.objectContaining({ carril: 'rappi' }))
  })
})

describe('🔴 una sola pasada a la vez', () => {
  // El cron dispara cada 2 minutos con `void this.runOnce()`, sin esperar a la anterior. Una
  // pasada lenta se encimaba con la siguiente, las dos tomaban el MISMO evento FAILED y las
  // dos lo reprocesaban: DOS comandas del mismo pedido (`KdsOrder.orderId` no es único) y la
  // cocina preparando la comida dos veces (Codex, 2ª pasada).
  it('el segundo tick se salta mientras el primero sigue corriendo', async () => {
    const job = new DeliveryWebhookReconciliationJob()

    let soltar!: () => void
    const enEspera = new Promise<void>(res => {
      soltar = res
    })
    const espia = jest
      .spyOn(job as unknown as { reprocessStuckEvents: () => Promise<unknown> }, 'reprocessStuckEvents')
      .mockImplementation(async () => {
        await enEspera
        return { reprocessed: 0, orphanedImmediate: 0 }
      })
    jest.spyOn(job as unknown as { markOrphaned: () => Promise<number> }, 'markOrphaned').mockResolvedValue(0)

    const primera = job.runOnce()
    const segunda = await job.runOnce() // no debe entrar

    expect(segunda).toEqual({ reprocessed: 0, orphaned: 0 })
    expect(espia).toHaveBeenCalledTimes(1)

    soltar()
    await primera

    // …y al terminar, el candado se suelta: el siguiente tick SÍ corre.
    await job.runOnce()
    expect(espia).toHaveBeenCalledTimes(2)
  })

  it('🔴 si la pasada REVIENTA, el candado se suelta — si no, el job queda muerto para siempre', async () => {
    const job = new DeliveryWebhookReconciliationJob()
    const espia = jest
      .spyOn(job as unknown as { reprocessStuckEvents: () => Promise<unknown> }, 'reprocessStuckEvents')
      .mockRejectedValueOnce(new Error('la base se cayó'))
      .mockResolvedValue({ reprocessed: 0, orphanedImmediate: 0 })
    jest.spyOn(job as unknown as { markOrphaned: () => Promise<number> }, 'markOrphaned').mockResolvedValue(0)

    await job.runOnce() // truena por dentro, no lanza
    await job.runOnce() // debe poder correr

    expect(espia).toHaveBeenCalledTimes(2)
  })
})
