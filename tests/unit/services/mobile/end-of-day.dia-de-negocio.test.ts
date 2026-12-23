/**
 * «Cierre del día» del POS con el día de negocio (hz:117e7d39:D12, fase 1b de D6).
 *
 * Con la marca de la app nueva, el día va de 4:00 a. m. a 3:59:59.999 del día siguiente en la zona del negocio, como el panel, el
 * correo, la IA y la caja: un bar que hace su cierre a las 2:15 a. m. ve su noche entera, no «un día nuevo y vacío». Y cada cobro
 * cuenta por la hora en que se hizo (la del aparato si se hizo sin red), la misma que usa el «Resumen de ventas», no por la hora en
 * que llegó. Sin la marca (apps viejas), todo sigue como siempre: así su «Cierre del día» y sus «Reportes» dicen el mismo «Hoy».
 */
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'

const prismaMock = prisma as any

/** La app nueva: pide el día de negocio con la marca (`diaDeNegocio=1` → cuarto argumento). */
const conMarca = (ahora?: Date) => getEndOfDaySummary('venue-1', ahora, false, true)

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
  prismaMock.payment.findMany.mockResolvedValue([])
  prismaMock.order.findMany.mockResolvedValue([])
  prismaMock.cashDrawerSession.findMany.mockResolvedValue([])
  prismaMock.timeEntry.findMany.mockResolvedValue([])
  prismaMock.venueAreaTicketSettings.findUnique.mockResolvedValue({ enabled: true })
  prismaMock.areaTicket.aggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: { total: null } })
  prismaMock.areaTicket.findMany.mockResolvedValue([])
})

/** El rango de hora real que el cierre le pidió a Prisma: [desde, hasta] de `clientCreatedAt` (o `createdAt` sin hora del aparato). */
function rangoDeCobros() {
  const where = prismaMock.payment.findMany.mock.calls[0][0].where
  expect(where.AND[0]).toEqual({ venueId: 'venue-1', status: 'COMPLETED' })
  const [conHoraDelAparato, sinHoraDelAparato] = where.AND[1].OR
  expect(sinHoraDelAparato.createdAt).toEqual(conHoraDelAparato.clientCreatedAt)
  expect(sinHoraDelAparato.clientCreatedAt).toBeNull()
  return { gte: conHoraDelAparato.clientCreatedAt.gte.toISOString(), lte: conHoraDelAparato.clientCreatedAt.lte.toISOString() }
}

describe('getEndOfDaySummary · día de negocio de 4:00 a 4:00', () => {
  it('🔴 a la 1:30 a. m. del 5-dic el cierre es el del 4-dic: de las 4:00 del 4 a las 3:59:59.999 del 5 (Ciudad de México)', async () => {
    const r: any = await conMarca(new Date('2026-12-05T07:30:00.000Z')) // 1:30 CDMX

    expect(r.from).toBe('2026-12-04T10:00:00.000Z') // 4:00 CDMX
    expect(r.to).toBe('2026-12-05T09:59:59.999Z') // 3:59:59.999 CDMX
    expect(rangoDeCobros()).toEqual({ gte: r.from, lte: r.to })
  })

  it('🔴 a las 4:10 a. m. ya es el día nuevo; a las 3:59:59.999 todavía es el anterior (bordes exactos)', async () => {
    const nuevo: any = await conMarca(new Date('2026-12-05T10:10:00.000Z')) // 4:10 CDMX
    expect(nuevo.from).toBe('2026-12-05T10:00:00.000Z')

    const anterior: any = await conMarca(new Date('2026-12-05T09:59:59.999Z')) // 3:59:59.999 CDMX
    expect(anterior.from).toBe('2026-12-04T10:00:00.000Z')

    const justo: any = await conMarca(new Date('2026-12-05T10:00:00.000Z')) // 4:00:00.000 CDMX
    expect(justo.from).toBe('2026-12-05T10:00:00.000Z')
  })

  it('🔴 a las 11:50 p. m. el día sigue siendo el mismo (un negocio que cierra antes de medianoche no nota nada)', async () => {
    const r: any = await conMarca(new Date('2026-12-05T05:50:00.000Z')) // 23:50 CDMX del 4-dic

    expect(r.from).toBe('2026-12-04T10:00:00.000Z')
    expect(r.to).toBe('2026-12-05T09:59:59.999Z')
  })

  it('🔴 Tijuana (UTC-8 en diciembre): su 4:00 a. m. son las 12:00 UTC', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Tijuana' })

    const r: any = await conMarca(new Date('2026-12-05T09:30:00.000Z')) // 1:30 Tijuana

    expect(r.from).toBe('2026-12-04T12:00:00.000Z')
    expect(r.to).toBe('2026-12-05T11:59:59.999Z')
  })

  it('🔴 Tijuana el día del cambio de horario (8-mar-2026, 2:00 → 3:00): el día empieza a las 4:00 locales, ya en verano', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Tijuana' })

    const r: any = await conMarca(new Date('2026-03-08T18:00:00.000Z')) // 11:00 PDT

    expect(r.from).toBe('2026-03-08T11:00:00.000Z') // 4:00 PDT (UTC-7)
    expect(r.to).toBe('2026-03-09T10:59:59.999Z')
  })

  it('🔴 una zona guardada que no sirve («GMT-6») cae en Ciudad de México, como el resto de los reportes', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'GMT-6' })

    const r: any = await conMarca(new Date('2026-12-05T07:30:00.000Z'))

    expect(r.from).toBe('2026-12-04T10:00:00.000Z')
  })

  it('🔴 los vales sin cobrar usan el MISMO día de negocio que las ventas', async () => {
    const r: any = await conMarca(new Date('2026-12-05T07:30:00.000Z'))

    const ventana = prismaMock.areaTicket.findMany.mock.calls[0][0].where.issuedAt
    expect(ventana.gte.toISOString()).toBe(r.from)
    expect(ventana.lte.toISOString()).toBe(r.to)
  })

  it('🔴 sin fecha de referencia usa la hora de ahora', async () => {
    jest.useFakeTimers({ now: new Date('2026-12-05T08:15:00.000Z'), doNotFake: ['nextTick', 'setImmediate'] }) // 2:15 CDMX
    try {
      const r: any = await conMarca()
      expect(r.from).toBe('2026-12-04T10:00:00.000Z')
    } finally {
      jest.useRealTimers()
    }
  })

  it('la respuesta conserva su forma (las apps viejas leen los mismos campos)', async () => {
    prismaMock.venueAreaTicketSettings.findUnique.mockResolvedValue(null)
    prismaMock.payment.findMany.mockResolvedValue([
      { method: 'CASH', amount: new Decimal('100.00'), tipAmount: new Decimal('10.00'), cashRoundingAmount: null },
    ])

    const r: any = await conMarca(new Date('2026-12-05T07:30:00.000Z'))

    // Varias cajas (Task 8) suma campos ADITIVOS; los de siempre siguen todos.
    expect(Object.keys(r).sort()).toEqual(
      [
        'clockedInStaff',
        'from',
        'openChecks',
        'openDrawers',
        'readyToClose',
        'sales',
        'to',
        'listoParaCerrar',
        'porCaja',
        'porCajaTotal',
        'sinCajaCents',
      ].sort(),
    )
    expect(r.sales).toEqual({
      totalCents: 11000,
      tipsCents: 1000,
      transactionCount: 1,
      averageTicketCents: 11000,
      tenders: [{ method: 'CASH', totalCents: 11000 }],
    })
  })
})

describe('getEndOfDaySummary · sin la marca (apps viejas): idéntico a antes', () => {
  it('🔴 a la 1:30 a. m. el día es el de calendario (desde medianoche) y los cobros se filtran por la hora de llegada', async () => {
    const r: any = await getEndOfDaySummary('venue-1', new Date('2026-12-05T07:30:00.000Z')) // 1:30 CDMX del 5-dic

    expect(r.from).toBe('2026-12-05T06:00:00.000Z')
    expect(r.to).toBe('2026-12-06T05:59:59.999Z')
    expect(prismaMock.payment.findMany.mock.calls[0][0].where).toEqual({
      venueId: 'venue-1',
      status: 'COMPLETED',
      createdAt: { gte: new Date(r.from), lte: new Date(r.to) },
    })
  })

  it('con el cuarto argumento en false es lo mismo que sin él', async () => {
    const a: any = await getEndOfDaySummary('venue-1', new Date('2026-12-05T07:30:00.000Z'), true, false)
    expect(a.from).toBe('2026-12-05T06:00:00.000Z')
  })
})
