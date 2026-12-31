/**
 * Unit tests (mock-first) del motor de POSTEO AUTOMÁTICO de pólizas (slice 2).
 * Lock contable: cada póliza generada CUADRA (Σdebe==Σhaber), las cuentas correctas, idempotencia
 * (no re-postea), enrutado venta vs devolución por signo/type, reglas de exclusión, y falta-de-mapeo.
 */
import { PaymentMethod, PaymentType, OrderStatus, Prisma } from '@prisma/client'

jest.mock('../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venue: { findUnique: jest.fn() },
    payment: { findMany: jest.fn() },
    fiscalEmisor: { findFirst: jest.fn() },
    // hz:42319dbd:D4: ¿la venta de esta devolución ya está en el libro? (de fábrica, no).
    journalEntry: { findMany: jest.fn(), count: jest.fn(async () => 0) },
    // Plan 4: aviso temprano de la pausa por IVA mixto (lectura sin candado de la marca).
    organization: { findUnique: jest.fn() },
    // D15: pólizas de pedidos cancelados por anular (de fábrica, ninguna).
    $queryRaw: jest.fn(async () => []),
  },
}))
jest.mock('../../../src/services/fiscal/chartOfAccounts.service', () => ({ resolveScopeOrNull: jest.fn() }))
jest.mock('../../../src/services/fiscal/accountMapping.service', () => ({ getMappings: jest.fn() }))
jest.mock('../../../src/services/fiscal/journalEntry.service', () => ({ postJournalEntry: jest.fn() }))
jest.mock('../../../src/services/fiscal/cogs.service', () => ({ generateCogsPolicyForVenue: jest.fn() }))
// D14: el candado del mes (sin respuesta = mes abierto, como hoy en todos los casos de abajo).
jest.mock('../../../src/services/fiscal/accountingPeriodLock.service', () => ({ isPeriodLocked: jest.fn() }))
jest.mock('date-fns-tz', () => ({ ...jest.requireActual('date-fns-tz'), formatInTimeZone: () => '2026-06-15' }))

import prisma from '../../../src/utils/prismaClient'
import logger from '../../../src/config/logger'
import { resolveScopeOrNull } from '../../../src/services/fiscal/chartOfAccounts.service'
import { getMappings } from '../../../src/services/fiscal/accountMapping.service'
import { postJournalEntry } from '../../../src/services/fiscal/journalEntry.service'
import { generateCogsPolicyForVenue } from '../../../src/services/fiscal/cogs.service'
import { isPeriodLocked } from '../../../src/services/fiscal/accountingPeriodLock.service'
import { BadRequestError } from '../../../src/errors/AppError'
import {
  buildRefundLines,
  buildSaleLines,
  generatePoliciesForVenue,
  grossByRateForOrder,
} from '../../../src/services/fiscal/autoPosting.service'

const p = prisma as unknown as {
  venue: { findUnique: jest.Mock }
  payment: { findMany: jest.Mock }
  fiscalEmisor: { findFirst: jest.Mock }
  journalEntry: { findMany: jest.Mock; count: jest.Mock }
  organization: { findUnique: jest.Mock }
  $queryRaw: jest.Mock
}
const mockScope = resolveScopeOrNull as jest.Mock
const mockMappings = getMappings as jest.Mock
const mockPost = postJournalEntry as jest.Mock
const mockCogs = generateCogsPolicyForVenue as jest.Mock

const REQUIRED = ['SALES_REVENUE', 'SALES_RETURN', 'IVA_OUTPUT', 'CASH_RECEIPT', 'BANK_RECEIPT', 'TIPS_PAYABLE', 'PROCESSOR_FEE']
// account.id = `acc:${movementType}` para poder afirmar qué cuenta tocó cada línea.
const fullMappings = (omit: string[] = []) => ({
  needsFiscalSetup: false,
  catalogSeeded: true,
  organizationId: 'o1',
  rfc: 'RFC',
  mappings: REQUIRED.map(mt => ({ movementType: mt, account: omit.includes(mt) ? null : { id: `acc:${mt}`, code: mt } })),
})
const pay = (o: Partial<Record<string, unknown>>) => ({
  id: 'pay1',
  amount: 0,
  tipAmount: 0,
  feeAmount: 0,
  method: PaymentMethod.CREDIT_CARD,
  type: PaymentType.REGULAR,
  createdAt: new Date('2026-06-15T18:00:00Z'),
  order: { status: OrderStatus.COMPLETED, orderNumber: '123' },
  ...o,
})

beforeEach(() => {
  jest.clearAllMocks()
  p.payment.findMany.mockReset()
  mockScope.mockResolvedValue({ organizationId: 'o1', rfc: 'RFC', venueType: 'X' })
  mockMappings.mockResolvedValue(fullMappings())
  p.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
  // Default en tests: venue OPTA por incluir el efectivo en los libros (para que las ventas en efectivo
  // sí posteen). El default real es false — su exclusión se cubre en un test dedicado abajo.
  p.fiscalEmisor.findFirst.mockResolvedValue({ includeCashInAccounting: true })
  p.journalEntry.findMany.mockResolvedValue([]) // nada posteado aún
  p.organization.findUnique.mockResolvedValue({ ivaMixtoAlgunaVez: false })
  p.$queryRaw.mockReset().mockResolvedValue([]) // D15: ninguna póliza de pedido cancelado por anular
  mockPost.mockReset().mockResolvedValue({ id: 'je1' }) // reset: un `…Once` sin consumir no se cuela a la prueba siguiente
  mockCogs.mockReset().mockResolvedValue({ cogsCents: 0, posted: false }) // costo de ventas: nada que traspasar
})

/** Última póliza enviada a postJournalEntry. */
const lastEntry = () => mockPost.mock.calls[mockPost.mock.calls.length - 1][1]
const sum = (lines: { debitCents: number; creditCents: number }[], k: 'debitCents' | 'creditCents') => lines.reduce((s, l) => s + l[k], 0)
const acctOf = (lines: { ledgerAccountId: string; debitCents: number; creditCents: number }[], id: string) =>
  lines.find(l => l.ledgerAccountId === id)

describe('generatePoliciesForVenue: validación del periodo', () => {
  it.each(['2026-00', '2026-13'])('rechaza %s con 400 sin leer cobros ni postear', async period => {
    const attempt = generatePoliciesForVenue('v1', { period })
    await expect(attempt).rejects.toBeInstanceOf(BadRequestError)
    await expect(attempt).rejects.toMatchObject({ statusCode: 400, isOperational: true })
    expect(p.payment.findMany).not.toHaveBeenCalled()
    expect(mockPost).not.toHaveBeenCalled()
  })

  it.each(['2026-01', '2026-12'])('conserva la generación de un periodo válido: %s', async period => {
    p.payment.findMany.mockResolvedValue([])
    await expect(generatePoliciesForVenue('v1', { period })).resolves.toMatchObject({ period, candidates: 0, posted: 0 })
    expect(p.payment.findMany).toHaveBeenCalledTimes(1)
  })
})

describe('generatePoliciesForVenue: mes cerrado (hz:7dc9092c:D14)', () => {
  const mockLocked = isPeriodLocked as jest.Mock

  it('🔴 un mes cerrado lo dice claro, sin leer cobros ni postear (antes: «Sin pólizas nuevas — ya estaban generadas»)', async () => {
    mockLocked.mockResolvedValue(true)
    const attempt = generatePoliciesForVenue('v1', { period: '2026-11' })
    await expect(attempt).rejects.toBeInstanceOf(BadRequestError)
    await expect(attempt).rejects.toThrow('El periodo 2026-11 está cerrado. Reábrelo desde «Cierre de periodo» para generar sus pólizas.')
    await expect(attempt).rejects.toMatchObject({ code: 'CONTABILIDAD_PERIODO_CERRADO' })
    expect(mockLocked).toHaveBeenCalledWith('o1', 'RFC', '2026-11')
    expect(p.payment.findMany).not.toHaveBeenCalled()
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('🔴 cerrado Y con cuentas sin asignar: dice primero que está cerrado (Codex r1 #2)', async () => {
    mockLocked.mockResolvedValue(true)
    mockMappings.mockResolvedValue(fullMappings(['IVA_OUTPUT']))
    await expect(generatePoliciesForVenue('v1', { period: '2026-11' })).rejects.toMatchObject({ code: 'CONTABILIDAD_PERIODO_CERRADO' })
  })

  it('🔴 zona guardada inválida («GMT-6»): genera el mes con el rango de Ciudad de México, sin fechas inválidas (Codex r1 #1)', async () => {
    mockLocked.mockResolvedValue(false)
    p.venue.findUnique.mockResolvedValue({ timezone: 'GMT-6' })
    p.payment.findMany.mockResolvedValue([])
    await generatePoliciesForVenue('v1', { period: '2026-11' })
    const { gte, lte } = p.payment.findMany.mock.calls[0][0].where.createdAt
    expect(gte.toISOString()).toBe('2026-11-01T06:00:00.000Z')
    expect(lte.toISOString()).toBe('2026-12-01T05:59:59.999Z')
  })

  it('control · un mes abierto genera como siempre', async () => {
    mockLocked.mockResolvedValue(false)
    p.payment.findMany.mockResolvedValue([pay({ amount: 116 })])
    await expect(generatePoliciesForVenue('v1', { period: '2026-11' })).resolves.toMatchObject({ period: '2026-11', posted: 1 })
    expect(mockPost).toHaveBeenCalledTimes(1)
  })

  // hz:fadcb147:D30 — un mes en que sólo regresó mercancía de meses anteriores registra un ajuste a la baja; la respuesta (y
  // la del MCP generate_journal_entries) lo dice con su signo, no «$0».
  it('🔴 un mes con sólo regresos: el costo de ventas sale negativo en la respuesta, como el ajuste que se registró', async () => {
    mockLocked.mockResolvedValue(false)
    p.payment.findMany.mockResolvedValue([])
    mockCogs.mockResolvedValue({ posted: true, cogsCents: -4000 })
    await expect(generatePoliciesForVenue('v1', { period: '2026-11' })).resolves.toMatchObject({ posted: 1, cogsCents: -4000 })
  })

  it('control · sin periodo (todos los meses, alta de demos) no consulta el candado', async () => {
    p.payment.findMany.mockResolvedValue([])
    await generatePoliciesForVenue('v1')
    expect(mockLocked).not.toHaveBeenCalled()
  })
})

describe('IVA por cobro: importes persistidos, B2, cargos y sellos', () => {
  const item = (id: string, total: number, rate = 0.16, extra = {}) => ({
    id,
    quantity: 1,
    unitPrice: new Prisma.Decimal(total),
    total: new Prisma.Decimal(total),
    discountAmount: new Prisma.Decimal(0),
    ivaTratamiento: null,
    product: { taxRate: new Prisma.Decimal(rate), ivaTratamiento: rate === 0 ? ('EXENTO' as const) : ('IVA_16' as const) },
    ...extra,
  })
  const order = (items: ReturnType<typeof item>[], extra = {}) => ({
    status: OrderStatus.COMPLETED,
    orderNumber: 'iva',
    items,
    discountAmount: new Prisma.Decimal(0),
    orderDiscounts: [],
    serviceCharges: [],
    ...extra,
  })
  const payment = (amount: number, o: ReturnType<typeof order>) =>
    ({
      ...pay({}),
      amount: new Prisma.Decimal(amount),
      tipAmount: new Prisma.Decimal(0),
      feeAmount: new Prisma.Decimal(0),
      merchantAccount: null,
      ecommerceMerchant: null,
      order: o,
    }) as unknown as Parameters<typeof buildSaleLines>[0]
  const split = (amount: number, o: ReturnType<typeof order>) => {
    const { lines } = buildSaleLines(payment(amount, o), m => m)!
    expect(sum(lines, 'debitCents')).toBe(sum(lines, 'creditCents'))
    return { base: acctOf(lines, 'SALES_REVENUE')?.creditCents ?? 0, iva: acctOf(lines, 'IVA_OUTPUT')?.creditCents ?? 0 }
  }
  const directed = (id: string, cents: number, espejo = false) => ({
    amount: new Prisma.Decimal(cents / 100),
    reparto: { v: 1, alcance: 'DIRIGIDO', conPromociones: null, espejo, renglones: { [id]: cents } },
  })

  it('cortesía móvil con extra: total cero nunca deja un peso negativo en la mezcla', () => {
    const items = [
      item('a', 0, 0.16, { unitPrice: new Prisma.Decimal(116), discountAmount: new Prisma.Decimal(174), isCortesia: true }),
      item('b', 100, 0),
    ]
    expect(grossByRateForOrder(items)).toEqual([{ rate: 0, grossCents: 10000 }])
    expect(split(100, order(items))).toEqual({ base: 10000, iva: 0 })
    // Con otro artículo de la misma tasa, el peso negativo anterior diluía el IVA de la venta viva.
    expect(split(216, order([...items, item('c', 116)]))).toEqual({ base: 20000, iva: 1600 })
  })

  it('B2: descuento de $50 sólo al exento conserva los $16 de IVA', () => {
    expect(
      split(
        166,
        order([item('a', 116), item('b', 100, 0)], {
          discountAmount: new Prisma.Decimal(50),
          orderDiscounts: [directed('b', 5000)],
        }),
      ),
    ).toEqual({ base: 15000, iva: 1600 })
  })

  it('total persistido 232 prevalece sobre unitPrice 116, también con otra tasa', () => {
    const a = item('a', 232, 0.16, { unitPrice: new Prisma.Decimal(116) })
    expect(grossByRateForOrder([a])).toEqual([{ rate: 0.16, grossCents: 23200 }])
    expect(split(332, order([a, item('b', 100, 0)]))).toEqual({ base: 30000, iva: 3200 })
  })

  it('cargo no gravable de $11.60: base $111.60 e IVA $16', () => {
    expect(split(127.6, order([item('a', 116)], { serviceCharges: [{ amount: new Prisma.Decimal(11.6), taxable: false }] }))).toEqual({
      base: 11160,
      iva: 1600,
    })
  })

  it.each([false, true])('mercancía toda regalada: cargo gravable al 16 %, orden invertido=%s', reverse => {
    const items = [
      item('a', 0, 0, { unitPrice: new Prisma.Decimal(100), discountAmount: new Prisma.Decimal(150), isCortesia: true }),
      item('b', 0, 0.16, { unitPrice: new Prisma.Decimal(116), discountAmount: new Prisma.Decimal(174), isCortesia: true }),
    ]
    if (reverse) items.reverse()
    expect(split(11.6, order(items, { serviceCharges: [{ amount: new Prisma.Decimal(11.6), taxable: true }] }))).toEqual({
      base: 1000,
      iva: 160,
    })
  })

  it('🔴 hz:28d26371:D1 · cargo gravable con mezcla: va al 16 % como en la factura, y su devolución total lo revierte exacto', () => {
    const o = order([item('a', 116), item('b', 100, 0)], { serviceCharges: [{ amount: new Prisma.Decimal(23.2), taxable: true }] })
    expect(split(239.2, o)).toEqual({ base: 22000, iva: 1920 })
    const { lines } = buildRefundLines(payment(-239.2, o), m => m)!
    expect(acctOf(lines, 'IVA_OUTPUT')?.debitCents).toBe(1920)
  })

  it('el sello del renglón prevalece sobre la tasa viva del producto', () => {
    expect(split(116, order([item('a', 116, 0, { ivaTratamiento: 'IVA_16' })]))).toEqual({ base: 10000, iva: 1600 })
  })

  it('promoción: total ya neto, no restar otra vez su descuento informativo', () => {
    expect(
      split(
        216,
        order([
          item('a', 116, 0.16, { unitPrice: new Prisma.Decimal(174), discountAmount: new Prisma.Decimal(58), orderPromotionId: 'promo' }),
          item('b', 100, 0),
        ]),
      ),
    ).toEqual({ base: 20000, iva: 1600 })
  })

  it('B2 espejo: no vuelve a restar el descuento propio del artículo', () => {
    expect(
      split(
        158,
        order([item('a', 116, 0.16, { discountAmount: new Prisma.Decimal(58) }), item('b', 100, 0)], {
          discountAmount: new Prisma.Decimal(58),
          orderDiscounts: [directed('a', 5800, true)],
        }),
      ),
    ).toEqual({ base: 15000, iva: 800 })
  })

  it('lecturas fiscales incluyen los datos canónicos y desempates estables', async () => {
    p.payment.findMany.mockResolvedValue([])
    await generatePoliciesForVenue('v1')
    const query = p.payment.findMany.mock.calls[0][0]
    expect(query.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }])
    expect(query.select.order.select.items).toMatchObject({
      orderBy: { id: 'asc' },
      select: {
        id: true,
        total: true,
        isCortesia: true,
        orderPromotionId: true,
        ivaTratamiento: true,
        product: { select: { ivaTratamiento: true } },
      },
    })
    expect(query.select.order.select.orderDiscounts).toMatchObject({ orderBy: { id: 'asc' }, select: { amount: true, reparto: true } })
    expect(query.select.order.select.serviceCharges).toMatchObject({ orderBy: { id: 'asc' }, select: { amount: true, taxable: true } })
  })

  it('el concepto dice la forma de pago en español, nunca su código (hz:f2a5395e:D1)', async () => {
    p.payment.findMany.mockResolvedValue([
      pay({ id: 'p1', amount: 116, method: PaymentMethod.CREDIT_CARD }),
      pay({ id: 'p2', amount: 116, method: PaymentMethod.CASH }),
    ])
    await generatePoliciesForVenue('v1')
    expect(mockPost.mock.calls.map(c => c[1].concept)).toEqual([
      expect.stringMatching(/^Venta .*· Tarjeta de crédito$/),
      expect.stringMatching(/^Venta .*· Efectivo$/),
    ])
  })

  it('recorre todos los cobros por páginas sin truncar las pólizas', async () => {
    p.payment.findMany
      .mockResolvedValueOnce(Array.from({ length: 200 }, (_, i) => pay({ id: `p${i}`, amount: 116 })))
      .mockResolvedValueOnce([pay({ id: 'p200', amount: 116 })])
    const result = await generatePoliciesForVenue('v1')
    expect(result).toMatchObject({ candidates: 201, posted: 201 })
    expect(p.payment.findMany).toHaveBeenCalledTimes(2)
    expect(p.payment.findMany.mock.calls[0][0].take).toBe(200)
    expect(p.payment.findMany.mock.calls[1][0]).toMatchObject({ take: 200, skip: 1, cursor: { id: 'p199' } })
  })

  it('reembolso manual comparte B2, cargos y sello con la venta', () => {
    const o = order([item('a', 116), item('b', 100, 0)], {
      discountAmount: new Prisma.Decimal(50),
      orderDiscounts: [directed('b', 5000)],
      serviceCharges: [{ amount: new Prisma.Decimal(11.6), taxable: false }],
    })
    expect(split(177.6, o)).toEqual({ base: 16160, iva: 1600 })
    const { lines } = buildRefundLines(payment(-177.6, o), m => m)!
    expect(acctOf(lines, 'IVA_OUTPUT')?.debitCents).toBe(1600)
    expect(sum(lines, 'debitCents')).toBe(17760)
    expect(sum(lines, 'creditCents')).toBe(17760)
    expect(split(88.8, o)).toEqual({ base: 8080, iva: 800 })
  })
})

it('sin RFC → needsFiscalSetup, no postea', async () => {
  mockScope.mockResolvedValue(null)
  const r = await generatePoliciesForVenue('v1')
  expect(r.needsFiscalSetup).toBe(true)
  expect(mockPost).not.toHaveBeenCalled()
})

it('falta un mapeo requerido → missingMappings, NO postea nada', async () => {
  mockMappings.mockResolvedValue(fullMappings(['IVA_OUTPUT']))
  p.payment.findMany.mockResolvedValue([pay({ amount: 100 })])
  const r = await generatePoliciesForVenue('v1')
  expect(r.missingMappings).toContain('IVA_OUTPUT')
  expect(r.posted).toBe(0)
  expect(mockPost).not.toHaveBeenCalled()
})

it('VENTA tarjeta (amount+tip+fee) → 5 líneas que CUADRAN al centavo', async () => {
  // amount 116, tip 20, fee 1.16 → bank=116+20-1.16=134.84(13484); fee 116; ventas 10000; iva 1600; tips 2000
  p.payment.findMany.mockResolvedValue([pay({ amount: 116, tipAmount: 20, feeAmount: 1.16, method: PaymentMethod.CREDIT_CARD })])
  const r = await generatePoliciesForVenue('v1')
  expect(r.posted).toBe(1)
  const e = lastEntry()
  expect(e.source).toBe('PAYMENT')
  expect(e.idempotencyKey).toBe('pay:pay1:v1')
  expect(sum(e.lines, 'debitCents')).toBe(sum(e.lines, 'creditCents')) // CUADRA
  expect(sum(e.lines, 'debitCents')).toBe(13600)
  expect(acctOf(e.lines, 'acc:BANK_RECEIPT')!.debitCents).toBe(13484)
  expect(acctOf(e.lines, 'acc:PROCESSOR_FEE')!.debitCents).toBe(116)
  expect(acctOf(e.lines, 'acc:SALES_REVENUE')!.creditCents).toBe(10000)
  expect(acctOf(e.lines, 'acc:IVA_OUTPUT')!.creditCents).toBe(1600)
  expect(acctOf(e.lines, 'acc:TIPS_PAYABLE')!.creditCents).toBe(2000)
})

it('VENTA efectivo → caja (G+T), sin línea de comisión, cuadra', async () => {
  p.payment.findMany.mockResolvedValue([pay({ amount: 100, tipAmount: 0, feeAmount: 5, method: PaymentMethod.CASH })])
  await generatePoliciesForVenue('v1')
  const e = lastEntry()
  expect(sum(e.lines, 'debitCents')).toBe(sum(e.lines, 'creditCents'))
  expect(acctOf(e.lines, 'acc:CASH_RECEIPT')!.debitCents).toBe(10000) // efectivo ignora la comisión
  expect(acctOf(e.lines, 'acc:PROCESSOR_FEE')).toBeUndefined()
  expect(acctOf(e.lines, 'acc:BANK_RECEIPT')).toBeUndefined()
})

it('DEVOLUCIÓN (type=REFUND, monto negativo) → 402.01, espejo invertido, cuadra', async () => {
  p.payment.findMany.mockResolvedValue([
    pay({ id: 'r1', amount: -116, tipAmount: 0, feeAmount: 0, type: PaymentType.REFUND, method: PaymentMethod.CREDIT_CARD }),
  ])
  const r = await generatePoliciesForVenue('v1')
  expect(r.posted).toBe(1)
  const e = lastEntry()
  expect(e.source).toBe('REFUND')
  expect(e.idempotencyKey).toBe('refund:r1:v1')
  expect(sum(e.lines, 'debitCents')).toBe(sum(e.lines, 'creditCents'))
  expect(acctOf(e.lines, 'acc:SALES_RETURN')!.debitCents).toBe(10000)
  expect(acctOf(e.lines, 'acc:IVA_OUTPUT')!.debitCents).toBe(1600)
  expect(acctOf(e.lines, 'acc:BANK_RECEIPT')!.creditCents).toBe(11600)
})

it('monto NEGATIVO sin type=REFUND también se enruta a devolución (no se cuenta como venta positiva)', async () => {
  p.payment.findMany.mockResolvedValue([pay({ id: 'v0', amount: -50, type: PaymentType.REGULAR, method: PaymentMethod.CASH })])
  await generatePoliciesForVenue('v1')
  const e = lastEntry()
  expect(e.source).toBe('REFUND')
  expect(acctOf(e.lines, 'acc:SALES_RETURN')).toBeDefined() // contra-revenue, NO 401.01
})

it('reglas de exclusión: TEST / ADJUSTMENT / CRYPTO / cero / orden cancelada → skipped, no postea', async () => {
  p.payment.findMany.mockResolvedValue([
    pay({ id: 'a', amount: 100, type: PaymentType.TEST }),
    pay({ id: 'b', amount: 100, type: PaymentType.ADJUSTMENT }),
    pay({ id: 'c', amount: 100, method: PaymentMethod.CRYPTOCURRENCY }),
    pay({ id: 'd', amount: 0, tipAmount: 0 }),
    pay({ id: 'e', amount: 100, order: { status: OrderStatus.CANCELLED, orderNumber: '9' } }),
  ])
  const r = await generatePoliciesForVenue('v1')
  expect(r.posted).toBe(0)
  expect(r.skipped).toBe(5)
  expect(mockPost).not.toHaveBeenCalled()
})

it('idempotencia: una clave ya posteada → alreadyPosted, NO re-postea', async () => {
  p.payment.findMany.mockResolvedValue([pay({ id: 'x', amount: 100 }), pay({ id: 'y', amount: 100 })])
  p.journalEntry.findMany.mockResolvedValue([{ idempotencyKey: 'pay:x:v1' }]) // x ya existe
  const r = await generatePoliciesForVenue('v1')
  expect(r.alreadyPosted).toBe(1)
  expect(r.posted).toBe(1) // solo y
  expect(mockPost).toHaveBeenCalledTimes(1)
  expect(lastEntry().idempotencyKey).toBe('pay:y:v1')
})

describe('alcance fiscal configurable', () => {
  it('EFECTIVO no se postea cuando includeCashInAccounting=false (default real)', async () => {
    p.fiscalEmisor.findFirst.mockResolvedValue({ includeCashInAccounting: false })
    p.payment.findMany.mockResolvedValue([pay({ amount: 100, method: PaymentMethod.CASH })])
    const r = await generatePoliciesForVenue('v1')
    expect(r.posted).toBe(0)
    expect(r.skipped).toBe(1)
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('EFECTIVO sí se postea cuando el venue optó (includeCashInAccounting=true)', async () => {
    p.fiscalEmisor.findFirst.mockResolvedValue({ includeCashInAccounting: true })
    p.payment.findMany.mockResolvedValue([pay({ amount: 100, method: PaymentMethod.CASH })])
    const r = await generatePoliciesForVenue('v1')
    expect(r.posted).toBe(1)
  })

  it('🔴 venta por TRANSFERENCIA devuelta en EFECTIVO (efectivo fuera de los libros): la devolución SÍ se postea', async () => {
    p.fiscalEmisor.findFirst.mockResolvedValue({ includeCashInAccounting: false })
    p.payment.findMany
      .mockResolvedValueOnce([pay({ id: 'r9', amount: -100, type: PaymentType.REFUND, method: PaymentMethod.CASH })])
      .mockResolvedValueOnce([{ id: 'r9', processorData: { originalMethod: 'BANK_TRANSFER' } }])
    const r = await generatePoliciesForVenue('v1')
    expect(r.posted).toBe(1)
  })

  it('🔴 venta en EFECTIVO devuelta por TRANSFERENCIA (efectivo fuera de los libros): la devolución se salta', async () => {
    p.fiscalEmisor.findFirst.mockResolvedValue({ includeCashInAccounting: false })
    p.payment.findMany
      .mockResolvedValueOnce([pay({ id: 'r8', amount: -100, type: PaymentType.REFUND, method: PaymentMethod.BANK_TRANSFER })])
      .mockResolvedValueOnce([{ id: 'r8', processorData: { originalMethod: 'CASH' } }])
    const r = await generatePoliciesForVenue('v1')
    expect(r.posted).toBe(0)
    expect(r.skipped).toBe(1)
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('un MERCHANT con includeInAccounting=false queda fuera de las pólizas', async () => {
    p.payment.findMany.mockResolvedValue([
      pay({ id: 'in', amount: 100, method: PaymentMethod.CREDIT_CARD }),
      pay({
        id: 'out',
        amount: 100,
        method: PaymentMethod.CREDIT_CARD,
        merchantAccount: { fiscalConfigs: [{ includeInAccounting: false }] },
      }),
    ])
    const r = await generatePoliciesForVenue('v1')
    expect(r.posted).toBe(1) // solo 'in'
    expect(r.skipped).toBe(1) // 'out' excluido del libro
    expect(lastEntry().idempotencyKey).toBe('pay:in:v1')
  })

  describe('la devolución sigue a su venta (hz:42319dbd:D4)', () => {
    const excluido = { fiscalConfigs: [{ includeInAccounting: false }] }
    /** Una devolución `r` de $100 y los cobros de donde pudo salir. `enElLibro`: los que ya tienen póliza. */
    const generar = async (
      fila: Record<string, unknown>,
      processorData: Record<string, unknown>,
      cobros: Array<Record<string, unknown>>,
      enElLibro: string[] = [],
    ) => {
      p.payment.findMany
        .mockResolvedValueOnce([pay({ id: 'r', amount: -100, type: PaymentType.REFUND, method: PaymentMethod.CREDIT_CARD, ...fila })])
        .mockResolvedValueOnce([{ id: 'r', processorData }])
        .mockResolvedValueOnce(cobros.map(c => ({ processor: null, merchantAccount: null, ecommerceMerchant: null, ...c })))
      // Sólo cuenta la póliza vigente y del mismo contribuyente: si la consulta olvidara uno de estos datos, no la encuentra.
      const suPoliza = (id: string) => ({ organizationId: 'o1', rfc: 'RFC', status: 'POSTED', idempotencyKey: `pay:${id}:v1` })
      p.journalEntry.count.mockImplementation(async (a: { where: unknown }) =>
        enElLibro.some(id => JSON.stringify(a.where) === JSON.stringify(suPoliza(id))) ? 1 : 0,
      )
      const { posted, skipped } = await generatePoliciesForVenue('v1')
      return { posted, skipped }
    }

    it.each([
      ['🔴 LIGA, su venta no está en el libro', {}, { ecommerceMerchant: excluido }, [], 0],
      ['LIGA, su venta ya está en el libro', {}, { ecommerceMerchant: excluido }, ['v'], 1],
      // Defensa: hoy una venta de terminal sólo pierde el comercio al devolverse a saldo a favor, que no hace póliza.
      ['TERMINAL, fila sin comercio y su venta no está', { method: 'BANK_TRANSFER' }, { merchantAccount: excluido }, [], 0],
      ['TERMINAL a la misma tarjeta: no entra, como siempre', { merchantAccount: excluido }, { merchantAccount: excluido }, ['v'], 0],
    ])('comercio excluido · %s', async (_, fila, cobro, enElLibro, posted) => {
      const r = await generar(fila, { originalPaymentId: 'v', originalMethod: 'CREDIT_CARD' }, [{ id: 'v', ...cobro }], enElLibro)
      expect(r).toEqual({ posted, skipped: 1 - posted })
    })

    it('🔴 de una cadena de cambios manda la raíz, no el crédito devuelto', async () => {
      const cobros = [{ id: 'credito' }, { id: 'raiz', merchantAccount: excluido }]
      const processorData = { originalPaymentId: 'credito', rootPaymentId: 'raiz', originalMethod: 'CREDIT_CARD' }
      expect(await generar({ method: PaymentMethod.OTHER }, processorData, cobros, ['credito'])).toEqual({ posted: 0, skipped: 1 })
      expect(await generar({ method: PaymentMethod.OTHER }, processorData, cobros, ['raiz'])).toEqual({ posted: 1, skipped: 0 })
    })

    it('el efectivo sigue con su propio interruptor: encendido entra y apagado no, sin buscar su venta', async () => {
      const processorData = { originalPaymentId: 'v', originalMethod: 'CASH' }
      const cobro = [{ id: 'v', merchantAccount: excluido }]
      expect(await generar({ method: PaymentMethod.CASH }, processorData, cobro)).toEqual({ posted: 1, skipped: 0 })
      p.fiscalEmisor.findFirst.mockResolvedValue({ includeCashInAccounting: false })
      expect(await generar({ method: PaymentMethod.CASH }, processorData, cobro, ['v'])).toEqual({ posted: 0, skipped: 1 })
      expect(p.journalEntry.count).not.toHaveBeenCalled()
    })
  })
})

// IVA por producto, plan 4 (Ruling R9): con un producto ≠ 16 % la organización queda marcada y la contabilidad se
// pausa, así que las pruebas de integración de reparto por tasa ya no pueden leer la póliza. Su aritmética se movió
// AQUÍ, con los mismos importes, sobre los constructores puros de líneas:
//  - autoPostingRetiro.integration.test.ts → las cuatro pruebas del REFUND de reparto;
//  - lectoresConRetiro.test.ts → «estado de resultados: el IVA de la compensación es el que posteó la póliza».
describe('R9 · reparto por tasa (aritmética movida de las pruebas de integración de reparto)', () => {
  type Fila = Parameters<typeof buildSaleLines>[0]
  const acct = (m: string) => `acc:${m}`
  const renglon = (unitPrice: number, taxRate: number, discountAmount = 0) => ({
    quantity: 1,
    unitPrice: new Prisma.Decimal(unitPrice),
    discountAmount: new Prisma.Decimal(discountAmount),
    product: { taxRate: new Prisma.Decimal(taxRate), ivaTratamiento: taxRate === 0 ? ('IVA_0' as const) : ('IVA_16' as const) },
  })
  const fila = (o: Partial<Fila>): Fila => ({
    id: 'p1',
    amount: new Prisma.Decimal(0),
    tipAmount: new Prisma.Decimal(0),
    feeAmount: new Prisma.Decimal(0),
    method: PaymentMethod.OTHER,
    type: PaymentType.FAST,
    createdAt: new Date('2026-06-15T18:00:00Z'),
    merchantAccount: null,
    ecommerceMerchant: null,
    order: null,
    ...o,
  })
  const devolucion = (id: string, pesos: number, items: NonNullable<Fila['order']>['items'], propina = 0) =>
    fila({
      id,
      amount: new Prisma.Decimal(-pesos),
      tipAmount: new Prisma.Decimal(-propina),
      type: PaymentType.REFUND,
      order: { status: OrderStatus.COMPLETED, orderNumber: '1', items },
    })
  /** Pedido de $200: $100 gravado al 16 % + $100 al 0 % (autoPostingRetiro). */
  const mitadYMitad = [renglon(100, 0.16), renglon(100, 0)]
  const linea = (lines: { ledgerAccountId: string; debitCents: number; creditCents: number }[], m: string) =>
    lines.find(l => l.ledgerAccountId === acct(m))
  const cuadra = (lines: { debitCents: number; creditCents: number }[]) =>
    lines.reduce((s, l) => s + l.debitCents, 0) === lines.reduce((s, l) => s + l.creditCents, 0)
  const ivaNeto = (lines: { ledgerAccountId: string; debitCents: number; creditCents: number }[]) =>
    (linea(lines, 'IVA_OUTPUT')?.creditCents ?? 0) - (linea(lines, 'IVA_OUTPUT')?.debitCents ?? 0)

  it('🔴 comisión mayor que el importe (hz:42319dbd:D2, Codex r3 #1): ni la venta ni su devolución; sólo Mercado Pago recibe la diferencia', () => {
    const items = [renglon(10, 0.16)]
    const venta = fila({
      id: 'v',
      amount: new Prisma.Decimal(10),
      feeAmount: new Prisma.Decimal(12.3),
      order: { status: OrderStatus.COMPLETED, orderNumber: '1', items },
    })
    const vuelta = { ...devolucion('rv', 10, items), feeAmount: new Prisma.Decimal(-12.3) }
    expect(buildSaleLines(venta, acct)).toBeNull()
    expect(buildRefundLines(vuelta, acct)).toBeNull()
    const { lines } = buildRefundLines(vuelta, acct, undefined, true)!
    expect(cuadra(lines)).toBe(true)
    expect(linea(lines, 'BANK_RECEIPT')).toMatchObject({ debitCents: 230, creditCents: 0 })
  })

  it('REFUND con fiscalByRateCents: la póliza lleva ESE reparto (1379), no la mezcla de la orden (690)', () => {
    const fiscal = { '0.16': 1379 } // forma VIEJA, como la escribía el servidor antes del plan 4b
    const { lines } = buildRefundLines(devolucion('r1', 100, mitadYMitad), acct, {
      provenance: 'PROVIDER_ADJUSTMENT',
      fiscalByRateCents: fiscal,
    })!
    expect(cuadra(lines)).toBe(true)
    expect(linea(lines, 'IVA_OUTPUT')!.debitCents).toBe(1379)
    expect(linea(lines, 'SALES_RETURN')!.debitCents).toBe(8621)
  })

  it('plan 4b · REFUND con la forma nueva (v2, base e IVA por tratamiento): la póliza lleva ESE IVA (1379)', () => {
    const { lines } = buildRefundLines(devolucion('r5', 100, mitadYMitad), acct, {
      provenance: 'PROVIDER_ADJUSTMENT',
      fiscalByRateCents: { v: 2, porTratamiento: { IVA_16: { baseCents: 8621, ivaCents: 1379 } } },
    })!
    expect(cuadra(lines)).toBe(true)
    expect(linea(lines, 'IVA_OUTPUT')!.debitCents).toBe(1379)
    expect(linea(lines, 'SALES_RETURN')!.debitCents).toBe(8621)
  })

  it('REFUND sin fiscalByRateCents: como hoy, con la mezcla de la orden (IVA 690)', () => {
    const { lines } = buildRefundLines(devolucion('r2', 100, mitadYMitad), acct, undefined)!
    expect(cuadra(lines)).toBe(true)
    expect(linea(lines, 'IVA_OUTPUT')!.debitCents).toBe(690) // $100 → 50/50 → IVA de $50 al 16 %
    expect(linea(lines, 'SALES_RETURN')!.debitCents).toBe(9310)
  })

  it('ajuste del proveedor SIN fiscalByRateCents: como hoy (690) y grita 🚨 con el id', () => {
    const { lines } = buildRefundLines(devolucion('r3', 100, mitadYMitad), acct, { provenance: 'PROVIDER_ADJUSTMENT' })!
    expect(linea(lines, 'IVA_OUTPUT')!.debitCents).toBe(690)
    expect((logger.error as jest.Mock).mock.calls.some(([msg]) => String(msg).includes('🚨') && String(msg).includes('r3'))).toBe(true)
  })

  it('ajuste con IVA fuera de [0, venta] NUNCA queda sin póliza: 🚨 y mezcla de la orden, propina incluida', () => {
    // Composición que el reconciliador SÍ puede producir: la diferencia de IVA sale NEGATIVA ({'0.16': -689}).
    const { lines } = buildRefundLines(devolucion('r4', 100, mitadYMitad, 5), acct, {
      provenance: 'PROVIDER_ADJUSTMENT',
      fiscalByRateCents: { '0.16': -689 },
    })!
    expect(cuadra(lines)).toBe(true)
    expect(linea(lines, 'IVA_OUTPUT')!.debitCents).toBe(690) // mezcla de la orden
    expect(linea(lines, 'SALES_RETURN')!.debitCents).toBe(9310)
    expect(linea(lines, 'TIPS_PAYABLE')!.debitCents).toBe(500)
    expect((logger.error as jest.Mock).mock.calls.some(([msg]) => String(msg).includes('🚨') && String(msg).includes('r4'))).toBe(true)
  })

  it('lectoresConRetiro: el IVA neto de las cuatro pólizas es 4191 (la cifra que el estado de resultados debe igualar)', () => {
    // A · $200 (Latte $150 al 16 % + Pan $50 al 0 % con $5 de descuento, retirado por Uber) y su compensación de $50.
    const pedidoA = [renglon(150, 0.16), renglon(50, 0, 5)]
    const fiscalA = {} // retirar lo del 0 % no devuelve IVA (forma vieja)
    const ventaA = buildSaleLines(
      fila({ id: 'a', amount: new Prisma.Decimal(200), order: { status: OrderStatus.COMPLETED, orderNumber: 'A', items: pedidoA } }),
      acct,
    )!
    const retiroA = buildRefundLines(devolucion('a-r', 50, pedidoA), acct, {
      provenance: 'PROVIDER_ADJUSTMENT',
      fiscalByRateCents: fiscalA,
    })!
    // B · $200 sin renglones (16 % de siempre) y un reembolso MANUAL de $50.
    const ventaB = buildSaleLines(
      fila({ id: 'b', amount: new Prisma.Decimal(200), order: { status: OrderStatus.COMPLETED, orderNumber: 'B', items: [] } }),
      acct,
    )!
    const manualB = buildRefundLines(devolucion('b-r', 50, []), acct, undefined)!

    expect([ventaA, retiroA, ventaB, manualB].every(p => cuadra(p.lines))).toBe(true)
    expect([ventaA, retiroA, ventaB, manualB].map(p => ivaNeto(p.lines))).toEqual([2122, 0, 2759, -690])
    expect([ventaA, retiroA, ventaB, manualB].reduce((s, p) => s + ivaNeto(p.lines), 0)).toBe(4191)
  })
})

describe('D15 · pedido cancelado después de contabilizarlo: su póliza espejo (hz:7dc9092c:D15)', () => {
  /** La cuenta de cada línea, como la relee el generador (D16: si sigue activa). */
  const cta = (code: string, name: string, isActive = true) => ({ code, name, isActive })
  const venta = {
    id: 'je-venta',
    idempotencyKey: 'pay:x:v1',
    sourceId: 'x',
    date: new Date('2026-06-15T12:00:00.000Z'),
    folio: 7,
    lines: [
      {
        ledgerAccountId: 'acc:BANK_RECEIPT',
        debitCents: 12600,
        creditCents: 0,
        description: 'Banco',
        ledgerAccount: cta('102.01', 'Bancos'),
      },
      {
        ledgerAccountId: 'acc:SALES_REVENUE',
        debitCents: 0,
        creditCents: 10000,
        description: null,
        ledgerAccount: cta('401.01', 'Ventas'),
      },
      { ledgerAccountId: 'acc:IVA_OUTPUT', debitCents: 0, creditCents: 1600, description: null, ledgerAccount: cta('208.01', 'IVA') },
      {
        ledgerAccountId: 'acc:TIPS_PAYABLE',
        debitCents: 0,
        creditCents: 1000,
        description: null,
        ledgerAccount: cta('205.06', 'Propinas'),
      },
    ],
  }
  const devolucion = {
    id: 'je-devolucion',
    idempotencyKey: 'refund:r:v1',
    sourceId: 'r',
    date: new Date('2026-06-16T12:00:00.000Z'),
    folio: 8,
    lines: [
      {
        ledgerAccountId: 'acc:SALES_RETURN',
        debitCents: 2000,
        creditCents: 0,
        description: null,
        ledgerAccount: cta('402.01', 'Devoluciones'),
      },
      { ledgerAccountId: 'acc:IVA_OUTPUT', debitCents: 320, creditCents: 0, description: null, ledgerAccount: cta('208.01', 'IVA') },
      { ledgerAccountId: 'acc:BANK_RECEIPT', debitCents: 0, creditCents: 2320, description: null, ledgerAccount: cta('102.01', 'Bancos') },
    ],
  }
  /** Las pólizas originales que el generador relee por id (la otra lectura de `journalEntry.findMany` es la de idempotencia). */
  const originales = (filas: Array<typeof venta>) =>
    p.journalEntry.findMany.mockImplementation(async (args: { where?: { id?: unknown } }) => (args.where?.id ? filas : []))
  /** Todos los valores enlazados de una llamada a `$queryRaw`, también los de sus fragmentos `Prisma.sql`. */
  const valores = (call: unknown[]): unknown[] =>
    call.slice(1).flatMap(v => (v && typeof v === 'object' && 'values' in v ? (v as { values: unknown[] }).values : [v]))

  beforeEach(() => p.payment.findMany.mockResolvedValue([]))

  it('escribe el espejo: mismas cuentas al revés, misma fecha, Diario, llave anula:<original> y concepto con el pedido y el folio', async () => {
    p.$queryRaw.mockResolvedValueOnce([{ id: 'je-venta', orderNumber: '123' }])
    originales([venta])

    const r = await generatePoliciesForVenue('v1', { period: '2026-06' })

    expect(mockPost).toHaveBeenCalledTimes(1)
    const [venueId, entrada, actor] = mockPost.mock.calls[0]
    expect(venueId).toBe('v1')
    expect(actor).toEqual({ staffId: null })
    expect(entrada).toEqual({
      date: '2026-06-15',
      type: 'DIARIO',
      source: 'ADJUSTMENT',
      sourceId: 'x',
      idempotencyKey: 'anula:pay:x:v1',
      concept: 'Pedido cancelado #123 · anula la póliza 7',
      venueId: 'v1',
      lines: [
        { ledgerAccountId: 'acc:BANK_RECEIPT', debitCents: 0, creditCents: 12600, description: 'Banco' },
        { ledgerAccountId: 'acc:SALES_REVENUE', debitCents: 10000, creditCents: 0, description: null },
        { ledgerAccountId: 'acc:IVA_OUTPUT', debitCents: 1600, creditCents: 0, description: null },
        { ledgerAccountId: 'acc:TIPS_PAYABLE', debitCents: 1000, creditCents: 0, description: null },
      ],
    })
    expect(sum(entrada.lines, 'debitCents')).toBe(sum(entrada.lines, 'creditCents'))
    expect(r.posted).toBe(1)
  })

  it('la devolución ya contabilizada de ese pedido también se anula (y cada espejo neutraliza su original)', async () => {
    p.$queryRaw.mockResolvedValueOnce([
      { id: 'je-venta', orderNumber: '123' },
      { id: 'je-devolucion', orderNumber: '123' },
    ])
    originales([venta, devolucion])

    const r = await generatePoliciesForVenue('v1', { period: '2026-06' })

    expect(mockPost.mock.calls.map(c => c[1].idempotencyKey)).toEqual(['anula:pay:x:v1', 'anula:refund:r:v1'])
    const espejo = mockPost.mock.calls[1][1]
    expect(espejo.date).toBe('2026-06-16')
    for (const [original, reflejo] of [
      [venta, mockPost.mock.calls[0][1]],
      [devolucion, espejo],
    ] as const) {
      for (const l of original.lines) {
        const neto = acctOf(reflejo.lines, l.ledgerAccountId)!
        expect(l.debitCents - l.creditCents + (neto.debitCents - neto.creditCents)).toBe(0)
      }
    }
    expect(r.posted).toBe(2)
  })

  it('pide sólo lo de este contribuyente, esta sucursal y el mes que se genera', async () => {
    await generatePoliciesForVenue('v1', { period: '2026-06' })
    expect(p.$queryRaw).toHaveBeenCalledTimes(1)
    expect(valores(p.$queryRaw.mock.calls[0])).toEqual(expect.arrayContaining(['o1', 'RFC', 'v1', '2026-06']))
    expect(mockPost).not.toHaveBeenCalled()
  })

  it('mes cerrado: el espejo no se escribe y la corrida lo dice («El periodo … está cerrado»), como cualquier póliza nueva', async () => {
    p.$queryRaw.mockResolvedValueOnce([{ id: 'je-venta', orderNumber: '123' }])
    originales([venta])
    mockPost.mockRejectedValueOnce(
      new BadRequestError('El periodo 2026-06 está cerrado. Reábrelo para poder postear o corregir pólizas en él.'),
    )

    await expect(generatePoliciesForVenue('v1', { period: '2026-06' })).rejects.toThrow('está cerrado')
  })

  it('sólo anula pólizas de cobros de la plataforma de reparto (Codex r1 #2: lo de la caja o la terminal sí se movió)', async () => {
    await generatePoliciesForVenue('v1', { period: '2026-06' })
    const sql = (p.$queryRaw.mock.calls[0][0] as readonly string[]).join('?')
    expect(sql).toContain(`p.source = 'DELIVERY_PLATFORM'`)
  })

  it('un espejo que no se puede escribir no le quita al mes su costo de ventas (Codex r1 #7)', async () => {
    p.$queryRaw.mockResolvedValueOnce([{ id: 'je-venta', orderNumber: '123' }])
    originales([venta])
    mockPost.mockRejectedValueOnce(new BadRequestError('Solo puedes postear a cuentas afectables (hojas), no a cuentas acumulativas.'))

    await expect(generatePoliciesForVenue('v1', { period: '2026-06' })).rejects.toThrow('cuentas afectables')
    expect(mockCogs).toHaveBeenCalledWith('v1', '2026-06', null)
  })

  describe('D16 · una cuenta de la póliza original ya está inactiva (hz:117e7d39:D16)', () => {
    /** La misma venta, pero su cuenta de propinas se desactivó después de contabilizarla. */
    const conPropinasInactiva = (id: string, pedido: string) => ({
      ...venta,
      id,
      idempotencyKey: `pay:${pedido}:v1`,
      sourceId: pedido,
      lines: venta.lines.map(l =>
        l.ledgerAccountId === 'acc:TIPS_PAYABLE' ? { ...l, ledgerAccount: cta('205.06', 'Propinas', false) } : l,
      ),
    })

    it('ese espejo se salta y se cuenta con la cuenta que hay que reactivar; los demás se escriben y la corrida no truena', async () => {
      p.$queryRaw.mockResolvedValueOnce([
        { id: 'je-a', orderNumber: '1' },
        { id: 'je-venta', orderNumber: '123' },
        { id: 'je-b', orderNumber: '2' },
      ])
      originales([conPropinasInactiva('je-a', 'a'), venta, conPropinasInactiva('je-b', 'b')])

      const r = await generatePoliciesForVenue('v1', { period: '2026-06' })

      expect(mockPost.mock.calls.map(c => c[1].idempotencyKey)).toEqual(['anula:pay:x:v1'])
      expect(r.posted).toBe(1)
      expect(r.espejosPendientesPorCuentaInactiva).toEqual({ pendientes: 2, cuentas: ['205.06 Propinas'] })
      expect(mockCogs).toHaveBeenCalledWith('v1', '2026-06', null)
    })

    it('nunca cambia la cuenta por otra: el espejo que sí se escribe lleva las mismas cuentas de la original, sin datos de más', async () => {
      p.$queryRaw.mockResolvedValueOnce([{ id: 'je-venta', orderNumber: '123' }])
      originales([venta])

      const r = await generatePoliciesForVenue('v1', { period: '2026-06' })

      expect(mockPost.mock.calls[0][1].lines.map((l: object) => Object.keys(l).sort())).toEqual(
        venta.lines.map(() => ['creditCents', 'debitCents', 'description', 'ledgerAccountId']),
      )
      expect(r.espejosPendientesPorCuentaInactiva).toBeUndefined()
    })

    it('reactivada la cuenta, la siguiente generación escribe ese espejo', async () => {
      p.$queryRaw.mockResolvedValueOnce([{ id: 'je-a', orderNumber: '1' }])
      originales([conPropinasInactiva('je-a', 'a')])
      expect((await generatePoliciesForVenue('v1', { period: '2026-06' })).espejosPendientesPorCuentaInactiva?.pendientes).toBe(1)
      expect(mockPost).not.toHaveBeenCalled()

      p.$queryRaw.mockResolvedValueOnce([{ id: 'je-a', orderNumber: '1' }])
      originales([{ ...conPropinasInactiva('je-a', 'a'), lines: venta.lines }])
      const r = await generatePoliciesForVenue('v1', { period: '2026-06' })

      expect(mockPost.mock.calls.map(c => c[1].idempotencyKey)).toEqual(['anula:pay:a:v1'])
      expect(r.espejosPendientesPorCuentaInactiva).toBeUndefined()
    })
  })

  it('pagina de 200 en 200 con cursor por id (nunca lee el libro entero)', async () => {
    const pagina = Array.from({ length: 200 }, (_, i) => ({ id: `je-${String(i).padStart(3, '0')}`, orderNumber: '9' }))
    p.$queryRaw.mockResolvedValueOnce(pagina).mockResolvedValueOnce([{ id: 'je-200', orderNumber: '9' }])
    p.journalEntry.findMany.mockImplementation(async (args: { where?: { id?: { in: string[] } } }) =>
      (args.where?.id?.in ?? []).map(id => ({ ...venta, id, idempotencyKey: `pay:${id}:v1`, sourceId: id })),
    )

    const r = await generatePoliciesForVenue('v1', { period: '2026-06' })

    expect(p.$queryRaw).toHaveBeenCalledTimes(2)
    expect(valores(p.$queryRaw.mock.calls[0])).toContain(200)
    expect(valores(p.$queryRaw.mock.calls[1])).toContain('je-199') // el cursor es el último id de la página anterior
    expect(r.posted).toBe(201)
  })

  it('sin nada que anular no escribe nada (regresión: la generación de siempre no cambia)', async () => {
    p.payment.findMany.mockResolvedValue([pay({ id: 'y', amount: 116 })])
    const r = await generatePoliciesForVenue('v1', { period: '2026-06' })
    expect(mockPost).toHaveBeenCalledTimes(1)
    expect(lastEntry().idempotencyKey).toBe('pay:y:v1')
    expect(r.posted).toBe(1)
  })
})
