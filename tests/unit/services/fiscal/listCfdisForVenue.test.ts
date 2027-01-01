// tests/unit/services/fiscal/listCfdisForVenue.test.ts
//
// Unit tests for listCfdisForVenue (service layer).
// Verifies: tenant isolation (venueId always applied), filter mapping,
// pagination math, date-range timezone conversion, and result shape.
//
// Pattern mirrors loadOrderForCfdi.test.ts: prismaClient is mocked via
// jest.mock before any imports from the service.

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    cfdi: {
      findMany: jest.fn(),
      count: jest.fn(),
      // C3 · T8 (C3-14): la página nunca consulta una por fila; si alguien lo hiciera, aquí se vería.
      findFirst: jest.fn(),
    },
    // C3 · T8: UNA consulta agrupada clasifica las extracciones de la página.
    $queryRaw: jest.fn(),
  },
}))

jest.mock('../../../../src/config/logger', () => ({
  __esModule: true,
  default: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}))

import prisma from '../../../../src/utils/prismaClient'
import { ENVIO_TERMINADO_MS, listCfdisForVenue } from '../../../../src/services/fiscal/cfdi.service'

const findMany = prisma.cfdi.findMany as jest.Mock
const count = prisma.cfdi.count as jest.Mock

const VENUE_ID = 'venue-abc'
const TIMEZONE = 'America/Mexico_City'

const SAMPLE_CFDI = {
  id: 'c1',
  type: 'INGRESO',
  status: 'STAMPED',
  flow: 'STAFF_B',
  isGlobal: false,
  orderId: 'o1',
  receptorRfc: 'XAXX010101000',
  receptorNombre: 'Público en General',
  serie: 'F',
  folio: '1',
  uuid: 'some-uuid',
  subtotalCents: 10000,
  taxCents: 1600,
  totalCents: 11600,
  stampedAt: new Date('2026-06-01T19:00:00.000Z'),
  createdAt: new Date('2026-06-01T19:00:00.000Z'),
  cancelStatus: null,
  xmlUrl: 'https://example.com/cfdi.xml',
  pdfUrl: 'https://example.com/cfdi.pdf',
  globalPeriod: null,
}

beforeEach(() => {
  jest.clearAllMocks()
  findMany.mockResolvedValue([SAMPLE_CFDI])
  count.mockResolvedValue(1)
  // F6 · T9 (B3, cambia A PROPÓSITO): una factura de ingreso timbrada de la página consulta sus notas de devolución pendientes (una consulta
  // por página). Aquí, ninguna.
  ;(prisma.$queryRaw as jest.Mock).mockResolvedValue([])
})

// ─── Tenant isolation ─────────────────────────────────────────────────────────

describe('tenant isolation', () => {
  it('always includes venueId in the where clause', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })

    const whereArg = findMany.mock.calls[0][0].where
    expect(whereArg).toMatchObject({ venueId: VENUE_ID })
  })

  it('includes venueId even when all optional filters are provided', async () => {
    await listCfdisForVenue({
      venueId: VENUE_ID,
      status: 'STAMPED',
      flow: 'STAFF_B',
      isGlobal: false,
      receptorRfc: 'XAXX',
      from: '2026-06-01',
      to: '2026-06-30',
      page: 2,
      pageSize: 10,
      venueTimezone: TIMEZONE,
    })

    const whereArg = findMany.mock.calls[0][0].where
    expect(whereArg.venueId).toBe(VENUE_ID)
  })

  it('passes the same where to both findMany and count (identical tenant scope)', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, status: 'STAMPED', page: 1, pageSize: 20 })

    const findManyWhere = findMany.mock.calls[0][0].where
    const countWhere = count.mock.calls[0][0].where
    expect(findManyWhere).toEqual(countWhere)
  })
})

// ─── Filter mapping ────────────────────────────────────────────────────────────

describe('filter mapping', () => {
  it('maps status filter to where.status', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, status: 'CANCELLED', page: 1, pageSize: 20 })

    const where = findMany.mock.calls[0][0].where
    expect(where.status).toBe('CANCELLED')
  })

  it('maps flow filter to where.flow', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, flow: 'GLOBAL_C', page: 1, pageSize: 20 })

    const where = findMany.mock.calls[0][0].where
    expect(where.flow).toBe('GLOBAL_C')
  })

  it('maps isGlobal=true to where.isGlobal', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, isGlobal: true, page: 1, pageSize: 20 })

    const where = findMany.mock.calls[0][0].where
    expect(where.isGlobal).toBe(true)
  })

  it('maps isGlobal=false to where.isGlobal', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, isGlobal: false, page: 1, pageSize: 20 })

    const where = findMany.mock.calls[0][0].where
    expect(where.isGlobal).toBe(false)
  })

  it('maps receptorRfc to case-insensitive contains', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, receptorRfc: 'TEST', page: 1, pageSize: 20 })

    const where = findMany.mock.calls[0][0].where
    expect(where.receptorRfc).toEqual({ contains: 'TEST', mode: 'insensitive' })
  })

  // Testarudo 24-sep-2026: marcar dos estatus (o dos flujos) en la pantalla no filtraba nada, porque sólo
  // se mandaba el filtro cuando había exactamente uno. El servidor acepta ahora la lista.
  it('varios estatus ⇒ where.status = { in: [...] }', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, status: ['STAMPED', 'CANCELLED'], page: 1, pageSize: 20 })
    expect(findMany.mock.calls[0][0].where.status).toEqual({ in: ['STAMPED', 'CANCELLED'] })
  })

  it('varios flujos ⇒ where.flow = { in: [...] }', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, flow: ['STAFF_B', 'AUTOFACTURA_A'], page: 1, pageSize: 20 })
    expect(findMany.mock.calls[0][0].where.flow).toEqual({ in: ['STAFF_B', 'AUTOFACTURA_A'] })
  })

  it('una lista con UN estatus sigue siendo un filtro exacto', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, status: ['STAMPED'], page: 1, pageSize: 20 })
    expect(findMany.mock.calls[0][0].where.status).toBe('STAMPED')
  })

  it('omits optional filters from where when not provided', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })

    const where = findMany.mock.calls[0][0].where
    expect(where.status).toBeUndefined()
    expect(where.flow).toBeUndefined()
    expect(where.isGlobal).toBeUndefined()
    expect(where.receptorRfc).toBeUndefined()
    expect(where.createdAt).toBeUndefined()
    expect(where.OR).toBeUndefined()
  })
})

// ─── Date range timezone conversion ───────────────────────────────────────────

// 🔴 H23 (auditoría 2026-09-30): la fecha de una factura es la de su TIMBRADO; sin timbre (borrador, en proceso o fallida),
// la de su último intento. Antes filtraba por el PRIMER intento: la A-36 de Testarudo (reintento 9, timbrada el 30-sep)
// salía el 24-sep.
const rango = (where: any) => {
  expect(where.OR).toEqual([{ stampedAt: where.OR[0].stampedAt }, { stampedAt: null, updatedAt: where.OR[0].stampedAt }])
  return where.OR[0].stampedAt
}

describe('date range: timezone conversion (Prisma = real UTC)', () => {
  it('🔴 H23: filtra por el timbrado (y sin timbre, por el último intento), nunca por el primer intento', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, from: '2026-09-30', to: '2026-09-30', page: 1, pageSize: 20, venueTimezone: TIMEZONE })
    const where = findMany.mock.calls[0][0].where
    const dia = { gte: new Date('2026-09-30T06:00:00.000Z'), lte: new Date('2026-10-01T05:59:59.999Z') }
    expect(where.createdAt).toBeUndefined()
    expect(where.OR).toEqual([{ stampedAt: dia }, { stampedAt: null, updatedAt: dia }])
  })

  // 🔴 El día pedido NO puede depender del huso del servidor. Producción corre en UTC: con
  // `new Date('AAAA-MM-DDT00:00:00')` el «24 sep» se volvía el 23-sep 18:00 de México y el filtro de la
  // pantalla de Facturas enseñaba el día ANTERIOR. México es UTC−6 todo el año (sin horario de verano).
  // Codex (ronda 1 del plan de correo): el ancla de mediodía se leía en el huso del SERVIDOR; con uno de UTC+7 o más (Tokio)
  // el día de México se corría al anterior. `process.env.TZ` dentro de Jest NO cambia el huso del proceso: esta prueba se
  // corre además con `TZ=Asia/Tokyo` y `TZ=UTC` delante del comando.
  it('EXACTO: el día 24-sep de México es [24-sep 06:00Z, 25-sep 05:59:59.999Z], sea cual sea el huso del servidor', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, from: '2026-09-24', to: '2026-09-24', page: 1, pageSize: 20, venueTimezone: TIMEZONE })
    const where = findMany.mock.calls[0][0].where
    expect(rango(where).gte.toISOString()).toBe('2026-09-24T06:00:00.000Z')
    expect(rango(where).lte.toISOString()).toBe('2026-09-25T05:59:59.999Z')
  })

  it('converts from (venue-local midnight) to real UTC for gte', async () => {
    // Mexico City is UTC-6 in winter (CST). June 1 midnight Mexico = June 1 06:00 UTC.
    await listCfdisForVenue({
      venueId: VENUE_ID,
      from: '2026-06-01',
      page: 1,
      pageSize: 20,
      venueTimezone: TIMEZONE,
    })

    const where = findMany.mock.calls[0][0].where
    expect(rango(where)).toBeDefined()
    const gte: Date = rango(where).gte
    // In summer (CDT) Mexico is UTC-5; June 1 midnight CDT = 05:00 UTC.
    // In winter (CST) it would be 06:00 UTC. Either way, it should NOT be 00:00 UTC.
    expect(gte.toISOString()).not.toBe('2026-06-01T00:00:00.000Z')
    // The date should be June 1 (UTC might push it up slightly due to offset)
    expect(gte.getUTCDate()).toBeGreaterThanOrEqual(1)
  })

  it('converts to (venue-local end of day) to real UTC for lte', async () => {
    await listCfdisForVenue({
      venueId: VENUE_ID,
      to: '2026-06-01',
      page: 1,
      pageSize: 20,
      venueTimezone: TIMEZONE,
    })

    const where = findMany.mock.calls[0][0].where
    expect(rango(where)).toBeDefined()
    const lte: Date = rango(where).lte
    // End of day should NOT be midnight UTC — it should be 05:59 or 06:59 UTC (after adding offset)
    expect(lte.toISOString()).not.toBe('2026-06-01T00:00:00.000Z')
    // lte must be strictly after gte (end of day > start of day)
    expect(lte.getTime()).toBeGreaterThan(new Date('2026-06-01T00:00:00.000Z').getTime())
  })

  it('sets both gte and lte when both from and to are provided', async () => {
    await listCfdisForVenue({
      venueId: VENUE_ID,
      from: '2026-06-01',
      to: '2026-06-30',
      page: 1,
      pageSize: 20,
      venueTimezone: TIMEZONE,
    })

    const where = findMany.mock.calls[0][0].where
    expect(rango(where).gte).toBeInstanceOf(Date)
    expect(rango(where).lte).toBeInstanceOf(Date)
    // lte (end of June 30) must be after gte (start of June 1)
    expect(rango(where).lte.getTime()).toBeGreaterThan(rango(where).gte.getTime())
  })

  it('sets only gte when only from is provided', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, from: '2026-06-01', page: 1, pageSize: 20, venueTimezone: TIMEZONE })

    const where = findMany.mock.calls[0][0].where
    expect(rango(where).gte).toBeInstanceOf(Date)
    expect(rango(where).lte).toBeUndefined()
  })

  it('sets only lte when only to is provided', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, to: '2026-06-30', page: 1, pageSize: 20, venueTimezone: TIMEZONE })

    const where = findMany.mock.calls[0][0].where
    expect(rango(where).gte).toBeUndefined()
    expect(rango(where).lte).toBeInstanceOf(Date)
  })
})

// ─── Pagination math ──────────────────────────────────────────────────────────

describe('pagination math', () => {
  it('calculates correct skip for page 1', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })

    const args = findMany.mock.calls[0][0]
    expect(args.skip).toBe(0)
    expect(args.take).toBe(20)
  })

  it('calculates correct skip for page 2', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, page: 2, pageSize: 20 })

    const args = findMany.mock.calls[0][0]
    expect(args.skip).toBe(20)
    expect(args.take).toBe(20)
  })

  it('calculates correct skip for page 3 with pageSize 10', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, page: 3, pageSize: 10 })

    const args = findMany.mock.calls[0][0]
    expect(args.skip).toBe(20)
    expect(args.take).toBe(10)
  })

  // 🔴 H23: por fecha de timbrado. Lo que no se timbró (en proceso o fallido) va ARRIBA: una factura que acaba de fallar no
  // se esconde en la última página. `id` desempata para que la paginación sea estable.
  it('ordena por timbrado, con lo no timbrado primero y desempate estable', async () => {
    await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })

    const args = findMany.mock.calls[0][0]
    expect(args.orderBy).toEqual([{ stampedAt: { sort: 'desc', nulls: 'first' } }, { updatedAt: 'desc' }, { id: 'desc' }])
    expect(args.select.updatedAt).toBe(true)
  })
})

// ─── Result shape ──────────────────────────────────────────────────────────────

describe('result shape', () => {
  it('returns { cfdis, total, page, pageSize }', async () => {
    findMany.mockResolvedValue([SAMPLE_CFDI])
    count.mockResolvedValue(42)

    const result = await listCfdisForVenue({ venueId: VENUE_ID, page: 2, pageSize: 10 })

    expect(result).toEqual({
      // hz:eebc2dd4:D1, cambio A PROPÓSITO (aditivo): y `orderNumber`/`saleDate` (null: la venta no vino en la fila).
      // C1 · Tarea 11 (S6): cada fila gana `complementariaDe` (null en una individual); nada se quita.
      // C2 · T10 (C2-31), cambio A PROPÓSITO: y `estadoCancelacion` (null = nunca se pidió cancelarla).
      // C3 · T8, cambio A PROPÓSITO (aditivo): y `esExtraccion`/`facturaDelCliente`/`facturaDelClientePendiente` (una factura normal: no).
      cfdis: [
        {
          ...SAMPLE_CFDI,
          orderNumber: null,
          saleDate: null,
          complementariaDe: null,
          globalDeLaForma: null, // hz:eebc2dd4:D2, cambio A PROPÓSITO (aditivo): de qué forma de pago es una global por forma.
          estadoCancelacion: null,
          esExtraccion: false,
          facturaDelCliente: null,
          facturaDelClientePendiente: false,
        },
      ],
      total: 42,
      page: 2,
      pageSize: 10,
    })
  })

  it('returns empty cfdis array when no results', async () => {
    findMany.mockResolvedValue([])
    count.mockResolvedValue(0)

    const result = await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })

    expect(result.cfdis).toEqual([])
    expect(result.total).toBe(0)
  })

  it('runs findMany and count in parallel (Promise.all)', async () => {
    // Both mocks resolve immediately; check both were called in the same test tick
    findMany.mockResolvedValue([])
    count.mockResolvedValue(0)

    await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })

    expect(findMany).toHaveBeenCalledTimes(1)
    expect(count).toHaveBeenCalledTimes(1)
  })
})

// ─── C1 · Tarea 11 (contrato S6 del dashboard): el emisor y la principal de cada fila ──────────────────────────────

describe('C1 · Tarea 11 — `fiscalEmisorId` y `complementariaDe` en cada fila (aditivos)', () => {
  it('🔴 hz:eebc2dd4:D2: la global de UNA forma de pago dice cuál (también su complementaria); la de todas, null; la llave nunca sale', async () => {
    const llave = 'cfdi-global-e1-2026-05-04'
    const fila = (id: string, idempotencyKey: string) => ({ ...SAMPLE_CFDI, id, isGlobal: true, orderId: null, idempotencyKey })
    findMany
      .mockResolvedValueOnce([fila('una', llave), fila('credito', `${llave}-f04`), fila('tarde', `${llave}-f28-c2`)])
      .mockResolvedValue([])
    count.mockResolvedValue(3)
    const r = await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })
    expect(r.cfdis.map((c: any) => [c.id, c.globalDeLaForma])).toEqual([
      ['una', null],
      ['credito', '04'],
      ['tarde', '28'],
    ])
    expect(JSON.stringify(r)).not.toContain('cfdi-global')
  })
  const global = (id: string, idempotencyKey: string) => ({
    ...SAMPLE_CFDI,
    id,
    isGlobal: true,
    orderId: null,
    flow: 'GLOBAL_C',
    fiscalEmisorId: 'e1',
    idempotencyKey,
  })
  it('🔴 la consulta trae el emisor; la llave sólo se lee por dentro (no sale en la respuesta)', async () => {
    findMany.mockResolvedValueOnce([global('g1', 'cfdi-global-e1-2026-05-04')])
    const r = await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })
    const select = findMany.mock.calls[0][0].select
    expect(select).toMatchObject({ fiscalEmisorId: true, idempotencyKey: true })
    expect(r.cfdis[0]).toMatchObject({ id: 'g1', fiscalEmisorId: 'e1', complementariaDe: null })
    expect(r.cfdis[0]).not.toHaveProperty('idempotencyKey')
  })
  it('🔴 una complementaria trae el id de SU principal (buscada por su llave, acotada a la página); una principal e individual, null', async () => {
    findMany
      .mockResolvedValueOnce([
        global('g-c2', 'cfdi-global-e1-2026-05-04-c2'),
        global('g1', 'cfdi-global-e1-2026-05-04'),
        { ...SAMPLE_CFDI, fiscalEmisorId: 'e1', idempotencyKey: 'cfdi-o1' },
      ])
      .mockResolvedValueOnce([{ id: 'g1', idempotencyKey: 'cfdi-global-e1-2026-05-04' }])
    const r = await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })
    expect(r.cfdis.map((c: any) => [c.id, c.complementariaDe])).toEqual([
      ['g-c2', 'g1'],
      ['g1', null],
      ['c1', null],
    ])
    const busqueda = findMany.mock.calls[1][0]
    expect(busqueda.where).toMatchObject({ venueId: VENUE_ID, isGlobal: true, idempotencyKey: { in: ['cfdi-global-e1-2026-05-04'] } })
    expect(busqueda.take).toBe(1)
  })
  it('control (ronda 1, m6) — una complementaria cuya principal no aparece lee el dato de su propia entrada (acotado a esas filas)', async () => {
    findMany
      .mockResolvedValueOnce([global('g-c2', 'cfdi-global-e1-2026-05-04-c2')])
      .mockResolvedValueOnce([]) // la principal no apareció por su llave
      .mockResolvedValueOnce([{ id: 'g-c2', entrada: { complementariaDe: 'g-principal' } }])
    const r = await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })
    expect(r.cfdis.map((c: any) => [c.id, c.complementariaDe])).toEqual([['g-c2', 'g-principal']])
    const respaldo = findMany.mock.calls[2][0]
    expect(respaldo.where).toMatchObject({ venueId: VENUE_ID, id: { in: ['g-c2'] } })
    expect(respaldo.take).toBe(1)
  })
  it('control — una página sin complementarias no hace consultas de más', async () => {
    findMany.mockResolvedValueOnce([global('g1', 'cfdi-global-e1-2026-05-04')])
    await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })
    expect(findMany).toHaveBeenCalledTimes(1)
  })
})

// ─── C2 · Tarea 10 (Codex C2-31): el estado de la cancelación, derivado al momento de CADA consulta ─────────────────────────────────
describe('C2 · T10 — `estadoCancelacion` en la lista (C2-31)', () => {
  const T0 = new Date('2026-10-05T18:00:00.000Z')
  const enviada = { ...SAMPLE_CFDI, id: 'c-env', cancelStatus: 'REQUESTED', cancelIntento: 1, cancelEnviadaAt: T0, cancelAcusadaAt: null }
  const acusada = { ...enviada, id: 'c-acu', cancelAcusadaAt: new Date(T0.getTime() + 5_000) }
  afterEach(() => jest.useRealTimers())
  const consultar = async (ahora: Date, filas: unknown[]) => {
    jest.useFakeTimers({ now: ahora, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    findMany.mockResolvedValueOnce(filas)
    const r = await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })
    jest.useRealTimers()
    return r.cfdis as any[]
  }
  it('🔴 enviada hace 30 s y sin acuse ⇒ ENVIANDO; la MISMA fila en una consulta NUEVA pasado el umbral ⇒ CANCELACION_EN_DUDA; con acuse ⇒ EN_TRAMITE', async () => {
    const antes = await consultar(new Date(T0.getTime() + 30_000), [enviada, acusada])
    expect(antes.map(c => [c.id, c.estadoCancelacion])).toEqual([
      ['c-env', 'ENVIANDO'],
      ['c-acu', 'EN_TRAMITE'],
    ])
    const despues = await consultar(new Date(T0.getTime() + ENVIO_TERMINADO_MS + 1_000), [enviada, acusada])
    expect(despues.map(c => [c.id, c.estadoCancelacion])).toEqual([
      ['c-env', 'CANCELACION_EN_DUDA'],
      ['c-acu', 'EN_TRAMITE'],
    ])
  })
  it('🔴 la consulta trae lo que hace falta para derivarlo, y NO devuelve las fechas internas ni el intento', async () => {
    const [fila] = await consultar(new Date(T0.getTime() + 30_000), [enviada])
    const select = findMany.mock.calls[0][0].select
    expect(select).toMatchObject({ cancelEnviadaAt: true, cancelAcusadaAt: true, cancelIntento: true })
    expect(fila).not.toHaveProperty('cancelEnviadaAt')
    expect(fila).not.toHaveProperty('cancelAcusadaAt')
    expect(fila).not.toHaveProperty('cancelIntento')
  })
  // T10 ronda 1 (I-1, cambia A PROPÓSITO): «Consultar estado» manda `soloConsultar` y ya no repite el motivo. Los dos campos los agregó la
  // T10 (nunca estuvieron en producción): ya no se leen ni salen.
  it('🔴 la fila ya NO trae `cancelMotivo` ni `cancelSubstituteUuid` («Consultar estado» no los necesita)', async () => {
    const [fila] = await consultar(new Date(T0.getTime() + 30_000), [enviada])
    const select = findMany.mock.calls[0][0].select
    expect(select).not.toHaveProperty('cancelMotivo')
    expect(select).not.toHaveProperty('cancelSubstituteUuid')
    expect(fila).not.toHaveProperty('cancelMotivo')
    expect(fila).not.toHaveProperty('cancelSubstituteUuid')
  })
  it('🔴 M9: una cancelación rechazada dice POR QUÉ (`motivoRechazoCancelacion`); el `lastError` de otra cosa no sale', async () => {
    const [rechazada, timbrada] = await consultar(T0, [
      {
        ...SAMPLE_CFDI,
        id: 'c-rej',
        cancelStatus: 'REJECTED',
        cancelIntento: 1,
        lastError: 'Esta factura ya tiene notas de crédito; cancélalas primero.',
      },
      { ...SAMPLE_CFDI, id: 'c-ok', lastError: 'un error técnico viejo' },
    ])
    expect(findMany.mock.calls[0][0].select).toMatchObject({ lastError: true })
    expect(rechazada).toMatchObject({
      estadoCancelacion: 'RECHAZADA',
      motivoRechazoCancelacion: 'Esta factura ya tiene notas de crédito; cancélalas primero.',
    })
    expect(rechazada).not.toHaveProperty('lastError')
    expect(timbrada).not.toHaveProperty('motivoRechazoCancelacion')
    expect(timbrada).not.toHaveProperty('lastError')
    expect(timbrada.estadoCancelacion).toBeNull()
  })
})

// C2 · ronda QA (D6): un `STAMP_FAILED` que se ENVIÓ y no tuvo respuesta clara (`falloDefinitivo: false`) no es «rechazado»: la fila trae
// `timbreEnDuda: true` (aditivo) y la lista lo dice así. Las columnas con que se deriva son internas.
describe('C2 · ronda QA (D6) — `timbreEnDuda` en la lista', () => {
  const enviada = new Date('2026-10-09T18:00:00.000Z')
  const fallida = { ...SAMPLE_CFDI, status: 'STAMP_FAILED', stampedAt: null, uuid: null, protocoloIva: 1 }
  it('🔴 enviada y sin rechazo ⇒ `timbreEnDuda: true`; rechazo definitivo o nunca enviada ⇒ sin el campo; las columnas no salen', async () => {
    findMany.mockResolvedValueOnce([
      { ...fallida, id: 'duda', enviadoAt: enviada, falloDefinitivo: false },
      { ...fallida, id: 'rechazo', enviadoAt: enviada, falloDefinitivo: true },
      { ...fallida, id: 'sin-enviar', enviadoAt: null, falloDefinitivo: false },
      { ...SAMPLE_CFDI, id: 'timbrada', protocoloIva: 1, enviadoAt: enviada, falloDefinitivo: false },
    ])
    const { cfdis } = await listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20 })
    expect(findMany.mock.calls[0][0].select).toMatchObject({ enviadoAt: true, falloDefinitivo: true, protocoloIva: true })
    expect((cfdis as any[]).map(c => [c.id, c.timbreEnDuda])).toEqual([
      ['duda', true],
      ['rechazo', undefined],
      ['sin-enviar', undefined],
      ['timbrada', undefined],
    ])
    for (const c of cfdis as any[]) {
      expect(c).not.toHaveProperty('enviadoAt')
      expect(c).not.toHaveProperty('falloDefinitivo')
      expect(c).not.toHaveProperty('protocoloIva')
    }
  })
})

// C2-pulido · G7 (guía de Facturación, 10-oct): el filtro «Con error» (`VALIDATION_FAILED,STAMP_FAILED`) incluía los timbres EN DUDA, que la
// fila pinta «En espera del PAC». La separación va DENTRO del `where` (con la regla única `DONDE_TIMBRE_EN_DUDA`): `STAMP_FAILED` = la
// rechazada; `STAMP_IN_DOUBT` (nuevo y opcional) = la en duda. La tabla de mentira APLICA el `where`, así que la prueba mide qué filas y qué
// total salen, no la forma de la consulta. (La semántica de NULL de Postgres la mide la integración `c2PulidoServidor.test.ts`.)
describe('C2-pulido · G7 — «Con error» no incluye los timbres en duda', () => {
  const enviada = new Date('2026-10-09T18:00:00.000Z')
  const fila = (id: string, extra: Record<string, unknown>) => ({
    ...SAMPLE_CFDI,
    id,
    venueId: VENUE_ID,
    stampedAt: null,
    updatedAt: enviada,
    protocoloIva: 1,
    enviadoAt: null,
    falloDefinitivo: false,
    ...extra,
  })
  const filas = [
    fila('rechazada', { status: 'STAMP_FAILED', enviadoAt: enviada, falloDefinitivo: true }),
    fila('sin-enviar', { status: 'STAMP_FAILED' }),
    fila('en-duda', { status: 'STAMP_FAILED', enviadoAt: enviada }),
    fila('validacion', { status: 'VALIDATION_FAILED' }),
    fila('timbrando', { status: 'STAMPING' }),
    fila('timbrada', { status: 'STAMPED', stampedAt: enviada }),
  ]
  /** Evalúa un `where` de Prisma (igualdad, `in`, `not`, `gte`/`lte`, AND/OR/NOT) sobre una fila. */
  const cumple = (f: any, w: any): boolean =>
    Object.entries(w ?? {}).every(([k, v]: [string, any]) => {
      if (k === 'AND') return (Array.isArray(v) ? v : [v]).every(x => cumple(f, x))
      if (k === 'OR') return v.some((x: any) => cumple(f, x))
      if (k === 'NOT') return !(Array.isArray(v) ? v : [v]).some(x => cumple(f, x))
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('in' in v) return v.in.includes(f[k])
        if ('not' in v) return v.not === null ? f[k] != null : f[k] !== v.not
        if ('gte' in v || 'lte' in v) return f[k] != null && (!v.gte || f[k] >= v.gte) && (!v.lte || f[k] <= v.lte)
      }
      return f[k] === v
    })
  beforeEach(() => {
    findMany.mockImplementation(async ({ where, skip, take }: any) => filas.filter(f => cumple(f, where)).slice(skip, skip + take))
    count.mockImplementation(async ({ where }: any) => filas.filter(f => cumple(f, where)).length)
  })
  const ids = async (status: any, extra: Record<string, unknown> = {}) => {
    const r = await listCfdisForVenue({ venueId: VENUE_ID, status, page: 1, pageSize: 20, ...extra })
    return { ids: (r.cfdis as any[]).map(c => c.id).sort(), total: r.total }
  }

  it('🔴 «Con error» (VALIDATION_FAILED + STAMP_FAILED) ⇒ las rechazadas y la de validación, SIN la en duda; el total dice lo mismo', async () => {
    expect(await ids(['VALIDATION_FAILED', 'STAMP_FAILED'])).toEqual({ ids: ['rechazada', 'sin-enviar', 'validacion'], total: 3 })
  })

  it('🔴 `STAMP_FAILED` solo ⇒ sólo las rechazadas (también la que nunca se envió); la en duda no', async () => {
    expect(await ids('STAMP_FAILED')).toEqual({ ids: ['rechazada', 'sin-enviar'], total: 2 })
  })

  it('🔴 «En proceso» con el valor nuevo (DRAFT, VALIDATING, STAMPING, STAMP_IN_DOUBT) ⇒ la que timbra y la en duda', async () => {
    expect(await ids(['DRAFT', 'VALIDATING', 'STAMPING', 'STAMP_IN_DOUBT'])).toEqual({ ids: ['en-duda', 'timbrando'], total: 2 })
  })

  it('🔴 `STAMP_IN_DOUBT` solo ⇒ sólo la en duda', async () => {
    expect(await ids(['STAMP_IN_DOUBT'])).toEqual({ ids: ['en-duda'], total: 1 })
  })

  it('control — los dos (STAMP_FAILED + STAMP_IN_DOUBT) ⇒ todas las STAMP_FAILED, como antes', async () => {
    expect(await ids(['STAMP_FAILED', 'STAMP_IN_DOUBT'])).toEqual({ ids: ['en-duda', 'rechazada', 'sin-enviar'], total: 3 })
  })

  it('🔴 con rango de fechas: la separación no pisa el `OR` de la fecha, y la paginación cuenta lo mismo que filtra', async () => {
    const r = await listCfdisForVenue({
      venueId: VENUE_ID,
      status: ['VALIDATION_FAILED', 'STAMP_FAILED'],
      from: '2026-10-09',
      to: '2026-10-09',
      page: 2,
      pageSize: 2,
      venueTimezone: TIMEZONE,
    })
    const where = findMany.mock.calls[0][0].where
    expect(where.OR).toEqual([{ stampedAt: expect.any(Object) }, { stampedAt: null, updatedAt: expect.any(Object) }])
    expect(count.mock.calls[0][0].where).toBe(where)
    expect(r.total).toBe(3)
    expect((r.cfdis as any[]).map(c => c.id)).toHaveLength(1)
  })

  it('control — sin filtro de estatus salen todas; un estatus que no es de error sigue siendo el filtro exacto de siempre', async () => {
    expect((await ids(undefined)).total).toBe(6)
    await listCfdisForVenue({ venueId: VENUE_ID, status: ['STAMPED'], page: 1, pageSize: 20 })
    expect(findMany.mock.calls.at(-1)[0].where.status).toBe('STAMPED')
  })
})

// ─── C3 · Tarea 8 (Codex C3-6/C3-10/C3-14): la fila de una nota de extracción dice en qué va la factura del cliente ─────────────────────
describe('C3 · T8 — `esExtraccion` y `facturaDelCliente` en la lista (C3-6/C3-10/C3-14)', () => {
  const queryRaw = (prisma as unknown as { $queryRaw: jest.Mock }).$queryRaw
  const findFirst = prisma.cfdi.findFirst as jest.Mock
  /** Una nota de extracción timbrada del ticket `orderId` (su llave lleva el prefijo de extracción). */
  const extraccion = (id: string, orderId: string, over: Record<string, unknown> = {}) => ({
    ...SAMPLE_CFDI,
    id,
    orderId,
    type: 'EGRESO',
    receptorNombre: 'PÚBLICO EN GENERAL',
    idempotencyKey: `cfdi-extraccion-g1-${orderId}`,
    ...over,
  })
  const pagina = () => listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 50 })

  beforeEach(() => queryRaw.mockReset().mockResolvedValue([]))

  it('🔴 sustitución en curso (dos vivas timbradas) ⇒ TIMBRADA; sin factura ⇒ FALTA y pendiente; la rechazada en recuperación ⇒ EN_PROCESO; una factura normal no es extracción; ninguna trae la llave', async () => {
    findMany.mockResolvedValueOnce([
      extraccion('e1', 'o1'),
      extraccion('e2', 'o2'),
      extraccion('e3', 'o3'),
      { ...SAMPLE_CFDI, id: 'n1', idempotencyKey: 'cfdi-o9' },
    ])
    // Lo que agrupa la consulta: e1 tiene la original y su sustituta vivas y timbradas; e3, una STAMP_FAILED enviada y no definitiva (viva).
    queryRaw.mockResolvedValueOnce([
      { extraccionId: 'e1', timbrada: true },
      { extraccionId: 'e3', timbrada: false },
    ])
    const r = await pagina()
    expect(r.cfdis.map((c: any) => [c.id, c.esExtraccion, c.facturaDelCliente, c.facturaDelClientePendiente])).toEqual([
      ['e1', true, 'TIMBRADA', false],
      ['e2', true, 'FALTA', true],
      ['e3', true, 'EN_PROCESO', false],
      ['n1', false, null, false],
    ])
    for (const c of r.cfdis) expect(c).not.toHaveProperty('idempotencyKey')
    // Atada a la página: las extracciones y sus órdenes, dentro del venue.
    const valores = queryRaw.mock.calls[0].slice(1)
    expect(valores).toEqual(expect.arrayContaining([VENUE_ID, ['o1', 'o2', 'o3'], ['e1', 'e2', 'e3']]))
  })

  it('🔴 C3-14: con 3 extracciones y con 30 en la página, UNA consulta agrupada las clasifica; ninguna consulta por fila', async () => {
    for (const n of [3, 30]) {
      queryRaw.mockClear()
      findFirst.mockClear()
      findMany.mockClear()
      findMany.mockResolvedValueOnce(Array.from({ length: n }, (_, i) => extraccion(`e${i}`, `o${i}`)))
      queryRaw.mockResolvedValueOnce([])
      const r = await pagina()
      expect(r.cfdis.filter((c: any) => c.facturaDelCliente === 'FALTA')).toHaveLength(n)
      expect(queryRaw).toHaveBeenCalledTimes(1)
      expect(findFirst).not.toHaveBeenCalled()
      expect(findMany).toHaveBeenCalledTimes(1) // sólo la página
    }
  })

  // F6 · T9 (B3, cambia A PROPÓSITO): antes «ninguna consulta de más»; ahora la página consulta las notas de devolución pendientes de sus
  // facturas de ingreso, UNA vez por página.
  it('control — sin extracciones: ninguna consulta de extracciones; sólo la de notas (1 por página, nunca una por fila)', async () => {
    findMany.mockResolvedValueOnce([
      { ...SAMPLE_CFDI, idempotencyKey: 'cfdi-o1' },
      { ...SAMPLE_CFDI, id: 'c2', orderId: 'o2', idempotencyKey: 'cfdi-o2' },
    ])
    await pagina()
    expect(queryRaw).toHaveBeenCalledTimes(1)
    expect(queryRaw.mock.calls[0][0].sql).toMatch(/'CON_NOTA'/)
  })

  it('control — una extracción sin timbrar, ya cancelada o con la cancelación EN TRÁMITE se marca como extracción, pero no se clasifica', async () => {
    findMany.mockResolvedValueOnce([
      extraccion('e-timbrando', 'o1', { status: 'STAMPING' }),
      extraccion('e-cancelada', 'o2', { status: 'CANCELLED', cancelStatus: 'ACCEPTED' }),
      // ruling T8: en trámite ⇒ la admisión responde 409 CFDI_CANCEL_PENDING; «falta» invitaría a un botón que va a fallar
      extraccion('e-en-tramite', 'o3', { cancelStatus: 'REQUESTED' }),
    ])
    const r = await pagina()
    expect(r.cfdis.map((c: any) => [c.id, c.esExtraccion, c.facturaDelCliente, c.facturaDelClientePendiente])).toEqual([
      ['e-timbrando', true, null, false],
      ['e-cancelada', true, null, false],
      ['e-en-tramite', true, null, false],
    ])
    expect(queryRaw).not.toHaveBeenCalled()
  })

  it('control (ruling T8) — con la cancelación RECHAZADA la extracción vuelve a sostener la venta: se clasifica', async () => {
    findMany.mockResolvedValueOnce([extraccion('e-rechazada', 'o1', { cancelStatus: 'REJECTED' })])
    const r = await pagina()
    expect(r.cfdis.map((c: any) => [c.id, c.facturaDelCliente, c.facturaDelClientePendiente])).toEqual([['e-rechazada', 'FALTA', true]])
    expect(queryRaw).toHaveBeenCalledTimes(1)
  })
})

// hz:eebc2dd4:D1 — una cafetería cuyo contador hace la global por fuera no sabía de qué ticket era cada factura.
describe('cada factura dice de qué ticket es, y se busca por él', () => {
  const lista = (extra: Record<string, unknown> = {}) => listCfdisForVenue({ venueId: VENUE_ID, page: 1, pageSize: 20, ...extra })

  it('trae el folio y la fecha de la venta (la hora real si se vendió sin internet), sin sacar la venta entera', async () => {
    const createdAt = new Date('2026-06-02T01:00:00.000Z')
    const clientCreatedAt = new Date('2026-06-01T23:00:00.000Z')
    findMany.mockResolvedValueOnce([
      { ...SAMPLE_CFDI, order: { orderNumber: 'ORD-0000000001234', createdAt, clientCreatedAt } },
      { ...SAMPLE_CFDI, id: 'c2', order: { orderNumber: 'ORD-0000000001235', createdAt, clientCreatedAt: null } },
      { ...SAMPLE_CFDI, id: 'g', isGlobal: true, orderId: null, order: null },
    ])
    const { cfdis } = await lista()
    expect(cfdis.map((c: any) => [c.orderNumber, c.saleDate])).toEqual([
      ['ORD-0000000001234', clientCreatedAt],
      ['ORD-0000000001235', createdAt],
      [null, null],
    ])
    expect(cfdis[0]).not.toHaveProperty('order')
  })

  it('busca por ticket, RFC, nombre, folio fiscal o folio de la factura, sin salirse del negocio ni perder las fechas', async () => {
    await lista({ search: ' #001234 ', from: '2026-06-01', to: '2026-06-30' })
    const where = findMany.mock.calls[0][0].where
    expect(where.venueId).toBe(VENUE_ID)
    expect(where.OR).toHaveLength(2) // el rango de fechas sigue en su lugar
    const busqueda = where.AND.at(-1).OR
    expect(busqueda).toContainEqual({ order: { OR: expect.arrayContaining([{ orderNumber: { endsWith: '001234' } }]) } })
    expect(busqueda).toContainEqual({ receptorRfc: { contains: '001234', mode: 'insensitive' } })
    expect(busqueda).toContainEqual({ receptorNombre: { contains: '001234', mode: 'insensitive' } })
    expect(busqueda.some((c: any) => c.uuid)).toBe(false) // 6 cifras salen dentro de muchos folios fiscales
    expect(busqueda).toContainEqual({ folio: '001234' })
    expect(count.mock.calls[0][0].where).toEqual(where)
  })

  it('un folio fiscal pegado también encuentra su factura', async () => {
    await lista({ search: '3f2a9c10-aaaa' })
    expect(findMany.mock.calls[0][0].where.AND.at(-1).OR).toContainEqual({ uuid: { contains: '3f2a9c10-aaaa', mode: 'insensitive' } })
  })

  it('«F-12», «f12» y «A1-12» encuentran la factura con esa serie y ese folio', async () => {
    for (const [search, serie] of [
      ['F-12', 'F'],
      ['f12', 'f'],
      ['A1-12', 'A1'],
    ]) {
      findMany.mockClear()
      await lista({ search })
      expect(findMany.mock.calls[0][0].where.AND.at(-1).OR).toContainEqual({
        serie: { equals: serie, mode: 'insensitive' },
        folio: '12',
      })
    }
  })

  it('con el estatus «con error» no pisa su condición: las dos se cumplen', async () => {
    await lista({ search: 'ANA', status: 'STAMP_FAILED' })
    expect(findMany.mock.calls[0][0].where.AND).toHaveLength(2)
  })

  it('una búsqueda vacía no filtra', async () => {
    await lista({ search: '  # ' })
    expect(findMany.mock.calls[0][0].where.AND).toBeUndefined()
  })
})
