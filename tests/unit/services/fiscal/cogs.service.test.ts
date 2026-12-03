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
  p.$queryRaw.mockResolvedValue([{ insumos: D(0), piezas_centavos: D(0) }]) // nada cancelado en el periodo
  mPost.mockResolvedValue({ id: 'je1' })
})

describe('computePeriodCogsCents', () => {
  it('recetas: costImpact NEGATIVO (salida) → costo POSITIVO', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-125.5) } })
    const c = await computePeriodCogsCents('v1', new Date(), new Date())
    expect(c).toBe(12550) // 125.50 en centavos
  })

  it('productos QUANTITY: |quantity| × unitCost', async () => {
    p.inventoryMovement.findMany.mockResolvedValue([
      { quantity: D(-3), unitCost: D(10) }, // 3 × 10 = 30
      { quantity: D(-2), unitCost: D(5.5) }, // 2 × 5.5 = 11
    ])
    const c = await computePeriodCogsCents('v1', new Date(), new Date())
    expect(c).toBe(4100) // 41.00
  })

  it('suma recetas + QUANTITY', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-100) } })
    p.inventoryMovement.findMany.mockResolvedValue([{ quantity: D(-4), unitCost: D(25) }]) // 100
    const c = await computePeriodCogsCents('v1', new Date(), new Date())
    expect(c).toBe(20000) // 200.00
  })

  it('sin consumo → 0', async () => {
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(0)
  })

  // hz:a66e7173:D3 — la consulta que encuentra las ventas canceladas se prueba contra Postgres en
  // tests/integration/inventory/costoDeVentaCancelada.integration.test.ts; aquí, la aritmética.
  it('🔴 no cuenta lo que salió en el periodo por un pedido cancelado (insumos en pesos, piezas ya en centavos)', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-300) } }) // 30000
    p.inventoryMovement.findMany.mockResolvedValue([{ quantity: D(-4), unitCost: D(25) }]) // 10000
    p.$queryRaw.mockResolvedValue([{ insumos: D(160), piezas_centavos: D(6000) }]) // 16000 + 6000
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(18000)
  })

  // La consulta sólo trae salidas de ESTE periodo: lo cancelado es parte de lo sumado y el resultado nunca baja de 0.
  it('🔴 si todo lo que salió en el periodo se canceló, el costo es 0 (nunca negativo)', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-10) } })
    p.inventoryMovement.findMany.mockResolvedValue([{ quantity: D(-1), unitCost: D(5) }]) // 500
    p.$queryRaw.mockResolvedValue([{ insumos: D(10), piezas_centavos: D(500) }])
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(0)
  })

  // Codex r1 #4: redondear cada lado por separado daba 1001 − 500 = 501.
  it('🔴 los insumos se redondean UNA vez, ya restado lo cancelado', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-10.006) } })
    p.$queryRaw.mockResolvedValue([{ insumos: D(5.004), piezas_centavos: D(0) }])
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(500) // 5.002 pesos
  })

  it('regresión: una consulta de canceladas sin filas no rompe el cálculo', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-125.5) } })
    p.$queryRaw.mockResolvedValue([])
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(12550)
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

  it('🔴 una cancelación después de generar la póliza NO la revierte sola: cogsDecreased, lo ajusta el contador', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-300) } }) // 30000
    p.$queryRaw.mockResolvedValue([{ insumos: D(100), piezas_centavos: D(0) }]) // −10000 ⇒ total 20000
    p.journalLine.aggregate.mockResolvedValue({ _sum: { debitCents: 30000, creditCents: 0 } }) // ya posteado 30000
    const r = await generateCogsPolicyForVenue('v1', '2026-06')
    expect(r.posted).toBe(false)
    expect(r.reason).toBe('cogsDecreased')
    expect(r.cogsCents).toBe(20000)
    expect(mPost).not.toHaveBeenCalled()
  })

  it('un periodo en que todo se canceló no genera póliza (noCogs), como uno sin consumo', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-50) } })
    p.$queryRaw.mockResolvedValue([{ insumos: D(50), piezas_centavos: D(0) }])
    const r = await generateCogsPolicyForVenue('v1', '2026-06')
    expect(r).toEqual({ posted: false, cogsCents: 0, reason: 'noCogs' })
    expect(mPost).not.toHaveBeenCalled()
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
