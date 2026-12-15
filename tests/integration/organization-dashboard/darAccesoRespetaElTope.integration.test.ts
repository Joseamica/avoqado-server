/**
 * hz:c2c36bfb:D4 — «Dar acceso a una persona» (y el paso de personas de «Migrar a otra sucursal») respeta el tope de usuarios del
 * plan, como invitar o dar sucursales: en Gratis (2 lugares) con la sucursal llena no entra nadie más, y en un lote cada persona
 * nueva ocupa un lugar. Quien ya está activo ahí (cambio de puesto o de PIN) no cuenta.
 *   AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects integration --testPathPattern "darAccesoRespetaElTope" --ci
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import * as seatCap from '@/services/access/seatCap.service'
import { grantVenueAccessForOrg } from '@/services/organization-dashboard/orgVenueAccess.service'

const tag = `d4tope${randomUUID().slice(0, 8)}`
const ORG = cuid()
const v: Record<string, string> = {}
const s: Record<string, string> = {}

const sucursal = async (nombre: string, seatCapExempt = false) =>
  (
    await prisma.venue.create({
      data: {
        organizationId: ORG,
        name: `${tag} ${nombre}`,
        slug: `${tag}-${nombre}`,
        timezone: 'America/Mexico_City',
        type: 'RESTAURANT',
        status: 'ACTIVE',
        seatCapExempt,
      },
    })
  ).id
const persona = async (nombre: string) => {
  const { id } = await prisma.staff.create({
    data: { firstName: nombre, lastName: 'Prueba', email: `${tag}-${nombre}@example.com`, active: true },
  })
  await prisma.staffOrganization.create({ data: { staffId: id, organizationId: ORG, role: 'MEMBER', isActive: true } })
  s[nombre] = id
}
const ficha = (nombre: string, venueId: string, pin: string | null, active = true) =>
  prisma.staffVenue.create({ data: { staffId: s[nombre], venueId, role: 'WAITER', pin, active } })
const dar = (venueId: string, grants: Array<{ quien: string; pin?: string }>) =>
  grantVenueAccessForOrg(
    ORG,
    venueId,
    grants.map(g => ({ staffId: s[g.quien], role: 'CASHIER' as const, ...(g.pin ? { pin: g.pin } : {}) })),
    { staffId: s.duena },
    'OWNER',
  )
const activas = (venueId: string) => prisma.staffVenue.count({ where: { venueId, active: true } })

beforeAll(async () => {
  await prisma.organization.create({ data: { id: ORG, name: tag, email: `${tag}@example.com`, phone: '5500000000' } })
  v.llena = await sucursal('llena')
  v.media = await sucursal('media')
  v.exenta = await sucursal('exenta', true)
  for (const n of ['duena', 'mesera', 'cajero', 'nueva', 'otra', 'apagada']) await persona(n)
  // «llena»: 2 de 2 en Gratis. «media»: 1 de 2. «exenta»: sin tope (cliente de antes del tope).
  await ficha('duena', v.llena, '5101')
  await ficha('mesera', v.llena, '5102')
  await ficha('apagada', v.llena, '5103', false)
  await ficha('duena', v.media, '5201')
  await ficha('duena', v.exenta, '5301')
  await ficha('mesera', v.exenta, '5302')
})

afterAll(async () => {
  const ids = Object.values(s)
  await prisma.activityLog.deleteMany({ where: { venueId: { in: Object.values(v) } } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: ids } } })
  await prisma.staffOrganization.deleteMany({ where: { staffId: { in: ids } } })
  await prisma.staff.deleteMany({ where: { id: { in: ids } } })
  await prisma.venue.deleteMany({ where: { id: { in: Object.values(v) } } })
  await prisma.organization.delete({ where: { id: ORG } })
  await prisma.$disconnect()
})

it('🔴 sucursal llena en Gratis: a una persona nueva → 403 SEAT_CAP_REACHED y no queda nada', async () => {
  await expect(dar(v.llena, [{ quien: 'nueva', pin: '5104' }])).rejects.toMatchObject({
    statusCode: 403,
    code: 'SEAT_CAP_REACHED',
  })
  expect(await prisma.staffVenue.findUnique({ where: { staffId_venueId: { staffId: s.nueva, venueId: v.llena } } })).toBeNull()
  expect(await activas(v.llena)).toBe(2)
})

it('🔴 prender a quien estaba dado de baja ahí también ocupa un lugar (403)', async () => {
  await expect(dar(v.llena, [{ quien: 'apagada', pin: '5105' }])).rejects.toMatchObject({ code: 'SEAT_CAP_REACHED' })
  expect(
    await prisma.staffVenue.findUnique({ where: { staffId_venueId: { staffId: s.apagada, venueId: v.llena } }, select: { active: true } }),
  ).toEqual({ active: false })
})

it('quien ya está activo ahí no cuenta: cambiarle el puesto con la sucursal llena sí pasa', async () => {
  await dar(v.llena, [{ quien: 'mesera' }])
  expect(
    await prisma.staffVenue.findUnique({ where: { staffId_venueId: { staffId: s.mesera, venueId: v.llena } }, select: { role: true } }),
  ).toEqual({ role: 'CASHIER' })
  expect(await activas(v.llena)).toBe(2)
})

it('🔴 en un lote cada persona nueva ocupa un lugar: 1 de 2 y llegan 2 → 403, no entra ninguna', async () => {
  await expect(
    dar(v.media, [
      { quien: 'cajero', pin: '5202' },
      { quien: 'otra', pin: '5203' },
    ]),
  ).rejects.toMatchObject({ code: 'SEAT_CAP_REACHED' })
  expect(await activas(v.media)).toBe(1)
})

it('1 de 2 y llega 1 → pasa', async () => {
  await dar(v.media, [{ quien: 'cajero', pin: '5202' }])
  expect(await activas(v.media)).toBe(2)
})

it('sucursal exenta (cliente de antes del tope): entra aunque ya haya 2', async () => {
  await dar(v.exenta, [{ quien: 'nueva', pin: '5303' }])
  expect(await activas(v.exenta)).toBe(3)
})

it('🔴 cuenta por la MISMA conexión que el candado (hz:fcd47470:D2)', async () => {
  const candado = jest.spyOn(seatCap, 'lockSeatCap')
  const conteo = jest.spyOn(seatCap, 'canAddSeat')
  try {
    await dar(v.exenta, [{ quien: 'cajero', pin: '5377' }])
    expect(conteo).toHaveBeenCalledWith(v.exenta, { db: candado.mock.calls[0][0] })
  } finally {
    candado.mockRestore()
    conteo.mockRestore()
  }
})
