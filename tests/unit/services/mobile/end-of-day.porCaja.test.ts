/**
 * Varias cajas (hz:de3ca3e4:D1, Task 8 · decisión 15): «Cierre del día» por caja. Una fila por caja con lo que debe haber, lo contado y la
 * diferencia; «Sin caja» aparte; el total suma las dos. Campos nuevos y opcionales: lo que ya leían las apps viejas no cambia.
 * La SQL real de «Sin caja» y la ventana que cruza la medianoche se prueban en `tests/integration/cashDrawer/variasCajas.current.test.ts`.
 */
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'

const prismaMock = prisma as any

const ABIERTA = new Date('2026-12-05T15:00:00Z')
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

  it('🔴 las sesiones del día: las que se abrieron, se cerraron o siguen abiertas, con tope; los movimientos se agregan, sin traerlos', async () => {
    await getEndOfDaySummary('venue-1', undefined, true)

    const consulta = prismaMock.cashDrawerSession.findMany.mock.calls[0][0]
    expect(consulta.where.venueId).toBe('venue-1')
    expect(consulta.where.OR).toEqual(
      expect.arrayContaining([
        { status: 'OPEN' },
        { openedAt: expect.objectContaining({ gte: expect.any(Date), lte: expect.any(Date) }) },
        { closedAt: expect.objectContaining({ gte: expect.any(Date), lte: expect.any(Date) }) },
      ]),
    )
    expect(consulta.take).toBeGreaterThan(0)
    expect(prismaMock.cashDrawerEvent.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({ by: ['sessionId', 'type'], where: { sessionId: { in: ['s1', 's2', 's3'] } } }),
    )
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
})
