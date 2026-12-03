// tests/unit/services/fiscal/cogs.service.test.ts
// Póliza de costo de ventas (COGS): recetas (USAGE, costImpact negativo) + productos QUANTITY (SALE).
import { Prisma } from '@prisma/client'

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rawMaterialMovement: { aggregate: jest.fn() },
    inventoryMovement: { findMany: jest.fn() },
    venue: { findUnique: jest.fn() },
    journalEntry: { findUnique: jest.fn() },
    journalLine: { aggregate: jest.fn() },
    $queryRaw: jest.fn(),
  },
}))
jest.mock('../../../../src/services/fiscal/chartOfAccounts.service', () => ({ resolveScopeOrNull: jest.fn() }))
jest.mock('../../../../src/services/fiscal/accountMapping.service', () => ({ getMappings: jest.fn() }))
jest.mock('../../../../src/services/fiscal/journalEntry.service', () => ({ postJournalEntry: jest.fn() }))
jest.mock('../../../../src/utils/datetime', () => ({
  parseDbDateRange: () => ({ from: new Date('2026-06-01T06:00:00Z'), to: new Date('2026-07-01T05:59:59Z') }),
}))

import prisma from '../../../../src/utils/prismaClient'
import { resolveScopeOrNull } from '../../../../src/services/fiscal/chartOfAccounts.service'
import { getMappings } from '../../../../src/services/fiscal/accountMapping.service'
import { postJournalEntry } from '../../../../src/services/fiscal/journalEntry.service'
import { computePeriodCogsCents, generateCogsPolicyForVenue } from '../../../../src/services/fiscal/cogs.service'

const p = prisma as unknown as {
  rawMaterialMovement: { aggregate: jest.Mock }
  inventoryMovement: { findMany: jest.Mock }
  venue: { findUnique: jest.Mock }
  journalEntry: { findUnique: jest.Mock }
  journalLine: { aggregate: jest.Mock }
  $queryRaw: jest.Mock
}
const mScope = resolveScopeOrNull as jest.Mock
const mMappings = getMappings as jest.Mock
const mPost = postJournalEntry as jest.Mock
const D = (n: number) => new Prisma.Decimal(n)

const mappings = (omit: string[] = []) => ({
  mappings: [
    { movementType: 'COST_OF_GOODS_SOLD', account: omit.includes('COST_OF_GOODS_SOLD') ? null : { id: 'acc:COGS' } },
    { movementType: 'INVENTORY', account: omit.includes('INVENTORY') ? null : { id: 'acc:INV' } },
  ],
})

beforeEach(() => {
  jest.clearAllMocks()
  mScope.mockResolvedValue({ organizationId: 'o1', rfc: 'RFC' })
  mMappings.mockResolvedValue(mappings())
  p.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
  p.journalEntry.findUnique.mockResolvedValue(null) // el target acumulado aún no se posteó
  p.journalLine.aggregate.mockResolvedValue({ _sum: { debitCents: 0, creditCents: 0 } }) // sin COGS previo
  p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(0) } })
  p.inventoryMovement.findMany.mockResolvedValue([])
  p.$queryRaw.mockResolvedValue([]) // la lectura sin cancelados: sin filas
  mPost.mockResolvedValue({ id: 'je1' })
})

// La lectura hace DOS consultas, cada una ya sin lo cancelado: la suma de insumos y las piezas (una fila por movimiento).
const leido = (costImpact: number, piezas: Array<{ quantity: Prisma.Decimal; unitCost: Prisma.Decimal | null }> = []) =>
  p.$queryRaw.mockResolvedValueOnce([{ total: D(costImpact) }]).mockResolvedValueOnce(piezas)

describe('computePeriodCogsCents (lo que se LEE: sin los pedidos cancelados)', () => {
  it('recetas: costImpact NEGATIVO (salida) → costo POSITIVO', async () => {
    leido(-125.5)
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(12550) // 125.50 en centavos
  })

  it('productos QUANTITY: |quantity| × unitCost', async () => {
    leido(0, [
      { quantity: D(-3), unitCost: D(10) }, // 3 × 10 = 30
      { quantity: D(-2), unitCost: D(5.5) }, // 2 × 5.5 = 11
    ])
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(4100) // 41.00
  })

  it('suma recetas + QUANTITY', async () => {
    leido(-100, [{ quantity: D(-4), unitCost: D(25) }]) // 100 + 100
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(20000) // 200.00
  })

  it('sin consumo → 0', async () => {
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(0)
  })

  it('una pieza sin costo guardado cuenta en 0', async () => {
    leido(0, [{ quantity: D(-2), unitCost: null }])
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(0)
  })

  // hz:a66e7173:D3 — qué salidas son de un pedido cancelado lo decide la consulta, probada contra Postgres en
  // tests/integration/inventory/costoDeVentaCancelada.integration.test.ts. Aquí se fija la forma: no hay «bruto − cancelado».
  it('🔴 no resta entre dos lecturas: sólo usa las dos consultas que ya vienen sin lo cancelado', async () => {
    leido(-300, [{ quantity: D(-4), unitCost: D(25) }])
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(40000)
    expect(p.$queryRaw).toHaveBeenCalledTimes(2)
    expect(p.rawMaterialMovement.aggregate).not.toHaveBeenCalled()
    expect(p.inventoryMovement.findMany).not.toHaveBeenCalled()
  })

  // Restar en JavaScript (1.105 − 1) × 100 daba 10.4999… ⇒ 10. La base suma sólo lo válido (0.105) ⇒ 11, como antes del cambio.
  it('🔴 el medio centavo de lo válido no se pierde por una cancelación: 0.105 ⇒ 11 centavos', async () => {
    leido(-0.105)
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(11)
  })

  it('regresión: una consulta sin filas no rompe el cálculo', async () => {
    p.$queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([])
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(0)
  })
})

describe('generateCogsPolicyForVenue', () => {
  it('sin RFC → needsFiscalSetup, no postea', async () => {
    mScope.mockResolvedValue(null)
    const r = await generateCogsPolicyForVenue('v1', '2026-06')
    expect(r.posted).toBe(false)
    expect(r.reason).toBe('needsFiscalSetup')
    expect(mPost).not.toHaveBeenCalled()
  })

  it('falta el mapeo COGS o INVENTARIO → missingMappings, no postea', async () => {
    mMappings.mockResolvedValue(mappings(['COST_OF_GOODS_SOLD']))
    const r = await generateCogsPolicyForVenue('v1', '2026-06')
    expect(r.reason).toBe('missingMappings')
    expect(mPost).not.toHaveBeenCalled()
  })

  it('sin consumo → noCogs, no postea', async () => {
    const r = await generateCogsPolicyForVenue('v1', '2026-06')
    expect(r.reason).toBe('noCogs')
    expect(mPost).not.toHaveBeenCalled()
  })

  it('sin COGS previo → póliza BALANCEADA por el total: DEBE Costo de ventas / HABER Inventario', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-300) } }) // total 30000
    const r = await generateCogsPolicyForVenue('v1', '2026-06')
    expect(r.posted).toBe(true)
    expect(r.cogsCents).toBe(30000) // total del periodo
    const entry = mPost.mock.calls[0][1]
    expect(entry.source).toBe('COGS')
    expect(entry.type).toBe('DIARIO')
    expect(entry.idempotencyKey).toBe('cogs:v1:2026-06:t30000') // clave por target acumulado
    const debe = entry.lines.find((l: any) => l.debitCents > 0)
    const haber = entry.lines.find((l: any) => l.creditCents > 0)
    expect(debe.ledgerAccountId).toBe('acc:COGS')
    expect(debe.debitCents).toBe(30000)
    expect(haber.ledgerAccountId).toBe('acc:INV')
    expect(haber.creditCents).toBe(30000)
    expect(entry.lines.reduce((s: number, l: any) => s + l.debitCents, 0)).toBe(
      entry.lines.reduce((s: number, l: any) => s + l.creditCents, 0),
    ) // cuadra
  })

  // hz:a66e7173:D3 no toca la póliza: sale de lo que SALIÓ (también lo de un pedido cancelado), como antes. Con la lectura sin
  // cancelados, su llave por total y su delta la dejaban corta tras un ajuste manual del contador (hz:7dc9092c:D5).
  it('🔴 la póliza sigue saliendo de lo que SALIÓ: no usa la lectura sin cancelados', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-300) } })
    p.inventoryMovement.findMany.mockResolvedValue([{ quantity: D(-4), unitCost: D(25) }])
    const r = await generateCogsPolicyForVenue('v1', '2026-06')
    expect(r).toEqual({ posted: true, cogsCents: 40000 })
    expect(p.$queryRaw).not.toHaveBeenCalled()
  })

  it('DELTA incremental: ya había COGS parcial → postea SOLO lo nuevo (no se congela a media semana)', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-300) } }) // total 30000
    p.journalLine.aggregate.mockResolvedValue({ _sum: { debitCents: 20000, creditCents: 0 } }) // ya posteado 20000
    const r = await generateCogsPolicyForVenue('v1', '2026-06')
    expect(r.posted).toBe(true)
    expect(r.cogsCents).toBe(30000) // reporta el total del periodo
    const entry = mPost.mock.calls[0][1]
    expect(entry.lines.find((l: any) => l.debitCents > 0).debitCents).toBe(10000) // solo el delta 30000−20000
    expect(entry.idempotencyKey).toBe('cogs:v1:2026-06:t30000')
  })

  it('idempotencia: el total del periodo ya fue posteado → upToDate, NO re-postea', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-300) } })
    p.journalEntry.findUnique.mockResolvedValue({ id: 'existing' }) // la clave t30000 ya existe
    const r = await generateCogsPolicyForVenue('v1', '2026-06')
    expect(r.posted).toBe(false)
    expect(r.reason).toBe('upToDate')
    expect(mPost).not.toHaveBeenCalled()
  })
})
