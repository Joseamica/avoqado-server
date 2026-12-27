/**
 * hz:dffff673:D3 — la persona acepta su invitación, se pierde la respuesta y la manda otra vez, contra Postgres real.
 *
 * La regla: repetirla contesta lo mismo a quien la aceptó y no cambia nada; a los demás, lo de siempre.
 */
import bcrypt from 'bcryptjs'
import { StaffRole } from '@prisma/client'
import prisma from '../../../src/utils/prismaClient'
import { acceptInvitation } from '../../../src/services/invitation.service'
import { logAction } from '../../../src/services/dashboard/activity-log.service'

const sufijo = `rp${Date.now()}`
const BUENA = 'LaBuena-1234'
const NUEVA = { firstName: 'Nueva', lastName: 'Persona', password: 'Nueva-clave-123' }
let orgId: string
let venueId: string
let otraVenueId: string
let invitador: string
let hash: string
let n = 0

const correo = (nombre: string) => `${nombre}-${++n}-${sufijo}@test.mx`
const persona = (nombre: string, password: string | null = hash) =>
  prisma.staff.create({
    data: { email: correo(nombre), firstName: nombre, lastName: 'Prueba', emailVerified: true, active: true, password },
  })
const invitar = (email: string, extra: object = {}) =>
  prisma.invitation.create({
    data: {
      email,
      role: StaffRole.WAITER,
      organizationId: orgId,
      venueId,
      invitedById: invitador,
      expiresAt: new Date(Date.now() + 86_400_000),
      ...extra,
    },
  })
const sucursal = (nombre: string) =>
  prisma.venue.create({
    data: {
      name: `${nombre} ${sufijo}`,
      slug: `${nombre}-${sufijo}`,
      organizationId: orgId,
      address: 'x',
      city: 'CDMX',
      country: 'Mexico',
      timezone: 'America/Mexico_City',
      currency: 'MXN',
      status: 'ACTIVE',
    },
  })
/** Todo lo que una aceptación escribe. */
const foto = async (staffId: string, token: string) => ({
  staff: await prisma.staff.findUnique({ where: { id: staffId } }),
  sucursales: await prisma.staffVenue.findMany({ where: { staffId }, omit: { pin: false }, orderBy: { venueId: 'asc' } }),
  membresias: await prisma.staffOrganization.findMany({ where: { staffId }, orderBy: { id: 'asc' } }),
  invitacion: await prisma.invitation.findUnique({ where: { token } }),
})
const NO_SIRVE = { statusCode: 404, message: 'Invitación no encontrada o ya utilizada' }

beforeAll(async () => {
  hash = await bcrypt.hash(BUENA, 4)
  const o = await prisma.organization.create({
    data: { name: `Org ${sufijo}`, email: `org-${sufijo}@test.mx`, phone: '5555555555', seatCapExempt: true },
  })
  orgId = o.id
  venueId = (await sucursal('centro')).id
  otraVenueId = (await sucursal('norte')).id
  invitador = (await persona('invitador')).id
})

afterAll(async () => {
  if (!orgId) return
  const delTest = { email: { endsWith: `-${sufijo}@test.mx` } }
  await prisma.invitation.deleteMany({ where: { organizationId: orgId } })
  await prisma.staffVenue.deleteMany({ where: { staff: delTest } })
  await prisma.staffOrganization.deleteMany({ where: { staff: delTest } })
  await prisma.staff.deleteMany({ where: delTest })
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('quien la aceptó la repite', () => {
  it('🔴 con su contraseña: mismo resultado, sin tocar nada, sin otra línea en la bitácora y sin dar sesión', async () => {
    const p = await persona('contrasena')
    const { token } = await invitar(p.email, { requirePin: true })
    const primera = await acceptInvitation(token, { password: BUENA, pin: '4321' })
    const antes = await foto(p.id, token)
    ;(logAction as jest.Mock).mockClear()

    const segunda = await acceptInvitation(token, { password: BUENA, pin: '4321' })

    expect(segunda).toEqual({ user: primera.user })
    expect(await foto(p.id, token)).toEqual(antes)
    expect(logAction).not.toHaveBeenCalled()
  })

  it('🔴 la cuenta que nació al aceptar', async () => {
    const { token } = await invitar(correo('nueva'))
    const primera = await acceptInvitation(token, NUEVA)
    expect(await acceptInvitation(token, NUEVA)).toEqual({ user: primera.user })
    expect(await prisma.staff.count({ where: { email: primera.user.email } })).toBe(1)
  })

  it('🔴 aunque ya haya vencido: la aceptó a tiempo', async () => {
    const p = await persona('vencida')
    const { token } = await invitar(p.email)
    const primera = await acceptInvitation(token, { password: BUENA })
    await prisma.invitation.update({ where: { token }, data: { expiresAt: new Date(Date.now() - 1000) } })
    expect(await acceptInvitation(token, { password: BUENA })).toEqual({ user: primera.user })
  })

  it('🔴 con su sesión, quien no tiene contraseña', async () => {
    const p = await persona('google', null)
    const { token } = await invitar(p.email)
    const primera = await acceptInvitation(token, {}, { sesionStaffId: p.id })
    expect(await acceptInvitation(token, {}, { sesionStaffId: p.id })).toEqual({ user: primera.user })
  })

  it('🔴 ya trabajaba en la sucursal y la invitación sólo le subió el puesto', async () => {
    const p = await persona('ascenso', null)
    await prisma.staffVenue.create({ data: { staffId: p.id, venueId, role: StaffRole.WAITER, active: true } })
    const { token } = await invitar(p.email, { role: StaffRole.MANAGER })
    await acceptInvitation(token, {}, { sesionStaffId: p.id })
    expect((await acceptInvitation(token, {}, { sesionStaffId: p.id })).user.id).toBe(p.id)
  })

  it.each([
    ['cuenta que ya existe', true],
    ['cuenta que nace al aceptar', false],
  ])('🔴 el segundo envío llega con el primero todavía en vuelo (%s): los dos contestan que sí', async (_n, existe) => {
    const email = existe ? (await persona('en-vuelo')).email : correo('en-vuelo')
    const { token } = await invitar(email)
    const datos = existe ? { password: BUENA } : NUEVA
    const [a, b] = await Promise.all([acceptInvitation(token, datos), acceptInvitation(token, datos)])
    expect(a.user).toEqual(b.user)
    expect(await prisma.staffVenue.count({ where: { staffId: a.user.id } })).toBe(1)
  })
})

describe('a los demás no se les dice que se aceptó', () => {
  async function aceptada(nombre: string) {
    const p = await persona(nombre)
    const { token } = await invitar(p.email)
    await acceptInvitation(token, { password: BUENA })
    return { p, token }
  }

  it('🔴 sin contraseña ni sesión, o con la sesión de otra persona: 404 de siempre', async () => {
    const { token } = await aceptada('ajena')
    await expect(acceptInvitation(token, {})).rejects.toMatchObject(NO_SIRVE)
    await expect(acceptInvitation(token, {}, { sesionStaffId: invitador })).rejects.toMatchObject(NO_SIRVE)
  })

  it('🔴 la liga usada no sirve para probar contraseñas: cada fallo cuenta y al quinto bloquea', async () => {
    const { p, token } = await aceptada('adivinar')
    for (let i = 1; i <= 4; i++) {
      await expect(acceptInvitation(token, { password: `mala-${i}` })).rejects.toMatchObject({ statusCode: 401 })
      expect((await prisma.staff.findUniqueOrThrow({ where: { id: p.id } })).failedLoginAttempts).toBe(i)
    }
    await expect(acceptInvitation(token, { password: 'mala-5' })).rejects.toMatchObject({ statusCode: 403 })
    await expect(acceptInvitation(token, { password: BUENA })).rejects.toMatchObject({ statusCode: 403 })
  })

  it('🔴 con la contraseña mala, su propia sesión no la salva', async () => {
    const { p, token } = await aceptada('sesion-y-mala')
    await expect(acceptInvitation(token, { password: 'mala' }, { sesionStaffId: p.id })).rejects.toMatchObject({ statusCode: 401 })
  })

  it('🔴 ya la dieron de baja de esa sucursal, o apagaron su cuenta: la liga vieja no dice que tiene acceso', async () => {
    const baja = await aceptada('baja')
    await prisma.staffVenue.create({ data: { staffId: baja.p.id, venueId: otraVenueId, role: StaffRole.WAITER, active: true } })
    await prisma.staffVenue.updateMany({ where: { staffId: baja.p.id, venueId }, data: { active: false } })
    await expect(acceptInvitation(baja.token, { password: BUENA })).rejects.toMatchObject(NO_SIRVE)

    const apagada = await aceptada('apagada')
    await prisma.staff.update({ where: { id: apagada.p.id }, data: { active: false } })
    await expect(acceptInvitation(apagada.token, { password: BUENA })).rejects.toMatchObject(NO_SIRVE)
  })

  it('🔴 cancelada, o aceptada sin saber por quién (alta sólo para la terminal): 404 aunque traiga la contraseña buena', async () => {
    for (const status of ['REVOKED', 'ACCEPTED'] as const) {
      const p = await persona(`sin-${status.toLowerCase()}`)
      const { token } = await invitar(p.email, { status })
      await expect(acceptInvitation(token, { password: BUENA })).rejects.toMatchObject(NO_SIRVE)
    }
  })
})
