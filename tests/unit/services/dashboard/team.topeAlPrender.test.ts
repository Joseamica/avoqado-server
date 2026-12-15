/**
 * Prender a mano a una persona («Activo» en su ficha, «Activar» en Equipo de la organización) respeta el tope de usuarios
 * del plan, como invitar o «Volver a activarlas» (hz:4f44541a:D15). Con el plan lleno, el SERVIDOR contesta el mismo 403
 * SEAT_CAP_REACHED y no prende a nadie; las dos pantallas enseñan su mensaje.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { updateTeamMember } from '@/services/dashboard/team.dashboard.service'
import { SEAT_CAP_REACHED_CODE } from '@/services/access/seatCap.service'
import { StaffRole } from '@prisma/client'

const VENUE_ID = 'venue-gratis'

function ficha(active: boolean, role: StaffRole = StaffRole.WAITER) {
  return {
    id: 'sv-1',
    staffId: 'staff-1',
    venueId: VENUE_ID,
    role,
    active,
    deactivatedBySeatCap: true,
    pin: null,
    staff: { id: 'staff-1' },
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
  prismaMock.staffOrganization.findUnique.mockResolvedValue(null)
  prismaMock.invitation.count.mockResolvedValue(0)
  prismaMock.staffVenue.update.mockResolvedValue({ ...ficha(true), staff: {}, permissionSet: null } as any)
})

describe('updateTeamMember — prender a mano respeta el tope del plan', () => {
  it('plan lleno (2 de 2): 403 SEAT_CAP_REACHED y no prende a nadie', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(ficha(false) as any)
    prismaMock.staffVenue.count.mockResolvedValue(2)

    await expect(updateTeamMember(VENUE_ID, 'sv-1', { active: true })).rejects.toMatchObject({
      statusCode: 403,
      code: SEAT_CAP_REACHED_CODE,
    })
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
  })

  it('una invitación pendiente también ocupa lugar (1 activa + 1 invitación = lleno)', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(ficha(false) as any)
    prismaMock.staffVenue.count.mockResolvedValue(1)
    prismaMock.invitation.count.mockResolvedValue(1)

    await expect(updateTeamMember(VENUE_ID, 'sv-1', { active: true })).rejects.toMatchObject({ code: SEAT_CAP_REACHED_CODE })
    expect(prismaMock.staffVenue.update).not.toHaveBeenCalled()
  })

  it('con lugar (1 de 2): la prende, bajo el candado del tope', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(ficha(false) as any)
    prismaMock.staffVenue.count.mockResolvedValue(1)

    await updateTeamMember(VENUE_ID, 'sv-1', { active: true })
    expect(prismaMock.staffVenue.update.mock.calls[0][0].data).toMatchObject({ active: true })
    const candado = prismaMock.$queryRaw.mock.calls.some(([sql]: any[]) => String(sql?.strings ?? sql).includes('pg_advisory_xact_lock'))
    expect(candado).toBe(true)
  })

  // Lo que no debe cambiar.
  it('apagar con el plan lleno sigue pasando', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(ficha(true) as any)
    prismaMock.staffVenue.count.mockResolvedValue(5)

    await updateTeamMember(VENUE_ID, 'sv-1', { active: false })
    expect(prismaMock.staffVenue.update.mock.calls[0][0].data).toMatchObject({ active: false })
  })

  it('«Activo» de quien ya estaba activa no cuenta otro lugar', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(ficha(true) as any)
    prismaMock.staffVenue.count.mockResolvedValue(2)

    await updateTeamMember(VENUE_ID, 'sv-1', { active: true })
    expect(prismaMock.staffVenue.update).toHaveBeenCalled()
  })

  it('cambiar sólo el rol o el PIN con el plan lleno sigue pasando', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(ficha(false) as any)
    prismaMock.staffVenue.count.mockResolvedValue(2)

    await updateTeamMember(VENUE_ID, 'sv-1', { role: StaffRole.CASHIER })
    expect(prismaMock.staffVenue.update).toHaveBeenCalled()
  })

  it('sucursal con plan de pago (sin tope): prende aunque haya muchos', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(ficha(false) as any)
    prismaMock.staffVenue.count.mockResolvedValue(40)
    prismaMock.venue.findUnique.mockResolvedValue({
      id: VENUE_ID,
      organizationId: 'org-1',
      seatCapExempt: true,
      organization: { seatCapExempt: false },
    } as any)

    await updateTeamMember(VENUE_ID, 'sv-1', { active: true })
    expect(prismaMock.staffVenue.update.mock.calls[0][0].data).toMatchObject({ active: true })
  })

  it('una ficha SUPERADMIN no ocupa lugar: se prende aunque esté lleno', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValue(ficha(false, StaffRole.SUPERADMIN) as any)
    prismaMock.staffVenue.count.mockResolvedValue(2)

    await updateTeamMember(VENUE_ID, 'sv-1', { active: true })
    expect(prismaMock.staffVenue.update).toHaveBeenCalled()
  })
})
