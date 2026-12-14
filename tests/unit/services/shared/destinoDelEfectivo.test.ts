/**
 * hz:de3ca3e4:D1 (plan v12 §3 + v12.1 B2/B3): ¿a qué caja va un componente de efectivo? UNA sola función (`destinoDelEfectivo`) que
 * usan el cobro en línea, la cola y el conciliador (los dos últimos por `postCashSaleToDrawer` / `postCashRefundToDrawer`).
 *  · con captura → esa gaveta (abierta → normal; cerrada → «llegó después»), nunca otra;
 *  · sin captura → la regla de hoy; si la sesión que resulta ya cerró → «llegó después»;
 *  · sin destino → «sin corte» (ningún movimiento: lo enseña el anti-join de «Efectivo sin corte»).
 * Invariante: cada componente termina en UNO solo de los tres lugares.
 *
 * Un mundo en memoria (sesiones, movimientos, pagos) con las consultas que de verdad hace el helper. Hora de México (UTC−6).
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn().mockResolvedValue(undefined) }))

import {
  capturaDeLasMarcas,
  destinoDelEfectivo,
  marcaDeLaCajaAlGuardar,
  postCashRefundToDrawer,
  postCashSaleToDrawer,
  NOTA_ANTES_DE_ABRIR,
} from '@/services/shared/cashDrawerPosting'
import { prismaMock } from '../../../__helpers__/setup'

const V = 'v1'
const mx = (t: string) => new Date(`2026-12-05T${t}:00.000-06:00`)

type S = {
  id: string
  venueId: string
  cashRegisterId: string | null
  status: 'OPEN' | 'CLOSED'
  openedAt: Date
  closedAt: Date | null
  shiftId: string | null
}
type E = {
  id: string
  venueId: string
  sessionId: string
  type: string
  localId: string
  note: string | null
  posteriorAlCierre: boolean
  amount: unknown
}

function mundo(sesiones: S[], pagos: Array<Record<string, unknown>> = [], eventosIniciales: E[] = []) {
  const eventos: E[] = [...eventosIniciales]
  const sesion = (w: any) =>
    sesiones
      .filter(
        s =>
          (w.id === undefined || s.id === w.id) &&
          (w.venueId === undefined || s.venueId === w.venueId) &&
          (w.shiftId === undefined || s.shiftId === w.shiftId) &&
          (w.status === undefined || s.status === w.status) &&
          (!w.openedAt?.lte || s.openedAt <= w.openedAt.lte) &&
          (!('cashRegisterId' in w) || s.cashRegisterId === w.cashRegisterId),
      )
      .sort((a, b) => b.openedAt.getTime() - a.openedAt.getTime())
  const cashDrawerSession = {
    findFirst: jest.fn(async ({ where }: any) => sesion(where)[0] ?? null),
    findMany: jest.fn(async ({ where }: any) => sesion({ venueId: where.venueId, cashRegisterId: where.cashRegisterId })),
    updateMany: jest.fn(async ({ where }: any) => ({ count: sesion(where).length })),
  }
  const cashDrawerEvent = {
    findFirst: jest.fn(async ({ where }: any) => {
      const llaves: string[] = where.localId?.in ?? [where.localId]
      const e = eventos.find(
        x =>
          x.venueId === where.venueId &&
          llaves.includes(x.localId) &&
          (!where.type || x.type === where.type) &&
          (!where.note?.startsWith || (x.note ?? '').startsWith(where.note.startsWith)),
      )
      if (!e) return null
      const s = sesiones.find(y => y.id === e.sessionId)!
      return { sessionId: e.sessionId, session: { id: s.id, status: s.status, openedAt: s.openedAt } }
    }),
    findMany: jest.fn(async ({ where }: any) =>
      eventos.filter(e => where.localId.in.includes(e.localId)).map(e => ({ localId: e.localId })),
    ),
    createMany: jest.fn(async ({ data }: any) => {
      let count = 0
      for (const f of data) {
        if (eventos.some(e => e.venueId === f.venueId && e.localId === f.localId)) continue
        eventos.push({ id: `e${eventos.length}`, posteriorAlCierre: false, note: null, ...f })
        count++
      }
      return { count }
    }),
  }
  const db = {
    $executeRaw: jest.fn().mockResolvedValue(0),
    venue: { findUnique: jest.fn().mockResolvedValue({ timezone: 'America/Mexico_City' }) },
    cashRegister: { findFirst: jest.fn().mockResolvedValue({ archivedAt: null }) },
    cashDrawerSession,
    cashDrawerEvent,
    payment: { findFirst: jest.fn(async ({ where }: any) => pagos.find(p => p.id === where.id) ?? null) },
    staff: { findUnique: jest.fn().mockResolvedValue({ firstName: 'Ana', lastName: '' }) },
    order: { findFirst: jest.fn().mockResolvedValue({ orderNumber: '7' }) },
  }
  Object.assign(prismaMock as any, db, { $transaction: jest.fn((fn: any) => fn(db)) })
  return { db: db as any, eventos }
}

const A_CERRADA: S = {
  id: 'A',
  venueId: V,
  cashRegisterId: null,
  status: 'CLOSED',
  openedAt: mx('08:00'),
  closedAt: mx('14:00'),
  shiftId: 'tA',
}
const B_ABIERTA: S = { id: 'B', venueId: V, cashRegisterId: null, status: 'OPEN', openedAt: mx('14:05'), closedAt: null, shiftId: 'tB' }
const PRINCIPAL = { tipo: 'PRINCIPAL' as const }
const base = (llegada: string, extra: Record<string, unknown> = {}) => ({
  venueId: V,
  caja: PRINCIPAL,
  llegada: mx(llegada),
  horaDelCobro: null,
  ...extra,
})

beforeEach(() => jest.clearAllMocks())

describe('destinoDelEfectivo · con captura → esa caja, nunca otra', () => {
  it('captura abierta → normal', async () => {
    const { db } = mundo([A_CERRADA, B_ABIERTA])
    expect(await destinoDelEfectivo(db, base('15:00', { captura: { sesionId: 'B' } }))).toEqual({
      sesionId: 'B',
      posterior: false,
      antesDeAbrir: false,
    })
  })

  it('🔴 captura cerrada con B abierta → A «llegó después» (no B)', async () => {
    const { db } = mundo([A_CERRADA, B_ABIERTA])
    expect(await destinoDelEfectivo(db, base('15:00', { captura: { sesionId: 'A' } }))).toEqual({
      sesionId: 'A',
      posterior: true,
      antesDeAbrir: false,
    })
  })

  it('🔴 B3: turno de la TPV con gaveta ligada → esa gaveta (cerrada → posterior); sin gaveta ligada → «sin corte» aunque B esté abierta', async () => {
    const { db } = mundo([A_CERRADA, B_ABIERTA])
    expect(await destinoDelEfectivo(db, base('15:00', { captura: { turnoId: 'tA' } }))).toEqual({
      sesionId: 'A',
      posterior: true,
      antesDeAbrir: false,
    })
    expect(await destinoDelEfectivo(db, base('15:00', { captura: { turnoId: 'turno-sin-gaveta' } }))).toBeNull()
  })

  it('una captura de otro negocio o que no existe no es captura: sigue la regla de hoy', async () => {
    const { db } = mundo([A_CERRADA, B_ABIERTA])
    expect(await destinoDelEfectivo(db, base('15:00', { captura: { sesionId: 'de-otro' } }))).toEqual({
      sesionId: 'B',
      posterior: false,
      antesDeAbrir: false,
    })
  })

  it('«Cambio»: su gaveta manda; la devolución de un Cambio sin gaveta → «sin corte»; el abono sin gaveta → regla de hoy', async () => {
    const { db } = mundo([A_CERRADA, B_ABIERTA])
    expect(await destinoDelEfectivo(db, base('15:00', { exchange: { sesionId: 'A' } }))).toMatchObject({ sesionId: 'A', posterior: true })
    expect(await destinoDelEfectivo(db, base('15:00', { exchange: { sesionId: null }, devolucion: { ventaId: null } }))).toBeNull()
    expect(await destinoDelEfectivo(db, base('15:00', { exchange: { sesionId: null } }))).toMatchObject({ sesionId: 'B', posterior: false })
  })
})

describe('destinoDelEfectivo · sin captura → la regla de hoy', () => {
  it('🔴 cobro en línea: la gaveta que cubría su LLEGADA (A, ya cerrada) → A «llegó después», aunque ahora la abierta sea B (r5 H1)', async () => {
    const { db } = mundo([A_CERRADA, B_ABIERTA])
    expect(await destinoDelEfectivo(db, base('13:59'))).toEqual({ sesionId: 'A', posterior: true, antesDeAbrir: false })
  })

  it('sin gaveta que lo cubra ni que abra después el mismo día → «sin corte»', async () => {
    const { db } = mundo([A_CERRADA])
    expect(await destinoDelEfectivo(db, base('15:00'))).toBeNull()
  })

  it('antes de abrir, el mismo día → la que abre después, con la marca de la regla 2', async () => {
    const { db } = mundo([B_ABIERTA])
    expect(await destinoDelEfectivo(db, base('14:10', { horaDelCobro: mx('14:01') }))).toEqual({
      sesionId: 'B',
      posterior: false,
      antesDeAbrir: true,
    })
  })

  it('dos gavetas encimadas cubren la llegada (datos viejos): gana la ligada al turno; sin turno, la abierta', async () => {
    const A2: S = { ...A_CERRADA, closedAt: mx('15:00') }
    const { db } = mundo([A2, { ...B_ABIERTA, openedAt: mx('13:00') }])
    expect(await destinoDelEfectivo(db, base('14:30', { shiftId: 'tA' }))).toMatchObject({ sesionId: 'A' })
    expect(await destinoDelEfectivo(db, base('14:30'))).toMatchObject({ sesionId: 'B', posterior: false })
  })

  it('el cobro en vivo hecho (según el aparato) antes de que abriera la gaveta no entra por su llegada: lo decide la regla 2', async () => {
    const { db } = mundo([B_ABIERTA])
    expect(await destinoDelEfectivo(db, base('14:10', { horaDelCobro: mx('14:00') }))).toMatchObject({ sesionId: 'B', antesDeAbrir: true })
    expect(db.cashDrawerSession.findMany).toHaveBeenCalled()
  })

  it('devolución: con su venta si una apertura la sumó «antes de abrir» y es de antes de esa apertura', async () => {
    const { db } = mundo(
      [B_ABIERTA],
      [],
      [
        {
          id: 'e',
          venueId: V,
          sessionId: 'B',
          type: 'CASH_SALE',
          localId: 'srv-cash-sale:venta',
          note: `${NOTA_ANTES_DE_ABRIR}13:50`,
          posteriorAlCierre: false,
          amount: 326,
        },
      ],
    )
    expect(await destinoDelEfectivo(db, base('14:00', { devolucion: { ventaId: 'venta' } }))).toMatchObject({ sesionId: 'B' })
  })
})

describe('capturaDeLasMarcas · B2: cajaAlGuardar', () => {
  it('<id> es captura; NINGUNA no (= regla de hoy, NO «sin corte»)', () => {
    expect(capturaDeLasMarcas({ cajaAlGuardar: 'A' }).sesionId).toBe('A')
    expect(capturaDeLasMarcas({ cajaAlGuardar: 'NINGUNA' }).sesionId).toBeNull()
    expect(capturaDeLasMarcas({ ventaDeTurnoCerrado: 'tA', cajaDeLaVentaCerrada: 'A' })).toEqual({ sesionId: 'A', turnoId: 'tA' })
  })

  it('marcaDeLaCajaAlGuardar: la gaveta abierta de su caja, o NINGUNA (sin abierta o aparato «Ninguna»)', async () => {
    const { db } = mundo([A_CERRADA, B_ABIERTA])
    expect(await marcaDeLaCajaAlGuardar(db, V, PRINCIPAL)).toEqual({ cajaAlGuardar: 'B' })
    expect(await marcaDeLaCajaAlGuardar(db, V, { tipo: 'NINGUNA' })).toEqual({ cajaAlGuardar: 'NINGUNA' })
    const vacio = mundo([A_CERRADA])
    expect(await marcaDeLaCajaAlGuardar(vacio.db, V, PRINCIPAL)).toEqual({ cajaAlGuardar: 'NINGUNA' })
  })
})

/** El lugar de UN componente: 'NORMAL', 'POSTERIOR' o 'SIN_CORTE' (ningún movimiento con su llave). Nunca dos. */
function lugar(eventos: E[], llave: string): 'NORMAL' | 'POSTERIOR' | 'SIN_CORTE' {
  const suyos = eventos.filter(e => e.localId === llave)
  expect(suyos.length).toBeLessThanOrEqual(1)
  if (suyos.length === 0) return 'SIN_CORTE'
  return suyos[0].posteriorAlCierre ? 'POSTERIOR' : 'NORMAL'
}

const venta = (over: Record<string, unknown> = {}) => ({
  venueId: V,
  paymentId: 'p1',
  caja: PRINCIPAL,
  method: 'CASH',
  status: 'COMPLETED',
  type: 'REGULAR',
  amount: '80.00',
  tipAmount: '0.00',
  staffId: 'st',
  orderId: 'o1',
  ...over,
})

describe('🔴 invariante: cada componente queda en UNO de normal · posterior · sin corte (y repetir no cambia nada)', () => {
  const casos: Array<[string, Record<string, unknown>, S[], 'NORMAL' | 'POSTERIOR' | 'SIN_CORTE']> = [
    ['captura abierta', { posRawData: { cajaDeLaVenta: 'B' }, llegada: mx('15:00') }, [A_CERRADA, B_ABIERTA], 'NORMAL'],
    ['captura cerrada (B abierta)', { posRawData: { cajaDeLaVenta: 'A' }, llegada: mx('15:00') }, [A_CERRADA, B_ABIERTA], 'POSTERIOR'],
    [
      'turno ligado a A (B abierta)',
      { posRawData: { ventaDeTurnoCerrado: 'tA' }, llegada: mx('15:00') },
      [A_CERRADA, B_ABIERTA],
      'POSTERIOR',
    ],
    [
      'turno sin gaveta (B abierta)',
      { posRawData: { ventaDeTurnoCerrado: 'tX' }, llegada: mx('15:00') },
      [A_CERRADA, B_ABIERTA],
      'SIN_CORTE',
    ],
    ['en línea durante A, ya cerrada', { llegada: mx('13:00') }, [A_CERRADA, B_ABIERTA], 'POSTERIOR'],
    ['en línea durante B', { llegada: mx('15:00') }, [A_CERRADA, B_ABIERTA], 'NORMAL'],
    ['sin caja en todo el día', { llegada: mx('15:00') }, [A_CERRADA], 'SIN_CORTE'],
  ]
  it.each(casos)('%s', async (_n, over, sesiones, esperado) => {
    const w = mundo(sesiones)
    await postCashSaleToDrawer(venta(over) as any)
    await postCashSaleToDrawer(venta(over) as any)
    expect(lugar(w.eventos, 'srv-cash-sale:p1')).toBe(esperado)
  })

  it('Rappi: si la venta ya quedó en A, su entrada por cuenta del tercero va a A (su fila), no a B', async () => {
    const w = mundo(
      [A_CERRADA, B_ABIERTA],
      [],
      [
        {
          id: 'e',
          venueId: V,
          sessionId: 'A',
          type: 'CASH_SALE',
          localId: 'srv-cash-sale:p1',
          note: null,
          posteriorAlCierre: false,
          amount: 80,
        },
      ],
    )
    await postCashSaleToDrawer(venta({ thirdPartyCashAmount: '10.00', llegada: mx('15:00') }) as any)
    expect(w.eventos.find(e => e.localId === 'srv-third-party:p1')).toMatchObject({ sessionId: 'A', posteriorAlCierre: true })
  })

  it('devolución con cajaAlGuardar=A (B abierta) → A «llegó después»; con NINGUNA y sin caja → «sin corte»', async () => {
    const w = mundo([A_CERRADA, B_ABIERTA], [{ id: 'r1', createdAt: mx('15:00'), posRawData: { cajaAlGuardar: 'A' }, processorData: {} }])
    await postCashRefundToDrawer({ venueId: V, refundPaymentId: 'r1', caja: PRINCIPAL, method: 'CASH', amount: 50 } as any)
    expect(lugar(w.eventos, 'srv-refund:r1')).toBe('POSTERIOR')
    const w2 = mundo([A_CERRADA], [{ id: 'r2', createdAt: mx('15:00'), posRawData: { cajaAlGuardar: 'NINGUNA' }, processorData: {} }])
    await postCashRefundToDrawer({ venueId: V, refundPaymentId: 'r2', caja: PRINCIPAL, method: 'CASH', amount: 50 } as any)
    expect(lugar(w2.eventos, 'srv-refund:r2')).toBe('SIN_CORTE')
  })
})

describe('Codex v12 r1 #3: la devolución sin captura desempata por su turno (como el conciliador de develop)', () => {
  const C: S = { id: 'C', venueId: V, cashRegisterId: null, status: 'CLOSED', openedAt: mx('12:00'), closedAt: mx('16:00'), shiftId: 'tC' }
  const devolucion = (id: string, shiftId: string) =>
    postCashRefundToDrawer({ venueId: V, refundPaymentId: id, caja: PRINCIPAL, method: 'CASH', amount: 50, shiftId } as any)

  it('dos gavetas cerradas cubren su llegada: con su turno va a la ligada (llegó después)', async () => {
    const w = mundo([A_CERRADA, C], [{ id: 'r1', createdAt: mx('13:00'), posRawData: { cajaAlGuardar: 'NINGUNA' }, processorData: {} }])
    await devolucion('r1', 'tC')
    expect(w.eventos.find(e => e.localId === 'srv-refund:r1')).toMatchObject({ sessionId: 'C', posteriorAlCierre: true })
  })

  // v12.3 B2: A cerrada y ligada al turno de la devolución, y B abierta SIN liga cubren la misma hora: va a A (su turno), no a B por el
  // atajo de «la abierta».
  it('A cerrada ligada a su turno y B abierta sin liga cubren su llegada → A «llegó después», nunca B', async () => {
    const B_SIN_LIGA: S = { ...B_ABIERTA, openedAt: mx('12:30'), shiftId: null }
    const w = mundo([C, B_SIN_LIGA], [{ id: 'r3', createdAt: mx('13:00'), posRawData: { cajaAlGuardar: 'NINGUNA' }, processorData: {} }])
    await devolucion('r3', 'tC')
    expect(w.eventos.find(e => e.localId === 'srv-refund:r3')).toMatchObject({ sessionId: 'C', posteriorAlCierre: true })
  })

  it('una sola gaveta la cubre, pero ligada a OTRO turno → no se acepta («sin corte»)', async () => {
    const w = mundo([C], [{ id: 'r2', createdAt: mx('13:00'), posRawData: { cajaAlGuardar: 'NINGUNA' }, processorData: {} }])
    await devolucion('r2', 'tOtro')
    expect(lugar(w.eventos, 'srv-refund:r2')).toBe('SIN_CORTE')
  })
})
