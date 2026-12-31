/**
 * Bandeja de casos de dinero (hz:38974bf4:D2): el vigilante, además de gritar, deja un caso por problema.
 * Lo que estas pruebas fijan: cada regla tiene su categoría, y una falla al abrir casos NUNCA esconde las alertas 🚨 ni
 * frena al siguiente paso (el escalado de vencidos).
 */
import { readFileSync } from 'fs'
import { join } from 'path'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { MoneyIntegrityWatchdogJob, buildWatchdogSql, TRIAGED_AWAITING_THIRD_PARTY } from '@/jobs/money-integrity-watchdog.job'
import * as casos from '@/services/moneyCases/casosDelVigilante'
import { LEGACY_INVENTORY_NOTICE } from '@/jobs/money-integrity-watchdog-legacy'
import { LIMITE_DE_DEPOSITOS_RECHAZADOS_MS } from '@/services/moneyCases/depositosRechazados'
import { lockExistingOrderForPayment } from '@/services/shared/paymentShiftClaim'
import { recalcularCasoDelPaqueteEnTx } from '@/services/creditPacks/paqueteEnElFolio'
import { LIMITE_DE_ANTICIPOS_SIN_APLICAR_MS } from '@/services/moneyCases/anticiposSinAplicar'
import { ABONOS_POR_CORRIDA, LIMITE_DE_ABONOS_SIN_APLICAR_MS } from '@/services/moneyCases/abonosSinAplicar'
import { LIMITE_DE_PAGADOS_SIN_LLEGADA_MS, PAGADOS_SIN_LLEGADA_POR_CORRIDA } from '@/services/moneyCases/pagadosSinLlegada'
import { ALIVE_ORDER_EXCLUDED_STATUSES } from '@/services/reservation/createOrderFromReservation'

jest.mock('@/utils/prismaClient', () => {
  const db: Record<string, unknown> = {
    $queryRawUnsafe: jest.fn(),
    // hz:575c6f3a:D1: el detector de fichas eliminadas con dinero (su consulta va por $queryRaw); aquí no encuentra nada.
    $queryRaw: jest.fn(() => Promise.resolve([])),
    $executeRawUnsafe: jest.fn(),
    // hz:0e9fdf20:D1: el detector de anticipos sin respuesta lee la reserva y sus casos abiertos; aquí no hay ninguno.
    moneyAnomaly: { createMany: jest.fn(), findMany: async () => [] },
    reservation: { findMany: async () => [], fields: {} },
  }
  db.$transaction = jest.fn((fn: (tx: unknown) => unknown) => fn(db))
  return { __esModule: true, default: db }
})
jest.mock('@/services/tpv/blumon-webhook.service', () => ({
  __esModule: true,
  AVISO_DEL_MOTOR_SQL: 'e.motor',
  BLUMON_WEBHOOK_ERROR_REASONS: { ORPHANED: 'ORPHANED' },
}))
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))
// hz:433063d4:D18: los «Paquete sin respaldo» vencidos toman la cuenta antes que su caso.
jest.mock('@/services/shared/paymentShiftClaim', () => ({
  ORDER_LOCK_WAIT_BUDGET: { timeout: 15_000, maxWait: 5_000 },
  lockExistingOrderForPayment: jest.fn(),
}))
jest.mock('@/services/creditPacks/paqueteEnElFolio', () => ({
  CREDIT_PACK_UNBACKED: 'CREDIT_PACK_UNBACKED',
  recalcularCasoDelPaqueteEnTx: jest.fn(),
}))

const db = prisma as unknown as {
  $queryRawUnsafe: jest.Mock
  $executeRawUnsafe: jest.Mock
  $transaction: jest.Mock
  moneyAnomaly: { createMany: jest.Mock }
}
const info = logger.info as jest.Mock
/** Lo que devuelven los detectores de fuentes cuando no encuentran nada (hz:cf0cb7d8:D2, D1, D3 y D5). */
const FUENTES_EN_CERO = {
  tarjetasTardias: 0,
  aprobadosTardios: 0,
  blumonSinAviso: 0,
  blumonHuerfanos: 0,
  depositosRechazados: 0,
  cobrosEnSucursalSinVentas: 0,
  anticiposSinAplicar: 0,
  anticiposSinRespuesta: 0,
  abonosSinAplicar: 0,
  clientesEliminadosConDinero: 0,
  pagadosSinLlegada: 0,
  doblesDevoluciones: 0,
  ventasCobradasDosVeces: 0,
}
const error = logger.error as jest.Mock
const NOW = new Date('2026-12-09T18:17:00Z')

const OCHO: Record<string, string> = {
  'TOTAL NEGATIVO': 'WATCHDOG_NEGATIVE_TOTAL',
  'DESCUENTO EXCEDE EL CONSUMO': 'WATCHDOG_DISCOUNT_EXCEEDS',
  'DESCUENTO MAL REPARTIDO': 'WATCHDOG_DISCOUNT_SPLIT',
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
  llave_abierta: null,
  monto_abierto: null,
  ya_atendido: null,
  ...extra,
})

beforeEach(() => {
  jest.restoreAllMocks()
  for (const m of [db.$queryRawUnsafe, db.$executeRawUnsafe, db.moneyAnomaly.createMany, info, error]) m.mockReset()
  db.$transaction.mockImplementation((fn: (tx: unknown) => unknown) => fn(db))
})

describe('casos del vigilante · la consulta', () => {
  it('maps check→category (the 8 rules, nothing else)', () => {
    expect(casos.CATEGORIA_DEL_VIGILANTE).toEqual(OCHO)
    const { casos: sql } = buildWatchdogSql(NOW)
    for (const [check, categoria] of Object.entries(OCHO)) expect(sql).toContain(`WHEN '${check}' THEN '${categoria}'`)
    // El aviso histórico de inventario es WARN, no un caso.
    expect(sql).not.toContain(`WHEN '${LEGACY_INVENTORY_NOTICE}'`)
  })

  it('every rule the CTE names has a category (a 9th rule cannot silently skip the inbox)', () => {
    const { counts } = buildWatchdogSql(NOW)
    const nombradas = [...counts.matchAll(/SELECT (?:CASE WHEN [\s\S]*? ELSE )?'([A-ZÁÉÍÓÚÑ ]+)'(?: END)?(?: AS "check")?, v\.name/g)].map(
      m => m[1],
    )
    expect(nombradas.sort()).toEqual(Object.keys(OCHO).sort())
  })

  it('excludes triaged orders, has no 24 h window and is bounded (LIMIT 1000)', () => {
    const { casos: sql } = buildWatchdogSql(NOW)
    for (const id of Object.keys(TRIAGED_AWAITING_THIRD_PARTY)) expect(sql).toContain(`'${id}'`)
    expect(sql).toMatch(/ORDER BY order_id, "check"\s+LIMIT 1000/)
    // `reciente` (la ventana de 24 h de la alarma) nace en `w` y la consulta de casos nunca la vuelve a mirar.
    expect(sql.split('AS reciente')[1]).not.toContain('reciente')
  })
})

/**
 * El doble de la base contesta por CONSULTA (no por orden de llegada): así cada prueba dice qué devuelve cada lectura sin
 * depender de cuántas consultas haga el paso de casos (candado, relectura de abiertos, vencidos).
 */
const SQL = buildWatchdogSql(NOW)
function responder(r: {
  counts?: unknown
  details?: unknown
  casos?: unknown
  abiertos?: unknown
  vencidos?: unknown
  candado?: boolean
  cobros?: unknown
  tardias?: unknown
  aprobados?: unknown
  sinAviso?: unknown
  huerfanos?: unknown
  depositos?: unknown
  sucursal?: unknown
  paquetes?: unknown
  escaladoDelPaquete?: unknown
  anticipos?: unknown
  abonos?: unknown
  sinLlegada?: unknown
}) {
  const valor = (v: unknown) => (v instanceof Error ? Promise.reject(v) : Promise.resolve(v ?? []))
  db.$queryRawUnsafe.mockImplementation((sql: string, ...params: unknown[]) => {
    if (sql.includes('pg_try_advisory_xact_lock')) return Promise.resolve([{ ok: r.candado ?? true }])
    if (params[0] === 'CREDIT_PACK_UNBACKED' && sql.includes('FROM "MoneyAnomaly" m')) return valor(r.paquetes)
    if (sql.includes('SET "escalatedAt"') && sql.includes('RETURNING')) return valor(r.escaladoDelPaquete)
    if (sql.includes('FOR UPDATE OF m SKIP LOCKED')) return valor(r.vencidos)
    if (sql.includes("'sucursal-sin-ventas:'")) return valor(r.sucursal)
    if (sql.includes('anticipo.aplicado < res."depositAmount"')) return valor([])
    if (sql.includes('JOIN "Reservation" res')) return valor(r.anticipos)
    if (sql.includes('FROM "DepositoRecibido" d')) return valor(r.abonos)
    if (sql.includes('FROM "OnlineOrder" oo')) return valor(r.sinLlegada)
    if (sql.includes('FROM "ActivityLog" a'))
      return valor(params.includes('TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW') ? r.aprobados : r.tardias)
    if (sql.includes('FROM "ProviderEventLog" e') && sql.includes('errorReason')) return valor(r.huerfanos)
    if (sql.includes('FROM "Payment" p') && sql.includes('blumonWebhookReceived')) return valor(r.sinAviso)
    if (sql.includes('FROM "Reservation" r')) return valor(r.depositos)
    if (sql === SQL.casos) return valor(r.casos)
    if (sql === SQL.counts) return valor(r.counts)
    if (sql === SQL.details) return valor(r.details)
    if (sql.includes('= ANY($2::text[])')) return valor(r.abiertos)
    // El último cobro vigente de cada orden, releído bajo el candado. Por omisión, el mismo que vio la foto ('p1').
    if (sql.includes('unnest($1::text[])'))
      return valor(
        r.cobros ??
          (params[0] as string[]).map(order_id => ({ order_id, ultimo_cobro: 'p1', reembolsada: false, sobrepago: 'exceso=50.00' })),
      )
    return Promise.reject(new Error(`consulta inesperada: ${sql.slice(0, 60)}`))
  })
}
const consultas = () => db.$queryRawUnsafe.mock.calls.map(([sql]) => String(sql))
const escalo = () => consultas().some(sql => sql.includes('FOR UPDATE OF m SKIP LOCKED'))

describe('abrirCasosPorDetectores', () => {
  it('one detector failing does not stop the rest (the overdue escalation still runs)', async () => {
    responder({})
    db.moneyAnomaly.createMany.mockRejectedValue(new Error('base caída'))

    const r = await casos.abrirCasosPorDetectores([candidato('a')])

    expect(r).toEqual(FUENTES_EN_CERO)
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] vigilante', expect.objectContaining({ error: 'base caída' }))
    // Cada detector va en su punto de guardado: el que falla se deshace solo y el escalado sí corre.
    expect(db.$executeRawUnsafe).toHaveBeenCalledWith(expect.stringContaining('ROLLBACK TO SAVEPOINT'))
    expect(escalo()).toBe(true)
  })

  it('a failed read of the watchdog cases is reported and the escalation still runs', async () => {
    responder({})
    await casos.abrirCasosPorDetectores(new Error('lectura rota'))
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] vigilante', expect.objectContaining({ error: 'lectura rota' }))
    expect(escalo()).toBe(true)
  })

  it('a failing escalation is reported and does not erase what was opened', async () => {
    responder({ vencidos: new Error('candado') })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    await expect(casos.abrirCasosPorDetectores([candidato('a')])).resolves.toEqual({ vigilante: 1, ...FUENTES_EN_CERO })
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] vencidos', expect.objectContaining({ error: 'candado' }))
  })

  it('splits new findings (insert) from open cases (update) and sends the evidence', async () => {
    responder({
      cobros: [
        { order_id: 'orden-nuevo', ultimo_cobro: 'p1', reembolsada: false, sobrepago: 'exceso=50.00' },
        { order_id: 'orden-viejo', ultimo_cobro: 'p2', reembolsada: false, sobrepago: 'exceso=50.00' },
      ],
    })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    db.$executeRawUnsafe.mockResolvedValue(1)

    await casos.abrirCasosPorDetectores([
      candidato('nuevo', { ya_atendido: '20.00' }),
      candidato('viejo', { caso_abierto: 'm1', ultimo_cobro: 'p2', llave_abierta: 'vigilante:orden-viejo:p0', monto_abierto: '40.00' }),
    ])

    expect(db.moneyAnomaly.createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          category: 'WATCHDOG_OVERPAYMENT',
          stripeEventId: 'vigilante:orden-nuevo:p1',
          venueId: 'venue',
          amount: '50.00',
          expectedState: { orderId: 'orden-nuevo', venueName: 'Sucursal' },
          observedState: { detalle: 'exceso=50.00', ultimoCobro: 'p1', yaAtendido: '20.00' },
        }),
      ],
      skipDuplicates: true,
    })
    const [sql, json] = db.$executeRawUnsafe.mock.calls.find(([s]) => String(s).includes('jsonb_to_recordset'))!
    expect(sql).toContain('"resolvedAt" IS NULL')
    // Codex r3 #5: sólo si la fila sigue como se leyó (su llave y su monto); si otra corrida ya la movió, no la pisa.
    expect(sql).toContain('m."stripeEventId" = x.llave_leida')
    expect(sql).toContain('m.amount IS NOT DISTINCT FROM x.monto_leido')
    expect(JSON.parse(json)).toEqual([
      {
        id: 'm1',
        monto: '50.00',
        detalle: 'exceso=50.00',
        ultimo_cobro: 'p2',
        llave: 'vigilante:orden-viejo:p1',
        ya_atendido: null,
        llave_leida: 'vigilante:orden-viejo:p0',
        monto_leido: '40.00',
      },
    ])
  })

  it('a new finding whose order got an open case meanwhile (another run) is not inserted again', async () => {
    responder({ abiertos: [{ category: 'WATCHDOG_OVERPAYMENT', order_id: 'orden-nuevo' }] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

    await casos.abrirCasosPorDetectores([candidato('nuevo'), candidato('otro')])

    expect(db.moneyAnomaly.createMany.mock.calls[0][0].data.map((d: { stripeEventId: string }) => d.stripeEventId)).toEqual([
      'vigilante:orden-otro:p1',
    ])
  })

  it('a new finding whose order has a newer payment than the snapshot is not inserted (stale evidence)', async () => {
    responder({
      cobros: [
        { order_id: 'orden-viejo', ultimo_cobro: 'p2', sobrepago: 'exceso=50.00' },
        { order_id: 'orden-vigente', ultimo_cobro: 'p1', sobrepago: 'exceso=50.00' },
      ],
    })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

    await casos.abrirCasosPorDetectores([candidato('viejo'), candidato('vigente')])

    expect(db.moneyAnomaly.createMany.mock.calls[0][0].data.map((d: { stripeEventId: string }) => d.stripeEventId)).toEqual([
      'vigilante:orden-vigente:p1',
    ])
    // La relectura usa la MISMA definición de cobro que la consulta (completado y type <> 'REFUND').
    const relectura = consultas().find(sql => sql.includes('unnest($1::text[])'))!
    expect(relectura).toContain(`p.status = 'COMPLETED' AND p.type <> 'REFUND'`)
  })

  // Codex c-r14 #2: un «Cobro de más» abierto no se pone al día con una foto vieja; un caso abierto de otra regla, como siempre.
  it('an open overpayment is not updated when its account changed since the snapshot; other rules still are', async () => {
    responder({ cobros: [{ order_id: 'orden-viejo', ultimo_cobro: 'p1', reembolsada: false, sobrepago: 'exceso=10.00' }] })
    db.$executeRawUnsafe.mockResolvedValue(1)
    const abierto = (id: string) => ({ caso_abierto: id, llave_abierta: 'vigilante:x:p0', monto_abierto: '40.00' })

    await casos.abrirCasosPorDetectores([
      candidato('viejo', abierto('m1')),
      candidato('negativo', { ...abierto('m2'), check: 'TOTAL NEGATIVO', category: 'WATCHDOG_NEGATIVE_TOTAL' }),
    ])

    const [, json] = db.$executeRawUnsafe.mock.calls.find(([s]) => String(s).includes('jsonb_to_recordset'))!
    expect(JSON.parse(json).map((x: { id: string }) => x.id)).toEqual(['m2'])
  })

  // hz:80ad6cb1:D2 (founder 14-dic «A»): SOBREPAGO ya mira las cuentas con devolución. Bajo el candado vuelve a sacar su cuenta: si ya es
  // otra (un cobro movido, una devolución que reabre), la foto no vale; una cuenta con REFUND y los mismos números sí se escribe.
  it('an overpayment whose account changed since the snapshot is not inserted; a REFUND alone does not stop it', async () => {
    responder({
      cobros: [
        { order_id: 'orden-reabierta', ultimo_cobro: 'p1', reembolsada: true, sobrepago: 'exceso=10.00' },
        { order_id: 'orden-devuelta', ultimo_cobro: 'p1', reembolsada: true, sobrepago: 'exceso=50.00' },
        { order_id: 'orden-vigente', ultimo_cobro: 'p1', reembolsada: false, sobrepago: 'exceso=50.00' },
      ],
    })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 2 })

    await casos.abrirCasosPorDetectores([candidato('reabierta'), candidato('devuelta'), candidato('vigente')])

    expect(db.moneyAnomaly.createMany.mock.calls[0][0].data.map((d: { stripeEventId: string }) => d.stripeEventId)).toEqual([
      'vigilante:orden-devuelta:p1',
      'vigilante:orden-vigente:p1',
    ])
    const relectura = consultas().find(sql => sql.includes('unnest($1::text[])'))!
    expect(relectura).toContain(`r.type = 'REFUND'`)
    // La misma cuenta que la regla: si contaran distinto, la relectura frenaría una foto vigente.
    expect(relectura).toContain(casos.cuentaDelSobrepagoSql('ord'))
  })

  // Codex r6: con una devolución, sólo PROPINA NO CUADRA queda fuera (su propina descuadra por diseño). SOBREPAGO (desde «A») y las
  // demás reglas siguen valiendo con una devolución parcial: su caso SÍ se abre.
  it('a REFUND only makes the snapshot stale for PROPINA NO CUADRA; SOBREPAGO and other rules still open', async () => {
    responder({
      cobros: ['sobrepago', 'propina', 'sin-vale'].map(n => ({
        order_id: `orden-${n}`,
        ultimo_cobro: 'p1',
        reembolsada: true,
        // Sólo SOBREPAGO mira su cuenta: en las demás reglas su cambio no frena el caso (Codex c-r13 #3).
        sobrepago: n === 'sobrepago' ? 'exceso=50.00' : 'otra cuenta',
      })),
    })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 2 })

    await casos.abrirCasosPorDetectores([
      candidato('sobrepago'),
      candidato('propina', { check: 'PROPINA NO CUADRA', category: 'WATCHDOG_TIP_MISMATCH' }),
      candidato('sin-vale', { check: 'ORDEN SIN VALE DE INVENTARIO', category: 'WATCHDOG_MISSING_INVENTORY_POSTING' }),
    ])

    expect(db.moneyAnomaly.createMany.mock.calls[0][0].data.map((d: { stripeEventId: string }) => d.stripeEventId)).toEqual([
      'vigilante:orden-sobrepago:p1',
      'vigilante:orden-sin-vale:p1',
    ])
  })

  it('🔴 another run holds the lock → no case opened, no escalation, one info line', async () => {
    responder({ candado: false })

    await expect(casos.abrirCasosPorDetectores([candidato('a')])).resolves.toEqual({})

    expect(db.moneyAnomaly.createMany).not.toHaveBeenCalled()
    expect(db.$executeRawUnsafe.mock.calls.map(([sql]) => sql)).toEqual(['SET LOCAL statement_timeout = 55000'])
    expect(escalo()).toBe(false)
    expect(info).toHaveBeenCalledWith(expect.stringContaining('otra corrida'))
    expect(consultas()[0]).toContain(`pg_try_advisory_xact_lock(${casos.CANDADO_DE_LOS_CASOS})`)
  })
})

describe('el vigilante con sus casos', () => {
  const sobrepago = { check: 'SOBREPAGO', venue: 'Sucursal', order_id: 'o1', detalle: 'cobrado=150 cuenta=100' }
  const alertas = { counts: [{ check: 'SOBREPAGO', n: 1, reciente: true }], details: [sobrepago] }
  const esperado = { total: 1, mostrados: 1, porTipo: { SOBREPAGO: 1 } }

  function alertasLogueadas() {
    expect(error).toHaveBeenCalledWith('🚨 [Money watchdog] SOBREPAGO', expect.objectContaining({ orderId: 'o1' }))
    expect(error).toHaveBeenCalledWith(expect.stringContaining('1 problema(s) de dinero'), expect.anything())
  }

  it('reads counts, details and the cases in ONE RepeatableRead transaction', async () => {
    responder({ ...alertas })
    await new MoneyIntegrityWatchdogJob().runNow(NOW)
    expect(db.$transaction.mock.calls[0][1]).toEqual({ isolationLevel: 'RepeatableRead', timeout: 120_000, maxWait: 10_000 })
    expect(consultas().slice(0, 3)).toEqual([SQL.counts, SQL.details, SQL.casos])
    // 🔴 El tope de la transacción de Prisma no corta una consulta que ya corre: lo corta Postgres, y es lo primero.
    expect(db.$executeRawUnsafe.mock.calls[0][0]).toBe('SET LOCAL statement_timeout = 110000')
    expect(db.$executeRawUnsafe.mock.invocationCallOrder[0]).toBeLessThan(db.$queryRawUnsafe.mock.invocationCallOrder[0])
  })

  it('the case step also caps its statements first (55 s)', async () => {
    responder({})
    await casos.abrirCasosPorDetectores([])
    expect(db.$executeRawUnsafe.mock.calls[0][0]).toBe('SET LOCAL statement_timeout = 55000')
    expect(db.$executeRawUnsafe.mock.invocationCallOrder[0]).toBeLessThan(db.$queryRawUnsafe.mock.invocationCallOrder[0])
  })

  it('if the fallback also fails, the original error of the shared read is logged too (one line)', async () => {
    responder({ counts: new Error('connection lost') })
    db.$transaction.mockImplementationOnce(() => Promise.reject(new Error('lectura compartida rota')))

    await expect(new MoneyIntegrityWatchdogJob().runNow(NOW)).resolves.toEqual({ total: 0, mostrados: 0, porTipo: {} })

    const primero = error.mock.calls.filter(([, meta]) => meta?.error === 'lectura compartida rota')
    expect(primero).toHaveLength(1)
    expect(primero[0][0]).toContain('[Money watchdog]')
    expect(error).toHaveBeenCalledWith('❌ [Money watchdog] La revisión falló', expect.objectContaining({ error: 'connection lost' }))
  })

  it('cases step failing does not hide alerts (same WatchdogRun, 🚨 lines still logged)', async () => {
    responder({ ...alertas, casos: new Error('la consulta de casos falló') })

    const r = await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(r).toEqual(esperado)
    alertasLogueadas()
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] vigilante', expect.objectContaining({ error: 'la consulta de casos falló' }))
  })

  it('🔴 the shared transaction rejects (timeout, serialization, pool) → alerts read as before, same WatchdogRun', async () => {
    responder({ ...alertas })
    db.$transaction.mockImplementationOnce(() => Promise.reject(new Error('Transaction already closed: timeout')))

    const r = await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(r).toEqual(esperado)
    alertasLogueadas()
    // Las lecturas de las alertas corrieron fuera de la transacción, como antes del cambio.
    expect(consultas().slice(0, 2)).toEqual([SQL.counts, SQL.details])
    expect(error).toHaveBeenCalledWith(
      '❌ [Casos de dinero] vigilante',
      expect.objectContaining({ error: expect.stringContaining('timeout') }),
    )
  })

  it('the whole cases step blowing up does not change the run either', async () => {
    responder({ ...alertas })
    jest.spyOn(casos, 'abrirCasosPorDetectores').mockRejectedValue(new Error('inesperado'))

    const r = await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(r).toEqual(esperado)
    alertasLogueadas()
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] La apertura de casos falló', expect.objectContaining({ error: 'inesperado' }))
  })

  it('another run holding the lock leaves the alerts untouched', async () => {
    responder({ ...alertas, casos: [candidato('o1')], candado: false })

    const r = await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(r).toEqual(esperado)
    alertasLogueadas()
    expect(db.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })

  it('one info line when a case opened', async () => {
    responder({ ...alertas, casos: [candidato('o1')] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

    await new MoneyIntegrityWatchdogJob().runNow(NOW)

    expect(info).toHaveBeenCalledWith('💰 [Casos de dinero] abiertos', { porDetector: { vigilante: 1, ...FUENTES_EN_CERO } })
  })

  it('no info line when nothing opened', async () => {
    responder({ ...alertas })
    await new MoneyIntegrityWatchdogJob().runNow(NOW)
    expect(info.mock.calls.some(([m]) => String(m).includes('[Casos de dinero]'))).toBe(false)
  })

  it('a failed watchdog read still runs the overdue escalation', async () => {
    responder({ counts: new Error('connection lost') })

    await expect(new MoneyIntegrityWatchdogJob().runNow(NOW)).resolves.toEqual({ total: 0, mostrados: 0, porTipo: {} })

    expect(error).toHaveBeenCalledWith('❌ [Money watchdog] La revisión falló', expect.anything())
    expect(escalo()).toBe(true)
  })
})

describe('hz:433063d4:D18 · «Paquete sin respaldo» vencidos: la cuenta antes que el caso', () => {
  const lock = lockExistingOrderForPayment as jest.Mock
  const recalcular = recalcularCasoDelPaqueteEnTx as jest.Mock
  beforeEach(() => {
    lock.mockReset().mockResolvedValue(true)
    recalcular.mockReset()
  })
  const vencido = { id: 'caso-1', venue_id: 'venue', order_id: 'orden-1' }
  /** La fila que devuelve el UPDATE … RETURNING, y cómo sale en la línea 🚨 (el monto en texto, como el lote general). */
  const fila = (id: string) => ({ id, category: 'CREDIT_PACK_UNBACKED', amount: { toFixed: () => '900.00' } })
  const enLaAlerta = (id: string) => ({ casos: [{ id, category: 'CREDIT_PACK_UNBACKED', amount: '900.00' }] })

  it('el lote general de vencidos (que toma la fila del caso sin su cuenta) los deja fuera', async () => {
    responder({})
    await casos.abrirCasosPorDetectores([])
    const sql = consultas().find(q => q.includes('FOR UPDATE OF m SKIP LOCKED')) ?? ''
    expect(sql).toContain(`AND m.category <> 'CREDIT_PACK_UNBACKED'`)
  })

  it('lee sus candidatos SIN bloquear y, por cada uno, toma la cuenta y después recalcula el caso; si cerró, no escala', async () => {
    responder({ paquetes: [vencido] })
    recalcular.mockResolvedValue('CERRADO')

    await expect(casos.revisarCasosVencidosDelPaquete()).resolves.toEqual({ cerrados: 1, escalados: 0 })

    const lectura = consultas().find(q => q.includes('m.category = $1')) ?? ''
    expect(lectura).not.toMatch(/FOR UPDATE|FOR SHARE/)
    expect(lock).toHaveBeenCalledWith(db, { venueId: 'venue', orderId: 'orden-1' })
    expect(recalcular).toHaveBeenCalledWith(db, expect.objectContaining({ venueId: 'venue', orderId: 'orden-1' }))
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(recalcular.mock.invocationCallOrder[0])
    expect(consultas().some(q => q.includes('SET "escalatedAt"'))).toBe(false)
    expect(error.mock.calls.some(([m]) => String(m).includes('🚨'))).toBe(false)
  })

  it('si sigue roto, lo escala (ya con la cuenta tomada) con la línea 🚨 de siempre', async () => {
    responder({ paquetes: [vencido], escaladoDelPaquete: [fila('caso-1')] })
    recalcular.mockResolvedValue('SIN_CAMBIO')

    await expect(casos.revisarCasosVencidosDelPaquete()).resolves.toEqual({ cerrados: 0, escalados: 1 })

    expect(recalcular.mock.invocationCallOrder[0]).toBeLessThan(
      db.$queryRawUnsafe.mock.invocationCallOrder[consultas().findIndex(q => q.includes('SET "escalatedAt"'))],
    )
    expect(error).toHaveBeenCalledWith('🚨 [Money watchdog] Casos de dinero vencidos', enLaAlerta('caso-1'))
  })

  it('🔴 la alerta sale ANTES de confirmar: si el proceso muere ahí, el caso ya se gritó (y la siguiente corrida lo repite)', async () => {
    responder({ paquetes: [vencido], escaladoDelPaquete: [fila('caso-1')] })
    recalcular.mockResolvedValue('SIN_CAMBIO')
    db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => {
      await fn(db)
      throw new Error('murió antes de confirmar')
    })

    await expect(casos.revisarCasosVencidosDelPaquete()).resolves.toEqual({ cerrados: 0, escalados: 0 })

    expect(error).toHaveBeenCalledWith('🚨 [Money watchdog] Casos de dinero vencidos', enLaAlerta('caso-1'))
  })

  it('si la cuenta del caso ya no existe, lo escala sin recalcular', async () => {
    responder({ paquetes: [vencido], escaladoDelPaquete: [fila('caso-1')] })
    lock.mockResolvedValue(false)

    await expect(casos.revisarCasosVencidosDelPaquete()).resolves.toEqual({ cerrados: 0, escalados: 1 })

    expect(recalcular).not.toHaveBeenCalled()
    expect(error).toHaveBeenCalledWith('🚨 [Money watchdog] Casos de dinero vencidos', enLaAlerta('caso-1'))
  })

  it('uno que truena se reporta y los demás siguen; abrirCasosPorDetectores lo corre después del lote general', async () => {
    responder({ paquetes: [vencido, { ...vencido, id: 'caso-2', order_id: 'orden-2' }], escaladoDelPaquete: [fila('caso-2')] })
    recalcular.mockRejectedValueOnce(new Error('base lenta')).mockResolvedValue('SIN_CAMBIO')

    await casos.abrirCasosPorDetectores([])

    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] paquete sin respaldo vencido', { caso: 'caso-1', error: 'base lenta' })
    expect(error).toHaveBeenCalledWith('🚨 [Money watchdog] Casos de dinero vencidos', enLaAlerta('caso-2'))
    const orden = consultas()
    expect(orden.findIndex(q => q.includes('FOR UPDATE OF m SKIP LOCKED'))).toBeLessThan(
      orden.findIndex(q => q.includes('m.category = $1')),
    )
  })
})

describe('detector de tarjetas tardías (hz:cf0cb7d8:D2)', () => {
  const aviso = {
    payment_id: 'pTarde',
    venue_id: 'venue',
    data: {
      paymentId: 'pTarde',
      orderId: 'oTarde',
      terminalId: 't1',
      amount: 100.5,
      tipAmount: 10,
      attemptStartedAt: '2026-12-09T17:50:00.000Z',
      recordedAt: '2026-12-09T18:00:00.000Z',
      minutesLate: 10,
    },
  }

  it('un aviso LATE_CARD_RECORDED sin caso ⇒ abre su caso con la misma llave y monto que el aviso (tarjeta + propina)', async () => {
    responder({ tardias: [aviso] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    const r = await casos.abrirCasosPorDetectores([])
    expect(r.tarjetasTardias).toBe(1)
    const llamada = db.moneyAnomaly.createMany.mock.calls.find(([a]) => a.data[0]?.category === 'LATE_CARD_RECORDED')
    expect(llamada?.[0]).toEqual({
      data: [
        expect.objectContaining({
          category: 'LATE_CARD_RECORDED',
          stripeEventId: 'tarjeta-tardia:pTarde',
          venueId: 'venue',
          amount: '110.50',
          expectedState: expect.objectContaining({ orderId: 'oTarde' }),
          observedState: expect.objectContaining({ paymentId: 'pTarde', minutesLate: 10 }),
        }),
      ],
      skipDuplicates: true,
    })
  })

  it('la consulta lee sólo los últimos días, sólo avisos sin caso y con tope', async () => {
    responder({})
    await casos.abrirCasosPorDetectores([])
    const sql = consultas().find(q => q.includes('FROM "ActivityLog" a')) ?? ''
    expect(sql).toContain('make_interval(days => $1::int)')
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m')
    expect(sql).toMatch(/LIMIT 1000/)
    const params = db.$queryRawUnsafe.mock.calls.find(([q]) => String(q).includes('FROM "ActivityLog" a'))?.slice(1)
    expect(params).toEqual([casos.DIAS_DE_LOS_DETECTORES, 'LATE_CARD_RECORDED', 'tarjeta-tardia:'])
  })

  it('va DESPUÉS de los vencidos y en su propia transacción con tope: nunca los retrasa ni los revierte (Codex r5 #3)', async () => {
    responder({ tardias: new Error('bitácora lenta') })
    await expect(casos.abrirCasosPorDetectores([])).resolves.toEqual({
      vigilante: 0,
      aprobadosTardios: 0,
      blumonSinAviso: 0,
      blumonHuerfanos: 0,
      depositosRechazados: 0,
      cobrosEnSucursalSinVentas: 0,
      anticiposSinAplicar: 0,
      anticiposSinRespuesta: 0,
      abonosSinAplicar: 0,
      clientesEliminadosConDinero: 0,
      pagadosSinLlegada: 0,
      doblesDevoluciones: 0,
      ventasCobradasDosVeces: 0,
    })
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] tarjetas tardías', expect.objectContaining({ error: 'bitácora lenta' }))
    expect(escalo()).toBe(true)
    const orden = consultas()
    expect(orden.findIndex(q => q.includes('FOR UPDATE OF m SKIP LOCKED'))).toBeLessThan(
      orden.findIndex(q => q.includes('FROM "ActivityLog" a')),
    )
    // El paso de casos y una transacción corta por cada detector de fuente.
    expect(db.$transaction).toHaveBeenCalledTimes(1 + Object.keys(FUENTES_EN_CERO).length)
    expect(db.$executeRawUnsafe).toHaveBeenCalledWith(`SET LOCAL statement_timeout = ${casos.LIMITE_DE_LOS_DETECTORES_MS}`)
  })

  // hz:cf0cb7d8:D5: la devolución de depósito que Stripe rechazó, después de las tarjetas tardías y en su propia transacción corta.
  it('un depósito rechazado sin caso ⇒ abre su caso con su llave, monto, negocio y reserva', async () => {
    responder({
      depositos: [{ id: 'res-1', venueId: 'venue', codigo: 'RES-1', monto: '250.50', motivo: 'Stripe rechazó la devolución', ref: null }],
    })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

    const r = await casos.abrirCasosPorDetectores([])

    expect(r.depositosRechazados).toBe(1)
    const llamada = db.moneyAnomaly.createMany.mock.calls.find(([a]) => a.data[0]?.category === 'DEPOSIT_REFUND_FAILED')
    expect(llamada?.[0]).toEqual({
      data: [
        expect.objectContaining({
          stripeEventId: 'deposito-devolucion-fallida:res-1',
          reservationId: 'res-1',
          venueId: 'venue',
          amount: '250.50',
          expectedState: expect.objectContaining({ confirmationCode: 'RES-1', refundStatus: 'SUCCEEDED' }),
          observedState: expect.objectContaining({ refundStatus: 'FAILED', motivo: 'Stripe rechazó la devolución' }),
        }),
      ],
      skipDuplicates: true,
    })
  })

  it('el de depósitos va después de las tarjetas tardías, con su tope; si falla, se reporta y no borra lo demás', async () => {
    responder({ depositos: new Error('reservas lentas') })
    await expect(casos.abrirCasosPorDetectores([])).resolves.toEqual({
      vigilante: 0,
      ...FUENTES_EN_CERO,
      depositosRechazados: undefined,
    })
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] depósitos rechazados', expect.objectContaining({ error: 'reservas lentas' }))
    const orden = consultas()
    expect(orden.findIndex(q => q.includes('FROM "ActivityLog" a'))).toBeLessThan(orden.findIndex(q => q.includes('FROM "Reservation" r')))
    const sql = orden.find(q => q.includes('FROM "Reservation" r')) ?? ''
    expect(sql).toContain('"refundStatus" = \'FAILED\' AND r."depositStatus" = \'PAID\'')
    expect(sql).toMatch(/LIMIT 500/)
    expect(db.$executeRawUnsafe).toHaveBeenCalledWith(`SET LOCAL statement_timeout = ${LIMITE_DE_DEPOSITOS_RECHAZADOS_MS}`)
  })

  // hz:cf0cb7d8:D4 (dirección «B»): el aviso de la bitácora de un cobro en una sucursal con las ventas apagadas abre su caso.
  it('un aviso de cobro en sucursal sin ventas ⇒ abre su caso con la llave del cobro, su monto y el detalle', async () => {
    responder({
      sucursal: [
        {
          llave: 'sucursal-sin-ventas:pay-1',
          venue_id: 'venue',
          data: { via: 'cobro-de-cuenta', paymentId: 'pay-1', orderId: 'ord-1' },
          monto: '115.00',
        },
      ],
    })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

    const r = await casos.abrirCasosPorDetectores([])

    expect(r.cobrosEnSucursalSinVentas).toBe(1)
    const llamada = db.moneyAnomaly.createMany.mock.calls.find(([a]) => a.data[0]?.category === 'CAPTURED_PAYMENT_IN_SALES_DISABLED_VENUE')
    expect(llamada?.[0]).toEqual({
      data: [
        expect.objectContaining({
          stripeEventId: 'sucursal-sin-ventas:pay-1',
          venueId: 'venue',
          amount: '115.00',
          expectedState: expect.objectContaining({ paymentId: 'pay-1', orderId: 'ord-1' }),
          observedState: expect.objectContaining({ via: 'cobro-de-cuenta' }),
        }),
      ],
      skipDuplicates: true,
    })
  })

  it('el de cobros en sucursal sin ventas va al final, con tope; si falla, se reporta y no borra lo demás', async () => {
    responder({ sucursal: new Error('bitácora lenta') })
    await expect(casos.abrirCasosPorDetectores([])).resolves.toEqual({
      vigilante: 0,
      ...FUENTES_EN_CERO,
      cobrosEnSucursalSinVentas: undefined,
    })
    expect(error).toHaveBeenCalledWith(
      '❌ [Casos de dinero] cobros en sucursal sin ventas',
      expect.objectContaining({ error: 'bitácora lenta' }),
    )
    const orden = consultas()
    expect(orden.findIndex(q => q.includes('FROM "Reservation" r'))).toBeLessThan(
      orden.findIndex(q => q.includes("'sucursal-sin-ventas:'")),
    )
    const sql = orden.find(q => q.includes("'sucursal-sin-ventas:'")) ?? ''
    expect(sql).toContain('make_interval(days => $1::int)')
    expect(sql).toMatch(/LIMIT 500/)
    const params = db.$queryRawUnsafe.mock.calls.find(([q]) => String(q).includes("'sucursal-sin-ventas:'"))?.slice(1)
    expect(params).toEqual([30, 'CAPTURED_PAYMENT_IN_SALES_DISABLED_VENUE', 'CAPTURED_PAYMENT_IN_SALES_DISABLED_VENUE'])
  })

  // hz:fa9494ad:D14: una cuenta viva de una reserva con anticipo pagado que no lo trae aplicado abre su caso (línea 2).
  const anticipo = (extra: Record<string, unknown> = {}) => ({
    order_id: 'ord-1',
    cuenta_id: 'ord-1',
    unida: false,
    venue_id: 'venue',
    folio: 'ORD-000000000123',
    estado: 'COMPLETED',
    total: '400.00',
    pagado: '400.00',
    cuenta_abierta: new Date('2026-12-14T18:00:00Z'),
    reservation_id: 'res-1',
    codigo: 'RES-1',
    deposito: '150.00',
    deposito_pagado: new Date('2026-12-14T18:30:00Z'),
    monto: '150.00',
    deshecha: false,
    ...extra,
  })
  const casoDeAnticipo = () =>
    db.moneyAnomaly.createMany.mock.calls.find(([a]) => a.data[0]?.category === 'RESERVATION_PREPAYMENT_NOT_APPLIED')?.[0]

  it('una cuenta que nació antes de pagarse el anticipo ⇒ abre su caso por cuenta, con la reserva, el monto por aplicar y la causa', async () => {
    responder({ anticipos: [anticipo()] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

    const r = await casos.abrirCasosPorDetectores([])

    expect(r.anticiposSinAplicar).toBe(1)
    expect(casoDeAnticipo()).toEqual({
      data: [
        expect.objectContaining({
          stripeEventId: 'anticipo-sin-aplicar:ord-1',
          reservationId: 'res-1',
          venueId: 'venue',
          amount: '150.00',
          expectedState: expect.objectContaining({
            orderId: 'ord-1',
            orderNumber: 'ORD-000000000123',
            reservationId: 'res-1',
            confirmationCode: 'RES-1',
            anticipoAplicado: '150.00',
            motivo: expect.stringContaining('devuélvele'),
          }),
          observedState: expect.objectContaining({
            folio: 'ORD-000000000123',
            total: '400.00',
            deposito: '150.00',
            pagadoEnCaja: '400.00',
            anticipoAplicado: '0.00',
            cuentaAbierta: '2026-12-14T18:00:00.000Z',
            depositoPagado: '2026-12-14T18:30:00.000Z',
            causa: expect.stringContaining('después de abrir la cuenta'),
          }),
        }),
      ],
      skipDuplicates: true,
    })
  })

  it('el pago quedó sellado minutos ANTES de la cuenta (la holgura) ⇒ la causa dice lo que se ve, sin afirmar que se pagó después (c3 #2)', async () => {
    responder({ anticipos: [anticipo({ deposito_pagado: new Date('2026-12-14T17:50:00Z') })] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

    await casos.abrirCasosPorDetectores([])

    const { observedState } = casoDeAnticipo()!.data[0]
    expect(observedState.causa).toContain('minutos antes de nacer la cuenta')
    expect(observedState.causa).not.toContain('después de abrir la cuenta')
  })

  it('una cuenta a la que se le deshizo el anticipo y volvió a abrirse ⇒ su causa lo dice', async () => {
    responder({ anticipos: [anticipo({ deshecha: true, deposito_pagado: new Date('2026-12-10T12:00:00Z') })] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

    await casos.abrirCasosPorDetectores([])

    const { observedState } = casoDeAnticipo()!.data[0]
    expect(observedState.causa).toContain('Se deshizo la llegada')
    expect(observedState.causa).not.toContain('después de abrir la cuenta')
  })

  it('el de anticipos va al final, en su transacción con tope; si falla, se reporta y no borra lo demás', async () => {
    responder({ anticipos: new Error('reservas lentas') })
    await expect(casos.abrirCasosPorDetectores([])).resolves.toEqual({
      vigilante: 0,
      ...FUENTES_EN_CERO,
      anticiposSinAplicar: undefined,
    })
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] anticipos sin aplicar', expect.objectContaining({ error: 'reservas lentas' }))
    const orden = consultas()
    expect(orden.findIndex(q => q.includes("'sucursal-sin-ventas:'"))).toBeLessThan(
      orden.findIndex(q => q.includes('JOIN "Reservation" res')),
    )
    // El de los anticipos sin respuesta no abre lo que éste ya abrió: tiene que correr después (hz:0e9fdf20:D1).
    expect(orden.findIndex(q => q.includes('JOIN "Reservation" res') && q.includes('"depositPaidAt"'))).toBeLessThan(
      orden.findIndex(q => q.includes('anticipo.aplicado < res."depositAmount"')),
    )
    expect(db.$executeRawUnsafe).toHaveBeenCalledWith(`SET LOCAL statement_timeout = ${LIMITE_DE_ANTICIPOS_SIN_APLICAR_MS}`)
  })

  it('hz:be9ff982:D1: el de pagados sin llegada va en su transacción con tope; si falla se reporta, y si llena el tope lo dice con 🚨', async () => {
    responder({ sinLlegada: new Error('pedidos lentos') })
    await expect(casos.abrirCasosPorDetectores([])).resolves.toEqual({ vigilante: 0, ...FUENTES_EN_CERO, pagadosSinLlegada: undefined })
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] pagados sin llegada', expect.objectContaining({ error: 'pedidos lentos' }))
    expect(db.$executeRawUnsafe).toHaveBeenCalledWith(`SET LOCAL statement_timeout = ${LIMITE_DE_PAGADOS_SIN_LLEGADA_MS}`)

    const fila = {
      venue_id: 'venue',
      folio: 'F-1',
      total: '200.00',
      pagado: '200.00',
      cargo: 'CAPTURED',
      importe_del_cargo: '200.00',
      cuenta: 'PAID',
      vencio: NOW,
      sin_llegada: NOW,
    }
    responder({
      sinLlegada: Array.from({ length: PAGADOS_SIN_LLEGADA_POR_CORRIDA }, (_, i) => ({
        ...fila,
        order_id: `o${i}`,
        devolucion_pedida: null,
      })),
    })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: PAGADOS_SIN_LLEGADA_POR_CORRIDA })
    await expect(casos.abrirCasosPorDetectores([])).resolves.toMatchObject({ pagadosSinLlegada: PAGADOS_SIN_LLEGADA_POR_CORRIDA })
    expect(error).toHaveBeenCalledWith(expect.stringContaining('🚨 [Casos de dinero] pagados sin llegada: llenó el tope'))
  })

  it('la consulta: cuenta viva (la misma lista de la llegada), anticipo por aplicar de la misma sucursal, sin anticipo neto, una de las dos causas, ventana y tope', async () => {
    responder({})
    await casos.abrirCasosPorDetectores([])
    const sql = consultas().find(q => q.includes('JOIN "Reservation" res')) ?? ''
    // Viva la cuenta o, si se juntó con otra, la que la recibió (hz:e1c9f36f:D3).
    expect(sql).toContain(
      `COALESCE(destino."status", "Order"."status") NOT IN (${ALIVE_ORDER_EXCLUDED_STATUSES.map(s => `'${s}'`).join(', ')})`,
    )
    expect(sql).toContain('"Order"."reservationId" IS NOT NULL')
    expect(sql).toContain('res."venueId" = "Order"."venueId"')
    expect(sql).toContain(`res."depositStatus" = 'PAID' AND res."refundStatus" IS NULL AND res."depositAmount" > 0`)
    // Sin «Pagado en línea» vivo: la misma suma neta que el Resumen de ventas.
    expect(sql).toContain('rp_t."systemKind" = \'RESERVATION_PREPAYMENT\'')
    expect(sql).toContain('COALESCE(anticipo.aplicado, 0) = 0')
    // (a) pagado después de nacer la cuenta, o (b) con el reverso del deshacer.
    expect(sql).toContain('res."depositPaidAt" > "Order"."createdAt"')
    expect(sql).toContain('u."idempotencyKey" = $2 || "Order".id')
    expect(sql).toContain('make_interval(days => $1::int)')
    expect(sql).toMatch(/LIMIT 500/)
    const params = db.$queryRawUnsafe.mock.calls.find(([q]) => String(q).includes('JOIN "Reservation" res'))?.slice(1)
    expect(params).toEqual([30, 'resdep-undo:', 'anticipo-sin-aplicar:', 'RESERVATION_PREPAYMENT_NOT_APPLIED'])
  })

  it('otra corrida trae el candado ⇒ tampoco corre este detector', async () => {
    responder({ candado: false, tardias: [aviso] })
    await expect(casos.abrirCasosPorDetectores([])).resolves.toEqual({})
    expect(consultas().some(q => q.includes('FROM "ActivityLog" a'))).toBe(false)
  })
})

describe('detectores de fuentes: aprobado tardío y Blumon (hz:cf0cb7d8:D1, D3)', () => {
  const caso = (categoria: string) => db.moneyAnomaly.createMany.mock.calls.find(([a]) => a.data[0]?.category === categoria)?.[0]
  const consulta = (pedazo: string) => db.$queryRawUnsafe.mock.calls.find(([q]) => String(q).includes(pedazo)) ?? []

  const aprobado = {
    solicitud: 'tpr-tarde',
    venue_id: 'venue',
    accion: 'TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW',
    senales: ['TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW'],
    monto: '154.00',
    data: {
      requestId: 'req-1',
      paymentId: 'pTarde',
      orderId: 'oTarde',
      terminalId: 't1',
      otherCardPaymentsOnOrderAfterRelease: 0,
      previousFailureCode: 'NO_EVIDENCE_AFTER_WINDOW',
      releasedAt: '2026-11-27T16:40:00.000Z',
      closedVia: 'webhook',
    },
  }

  it('D1 · un aprobado tardío sin caso ⇒ abre CARD_APPROVED_LATE con la llave de la SOLICITUD y monto = cobro + propina', async () => {
    responder({ aprobados: [aprobado] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    const r = await casos.abrirCasosPorDetectores([])
    expect(r.aprobadosTardios).toBe(1)
    expect(caso('CARD_APPROVED_LATE')).toEqual({
      data: [
        expect.objectContaining({
          category: 'CARD_APPROVED_LATE',
          stripeEventId: 'cobro-tras-liberar:tpr-tarde',
          venueId: 'venue',
          amount: '154.00',
          expectedState: expect.objectContaining({ orderId: 'oTarde' }),
          observedState: expect.objectContaining({
            requestId: 'req-1',
            paymentId: 'pTarde',
            solicitud: 'tpr-tarde',
            registrado: true,
            previousFailureCode: 'NO_EVIDENCE_AFTER_WINDOW',
          }),
        }),
      ],
      skipDuplicates: true,
    })
  })

  it('D1 · lee la bitácora de la rama ganadora (sólo los últimos días, sólo sin caso, con tope) y el cobro de ESE negocio', async () => {
    responder({})
    await casos.abrirCasosPorDetectores([])
    const [sql, ...params] = db.$queryRawUnsafe.mock.calls.find((c: unknown[]) =>
      c.includes('TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW'),
    ) as [string, ...unknown[]]
    expect(sql).not.toContain('TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW') // la acción viaja como parámetro
    expect(sql).toContain('make_interval(days => $1::int)')
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m')
    expect(sql).toMatch(/p\."venueId" = a\."venueId"/)
    expect(sql).toMatch(/LIMIT 1000/)
    expect(params).toEqual([
      casos.DIAS_DE_LOS_DETECTORES,
      'TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW',
      casos.ACCIONES_DE_SENAL_SIN_REGISTRAR,
      'cobro-tras-liberar:',
      'CARD_APPROVED_LATE',
    ])
    // La llave es la SOLICITUD, para el registrado y para la señal sin registrar: la base deja un solo caso (hz:7bebcbb5:D1).
    expect(sql).toContain('m."stripeEventId" = $4 || a."entityId"')
  })

  it('D3 · un cobro de Blumon sin aviso ⇒ abre BLUMON_PAYMENT_WITHOUT_WEBHOOK con monto = cobro + propina', async () => {
    responder({
      sinAviso: [
        {
          payment_id: 'pSin',
          venue_id: 'venue',
          monto: '230.00',
          order_id: 'oSin',
          autorizacion: 'A1',
          registrado: new Date('2026-12-09T10:00:00Z'),
          alarma: '2026-12-09T10:40:00.000Z',
        },
      ],
    })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    const r = await casos.abrirCasosPorDetectores([])
    expect(r.blumonSinAviso).toBe(1)
    expect(caso('BLUMON_PAYMENT_WITHOUT_WEBHOOK')?.data[0]).toEqual(
      expect.objectContaining({
        stripeEventId: 'blumon-sin-aviso:pSin',
        venueId: 'venue',
        amount: '230.00',
        expectedState: expect.objectContaining({ orderId: 'oSin' }),
        observedState: expect.objectContaining({ paymentId: 'pSin', alarma: '2026-12-09T10:40:00.000Z', autorizacion: 'A1' }),
      }),
    )
  })

  it('D3 · la autoridad es la alarma: abre lo que ELLA selló (sin re-adivinar si el comercio manda avisos), sólo de comercios de Blumon', async () => {
    responder({})
    await casos.abrirCasosPorDetectores([])
    const [sql, ...params] = consulta('blumonWebhookReceived') as [string, ...unknown[]]
    expect(sql).toContain(`(p."processorData"->>'webhookAuditAlertedAt') IS NOT NULL`)
    expect(sql).toContain(`(p."processorData"->>'blumonWebhookReceived') IS NULL`)
    expect(sql).toContain(`(p."processorData"->>'blumonDiscrepancy') IS NULL`)
    expect(sql).toContain(`pp.code = 'BLUMON' OR ma."blumonSerialNumber" IS NOT NULL`)
    expect(sql).not.toContain('ProviderEventLog')
    expect(sql).toContain('make_interval(days => $1::int)')
    expect(sql).toMatch(/LIMIT 1000/)
    expect(params).toEqual([casos.DIAS_DE_LOS_DETECTORES, 'blumon-sin-aviso:', 'BLUMON_PAYMENT_WITHOUT_WEBHOOK'])
  })

  const huerfano = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    venue_id: null,
    recibido: new Date('2026-12-08T10:00:00Z'),
    payload: {
      amount: '29150.00',
      serialNumber: '28407441672',
      authorizationCode: 'AUT',
      reference: 'REF',
      operationNumber: 77,
      lastFour: '4242',
      cardHolder: 'NOMBRE DEL TARJETAHABIENTE',
    },
    ...extra,
  })

  it('D3 · un aviso de Blumon huérfano con sucursal ⇒ abre BLUMON_CHARGE_WITHOUT_PAYMENT con el monto del aviso, sin datos de la tarjeta', async () => {
    responder({ huerfanos: [huerfano('ev1', { venue_id: 'venueDelAviso' })] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    const r = await casos.abrirCasosPorDetectores([])
    expect(r.blumonHuerfanos).toBe(1)
    const fila = caso('BLUMON_CHARGE_WITHOUT_PAYMENT')?.data[0]
    expect(fila).toEqual(
      expect.objectContaining({
        stripeEventId: 'blumon-huerfano:ev1',
        venueId: 'venueDelAviso',
        amount: '29150.00',
        observedState: expect.objectContaining({ eventLogId: 'ev1', serialNumber: '28407441672', authorizationCode: 'AUT' }),
      }),
    )
    expect(JSON.stringify(fila.observedState)).not.toMatch(/4242|TARJETAHABIENTE/)
  })

  it('D3 · la sucursal sale en la MISMA consulta (terminal física o afiliación por match exacto) y sólo si es UNA (Codex r3 #1 y #5)', async () => {
    responder({ huerfanos: [huerfano('evUna', { venue_id: 'venueUnica' }), huerfano('evVarias')] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 2 })
    await casos.abrirCasosPorDetectores([])
    expect(caso('BLUMON_CHARGE_WITHOUT_PAYMENT')?.data.map((f: { venueId: string | null }) => f.venueId)).toEqual(['venueUnica', null])
    const [sql] = consulta('"errorReason"') as [string]
    expect(sql).toContain(`t."serialNumber" = 'AVQD-' || h.serial`)
    expect(sql).toContain('ma."blumonSerialNumber" = h.serial')
    expect(sql).toContain('count(DISTINCT s.v) = 1')
    // El serial se recorta como el receptor (también tabuladores) y la terminal vale por la sucursal estampada al llegar (Codex r4).
    expect(sql).toContain(String.raw`'^\s+|\s+$', '', 'g'`)
    expect(sql).toContain('COALESCE(h.estampada,')
    expect(sql).not.toMatch(/LIKE '%|startsWith/) // nunca un match aproximado del serial
    // Una sola consulta de lectura para todo el lote: ningún viaje por aviso.
    expect(db.$queryRawUnsafe.mock.calls.filter(([q]) => String(q).includes('"Terminal"'))).toHaveLength(1)
  })

  it('D3 · un importe que no cabe o no es importe queda sin monto, sin tumbar a los demás (Codex r1 #5)', async () => {
    expect(casos.montoDelAviso('29150.00')).toBe('29150.00')
    expect(casos.montoDelAviso(' 154.5 ')).toBe('154.5')
    expect(casos.montoDelAviso(154)).toBe('154')
    expect(casos.montoDelAviso('99999999999999.00')).toBeNull()
    expect(casos.montoDelAviso([154])).toBeNull()
    expect(casos.montoDelAviso(1e21)).toBeNull()
    expect(casos.montoDelAviso('1,500.00')).toBeNull()
    expect(casos.montoDelAviso(undefined)).toBeNull()
    responder({
      huerfanos: [huerfano('evMalo', { venue_id: 'v', payload: { amount: '99999999999999.00' } }), huerfano('evBueno', { venue_id: 'v' })],
    })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 2 })
    await casos.abrirCasosPorDetectores([])
    expect(caso('BLUMON_CHARGE_WITHOUT_PAYMENT')?.data.map((f: { amount: string | null }) => f.amount)).toEqual([null, '29150.00'])
  })

  it('D3 · la consulta lee sólo ERROR/ORPHANED de Blumon TPV de los últimos días, sin caso y con tope', async () => {
    responder({})
    await casos.abrirCasosPorDetectores([])
    const [sql, ...params] = consulta('"errorReason"') as [string, ...unknown[]]
    expect(sql).toContain(`e.status = 'ERROR'`)
    expect(sql).toContain(`LIKE 'blumon-tpv-%'`)
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m')
    // hz:4583764e:D3: los de una venta del motor los abre su propia vuelta, a los 30 min.
    expect(sql).toContain('AND e.motor IS NOT TRUE')
    expect(sql).toMatch(/LIMIT 1000/)
    expect(params).toEqual([casos.DIAS_DE_LOS_DETECTORES, 'ORPHANED', 'blumon-huerfano:', 'BLUMON_CHARGE_WITHOUT_PAYMENT'])
  })

  it('una fuente que falla se reporta y las demás abren igual (cada una en su transacción corta)', async () => {
    responder({ aprobados: new Error('bitácora lenta'), huerfanos: [huerfano('ev1', { venue_id: 'v' })] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    const r = await casos.abrirCasosPorDetectores([])
    expect(error).toHaveBeenCalledWith('❌ [Casos de dinero] aprobados tardíos', expect.objectContaining({ error: 'bitácora lenta' }))
    expect(r).toEqual(expect.objectContaining({ blumonHuerfanos: 1, blumonSinAviso: 0, tarjetasTardias: 0 }))
    expect(r).not.toHaveProperty('aprobadosTardios')
  })

  it('otra corrida trae el candado ⇒ ninguna fuente corre', async () => {
    responder({ candado: false, aprobados: [aprobado], huerfanos: [huerfano('ev1')] })
    await expect(casos.abrirCasosPorDetectores([])).resolves.toEqual({})
    expect(db.moneyAnomaly.createMany).not.toHaveBeenCalled()
  })
})

describe('señal de cobro sobre una venta ya liberada que no quedó registrada (hz:7bebcbb5:D1)', () => {
  const caso = (categoria: string) => db.moneyAnomaly.createMany.mock.calls.find(([a]) => a.data[0]?.category === categoria)?.[0]
  const senal = {
    solicitud: 'tpr-1',
    venue_id: 'venue',
    accion: 'TERMINAL_PAYMENT_WINDOW_BANK_APPROVED_AWAITING_PAYMENT',
    monto: '115.00',
    senales: ['TERMINAL_PAYMENT_WINDOW_BANK_APPROVED_AWAITING_PAYMENT', 'TERMINAL_PAYMENT_TERMINAL_CLAIM_AFTER_RELEASE'],
    data: { requestId: 'req-1', orderId: 'o-1', amountCents: 10000, previousFailureCode: 'NO_EVIDENCE_AFTER_WINDOW', eventLogId: 'ev-1' },
  }

  it('una señal sin registrar ⇒ el caso de la SOLICITUD (misma llave y categoría que el registrado), monto pedido y todas sus señales', async () => {
    responder({ aprobados: [senal] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })
    const r = await casos.abrirCasosPorDetectores([])
    expect(r.aprobadosTardios).toBe(1)
    expect(caso('CARD_APPROVED_LATE')).toEqual({
      data: [
        expect.objectContaining({
          stripeEventId: 'cobro-tras-liberar:tpr-1',
          venueId: 'venue',
          amount: '115.00',
          expectedState: expect.objectContaining({ orderId: 'o-1' }),
          observedState: expect.objectContaining({
            solicitud: 'tpr-1',
            registrado: false,
            montoPedido: '115.00',
            accion: 'TERMINAL_PAYMENT_WINDOW_BANK_APPROVED_AWAITING_PAYMENT',
            senales: senal.senales,
            eventLogId: 'ev-1',
          }),
        }),
      ],
      skipDuplicates: true,
    })
  })

  it('UNA consulta para las dos fuentes: por solicitud gana el registrado, con todas las señales de la solicitud (Codex r2 #1 y #2)', async () => {
    responder({})
    await casos.abrirCasosPorDetectores([])
    const lecturas = db.$queryRawUnsafe.mock.calls.filter((c: unknown[]) => c.includes('TERMINAL_PAYMENT_LATE_APPROVAL_AFTER_WINDOW'))
    expect(lecturas).toHaveLength(1)
    const [sql] = lecturas[0] as [string]
    expect(sql).toContain('DISTINCT ON (a."entityId")')
    expect(sql).toContain('(a.action = $2 OR a.action = ANY($3::text[]))')
    expect(sql).toContain('ORDER BY a."entityId", (a.action = $2) DESC')
    expect(sql).toContain('array_agg(l.action')
    expect(sql).toMatch(/LIMIT 1000/)
  })

  it('las acciones son EXACTAMENTE las 4 de la re-retención + la evidencia sin identidad del cobro (si cambian allá, esta prueba avisa)', () => {
    const fuente = readFileSync(join(__dirname, '../../../src/services/terminal-payment.service.ts'), 'utf8')
    const inicio = fuente.indexOf('const MARCA_DE_LA_RETENCION')
    const bloque = fuente.slice(inicio, fuente.indexOf('}\n\n', inicio))
    const acciones = [...bloque.matchAll(/accion: '([A-Z_]+)'/g)].map(m => m[1]).sort()
    expect(acciones).toHaveLength(4)
    expect(fuente).toContain(`const accion = 'TERMINAL_PAYMENT_EVIDENCE_NOT_ACCREDITED_AFTER_RELEASE'`)
    expect([...casos.ACCIONES_DE_SENAL_SIN_REGISTRAR].sort()).toEqual(
      [...acciones, 'TERMINAL_PAYMENT_EVIDENCE_NOT_ACCREDITED_AFTER_RELEASE'].sort(),
    )
  })
})

describe('detector de abonos SPEI sin aplicar (Planes libres C2)', () => {
  const abono = (extra: Record<string, unknown> = {}) => ({
    id: 'dep-1',
    venueId: 'venue',
    montoCents: 54900,
    bancoEmisor: '40012',
    clave: 'ABC123',
    fechaOperacion: new Date('2026-12-14T00:00:00Z'),
    createdAt: new Date('2026-12-14T15:00:00Z'),
    registradoEnIntentoId: null,
    registradoEnPedidoId: 'ped-1',
    ...extra,
  })
  const casoDeAbono = () => db.moneyAnomaly.createMany.mock.calls.find(([a]) => a.data[0]?.category === 'SPEI_SIN_APLICAR')?.[0]

  it('un abono sin destino de más de 24 h abre su caso por abono, con su importe en pesos y su negocio', async () => {
    responder({ abonos: [abono()] })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: 1 })

    const r = await casos.abrirCasosPorDetectores([])

    expect(r.abonosSinAplicar).toBe(1)
    expect(casoDeAbono()).toEqual({
      data: [
        expect.objectContaining({
          category: 'SPEI_SIN_APLICAR',
          stripeEventId: 'spei-sin-aplicar:dep-1',
          venueId: 'venue',
          amount: '549.00',
          expectedState: expect.objectContaining({ depositoId: 'dep-1', motivo: expect.stringContaining('devuélvelo') }),
          observedState: expect.objectContaining({
            bancoEmisor: '40012',
            banco: 'BBVA MEXICO',
            clave: 'ABC123',
            fechaOperacion: '2026-12-14',
          }),
        }),
      ],
      skipDuplicates: true,
    })
  })

  it('la consulta: sólo SIN_APLICAR de más de 24 h, los que ya tienen caso fuera ANTES del tope, en orden, con tope y SKIP LOCKED', async () => {
    responder({})
    await casos.abrirCasosPorDetectores([])
    const llamada = db.$queryRawUnsafe.mock.calls.find(([q]) => String(q).includes('FROM "DepositoRecibido" d'))!
    const sql = String(llamada[0])
    expect(sql).toContain("d.destino = 'SIN_APLICAR'")
    expect(sql).toContain(`d."createdAt" < (now() AT TIME ZONE 'utc') - interval '24 hours'`)
    expect(sql).toContain('NOT EXISTS (SELECT 1 FROM "MoneyAnomaly" m WHERE m."stripeEventId" = $1 || d.id AND m.category = $2)')
    expect(sql.indexOf('NOT EXISTS')).toBeLessThan(sql.indexOf('LIMIT'))
    expect(sql).toContain('ORDER BY d."createdAt", d.id')
    expect(sql).toContain(`LIMIT ${ABONOS_POR_CORRIDA}`)
    expect(sql).toContain('FOR UPDATE OF d SKIP LOCKED')
    expect(llamada.slice(1)).toEqual(['spei-sin-aplicar:', 'SPEI_SIN_APLICAR'])
    expect(db.$executeRawUnsafe).toHaveBeenCalledWith(`SET LOCAL statement_timeout = ${LIMITE_DE_ABONOS_SIN_APLICAR_MS}`)
  })

  it('si llena el tope lo dice con 🚨; si falla, se reporta y no borra lo demás', async () => {
    responder({ abonos: Array.from({ length: ABONOS_POR_CORRIDA }, (_, i) => abono({ id: `dep-${i}` })) })
    db.moneyAnomaly.createMany.mockResolvedValue({ count: ABONOS_POR_CORRIDA })
    await casos.abrirCasosPorDetectores([])
    expect(error).toHaveBeenCalledWith(expect.stringContaining('🚨 [Casos de dinero] abonos SPEI sin aplicar'))

    error.mockClear()
    responder({ abonos: new Error('depósitos lentos') })
    await expect(casos.abrirCasosPorDetectores([])).resolves.toEqual({ vigilante: 0, ...FUENTES_EN_CERO, abonosSinAplicar: undefined })
    expect(error).toHaveBeenCalledWith(
      '❌ [Casos de dinero] abonos SPEI sin aplicar',
      expect.objectContaining({ error: 'depósitos lentos' }),
    )
  })
})
