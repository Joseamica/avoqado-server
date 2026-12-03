import { OnlineOrderStatus } from '@prisma/client'
import { awaitingAcceptanceWhere, unpaidFoliosWhere } from '@/services/online-ordering/constants'
import { cumpleWhere } from '@tests/__helpers__/baseEnMemoria'

describe('ayudantes de saturación', () => {
  it('awaitingAcceptanceWhere: sólo lo que espera a «Mi equipo»', () => {
    expect(awaitingAcceptanceWhere('v1')).toEqual({ venueId: 'v1', status: OnlineOrderStatus.PENDING_ACCEPTANCE, requiresAcceptance: true })
  })
  it('unpaidFoliosWhere: folios sin un peso pagado (R18); un apartado de tarjeta de «Nadie» no es folio de caja (D661 r4); la cuenta que abrió «Ya llegó» tampoco (F12)', () => {
    expect(unpaidFoliosWhere('v1')).toEqual({
      venueId: 'v1',
      status: OnlineOrderStatus.PENDING_ACCEPTANCE,
      requiresAcceptance: false,
      paymentMode: { not: 'CARD_ONLINE' },
      order: {
        paymentStatus: 'PENDING',
        // `NOT` suelto dejaría fuera una cuenta sin externalId (en SQL, NOT (NULL LIKE …) es NULL): por eso el OR.
        OR: [{ externalId: null }, { NOT: { externalId: { startsWith: 'guardado:' } } }],
      },
    })
  })

  it('F12, con filas como en Postgres: la cuenta remota y la que no trae externalId ocupan el cupo; la que abrió «Ya llegó», no', () => {
    const folio = (order: Record<string, unknown>) => ({
      venueId: 'v1',
      status: OnlineOrderStatus.PENDING_ACCEPTANCE,
      requiresAcceptance: false,
      paymentMode: 'PAY_AT_PICKUP',
      order: { paymentStatus: 'PENDING', ...order },
    })
    const filas = [folio({ externalId: 'web:k1' }), folio({ externalId: null }), folio({}), folio({ externalId: 'guardado:g1' })]
    expect(filas.map(f => cumpleWhere(f, unpaidFoliosWhere('v1')))).toEqual([true, true, true, false])
  })
})
