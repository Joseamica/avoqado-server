/**
 * Varias cajas (hz:de3ca3e4:D1, D-M17e, vc-r1 #12): «¿el negocio siguió?» se pregunta POR CAJA. El turno vivo de la principal no
 * protege la gaveta huérfana de Barra (es otra caja: nadie cobra con ella), y el turno vivo de Barra sí.
 */
import { Prisma } from '@prisma/client'
import { buscarParejasAMedias } from '@/services/shared/parejaDeCierre'

const VENUE = 'venue-1'
const BARRA = 'caja-barra'
const DESDE = new Date('2026-12-01T00:00:00.000Z')
const CERRADO_A_LAS = new Date('2026-12-03T20:05:00.000Z')

/** La gaveta de Barra sigue abierta y su turno ya firmó: el gesto de cerrar la gaveta murió a medias. */
const gavetaDeBarraHuerfana = {
  id: 'gaveta-barra',
  venueId: VENUE,
  cashRegisterId: BARRA,
  shiftId: 'turno-barra',
  status: 'OPEN',
  openedAt: new Date('2026-12-03T14:00:00.000Z'),
  closedAt: null,
  actualAmount: null,
  overShort: null,
  closedByStaffId: null,
  shift: {
    id: 'turno-barra',
    venueId: VENUE,
    status: 'CLOSED',
    startTime: new Date('2026-12-03T14:00:00.000Z'),
    endTime: CERRADO_A_LAS,
    cashDeclared: new Prisma.Decimal('950.00'),
    cashDifference: new Prisma.Decimal('-50.00'),
    closedById: 'staff-1',
  },
}

/** Postgres de mentiras: el `groupBy` contesta sólo los turnos vivos que su `where` pide, agrupados por sucursal y caja. */
function db(turnosVivos: Array<{ venueId: string; cashRegisterId: string | null }>) {
  return {
    cashDrawerSession: { findMany: jest.fn().mockResolvedValue([gavetaDeBarraHuerfana]) },
    shift: {
      groupBy: jest.fn(async ({ where }: { where: { OR?: Array<{ venueId: string; cashRegisterId: string | null }> } }) =>
        turnosVivos.filter(t => (where.OR ?? []).some(p => p.venueId === t.venueId && p.cashRegisterId === t.cashRegisterId)),
      ),
    },
  } as any
}

describe('parejaDeCierre por caja (D-M17e)', () => {
  it('🔴 turno de Barra firmado y su gaveta abierta, con el turno de la PRINCIPAL vivo → se repara', async () => {
    const p = db([{ venueId: VENUE, cashRegisterId: null }])

    const { parejas, bloqueadas } = await buscarParejasAMedias(p, { limit: 25, since: DESDE })

    expect(bloqueadas).toEqual([])
    expect(parejas).toEqual([expect.objectContaining({ reparable: true, falta: 'GAVETA', cashDrawerSessionId: 'gaveta-barra' })])
  })

  it('con un turno vivo de BARRA → EL_NEGOCIO_SIGUIO (cobran con esa gaveta)', async () => {
    const p = db([{ venueId: VENUE, cashRegisterId: BARRA }])

    const { parejas, bloqueadas } = await buscarParejasAMedias(p, { limit: 25, since: DESDE })

    expect(parejas).toEqual([])
    expect(bloqueadas).toEqual([
      { venueId: VENUE, shiftId: 'turno-barra', cashDrawerSessionId: 'gaveta-barra', motivo: 'EL_NEGOCIO_SIGUIO' },
    ])
  })

  it('pregunta por (sucursal, caja), acotado al número de pares', async () => {
    const p = db([])
    await buscarParejasAMedias(p, { limit: 25, since: DESDE })

    expect(p.shift.groupBy).toHaveBeenCalledWith(
      expect.objectContaining({
        by: ['venueId', 'cashRegisterId'],
        where: { OR: [{ venueId: VENUE, cashRegisterId: BARRA }], endTime: null, status: { in: ['OPEN', 'CLOSING'] } },
        take: 1,
      }),
    )
  })
})
