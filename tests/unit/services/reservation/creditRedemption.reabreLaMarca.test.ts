// hz:79185340:D6: la vigencia desde la primera clase se prueba contra la base real; aquí sólo se ve que el canje la recalcula.
jest.mock('@/services/credits/vigenciaDesdePrimeraClase', () => ({
  ...jest.requireActual('@/services/credits/vigenciaDesdePrimeraClase'),
  recalcularVigencia: jest.fn(async () => new Map()),
}))
import { recalcularVigencia } from '@/services/credits/vigenciaDesdePrimeraClase'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'

/**
 * Tarjeta de sellos, fase 3 (hz:ca384958:D4, código r2 #5): el canje que termina después de la llegada reabre la marca del sello
 * DESPUÉS de tomar la reserva (`SELECT … FOR UPDATE`). Si la reapertura se adelantara, un barrido podía cerrar la marca entre la
 * reapertura y el candado, y el crédito quedaba descontado con la tarjeta igual. La tx falsa anota el orden de cada llamada.
 */
function txQueAnota() {
  const orden: string[] = []
  const tx: any = {
    customer: { findFirst: jest.fn(async () => ({ id: 'c1' })) },
    $queryRaw: jest.fn(async (sql: TemplateStringsArray) => {
      const texto = sql.join('?')
      if (texto.includes('"Reservation"')) {
        orden.push(`reserva${/FOR UPDATE/.test(texto) ? ' FOR UPDATE' : ''}`)
        return [{ status: 'CHECKED_IN', startsAt: new Date(), partySize: 1, classSessionId: null }]
      }
      orden.push('saldo FOR UPDATE')
      return [{ id: 'bal-1', remainingQuantity: 5, creditPackPurchaseId: 'pur-1', productId: 'prod-1', unlimited: false }]
    }),
    reservation: {
      updateMany: jest.fn(async () => {
        orden.push('reabre la marca')
        return { count: 1 }
      }),
    },
    creditPackPurchase: {
      findUnique: jest.fn(async () => ({ status: 'ACTIVE', expiresAt: null, customerId: 'c1' })),
      update: jest.fn(async () => ({})),
    },
    creditItemBalance: {
      update: jest.fn(async () => {
        orden.push('baja el saldo')
        return {}
      }),
      findFirst: jest.fn(async () => ({ id: 'bal-1' })),
      findUnique: jest.fn(async () => ({
        remainingQuantity: 4,
        originalQuantity: 5,
        unlimited: false,
        creditPackPurchase: { expiresAt: null, creditPack: { name: 'Paquete' } },
      })),
    },
    creditTransaction: {
      create: jest.fn(async () => {
        orden.push('REDEEM')
        return {}
      }),
    },
  }
  return { tx, orden }
}

describe('redeemCreditsForReservation — reabre la marca del sello (código r2 #5)', () => {
  it('la reapertura va DESPUÉS del FOR UPDATE de la reserva, en la misma tx, y sólo sobre una llegada marcada', async () => {
    const { tx, orden } = txQueAnota()
    const r = await redeemCreditsForReservation(tx, {
      venueId: 'v1',
      reservationId: 'res-1',
      confirmationCode: 'RES-1',
      balanceIds: ['bal-1'],
      creditsPerBalance: 1,
      customerId: 'c1',
      expectedProductIds: ['prod-1'],
    })
    expect(r.redeemed).toBe(true)
    expect(orden.indexOf('reserva FOR UPDATE')).toBeGreaterThanOrEqual(0)
    expect(orden.indexOf('reabre la marca')).toBeGreaterThan(orden.indexOf('reserva FOR UPDATE'))
    expect(orden.filter(o => o === 'reabre la marca')).toHaveLength(1)
    expect(tx.reservation.updateMany).toHaveBeenCalledWith({
      where: { id: 'res-1', venueId: 'v1', stampEligibleAt: { not: null } },
      data: { stampProcessedAt: null }, // reabre; la identidad de la llegada (su marca) no se toca
    })
    expect(recalcularVigencia).toHaveBeenCalledWith(tx, ['pur-1'])
  })
})
