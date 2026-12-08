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
  id: 'e-t1',
  venueId: 'v-1',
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
    expect(armarLlegoDespues(D('80.00'), [tardio()], new Map([['pay-1', { aparato: 'tablet-1', hora: HORA }]]))).toEqual({
      llegoDespues: [
        {
          tipo: 'CASH_SALE',
          monto: 80,
          hora: HORA.toISOString(),
          horaDeRegistro: HORA.toISOString(),
          llave: 'srv-cash-sale:pay-1',
          aparato: 'tablet-1',
        },
      ],
      llegoDespuesSiguiente: null,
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
    expect(armarLlegoDespues(D('12.50'), [])).toEqual({
      llegoDespues: [],
      llegoDespuesSiguiente: null,
      totalLlegoDespues: 0,
      diferenciaConLoQueLlego: 12.5,
    })
  })

  it('🔴 B9: la hora es la del COBRO (la del aparato si la hubo, si no la del pago); la de registro va aparte', () => {
    const COBRO = new Date('2026-12-08T15:00:00.000Z')
    const r = armarLlegoDespues(D('0'), [tardio()], new Map([['pay-1', { aparato: null, hora: COBRO }]]))
    expect(r.llegoDespues[0]).toMatchObject({ hora: COBRO.toISOString(), horaDeRegistro: HORA.toISOString() })
  })

  it('sin cobro detrás (retiro del aparato), la hora es la del movimiento', () => {
    const r = armarLlegoDespues(D('0'), [tardio({ type: 'PAY_OUT', localId: 'uuid-1' })])
    expect(r.llegoDespues[0]).toMatchObject({ hora: HORA.toISOString(), horaDeRegistro: HORA.toISOString() })
  })
})

describe('llegoDespuesDe', () => {
  /**
   * Base falsa que SÍ aplica lo que pide la consulta (sesión, tipos, cursor, orden, tope): así las pruebas de página miden el código y no
   * lo que el mock devuelve.
   */
  function baseFalsa(eventos: any[], pagos: any[] = []) {
    const pasa = (e: any, w: any) =>
      e.venueId === w.venueId &&
      e.posteriorAlCierre !== false &&
      (typeof w.sessionId === 'string' ? e.sessionId === w.sessionId : w.sessionId.in.includes(e.sessionId)) &&
      (!w.type || w.type.in.includes(e.type)) &&
      (!w.OR ||
        w.OR.some((o: any) =>
          o.createdAt.gt ? e.createdAt > o.createdAt.gt : e.createdAt.getTime() === o.createdAt.getTime() && e.id > o.id.gt,
        ))
    const orden = (a: any, b: any) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    return {
      cashDrawerEvent: {
        findMany: jest.fn(async (a: any) =>
          eventos
            .filter(e => pasa(e, a.where))
            .sort(orden)
            .slice(0, a.take),
        ),
        groupBy: jest.fn(async (a: any) => {
          const g = new Map<string, any>()
          for (const e of eventos.filter(x => pasa(x, a.where))) {
            const k = `${e.sessionId}|${e.type}`
            const prev = g.get(k) ?? { sessionId: e.sessionId, type: e.type, _sum: { amount: new Prisma.Decimal(0) } }
            prev._sum.amount = prev._sum.amount.plus(e.amount)
            g.set(k, prev)
          }
          return [...g.values()]
        }),
      },
      payment: { findMany: jest.fn(async (a: any) => pagos.filter(p => a.where.id.in.includes(p.id))) },
    }
  }
  /** n ventas tardías de $1 en una sesión, un minuto aparte. */
  const muchos = (n: number, sessionId = 's-1') =>
    Array.from({ length: n }, (_, i) =>
      tardio({
        id: `${sessionId}-e${String(i).padStart(4, '0')}`,
        sessionId,
        amount: D('1'),
        localId: `uuid-${sessionId}-${i}`,
        createdAt: new Date(HORA.getTime() + i * 60_000),
      }),
    )
  const cerrada = (id: string) => ({ id, status: 'CLOSED', overShort: D('0') })

  it('sesiones abiertas: no lee nada', async () => {
    const d = baseFalsa([])
    expect((await llegoDespuesDe(d as any, 'v-1', [{ id: 's-1', status: 'OPEN', overShort: null }])).size).toBe(0)
    expect(d.cashDrawerEvent.findMany).not.toHaveBeenCalled()
  })

  it('lee sólo lo marcado, acotado al negocio y a las cerradas; el total sale de la suma de la base y el aparato del cobro', async () => {
    const d = baseFalsa(
      [tardio(), tardio({ id: 'e-t2', type: 'PAY_OUT', amount: D('30'), localId: 'uuid-2' })],
      [{ id: 'pay-1', createdByDeviceUid: 'tablet-1', clientCreatedAt: null, createdAt: HORA }],
    )
    const r = await llegoDespuesDe(d as any, 'v-1', [
      { id: 's-1', status: 'CLOSED', overShort: D('80') },
      { id: 's-2', status: 'CLOSED', overShort: null },
      { id: 's-3', status: 'OPEN', overShort: null },
    ])
    expect(d.cashDrawerEvent.groupBy.mock.calls[0][0].where).toEqual({
      venueId: 'v-1',
      sessionId: { in: ['s-1', 's-2'] },
      posteriorAlCierre: true,
    })
    // Sólo la sesión que tiene algo posterior se lista (s-2 no tiene nada: no se consulta).
    expect(d.cashDrawerEvent.findMany).toHaveBeenCalledTimes(1)
    expect(d.cashDrawerEvent.findMany.mock.calls[0][0].where).toMatchObject({ venueId: 'v-1', sessionId: 's-1', posteriorAlCierre: true })
    expect(d.payment.findMany.mock.calls[0][0].where).toEqual({ venueId: 'v-1', id: { in: ['pay-1'] } })
    // +80 − 30 = 50; diferencia 80 − 50 = 30.
    expect(r.get('s-1')).toMatchObject({ totalLlegoDespues: 50, diferenciaConLoQueLlego: 30, llegoDespuesSiguiente: null })
    expect(r.get('s-1')!.llegoDespues[0].aparato).toBe('tablet-1')
    expect(r.get('s-2')).toEqual({ llegoDespues: [], llegoDespuesSiguiente: null, totalLlegoDespues: 0, diferenciaConLoQueLlego: null })
    expect(r.has('s-3')).toBe(false)
  })

  it('🔴 B9: una sesión con 201 tardíos trae 200 y un cursor; con el cursor, la siguiente página trae el 201º y ya no hay más', async () => {
    const eventos = muchos(201)
    const d = baseFalsa(eventos)
    const p1 = (await llegoDespuesDe(d as any, 'v-1', [cerrada('s-1')])).get('s-1')!
    expect(p1.llegoDespues).toHaveLength(200)
    expect(p1.llegoDespuesSiguiente).toEqual(expect.any(String))
    // El total es exacto aunque la lista venga acortada.
    expect(p1.totalLlegoDespues).toBe(201)
    expect(p1.diferenciaConLoQueLlego).toBe(-201)

    const p2 = (await llegoDespuesDe(d as any, 'v-1', [cerrada('s-1')], { sesionId: 's-1', cursor: p1.llegoDespuesSiguiente! })).get('s-1')!
    expect(p2.llegoDespues).toHaveLength(1)
    expect(p2.llegoDespues[0].llave).toBe(eventos[200].localId)
    expect(p2.llegoDespuesSiguiente).toBeNull()
    expect(p2.totalLlegoDespues).toBe(201)
  })

  it('🔴 B9: dos sesiones no se roban el tope: cada una trae su propia primera página', async () => {
    const d = baseFalsa([...muchos(201, 's-1'), ...muchos(3, 's-2')])
    const r = await llegoDespuesDe(d as any, 'v-1', [cerrada('s-1'), cerrada('s-2')])
    expect(r.get('s-1')!.llegoDespues).toHaveLength(200)
    expect(r.get('s-2')!.llegoDespues).toHaveLength(3)
    expect(r.get('s-2')!.llegoDespuesSiguiente).toBeNull()
    for (const [a] of d.cashDrawerEvent.findMany.mock.calls) expect(a.take).toBe(201)
  })

  it('el cursor sólo mueve la página de SU sesión; las demás traen su primera página', async () => {
    const d = baseFalsa([...muchos(201, 's-1'), ...muchos(2, 's-2')])
    const p1 = (await llegoDespuesDe(d as any, 'v-1', [cerrada('s-1')])).get('s-1')!
    const r = await llegoDespuesDe(d as any, 'v-1', [cerrada('s-1'), cerrada('s-2')], { sesionId: 's-1', cursor: p1.llegoDespuesSiguiente! })
    expect(r.get('s-1')!.llegoDespues).toHaveLength(1)
    expect(r.get('s-2')!.llegoDespues).toHaveLength(2)
  })

  it('🔴 B9: hora del cobro (la del aparato, si no la del pago) y la de registro aparte', async () => {
    const AP = new Date('2026-12-08T15:00:00.000Z')
    const PAGO = new Date('2026-12-08T16:00:00.000Z')
    const d = baseFalsa(
      [
        tardio({ id: 'e-1', localId: 'srv-cash-sale:p-sin-red' }),
        tardio({ id: 'e-2', localId: 'srv-cash-sale:p-en-linea' }),
        tardio({ id: 'e-3', type: 'PAY_IN', localId: 'uuid-x', createdByDeviceUid: 'tablet-9' }),
      ],
      [
        { id: 'p-sin-red', createdByDeviceUid: 'tablet-1', clientCreatedAt: AP, createdAt: PAGO },
        { id: 'p-en-linea', createdByDeviceUid: null, clientCreatedAt: null, createdAt: PAGO },
      ],
    )
    const l = (await llegoDespuesDe(d as any, 'v-1', [cerrada('s-1')])).get('s-1')!.llegoDespues
    expect(l.map(m => [m.hora, m.horaDeRegistro])).toEqual([
      [AP.toISOString(), HORA.toISOString()],
      [PAGO.toISOString(), HORA.toISOString()],
      [HORA.toISOString(), HORA.toISOString()],
    ])
  })

  it('un cursor ilegible o sin su sesión es 400, nunca un 500', async () => {
    const d = baseFalsa(muchos(2))
    await expect(llegoDespuesDe(d as any, 'v-1', [cerrada('s-1')], { sesionId: 's-1', cursor: 'basura' })).rejects.toMatchObject({
      statusCode: 400,
    })
    await expect(llegoDespuesDe(d as any, 'v-1', [cerrada('s-1')], { cursor: 'basura' })).rejects.toMatchObject({ statusCode: 400 })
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
  prismaMock.payment.findMany.mockResolvedValue([{ id: 'pay-1', createdByDeviceUid: 'tablet-1', clientCreatedAt: null, createdAt: HORA }] as any)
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

  it('B9: el historial (POS y DASHBOARD) acepta `sesionId` + `llegoDespuesCursor` para la página siguiente de ESA sesión', async () => {
    const cursor = Buffer.from(JSON.stringify([HORA.toISOString(), 'e-t0'])).toString('base64url')
    await getHistory('v-1', 1, 20, { sesionId: 's-1', llegoDespuesCursor: cursor })
    expect(prismaMock.cashDrawerSession.findMany.mock.calls[0][0].where).toMatchObject({ venueId: 'v-1', id: 's-1' })
    expect((prismaMock.cashDrawerEvent.findMany as jest.Mock).mock.calls[0][0].where.OR).toBeDefined()
    jest.clearAllMocks()
    mundoDeLectura()
    await getDrawerSessions('v-1', { page: 1, pageSize: 20, sesionId: 's-1', llegoDespuesCursor: cursor }, true)
    expect(prismaMock.cashDrawerSession.findMany.mock.calls[0][0].where).toMatchObject({ venueId: 'v-1', id: 's-1' })
    expect((prismaMock.cashDrawerEvent.findMany as jest.Mock).mock.calls[0][0].where.OR).toBeDefined()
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
