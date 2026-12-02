/**
 * Vales sin cobrar (hz:ddfcd1d0:D2): la lista que el gerente revisa al cerrar. Un vale emitido que nadie cobró y cuyo
 * producto ya no está en el área es dinero que no llegó a la caja.
 *
 * Aquí se fija la FORMA de la consulta y de la respuesta con prisma simulado. Qué filas regresa Postgres para ese filtro
 * (otro negocio, otra ruta, cancelado, ayer) se prueba contra la base en
 * `tests/integration/area-tickets/area-ticket-vales-sin-cobrar.test.ts`.
 */
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '@/utils/prismaClient'
import { ESTADOS_DE_VALE_SIN_COBRAR, VALES_SIN_COBRAR_MAX, valesSinCobrar } from '@/services/shared/valesSinCobrar'

const prismaMock = prisma as any

const desde = new Date('2026-12-01T06:00:00.000Z')
const hasta = new Date('2026-12-02T05:59:59.999Z')

const fila = (extra: Record<string, unknown> = {}) => ({
  code: '9000000001',
  status: 'ISSUED',
  total: new Decimal('185.50'),
  issuedAt: new Date('2026-12-01T15:04:00.000Z'),
  fulfillmentArea: { name: 'Cremería' },
  issuedByStaff: { firstName: 'Rosa', lastName: 'Pérez' },
  sourceTerminal: { name: 'PC Cremería' },
  ...extra,
})

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.venueAreaTicketSettings.findUnique.mockResolvedValue({ enabled: true })
  prismaMock.areaTicket.aggregate.mockResolvedValue({ _count: { _all: 0 }, _sum: { total: null } })
  prismaMock.areaTicket.findMany.mockResolvedValue([])
})

describe('valesSinCobrar', () => {
  it('🔴 un negocio sin vales por área (sin ajustes o apagados) recibe null y no se consulta ni un vale', async () => {
    prismaMock.venueAreaTicketSettings.findUnique.mockResolvedValueOnce(null)
    expect(await valesSinCobrar('venue-1', desde, hasta)).toBeNull()

    prismaMock.venueAreaTicketSettings.findUnique.mockResolvedValueOnce({ enabled: false })
    expect(await valesSinCobrar('venue-1', desde, hasta)).toBeNull()

    expect(prismaMock.areaTicket.aggregate).not.toHaveBeenCalled()
    expect(prismaMock.areaTicket.findMany).not.toHaveBeenCalled()
  })

  it('negocio con vales y ninguno pendiente: cuenta 0, total 0 y lista vacía (no null: el renglón sí se enseña)', async () => {
    expect(await valesSinCobrar('venue-1', desde, hasta)).toEqual({ count: 0, totalCents: 0, tickets: [] })
  })

  it('🔴 el filtro: SÓLO este negocio, ruta AVOQADO, emitidos en la ventana y en estado sin cobrar', async () => {
    await valesSinCobrar('venue-1', desde, hasta)

    const esperado = {
      venueId: 'venue-1',
      settlementRoute: 'AVOQADO',
      status: { in: ['ISSUED', 'CLAIMED', 'EXPIRED'] },
      issuedAt: { gte: desde, lte: hasta },
    }
    // La cuenta y la suma salen del MISMO filtro que la lista: no pueden contar otra cosa.
    expect(prismaMock.areaTicket.aggregate.mock.calls[0][0].where).toEqual(esperado)
    expect(prismaMock.areaTicket.findMany.mock.calls[0][0].where).toEqual(esperado)
    // Cobrado, entregado y cancelado NO son «sin cobrar».
    expect(ESTADOS_DE_VALE_SIN_COBRAR).toEqual(['ISSUED', 'CLAIMED', 'EXPIRED'])
  })

  it('devuelve código, área, total en centavos, hora, quién lo emitió, aparato y estado', async () => {
    prismaMock.areaTicket.aggregate.mockResolvedValue({ _count: { _all: 2 }, _sum: { total: new Decimal('225.60') } })
    prismaMock.areaTicket.findMany.mockResolvedValue([
      fila(),
      fila({
        code: '9000000002',
        status: 'EXPIRED',
        total: new Decimal('40.10'),
        issuedAt: new Date('2026-12-01T16:30:00.000Z'),
        fulfillmentArea: { name: 'Panadería' },
        issuedByStaff: null,
        sourceTerminal: { name: '  ' },
      }),
    ])

    expect(await valesSinCobrar('venue-1', desde, hasta)).toEqual({
      count: 2,
      totalCents: 22560,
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
        {
          code: '9000000002',
          areaName: 'Panadería',
          totalCents: 4010,
          issuedAt: '2026-12-01T16:30:00.000Z',
          // Sin empleado (se borró) y con el nombre del aparato en blanco: null, nunca un texto inventado.
          issuedByName: null,
          terminalName: null,
          status: 'EXPIRED',
        },
      ],
    })
  })

  it('🔴 la lista tiene tope y orden estable (área, hora, id); la cuenta y la suma son del total, no de la página', async () => {
    prismaMock.areaTicket.aggregate.mockResolvedValue({ _count: { _all: 340 }, _sum: { total: new Decimal('51000.00') } })
    prismaMock.areaTicket.findMany.mockResolvedValue([fila()])

    const r = await valesSinCobrar('venue-1', desde, hasta)

    const consulta = prismaMock.areaTicket.findMany.mock.calls[0][0]
    expect(consulta.take).toBe(VALES_SIN_COBRAR_MAX)
    expect(consulta.orderBy).toEqual([{ fulfillmentArea: { name: 'asc' } }, { issuedAt: 'asc' }, { id: 'asc' }])
    expect(r).toMatchObject({ count: 340, totalCents: 5100000 })
    expect(r!.tickets).toHaveLength(1)
  })

  it('🔴 la cuenta y la lista se leen en la MISMA transacción RepeatableRead: una sola foto, no dos lecturas sueltas', async () => {
    // Si un vale se cobra entre las dos lecturas, dos consultas sueltas dirían «1 vale ($100)» con la lista vacía (o al revés).
    const tx = {
      areaTicket: {
        aggregate: jest.fn().mockResolvedValue({ _count: { _all: 1 }, _sum: { total: new Decimal('100.00') } }),
        findMany: jest.fn().mockResolvedValue([fila({ total: new Decimal('100.00') })]),
      },
    }
    prismaMock.$transaction.mockImplementationOnce((leer: any) => leer(tx))

    const r = await valesSinCobrar('venue-1', desde, hasta)

    expect(prismaMock.$transaction).toHaveBeenCalledTimes(1)
    expect(prismaMock.$transaction.mock.calls[0][1]).toEqual({ isolationLevel: 'RepeatableRead' })
    // Las dos lecturas van por el cliente de la transacción, ninguna por el cliente suelto.
    expect(tx.areaTicket.aggregate).toHaveBeenCalledTimes(1)
    expect(tx.areaTicket.findMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.areaTicket.aggregate).not.toHaveBeenCalled()
    expect(prismaMock.areaTicket.findMany).not.toHaveBeenCalled()
    expect(tx.areaTicket.findMany.mock.calls[0][0].where).toEqual(tx.areaTicket.aggregate.mock.calls[0][0].where)
    expect(r).toMatchObject({ count: 1, totalCents: 10000 })
    expect(r!.tickets).toHaveLength(1)
  })

  it('un negocio sin vales por área no abre ninguna transacción', async () => {
    prismaMock.venueAreaTicketSettings.findUnique.mockResolvedValueOnce({ enabled: false })

    await valesSinCobrar('venue-1', desde, hasta)

    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('un tope pedido por el llamador se acota al máximo del servidor y nunca baja de 1', async () => {
    await valesSinCobrar('venue-1', desde, hasta, 5000)
    expect(prismaMock.areaTicket.findMany.mock.calls[0][0].take).toBe(VALES_SIN_COBRAR_MAX)

    await valesSinCobrar('venue-1', desde, hasta, 0)
    expect(prismaMock.areaTicket.findMany.mock.calls[1][0].take).toBe(1)

    await valesSinCobrar('venue-1', desde, hasta, 20)
    expect(prismaMock.areaTicket.findMany.mock.calls[2][0].take).toBe(20)
  })
})
