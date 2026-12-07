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
 *   1. 🔴 repone SÓLO ventas que ocurrieron DENTRO de una sesión de caja [openedAt, closedAt].
 *      Una venta hecha sin caja abierta NO se mete en la caja que se abra después: eso movería
 *      dinero histórico a un cierre ajeno y cambiaría un arqueo ya firmado.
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
  postCashSaleToDrawer: jest.fn().mockResolvedValue('POSTED'),
  postCashRefundToDrawer: jest.fn().mockResolvedValue('POSTED'),
  cashRefundDrawerLocalId: jest.fn((paymentId: string) => `srv-refund:${paymentId}`),
}))

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { logAction } from '@/services/dashboard/activity-log.service'
import { CashDrawerReconcilerJob, defaults, elegirCajaParaReponer } from '@/jobs/cash-drawer-reconciler.job'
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
const sesion = (over: Record<string, unknown> = {}) => ({
  id: 's-1',
  venueId: 'v1',
  openedAt: t('2026-08-20T14:00:00Z'),
  closedAt: t('2026-08-20T22:00:00Z'),
  ...over,
})

function makeJob(over: Record<string, unknown> = {}) {
  const deps = {
    cron: noopCron as any,
    now: () => t('2026-08-21T00:00:00Z'),
    retryEntry: ((fn: () => Promise<unknown>) => fn()) as any,
    findUnpostedCashPayments: jest.fn().mockResolvedValue([]),
    findUnpostedCashRefunds: jest.fn().mockResolvedValue([]),
    findSessionsCovering: jest.fn().mockResolvedValue([]),
    postSale: jest.fn().mockResolvedValue('POSTED'),
    postRefund: jest.fn().mockResolvedValue('POSTED'),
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

  it('🔴 #3: una venta apartada sólo entra si su caja capturada la cerró el sistema SIN conteo', () => {
    expect(fuente).toMatch(/a\.status = 'CLOSED' AND a\."actualAmount" IS NULL AND a\."closedByStaffId" IS NULL/)
    expect(fuente).not.toMatch(/^\s*AND p\."posRawData" ->> 'ventaDeTurnoCerrado' IS NULL$/m)
  })

  it('la ventana de VENTAS y la de REEMBOLSOS acotan la caja abierta con la misma forma', () => {
    const formas = fuente.match(/\(s\."closedAt" IS NULL OR p\."createdAt" <= s\."closedAt"\)/g) ?? []
    // Ventas, reembolsos y (Task 7) los candidatos de la regla 2: la sesión que seguía abierta cuando LLEGÓ el pago.
    expect(formas).toHaveLength(3)
  })
})

describe('elegirCajaParaReponer — a qué caja va un cobro cuando más de una cubre el instante', () => {
  // Con la hora REAL del aparato (N1) dos cajas del mismo venue pueden traslaparse: cierre a mano a
  // las 15:00 y reapertura a las 15:05 con `openedAt` 14:00. La vieja regla «la más nueva» movía un
  // cobro de las 14:30 a la caja nueva aunque su `shiftId` apuntara al turno de la vieja.
  const vieja = sesion({ id: 's-vieja', openedAt: t('2026-08-20T08:00:00Z'), closedAt: t('2026-08-20T15:00:00Z'), shiftId: 'turno-viejo' })
  const nueva = sesion({ id: 's-nueva', openedAt: t('2026-08-20T14:00:00Z'), closedAt: null, shiftId: 'turno-nuevo' })

  it('🔴 con dos cajas traslapadas gana la LIGADA al turno del cobro, no la más nueva', () => {
    expect(elegirCajaParaReponer({ shiftId: 'turno-viejo' }, [nueva, vieja])).toEqual({ kind: 'SESSION', id: 's-vieja' })
  })

  it('🔴 con dos cajas traslapadas y un cobro SIN turno no se adivina: es ambiguo', () => {
    expect(elegirCajaParaReponer({ shiftId: null }, [nueva, vieja])).toEqual({ kind: 'AMBIGUOUS', candidates: ['s-nueva', 's-vieja'] })
  })

  it('una sola caja sin liga (anterior a la apertura unificada) sí recibe el cobro, traiga turno o no', () => {
    const legacy = sesion({ id: 's-legacy', shiftId: null })
    expect(elegirCajaParaReponer({ shiftId: 'turno-x' }, [legacy])).toEqual({ kind: 'SESSION', id: 's-legacy' })
    expect(elegirCajaParaReponer({ shiftId: null }, [legacy])).toEqual({ kind: 'SESSION', id: 's-legacy' })
  })

  it('🔴 una sola caja ligada a OTRO turno es una contradicción, no «la única candidata»', () => {
    expect(elegirCajaParaReponer({ shiftId: 'turno-viejo' }, [nueva])).toEqual({ kind: 'AMBIGUOUS', candidates: ['s-nueva'] })
  })

  it('sin ninguna caja que cubra el instante, sigue siendo «fuera de caja»', () => {
    expect(elegirCajaParaReponer({ shiftId: 'turno-viejo' }, [])).toEqual({ kind: 'OUTSIDE' })
  })

  // 🔴 S3 (Codex r6 código #1): la caja que el POS capturó al cobrar sin red manda sobre la hora del cobro.
  it('🔴 la caja capturada que cerró antes de que subiera la venta gana sobre la abierta después, sólo sin conteo', () => {
    const despues = sesion({ id: 's-despues', shiftId: null })
    expect(elegirCajaParaReponer({ shiftId: 'turno-a', cajaDeLaVenta: 's-a' }, [despues])).toEqual({
      kind: 'SESSION',
      id: 's-a',
      fueraDeSuVentana: true,
    })
    expect(elegirCajaParaReponer({ shiftId: 'turno-a', cajaDeLaVenta: 's-a' }, [])).toEqual({
      kind: 'SESSION',
      id: 's-a',
      fueraDeSuVentana: true,
    })
  })

  // 🔴 hz:de3ca3e4:D1 (#3): la venta APARTADA cuya caja cerró el sistema sin conteo vuelve sólo a ESA caja, siempre por el camino estricto
  // (abierta o cerrada sin conteo, comprobado bajo su candado), aunque su ventana la cubra: ahí una caja contada también la cubre.
  it('🔴 venta apartada ⇒ sólo su caja capturada y por el camino estricto, aun dentro de su ventana; sin caja, fuera', () => {
    const a = sesion({ id: 's-a', shiftId: 'turno-a' })
    expect(elegirCajaParaReponer({ shiftId: null, cajaDeLaVenta: 's-a', apartada: true }, [nueva, a])).toEqual({
      kind: 'SESSION',
      id: 's-a',
      fueraDeSuVentana: true,
    })
    expect(elegirCajaParaReponer({ shiftId: null, cajaDeLaVenta: null, apartada: true }, [nueva])).toEqual({ kind: 'OUTSIDE' })
  })

  it('la caja capturada que todavía cubre la hora del cobro se repone como cualquier otra', () => {
    const a = sesion({ id: 's-a', shiftId: 'turno-a' })
    expect(elegirCajaParaReponer({ shiftId: 'turno-a', cajaDeLaVenta: 's-a' }, [nueva, a])).toEqual({ kind: 'SESSION', id: 's-a' })
  })
})

describe('CashDrawerReconcilerJob.runNow', () => {
  it('🔴 un cobro ambiguo NO se repone y se cuenta aparte de «fuera de caja»', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago({ shiftId: null })]),
      findSessionsCovering: jest
        .fn()
        .mockResolvedValue([sesion({ id: 's-nueva', shiftId: 'turno-nuevo' }), sesion({ id: 's-vieja', shiftId: 'turno-viejo' })]),
    })
    const r = await job.runNow()
    expect(deps.postSale).not.toHaveBeenCalled()
    expect(r).toMatchObject({ scanned: 1, reposted: 0, outsideDrawer: 0, ambiguous: 1 })
  })

  it('🔴 el cobro con turno se repone en la caja LIGADA aunque no sea la más nueva', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago({ shiftId: 'turno-viejo' })]),
      findSessionsCovering: jest
        .fn()
        .mockResolvedValue([sesion({ id: 's-nueva', shiftId: 'turno-nuevo' }), sesion({ id: 's-vieja', shiftId: 'turno-viejo' })]),
    })
    const r = await job.runNow()
    expect(deps.postSale).toHaveBeenCalledWith(expect.objectContaining({ id: 'pay-1' }), 's-vieja')
    expect(r).toMatchObject({ reposted: 1, ambiguous: 0 })
  })

  it('🔴 repone una venta en efectivo sin evento que ocurrió DENTRO de una sesión', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago()]),
      findSessionsCovering: jest.fn().mockResolvedValue([sesion()]),
    })
    const r = await job.runNow()
    expect(deps.postSale).toHaveBeenCalledTimes(1)
    expect(deps.postSale).toHaveBeenCalledWith(expect.objectContaining({ id: 'pay-1', venueId: 'v1', amount: 250 }), 's-1')
    expect(r).toMatchObject({ scanned: 1, reposted: 1, outsideDrawer: 0, errors: 0 })
  })

  it('🔴 una venta hecha SIN caja abierta NO se mete en una sesión posterior — se reporta como "fuera de caja"', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago({ createdAt: t('2026-08-20T10:00:00Z') })]), // antes de openedAt
      findSessionsCovering: jest.fn().mockResolvedValue([]),
    })
    const r = await job.runNow()
    expect(deps.postSale).not.toHaveBeenCalled()
    expect(r).toMatchObject({ reposted: 0, outsideDrawer: 1 })
  })

  it('🔴 barrer dos veces no duplica: ALREADY_POSTED no cuenta como repuesto', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago()]),
      findSessionsCovering: jest.fn().mockResolvedValue([sesion()]),
      postSale: jest.fn().mockResolvedValue('ALREADY_POSTED'),
    })
    const r = await job.runNow()
    expect(deps.postSale).toHaveBeenCalledTimes(1)
    expect(r).toMatchObject({ reposted: 0, alreadyPosted: 1 })
  })

  it('repone el PAY_OUT de un reembolso en efectivo sin evento', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashRefunds: jest.fn().mockResolvedValue([pago({ id: 'ref-1', type: 'REFUND', amount: -80 })]),
      findSessionsCovering: jest.fn().mockResolvedValue([sesion()]),
    })
    const r = await job.runNow()
    expect(deps.postRefund).toHaveBeenCalledWith(expect.objectContaining({ id: 'ref-1', type: 'REFUND', amount: -80 }), 's-1')
    expect(r).toMatchObject({ reposted: 1 })
  })

  it('🔴 multi-tenant: la sesión se busca por el venue DEL PAGO', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago({ venueId: 'v2' })]),
      findSessionsCovering: jest.fn().mockResolvedValue([sesion({ venueId: 'v2', id: 's-v2' })]),
    })
    await job.runNow()
    expect(deps.findSessionsCovering).toHaveBeenCalledWith('v2', expect.anything(), null)
    expect(deps.postSale).toHaveBeenCalledWith(expect.anything(), 's-v2')
  })

  it('un fallo en un pago no tumba el barrido: sigue con los demás y lo cuenta', async () => {
    const { job, deps } = makeJob({
      findUnpostedCashPayments: jest.fn().mockResolvedValue([pago({ id: 'pay-a' }), pago({ id: 'pay-b' })]),
      findSessionsCovering: jest.fn().mockResolvedValue([sesion()]),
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
      findSessionsCovering: jest.fn().mockResolvedValue([sesion()]),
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
    await defaults.postRefund({ id: 'ref-9', venueId: 'v-1', orderId: null, amount: -80, tipAmount: -20, method: 'CASH' } as never, 's-1')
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
    expect(sql).toContain('CashDrawerSession') // y dentro de una sesión: sólo lo reparable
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
    expect(sql).toContain('CashDrawerSession')
    expect(sql).toContain('p."createdAt" >= s."openedAt"')
    expect(sql).toContain('s."closedAt" IS NULL OR p."createdAt" <= s."closedAt"')
    expect(sql.indexOf('NOT EXISTS')).toBeLessThan(limitAt)
    expect(sql.indexOf('CashDrawerSession')).toBeLessThan(limitAt)
    expect(sql).toContain('ORDER BY p."createdAt" ASC, p.id ASC')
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
    await defaults.postSale(pago({ amount: '39.92', tipAmount: '0', cashRoundingAmount: '0.08' }) as never, 's-1', false)
    expect(postCashSaleToDrawer.mock.calls[0][0]).toMatchObject({ amount: '39.92', cashRoundingAmount: '0.08', targetSessionId: 's-1' })
  })

  it('🔴 la lectura de ventas sin evento trae el ajuste (un select sin él repondría $39.92); los reembolsos no lo llevan', async () => {
    ;(prismaMock as any).$queryRaw = jest.fn().mockResolvedValue([{ id: 'pay-1' }])
    ;(prismaMock as any).payment = { findMany: jest.fn().mockResolvedValue([]) }
    await defaults.findUnpostedCashPayments(new Date('2026-08-20'), new Date('2026-08-27'), 200)
    expect(((prismaMock as any).payment.findMany as jest.Mock).mock.calls[0][0].select).toMatchObject({ cashRoundingAmount: true })
  })
})
