/**
 * «Reenviar» una invitación VENCIDA respeta el tope de usuarios del plan (hz:6aeee04e:D1). Vencida no ocupa lugar; reenviarla le
 * da 7 días y vuelve a ocuparlo. Con el plan lleno, el SERVIDOR contesta el 403 SEAT_CAP_REACHED y no la revive. Una invitación
 * vigente ya tenía su lugar: se reenvía sin contar.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { resendInvitation } from '@/services/dashboard/team.dashboard.service'
import { SEAT_CAP_REACHED_CODE } from '@/services/access/seatCap.service'
import { StaffRole } from '@prisma/client'

const VENUE_ID = 'venue-gratis'
const AYER = new Date(Date.now() - 86_400_000)
const MANANA = new Date(Date.now() + 86_400_000)

function invitacion(expiresAt: Date, role: StaffRole = StaffRole.WAITER) {
  return {
    id: 'inv-1',
    venueId: VENUE_ID,
    organizationId: 'org-1',
    email: 'ana@ejemplo.com',
    token: 'tok',
    role,
    permissions: null,
    attemptCount: 1,
    expiresAt,
    venue: { name: 'Sucursal' },
    organization: { name: 'Org' },
    invitedBy: { firstName: 'Dueña', lastName: 'X' },
  }
}

beforeEach(() => {
  // Sucursal en Gratis (tope 2), no exenta, sin plan de pago ni Básico.
  prismaMock.venue.findUnique.mockResolvedValue({
    id: VENUE_ID,
    organizationId: 'org-1',
    seatCapExempt: false,
    organization: { seatCapExempt: false },
  } as any)
  prismaMock.venueFeature.findMany.mockResolvedValue([])
  prismaMock.invitation.count.mockResolvedValue(0)
  prismaMock.invitation.update.mockResolvedValue({} as any)
})

describe('resendInvitation — reenviar una vencida respeta el tope del plan', () => {
  it('vencida con el plan lleno (2 de 2 activas): 403 SEAT_CAP_REACHED y no se revive', async () => {
    prismaMock.invitation.findFirst.mockResolvedValue(invitacion(AYER) as any)
    prismaMock.staffVenue.count.mockResolvedValue(2)

    await expect(resendInvitation(VENUE_ID, 'inv-1', 'duena')).rejects.toMatchObject({ statusCode: 403, code: SEAT_CAP_REACHED_CODE })
    expect(prismaMock.invitation.update).not.toHaveBeenCalled()
  })

  it('cuenta bajo el candado del tope y sin contarse a sí misma', async () => {
    prismaMock.invitation.findFirst.mockResolvedValue(invitacion(AYER) as any)
    prismaMock.staffVenue.count.mockResolvedValue(1)

    await resendInvitation(VENUE_ID, 'inv-1', 'duena')

    const candado = (prismaMock.$queryRaw as jest.Mock).mock.calls.find(([sql]) =>
      (sql as string[]).join('?').includes('pg_advisory_xact_lock'),
    )
    expect(candado).toBeDefined()
    expect(prismaMock.invitation.count).toHaveBeenCalledWith({ where: expect.objectContaining({ id: { not: 'inv-1' } }) })
    expect(prismaMock.invitation.update).toHaveBeenCalled()
  })

  it('vencida con lugar libre (1 de 2): se reenvía', async () => {
    prismaMock.invitation.findFirst.mockResolvedValue(invitacion(AYER) as any)
    prismaMock.staffVenue.count.mockResolvedValue(1)

    await resendInvitation(VENUE_ID, 'inv-1', 'duena')
    expect(prismaMock.invitation.update).toHaveBeenCalledWith(expect.objectContaining({ where: { id: 'inv-1' } }))
  })

  it('regresión: una VIGENTE ya tenía su lugar y se reenvía aunque el plan esté lleno', async () => {
    prismaMock.invitation.findFirst.mockResolvedValue(invitacion(MANANA) as any)
    prismaMock.staffVenue.count.mockResolvedValue(2)

    await resendInvitation(VENUE_ID, 'inv-1', 'duena')
    expect(prismaMock.staffVenue.count).not.toHaveBeenCalled()
    expect(prismaMock.invitation.update).toHaveBeenCalled()
  })

  it('regresión: soporte (SUPERADMIN) nunca cuenta ni se frena', async () => {
    prismaMock.invitation.findFirst.mockResolvedValue(invitacion(AYER, StaffRole.SUPERADMIN) as any)
    prismaMock.staffVenue.count.mockResolvedValue(2)

    await resendInvitation(VENUE_ID, 'inv-1', 'duena', StaffRole.SUPERADMIN)
    expect(prismaMock.invitation.update).toHaveBeenCalled()
  })
})
