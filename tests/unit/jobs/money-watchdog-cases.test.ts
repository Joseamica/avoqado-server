/**
 * Bandeja de casos de dinero (hz:38974bf4:D2): el vigilante, además de gritar, deja un caso por problema.
 * Lo que estas pruebas fijan: cada regla tiene su categoría, y una falla al abrir casos NUNCA esconde las alertas 🚨 ni
 * frena al siguiente paso (el escalado de vencidos).
 */
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { MoneyIntegrityWatchdogJob, buildWatchdogSql, TRIAGED_AWAITING_THIRD_PARTY } from '@/jobs/money-integrity-watchdog.job'
import * as casos from '@/jobs/money-watchdog-cases'
import { LEGACY_INVENTORY_NOTICE } from '@/jobs/money-integrity-watchdog-legacy'

jest.mock('@/utils/prismaClient', () => {
  const db: Record<string, unknown> = {
    $queryRawUnsafe: jest.fn(),
    $executeRawUnsafe: jest.fn(),
    moneyAnomaly: { createMany: jest.fn() },
  }
  db.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(db))
  return { __esModule: true, default: db }
})
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

const db = prisma as unknown as {
  $queryRawUnsafe: jest.Mock
  $executeRawUnsafe: jest.Mock
  $transaction: jest.Mock
  moneyAnomaly: { createMany: jest.Mock }
}
const info = logger.info as jest.Mock
const error = logger.error as jest.Mock
const NOW = new Date('2026-12-09T18:17:00Z')

const SIETE: Record<string, string> = {
  'TOTAL NEGATIVO': 'WATCHDOG_NEGATIVE_TOTAL',
  'DESCUENTO EXCEDE EL CONSUMO': 'WATCHDOG_DISCOUNT_EXCEEDS',
  'PROPINA NO CUADRA': 'WATCHDOG_TIP_MISMATCH',
  SOBREPAGO: 'WATCHDOG_OVERPAYMENT',
  'ORDEN PAGADA SIN COBRO': 'WATCHDOG_PAID_WITHOUT_PAYMENT',
  'PAGADA PERO ABIERTA': 'WATCHDOG_PAID_BUT_OPEN',
  'ORDEN SIN VALE DE INVENTARIO': 'WATCHDOG_MISSING_INVENTORY_POSTING',
}

const candidato = (n: string, extra: Partial<casos.CandidatoDelVigilante> = {}): casos.CandidatoDelVigilante => ({
  check: 'SOBREPAGO',
  category: 'WATCHDOG_OVERPAYMENT',
  venue: 'Sucursal',
  venue_id: 'venue',
  order_id: `orden-${n}`,
  order_number: null,
  detalle: 'exceso=50.00',
  monto: '50.00',
  ultimo_cobro: 'p1',
  llave: `vigilante:orden-${n}:p1`,
  caso_abierto: null,
  ...extra,
})

beforeEach(() => {
  jest.restoreAllMocks()
  for (const m of [db.$queryRawUnsafe, db.$executeRawUnsafe, db.moneyAnomaly.createMany, info, error]) m.mockReset()
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db))
})

describe('casos del vigilante · la consulta', () => {
  it('maps check→category (the 7 rules, nothing else)', () => {
    expect(casos.CATEGORIA_DEL_VIGILANTE).toEqual(SIETE)
    const { casos: sql } = buildWatchdogSql(NOW)
    for (const [check, categoria] of Object.entries(SIETE)) expect(sql).toContain(`WHEN '${check}' THEN '${categoria}'`)
    // El aviso histórico de inventario es WARN, no un caso.
    expect(sql).not.toContain(`WHEN '${LEGACY_INVENTORY_NOTICE}'`)
  })

  it('every rule the CTE names has a category (an 8th rule cannot silently skip the inbox)', () => {
    const { counts } = buildWatchdogSql(NOW)
    const nombradas = [...counts.matchAll(/SELECT (?:CASE WHEN [\s\S]*? ELSE )?'([A-ZÁÉÍÓÚÑ ]+)'(?: END)?(?: AS "check")?, v\.name/g)].map(
      m => m[1],
    )
    expect(nombradas.sort()).toEqual(Object.keys(SIETE).sort())
  })

  it('excludes triaged orders, has no 24 h window and is bounded (LIMIT 1000)', () => {
    const { casos: sql } = buildWatchdogSql(NOW)
    for (const id of Object.keys(TRIAGED_AWAITING_THIRD_PARTY)) expect(sql).toContain(`'${id}'`)
    expect(sql).toMatch(/ORDER BY order_id, "check"\s+LIMIT 1000/)
    // `reciente` (la ventana de 24 h de la alarma) nace en `w` y la consulta de casos nunca la vuelve a mirar.
    expect(sql.split('AS reciente')[1]).not.toContain('reciente')
  })
})

describe('abrirCasosPorDetectores', () => {
  it('one detector failing does not stop the rest (the overdue escalation still runs)', async () => {
    db.moneyAnomaly.createMany.mockRejectedValue(new Error('base caída'))
    db.$queryRawUnsafe.mockResolvedValue([])

    const r = await casos.abrirCasosPorDetectores([candidato('a')])

    expect(r).toEqual({})
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] vigilante', expect.objectContaining({ error: 'base caída' }))
    // El escalado de vencidos sí corrió.
    expect(db.$queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE OF m SKIP LOCKED'))
  })

  it('a failed read of the watchdog cases is reported and the escalation still runs', async () => {
    db.$queryRawUnsafe.mockResolvedValue([])
    await casos.abrirCasosPorDetectores(new Error('lectura rota'))
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] vigilante', expect.objectContaining({ error: 'lectura rota' }))
    expect(db.$queryRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('FOR UPDATE OF m SKIP LOCKED'))
  })

  it('a failing escalation is reported and does not erase what was opened', async () => {
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    db.$queryRawUnsafe.mockRejectedValue(new Error('candado'))
    await expect(casos.abrirCasosPorDetectores([candidato('a')])).resolves.toEqual({ vigilante: 1 })
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] vencidos', expect.objectContaining({ error: 'candado' }))
  })

  it('splits new findings (insert) from open cases (update) and sends the evidence', async () => {
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    db.$executeRawUnsafe.mockResolvedValue(1)
    db.$queryRawUnsafe.mockResolvedValue([])

    await casos.abrirCasosPorDetectores([candidato('nuevo'), candidato('viejo', { caso_abierto: 'm1', ultimo_cobro: 'p2' })])

    expect(db.moneyAnomaly.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          category: 'WATCHDOG_OVERPAYMENT',
          stripeEventId: 'vigilante:orden-nuevo:p1',
          venueId: 'venue',
          amount: '50.00',
          expectedState: { orderId: 'orden-nuevo', venueName: 'Sucursal' },
          observedState: { detalle: 'exceso=50.00', ultimoCobro: 'p1' },
        }),
      ],
      skipDuplicates: true,
    })
    const [sql, json] = db.$executeRawUnsafe.mock.calls[0]
    expect(sql).toContain('"resolvedAt" IS NULL')
    expect(JSON.parse(json)).toEqual([
      { id: 'm1', monto: '50.00', detalle: 'exceso=50.00', ultimo_cobro: 'p2', llave: 'vigilante:orden-viejo:p1' },
    ])
  })
})

describe('el vigilante con sus casos', () => {
  const sobrepago = { check: 'SOBREPAGO', venue: 'Sucursal', order_id: 'o1', detalle: 'cobrado=150 cuenta=100' }

  /** counts, details, la consulta de casos y (dentro del escalado) la de vencidos. */
  function arm(casosDelVigilante: unknown) {
    db.$queryRawUnsafe.mockResolvedValueOnce([{ check: 'SOBREPAGO', n: 1, reciente: true }]).mockResolvedValueOnce([sobrepago])
    if (casosDelVigilante instanceof Error) db.$queryRawUnsafe.mockRejectedValueOnce(casosDelVigilante)
    else db.$queryRawUnsafe.mockResolvedValueOnce(casosDelVigilante)
    db.$queryRawUnsafe.mockResolvedValueOnce([])
  }

  const esperado = { total: 1, mostrados: 1, porTipo: { SOBREPAGO: 1 } }

  it('reads counts, details and the cases in ONE RepeatableRead transaction', async () => {
    arm([])
    await new MoneyIntegrityWatchdogJob().runNow(NOW)
    expect(db.$transaction.mock.calls[0][1]).toEqual({ isolationLevel: 'RepeatableRead', timeout: 120_000, maxWait: 10_000 })
    expect(db.$queryRawUnsafe.mock.calls[2][0]).toBe(buildWatchdogSql(NOW).casos)
  })

  it('cases step failing does not hide alerts (same WatchdogRun, 🚨 lines still logged)', async () => {
    arm(new Error('la consulta de casos falló'))

    const r = await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(r).toEqual(esperado)
    expect(error).toHaveBeenCalledWith('🚨 [Money watchdog] SOBREPAGO', expect.objectContaining({ orderId: 'o1' }))
    expect(error).toHaveBeenCalledWith(expect.stringContaining('1 problema(s) de dinero'), expect.anything())
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] vigilante', expect.objectContaining({ error: 'la consulta de casos falló' }))
  })

  it('the whole cases step blowing up does not change the run either', async () => {
    arm([])
    jest.spyOn(casos, 'abrirCasosPorDetectores').mockRejectedValue(new Error('inesperado'))

    const r = await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(r).toEqual(esperado)
    expect(error).toHaveBeenCalledWith('🚨 [Money watchdog] SOBREPAGO', expect.anything())
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] La apertura de casos falló', expect.objectContaining({ error: 'inesperado' }))
  })

  it('one info line when a case opened', async () => {
    arm([candidato('o1')])
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

    await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(info).toHaveBeenCalledWith('💰 [Casos de dinero] abiertos', { porDetector: { vigilante: 1 } })
  })

  it('no info line when nothing opened', async () => {
    arm([])
    await new MoneyIntegrityWatchdogJob().runNow(NOW)
    expect(info.mock.calls.some(([m]) => String(m).includes('[Casos de dinero]'))).toBe(false)
  })

  it('a failed watchdog read still runs the overdue escalation', async () => {
    db.$queryRawUnsafe.mockRejectedValueOnce(new Error('connection lost')).mockResolvedValueOnce([])

    await expect(new MoneyIntegrityWatchdogJob().runNow(NOW)).resolves.toEqual({ total: 0, mostrados: 0, porTipo: {} })

    expect(error).toHaveBeenCalledWith('❌ [Money watchdog] La revisión falló', expect.anything())
    expect(db.$queryRawUnsafe).toHaveBeenLastCalledWith(expect.stringContaining('FOR UPDATE OF m SKIP LOCKED'))
  })
})
