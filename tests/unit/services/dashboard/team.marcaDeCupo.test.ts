/**
 * Prender o apagar a mano «Estado del miembro» quita la marca de «suspendida por tope de plazas»: desde ese momento
 * la fila ya no está suspendida por cupo. Con la marca vieja, una baja manual pasaba por suspensión de cupo y al
 * aceptar otra invitación le revivía el PIN (y el plan, al recuperarse, la devolvía sola).
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { updateTeamMember } from '@/services/dashboard/team.dashboard.service'
import { StaffRole } from '@prisma/client'

const VENUE_ID = 'venue-1'

describe('updateTeamMember — marca de tope de plazas', () => {
  beforeEach(() => {
    prismaMock.staffVenue.findFirst.mockResolvedValue({
      id: 'sv-1',
      staffId: 'staff-1',
      venueId: VENUE_ID,
      role: StaffRole.WAITER,
      active: true,
      deactivatedBySeatCap: true,
      staff: { id: 'staff-1' },
    } as any)
    prismaMock.staffVenue.update.mockResolvedValue({ id: 'sv-1', staffId: 'staff-1', staff: {}, permissionSet: null } as any)
  })

  it.each([false, true])('active=%s a mano escribe deactivatedBySeatCap: false', async active => {
    await updateTeamMember(VENUE_ID, 'sv-1', { active } as any)
    expect(prismaMock.staffVenue.update.mock.calls[0][0].data).toMatchObject({ active, deactivatedBySeatCap: false })
  })

  it('cambiar sólo el rol no toca la marca', async () => {
    await updateTeamMember(VENUE_ID, 'sv-1', { role: StaffRole.CASHIER } as any)
    expect(prismaMock.staffVenue.update.mock.calls[0][0].data).not.toHaveProperty('deactivatedBySeatCap')
  })
})
