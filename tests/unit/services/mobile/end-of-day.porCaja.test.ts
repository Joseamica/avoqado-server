/**
 * Varias cajas (hz:de3ca3e4:D1, Task 8 · decisión 15): «Cierre del día» por caja. Una fila por caja con lo que debe haber, lo contado y la
 * diferencia; «Sin caja» aparte; el total suma las dos. Campos nuevos y opcionales: lo que ya leían las apps viejas no cambia.
 * La SQL real de «Sin caja» y la ventana que cruza la medianoche se prueban en `tests/integration/cashDrawer/variasCajas.current.test.ts`.
 */
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'

const prismaMock = prisma as any

// B1: una sesión cuenta en el día en que se abrió; «ahora» siempre cae en el día de hoy.
const ABIERTA = new Date()
const sesion = (
  id: string,
  cashRegisterId: string | null,
  status: 'OPEN' | 'CLOSED',
  fondo: number,
  cierre?: { contado: number | null; diferencia: number | null },
) => ({
  id,
  cashRegisterId,
  cashRegister: cashRegisterId ? { name: 'Barra' } : null,
  status,
  openedByName: 'Caja',
  openedAt: ABIERTA,
  startingAmount: new Decimal(fondo),
  actualAmount: cierre?.contado == null ? null : new Decimal(cierre.contado),
  overShort: cierre?.diferencia == null ? null : new Decimal(cierre.diferencia),
})
const ventas = (sessionId: string, type: string, amount: number) => ({ sessionId, type, _sum: { amount: new Decimal(amount) } })

/** Decisión 15: la principal abrió y cerró DOS veces (4,210 firmados, 4,200 contados), Barra abierta (1,850) y $90 «Sin caja». */
function dia15() {
  prismaMock.cashDrawerSession.findMany.mockResolvedValue([
    sesion('s1', null, 'CLOSED', 500, { contado: 2000, diferencia: 0 }),
    sesion('s2', null, 'CLOSED', 500, { contado: 2200, diferencia: -10 }),
    sesion('s3', 'barra', 'OPEN', 1000),
  ])
  prismaMock.cashDrawerEvent.groupBy.mockResolvedValue([ventas('s3', 'CASH_SALE', 900), ventas('s3', 'PAY_OUT', 50)])
  prismaMock.$queryRaw.mockResolvedValue([{ total: new Decimal(90) }])
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
  prismaMock.payment.findMany.mockResolvedValue([
    { method: 'CASH', amount: new Decimal('100.00'), tipAmount: new Decimal('0'), cashRoundingAmount: new Decimal('0') },
  ])
  prismaMock.order.findMany.mockResolvedValue([])
  prismaMock.timeEntry.findMany.mockResolvedValue([])
  dia15()
})

describe('getEndOfDaySummary · por caja (decisión 15)', () => {
  it('🔴 una fila por caja: la principal suma sus dos sesiones; Barra abierta sin contado; «Sin caja» aparte y en el total', async () => {
    const r: any = await getEndOfDaySummary('venue-1', undefined, true)

    expect(r.porCaja).toEqual([
      {
        cajaId: null,
        nombre: 'Caja principal',
        abierta: false,
        debeHaberCents: 421000,
        contadoCents: 420000,
        diferenciaCents: -1000,
        enCursoCents: null,
      },
      {
        cajaId: 'barra',
        nombre: 'Barra',
        abierta: true,
        debeHaberCents: 185000,
        contadoCents: null,
        diferenciaCents: null,
        enCursoCents: 185000,
      },
    ])
    expect(r.sinCajaCents).toBe(9000)
    expect(r.porCajaTotal).toEqual({ debeHaberCents: 615000, contadoCents: 420000, diferenciaCents: -1000 })
    expect(r.openDrawers).toEqual([
      { id: 's3', openedByName: 'Caja', openedAt: ABIERTA.toISOString(), startingAmountCents: 100000, cajaNombre: 'Barra' },
    ])
  })

  it('🔴 B1: las sesiones del día son las que se ABRIERON en él (y las abiertas, para «openDrawers»), con tope; movimientos agregados', async () => {
    await getEndOfDaySummary('venue-1', undefined, true)

    const consulta = prismaMock.cashDrawerSession.findMany.mock.calls[0][0]
    expect(consulta.where.venueId).toBe('venue-1')
    expect(consulta.where.OR).toEqual([{ status: 'OPEN' }, { openedAt: { gte: expect.any(Date), lte: expect.any(Date) } }])
    expect(consulta.take).toBeGreaterThan(0)
    expect(prismaMock.cashDrawerEvent.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ by: ['sessionId', 'type', 'posteriorAlCierre'], where: { sessionId: { in: ['s1', 's2', 's3'] } } }),
    )
  })

  it('🔴 B1: la sesión que cruzó el corte cuenta sólo el día en que se abrió; la abierta de ayer frena pero no suma hoy', async () => {
    const ayer = new Date(Date.now() - 36 * 3_600_000)
    prismaMock.cashDrawerSession.findMany.mockResolvedValue([
      { ...sesion('vieja', null, 'CLOSED', 500, { contado: 800, diferencia: 0 }), openedAt: ayer },
      { ...sesion('abierta-ayer', 'barra', 'OPEN', 1000), openedAt: ayer },
    ])
    prismaMock.cashDrawerEvent.groupBy.mockResolvedValue([])
    const r: any = await getEndOfDaySummary('venue-1', undefined, true)
    expect(r.porCaja).toEqual([])
    expect(r.porCajaTotal.debeHaberCents).toBe(9000)
    expect(r.openDrawers.map((d: any) => d.id)).toEqual(['abierta-ayer'])
  })

  it('🔴 v12 §7: lo que llegó después va en su propio renglón y suma al total del día; el «debe haber» firmado de la caja no cambia', async () => {
    prismaMock.cashDrawerEvent.groupBy.mockResolvedValue([
      ventas('s3', 'CASH_SALE', 900),
      ventas('s3', 'PAY_OUT', 50),
      { ...ventas('s2', 'CASH_SALE', 80), posteriorAlCierre: true },
    ])
    const r: any = await getEndOfDaySummary('venue-1', undefined, true)
    expect(r.porCaja[0]).toMatchObject({ cajaId: null, debeHaberCents: 421000, llegoDespuesCents: 8000 })
    expect(r.porCaja[1]).not.toHaveProperty('llegoDespuesCents')
    expect(r.porCajaTotal.debeHaberCents).toBe(615000 + 8000)

    const ciego: any = await getEndOfDaySummary('venue-1')
    expect(ciego.porCaja[0].llegoDespuesCents).toBeNull()
  })

  it('v12 §7: un cobro de hoy que quedó en el corte de otro día sale como renglón informativo (no suma)', async () => {
    prismaMock.$queryRaw.mockImplementation(async (...call: any[]) =>
      String(call[0]).includes('srv-third-party:')
        ? [{ sesionId: 'domingo', nombre: null, closedAt: new Date('2026-12-07T05:50:00Z'), monto: new Decimal(80) }]
        : [{ total: new Decimal(90) }],
    )
    const r: any = await getEndOfDaySummary('venue-1', undefined, true)
    expect(r.deHoyEnOtroCorte).toEqual([
      { sesionId: 'domingo', cajaNombre: 'Caja principal', cerradaEn: '2026-12-07T05:50:00.000Z', montoCents: 8000 },
    ])
    expect(r.porCajaTotal.debeHaberCents).toBe(615000)
    expect(((await getEndOfDaySummary('venue-1')) as any).deHoyEnOtroCorte).toBeUndefined()
  })

  it('🔴 conteo ciego: sin `cash-drawer:view-expected` no viajan «debe haber» ni «diferencia»; «contado» sí', async () => {
    const r: any = await getEndOfDaySummary('venue-1')

    expect(r.porCaja).toEqual([
      {
        cajaId: null,
        nombre: 'Caja principal',
        abierta: false,
        debeHaberCents: null,
        contadoCents: 420000,
        diferenciaCents: null,
        enCursoCents: null,
      },
      {
        cajaId: 'barra',
        nombre: 'Barra',
        abierta: true,
        debeHaberCents: null,
        contadoCents: null,
        diferenciaCents: null,
        enCursoCents: null,
      },
    ])
    expect(r.porCajaTotal).toEqual({ debeHaberCents: null, contadoCents: 420000, diferenciaCents: null })
    expect(r.sinCajaCents).toBe(9000)
  })

  it('🔴 una caja abierta no frena el cierre: listoParaCerrar true, readyToClose false (apps viejas, igual que hoy)', async () => {
    const r: any = await getEndOfDaySummary('venue-1', undefined, true)
    expect(r.listoParaCerrar).toBe(true)
    expect(r.readyToClose).toBe(false)
  })

  it('una cuenta abierta o alguien checado sí frenan listoParaCerrar', async () => {
    prismaMock.order.findMany.mockResolvedValue([{ total: new Decimal(10) }])
    expect(((await getEndOfDaySummary('venue-1')) as any).listoParaCerrar).toBe(false)
  })

  it('🔴 los campos viejos quedan idénticos a la respuesta de antes', async () => {
    const r: any = await getEndOfDaySummary('venue-1', undefined, true)
    expect(r).toMatchObject({
      sales: {
        totalCents: 10000,
        tipsCents: 0,
        transactionCount: 1,
        averageTicketCents: 10000,
        tenders: [{ method: 'CASH', totalCents: 10000 }],
      },
      openChecks: { count: 0, totalCents: 0 },
      openDrawers: [{ id: 's3', openedByName: 'Caja', openedAt: ABIERTA.toISOString(), startingAmountCents: 100000 }],
      clockedInStaff: [],
      readyToClose: false,
      cashRounding: 0,
    })
  })

  it('sin sesiones en el día: porCaja vacío, el total es «Sin caja» y no se consultan movimientos', async () => {
    prismaMock.cashDrawerSession.findMany.mockResolvedValue([])
    const r: any = await getEndOfDaySummary('venue-1', undefined, true)
    expect(r.porCaja).toEqual([])
    expect(r.porCajaTotal).toEqual({ debeHaberCents: 9000, contadoCents: 0, diferenciaCents: null })
    expect(r.readyToClose).toBe(true)
    expect(prismaMock.cashDrawerEvent.groupBy).not.toHaveBeenCalled()
  })

  it('una cerrada por el sistema (sin conteo): su «debe haber» sale de sus movimientos y no suma contado ni diferencia', async () => {
    prismaMock.cashDrawerSession.findMany.mockResolvedValue([sesion('s9', null, 'CLOSED', 300)])
    prismaMock.cashDrawerEvent.groupBy.mockResolvedValue([ventas('s9', 'CASH_SALE', 200), ventas('s9', 'PAY_IN', 10)])
    const r: any = await getEndOfDaySummary('venue-1', undefined, true)
    expect(r.porCaja).toEqual([
      {
        cajaId: null,
        nombre: 'Caja principal',
        abierta: false,
        debeHaberCents: 51000,
        contadoCents: null,
        diferenciaCents: null,
        enCursoCents: null,
      },
    ])
  })

  it('🔴 M-1: Barra se cerró con −$10 y se reabrió → la fila trae enCursoCents con lo del turno en curso (ya dentro de debeHaberCents)', async () => {
    prismaMock.cashDrawerSession.findMany.mockResolvedValue([
      sesion('b1', 'barra', 'CLOSED', 500, { contado: 990, diferencia: -10 }),
      sesion('b2', 'barra', 'OPEN', 500),
    ])
    prismaMock.cashDrawerEvent.groupBy.mockResolvedValue([ventas('b2', 'CASH_SALE', 200)])

    const r: any = await getEndOfDaySummary('venue-1', undefined, true)
    expect(r.porCaja).toEqual([
      {
        cajaId: 'barra',
        nombre: 'Barra',
        abierta: true,
        debeHaberCents: 170000,
        contadoCents: 99000,
        diferenciaCents: -1000,
        enCursoCents: 70000,
      },
    ])
    // Conteo ciego: tampoco viaja lo del turno en curso.
    expect(((await getEndOfDaySummary('venue-1')) as any).porCaja[0].enCursoCents).toBeNull()
  })

  it('🔴 si la lectura de «Sin caja» falla, el cierre del día responde igual, sin `sinCajaCents` (ausente = sin dato)', async () => {
    prismaMock.$queryRaw.mockRejectedValue(new Error('se cayó la base'))
    const r: any = await getEndOfDaySummary('venue-1', undefined, true)
    expect(r).not.toHaveProperty('sinCajaCents')
    expect(r.porCaja).toHaveLength(2)
    expect(r.porCajaTotal).toEqual({ debeHaberCents: null, contadoCents: 420000, diferenciaCents: -1000 })
    expect(r.sales.totalCents).toBe(10000)
    expect(r.readyToClose).toBe(false)
  })

  // Codex vc-codigo-r2 #4: si la transacción de la foto vence (la Postgres o el tope de Prisma), el respaldo de «Sin caja» reusaba la
  // transacción vencida y tumbaba el cierre ENTERO, también el de las apps viejas. «Sin caja» que falla o vence nunca tumba el cierre.
  it('🔴 si la transacción de la foto vence, el cierre del día responde igual: las cajas leídas aparte, sin `sinCajaCents`', async () => {
    prismaMock.$transaction.mockImplementationOnce(async () => {
      throw new Error('Transaction already closed: A query cannot be executed on an expired transaction.')
    })
    const r: any = await getEndOfDaySummary('venue-1', undefined, true)
    expect(r).not.toHaveProperty('sinCajaCents')
    expect(r.porCaja).toHaveLength(2)
    expect(r.porCaja[0]).toMatchObject({ cajaId: null, debeHaberCents: 421000, contadoCents: 420000, diferenciaCents: -1000 })
    expect(r.openDrawers).toHaveLength(1)
    expect(r.sales.totalCents).toBe(10000)
  })

  it('🔴 «Sin caja» corre con su propio tope de tiempo, dentro de su punto de guardado: lento, se omite sin vencer la foto', async () => {
    await getEndOfDaySummary('venue-1', undefined, true)
    const sentencias = prismaMock.$executeRaw.mock.calls.map((c: any[]) => (c[0] as TemplateStringsArray).join('?'))
    const i = sentencias.findIndex((x: string) => /SAVEPOINT sin_caja/.test(x) && !/ROLLBACK/.test(x))
    expect(i).toBeGreaterThanOrEqual(0)
    expect(sentencias.slice(i + 1).some((x: string) => /statement_timeout/.test(x))).toBe(true)
    // Siempre se regresa al punto de guardado (también si salió bien): el tope no se queda puesto para el resto de la foto.
    expect(sentencias.some((x: string) => /ROLLBACK TO SAVEPOINT sin_caja/.test(x))).toBe(true)
  })
})
