// tests/unit/services/fiscal/cogs.service.test.ts
// Póliza de costo de ventas (COGS): recetas (USAGE, costImpact negativo) + productos QUANTITY (SALE).
import { Prisma } from '@prisma/client'

jest.mock('../../../../src/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    rawMaterialMovement: { aggregate: jest.fn() },
    inventoryMovement: { findMany: jest.fn() },
    venue: { findUnique: jest.fn() },
    journalEntry: { count: jest.fn(), aggregate: jest.fn() },
    journalLine: { aggregate: jest.fn() },
    $queryRaw: jest.fn(),
    $transaction: jest.fn(),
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
import { fijarInterruptorDeLotes } from '../../../../src/services/inventory/importeDelLote'

const p = prisma as unknown as {
  rawMaterialMovement: { aggregate: jest.Mock }
  inventoryMovement: { findMany: jest.Mock }
  venue: { findUnique: jest.Mock }
  journalEntry: { count: jest.Mock; aggregate: jest.Mock }
  journalLine: { aggregate: jest.Mock }
  $queryRaw: jest.Mock
  $transaction: jest.Mock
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

// hz:7dc9092c:D5 — el libro de la sucursal y su costo, en memoria: el registro guarda aquí y el generador lee de aquí.
type Linea = { ledgerAccountId?: string; debitCents?: number; creditCents?: number; description?: string | null }
type Asiento = {
  key: string
  status: string
  totalDebitCents: number
  lines: Array<{ debitCents: number; creditCents: number; description: string | null }>
}
type PiezaVendida = { quantity: Prisma.Decimal; unitCost: Prisma.Decimal | null }
const COSTO = 'Costo de ventas'
const INVENTARIO = 'Inventario'
let libro: Asiento[] = []
let insumos = 0 // costImpact del periodo: negativo = salida
let piezas: PiezaVendida[] = []
let regresoDeInsumos = 0 // hz:fadcb147:D30 — costo (positivo) de lo que regresó al almacén en el periodo
let regresoDePiezas = 0
let guardadoDeInsumos = 0 // hz:fadcb147:D33 — lo que regresó con su costo GUARDADO por quien lo escribió
let guardadoDePiezas = 0

const asientoDe = (lines: Linea[], key: string, status = 'POSTED'): Asiento => ({
  key,
  status,
  totalDebitCents: lines.reduce((s, l) => s + (l.debitCents ?? 0), 0),
  lines: lines.map(l => ({ debitCents: l.debitCents ?? 0, creditCents: l.creditCents ?? 0, description: l.description ?? null })),
})
/** Póliza de antes de D5 (llave `t{total}`): siempre DEBE Costo / HABER Inventario, sin descripción en los renglones. */
const vieja = (total: number) => asientoDe([{ debitCents: total }, { creditCents: total }], `cogs:v1:2026-06:t${total}`)
/** Póliza de D5: el renglón de costo lleva su descripción; negativa = ajuste a la baja. */
const nueva = (delta: number, key: string) =>
  asientoDe(
    delta > 0
      ? [
          { debitCents: delta, description: COSTO },
          { creditCents: delta, description: INVENTARIO },
        ]
      : [
          { debitCents: -delta, description: INVENTARIO },
          { creditCents: -delta, description: COSTO },
        ],
    key,
  )
const vigentes = () => libro.filter(e => e.status !== 'CANCELLED')
/** El costo que el libro tiene registrado, con signo (como lo lee el estado de resultados). */
const enLibro = () =>
  vigentes().reduce((s, e) => {
    const r = e.lines.find(l => l.description === COSTO)
    return s + (r ? r.debitCents - r.creditCents : e.totalDebitCents)
  }, 0)
/** El costo que lee el panel, en pesos. */
const costo = (pesos: number, ps: PiezaVendida[] = []) => {
  insumos = -pesos
  piezas = ps
}
/** El registro real: con una llave que ya existe devuelve esa póliza; si no, la guarda. */
const registrar = async (_venueId: string, input: { lines: Linea[]; idempotencyKey: string }) => {
  const ya = libro.find(e => e.key === input.idempotencyKey)
  if (ya) return ya
  const e = asientoDe(input.lines, input.idempotencyKey)
  libro.push(e)
  return e
}
/** Otra generación registra ESTA llave, por este importe, justo antes que nosotros. */
const seAdelantaOtra = (delta: number) =>
  mPost.mockImplementationOnce(async (_v: string, input: { idempotencyKey: string }) => {
    libro.push(nueva(delta, input.idempotencyKey))
    return libro[libro.length - 1]
  })
const asiento = (i = 0) => mPost.mock.calls[i][1]
const renglon = (entry: { lines: Linea[] }, descripcion: string) => entry.lines.find(l => l.description === descripcion)!
const gen = () => generateCogsPolicyForVenue('v1', '2026-06')

beforeEach(() => {
  jest.clearAllMocks()
  libro = []
  insumos = 0
  piezas = []
  regresoDeInsumos = 0
  regresoDePiezas = 0
  guardadoDeInsumos = 0
  guardadoDePiezas = 0
  mScope.mockResolvedValue({ organizationId: 'o1', rfc: 'RFC' })
  mMappings.mockResolvedValue(mappings())
  p.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
  p.rawMaterialMovement.aggregate.mockResolvedValue({ _sum: { costImpact: D(0) } })
  p.inventoryMovement.findMany.mockResolvedValue([])
  p.$transaction.mockImplementation(async (consultas: Array<Promise<unknown>>) => Promise.all(consultas))
  p.$queryRaw.mockImplementation(async (sql: TemplateStringsArray) => {
    const texto = sql.join('')
    const insumo = texto.includes('"RawMaterialMovement"')
    // Los regresos: los insumos se ligan por su reembolso; las piezas, por el vale CUSTOMER_RETURN. Los de D33 traen su costo.
    if (texto.includes('"Payment"') || texto.includes("'CUSTOMER_RETURN'")) {
      const guardado = insumo ? !texto.includes('"postingLineId" IS NULL') : texto.includes('"unitCost" IS NOT NULL')
      if (guardado) return [{ total: D(insumo ? guardadoDeInsumos : guardadoDePiezas) }]
      return [{ total: D(insumo ? regresoDeInsumos : regresoDePiezas) }]
    }
    return insumo ? [{ total: D(insumos) }] : piezas
  })
  p.journalEntry.count.mockImplementation(async () => libro.length)
  p.journalLine.aggregate.mockImplementation(async () => {
    const r = vigentes().flatMap(e => e.lines.filter(l => l.description === COSTO))
    return { _sum: { debitCents: r.reduce((s, l) => s + l.debitCents, 0), creditCents: r.reduce((s, l) => s + l.creditCents, 0) } }
  })
  p.journalEntry.aggregate.mockImplementation(async () => ({
    _sum: {
      totalDebitCents: vigentes()
        .filter(e => !e.lines.some(l => l.description === COSTO))
        .reduce((s, e) => s + e.totalDebitCents, 0),
    },
  }))
  mPost.mockImplementation(registrar)
})

// La lectura hace SEIS consultas, todas ya sin lo cancelado: la suma de insumos, las piezas (una fila por movimiento), lo que
// regresó al almacén por un reembolso de antes de D33, de insumos y de piezas, al costo con que salió (hz:fadcb147:D30), y lo que
// regresó con su costo guardado (hz:fadcb147:D33).
const leido = (
  costImpact: number,
  piezas: Array<{ quantity: Prisma.Decimal; unitCost: Prisma.Decimal | null }> = [],
  regreso: { insumos?: number | null; piezas?: number | null; guardadoInsumos?: number | null; guardadoPiezas?: number | null } = {},
) =>
  p.$queryRaw
    .mockResolvedValueOnce([{ total: D(costImpact) }])
    .mockResolvedValueOnce(piezas)
    .mockResolvedValueOnce([{ total: regreso.insumos === null ? null : D(regreso.insumos ?? 0) }])
    .mockResolvedValueOnce([{ total: regreso.piezas === null ? null : D(regreso.piezas ?? 0) }])
    .mockResolvedValueOnce([{ total: regreso.guardadoInsumos === null ? null : D(regreso.guardadoInsumos ?? 0) }])
    .mockResolvedValueOnce([{ total: regreso.guardadoPiezas === null ? null : D(regreso.guardadoPiezas ?? 0) }])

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
  it('🔴 no resta entre dos lecturas: sólo usa las consultas que ya vienen sin lo cancelado', async () => {
    leido(-300, [{ quantity: D(-4), unitCost: D(25) }])
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(40000)
    expect(p.$queryRaw).toHaveBeenCalledTimes(6)
    // Codex código r1 #2 de hz:7dc9092c:D5: todas en UNA foto de la base (también los regresos de D30).
    expect(p.$transaction).toHaveBeenCalledWith(expect.any(Array), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
    expect(p.rawMaterialMovement.aggregate).not.toHaveBeenCalled()
    expect(p.inventoryMovement.findMany).not.toHaveBeenCalled()
  })

  // Restar en JavaScript (1.105 − 1) × 100 daba 10.4999… ⇒ 10. La base suma sólo lo válido (0.105) ⇒ 11, como antes del cambio.
  it('🔴 el medio centavo de lo válido no se pierde por una cancelación: 0.105 ⇒ 11 centavos', async () => {
    leido(-0.105)
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(11)
  })

  it('regresión: una consulta sin filas no rompe el cálculo', async () => {
    for (let i = 0; i < 6; i++) p.$queryRaw.mockResolvedValueOnce([])
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(0)
  })

  // hz:fadcb147:D30 — qué regresó y a qué costo salió lo decide la consulta, probada contra Postgres en
  // tests/integration/inventory/costoDeLoDevuelto.integration.test.ts. Aquí se fija la cuenta.
  it('🔴 venta de 2 piezas a $40 y 1 regresa con «Reabastecer»: el costo queda en $40', async () => {
    leido(0, [{ quantity: D(-2), unitCost: D(40) }], { piezas: 40 })
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(4000)
  })

  it('🔴 el insumo que regresa resta su costo de salida', async () => {
    leido(-100, [], { insumos: 50 })
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(5000)
  })

  it('🔴 un mes con sólo regresos de ventas anteriores lee el costo en negativo (no se pierde)', async () => {
    leido(0, [], { piezas: 40, insumos: 10 })
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(-5000)
  })

  it('las salidas siguen sin bajar de 0 por sí solas, como antes; el regreso se resta aparte', async () => {
    leido(5, [], { piezas: 1 }) // un USAGE con costImpact positivo (dato raro) no le quita costo a nadie
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(-100)
  })

  it('el regreso se redondea una vez, a medio centavo hacia arriba: $0.105 ⇒ 11 centavos', async () => {
    leido(-1, [], { insumos: 0.105 })
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(89)
  })

  it('sin regresos (suma vacía) da lo de siempre', async () => {
    leido(-100, [{ quantity: D(-1), unitCost: D(20) }], { insumos: null, piezas: null, guardadoInsumos: null, guardadoPiezas: null })
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(12000)
  })

  // hz:fadcb147:D33 — el costo lo guarda quien escribe el regreso; aquí sólo se suma, junto con los de antes de D33.
  it('🔴 D33 · lo que regresó con su costo guardado se resta junto con lo de antes, redondeado una vez por tipo', async () => {
    leido(-100, [{ quantity: D(-2), unitCost: D(40) }], { insumos: 10.0025, guardadoInsumos: 20.0025, piezas: 15, guardadoPiezas: 25 })
    // 100 + 80 − round(30.005) − 40 = 100 + 80 − 30.01 − 40
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(10999)
  })
})

// hz:77bc0e80:D41 (L1) — lotes con importe. Qué regreso trae crédito y cuál cuenta en el periodo lo deciden las consultas, probadas
// contra Postgres en tests/integration/inventory/lotesConImporte.regresos.integration.test.ts. Aquí, las dos mitades del interruptor.
describe('computePeriodCogsCents con lotes con importe (L1)', () => {
  /** El SQL completo de cada consulta, con sus fragmentos. */
  const textos = () =>
    p.$queryRaw.mock.calls.map((c: unknown[]) => Prisma.sql(c[0] as readonly string[], ...(c.slice(1) as Prisma.Sql[])).sql)
  afterEach(() => fijarInterruptorDeLotes(null))

  it('🔴 apagado: las seis consultas de hoy, sin nombrar el crédito del regreso', async () => {
    fijarInterruptorDeLotes(null)
    leido(-100, [], { insumos: 10, guardadoInsumos: 20 })
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(7000)
    expect(p.$queryRaw).toHaveBeenCalledTimes(6)
    expect(textos().some((t: string) => t.includes('cogsCredit'))).toBe(false)
  })

  it('🔴 prendido: los regresos de hoy sin crédito guardado, más una séptima consulta con los créditos, en la misma foto', async () => {
    fijarInterruptorDeLotes(new Date())
    leido(-100, [], { insumos: 10, guardadoInsumos: 20 })
    p.$queryRaw.mockResolvedValueOnce([{ total: D(55.01) }])
    // 100 − round(10 + 20 + 55.01) = 100 − 85.01
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(1499)
    expect(p.$queryRaw).toHaveBeenCalledTimes(7)
    const t = textos()
    expect(t[2]).toContain('"cogsCredit" IS NULL') // D30 de una venta de antes
    expect(t[4]).toContain('"cogsCredit" IS NULL') // D33 de una venta de antes
    expect(t[6]).toContain('SUM(r."cogsCredit")')
    for (const i of [0, 1, 3, 5]) expect(t[i]).not.toContain('cogsCredit')
    expect(p.$transaction).toHaveBeenCalledWith(expect.any(Array), { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead })
  })

  it('prendido sin créditos en el periodo (suma vacía) da lo de hoy', async () => {
    fijarInterruptorDeLotes(new Date())
    leido(-100, [], { insumos: 10 })
    p.$queryRaw.mockResolvedValueOnce([{ total: null }])
    expect(await computePeriodCogsCents('v1', new Date(), new Date())).toBe(9000)
  })
})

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
    costo(300)
    expect(await gen()).toEqual({ posted: true, cogsCents: 30000 })
    expect(mPost).toHaveBeenCalledTimes(1)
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
    costo(300, [{ quantity: D(-4), unitCost: D(25) }])
    expect(await gen()).toEqual({ posted: true, cogsCents: 40000 })
    expect(p.rawMaterialMovement.aggregate).not.toHaveBeenCalled()
    expect(p.inventoryMovement.findMany).not.toHaveBeenCalled()
  })

  it('🔴 lo ya registrado se cuenta SÓLO en las pólizas de esta sucursal y este periodo (otra sucursal del mismo RFC no cuenta)', async () => {
    costo(300)
    await gen()
    const suyas = {
      organizationId: 'o1',
      rfc: 'RFC',
      source: 'COGS',
      period: '2026-06',
      idempotencyKey: { startsWith: 'cogs:v1:2026-06:' },
    }
    expect(p.journalEntry.count).toHaveBeenCalledWith({ where: suyas })
    expect(p.journalLine.aggregate).toHaveBeenCalledWith(
      expect.objectContaining({ where: { description: COSTO, journalEntry: { ...suyas, status: { not: 'CANCELLED' } } } }),
    )
  })

  it('ya había una póliza parcial (llave vieja por total) → registra sólo lo nuevo, con la llave siguiente', async () => {
    libro = [vieja(20000)]
    costo(300)
    expect(await gen()).toEqual({ posted: true, cogsCents: 30000 })
    expect(renglon(asiento(), COSTO).debitCents).toBe(10000)
    expect(asiento().idempotencyKey).toBe('cogs:v1:2026-06:n1')
  })

  it('🔴 el costo BAJÓ (pedido cancelado o mercancía devuelta) → ajuste: DEBE Inventario / HABER Costo de ventas por la diferencia', async () => {
    libro = [vieja(30000)]
    costo(250)
    expect(await gen()).toEqual({ posted: true, cogsCents: 25000 })
    const e = asiento()
    expect(e.concept).toBe('Ajuste de costo de ventas 2026-06 (inventario devuelto por cancelaciones o reembolsos)')
    expect(e.idempotencyKey).toBe('cogs:v1:2026-06:n1')
    expect(e.lines).toEqual([
      { ledgerAccountId: 'acc:INV', debitCents: 5000, creditCents: 0, description: INVENTARIO },
      { ledgerAccountId: 'acc:COGS', debitCents: 0, creditCents: 5000, description: COSTO },
    ])
    expect(enLibro()).toBe(25000)
  })

  it('🔴 sube-baja-sube: lo registrado también cuenta los ajustes y la llave nunca se repite', async () => {
    libro = [vieja(30000), nueva(-5000, 'cogs:v1:2026-06:n1')] // 300 − 50 = 250 registrados
    costo(400)
    await gen()
    expect(renglon(asiento(), COSTO).debitCents).toBe(15000)
    expect(asiento().idempotencyKey).toBe('cogs:v1:2026-06:n2')
  })

  it('una póliza CANCELADA no cuenta como registrada, pero su llave sí (nunca se repite)', async () => {
    libro = [{ ...vieja(30000), status: 'CANCELLED' }]
    costo(300)
    await gen()
    expect(renglon(asiento(), COSTO).debitCents).toBe(30000)
    expect(asiento().idempotencyKey).toBe('cogs:v1:2026-06:n1')
  })

  it('🔴 todo se canceló (costo $0 con algo registrado) → se revierte lo registrado', async () => {
    libro = [vieja(30000)]
    expect(await gen()).toEqual({ posted: true, cogsCents: 0 })
    expect(renglon(asiento(), COSTO).creditCents).toBe(30000)
  })

  // hz:fadcb147:D30 — un mes en que sólo regresó mercancía de meses anteriores: el inventario vuelve a su cuenta.
  it('🔴 un mes con sólo regresos → ajuste por lo que volvió: DEBE Inventario / HABER Costo de ventas', async () => {
    regresoDePiezas = 40
    expect(await gen()).toEqual({ posted: true, cogsCents: -4000 })
    expect(asiento().lines).toEqual([
      { ledgerAccountId: 'acc:INV', debitCents: 4000, creditCents: 0, description: INVENTARIO },
      { ledgerAccountId: 'acc:COGS', debitCents: 0, creditCents: 4000, description: COSTO },
    ])
    expect(enLibro()).toBe(-4000)
  })

  it('sin cambios → upToDate, no postea (también con la llave vieja por total)', async () => {
    libro = [vieja(30000)]
    costo(300)
    expect(await gen()).toEqual({ posted: false, cogsCents: 30000, reason: 'upToDate' })
    expect(mPost).not.toHaveBeenCalled()
  })

  // Codex código r1 #4: con un tope de 500 la póliza 501 todavía entraba y después el mes ya no se podía ajustar.
  it('🔴 sin tope de pólizas: lo registrado se suma en la base aunque la sucursal lleve 600 en el mes', async () => {
    libro = Array.from({ length: 600 }, (_, i) => nueva(100, `cogs:v1:2026-06:n${i}`))
    costo(700)
    expect(await gen()).toEqual({ posted: true, cogsCents: 70000 })
    expect(asiento().idempotencyKey).toBe('cogs:v1:2026-06:n600')
    expect(renglon(asiento(), COSTO).debitCents).toBe(10000)
  })

  it('🔴 lo registrado se lee ANTES que el costo: si otra generación registra entre medio, choca con su llave', async () => {
    costo(300)
    await gen()
    expect(p.journalEntry.count.mock.invocationCallOrder[0]).toBeLessThan(p.$queryRaw.mock.invocationCallOrder[0])
  })

  it('🔴 la llave ya la usó otra generación con otro importe → vuelve a leer y registra sólo lo que falta', async () => {
    costo(300)
    seAdelantaOtra(20000)
    expect(await gen()).toEqual({ posted: true, cogsCents: 30000 })
    expect(mPost).toHaveBeenCalledTimes(2)
    expect(asiento(1).idempotencyKey).toBe('cogs:v1:2026-06:n1')
    expect(renglon(asiento(1), COSTO).debitCents).toBe(10000)
    expect(enLibro()).toBe(30000)
  })

  it('la llave devuelve una póliza con el mismo importe y sentido → generada, sin repetir', async () => {
    costo(300)
    seAdelantaOtra(30000)
    expect(await gen()).toEqual({ posted: true, cogsCents: 30000 })
    expect(mPost).toHaveBeenCalledTimes(1)
    expect(libro).toHaveLength(1)
  })

  // Codex código r1 #1: A calcula un ajuste de −$20; antes de que lo guarde, una venta sube el costo $20 y B ve «al día».
  it('🔴 una venta que entra mientras se registra el ajuste: tras registrar se vuelve a leer y el libro termina igual al panel', async () => {
    libro = [vieja(10000)]
    costo(80)
    mPost.mockImplementationOnce(async (v: string, input: { lines: Linea[]; idempotencyKey: string }) => {
      costo(100) // la CAJERA cobra otra venta justo ahora
      return registrar(v, input)
    })
    expect(await gen()).toEqual({ posted: true, cogsCents: 10000 })
    expect(enLibro()).toBe(10000)
    expect(libro.map(e => e.key)).toEqual(['cogs:v1:2026-06:t10000', 'cogs:v1:2026-06:n1', 'cogs:v1:2026-06:n2'])
  })

  // Codex código r1 #6: el registro rechaza si el RFC de la sucursal ya no es con el que se calculó.
  it('🔴 el registro recibe el RFC con el que se calculó, para no escribir en el libro de otro RFC', async () => {
    costo(300)
    await gen()
    expect(mPost.mock.calls[0][3]).toEqual({ organizationId: 'o1', rfc: 'RFC' })
  })

  // Codex código r2 #1: la última póliza también se vuelve a leer antes de salir.
  it('🔴 tres ventas se cruzan con los tres primeros ajustes: la cuarta póliza se comprueba y el libro termina cuadrado', async () => {
    costo(100)
    let n = 0
    mPost.mockImplementation(async (v: string, input: { lines: Linea[]; idempotencyKey: string }) => {
      n++
      if (n <= 3) costo(100 + 10 * n) // la CAJERA cobra otra venta mientras se registra
      return registrar(v, input)
    })
    expect(await gen()).toEqual({ posted: true, cogsCents: 13000 })
    expect(mPost).toHaveBeenCalledTimes(4)
    expect(enLibro()).toBe(13000)
  })

  // Codex código r2 #2: si un ajuste posterior se rechaza (otro contador cerró el mes), no se esconde el que ya quedó.
  it('🔴 un error después de registrar una póliza no la esconde: sale «generada»', async () => {
    costo(100)
    mPost
      .mockImplementationOnce(async (v: string, input: { lines: Linea[]; idempotencyKey: string }) => {
        costo(120)
        return registrar(v, input)
      })
      .mockRejectedValueOnce(new Error('El periodo 2026-06 está cerrado.'))
    expect(await gen()).toEqual({ posted: true, cogsCents: 12000, reason: 'concurrentGeneration' })
    expect(enLibro()).toBe(10000)
  })

  it('si cada vuelta se cruza con otra generación → no registra más y lo dice', async () => {
    costo(300)
    mPost.mockResolvedValue(nueva(1, 'ajena')) // siempre devuelve una póliza que no es la nuestra
    expect(await gen()).toEqual({ posted: false, cogsCents: 30000, reason: 'concurrentGeneration' })
    expect(mPost).toHaveBeenCalledTimes(4) // registra a lo más 4 veces; la quinta lectura sólo confirma
  })

  it('mes cerrado: el error del registro sube tal cual (el generador de pólizas del mes lo anota y sigue)', async () => {
    libro = [vieja(30000)]
    costo(250)
    mPost.mockRejectedValueOnce(new Error('El periodo 2026-06 está cerrado.'))
    await expect(gen()).rejects.toThrow('cerrado')
  })
})
