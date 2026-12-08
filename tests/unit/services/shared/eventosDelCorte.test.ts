/**
 * hz:de3ca3e4:D1 (plan v11 C): el lector único del corte y el bloque «Llegó después».
 *
 * Sobrante +80 firmado; después llega una venta de $80 → «Llegó después» +80 y la diferencia con lo que llegó es 0. Faltante −50 y llega
 * un retiro de $50 → −50 y 0. Sin conteo → `null`. El corte firmado nunca cambia: esto sólo se lee debajo.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import { Prisma } from '@prisma/client'
import { armarLlegoDespues, DEL_CORTE, eventosDelCorte, llegoDespuesDe, paymentIdDeLaLlave } from '@/services/shared/eventosDelCorte'
import { getDrawerSessions } from '@/services/dashboard/cashDrawer.dashboard.service'
import { getHistory } from '@/services/mobile/cash-drawer.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'

const D = (v: string) => new Prisma.Decimal(v)
const HORA = new Date('2026-12-08T18:00:00.000Z')
const tardio = (over: Record<string, unknown> = {}) => ({
  sessionId: 's-1',
  type: 'CASH_SALE' as const,
  amount: D('80.00'),
  createdAt: HORA,
  localId: 'srv-cash-sale:pay-1',
  createdByDeviceUid: null as string | null,
  ...over,
})

describe('eventosDelCorte', () => {
  it('agrega el filtro del corte y conserva el resto (where, orden, select)', () => {
    expect(eventosDelCorte({ where: { type: 'PAY_IN' }, orderBy: { createdAt: 'asc' } })).toEqual({
      where: { type: 'PAY_IN', posteriorAlCierre: false },
      orderBy: { createdAt: 'asc' },
    })
    expect(DEL_CORTE).toEqual({ posteriorAlCierre: false })
  })

  it('las llaves del servidor dan el paymentId; las del aparato no', () => {
    expect(paymentIdDeLaLlave('srv-cash-sale:p1')).toBe('p1')
    expect(paymentIdDeLaLlave('srv-refund:p2')).toBe('p2')
    expect(paymentIdDeLaLlave('srv-third-party:p3')).toBe('p3')
    expect(paymentIdDeLaLlave('8f0e-uuid-del-aparato')).toBeNull()
    expect(paymentIdDeLaLlave(null)).toBeNull()
  })
})

describe('armarLlegoDespues', () => {
  it('🔴 sobrante +80 y llega una venta de $80 → total +80, diferencia con lo que llegó 0', () => {
    expect(armarLlegoDespues(D('80.00'), [tardio()], new Map([['pay-1', 'tablet-1']]))).toEqual({
      llegoDespues: [{ tipo: 'CASH_SALE', monto: 80, hora: HORA.toISOString(), llave: 'srv-cash-sale:pay-1', aparato: 'tablet-1' }],
      totalLlegoDespues: 80,
      diferenciaConLoQueLlego: 0,
    })
  })

  it('🔴 faltante −50 y llega un retiro de $50 → total −50, diferencia 0; el aparato del movimiento gana al del cobro', () => {
    const r = armarLlegoDespues(-50, [tardio({ type: 'PAY_OUT', amount: D('50'), localId: 'uuid-1', createdByDeviceUid: 'tablet-2' })])
    expect(r).toMatchObject({ totalLlegoDespues: -50, diferenciaConLoQueLlego: 0 })
    expect(r.llegoDespues[0]).toMatchObject({ tipo: 'PAY_OUT', monto: -50, aparato: 'tablet-2', llave: 'uuid-1' })
  })

  it('sin conteo (overShort null) la diferencia es null; sin aparato conocido, null', () => {
    const r = armarLlegoDespues(null, [tardio({ localId: null })])
    expect(r.diferenciaConLoQueLlego).toBeNull()
    expect(r.llegoDespues[0].aparato).toBeNull()
  })

  it('la venta ya trae su redondeo adentro: $39.92 cobrados como $40.00 cuentan una vez ($40.00)', () => {
    expect(armarLlegoDespues(D('0'), [tardio({ amount: D('40.00'), cashRoundingAmount: D('0.08') })]).totalLlegoDespues).toBe(40)
  })

  it('nada llegó después → lista vacía, total 0 y la diferencia es la firmada', () => {
    expect(armarLlegoDespues(D('12.50'), [])).toEqual({ llegoDespues: [], totalLlegoDespues: 0, diferenciaConLoQueLlego: 12.5 })
  })
})

describe('llegoDespuesDe', () => {
  function db(eventos: any[], sumas: any[], pagos: any[] = []) {
    return {
      cashDrawerEvent: { findMany: jest.fn().mockResolvedValue(eventos), groupBy: jest.fn().mockResolvedValue(sumas) },
      payment: { findMany: jest.fn().mockResolvedValue(pagos) },
    }
  }

  it('sesiones abiertas: no lee nada', async () => {
    const d = db([], [])
    expect((await llegoDespuesDe(d as any, 'v-1', [{ id: 's-1', status: 'OPEN', overShort: null }])).size).toBe(0)
    expect(d.cashDrawerEvent.findMany).not.toHaveBeenCalled()
  })

  it('lee sólo lo marcado, acotado al negocio y a las cerradas; el total sale de la suma de la base y el aparato del cobro', async () => {
    const d = db(
      [tardio()],
      [
        { sessionId: 's-1', type: 'CASH_SALE', _sum: { amount: D('80') } },
        { sessionId: 's-1', type: 'PAY_OUT', _sum: { amount: D('30') } },
      ],
      [{ id: 'pay-1', createdByDeviceUid: 'tablet-1' }],
    )
    const r = await llegoDespuesDe(d as any, 'v-1', [
      { id: 's-1', status: 'CLOSED', overShort: D('80') },
      { id: 's-2', status: 'CLOSED', overShort: null },
      { id: 's-3', status: 'OPEN', overShort: null },
    ])
    const args = d.cashDrawerEvent.findMany.mock.calls[0][0]
    expect(args.where).toEqual({ venueId: 'v-1', sessionId: { in: ['s-1', 's-2'] }, posteriorAlCierre: true })
    expect(args.take).toBeGreaterThan(0)
    expect(d.payment.findMany.mock.calls[0][0].where).toEqual({ venueId: 'v-1', id: { in: ['pay-1'] } })
    // +80 − 30 = 50 (la suma, aunque la lista sólo trajera una fila); diferencia 80 − 50 = 30.
    expect(r.get('s-1')).toMatchObject({ totalLlegoDespues: 50, diferenciaConLoQueLlego: 30 })
    expect(r.get('s-1')!.llegoDespues[0].aparato).toBe('tablet-1')
    expect(r.get('s-2')).toEqual({ llegoDespues: [], totalLlegoDespues: 0, diferenciaConLoQueLlego: null })
    expect(r.has('s-3')).toBe(false)
  })
})

/** Una sesión CERRADA y contada (+80) con su venta del corte; la venta tardía vive aparte (marcada). */
const sesionCerrada = () => ({
  id: 's-1',
  venueId: 'v-1',
  status: 'CLOSED',
  cashRegisterId: null,
  cashRegister: null,
  deviceName: null,
  openedByStaffId: 'st',
  openedByName: 'Ana',
  openedAt: new Date('2026-12-08T14:00:00.000Z'),
  closedByStaffId: 'st',
  closedByName: 'Ana',
  closedAt: new Date('2026-12-08T17:00:00.000Z'),
  startingAmount: D('500'),
  actualAmount: D('580'),
  overShort: D('80'),
  closingNote: null,
  shiftId: null,
  events: [
    {
      id: 'e-1',
      sessionId: 's-1',
      type: 'OPEN',
      amount: D('500'),
      note: null,
      staffId: 'st',
      staffName: 'Ana',
      orderId: null,
      localId: null,
      createdAt: new Date('2026-12-08T14:00:00.000Z'),
    },
  ],
})

function mundoDeLectura() {
  prismaMock.cashDrawerSession.findMany.mockResolvedValue([sesionCerrada()] as any)
  prismaMock.cashDrawerSession.count.mockResolvedValue(1)
  ;(prismaMock.cashDrawerEvent.findMany as jest.Mock).mockResolvedValue([tardio()])
  ;(prismaMock.cashDrawerEvent.groupBy as jest.Mock).mockResolvedValue([{ sessionId: 's-1', type: 'CASH_SALE', _sum: { amount: D('80') } }])
  prismaMock.payment.findMany.mockResolvedValue([{ id: 'pay-1', createdByDeviceUid: 'tablet-1' }] as any)
}

describe('las lecturas de la caja usan el lector del corte y enseñan «Llegó después»', () => {
  beforeEach(() => mundoDeLectura())

  it('🔴 DASHBOARD (historial): eventos sólo del corte, el esperado firmado intacto y «Llegó después» debajo', async () => {
    const r = await getDrawerSessions('v-1', { page: 1, pageSize: 20 }, true)
    expect(prismaMock.cashDrawerSession.findMany.mock.calls[0][0].include.events.where).toEqual({ posteriorAlCierre: false })
    expect(r.sessions[0]).toMatchObject({
      expectedAmount: 500,
      overShort: 80,
      cashSales: 0,
      totalLlegoDespues: 80,
      diferenciaConLoQueLlego: 0,
      llegoDespues: [{ tipo: 'CASH_SALE', monto: 80, aparato: 'tablet-1' }],
    })
  })

  it('🔴 POS (historial): `events` sin lo posterior (lo leen las apps viejas) y los campos nuevos aditivos', async () => {
    const r = await getHistory('v-1')
    expect(prismaMock.cashDrawerSession.findMany.mock.calls[0][0].include.events.where).toEqual({ posteriorAlCierre: false })
    expect(r.sessions[0]).toMatchObject({ expectedAmount: 500, overShort: 80, totalLlegoDespues: 80, diferenciaConLoQueLlego: 0 })
    expect(r.sessions[0].events.map((e: any) => e.type)).toEqual(['OPEN'])
  })

  it('regresión: una sesión ABIERTA del panel no trae los campos de «Llegó después»', async () => {
    prismaMock.cashDrawerSession.findMany.mockResolvedValue([
      { ...sesionCerrada(), status: 'OPEN', actualAmount: null, overShort: null },
    ] as any)
    const r = await getDrawerSessions('v-1', { page: 1, pageSize: 20 }, true)
    expect(r.sessions[0]).not.toHaveProperty('llegoDespues')
    expect(prismaMock.cashDrawerEvent.findMany).not.toHaveBeenCalled()
  })
})
