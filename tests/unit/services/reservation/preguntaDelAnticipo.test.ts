import type { Prisma } from '@prisma/client'
import { palabraDelDeposito, pagoTodoAlReservar, respuestaDelAnticipo } from '@/services/reservation/preguntaDelAnticipo'

const cobro = (hoy: string, enLaCita: string, precioVariable = false) =>
  ({ v: 1, total: '800.00', hoy, enLaCita, precioVariable }) as Prisma.JsonObject

describe('de quién es el depósito y si dejó algo pendiente (hz:0e9fdf20:D4)', () => {
  it.each<[string, Date | null, Prisma.JsonObject | null, boolean]>([
    ['dejó $300 de $800', null, cobro('300.00', '500.00'), false],
    ['pagó los $800', null, cobro('800.00', '0.00'), true],
    ['pagó todo, con un servicio de precio variable', null, cobro('800.00', '0.00', true), false],
    ['sin nada guardado', null, null, false],
    ['el personal le pidió el total', new Date(), cobro('800.00', '0.00'), false],
  ])('pagoTodoAlReservar: %s', (_caso, depositRequestedAt, cobroAceptado, es) =>
    expect(pagoTodoAlReservar({ depositRequestedAt, cobroAceptado })).toBe(es),
  )

  it('la palabra sale de quién lo pidió', () => {
    expect(palabraDelDeposito({ depositRequestedAt: null })).toBe('depósito')
    expect(palabraDelDeposito({ depositRequestedAt: new Date() })).toBe('anticipo')
  })
})

describe('respuestaDelAnticipo con un pago reclamado al banco (hz:0e9fdf20:D5)', () => {
  /** Llegó y ya le contestaron a la caja: `depositSettledAt`. */
  const contestan = (deposito: Prisma.ReservationGetPayload<{ select: { depositStatus: true; refundStatus: true } }>) =>
    respuestaDelAnticipo(
      { reservation: { findFirst: async () => ({ status: 'CHECKED_IN', depositSettledAt: new Date(), ...deposito }) } } as any,
      { venueId: 'v', reservationId: 'r' },
    )

  it('«Le cobramos todo» y luego reclamado, con la devolución en blanco: no hay pregunta (null), nunca «sólo lo que faltaba»', async () => {
    expect(await contestan({ depositStatus: 'DISPUTED', refundStatus: null })).toBeNull()
  })

  it('…y perdido (`REFUNDED` sin devolución nuestra: se lo regresó el banco): tampoco hay pregunta', async () => {
    expect(await contestan({ depositStatus: 'REFUNDED', refundStatus: null })).toBeNull()
  })

  it.each([
    ['sin reclamo, le cobraron sólo lo que faltaba', 'PAID', null, 'CHARGED_REMAINDER'],
    ['sin reclamo, le cobraron todo y se le devolvió', 'REFUNDED', 'SUCCEEDED', 'CHARGED_ALL'],
  ] as const)('%s: contesta lo de siempre', async (_caso, depositStatus, refundStatus, dicho) => {
    expect(await contestan({ depositStatus, refundStatus })).toBe(dicho)
  })
})
