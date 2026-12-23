/**
 * Fase 3 de la unificación de caja: NINGUNA venta en efectivo se queda sin anotar en el cajón.
 *
 * `postCashSaleToDrawer` corre DESPUÉS del commit del cobro y falla abierto: si el proceso muere
 * o la escritura truena, el Payment existe y el cajón no se entera — para siempre (auditoría
 * 27-ago, riesgo P0 #1). Este barrido repone lo que falte. No hay tabla nueva: el `Payment` ya es
 * la fuente de verdad y el `localId` (`srv-cash-sale:<paymentId>`) ya es determinista, así que
 * reponer es idempotente por construcción.
 *
 * Lo que estas pruebas protegen:
 *   1. 🔴 hz:de3ca3e4:D1 (plan v12 §3): el conciliador NO decide la caja: llama al mismo helper que el cobro en línea (que decide con
 *      `destinoDelEfectivo`, probado en `destinoDelEfectivo.test.ts`) y cuenta «sin destino» como fuera de caja. Cada pasada marca
 *      el lote como revisado (`revisadoPorConciliadorAt`), también lo fallido, y el lote rota NULLS FIRST.
 *   2. 🔴 barrer dos veces no duplica: el helper es idempotente (ALREADY_POSTED) y el barrido
 *      sólo cuenta como "repuesto" lo que de verdad creó.
 *   3. reembolsos en efectivo sin su PAY_OUT también se reponen.
 *   4. multi-tenant: la ventana se resuelve por venue, nunca cruza.
 *   5. lo que no se pudo reponer se REPORTA (log + ActivityLog sólo si hubo anomalía), no se esconde.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })) }))
jest.mock('@/services/shared/cashDrawerPosting', () => ({
  ...jest.requireActual('@/services/shared/cashDrawerPosting'),
  postCashSaleToDrawer: jest.fn().mockResolvedValue('POSTED'),
  postCashRefundToDrawer: jest.fn().mockResolvedValue('POSTED'),
  cashRefundDrawerLocalId: jest.fn((paymentId: string) => `srv-refund:${paymentId}`),
}))

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { logAction } from '@/services/dashboard/activity-log.service'
import { CashDrawerReconcilerJob, defaults } from '@/jobs/cash-drawer-reconciler.job'
import { prismaMock } from '../../__helpers__/setup'
import { postCashRefundToDrawer } from '@/services/shared/cashDrawerPosting'

const noopCron = { start: jest.fn(), stop: jest.fn() }
const t = (iso: string) => new Date(iso)

const pago = (over: Record<string, unknown> = {}) => ({
  id: 'pay-1',
  venueId: 'v1',
  orderId: 'o-1',
  status: 'COMPLETED',
  type: 'REGULAR',
  method: 'CASH',
  fundsFlow: 'CASH_DRAWER',
  tenderTypeId: null,
  tenderCountsAsCash: null,
  amount: 250,
  tipAmount: 0,
  processedById: 'staff-1',
  createdAt: t('2026-08-20T15:00:00Z'),
  ...over,
})

function makeJob(over: Record<string, unknown> = {}) {
  const deps = {
    cron: noopCron as any,
    now: () => t('2026-08-21T00:00:00Z'),
    retryEntry: ((fn: () => Promise<unknown>) => fn()) as any,
    findUnpostedCashPayments: jest.fn().mockResolvedValue([]),
    findUnpostedCashRefunds: jest.fn().mockResolvedValue([]),
    postSale: jest.fn().mockResolvedValue('POSTED'),
    postRefund: jest.fn().mockResolvedValue('POSTED'),
    marcarRevisados: jest.fn().mockResolvedValue(undefined),
    avisar: jest.fn().mockResolvedValue(undefined),
    ...over,
  }
  return { job: new CashDrawerReconcilerJob(deps as any), deps }
}

beforeEach(() => jest.clearAllMocks())

describe('CashDrawerReconcilerJob — la forma del SQL', () => {
  const fuente = readFileSync(join(__dirname, '../../../src/jobs/cash-drawer-reconciler.job.ts'), 'utf8')

  it('🔴 ningún NOW() pelado: las columnas son timestamp sin zona con UTC dentro y NOW() es timestamptz', () => {
    // `COALESCE(s."closedAt", NOW())` resolvía a timestamptz y Postgres reinterpretaba `createdAt`
    // en la zona de la SESIÓN: en local (México) un pago de hace una hora quedaba FUERA de la caja
    // abierta, y la consulta de ventas dejó de decir lo mismo que la de reembolsos (5-sep-2026).
    // Regla del repo (critical-warnings.md): `(NOW() AT TIME ZONE 'UTC')` o, mejor, sin NOW().
    const sinComentarios = fuente
      .replace(/^\s*--.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/^\s*\/\/.*$/gm, '')
    expect(sinComentarios).not.toMatch(/\bNOW\(\)/)
  })

  it('🔴 v12 §3: el SQL no decide la caja (sin «alguna gaveta lo cubre», sin vetos de apartadas): lo decide destinoDelEfectivo', () => {
    expect(fuente).not.toMatch(/ventaDeTurnoCerrado' IS NULL/)
    expect(fuente).not.toMatch(/p\."createdAt" >= s\."openedAt"/)
  })

  it('🔴 v12 §4 (B6): el lote rota — primero lo nunca revisado, luego lo revisado hace más tiempo', () => {
    expect(fuente).toMatch(/'revisadoPorConciliadorAt'\) ASC NULLS FIRST, p\."createdAt" ASC, p\.id ASC/)
  })
})

describe('CashDrawerReconcilerJob.runNow', () => {
  it('🔴 repone con el helper (que decide la caja) y cuenta lo repuesto', async () => {
    const { job, deps } = makeJob({ findUnpostedCashPayments: jest.fn().mockResolvedValue([pago()]) })
    const r = await job.runNow()
    expect(deps.postSale).toHaveBeenCalledWith(expect.objectContaining({ id: 'pay-1', venueId: 'v1', amount: 250 }))
    expect(r).toMatchObject({ scanned: 1, reposted: 1, outsideDrawer: 0, errors: 0 })
  })

  it('🔴 sin destino (NO_OPEN_DRAWER) no se inventa caja: cuenta como fuera de caja («Efectivo sin corte»)', async () => {
    const { job } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago()]),
      postSale: jest.fn().mockResolvedValue('NO_OPEN_DRAWER'),
    })
    expect(await job.runNow()).toMatchObject({ reposted: 0, outsideDrawer: 1 })
  })

  it('🔴 barrer dos veces no duplica: ALREADY_POSTED no cuenta como repuesto', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago()]),
      postSale: jest.fn().mockResolvedValue('ALREADY_POSTED'),
    })
    const r = await job.runNow()
    expect(deps.postSale).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ reposted: 0, alreadyPosted: 1 })
  })

  it('repone el PAY_OUT de un reembolso en efectivo sin evento', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashRefunds: jest.fn().mockResolvedValue([pago({ id: 'ref-1', type: 'REFUND', amount: -80 })]),
    })
    const r = await job.runNow()
    expect(deps.postRefund).toHaveBeenCalledWith(expect.objectContaining({ id: 'ref-1', type: 'REFUND', amount: -80 }))
    expect(r).toMatchObject({ reposted: 1 })
  })

  it('🔴 B6: marca TODO el lote como revisado, también lo que falló o no tuvo destino', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago({ id: 'pay-a' }), pago({ id: 'pay-b' })]),
      findUnpostedCashRefunds: jest.fn().mockResolvedValue([pago({ id: 'ref-c', type: 'REFUND' })]),
      postSale: jest.fn().mockRejectedValueOnce(new Error('db')).mockResolvedValueOnce('NO_OPEN_DRAWER'),
    })
    await job.runNow()
    expect(deps.marcarRevisados).toHaveBeenCalledWith(['pay-a', 'pay-b', 'ref-c'], t('2026-08-21T00:00:00Z'))
  })

  it('una falla al marcar no tumba la pasada', async () => {
    const { job } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago()]),
      marcarRevisados: jest.fn().mockRejectedValue(new Error('db')),
    })
    await expect(job.runNow()).resolves.toMatchObject({ reposted: 1 })
  })

  // hz:de3ca3e4:D1 (plan v12 §8): los avisos de caja corren DESPUÉS de reponer, con la misma ventana, y nunca tumban la pasada.
  it('🔴 v12 §8: avisa después de reponer, con la ventana de la pasada; si el aviso falla, la pasada termina igual', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago()]),
      avisar: jest.fn().mockRejectedValue(new Error('db')),
    })
    await expect(job.runNow()).resolves.toMatchObject({ reposted: 1 })
    expect(deps.postSale.mock.invocationCallOrder[0]).toBeLessThan(deps.avisar.mock.invocationCallOrder[0])
    const [desde, hasta] = deps.avisar.mock.calls[0]
    expect(hasta.getTime()).toBeLessThan(t('2026-08-21T00:00:00Z').getTime())
    expect(desde.getTime()).toBeLessThan(hasta.getTime())
  })

  it('🔴 la marca de rotación es un merge del JSON que no toca updatedAt', async () => {
    ;(prismaMock as any).$executeRaw = jest.fn().mockResolvedValue(1)
    await defaults.marcarRevisados(['p1'], t('2026-08-21T00:00:00Z'))
    const sql = ((prismaMock as any).$executeRaw as jest.Mock).mock.calls[0][0].join('?')
    expect(sql).toContain(`jsonb_build_object('revisadoPorConciliadorAt'`)
    expect(sql).not.toContain('updatedAt')
  })

  it('un fallo en un pago no tumba el barrido: sigue con los demás y lo cuenta', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago({ id: 'pay-a' }), pago({ id: 'pay-b' })]),
      postSale: jest.fn().mockRejectedValueOnce(new Error('db')).mockResolvedValueOnce('POSTED'),
    })
    const r = await job.runNow()
    expect(deps.postSale).toHaveBeenCalledTimes(2)
    expect(r).toMatchObject({ reposted: 1, errors: 1 })
  })

  it('🔴 sólo escribe ActivityLog cuando REPUSO algo (anomalía), nunca en un barrido vacío', async () => {
    const { job: vacio } = makeJob()
    await vacio.runNow()
    expect(logAction).not.toHaveBeenCalled()

    const { job: conRepuesto } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago()]),
    })
    await conRepuesto.runNow()
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'CASH_DRAWER_EVENT_REPOSTED', venueId: 'v1' }))
  })

  it('no corre dos veces a la vez', async () => {
    const lento = jest.fn().mockImplementation(() => new Promise(res => setTimeout(() => res([]), 30)))
    const { job } = makeJob({ findUnpostedCashPayments: lento })
    const [a, b] = await Promise.all([job.runNow(), job.runNow()])
    expect([a.skipped, b.skipped].filter(Boolean)).toHaveLength(1)
  })

  // 🔴 El repost REAL (no el mock inyectado por los demás casos): el cajón sólo ve
  // billetes, así que reponer un reembolso tiene que sacar venta + propina. El
  // `Payment` del reembolso guarda el split contable (`amount` = venta, `tipAmount` =
  // propina) y la venta original entró como la SUMA; pasar sólo `amount` deja el
  // esperado arriba por la propina — y como el repost es idempotente por `localId`,
  // ese faltante inventado ya no se puede corregir nunca.
  it('🔴 el repost de un reembolso saca del cajón venta + propina, no sólo la venta', async () => {
    ;(postCashRefundToDrawer as jest.Mock).mockClear()
    await defaults.postRefund({ id: 'ref-9', venueId: 'v-1', orderId: null, amount: -80, tipAmount: -20, method: 'CASH' } as never)
    const arg = (postCashRefundToDrawer as jest.Mock).mock.calls[0][0]
    expect(Math.abs(Number(arg.amount))).toBeCloseTo(100, 2)
  })

  // 🔴 Un pago que nació en OTRO sistema de punto de venta no pudo entrar al cajón de
  // Avoqado: su efectivo lo recibió la caja de ese otro sistema. El fallback legacy
  // (`fundsFlow` nulo + method CASH) los daba por dinero del cajón, así que si su fecha caía
  // dentro de una sesión el barrido los reponía e inflaba el esperado — un faltante inventado
  // que se le carga al cajero. Medido en producción: 6,634 pagos de SoftRestaurant en esa
  // situación (hoy inertes, porque su venue no abre cajón y quedan fuera de la ventana de 7
  // días; el filtro cierra la puerta antes de que eso cambie).
  it('🔴 no repone pagos que nacieron en OTRO sistema de punto de venta', async () => {
    ;(prismaMock as any).$queryRaw = jest.fn().mockResolvedValue([])
    ;(prismaMock as any).payment = { findMany: jest.fn().mockResolvedValue([]) }
    await defaults.findUnpostedCashPayments(new Date('2026-08-20'), new Date('2026-08-27'), 200)

    // El filtro vive en el SQL, que es donde se acota el trabajo.
    const sql = ((prismaMock as any).$queryRaw as jest.Mock).mock.calls[0][0].join('?')
    expect(sql).toContain(`"originSystem" = 'AVOQADO'`)
    expect(sql).toContain('NOT EXISTS') // sin su movimiento de caja
  })

  // 🔴 El presupuesto del barrido (200 filas) se gastaba en casos IMPOSIBLES. El filtro de
  // "ya posteado" corría en JS DESPUÉS del `take`, y nada excluía los pagos que caen fuera de
  // toda sesión de caja — que nunca se pueden reponer y, por ser los más antiguos, encabezan
  // la fila para siempre. Medido en producción (28-ago): 467 candidatos en la ventana de 7
  // días, 466 sin evento y CERO reparables. Un pago que sí necesitara reposición quedaría
  // detrás de esos 466 y el barrido no lo alcanzaría nunca. Ahora las dos condiciones se
  // resuelven en SQL, así que el `take` sólo se gasta en lo que de verdad se puede reponer.
  it('🔴 el barrido sólo pide lo REPARABLE: sin evento y dentro de una sesión', async () => {
    ;(prismaMock as any).$queryRaw = jest.fn().mockResolvedValue([])
    ;(prismaMock as any).payment = { findMany: jest.fn() }

    const r = await defaults.findUnpostedCashPayments(new Date('2026-08-20'), new Date('2026-08-27'), 200)

    expect(r).toEqual([])
    // sin candidatos no se pide nada más: el barrido deja de traer 200 filas para descartarlas
    expect((prismaMock as any).payment.findMany).not.toHaveBeenCalled()
  })

  it('🔴 200 reembolsos ya posteados no esconden el 201 que todavía necesita PAY_OUT', async () => {
    const posted = Array.from({ length: 200 }, (_, index) =>
      pago({ id: `refund-posted-${index}`, type: 'REFUND', amount: -10, createdAt: new Date(1_000 + index) }),
    )
    const missing = pago({ id: 'refund-missing', type: 'REFUND', amount: -25, createdAt: new Date(2_000) })
    const allRefunds = [...posted, missing]

    ;(prismaMock as any).$queryRaw = jest.fn().mockResolvedValue([{ id: missing.id }])
    ;(prismaMock as any).payment = {
      findMany: jest.fn().mockImplementation(async (args: any) => {
        const requestedIds = args.where?.id?.in as string[] | undefined
        const candidates = requestedIds ? allRefunds.filter(row => requestedIds.includes(row.id)) : allRefunds
        return candidates.slice(0, args.take)
      }),
    }
    ;(prismaMock as any).cashDrawerEvent = {
      findMany: jest.fn().mockResolvedValue(posted.map(row => ({ localId: `srv-refund:${row.id}` }))),
    }

    const result = await defaults.findUnpostedCashRefunds(new Date(0), new Date(10_000), 200)

    expect(result.map(row => row.id)).toEqual(['refund-missing'])
  })

  it('el selector de reembolsos gasta el LIMIT sólo en filas sin evento y dentro de una sesión', async () => {
    ;(prismaMock as any).$queryRaw = jest.fn().mockResolvedValue([])
    ;(prismaMock as any).payment = { findMany: jest.fn() }

    await defaults.findUnpostedCashRefunds(new Date('2026-08-20'), new Date('2026-08-27'), 200)

    const raw = (prismaMock as any).$queryRaw as jest.Mock
    expect(raw).toHaveBeenCalledTimes(1)
    const sql = raw.mock.calls[0][0].join('?')
    const limitAt = sql.indexOf('LIMIT ')
    expect(sql).toContain(`p.type = 'REFUND'`)
    expect(sql).toContain('NOT EXISTS')
    expect(sql).toContain('CashDrawerEvent')
    expect(sql).toContain('e."venueId" = p."venueId" AND e."localId" = ? || p.id')
    expect(sql.indexOf('NOT EXISTS')).toBeLessThan(limitAt)
    // El orden que rota (B6) va como fragmento: `Prisma.sql` anidado.
    expect(raw.mock.calls[0].some((v: any) => typeof v?.sql === 'string' && v.sql.includes('NULLS FIRST'))).toBe(true)
    expect(raw.mock.calls[0]).toContain('srv-refund:')
    expect((prismaMock as any).payment.findMany).not.toHaveBeenCalled()
  })
})

// 🔴 Redondeo de efectivo (Task 4): la venta de $39.92 que entró como $40.00 se repone como $40.00. Sin el ajuste, el barrido anotaría
// $39.92 y el corte firmaría un sobrante falso de $0.08 por un dinero que sí está en el cajón.
describe('CashDrawerReconcilerJob — redondeo de efectivo', () => {
  it('🔴 el repost lleva el ajuste del pago (lo suma y lo guarda aparte `postCashSaleToDrawer`)', async () => {
    const { postCashSaleToDrawer } = jest.requireMock('@/services/shared/cashDrawerPosting') as { postCashSaleToDrawer: jest.Mock }
    postCashSaleToDrawer.mockClear()
    await defaults.postSale(pago({ amount: '39.92', tipAmount: '0', cashRoundingAmount: '0.08' }) as never)
    expect(postCashSaleToDrawer.mock.calls[0][0]).toMatchObject({
      amount: '39.92',
      cashRoundingAmount: '0.08',
      llegada: t('2026-08-20T15:00:00Z'),
    })
  })

  it('🔴 la lectura de ventas sin evento trae el ajuste (un select sin él repondría $39.92); los reembolsos no lo llevan', async () => {
    ;(prismaMock as any).$queryRaw = jest.fn().mockResolvedValue([{ id: 'pay-1' }])
    ;(prismaMock as any).payment = { findMany: jest.fn().mockResolvedValue([]) }
    await defaults.findUnpostedCashPayments(new Date('2026-08-20'), new Date('2026-08-27'), 200)
    expect(((prismaMock as any).payment.findMany as jest.Mock).mock.calls[0][0].select).toMatchObject({ cashRoundingAmount: true })
  })
})
