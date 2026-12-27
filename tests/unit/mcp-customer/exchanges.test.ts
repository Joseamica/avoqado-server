import { Prisma } from '@prisma/client'
import { z } from 'zod'
import { registerExchangeTools } from '@/mcp/tools/exchanges'
import type { McpScope } from '@/mcp/scope'
import { TOOL_EFFECTS } from '@/mcp/catalog'
import { DIRECTORY_TOOLS } from '@/mcp/directory/catalog'

const mockFind = jest.fn()
const mockCount = jest.fn()
const mockVenue = jest.fn()
const mockDetail = jest.fn()
const mockReview = jest.fn()
const mockDashboardDetail = jest.fn()
const mockUpdateSettings = jest.fn()
const mockOrders = jest.fn()
const mockStaff = jest.fn()
jest.mock('@/services/dashboard/exchange.dashboard.service', () => ({
  markExchangeReviewed: (...args: unknown[]) => mockReview(...args),
  getExchangeForDashboard: (...args: unknown[]) => mockDashboardDetail(...args),
}))
jest.mock('@/services/dashboard/venueSettings.dashboard.service', () => ({
  updateVenueSettings: (...args: unknown[]) => mockUpdateSettings(...args),
}))
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    exchange: {
      findFirst: (...args: unknown[]) => mockDetail(...args),
      findMany: (...args: unknown[]) => mockFind(...args),
      count: (...args: unknown[]) => mockCount(...args),
    },
    venue: { findUnique: (...args: unknown[]) => mockVenue(...args) },
    order: { findMany: (...args: unknown[]) => mockOrders(...args) },
    staff: { findMany: (...args: unknown[]) => mockStaff(...args) },
  },
}))
jest.mock('@/services/access/access.service', () => ({
  hasPermission: (access: { corePermissions: string[] }, permission: string) => access.corePermissions.includes(permission),
}))

const venueId = 'cm12345678901234567890123'
const otherVenueId = 'cm22345678901234567890123'
const scope: McpScope = {
  staffId: 'cm32345678901234567890123',
  activeOrg: 'cm42345678901234567890123',
  scopes: ['mcp:read'],
  allowedVenueIds: [venueId],
  perVenueAccess: new Map([[venueId, { corePermissions: ['payments:read'] } as never]]),
}

function tool(connection = scope, name = 'list_exchanges') {
  let schema: z.ZodObject<z.ZodRawShape>
  let handler: (args: any) => Promise<any>
  let description: string
  const server = {
    tool: (_name: string, toolDescription: string, shape: z.ZodRawShape, callback: typeof handler) => {
      if (_name !== name) return
      schema = z.object(shape)
      handler = callback
      description = toolDescription
    },
  } as never
  registerExchangeTools(server, connection)
  return {
    description: description!,
    call: async (input: Record<string, unknown> = {}) => JSON.parse((await handler(schema.parse({ venueId, ...input }))).content[0].text),
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  mockVenue.mockResolvedValue({ name: 'Tienda de prueba', timezone: 'America/Mexico_City' })
  mockFind.mockResolvedValue([])
  mockCount.mockResolvedValue(0)
  mockOrders.mockResolvedValue([])
  mockStaff.mockResolvedValue([])
})

describe('list_exchanges', () => {
  it.each([
    ['PENDING_PAYMENT', 30.25],
    ['CANCELLED', null],
    ['NEEDS_REVIEW', null],
    ['COMPLETED', null],
    ['COMPLETED_PENDING_CARD_REFUND', null],
  ])('filters %s and exposes an amount due only for pending payment', async (status, amountDue) => {
    mockCount.mockResolvedValue(1)
    mockFind.mockResolvedValue([
      {
        status,
        createdAt: new Date('2026-10-02T07:30:00Z'),
        returnedAmount: new Prisma.Decimal('120.25'),
        takenAmount: new Prisma.Decimal('150.50'),
        differenceAmount: new Prisma.Decimal('30.25'),
        settlementKind: 'COLLECT',
        settlementMethod: 'CARD_TERMINAL',
        chargePaymentId: null,
        reviewReason: null,
      },
    ])
    const output = await tool().call({ status })
    expect(mockFind.mock.calls[0][0].where.status).toBe(status)
    expect(mockCount.mock.calls[0][0].where).toEqual(mockFind.mock.calls[0][0].where)
    expect(output.cambios).toEqual([expect.objectContaining({ estado: status, porCobrar: amountDue })])
  })

  it.each([
    ['cm82345678901234567890123', 'LATE_CHARGE_AFTER_CANCEL'],
    [null, null],
    [undefined, undefined],
  ])('exposes the terminal charge %s and review reason %s, or null when absent', async (chargePaymentId, reviewReason) => {
    mockFind.mockResolvedValue([
      {
        status: 'NEEDS_REVIEW',
        createdAt: new Date('2026-10-02T07:30:00Z'),
        returnedAmount: new Prisma.Decimal('120.25'),
        takenAmount: new Prisma.Decimal('150.50'),
        differenceAmount: new Prisma.Decimal('30.25'),
        settlementKind: 'COLLECT',
        settlementMethod: 'CARD_TERMINAL',
        chargePaymentId,
        reviewReason,
      },
    ])
    const output = await tool().call()
    expect(mockFind.mock.calls[0][0].select).toMatchObject({ chargePaymentId: true, reviewReason: true })
    expect(output.cambios).toEqual([
      expect.objectContaining({ cobroDeLaTerminal: chargePaymentId ?? null, motivoDeRevision: reviewReason ?? null, porCobrar: null }),
    ])
  })

  it('describes cancellation, amount due, terminal charge and review reason without model, table or route names', () => {
    const { description } = tool()
    expect(description).toMatch(/CANCELLED\s*\(cancelado\)/)
    expect(description).toMatch(/por cobrar/i)
    expect(description).toMatch(/cobro de la terminal/i)
    expect(description).toMatch(/motivo de revisi[oó]n/i)
    expect(description).not.toMatch(/\bExchange\b|\bPayment\b|\bPrisma\b|\btabla\b|src\/|\/api\/|\/mcp\b/)
  })

  it('clamps limit 500 to 100, uses skip/take, and count uses the same where as findMany', async () => {
    await tool().call({ limit: 500, offset: 100 })
    expect(mockFind).toHaveBeenCalledWith(expect.objectContaining({ take: 100, skip: 100 }))
    expect(mockCount.mock.calls[0][0].where).toEqual(mockFind.mock.calls[0][0].where)
    expect(mockFind.mock.calls[0][0].where.venueId).toEqual({ in: [venueId] })
    expect(mockFind.mock.calls[0][0].orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])
  })

  it('filters by status NEEDS_REVIEW and by venue-local BUSINESS days (4:00 a. m. to 3:59:59.999 a. m., hz:117e7d39:D6)', async () => {
    await tool().call({ status: 'NEEDS_REVIEW', fromDate: '2026-10-01', toDate: '2026-10-02' })
    expect(mockFind.mock.calls[0][0].where).toEqual({
      venueId: { in: [venueId] },
      status: 'NEEDS_REVIEW',
      createdAt: { gte: new Date('2026-10-01T10:00:00.000Z'), lte: new Date('2026-10-03T09:59:59.999Z') },
    })
    expect(mockCount.mock.calls[0][0].where).toEqual(mockFind.mock.calls[0][0].where)
  })

  it('un cambio de la 1:30 a. m. del 6 cuenta en el día de negocio del 5 (y el MCP siempre usa el día de negocio)', async () => {
    await tool().call({ fromDate: '2026-12-05', toDate: '2026-12-05' })
    const { gte, lte } = mockFind.mock.calls[0][0].where.createdAt
    const laUnaYMedia = new Date('2026-12-06T07:30:00.000Z') // 1:30 a. m. del 6 en CDMX
    expect(gte.toISOString()).toBe('2026-12-05T10:00:00.000Z')
    expect(laUnaYMedia >= gte && laUnaYMedia <= lte).toBe(true)
  })

  it('returns total, hayMas and siguienteOffset, with money in pesos', async () => {
    mockCount.mockResolvedValue(4)
    mockFind.mockResolvedValue([
      {
        id: 'cm52345678901234567890123',
        status: 'COMPLETED',
        createdAt: new Date('2026-10-02T07:30:00.000Z'),
        originalOrderId: 'cm62345678901234567890123',
        newOrderId: 'cm72345678901234567890123',
        returnedAmount: new Prisma.Decimal('150.50'),
        takenAmount: new Prisma.Decimal('120.25'),
        differenceAmount: new Prisma.Decimal('-30.25'),
        settlementKind: 'PAYOUT',
        settlementMethod: 'CASH',
        staffId: scope.staffId,
      },
    ])
    const output = await tool().call({ limit: 1, offset: 1, fromDate: '2026-10-01', toDate: '2026-10-02' })
    expect(output).toEqual({
      sucursal: 'Tienda de prueba',
      zonaHoraria: 'America/Mexico_City',
      desde: '2026-10-01T04:00:00.000-06:00', // el día de negocio del 1 empieza a las 4:00…
      hasta: '2026-10-03T03:59:59.999-06:00', // …y el del 2 termina a las 3:59:59.999 del 3
      total: 4,
      cuantos: 1,
      hayMas: true,
      siguienteOffset: 2,
      cambios: [
        {
          id: 'cm52345678901234567890123',
          estado: 'COMPLETED',
          fecha: '2026-10-02T01:30:00.000-06:00',
          ventaOriginal: 'cm62345678901234567890123',
          ventaNueva: 'cm72345678901234567890123',
          ventaOriginalFolio: null,
          ventaNuevaFolio: null,
          regresa: 150.5,
          seLleva: 120.25,
          diferencia: -30.25,
          porCobrar: null,
          cobroDeLaTerminal: null,
          motivoDeRevision: null,
          revisado: null,
          liquidacion: { tipo: 'PAYOUT', medio: 'CASH' },
          hizo: scope.staffId,
        },
      ],
    })
  })

  it('defaults to 25 rows and the last seven venue-local days without a status filter', async () => {
    jest.useFakeTimers().setSystemTime(new Date('2026-10-24T02:00:00.000Z'))
    try {
      await tool().call()
      expect(mockFind).toHaveBeenCalledWith(
        expect.objectContaining({
          take: 25,
          skip: 0,
          where: {
            venueId: { in: [venueId] },
            createdAt: { gte: new Date('2026-10-16T10:00:00.000Z'), lte: new Date('2026-10-24T09:59:59.999Z') },
          },
        }),
      )
    } finally {
      jest.useRealTimers()
    }
  })

  it.each([0, 8])('returns no next page for an empty result at offset %i', async offset => {
    expect(await tool().call({ offset })).toMatchObject({ total: 0, cuantos: 0, hayMas: false, siguienteOffset: null, cambios: [] })
  })

  it('returns null for siguienteOffset on the last non-empty page and preserves an even settlement', async () => {
    mockCount.mockResolvedValue(2)
    mockFind.mockResolvedValue([
      {
        createdAt: new Date('2026-10-02T07:30:00Z'),
        returnedAmount: new Prisma.Decimal(10),
        takenAmount: new Prisma.Decimal(10),
        differenceAmount: new Prisma.Decimal(0),
        settlementKind: 'EVEN',
        settlementMethod: null,
      },
    ])
    expect(await tool().call({ offset: 1 })).toMatchObject({
      total: 2,
      cuantos: 1,
      hayMas: false,
      siguienteOffset: null,
      cambios: [{ regresa: 10, seLleva: 10, diferencia: 0, liquidacion: { tipo: 'EVEN', medio: null } }],
    })
  })

  it('requires payments:read through the guard before any database read', async () => {
    const denied = { ...scope, perVenueAccess: new Map([[venueId, { corePermissions: ['orders:read'] } as never]]) }
    await expect(tool(denied).call()).rejects.toThrow('payments:read')
    expect(mockVenue).not.toHaveBeenCalled()
    expect(mockFind).not.toHaveBeenCalled()
    expect(mockCount).not.toHaveBeenCalled()
  })

  it('rejects an out-of-scope venue before any database read', async () => {
    await expect(tool().call({ venueId: otherVenueId })).rejects.toThrow('not in your scope')
    expect(mockVenue).not.toHaveBeenCalled()
    expect(mockFind).not.toHaveBeenCalled()
    expect(mockCount).not.toHaveBeenCalled()
  })

  it('rejects a connection without mcp:read', async () => {
    await expect(tool({ ...scope, scopes: [] }).call()).rejects.toThrow('mcp:read')
    expect(mockVenue).not.toHaveBeenCalled()
  })

  it('rejects a missing venue instead of returning a misleading empty report', async () => {
    mockVenue.mockResolvedValue(null)
    await expect(tool().call()).rejects.toThrow('No se encontró la sucursal')
    expect(mockFind).not.toHaveBeenCalled()
    expect(mockCount).not.toHaveBeenCalled()
  })

  it('rejects a reversed date range before querying exchanges', async () => {
    await expect(tool().call({ fromDate: '2026-10-02', toDate: '2026-10-01' })).rejects.toThrow('fecha inicial')
    expect(mockFind).not.toHaveBeenCalled()
    expect(mockCount).not.toHaveBeenCalled()
  })

  it('propagates query errors instead of presenting zero exchanges', async () => {
    mockFind.mockRejectedValueOnce(new Error('query failed'))
    await expect(tool().call()).rejects.toThrow('query failed')
  })

  it.each([{ limit: 0 }, { limit: -1 }, { offset: -1 }, { offset: 0.5 }, { status: 'INVALID' }, { fromDate: '2026-02-30' }])(
    'rejects invalid input %j before querying exchanges',
    async input => {
      await expect(tool().call(input)).rejects.toThrow()
      expect(mockFind).not.toHaveBeenCalled()
      expect(mockCount).not.toHaveBeenCalled()
    },
  )

  it('classifies the tool as read-only and keeps it out of the certified catalog', () => {
    expect(TOOL_EFFECTS.list_exchanges).toBe('read')
    expect(DIRECTORY_TOOLS.has('list_exchanges')).toBe(false)
  })
})

describe('exchange review MCP', () => {
  const exchangeId = 'cm52345678901234567890123'
  const writer = {
    ...scope,
    scopes: ['mcp:read', 'mcp:write'],
    perVenueAccess: new Map([[venueId, { corePermissions: ['payments:read', 'payments:refund'] } as never]]),
  }
  const input = { exchangeId, note: 'Reviewed with the manager' }
  beforeEach(() => {
    mockDashboardDetail.mockResolvedValue({
      id: exchangeId,
      venueId,
      originalOrderNumber: 'V-101',
      newOrderNumber: 'V-102',
      staffName: 'Ana López',
      status: 'NEEDS_REVIEW',
      reviewReason: 'CHARGE_AMOUNT_MISMATCH',
      reviewedAt: null,
    })
    mockReview.mockResolvedValue({
      id: exchangeId,
      reviewedAt: new Date('2026-10-26T18:00:00Z'),
      reviewedById: scope.staffId,
      reviewNote: input.note,
    })
  })

  it('filters pending reviews without an implicit date cutoff and projects local review details', async () => {
    mockFind.mockResolvedValue([
      {
        status: 'NEEDS_REVIEW',
        createdAt: new Date('2026-10-01T06:00:00Z'),
        reviewedAt: new Date('2026-10-26T18:00:00Z'),
        reviewedById: scope.staffId,
        reviewNote: input.note,
      },
    ])
    const result = await tool().call({ porRevisar: true })
    expect(mockFind.mock.calls[0][0].where).toEqual({ venueId: { in: [venueId] }, status: 'NEEDS_REVIEW', reviewedAt: null })
    expect(mockCount.mock.calls[0][0].where).toEqual(mockFind.mock.calls[0][0].where)
    expect(result.cambios[0].revisado).toEqual({ fecha: '2026-10-26T12:00:00.000-06:00', quien: scope.staffId, nota: input.note })
  })

  // The signed preview gate lives in the catalog: exchanges.twoStep.test.ts drives it end to end.
  it('previews without writing and confirms the same exchange and note through the shared service', async () => {
    const review = tool(writer, 'review_exchange')
    const preview = await review.call(input)
    expect(preview).toMatchObject({
      ok: false,
      requiresConfirmation: true,
      preview: { nota: input.note, ventaOriginal: 'V-101', ventaNueva: 'V-102', loHizo: 'Ana López' },
      message: expect.stringContaining('la venta V-101 por la V-102, que hizo Ana López'),
    })
    expect(mockReview).not.toHaveBeenCalled()
    expect(await review.call({ ...input, confirm: true })).toMatchObject({ ok: true })
    expect(mockReview).toHaveBeenCalledWith(
      expect.objectContaining({ venueId, exchangeId, staffId: scope.staffId, note: input.note, source: 'MCP' }),
    )
  })

  it('requires write scope, refund permission and tenant scope for previews and confirmations', async () => {
    for (const connection of [scope, { ...writer, scopes: undefined }, { ...writer, perVenueAccess: scope.perVenueAccess }]) {
      await expect(tool(connection, 'review_exchange').call(input)).rejects.toThrow()
    }
    await expect(tool(writer, 'review_exchange').call({ ...input, venueId: otherVenueId })).rejects.toThrow('not in your scope')
    expect(mockDashboardDetail).not.toHaveBeenCalled()
    expect(mockReview).not.toHaveBeenCalled()
  })

  it('permits review with refund permission alone and rejects invalid notes before any read', async () => {
    const reviewer = {
      ...writer,
      scopes: ['mcp:write'],
      perVenueAccess: new Map([[venueId, { corePermissions: ['payments:refund'] } as never]]),
    }
    const review = tool(reviewer, 'review_exchange')
    for (const note of [undefined, '', 'ab', '   ', 'x'.repeat(501)]) await expect(review.call({ ...input, note })).rejects.toThrow(/nota/i)
    expect(mockDashboardDetail).not.toHaveBeenCalled()
    expect(await review.call({ ...input, confirm: true })).toMatchObject({ ok: true, revisado: { fecha: '2026-10-26T12:00:00.000-06:00' } })
  })

  it.each([
    [{ status: 'COMPLETED', reviewedAt: null }, 'EXCHANGE_NOT_IN_REVIEW'],
    [{ status: 'NEEDS_REVIEW', reviewedAt: new Date() }, 'EXCHANGE_ALREADY_REVIEWED'],
  ])('does not offer an inapplicable preview for %j', async (fields, code) => {
    mockDashboardDetail.mockResolvedValue({ id: exchangeId, ...fields })
    await expect(tool(writer, 'review_exchange').call(input)).rejects.toMatchObject({ statusCode: 409, code })
    expect(mockReview).not.toHaveBeenCalled()
  })

  it('returns 404 for another venue and propagates shared-service conflicts', async () => {
    const review = tool(writer, 'review_exchange')
    mockDashboardDetail.mockRejectedValueOnce(Object.assign(new Error('No se encontró el cambio'), { statusCode: 404 }))
    await expect(review.call(input)).rejects.toMatchObject({ statusCode: 404 })
    mockReview.mockRejectedValueOnce(
      Object.assign(new Error('Este cambio ya fue revisado'), { statusCode: 409, code: 'EXCHANGE_ALREADY_REVIEWED' }),
    )
    await expect(review.call({ ...input, confirm: true })).rejects.toMatchObject({ code: 'EXCHANGE_ALREADY_REVIEWED' })
  })

  it('classifies the write and excludes it from the certified catalog without internal descriptions', () => {
    expect(TOOL_EFFECTS.review_exchange).toBe('write')
    expect(DIRECTORY_TOOLS.has('review_exchange')).toBe(false)
    expect(tool(writer, 'review_exchange').description).not.toMatch(/\bExchange\b|\bPayment\b|\bPrisma\b|\btabla\b|src\/|\/api\/|\/mcp\b/)
  })
})

describe('dashboard exchange MCP additions', () => {
  const settingsReader = { ...scope, perVenueAccess: new Map([[venueId, { corePermissions: ['venues:read'] } as never]]) }
  it.each([
    ['RESTAURANT', null, false],
    ['CLOTHING', null, true],
    ['CLOTHING', false, false],
    ['RESTAURANT', true, true],
  ])('reads stored and effective settings for %s/%s', async (type, stored, effective) => {
    mockVenue.mockResolvedValue({ type, settings: { exchangesEnabled: stored } })
    expect(await tool(settingsReader, 'get_exchanges_setting').call()).toEqual({
      prendido: effective,
      guardado: stored,
      porGiro: type === 'CLOTHING',
    })
  })
  it('requires the exact read permission and tenant before looking up settings', async () => {
    await expect(tool(scope, 'get_exchanges_setting').call()).rejects.toThrow('venues:read')
    await expect(tool(settingsReader, 'get_exchanges_setting').call({ venueId: otherVenueId })).rejects.toThrow('not in your scope')
    expect(mockVenue).not.toHaveBeenCalled()
  })
  it('projects the shared detail in pesos and retains requested versus applied', async () => {
    mockDashboardDetail.mockResolvedValue({
      id: 'exchange',
      createdAt: new Date('2026-10-26T18:00:00Z'),
      status: 'NEEDS_REVIEW',
      applied: false,
      returnedCents: 15050,
      takenCents: 25050,
      differenceCents: 10000,
      returned: [{ productName: 'Saved return', valueCents: 15050, pieceValuesCents: [15050], restock: true }],
      taken: [
        {
          productName: 'Saved replacement',
          listCents: 30000,
          priceCents: 25050,
          pieces: [{ priceCents: 25050, inheritedFromOrderItemId: null }],
        },
      ],
      settlement: { kind: 'COLLECT', method: 'CARD_TERMINAL', amountCents: 10000 },
      expectedChargeCents: 10000,
      chargedCents: 20000,
      chargePaymentCount: 2,
      paymentIds: ['p1', 'p2'],
      chargePaymentId: 'p1',
      reviewedAt: null,
    })
    const result = await tool(scope, 'get_exchange').call({ exchangeId: 'exchange' })
    expect(result).toMatchObject({
      aplicado: false,
      regresa: 150.5,
      seLleva: 250.5,
      diferencia: 100,
      esperado: 100,
      cobrado: 200,
      cantidadDeCobros: 2,
      cobros: ['p1', 'p2'],
      cobroDeLaTerminal: 'p1',
      devueltos: [{ valor: 150.5, valoresPorPieza: [150.5], restock: true }],
      llevados: [{ precioLista: 300, precio: 250.5, piezas: [{ precio: 250.5 }] }],
      liquidacion: { importe: 100 },
    })
    expect(JSON.stringify(result)).not.toMatch(/Cents/)
    expect(mockDashboardDetail).toHaveBeenCalledWith({ venueId, exchangeId: 'exchange' })
  })
  it('S9 I1: muestra el saldo a favor abonado en pesos (y null cuando no hubo)', async () => {
    const base = {
      id: 'exchange',
      createdAt: new Date('2026-10-26T18:00:00Z'),
      status: 'COMPLETED',
      applied: true,
      returnedCents: 30000,
      takenCents: 10000,
      differenceCents: -20000,
      returned: [],
      taken: [],
      paymentIds: [],
      reviewedAt: null,
    }
    mockDashboardDetail.mockResolvedValueOnce({
      ...base,
      settlement: {
        kind: 'REFUND',
        method: 'STORE_CREDIT',
        amountCents: 20000,
        storeCredit: {
          customerId: 'c1',
          customerName: 'Ana',
          amountCents: 20000,
          newBalanceCents: 35050,
          phoneLast4: '1111',
          phoneMismatch: true,
        },
      },
    })
    const r = await tool(scope, 'get_exchange').call({ exchangeId: 'exchange' })
    expect(r.liquidacion.saldoAFavor).toEqual({
      clienteId: 'c1',
      cliente: 'Ana',
      abonado: 200,
      saldoNuevo: 350.5,
      telefonoUltimos4: '1111',
      telefonoNoCoincide: true,
    })
    mockDashboardDetail.mockResolvedValueOnce({ ...base, settlement: { kind: 'REFUND', method: 'CASH', amountCents: 20000 } })
    expect((await tool(scope, 'get_exchange').call({ exchangeId: 'exchange' })).liquidacion.saldoAFavor).toBeNull()
  })
  it('hz:7f369ac9:D4: la diferencia cobrada con un tipo de pago del negocio trae su nombre; si no consta, null', async () => {
    const base = {
      id: 'exchange',
      createdAt: new Date('2026-10-26T18:00:00Z'),
      status: 'COMPLETED',
      applied: true,
      returnedCents: 10000,
      takenCents: 15000,
      differenceCents: 5000,
      returned: [],
      taken: [],
      paymentIds: [],
      reviewedAt: null,
    }
    mockDashboardDetail.mockResolvedValueOnce({
      ...base,
      settlement: { kind: 'COLLECT', method: 'TENDER', amountCents: 5000, tenderLabel: 'Transferencia' },
    })
    expect((await tool(scope, 'get_exchange').call({ exchangeId: 'exchange' })).liquidacion).toMatchObject({
      medio: 'TENDER',
      tipoDePago: 'Transferencia',
    })
    mockDashboardDetail.mockResolvedValueOnce({ ...base, settlement: { kind: 'COLLECT', method: 'TENDER', amountCents: 5000 } })
    expect((await tool(scope, 'get_exchange').call({ exchangeId: 'exchange' })).liquidacion.tipoDePago).toBeNull()
  })
  it('requires payment read permission and propagates detail 404', async () => {
    await expect(tool(settingsReader, 'get_exchange').call({ exchangeId: 'exchange' })).rejects.toThrow('payments:read')
    expect(mockDashboardDetail).not.toHaveBeenCalled()
    mockDashboardDetail.mockRejectedValueOnce(Object.assign(new Error('No se encontró el cambio'), { statusCode: 404 }))
    await expect(tool(scope, 'get_exchange').call({ exchangeId: 'exchange' })).rejects.toMatchObject({ statusCode: 404 })
  })
  it('lists saved order folios and filters by original sale', async () => {
    const originalOrderId = 'cm62345678901234567890123'
    const newOrderId = 'cm72345678901234567890123'
    mockFind.mockResolvedValue([
      { originalOrderId, newOrderId, createdAt: new Date(), status: 'COMPLETED', returnedAmount: 0, takenAmount: 0, differenceAmount: 0 },
    ])
    mockOrders.mockResolvedValue([
      { id: originalOrderId, orderNumber: 'ORD-1' },
      { id: newOrderId, orderNumber: 'ORD-2' },
    ])
    expect((await tool().call({ originalOrderId })).cambios[0]).toMatchObject({ ventaOriginalFolio: 'ORD-1', ventaNuevaFolio: 'ORD-2' })
    expect(mockFind.mock.calls[0][0].where.originalOrderId).toBe(originalOrderId)
    expect(mockOrders).toHaveBeenCalledWith(
      expect.objectContaining({ take: 2, where: expect.objectContaining({ venueId: { in: [venueId] } }) }),
    )
  })
  it.each(['get_exchange', 'get_exchanges_setting', 'set_exchanges_setting'])('classifies %s only in the free catalog', name => {
    expect(TOOL_EFFECTS[name]).toBe(name.startsWith('set_') ? 'write' : 'read')
    expect(DIRECTORY_TOOLS.has(name)).toBe(false)
  })
  it('requires write scope and venues:update before previewing or saving', async () => {
    for (const confirm of [false, true]) {
      for (const connection of [scope, { ...scope, scopes: ['mcp:write'] }])
        await expect(tool(connection, 'set_exchanges_setting').call({ exchangesEnabled: false, confirm })).rejects.toThrow()
    }
    expect(mockVenue).not.toHaveBeenCalled()
    expect(mockUpdateSettings).not.toHaveBeenCalled()
  })
})
