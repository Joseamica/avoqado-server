// tests/unit/services/fiscal/cogs.service.test.ts
// Póliza de costo de ventas (COGS): recetas (USAGE, costImpact negativo) + productos QUANTITY (SALE).
import { Prisma } from '@prisma/client'

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rawMaterialMovement: { aggregate: jest.fn() },
    inventoryMovement: { findMany: jest.fn() },
    venue: { findUnique: jest.fn() },
    journalEntry: { findUnique: jest.fn(), findMany: jest.fn() },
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
  journalEntry: { findUnique: jest.Mock; findMany: jest.Mock }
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
  p.journalEntry.findMany.mockResolvedValue([]) // sin pólizas de costo registradas
  // Por defecto el registro guarda NUESTRA póliza y la devuelve, con sus renglones.
  mPost.mockImplementation(async (_venueId: string, input: { lines: Linea[] }) => poliza(input.lines))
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

// hz:7dc9092c:D5 — la póliza sigue al costo que LEE el panel: sube, BAJA sola con un ajuste, y cada sucursal cuenta sólo lo suyo.
type Linea = { ledgerAccountId?: string; debitCents?: number; creditCents?: number; description?: string | null }
const COSTO = 'Costo de ventas'
const INVENTARIO = 'Inventario'
const poliza = (lines: Linea[]) => ({
  id: 'je1',
  totalDebitCents: lines.reduce((s, l) => s + (l.debitCents ?? 0), 0),
  lines: lines.map(l => ({ debitCents: l.debitCents ?? 0, creditCents: l.creditCents ?? 0, description: l.description ?? null })),
})
/** Póliza de antes de D5 (llave `t{total}`): siempre DEBE Costo / HABER Inventario, sin descripción en los renglones. */
const vieja = (total: number) => poliza([{ debitCents: total }, { creditCents: total }])
/** Póliza de D5: el renglón de costo lleva su descripción; negativa = ajuste a la baja. */
const nueva = (delta: number) =>
  poliza(
    delta > 0
      ? [
          { debitCents: delta, description: COSTO },
          { creditCents: delta, description: INVENTARIO },
        ]
      : [
          { debitCents: -delta, description: INVENTARIO },
          { creditCents: -delta, description: COSTO },
        ],
  )
const registradas = (...polizas: Array<ReturnType<typeof poliza>>) => p.journalEntry.findMany.mockResolvedValueOnce(polizas)
/** La llave ya existía: el registro devuelve la póliza de OTRA generación, por este importe. */
const devuelve = (delta: number) => mPost.mockResolvedValueOnce(nueva(delta))
const asiento = (i = 0) => mPost.mock.calls[i][1]
const renglon = (entry: { lines: Linea[] }, descripcion: string) => entry.lines.find(l => l.description === descripcion)!
const gen = () => generateCogsPolicyForVenue('v1', '2026-06')

describe('generateCogsPolicyForVenue', () => {
  it('sin RFC → needsFiscalSetup, no postea', async () => {
    mScope.mockResolvedValue(null)
    const r = await gen()
    expect(r.posted).toBe(false)
    expect(r.reason).toBe('needsFiscalSetup')
    expect(mPost).not.toHaveBeenCalled()
  })

  it('falta el mapeo COGS o INVENTARIO → missingMappings, no postea', async () => {
    mMappings.mockResolvedValue(mappings(['COST_OF_GOODS_SOLD']))
    const r = await gen()
    expect(r.reason).toBe('missingMappings')
    expect(mPost).not.toHaveBeenCalled()
  })

  it('sin consumo y sin pólizas → noCogs, no postea', async () => {
    expect(await gen()).toEqual({ posted: false, cogsCents: 0, reason: 'noCogs' })
    expect(mPost).not.toHaveBeenCalled()
  })

  it('sin pólizas previas → una póliza BALANCEADA por el total: DEBE Costo de ventas / HABER Inventario', async () => {
    leido(-300)
    expect(await gen()).toEqual({ posted: true, cogsCents: 30000 })
    const e = asiento()
    expect(e.source).toBe('COGS')
    expect(e.type).toBe('DIARIO')
    expect(e.date).toBe('2026-06-30') // último día del periodo
    expect(e.concept).toBe('Costo de ventas 2026-06')
    expect(e.idempotencyKey).toBe('cogs:v1:2026-06:n0')
    expect(e.lines).toEqual([
      { ledgerAccountId: 'acc:COGS', debitCents: 30000, creditCents: 0, description: COSTO },
      { ledgerAccountId: 'acc:INV', debitCents: 0, creditCents: 30000, description: INVENTARIO },
    ])
  })

  it('🔴 la póliza sale de lo que LEE el panel (sin pedidos cancelados), ya no de todo lo que salió', async () => {
    p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(-999) } })
    leido(-300, [{ quantity: D(-4), unitCost: D(25) }])
    expect(await gen()).toEqual({ posted: true, cogsCents: 40000 })
    expect(p.rawMaterialMovement.aggregate).not.toHaveBeenCalled()
    expect(p.inventoryMovement.findMany).not.toHaveBeenCalled()
  })

  it('🔴 lo ya registrado se busca SÓLO en las pólizas de esta sucursal y este periodo (otra sucursal del mismo RFC no cuenta)', async () => {
    leido(-300)
    await gen()
    expect(p.journalEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { organizationId: 'o1', rfc: 'RFC', source: 'COGS', period: '2026-06', idempotencyKey: { startsWith: 'cogs:v1:2026-06:' } },
      }),
    )
    expect(p.journalLine.aggregate).not.toHaveBeenCalled() // ya no se suma la cuenta de costo de todo el RFC
  })

  it('ya había una póliza parcial (llave vieja por total) → registra sólo lo nuevo, con la llave siguiente', async () => {
    registradas(vieja(20000))
    leido(-300)
    expect(await gen()).toEqual({ posted: true, cogsCents: 30000 })
    expect(renglon(asiento(), COSTO).debitCents).toBe(10000)
    expect(asiento().idempotencyKey).toBe('cogs:v1:2026-06:n1')
  })

  it('🔴 el costo BAJÓ (pedido cancelado) → ajuste: DEBE Inventario / HABER Costo de ventas por la diferencia', async () => {
    registradas(vieja(30000))
    leido(-250)
    expect(await gen()).toEqual({ posted: true, cogsCents: 25000 })
    const e = asiento()
    expect(e.concept).toBe('Ajuste de costo de ventas 2026-06 (inventario devuelto por pedidos cancelados)')
    expect(e.idempotencyKey).toBe('cogs:v1:2026-06:n1')
    expect(e.lines).toEqual([
      { ledgerAccountId: 'acc:INV', debitCents: 5000, creditCents: 0, description: INVENTARIO },
      { ledgerAccountId: 'acc:COGS', debitCents: 0, creditCents: 5000, description: COSTO },
    ])
  })

  it('🔴 sube-baja-sube: lo registrado también cuenta los ajustes y la llave nunca se repite', async () => {
    registradas(vieja(30000), nueva(-5000)) // 300 − 50 = 250 registrados
    leido(-400)
    await gen()
    expect(renglon(asiento(), COSTO).debitCents).toBe(15000)
    expect(asiento().idempotencyKey).toBe('cogs:v1:2026-06:n2')
  })

  it('🔴 todo se canceló (costo $0 con algo registrado) → se revierte lo registrado', async () => {
    registradas(vieja(30000))
    expect(await gen()).toEqual({ posted: true, cogsCents: 0 })
    expect(renglon(asiento(), COSTO).creditCents).toBe(30000)
  })

  it('sin cambios → upToDate, no postea (también con la llave vieja por total)', async () => {
    registradas(vieja(30000))
    leido(-300)
    expect(await gen()).toEqual({ posted: false, cogsCents: 30000, reason: 'upToDate' })
    expect(mPost).not.toHaveBeenCalled()
  })

  it('🔴 lo registrado se lee ANTES que el costo: si otra generación registra entre medio, choca con su llave', async () => {
    leido(-300)
    await gen()
    expect(p.journalEntry.findMany.mock.invocationCallOrder[0]).toBeLessThan(p.$queryRaw.mock.invocationCallOrder[0])
  })

  it('🔴 la llave ya la usó otra generación con otro importe → vuelve a leer y registra sólo lo que falta', async () => {
    registradas() // 1ª vuelta: nada registrado
    registradas(nueva(20000)) // 2ª vuelta: ya está la de la otra generación
    leido(-300)
    leido(-300)
    devuelve(20000) // n0 era de otra generación, por 200
    expect(await gen()).toEqual({ posted: true, cogsCents: 30000 })
    expect(mPost).toHaveBeenCalledTimes(2)
    expect(asiento(1).idempotencyKey).toBe('cogs:v1:2026-06:n1')
    expect(renglon(asiento(1), COSTO).debitCents).toBe(10000)
  })

  it('la llave devuelve una póliza con el mismo importe y sentido → generada, sin repetir', async () => {
    leido(-300)
    devuelve(30000)
    expect(await gen()).toEqual({ posted: true, cogsCents: 30000 })
    expect(mPost).toHaveBeenCalledTimes(1)
  })

  it('si la llave sigue siendo de otra generación tras 3 vueltas → no registra más y lo dice', async () => {
    for (let i = 0; i < 3; i++) {
      leido(-300)
      devuelve(1)
    }
    expect(await gen()).toEqual({ posted: false, cogsCents: 30000, reason: 'concurrentGeneration' })
    expect(mPost).toHaveBeenCalledTimes(3)
  })

  it('mes cerrado: el error del registro sube tal cual (el generador de pólizas del mes lo anota y sigue)', async () => {
    registradas(vieja(30000))
    leido(-250)
    mPost.mockRejectedValueOnce(new Error('El periodo 2026-06 está cerrado.'))
    await expect(gen()).rejects.toThrow('cerrado')
  })
})
