/**
 * hz:15ec4b14:D14: quien ya recibía citas prende «Personal disponible» sin salir del panel: el freno dice qué falta, se resuelve con las
 * mismas rutas del panel y el guardado pasa.
 */
import prisma from '@/utils/prismaClient'
import { getProductStaff, replaceProductStaff } from '@/services/dashboard/productStaff.service'
import { updateReservation } from '@/services/dashboard/reservation.dashboard.service'
import { getReservationSettings, serviciosSinNadie, updateReservationSettings } from '@/services/dashboard/reservationSettings.service'

const clave = `personal-disponible-${process.pid}-${Date.now()}`
let organizationId = ''
let venueId = ''
const personas: Record<'ana' | 'beto', { staffId: string; staffVenueId: string }> = {} as never
const servicios: string[] = []

const enDias = (dias: number, hora = 16) => {
  const d = new Date()
  d.setUTCDate(d.getUTCDate() + dias)
  d.setUTCHours(hora, 0, 0, 0)
  return d
}
const cita = (codigo: string, startsAt: Date, extra: Record<string, unknown> = {}) =>
  prisma.reservation.create({
    data: {
      venueId,
      confirmationCode: `${codigo}-${process.pid}`,
      cancelSecret: `${clave}-${codigo}`,
      status: 'CONFIRMED',
      startsAt,
      endsAt: new Date(startsAt.getTime() + 3_600_000),
      blockedEndsAt: new Date(startsAt.getTime() + 3_600_000),
      duration: 60,
      productId: servicios[0],
      productIds: [servicios[0]],
      guestName: `Clienta ${codigo}`,
      ...extra,
    } as never,
  })
const prender = () => updateReservationSettings(venueId, { scheduling: { capacityMode: 'per_staff' } })
const falla = (p: Promise<unknown>) => p.then(() => null).catch(e => e)

beforeAll(async () => {
  const org = await prisma.organization.create({ data: { name: clave, slug: clave, email: `${clave}@example.test`, phone: '5500000000' } })
  organizationId = org.id
  venueId = (await prisma.venue.create({ data: { organizationId, name: clave, slug: clave, timezone: 'America/Mexico_City' } })).id
  for (const nombre of ['ana', 'beto'] as const) {
    const staff = await prisma.staff.create({ data: { email: `${clave}-${nombre}@example.test`, firstName: nombre, lastName: 'Prueba' } })
    const sv = await prisma.staffVenue.create({ data: { staffId: staff.id, venueId, role: 'WAITER' } })
    personas[nombre] = { staffId: staff.id, staffVenueId: sv.id }
  }
  // De fábrica el domingo está cerrado: sin esto, según el día en que corra, alguna cita de «en N días» cae en domingo y no hay quien la atienda.
  const { operatingHours } = await getReservationSettings(venueId)
  await updateReservationSettings(venueId, { operatingHours: { ...operatingHours, sunday: operatingHours.monday } as never })
  const categoria = await prisma.menuCategory.create({ data: { venueId, name: 'Servicios', slug: `${clave}-cat` } })
  for (const name of ['Masaje', 'Facial']) {
    const p = await prisma.product.create({
      data: { venueId, name, sku: `${clave}-${name}`, categoryId: categoria.id, price: 500, type: 'APPOINTMENTS_SERVICE', duration: 60 },
    })
    servicios.push(p.id)
  }
})

afterAll(async () => {
  if (!venueId) return
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.staff.deleteMany({ where: { id: { in: Object.values(personas).map(p => p.staffId) } } })
  await prisma.organization.deleteMany({ where: { id: organizationId } })
})

it('dice qué servicios y qué citas faltan, se asignan, y entonces sí se prende', async () => {
  const manana = enDias(1)
  const a = await cita('A', manana)
  const b = await cita('B', manana)
  await cita('PASADA', enDias(-1))
  await cita('CANCELADA', enDias(2), { status: 'CANCELLED' })

  expect((await serviciosSinNadie(prisma, venueId)).map(s => s.name)).toEqual(['Facial', 'Masaje'])
  expect(await falla(prender())).toMatchObject({
    statusCode: 400,
    code: 'SERVICES_WITHOUT_STAFF',
    message: 'Falta decir quién atiende: Facial, Masaje. Elígelo en «Profesionistas por servicio» y vuelve a guardar.',
  })
  for (const id of servicios)
    await replaceProductStaff(
      venueId,
      id,
      Object.values(personas).map(p => p.staffVenueId),
      personas.ana.staffId,
    )
  expect(await serviciosSinNadie(prisma, venueId)).toEqual([])

  const freno = await falla(prender())
  expect(freno).toMatchObject({ statusCode: 409, code: 'APPOINTMENTS_WITHOUT_STAFF', details: { total: 2 } })
  expect(freno.details.reservations.map((r: { id: string }) => r.id).sort()).toEqual([a.id, b.id].sort())
  expect(freno.details.reservations[0]).toMatchObject({ serviceName: 'Masaje', customerName: expect.stringContaining('Clienta') })

  const poner = (id: string, quien: 'ana' | 'beto') =>
    updateReservation(venueId, id, { assignedStaffId: personas[quien].staffId }, { writeOrigin: 'DASHBOARD' }, personas.ana.staffId)
  await poner(a.id, 'ana')
  // Las dos son a la misma hora: Ana no puede con las dos, y el mensaje lo dice sin jerga.
  expect(await falla(poner(b.id, 'ana'))).toMatchObject({ statusCode: 409 })
  expect((await falla(prender())).message).toBe('Hay 1 cita próxima sin nadie asignado. Pon quién la atiende y vuelve a guardar.')
  await poner(b.id, 'beto')

  await prender()
  expect((await getReservationSettings(venueId)).scheduling.capacityMode).toBe('per_staff')
  expect(
    await prisma.reservation.findUnique({ where: { id: a.id }, select: { startsAt: true, status: true, assignedStaffId: true } }),
  ).toEqual({
    startsAt: manana,
    status: 'CONFIRMED',
    assignedStaffId: personas.ana.staffId,
  })
})

it('la asignación de alguien dado de baja no cuenta ni se enseña: el servicio sale como sin nadie y se puede dar a otra persona', async () => {
  await replaceProductStaff(venueId, servicios[1], [personas.beto.staffVenueId], personas.ana.staffId)
  await prisma.staffVenue.update({ where: { id: personas.beto.staffVenueId }, data: { active: false } })
  try {
    expect((await serviciosSinNadie(prisma, venueId)).map(s => s.name)).toEqual(['Facial'])
    expect(await getProductStaff(venueId, servicios[1])).toMatchObject({ staffVenueIds: [], staff: [], explicit: false })
    await replaceProductStaff(venueId, servicios[1], [personas.ana.staffVenueId], personas.ana.staffId)
    expect(await serviciosSinNadie(prisma, venueId)).toEqual([])
  } finally {
    await prisma.staffVenue.update({ where: { id: personas.beto.staffVenueId }, data: { active: true } })
  }
})

it('🔴 quien asigna con la lista abierta hace rato no pisa a quien ya la movió o le puso a alguien; repetir el mismo guardado sí pasa', async () => {
  const [antes, despues] = [enDias(5), enDias(6)]
  const { id } = await cita('VISTA', antes)
  await replaceProductStaff(
    venueId,
    servicios[0],
    Object.values(personas).map(p => p.staffVenueId),
    personas.ana.staffId,
  )
  const poner = (
    quien: 'ana' | 'beto',
    citaVista: { expectedStartsAt?: Date; expectedStaffId?: string | null; expectedProductIds?: string[] },
  ) =>
    updateReservation(venueId, id, { assignedStaffId: personas[quien].staffId }, { writeOrigin: 'DASHBOARD' }, personas.ana.staffId, {
      citaVista,
    })
  const cambio = { statusCode: 409, code: 'APPOINTMENT_CHANGED' }
  await poner('ana', { expectedStartsAt: antes, expectedStaffId: null })
  expect(await falla(poner('beto', { expectedStartsAt: antes, expectedStaffId: null }))).toMatchObject(cambio)
  await poner('ana', { expectedStartsAt: antes, expectedStaffId: null }) // se perdió la respuesta y lo repite
  await prisma.reservation.update({
    where: { id },
    data: {
      startsAt: despues,
      endsAt: new Date(despues.getTime() + 3_600_000),
      blockedEndsAt: new Date(despues.getTime() + 3_600_000),
      assignedStaffId: null,
    } as never,
  })
  expect(await falla(poner('beto', { expectedStartsAt: antes, expectedStaffId: null }))).toMatchObject(cambio)
  expect(await prisma.reservation.findUnique({ where: { id }, select: { assignedStaffId: true } })).toEqual({ assignedStaffId: null })
  // Vio un corte y ya es un tinte: tampoco.
  expect(
    await falla(poner('beto', { expectedStartsAt: despues, expectedStaffId: null, expectedProductIds: [servicios[1]] })),
  ).toMatchObject(cambio)
  await poner('beto', { expectedStartsAt: despues, expectedStaffId: null, expectedProductIds: [servicios[0]] })
})

it('🔴 una cita de un servicio que se apagó o se archivó se le puede dar a cualquiera; encendido, sólo a quien lo hace', async () => {
  const facial = servicios[1]
  await replaceProductStaff(venueId, facial, [personas.ana.staffVenueId], personas.ana.staffId)
  const { id } = await cita('APAGADO', enDias(9), { productId: facial, productIds: [facial], assignedStaffId: personas.ana.staffId })
  const aBeto = () =>
    updateReservation(venueId, id, { assignedStaffId: personas.beto.staffId }, { writeOrigin: 'DASHBOARD' }, personas.ana.staffId)
  expect((await getReservationSettings(venueId)).scheduling.capacityMode).toBe('per_staff')
  expect(await falla(aBeto())).toMatchObject({ statusCode: 409 })
  for (const apagado of [{ active: false }, { active: true, deletedAt: new Date() }]) {
    await prisma.product.update({ where: { id: facial }, data: apagado })
    expect(await getProductStaff(venueId, facial, true)).toMatchObject({ requiresStaff: false })
    await prisma.reservation.update({ where: { id }, data: { assignedStaffId: personas.ana.staffId } })
    await aBeto()
    expect((await prisma.reservation.findUniqueOrThrow({ where: { id } })).assignedStaffId).toBe(personas.beto.staffId)
  }
})
