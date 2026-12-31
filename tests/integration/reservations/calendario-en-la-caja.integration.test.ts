import prisma from '@/utils/prismaClient'
import { StaffRole } from '@prisma/client'
import { calendarioEnLaCaja } from '@/services/reservation/calendarioEnLaCaja'
import { getReservationSettings, updateReservationSettings } from '@/services/dashboard/reservationSettings.service'
import { fabricaConcede } from '@/lib/permissions'

/** hz:d3f49dab:D1 · el Calendario de la caja es de la sucursal, contra Postgres de verdad. */
const suffix = `calcaja-${Date.now()}`
let orgId: string
const sucursal = async (type: 'RESTAURANT' | 'SPA') =>
  (
    await prisma.venue.create({
      data: { organizationId: orgId, name: suffix, slug: `${suffix}-${type}-${Math.random()}`, timezone: 'America/Mexico_City', type },
      select: { id: true },
    })
  ).id
const reservar = (venueId: string, n: number) =>
  prisma.reservation.create({
    data: {
      venueId,
      confirmationCode: `${suffix}-${n}`,
      guestName: 'QA',
      startsAt: new Date('2027-01-05T18:00:00Z'),
      endsAt: new Date('2027-01-05T19:00:00Z'),
      blockedEndsAt: new Date('2027-01-05T19:00:00Z'),
      duration: 60,
    },
  })

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({ data: { name: suffix, email: `${suffix}@example.test`, phone: '0000000000' }, select: { id: true } })
  ).id
})
afterAll(async () => {
  if (!orgId) return
  await prisma.reservation.deleteMany({ where: { venue: { organizationId: orgId } } })
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

describe('Calendario en la caja', () => {
  it('sin decidir: sale en un negocio de citas; en los demás, cuando ya hay una reserva de ESA sucursal', async () => {
    const [spa, a, b] = [await sucursal('SPA'), await sucursal('RESTAURANT'), await sucursal('RESTAURANT')]
    await reservar(a, 1)
    expect(await calendarioEnLaCaja(spa)).toBe(true)
    expect(await calendarioEnLaCaja(a)).toBe(true)
    expect(await calendarioEnLaCaja(b)).toBeUndefined()
  })

  it('lo que alguien decide manda sobre el giro y las reservas, y se puede volver a cambiar', async () => {
    const spa = await sucursal('SPA')
    await reservar(spa, 2)
    await updateReservationSettings(spa, { calendarInPos: false })
    expect(await calendarioEnLaCaja(spa)).toBe(false)
    await updateReservationSettings(spa, { calendarInPos: true })
    expect(await calendarioEnLaCaja(spa)).toBe(true)
  })

  it('«Activar reservas» en un negocio sin ajustes de reservas no le cambia nada más: ni abre su página ni sus reglas', async () => {
    const venueId = await sucursal('RESTAURANT')
    const antes = await getReservationSettings(venueId)
    await updateReservationSettings(venueId, { calendarInPos: true })
    expect(await getReservationSettings(venueId)).toEqual(antes)
  })

  it('guardar otro ajuste no decide el Calendario por nadie', async () => {
    const venueId = await sucursal('RESTAURANT')
    await updateReservationSettings(venueId, { maxAdvanceDays: 30 })
    expect(await calendarioEnLaCaja(venueId)).toBeUndefined()
  })

  it('lo puede activar quien configura reservas: dueño, administrador y gerente; no la cajera ni el mesero', () => {
    const puede = (rol: StaffRole) => fabricaConcede(rol, 'reservations:configure')
    expect([StaffRole.OWNER, StaffRole.ADMIN, StaffRole.MANAGER].map(puede)).toEqual([true, true, true])
    expect([StaffRole.CASHIER, StaffRole.WAITER].map(puede)).toEqual([false, false])
  })
})
