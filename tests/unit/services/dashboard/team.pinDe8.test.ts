/**
 * El PIN que se GUARDA nunca mide 8 dígitos (la TPV 2.22 lo toma como acceso de soporte).
 * Regla en el servicio: es el único camino que guarda el PIN (el cuerpo de la invitación
 * por correo conserva 4-10 porque ahí el PIN se ignora).
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { inviteTeamMember, updateTeamMember } from '@/services/dashboard/team.dashboard.service'
import { PIN_NUEVO_8_MESSAGE } from '@/schemas/common/pin.schema'
import { StaffRole } from '@prisma/client'

const VENUE_ID = 'venue-1'

describe('inviteTeamMember — PIN de 8', () => {
  beforeEach(() => {
    prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE_ID, slug: 'un-negocio', organizationId: 'org-1', organization: {} } as any)
    prismaMock.staff.findUnique.mockResolvedValue({ firstName: 'Ana', lastName: 'López' } as any)
  })

  it('tpv-only con PIN de 8 se rechaza con el copy y no crea staff', async () => {
    await expect(
      inviteTeamMember(VENUE_ID, 'inviter', {
        firstName: 'Luis',
        lastName: 'Pérez',
        role: StaffRole.WAITER,
        type: 'tpv-only',
        pin: '12345678',
      } as any),
    ).rejects.toThrow(PIN_NUEVO_8_MESSAGE)
    expect(prismaMock.staff.create).not.toHaveBeenCalled()
    expect(prismaMock.invitation.create).not.toHaveBeenCalled()
  })

  it('por correo con PIN de 8 NO se rechaza por el PIN: sigue el camino de invitación', async () => {
    // Una invitación pendiente corta el flujo DESPUÉS de la zona del PIN: prueba que llegó ahí.
    prismaMock.invitation.findFirst.mockResolvedValue({ id: 'inv-1' } as any)
    const err = await inviteTeamMember(VENUE_ID, 'inviter', {
      email: 'persona@ejemplo.com',
      firstName: 'Luis',
      lastName: 'Pérez',
      role: StaffRole.WAITER,
      type: 'email',
      pin: '12345678',
    } as any).catch(e => e)
    expect(err.message).toContain('pending invitation')
    expect(err.message).not.toContain(PIN_NUEVO_8_MESSAGE)
  })
})

describe('updateTeamMember — PIN de 8', () => {
  beforeEach(() => {
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce({
      id: 'sv-1',
      staffId: 'staff-1',
      venueId: VENUE_ID,
      role: StaffRole.WAITER,
      staff: { id: 'staff-1' },
    } as any)
    prismaMock.staffVenue.findFirst.mockResolvedValue(null)
  })

  it('PIN de 8 se rechaza con el copy', async () => {
    await expect(updateTeamMember(VENUE_ID, 'sv-1', { pin: '12345678' } as any)).rejects.toThrow(PIN_NUEVO_8_MESSAGE)
  })

  it('PIN de 7 pasa la validación del PIN', async () => {
    const err = await updateTeamMember(VENUE_ID, 'sv-1', { pin: '1234567' } as any).catch(e => e)
    expect(String(err?.message)).not.toContain(PIN_NUEVO_8_MESSAGE)
  })
})
