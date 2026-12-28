/**
 * hz:99e19f75:D13 — todas las entradas con contraseña cuentan los fallos en la misma cuenta, contra Postgres real.
 *
 * La regla: 5 fallos y se bloquea 60 minutos, venga por la puerta que venga y aunque los intentos lleguen todos a la vez.
 */
import bcrypt from 'bcryptjs'
import { StaffRole } from '@prisma/client'
import prisma from '../../../src/utils/prismaClient'
import { acceptInvitation } from '../../../src/services/invitation.service'
import { loginStaff } from '../../../src/services/dashboard/auth.service'
import { loginWithEmail } from '../../../src/services/mobile/auth.mobile.service'
import { authenticateForMcp } from '../../../src/mcp/oauth/credentials'
import { resetPassword } from '../../../src/services/superadmin/staff.superadmin.service'
import { logAction } from '../../../src/services/dashboard/activity-log.service'

const sufijo = `d13${Date.now()}`
const BUENA = 'LaBuena-1234'
const ids: { staff: string[] } = { staff: [] }
let orgId: string
let venueId: string
let invitador: string
let hash: string

async function persona(nombre: string, extra: Record<string, unknown> = {}) {
  const s = await prisma.staff.create({
    data: { email: `${nombre}-${sufijo}@test.mx`, firstName: nombre, lastName: 'Prueba', emailVerified: true, password: hash, ...extra },
  })
  ids.staff.push(s.id)
  return s
}
async function invitar(email: string, extra: Record<string, unknown> = {}) {
  const inv = await prisma.invitation.create({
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
  return inv.token
}
async function sucursal(nombre: string) {
  const v = await prisma.venue.create({
    data: {
      name: `Sucursal ${nombre} ${sufijo}`,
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
  return v.id
}
const cuenta = (id: string) =>
  prisma.staff.findUniqueOrThrow({ where: { id }, select: { failedLoginAttempts: true, lockedUntil: true, password: true } })
/** El código HTTP de un intento, o 200 si entró. */
const intento = (p: Promise<unknown>) => p.then(() => 200).catch(e => e.statusCode as number)

beforeAll(async () => {
  hash = await bcrypt.hash(BUENA, 4)
  const o = await prisma.organization.create({
    data: { name: `Org ${sufijo}`, email: `org-${sufijo}@test.mx`, phone: '5555555555', seatCapExempt: true },
  })
  orgId = o.id
  venueId = await sucursal('invita')
  invitador = (await persona('invitador')).id
})

afterAll(async () => {
  if (!orgId) return
  await prisma.session.deleteMany({ where: { staffId: { in: ids.staff } } })
  await prisma.invitation.deleteMany({ where: { organizationId: orgId } })
  await prisma.staffVenue.deleteMany({ where: { staffId: { in: ids.staff } } })
  await prisma.staffOrganization.deleteMany({ where: { staffId: { in: ids.staff } } })
  await prisma.staff.deleteMany({ where: { id: { in: ids.staff } } })
  await prisma.venue.deleteMany({ where: { organizationId: orgId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
  await prisma.$disconnect()
})

describe('aceptar una invitación con la contraseña equivocada', () => {
  it('🔴 cuenta cada fallo y al quinto bloquea: ni la contraseña buena entra, y el motivo sale en español', async () => {
    const victima = await persona('seguidos')
    const token = await invitar(victima.email)

    for (let i = 1; i <= 4; i++) {
      await expect(acceptInvitation(token, { password: `mala-${i}` })).rejects.toMatchObject({
        statusCode: 401,
        message: 'Contraseña incorrecta',
      })
      expect((await cuenta(victima.id)).failedLoginAttempts).toBe(i)
    }
    await expect(acceptInvitation(token, { password: 'mala-5' })).rejects.toMatchObject({ statusCode: 403 })

    const bloqueada = await cuenta(victima.id)
    const minutos = (bloqueada.lockedUntil!.getTime() - Date.now()) / 60_000
    expect(minutos).toBeGreaterThan(58)
    expect(minutos).toBeLessThan(61)

    await expect(acceptInvitation(token, { password: BUENA })).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/bloqueada.*60 minutos.*¿Olvidaste tu contraseña\?/),
    })
    expect((await prisma.invitation.findUniqueOrThrow({ where: { token } })).status).toBe('PENDING')
    expect(await prisma.staffVenue.count({ where: { staffId: victima.id } })).toBe(0)
  })

  it('🔴 es la misma cuenta por las dos puertas: 3 fallos al entrar y 2 en la liga bloquean las dos', async () => {
    const victima = await persona('dos-puertas')
    const token = await invitar(victima.email)

    for (let i = 0; i < 3; i++) expect(await intento(loginStaff({ email: victima.email, password: 'mala' } as any))).toBe(401)
    expect(await intento(acceptInvitation(token, { password: 'mala' }))).toBe(401)
    expect(await intento(acceptInvitation(token, { password: 'mala' }))).toBe(403)

    await expect(loginStaff({ email: victima.email, password: BUENA } as any)).rejects.toMatchObject({
      statusCode: 403,
      message: expect.stringMatching(/bloqueada/),
    })
  })

  it('🔴 veinte intentos a la vez, con otras tantas ligas: se cuentan hasta 5 y ninguno se pierde', async () => {
    const victima = await persona('rafaga')
    const tokens = await Promise.all(Array.from({ length: 20 }, () => invitar(victima.email)))

    const codigos = await Promise.all(tokens.map((t, i) => intento(acceptInvitation(t, { password: `mala-${i}` }))))

    expect(codigos.filter(c => c === 401)).toHaveLength(4)
    expect(codigos.filter(c => c === 403)).toHaveLength(16)
    const despues = await cuenta(victima.id)
    expect(despues.failedLoginAttempts).toBe(5)
    expect(despues.lockedUntil).not.toBeNull()
  })

  it('🔴 iniciar sesión: tres fallos a la vez cuentan tres, no uno', async () => {
    const victima = await persona('login-a-la-vez')
    await Promise.all(Array.from({ length: 3 }, () => intento(loginStaff({ email: victima.email, password: 'mala' } as any))))
    expect((await cuenta(victima.id)).failedLoginAttempts).toBe(3)
  })

  it('🔴 el POS y Claude/ChatGPT suman a la misma cuenta: un intento suyo en vuelo no borra los de la liga', async () => {
    const victima = await persona('en-vuelo')
    const tokens = await Promise.all(Array.from({ length: 3 }, () => invitar(victima.email)))
    await Promise.allSettled([
      loginWithEmail(victima.email, 'mala'),
      authenticateForMcp(victima.email, 'mala'),
      ...tokens.map(t => acceptInvitation(t, { password: 'mala' })),
    ])
    const despues = await cuenta(victima.id)
    expect(despues.failedLoginAttempts).toBe(5)
    expect(despues.lockedUntil).not.toBeNull()
  })

  it('🔴 veinte a la vez por el POS: sólo cuatro dicen «incorrectos» y los demás, bloqueada', async () => {
    const victima = await persona('rafaga-pos')
    const codigos = await Promise.all(Array.from({ length: 20 }, () => intento(loginWithEmail(victima.email, 'mala'))))
    expect(codigos.filter(c => c === 401)).toHaveLength(4)
    expect(codigos.filter(c => c === 403)).toHaveLength(16)
    expect(await intento(loginWithEmail(victima.email, BUENA))).toBe(403)
  })

  it('🔴 veinte a la vez por Claude/ChatGPT: igual, con sus propios textos', async () => {
    const victima = await persona('rafaga-mcp')
    const textos = await Promise.all(
      Array.from({ length: 20 }, () => authenticateForMcp(victima.email, 'mala').catch((e: Error) => e.message)),
    )
    expect(textos.filter(t => /incorrectos/.test(t))).toHaveLength(4)
    expect(textos.filter(t => /bloqueada/.test(t))).toHaveLength(16)
    await expect(authenticateForMcp(victima.email, BUENA)).rejects.toThrow(/bloqueada/)
  })

  it('el bloqueo queda en la bitácora de SU negocio, no en la del que invitó; los fallos sueltos no se anotan', async () => {
    const suyo = await sucursal('suya')
    const victima = await persona('bitacora', { failedLoginAttempts: 3 })
    await prisma.staffVenue.create({ data: { staffId: victima.id, venueId: suyo, role: StaffRole.WAITER, active: true } })
    const token = await invitar(victima.email)
    ;(logAction as jest.Mock).mockClear()

    expect(await intento(acceptInvitation(token, { password: 'mala' }))).toBe(401)
    expect(logAction).not.toHaveBeenCalled()
    expect(await intento(acceptInvitation(token, { password: 'mala' }))).toBe(403)
    expect(logAction).toHaveBeenCalledTimes(1)
    expect(logAction).toHaveBeenCalledWith(expect.objectContaining({ action: 'ACCOUNT_LOCKED', staffId: victima.id, venueId: suyo }))
  })
})

describe('lo que no debe cambiar', () => {
  it('acertar acepta la invitación y pone la cuenta en cero', async () => {
    const buena = await persona('acierta', { failedLoginAttempts: 4 })
    const r = await acceptInvitation(await invitar(buena.email), { password: BUENA })
    expect(r.user.id).toBe(buena.id)
    expect(await cuenta(buena.id)).toMatchObject({ failedLoginAttempts: 0, lockedUntil: null, password: hash })
  })

  it('entrar bien al POS y a Claude/ChatGPT también pone la cuenta en cero', async () => {
    for (const entrar of [loginWithEmail, authenticateForMcp]) {
      const p = await persona(`cero-${entrar.name}`.toLowerCase(), { failedLoginAttempts: 4 })
      await prisma.staffVenue.create({ data: { staffId: p.id, venueId, role: StaffRole.WAITER, active: true } })
      expect(await intento(entrar(p.email, BUENA))).toBe(200)
      expect(await cuenta(p.id)).toMatchObject({ failedLoginAttempts: 0, lockedUntil: null })
    }
  })

  it('bloqueada, soporte le pone otra contraseña y con ésa entra', async () => {
    const p = await persona('soporte', { failedLoginAttempts: 5, lockedUntil: new Date(Date.now() + 3_600_000) })
    await resetPassword(p.id, 'Otra-Nueva-5678')
    expect(await intento(acceptInvitation(await invitar(p.email), { password: 'Otra-Nueva-5678' }))).toBe(200)
  })

  it('un bloqueo que ya venció deja entrar', async () => {
    const vencido = await persona('vencido', { failedLoginAttempts: 5, lockedUntil: new Date(Date.now() - 1000) })
    expect(await intento(acceptInvitation(await invitar(vencido.email), { password: BUENA }))).toBe(200)
    expect((await cuenta(vencido.id)).lockedUntil).toBeNull()
  })

  it('una liga vencida, ya usada o inventada no cuenta fallos de nadie', async () => {
    const p = await persona('liga-mala')
    const vencida = await invitar(p.email, { expiresAt: new Date(Date.now() - 1000) })
    const usada = await invitar(p.email, { status: 'ACCEPTED' })
    expect(await intento(acceptInvitation(vencida, { password: 'mala' }))).toBe(410)
    expect(await intento(acceptInvitation(usada, { password: 'mala' }))).toBe(404)
    expect(await intento(acceptInvitation('no-existe', { password: 'mala' }))).toBe(404)
    expect((await cuenta(p.id)).failedLoginAttempts).toBe(0)
  })

  it('varias entradas buenas a la vez entran todas', async () => {
    const p = await persona('varias-buenas')
    await prisma.staffVenue.create({ data: { staffId: p.id, venueId, role: StaffRole.WAITER, active: true } })
    await prisma.staffOrganization.create({
      data: { staffId: p.id, organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true },
    })
    const codigos = await Promise.all(Array.from({ length: 8 }, () => intento(loginStaff({ email: p.email, password: BUENA } as any))))
    expect(codigos).toEqual(Array(8).fill(200))
  })
})
