/**
 * 🔴 EL CAJÓN RESTABA LOS REEMBOLSOS PERO NO SUMABA LAS VENTAS.
 *
 * `refund.mobile.service.ts` crea un `CashDrawerEvent` PAY_OUT en cuanto se devuelve
 * efectivo, pero NINGÚN servidor creaba el evento simétrico al COBRAR en efectivo: el
 * tipo `CASH_SALE` sólo podía llegar por el push del cliente a `/cash-drawer/sync`,
 * fire-and-forget y sin cola de reintento. Medido en producción el 2026-08-16:
 * PAY_OUT = 5 eventos / $1,496.00 · CASH_SALE = 1 evento / $13.50.
 *
 * Consecuencia: `calculateExpectedAmount` = inicial + PAY_IN − PAY_OUT, y el cierre
 * de caja acusaba un FALTANTE del tamaño de todas las ventas del día. O sea: le
 * echaba la culpa al cajero por dinero que sí estaba en el cajón.
 *
 * Este archivo fija la simetría del enganche del servidor.
 */

jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import { efectivoAntesDeAbrir, postCashSaleToDrawer, cashSaleDrawerLocalId } from '@/services/shared/cashDrawerPosting'
import { prismaMock } from '../../../__helpers__/setup'

const VENUE = 'venue-1'

const pagoEnEfectivo = (over: Record<string, unknown> = {}) => ({
  venueId: VENUE,
  paymentId: 'payment-1',
  caja: { tipo: 'PRINCIPAL' as const },
  method: 'CASH',
  status: 'COMPLETED',
  type: 'REGULAR',
  amount: 100,
  tipAmount: 0,
  staffId: 'staff-1',
  staffName: 'Cajero',
  orderId: 'order-1',
  ...over,
})

describe('postCashSaleToDrawer — la venta en efectivo SUMA al cajón', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    ;(prismaMock as any).cashDrawerSession = {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({}),
      findFirst: jest.fn().mockResolvedValue({ id: 'session-1' }),
      findMany: jest.fn().mockResolvedValue([]),
    }
    ;(prismaMock as any).cashDrawerEvent = {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue(null),
    }
  })

  // ── LO NUEVO ────────────────────────────────────────────────────────────────

  it('🔴 una venta en efectivo con caja ABIERTA crea un CashDrawerEvent CASH_SALE por el monto cobrado', async () => {
    const outcome = await postCashSaleToDrawer(pagoEnEfectivo({ amount: 250.5 }))

    expect(outcome).toBe('POSTED')
    const args = (prismaMock as any).cashDrawerEvent.createMany.mock.calls[0][0]
    expect(args.data[0]).toMatchObject({
      sessionId: 'session-1',
      venueId: VENUE,
      type: 'CASH_SALE',
      staffId: 'staff-1',
      staffName: 'Cajero',
      orderId: 'order-1',
    })
    expect(Number(args.data[0].amount)).toBe(250.5)
  })

  it('🔴 la propina cobrada en efectivo ENTRA al cajón (está físicamente ahí hasta que se reparta)', async () => {
    await postCashSaleToDrawer(pagoEnEfectivo({ amount: 100, tipAmount: 20 }))

    const args = (prismaMock as any).cashDrawerEvent.createMany.mock.calls[0][0]
    expect(Number(args.data[0].amount)).toBe(120)
  })

  it('🔴 SIN caja abierta el cobro NO truena: la caja jamás puede impedir una venta', async () => {
    ;(prismaMock as any).cashDrawerSession.findFirst.mockResolvedValue(null)

    await expect(postCashSaleToDrawer(pagoEnEfectivo())).resolves.toBe('NO_OPEN_DRAWER')
    expect((prismaMock as any).cashDrawerEvent.createMany).not.toHaveBeenCalled()
  })

  it('🔴 si la escritura del evento REVIENTA, tampoco truena el cobro (fail-open duro)', async () => {
    ;(prismaMock as any).cashDrawerEvent.createMany.mockRejectedValue(new Error('DB caída'))

    await expect(postCashSaleToDrawer(pagoEnEfectivo())).resolves.toBe('FAILED')
  })

  it('una venta con TARJETA no toca la caja', async () => {
    await expect(postCashSaleToDrawer(pagoEnEfectivo({ method: 'CREDIT_CARD' }))).resolves.toBe('NOT_DRAWER_CASH')
    expect((prismaMock as any).cashDrawerSession.findFirst).not.toHaveBeenCalled()
    expect((prismaMock as any).cashDrawerEvent.createMany).not.toHaveBeenCalled()
  })

  it('un cobro declarado a mano (transferencia registrada) tampoco toca la caja', async () => {
    await expect(postCashSaleToDrawer(pagoEnEfectivo({ method: 'BANK_TRANSFER' }))).resolves.toBe('NOT_DRAWER_CASH')
  })

  it('🔴 la pregunta "¿está en el cajón?" la contesta tenderSemantics, no un method===CASH local', async () => {
    // Un tender personalizado que cuenta como efectivo físico (vale de despensa)
    // viaja como method=OTHER + tenderCountsAsCash=true. Con un check local de
    // `method === 'CASH'` este dinero se quedaba fuera del arqueo.
    const outcome = await postCashSaleToDrawer(
      pagoEnEfectivo({ method: 'OTHER', tenderTypeId: 'tender-vale', tenderCountsAsCash: true, amount: 80 }),
    )

    expect(outcome).toBe('POSTED')
    expect(Number((prismaMock as any).cashDrawerEvent.createMany.mock.calls[0][0].data[0].amount)).toBe(80)
  })

  it('🔴 `fundsFlow` manda sobre el método: un OTHER estampado CASH_DRAWER entra', async () => {
    await expect(postCashSaleToDrawer(pagoEnEfectivo({ method: 'OTHER', fundsFlow: 'CASH_DRAWER' }))).resolves.toBe('POSTED')
  })

  it('un pago que aún no está COMPLETED no mueve el cajón', async () => {
    await expect(postCashSaleToDrawer(pagoEnEfectivo({ status: 'PENDING' }))).resolves.toBe('NOT_COMPLETED')
    expect((prismaMock as any).cashDrawerEvent.createMany).not.toHaveBeenCalled()
  })

  // ── IDEMPOTENCIA ────────────────────────────────────────────────────────────

  it('🔴 la llave del evento se DERIVA del paymentId: reproducir el mismo pago del outbox no duplica el movimiento', async () => {
    await postCashSaleToDrawer(pagoEnEfectivo({ paymentId: 'payment-42' }))

    const args = (prismaMock as any).cashDrawerEvent.createMany.mock.calls[0][0]
    expect(args.data[0].localId).toBe(cashSaleDrawerLocalId('payment-42'))
    // El índice @@unique([venueId, localId]) es el candado; skipDuplicates hace que
    // el reintento sea un no-op en vez de un P2002 que tumbe la respuesta del cobro.
    expect(args.skipDuplicates).toBe(true)
  })

  it('🔴 un reintento reporta ALREADY_POSTED (Postgres lo saltó), no un segundo movimiento', async () => {
    ;(prismaMock as any).cashDrawerEvent.createMany.mockResolvedValue({ count: 0 })

    await expect(postCashSaleToDrawer(pagoEnEfectivo())).resolves.toBe('ALREADY_POSTED')
  })

  // ── REGRESIÓN: no romper lo que ya existía ──────────────────────────────────

  it('🔴 un REEMBOLSO no entra por aquí — su PAY_OUT ya resta, y sumarlo lo restaría dos veces', async () => {
    // El refund crea su propio PAY_OUT (`refund.mobile.service.ts:178`) y guarda el
    // Payment con monto NEGATIVO + status COMPLETED. Si el enganche de ventas lo
    // tomara, el cajón movería el reembolso dos veces.
    await expect(postCashSaleToDrawer(pagoEnEfectivo({ type: 'REFUND', amount: -50 }))).resolves.toBe('NOT_DRAWER_CASH')
    expect((prismaMock as any).cashDrawerEvent.createMany).not.toHaveBeenCalled()
  })

  it('un cobro en $0 (cuenta cortesiada al 100%) no ensucia el cajón con un movimiento vacío', async () => {
    await expect(postCashSaleToDrawer(pagoEnEfectivo({ amount: 0, tipAmount: 0 }))).resolves.toBe('NOT_DRAWER_CASH')
  })

  it('un pago de prueba (type TEST, demo en vivo) no mueve dinero real', async () => {
    await expect(postCashSaleToDrawer(pagoEnEfectivo({ type: 'TEST' }))).resolves.toBe('NOT_DRAWER_CASH')
  })

  // «Cobrar sin red» (S5, D4) y v12.1 B3: la venta tardía de un turno cerrado va a la gaveta LIGADA a ese turno; sin gaveta ligada es
  // «sin corte», aunque haya otra caja abierta (en la de hoy sería un faltante falso).
  it('regresión: el aparato «Ninguna» no maneja efectivo: ni con una caja abierta entra a un cajón', async () => {
    ;(prismaMock as any).cashDrawerSession.findFirst.mockResolvedValue({ id: 'session-1', status: 'OPEN' })
    await expect(postCashSaleToDrawer(pagoEnEfectivo({ caja: { tipo: 'NINGUNA' } }))).resolves.toBe('NOT_DRAWER_CASH')
    expect((prismaMock as any).cashDrawerEvent.createMany).not.toHaveBeenCalled()
  })

  it('🔴 una venta tardía de un turno cerrado sin gaveta ligada no entra a la caja abierta de hoy («sin corte»)', async () => {
    ;(prismaMock as any).cashDrawerSession.findFirst.mockImplementation(async ({ where }: any) =>
      where.shiftId ? null : { id: 'session-1', status: 'OPEN' },
    )
    await expect(postCashSaleToDrawer(pagoEnEfectivo({ posRawData: { ventaDeTurnoCerrado: 'turno-A' } }))).resolves.toBe('NO_OPEN_DRAWER')
    expect((prismaMock as any).cashDrawerEvent.createMany).not.toHaveBeenCalled()
  })

  // Codex vc-codigo-r1 #1: un «Pago rápido» cobrado sin red ANTES de que abriera la caja abierta de ahora (03:58, del día anterior)
  // no entra por su llegada (04:10) a la caja abierta a las 04:05: lo decide la regla 2 (aquí: «Sin caja»), como el cobro con cuenta.
  it('🔴 un cobro con hora del aparato ANTERIOR a la apertura de la caja abierta no entra por su llegada (cruza las 04:00)', async () => {
    ;(prismaMock as any).cashDrawerSession.findFirst.mockResolvedValue({ id: 'session-1', openedAt: new Date('2026-12-05T10:05:00Z') })
    ;(prismaMock as any).cashDrawerSession.findMany = jest
      .fn()
      .mockResolvedValue([{ id: 'session-1', openedAt: new Date('2026-12-05T10:05:00Z'), closedAt: null }])
    ;(prismaMock as any).venue = { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Mexico_City' }) }

    const outcome = await postCashSaleToDrawer(
      pagoEnEfectivo({ horaDelCobro: new Date('2026-12-05T09:58:00Z'), llegada: new Date('2026-12-05T10:10:00Z') }),
    )

    expect(outcome).toBe('NO_OPEN_DRAWER')
    expect((prismaMock as any).cashDrawerEvent.createMany).not.toHaveBeenCalled()
  })

  it('el mismo cobro hecho DESPUÉS de las 04:00 y antes de abrir sí entra, con la nota «Antes de abrir la caja»', async () => {
    ;(prismaMock as any).cashDrawerSession.findFirst.mockResolvedValue({ id: 'session-1', openedAt: new Date('2026-12-05T10:05:00Z') })
    ;(prismaMock as any).cashDrawerSession.findMany = jest
      .fn()
      .mockResolvedValue([{ id: 'session-1', openedAt: new Date('2026-12-05T10:05:00Z'), closedAt: null }])
    ;(prismaMock as any).venue = { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Mexico_City' }) }

    const outcome = await postCashSaleToDrawer(
      pagoEnEfectivo({ horaDelCobro: new Date('2026-12-05T10:02:00Z'), llegada: new Date('2026-12-05T10:10:00Z') }),
    )

    expect(outcome).toBe('POSTED')
    const fila = (prismaMock as any).cashDrawerEvent.createMany.mock.calls[0][0].data[0]
    expect(fila.sessionId).toBe('session-1')
    expect(fila.note).toMatch(/^Antes de abrir la caja · /)
  })

  it('un cobro en vivo (hora del aparato después de abrir) entra igual que siempre, sin consultas de más', async () => {
    ;(prismaMock as any).cashDrawerSession.findFirst.mockResolvedValue({ id: 'session-1', openedAt: new Date('2026-12-05T10:05:00Z') })
    ;(prismaMock as any).cashDrawerSession.findMany = jest.fn()

    const outcome = await postCashSaleToDrawer(
      pagoEnEfectivo({ horaDelCobro: new Date('2026-12-05T10:09:59Z'), llegada: new Date('2026-12-05T10:10:00Z') }),
    )

    expect(outcome).toBe('POSTED')
    expect((prismaMock as any).cashDrawerSession.findMany).not.toHaveBeenCalled()
  })
})

// Codex vc-codigo-r1 #10: `/current` (también el de las apps viejas, que lo llaman todo el día con la caja abierta) no recorre lo de
// «Antes de abrir» si la caja ya está abierta: la hoja sólo se enseña al abrir, y lo que llegue tarde lo anotan el conciliador o el
// barrido del cierre. Una sola lectura (la sesión abierta) en vez de zona, cierre previo y lotes.
describe('efectivoAntesDeAbrir — con la caja abierta', () => {
  beforeEach(() => jest.clearAllMocks())

  it('con la caja abierta contesta null con UNA lectura (sin zona, cierre previo ni lotes)', async () => {
    const pm = prismaMock as any
    pm.cashDrawerSession.findFirst.mockResolvedValueOnce({ id: 'ses-1', openedAt: new Date('2026-12-05T15:00:00Z') })

    expect(await efectivoAntesDeAbrir(pm, { venueId: 'v1', caja: { tipo: 'PRINCIPAL' } })).toBeNull()
    expect(pm.cashDrawerSession.findFirst).toHaveBeenCalledTimes(1)
    expect(pm.venue.findUnique).not.toHaveBeenCalled()
    expect(pm.$queryRaw).not.toHaveBeenCalled()
  })
})

// Codex vc-codigo-r2 #5: con la caja CERRADA, `/current` (también el de las apps viejas, que no lee el campo) recorría todos los lotes de
// 200 cobros de antes de abrir y sus reembolsos, uno tras otro. La hoja sólo necesita el total y la primera hora: UN agregado en la base,
// con la MISMA selección que la apertura (la apertura sí recorre lotes, porque escribe cada movimiento).
describe('efectivoAntesDeAbrir — con la caja cerrada, un solo agregado', () => {
  beforeEach(() => jest.clearAllMocks())

  it('suma ventas − reembolsos y la primera hora con UNA consulta, tenga 3 o 3,000 cobros', async () => {
    const pm = prismaMock as any
    const desde = new Date('2026-12-05T15:11:00Z')
    pm.cashDrawerSession.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    pm.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
    pm.$queryRaw.mockResolvedValueOnce([{ ventas: '461.00', reembolsos: '100.00', desde }])

    const r = await efectivoAntesDeAbrir(pm, { venueId: 'v1', caja: { tipo: 'PRINCIPAL' }, ahora: new Date('2026-12-05T17:00:00Z') })

    expect(r).toEqual({ cents: 36100, desde })
    expect(pm.$queryRaw).toHaveBeenCalledTimes(1)
  })

  it('sin nada cobrado antes de abrir: null', async () => {
    const pm = prismaMock as any
    pm.cashDrawerSession.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    pm.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
    pm.$queryRaw.mockResolvedValueOnce([{ ventas: null, reembolsos: null, desde: null }])

    expect(await efectivoAntesDeAbrir(pm, { venueId: 'v1', caja: { tipo: 'PRINCIPAL' } })).toBeNull()
    expect(pm.$queryRaw).toHaveBeenCalledTimes(1)
  })
})
