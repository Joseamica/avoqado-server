/**
 * getDeliveryDailySummary (Task 5 del plan delivery-activation-backend): servicio compartido
 * DRY entre el MCP tool `delivery_channels` (`todayByChannel`, src/mcp/tools/deliveryChannels.ts)
 * y el nuevo REST GET /venues/:venueId/delivery/summary (deliveryChannels.controller.ts).
 *
 * Pedidos e ingreso de HOY, agrupados por `Order.source`, solo pedidos con
 * `originSystem: DELIVERY_PLATFORM` (inyectados por un canal de delivery).
 *
 * Casos obligatorios (brief): agrupa por canal filtrando DELIVERY_PLATFORM + hoy de NEGOCIO del
 * venue (4:00 a. m. en su zona, hz:117e7d39:D6); totalPesos = Number(_sum.total) — PESOS, nunca
 * cents; venue sin pedidos -> channels: [].
 */
import { OriginSystem } from '@prisma/client'
import prisma from '../../../../src/utils/prismaClient'
import { getDeliveryDailySummary } from '../../../../src/services/delivery-channels/core/deliverySummary.service'

// «Hoy» es el día de negocio del VENUE (4:00 a. m. en su zona), nunca la medianoche del host (regla venue-local,
// critical-warnings.md): el reloj va fijo, a las 10:00 a. m. del 18-jul en CDMX (UTC-6), y el día empezó a las 4:00 (10:00Z).
const AHORA = new Date('2026-07-18T16:00:00.000Z')
const INICIO_DE_HOY_CDMX = new Date('2026-07-18T10:00:00.000Z')

describe('deliverySummary.service', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.useFakeTimers({ now: AHORA, doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate'] })
  })

  afterEach(() => jest.useRealTimers())

  describe('getDeliveryDailySummary', () => {
    it('agrupa pedidos DELIVERY_PLATFORM de hoy por canal con totales en PESOS (Decimal -> Number, nunca cents)', async () => {
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ timezone: 'America/Mexico_City' })
      ;(prisma.order.groupBy as jest.Mock).mockResolvedValue([
        // Prisma Decimal en la vida real; un number sirve porque Number(x) es idempotente sobre
        // él — lo que se prueba es que el valor se queda en PESOS (452.50), nunca *100 a cents.
        { source: 'UBER_EATS', _count: { id: 3 }, _sum: { total: 452.5 } },
        { source: 'RAPPI', _count: { id: 1 }, _sum: { total: 99 } },
      ])

      const result = await getDeliveryDailySummary('venue1')

      expect(result.channels).toEqual([
        { channel: 'UBER_EATS', orders: 3, totalPesos: 452.5 },
        { channel: 'RAPPI', orders: 1, totalPesos: 99 },
      ])
      expect(typeof result.channels[0].totalPesos).toBe('number')
    })

    it('consulta prisma.order.groupBy filtrando venueId + originSystem DELIVERY_PLATFORM + createdAt >= inicio del día de negocio de hoy del venue', async () => {
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ timezone: 'America/Cancun' })
      ;(prisma.order.groupBy as jest.Mock).mockResolvedValue([])

      await getDeliveryDailySummary('venue1')

      expect(prisma.venue.findUnique).toHaveBeenCalledWith({ where: { id: 'venue1' }, select: { timezone: true } })
      const callArg = (prisma.order.groupBy as jest.Mock).mock.calls[0][0]
      expect(callArg.by).toEqual(['source'])
      expect(callArg.where).toEqual({
        venueId: 'venue1',
        originSystem: OriginSystem.DELIVERY_PLATFORM,
        // 11:00 a. m. en Cancún (UTC-5): el día de negocio de hoy empezó a las 4:00 locales = 09:00Z.
        createdAt: { gte: new Date('2026-07-18T09:00:00.000Z') },
      })
      expect(callArg._count).toEqual({ id: true })
      expect(callArg._sum).toEqual({ total: true })
    })

    it('venue sin timezone configurado usa America/Mexico_City por default (nunca crashea)', async () => {
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ timezone: null })
      ;(prisma.order.groupBy as jest.Mock).mockResolvedValue([])

      await getDeliveryDailySummary('venue1')

      const callArg = (prisma.order.groupBy as jest.Mock).mock.calls[0][0]
      expect(callArg.where.createdAt).toEqual({ gte: INICIO_DE_HOY_CDMX })
    })

    it('venue sin pedidos de delivery hoy -> channels: []', async () => {
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ timezone: 'America/Mexico_City' })
      ;(prisma.order.groupBy as jest.Mock).mockResolvedValue([])

      const result = await getDeliveryDailySummary('venue1')

      expect(result.channels).toEqual([])
    })

    it('_sum.total null (edge case de agregación sin filas) -> totalPesos 0, nunca NaN/undefined', async () => {
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ timezone: 'America/Mexico_City' })
      ;(prisma.order.groupBy as jest.Mock).mockResolvedValue([{ source: 'DIDI_FOOD', _count: { id: 1 }, _sum: { total: null } }])

      const result = await getDeliveryDailySummary('venue1')

      expect(result.channels).toEqual([{ channel: 'DIDI_FOOD', orders: 1, totalPesos: 0 }])
    })

    it('devuelve generatedAt como ISO string (timestamp de generación del resumen)', async () => {
      ;(prisma.venue.findUnique as jest.Mock).mockResolvedValue({ timezone: 'America/Mexico_City' })
      ;(prisma.order.groupBy as jest.Mock).mockResolvedValue([])

      const result = await getDeliveryDailySummary('venue1')

      expect(typeof result.generatedAt).toBe('string')
      expect(new Date(result.generatedAt).toISOString()).toBe(result.generatedAt)
    })
  })
})
