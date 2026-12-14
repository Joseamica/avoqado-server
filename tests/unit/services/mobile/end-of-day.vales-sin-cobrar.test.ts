/**
 * «Cierre del día» del POS + vales sin cobrar (hz:ddfcd1d0:D2).
 *
 * El resumen que ya consume el POS lleva un campo NUEVO y OPCIONAL, `unpaidAreaTickets`: los vales por área emitidos en
 * el día del negocio que nadie cobró. Sólo viaja para negocios con vales por área prendidos; para los demás la respuesta
 * es la de siempre. Avisa, no bloquea: `readyToClose` no lo mira (las apps viejas tampoco lo leen).
 */
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { getEndOfDaySummary } from '@/services/mobile/end-of-day.mobile.service'
import logger from '@/config/logger'

const prismaMock = prisma as any

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
  prismaMock.payment.findMany.mockResolvedValue([])
  prismaMock.order.findMany.mockResolvedValue([])
  prismaMock.cashDrawerSession.findMany.mockResolvedValue([])
  prismaMock.timeEntry.findMany.mockResolvedValue([])
  prismaMock.venueAreaTicketSettings.findUnique.mockResolvedValue({ enabled: true })
  prismaMock.areaTicket.aggregate.mockResolvedValue({ _count: { _all: 1 }, _sum: { total: new Decimal('185.50') } })
  prismaMock.areaTicket.findMany.mockResolvedValue([
    {
      code: '9000000001',
      status: 'ISSUED',
      total: new Decimal('185.50'),
      issuedAt: new Date('2026-12-01T15:04:00.000Z'),
      fulfillmentArea: { name: 'Cremería' },
      issuedByStaff: { firstName: 'Rosa', lastName: 'Pérez' },
      sourceTerminal: { name: 'PC Cremería' },
    },
  ])
})

describe('getEndOfDaySummary · vales sin cobrar', () => {
  it('🔴 un negocio sin vales por área recibe la respuesta de siempre, sin el campo', async () => {
    prismaMock.venueAreaTicketSettings.findUnique.mockResolvedValue(null)

    const r: any = await getEndOfDaySummary('venue-1')

    expect(r).not.toHaveProperty('unpaidAreaTickets')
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
    expect(prismaMock.areaTicket.findMany).not.toHaveBeenCalled()
  })

  it('con vales prendidos viaja la lista con código, área, total, hora, quién y aparato', async () => {
    const r: any = await getEndOfDaySummary('venue-1')

    expect(r.unpaidAreaTickets).toEqual({
      count: 1,
      totalCents: 18550,
      tickets: [
        {
          code: '9000000001',
          areaName: 'Cremería',
          totalCents: 18550,
          issuedAt: '2026-12-01T15:04:00.000Z',
          issuedByName: 'Rosa Pérez',
          terminalName: 'PC Cremería',
          status: 'ISSUED',
        },
      ],
    })
  })

  it('con vales prendidos y ninguno pendiente viaja en ceros (el POS enseña «Sin vales por cobrar»)', async () => {
    prismaMock.areaTicket.aggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: { total: null } })
    prismaMock.areaTicket.findMany.mockResolvedValue([])

    const r: any = await getEndOfDaySummary('venue-1')

    expect(r.unpaidAreaTickets).toEqual({ count: 0, totalCents: 0, tickets: [] })
  })

  it('🔴 la ventana de los vales es el MISMO día del negocio que el resumen (zona del negocio, no UTC)', async () => {
    // 1-dic 23:30 en Ciudad de México = 2-dic 05:30 UTC: el día que se cierra sigue siendo el 1-dic.
    const r: any = await getEndOfDaySummary('venue-1', new Date('2026-12-02T05:30:00.000Z'))

    expect(r.from).toBe('2026-12-01T06:00:00.000Z')
    expect(r.to).toBe('2026-12-02T05:59:59.999Z')
    const ventana = prismaMock.areaTicket.findMany.mock.calls[0][0].where.issuedAt
    expect(ventana.gte.toISOString()).toBe(r.from)
    expect(ventana.lte.toISOString()).toBe(r.to)
    expect(prismaMock.areaTicket.aggregate.mock.calls[0][0].where.issuedAt).toEqual(ventana)
  })

  it('🔴 otra zona horaria: Tijuana (UTC-8 en diciembre) corta su día a las 08:00 UTC', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Tijuana' })

    await getEndOfDaySummary('venue-1', new Date('2026-12-02T07:30:00.000Z'))

    const ventana = prismaMock.areaTicket.findMany.mock.calls[0][0].where.issuedAt
    expect(ventana.gte.toISOString()).toBe('2026-12-01T08:00:00.000Z')
    expect(ventana.lte.toISOString()).toBe('2026-12-02T07:59:59.999Z')
  })

  it('🔴 si la lectura de vales falla, el cierre del día NO se cae: llega el resumen de siempre, sin el campo, y el error queda en el log', async () => {
    prismaMock.payment.findMany.mockResolvedValue([
      { method: 'CASH', amount: new Decimal('50.00'), tipAmount: new Decimal('0'), cashRoundingAmount: null },
    ])
    prismaMock.areaTicket.aggregate.mockRejectedValue(new Error('se cayó la lectura de vales'))

    const r: any = await getEndOfDaySummary('venue-1')

    // Lo que ya funcionaba sigue funcionando.
    expect(r.sales.totalCents).toBe(5000)
    expect(r.readyToClose).toBe(true)
    // Sin el campo: ni «el negocio no usa vales» ni «cero pendientes» se afirman con un fallo.
    expect(r).not.toHaveProperty('unpaidAreaTickets')
    expect(logger.error).toHaveBeenCalledTimes(1)
    const [mensaje, datos] = (logger.error as jest.Mock).mock.calls[0]
    expect(mensaje).toContain('vales sin cobrar')
    expect(datos).toMatchObject({ venueId: 'venue-1' })
    expect(String(datos.error)).toContain('se cayó la lectura de vales')
  })

  it('si falla hasta la lectura de los ajustes de vales, el cierre tampoco se cae', async () => {
    prismaMock.venueAreaTicketSettings.findUnique.mockRejectedValue(new Error('sin conexión a la base'))

    const r: any = await getEndOfDaySummary('venue-1')

    expect(r).not.toHaveProperty('unpaidAreaTickets')
    expect(r.openChecks).toEqual({ count: 0, totalCents: 0 })
    expect(logger.error).toHaveBeenCalledTimes(1)
  })

  it('un fallo de las lecturas de SIEMPRE (ventas) sí se propaga, como antes: sólo los vales están aislados', async () => {
    prismaMock.payment.findMany.mockRejectedValue(new Error('se cayó la lectura de ventas'))

    await expect(getEndOfDaySummary('venue-1')).rejects.toThrow('se cayó la lectura de ventas')
  })

  it('🔴 avisa, no bloquea: con vales sin cobrar y nada más pendiente, readyToClose sigue en true', async () => {
    const r: any = await getEndOfDaySummary('venue-1')

    expect(r.unpaidAreaTickets.count).toBe(1)
    expect(r.readyToClose).toBe(true)
  })
})
