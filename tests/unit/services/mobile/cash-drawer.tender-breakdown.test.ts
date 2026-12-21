/**
 * Desglose por método de pago del corte (`GET …/cash-drawer/tender-breakdown`).
 *
 * Revisión del 5-sep-2026: era un `findMany` sin `take` que traía cada cobro del rango para sumarlo
 * en memoria, y mientras el único consumidor fue el corte del día de Android/iOS la ventana la
 * acotaba la sesión. El reporte de la PAX usa el MISMO endpoint con «últimos 90 días» o un rango
 * libre: la agregación pasa a SQL (`groupBy`) y el rango se acota aquí, no en el llamador.
 */
jest.mock('@/config/logger', () => ({
  __esModule: true,
  default: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}))

import { getTenderBreakdown, TENDER_BREAKDOWN_MAX_DIAS } from '@/services/mobile/cash-drawer.mobile.service'
import { prismaMock } from '../../../__helpers__/setup'
import { runWithContext } from '@/observability/executionContext'

const VENUE = 'venue-1'
const DESDE = new Date('2026-09-01T06:00:00Z')
const HASTA = new Date('2026-09-02T05:59:59Z')
const dia = 24 * 60 * 60 * 1000

const grupo = (method: string | null, amount: number, tip: number) => ({
  method,
  _sum: { amount, tipAmount: tip },
  _count: { _all: 1 },
})

beforeEach(() => jest.clearAllMocks())

describe('getTenderBreakdown — agrega en SQL y acota el rango', () => {
  it('🔴 agrega con `groupBy` por método (una fila por método), nunca con un findMany de cada cobro', async () => {
    ;(prismaMock as any).payment.groupBy.mockResolvedValue([grupo('CASH', 1000, 0), grupo('CREDIT_CARD', 350.5, 40)])

    const r = await getTenderBreakdown(VENUE, DESDE, HASTA)

    expect((prismaMock as any).payment.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ['method'],
        // Varias cajas (D-M17d): sin aparato = la principal (con una sola caja y nadie en «Ninguna», los mismos pagos de antes).
        where: { venueId: VENUE, status: 'COMPLETED', cashRegisterId: null, sinCaja: false, createdAt: { gte: DESDE, lte: HASTA } },
        _sum: { amount: true, tipAmount: true },
      }),
    )
    expect((prismaMock as any).payment.findMany).not.toHaveBeenCalled()
    // `total` incluye la propina (es lo que entró por ese método); `tips` la desglosa aparte.
    expect(r.tenderBreakdown).toEqual([
      { method: 'CASH', total: 1000, tips: 0 },
      { method: 'CREDIT_CARD', total: 390.5, tips: 40 },
    ])
    expect(r.totalTips).toBe(40)
  })

  it('🔴 un método cuya venta y reembolso se cancelan sigue apareciendo, en cero, en vez de desaparecer del corte', async () => {
    ;(prismaMock as any).payment.groupBy.mockResolvedValue([grupo('CASH', 500, 0), grupo('CREDIT_CARD', 0, 0)])

    const r = await getTenderBreakdown(VENUE, DESDE, HASTA)

    expect(r.tenderBreakdown).toEqual([
      { method: 'CASH', total: 500, tips: 0 },
      { method: 'CREDIT_CARD', total: 0, tips: 0 },
    ])
  })

  it('sin cobros en el rango la lista va VACÍA (es lo que la app lee como «no hubo cobros en este corte»)', async () => {
    ;(prismaMock as any).payment.groupBy.mockResolvedValue([])

    const r = await getTenderBreakdown(VENUE, DESDE, HASTA)

    expect(r.tenderBreakdown).toEqual([])
    expect(r.totalTips).toBe(0)
    expect(r.from).toBe(DESDE.toISOString())
    expect(r.to).toBe(HASTA.toISOString())
  })

  it('un método nulo (fila legacy) se reporta como OTHER', async () => {
    ;(prismaMock as any).payment.groupBy.mockResolvedValue([grupo(null, 20, 0)])

    const r = await getTenderBreakdown(VENUE, DESDE, HASTA)

    expect(r.tenderBreakdown[0].method).toBe('OTHER')
  })

  it(`🔴 rechaza un rango mayor a ${TENDER_BREAKDOWN_MAX_DIAS} días sin tocar la base`, async () => {
    const hasta = new Date(DESDE.getTime() + (TENDER_BREAKDOWN_MAX_DIAS + 1) * dia)

    await expect(getTenderBreakdown(VENUE, DESDE, hasta)).rejects.toThrow(/días/)
    expect((prismaMock as any).payment.groupBy).not.toHaveBeenCalled()
  })

  it(`acepta exactamente ${TENDER_BREAKDOWN_MAX_DIAS} días: el reporte de 90 días de la PAX cabe con margen`, async () => {
    ;(prismaMock as any).payment.groupBy.mockResolvedValue([])
    const hasta = new Date(DESDE.getTime() + TENDER_BREAKDOWN_MAX_DIAS * dia)

    await expect(getTenderBreakdown(VENUE, DESDE, hasta)).resolves.toBeDefined()
  })

  it('rechaza un rango invertido (`to` antes de `from`)', async () => {
    await expect(getTenderBreakdown(VENUE, HASTA, DESDE)).rejects.toThrow(/anterior/)
    expect((prismaMock as any).payment.groupBy).not.toHaveBeenCalled()
  })

  // hz:de3ca3e4:D1 (plan v12 §6, B8): el corte firmado con foto se lee de ella; sin foto, la consulta de siempre.
  it('🔴 B8: la sesión cerrada con su foto se lee de la foto y no consulta los pagos', async () => {
    const foto = {
      version: 1,
      firmadoEn: '2026-12-08T22:00:00.000Z',
      metodos: [
        { method: 'CASH', destino: 'GAVETA', total: 320, tips: 20 },
        { method: 'CARD', destino: 'OTRO', total: 550.5, tips: 50 },
      ],
    }
    ;(prismaMock as any).cashDrawerSession.findFirst.mockResolvedValueOnce({
      desgloseAlFirmar: foto,
      openedAt: new Date('2026-12-08T14:00:00Z'),
      closedAt: new Date('2026-12-08T22:00:00Z'),
    })
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA, 's1')
    expect((prismaMock as any).cashDrawerSession.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 's1', venueId: VENUE, status: 'CLOSED' } }),
    )
    expect(r.tenderBreakdown).toEqual([
      { method: 'CARD', total: 550.5, tips: 50 },
      { method: 'CASH', total: 320, tips: 20 },
    ])
    expect(r.totalTips).toBe(70)
    expect(r.desgloseAlFirmar).toEqual(foto)
    expect((prismaMock as any).payment.groupBy).not.toHaveBeenCalled()
  })

  it('B8: un corte de antes de la foto (sin ella) se lee con la consulta de siempre', async () => {
    ;(prismaMock as any).cashDrawerSession.findFirst
      .mockResolvedValueOnce({ desgloseAlFirmar: null, openedAt: DESDE, closedAt: HASTA })
      .mockResolvedValueOnce({ id: 's1', cashRegisterId: null, openedAt: DESDE, closedAt: HASTA })
    ;(prismaMock as any).cashDrawerEvent.findMany.mockResolvedValue([])
    ;(prismaMock as any).payment.groupBy.mockResolvedValue([grupo('CASH', 100, 0)])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA, 's1')
    expect((prismaMock as any).payment.groupBy).toHaveBeenCalled()
    expect(r.tenderBreakdown).toEqual([{ method: 'CASH', total: 100, tips: 0 }])
    expect(r).not.toHaveProperty('desgloseAlFirmar')
  })
})

// hz:80ad6cb1:D1 «Corte que cuadra con el banco»: el corte en tres partes (`porOrigen`), sólo para el POS y con el switch prendido.
describe('getTenderBreakdown — corte que cuadra con el banco', () => {
  const prender = (on: boolean) => (prismaMock as any).venueSettings.findUnique.mockResolvedValue({ corteQueCuadraEnabled: on })
  const fino = (f: Record<string, unknown>, amount: number, tip: number) => ({
    method: 'CREDIT_CARD',
    type: 'REGULAR',
    fundsFlow: null,
    tenderTypeId: null,
    tenderCountsAsCash: null,
    merchantAccountId: null,
    ecommerceMerchantId: null,
    tenderLabel: null,
    externalSource: null,
    ...f,
    _sum: { amount, tipAmount: tip },
  })
  // Apagado: el groupBy de siempre (por método). Prendido: UNO solo, el fino por las columnas que clasifican (Codex r6 #1).
  const grupos = (porMetodo: unknown[], finos: unknown[]) =>
    (prismaMock as any).payment.groupBy.mockImplementation(async (a: any) => (a.by.length === 1 ? porMetodo : finos))
  const devolucion = (f: Record<string, unknown>, amount: number, original: string) => ({
    method: 'CREDIT_CARD',
    fundsFlow: null,
    tenderTypeId: null,
    tenderCountsAsCash: null,
    merchantAccountId: null,
    ecommerceMerchantId: null,
    tenderLabel: null,
    externalSource: null,
    ...f,
    amount,
    tipAmount: 0,
    processorData: { originalPaymentId: original },
  })

  it('apagado: la respuesta es la de hoy, sin porOrigen ni la consulta fina', async () => {
    prender(false)
    grupos([grupo('CREDIT_CARD', 914, 45.7)], [])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA)
    expect(r).not.toHaveProperty('porOrigen')
    expect(r).not.toHaveProperty('corteQueCuadra')
    expect((prismaMock as any).payment.groupBy).toHaveBeenCalledTimes(1)
  })

  it('🔴 prendido: el Pago rápido y la «Tarjeta» a mano salen separados, y Uber con su nombre (de su tipo de pago)', async () => {
    prender(true)
    grupos(
      [grupo('CREDIT_CARD', 914, 45.7), grupo('OTHER', 253, 0)],
      [
        fino({ type: 'FAST', merchantAccountId: 'm1' }, 457, 45.7),
        fino({ fundsFlow: 'EXTERNAL_RECORDED' }, 457, 0),
        fino({ method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', tenderTypeId: 'tu' }, 253, 0),
      ],
    )
    ;(prismaMock as any).venueTenderType.findMany.mockResolvedValue([{ id: 'tu', name: 'Uber Eats' }])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA)
    expect(r.porOrigen).toEqual([
      { seccion: 'AVOQADO', etiqueta: 'Tarjeta de crédito', method: 'CREDIT_CARD', total: 502.7, tips: 45.7 },
      { seccion: 'OTRAS', etiqueta: 'Tarjeta de crédito', method: 'CREDIT_CARD', total: 457, tips: 0 },
      { seccion: 'OTRAS', etiqueta: 'Uber Eats', method: 'OTHER', total: 253, tips: 0 },
    ])
    // 🔴 r6 #1: `tenderBreakdown` sale de la MISMA agrupación (una sola lectura), así nunca contradice a las partes.
    expect((prismaMock as any).payment.groupBy).toHaveBeenCalledTimes(1)
    expect(r.tenderBreakdown).toEqual([
      { method: 'CREDIT_CARD', total: 959.7, tips: 45.7 },
      { method: 'OTHER', total: 253, tips: 0 },
    ])
    expect(r.totalTips).toBe(45.7)
    expect((prismaMock as any).venueTenderType.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: VENUE, id: { in: ['tu'] } } }),
    )
  })

  it('«Clip» devuelto por el mismo medio, sin nombre propio, toma el nombre de su cobro; la suma del método no cambia', async () => {
    prender(true)
    grupos(
      [grupo('OTHER', 0, 0)],
      [
        fino({ method: 'OTHER', source: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', externalSource: 'Clip' }, 100, 0),
        fino({ method: 'OTHER', type: 'REFUND', fundsFlow: 'EXTERNAL_RECORDED' }, -100, 0),
      ],
    )
    ;(prismaMock as any).payment.findMany
      .mockResolvedValueOnce([devolucion({ method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED' }, -100, 'p1')])
      .mockResolvedValueOnce([{ id: 'p1', method: 'OTHER', tenderLabel: null, externalSource: 'Clip', tenderType: null }])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA)
    const calls = (prismaMock as any).payment.findMany.mock.calls.map((c: any[]) => c[0])
    expect(calls[0].take).toBe(500)
    expect(calls[1].where).toEqual({ venueId: VENUE, id: { in: ['p1'] } })
    expect(r.porOrigen).toEqual([{ seccion: 'OTRAS', etiqueta: 'Clip', method: 'OTHER', total: 0, tips: 0 }])
  })

  it('🔴 nunca a una terminal: sus «Reportes» usan el mismo endpoint', async () => {
    prender(true)
    grupos([grupo('CREDIT_CARD', 100, 0)], [fino({}, 100, 0)])
    const r: any = await runWithContext({ correlationId: 'c', source: 'http', entrypoint: 'GET x', terminalSerial: 'AVQD-1' } as any, () =>
      getTenderBreakdown(VENUE, DESDE, HASTA),
    )
    expect(r).not.toHaveProperty('porOrigen')
    expect(r).not.toHaveProperty('corteQueCuadra')
  })

  it('🔴 la firma manda: firmado prendido y hoy apagado, sale con su porOrigen de la foto (y la foto sin él)', async () => {
    prender(false)
    const porOrigen = [{ seccion: 'AVOQADO', etiqueta: 'Tarjeta de crédito', method: 'CREDIT_CARD', total: 10, tips: 0 }]
    const metodos = [{ method: 'CREDIT_CARD', destino: 'OTRO', total: 10, tips: 0 }]
    ;(prismaMock as any).cashDrawerSession.findFirst.mockResolvedValueOnce({
      desgloseAlFirmar: { version: 1, firmadoEn: '2026-12-08T22:00:00.000Z', metodos, porOrigen },
      openedAt: DESDE,
      closedAt: HASTA,
    })
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA, 's1')
    expect(r.porOrigen).toEqual(porOrigen)
    expect(r.desgloseAlFirmar).toEqual({ version: 1, firmadoEn: '2026-12-08T22:00:00.000Z', metodos })
    expect((prismaMock as any).payment.groupBy).not.toHaveBeenCalled()
  })

  it('🔴 la firma manda: firmado apagado y hoy prendido, sale SIN porOrigen (no se reconstruye)', async () => {
    prender(true)
    const metodos = [{ method: 'CREDIT_CARD', destino: 'OTRO', total: 10, tips: 0 }]
    ;(prismaMock as any).cashDrawerSession.findFirst.mockResolvedValueOnce({
      desgloseAlFirmar: { version: 1, firmadoEn: '2026-12-08T22:00:00.000Z', metodos },
      openedAt: DESDE,
      closedAt: HASTA,
    })
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA, 's1')
    expect(r).not.toHaveProperty('porOrigen')
  })

  it('🔴 un corte firmado SIN foto (cierre automático o relevo) sale como hoy aunque esté prendido', async () => {
    prender(true)
    ;(prismaMock as any).cashDrawerSession.findFirst
      .mockResolvedValueOnce({ desgloseAlFirmar: null, openedAt: DESDE, closedAt: HASTA })
      .mockResolvedValueOnce({ id: 's1', cashRegisterId: null, openedAt: DESDE, closedAt: HASTA })
    ;(prismaMock as any).cashDrawerEvent.findMany.mockResolvedValue([])
    grupos([grupo('CREDIT_CARD', 100, 0)], [fino({}, 100, 0)])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA, 's1')
    expect(r).not.toHaveProperty('porOrigen')
    expect((prismaMock as any).payment.groupBy).toHaveBeenCalledTimes(1)
  })
  it('🔴 r6 #2: la devolución de una liga (sin comercio propio) resta en «Lo deposita Avoqado», donde entró su cobro', async () => {
    prender(true)
    grupos([], [fino({ ecommerceMerchantId: 'e1' }, 100, 0), fino({ type: 'REFUND' }, -40, 0)])
    ;(prismaMock as any).payment.findMany
      .mockResolvedValueOnce([devolucion({}, -40, 'p1')])
      .mockResolvedValueOnce([
        { id: 'p1', method: 'CREDIT_CARD', type: 'REGULAR', fundsFlow: null, ecommerceMerchantId: 'e1', tenderType: null },
      ])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA)
    expect(r.porOrigen).toEqual([{ seccion: 'AVOQADO', etiqueta: 'Tarjeta de crédito', method: 'CREDIT_CARD', total: 60, tips: 0 }])
    expect(r.tenderBreakdown).toEqual([{ method: 'CREDIT_CARD', total: 60, tips: 0 }])
  })

  it('🔴 r6 #8: la devolución de un pago de prueba es de prueba, no una devolución de tarjeta real', async () => {
    prender(true)
    grupos([], [fino({ type: 'TEST' }, 100, 0), fino({ type: 'REFUND' }, -100, 0)])
    ;(prismaMock as any).payment.findMany
      .mockResolvedValueOnce([devolucion({}, -100, 'p1')])
      .mockResolvedValueOnce([
        { id: 'p1', method: 'CREDIT_CARD', type: 'TEST', fundsFlow: null, ecommerceMerchantId: null, tenderType: null },
      ])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA)
    expect(r.porOrigen).toEqual([{ seccion: 'OTRAS', etiqueta: 'Pago de prueba', method: 'CREDIT_CARD', total: 0, tips: 0 }])
  })

  it('P1 r7 #2: las tres partes se leen en UNA foto de la base (una devolución a media lectura no inventa una entrada)', async () => {
    prender(true)
    grupos([], [fino({}, 100, 0)])
    await getTenderBreakdown(VENUE, DESDE, HASTA)
    expect((prismaMock as any).$transaction).toHaveBeenCalledWith(
      expect.any(Function),
      // r8 #2 y r9 #2: 1 s para conseguir conexión y 2 s de lectura, también cortados en la base: a la lectura de hoy le quedan 12 de los
      // 15 s que espera la app.
      expect.objectContaining({ isolationLevel: 'RepeatableRead', maxWait: 1_000, timeout: 2_000 }),
    )
    expect((prismaMock as any).$executeRawUnsafe).toHaveBeenCalledWith('SET LOCAL statement_timeout = 2000')
  })

  it('🔴 r9 #4: apagado, ni una lectura de más que pueda fallar: no se vuelve a mirar si la caja se firmó', async () => {
    prender(false)
    ;(prismaMock as any).cashDrawerSession.findFirst
      .mockResolvedValueOnce(null) // abierta
      .mockResolvedValueOnce({ id: 's1', cashRegisterId: null, openedAt: DESDE, closedAt: null }) // la ventana
    ;(prismaMock as any).cashDrawerSession.count.mockRejectedValue(new Error('se cayó la base un momento'))
    ;(prismaMock as any).cashDrawerEvent.findMany.mockResolvedValue([])
    grupos([grupo('CREDIT_CARD', 60, 0)], [])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA, 's1')
    expect(r.tenderBreakdown).toEqual([{ method: 'CREDIT_CARD', total: 60, tips: 0 }])
    expect(r).not.toHaveProperty('corteQueCuadra')
    expect((prismaMock as any).cashDrawerSession.count).not.toHaveBeenCalled()
  })

  it('r9 #4: prendido y sin poder comprobar si se firmó, el corte sale como hoy (no truena)', async () => {
    prender(true)
    ;(prismaMock as any).$transaction.mockRejectedValueOnce(new Error('sin conexiones libres'))
    ;(prismaMock as any).cashDrawerSession.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: 's1', cashRegisterId: null, openedAt: DESDE, closedAt: null })
    ;(prismaMock as any).cashDrawerSession.count.mockRejectedValue(new Error('se cayó la base un momento'))
    ;(prismaMock as any).cashDrawerEvent.findMany.mockResolvedValue([])
    grupos([grupo('CREDIT_CARD', 60, 0)], [])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA, 's1')
    expect(r.tenderBreakdown).toEqual([{ method: 'CREDIT_CARD', total: 60, tips: 0 }])
    expect(r.corteQueCuadra).toBe(true)
  })

  it('P1 r7 #1: si la caja se firmó a media lectura, sale de su foto (firmada apagada: sin porOrigen)', async () => {
    prender(true)
    const metodos = [{ method: 'CREDIT_CARD', destino: 'OTRO', total: 10, tips: 0 }]
    ;(prismaMock as any).cashDrawerSession.findFirst
      .mockResolvedValueOnce(null) // todavía abierta al empezar
      .mockResolvedValueOnce({ id: 's1', cashRegisterId: null, openedAt: DESDE, closedAt: HASTA }) // la ventana ya la ve cerrada
      .mockResolvedValueOnce({ id: 's1' }) // en la foto de la base ya está firmada
      .mockResolvedValueOnce({
        desgloseAlFirmar: { version: 1, firmadoEn: '2026-12-08T22:00:00.000Z', metodos },
        openedAt: DESDE,
        closedAt: HASTA,
      })
    ;(prismaMock as any).cashDrawerSession.count.mockResolvedValue(1)
    ;(prismaMock as any).cashDrawerEvent.findMany.mockResolvedValue([])
    grupos([grupo('CREDIT_CARD', 999, 0)], [fino({}, 999, 0)])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA, 's1')
    expect(r).not.toHaveProperty('porOrigen')
    expect(r.tenderBreakdown).toEqual([{ method: 'CREDIT_CARD', total: 10, tips: 0 }])
    expect((prismaMock as any).payment.groupBy).not.toHaveBeenCalled()
    // r9 #1: el papel que se pidió es un «Corte parcial»: si la foto quedó por método, la caja sigue ocultando en el conteo ciego.
    expect(r.corteQueCuadra).toBe(true)
  })

  it('P1 r7 #7: con más de 200 grupos (un proveedor distinto por cobro) sale como hoy, sin traerlos todos', async () => {
    prender(true)
    grupos(
      [grupo('OTHER', 201, 0)],
      Array.from({ length: 201 }, (_, i) =>
        fino({ method: 'OTHER', fundsFlow: 'EXTERNAL_RECORDED', externalSource: `Proveedor ${i}` }, 1, 0),
      ),
    )
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA)
    expect((prismaMock as any).payment.groupBy.mock.calls[0][0].take).toBe(201)
    expect(r).not.toHaveProperty('porOrigen')
    expect(r.tenderBreakdown).toEqual([{ method: 'OTHER', total: 201, tips: 0 }])
    // r8 #1: sale como hoy, pero la caja sabe que está prendido y sigue ocultando en el conteo ciego.
    expect(r.corteQueCuadra).toBe(true)
  })

  it('P1 si la lectura en tres partes falla, el corte sale como hoy (no truena)', async () => {
    prender(true)
    ;(prismaMock as any).$transaction.mockRejectedValueOnce(new Error('sin conexiones libres'))
    grupos([grupo('CREDIT_CARD', 100, 0)], [])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA)
    expect(r.tenderBreakdown).toEqual([{ method: 'CREDIT_CARD', total: 100, tips: 0 }])
    expect(r).not.toHaveProperty('porOrigen')
    expect(r.corteQueCuadra).toBe(true)
  })

  it('🔴 r6 #5: si no se puede leer el ajuste, el corte sale como hoy (no truena)', async () => {
    ;(prismaMock as any).venueSettings.findUnique.mockRejectedValue(new Error('se cayó la base un momento'))
    grupos([grupo('CREDIT_CARD', 100, 0)], [])
    const r: any = await getTenderBreakdown(VENUE, DESDE, HASTA)
    expect(r.tenderBreakdown).toEqual([{ method: 'CREDIT_CARD', total: 100, tips: 0 }])
    expect(r).not.toHaveProperty('porOrigen')
    expect(r).not.toHaveProperty('corteQueCuadra')
  })
})
