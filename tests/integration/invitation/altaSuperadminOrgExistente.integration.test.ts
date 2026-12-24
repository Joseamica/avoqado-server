/**
 * hz:99e19f75:D9, contra Postgres REAL: la dueña dejó su alta a medias, el equipo le creó la sucursal desde SUPERADMIN con «Org
 * existente», ella aceptó la invitación y el panel la mandaba al asistente de alta en vez de a su sucursal.
 *
 * Lo que decide es `onboardingCompleted` de `/auth/status`. La marca de la organización NO se escribe: con ella se dejan de recuperar
 * las altas ya pagadas y se apaga la barrera del cobro en curso, y eso también se prueba aquí.
 */
import { randomUUID } from 'crypto'
import { hashSync } from 'bcryptjs'
import { decode } from 'jsonwebtoken'
import type { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { generateAccessToken } from '@/jwt.service'
import emailService from '@/services/email.service'
import { AltasAMedioPagoJob } from '@/jobs/altas-a-medio-pago.job'
import { acceptInvitation } from '@/services/invitation.service'
import { barreraDeCobrosEnCurso } from '@/services/access/autorizarObligacionNueva'
import { ensureVenueForOnboarding } from '@/services/onboarding/ensureVenue.service'
import { createVenueWizard } from '@/controllers/superadmin/onboarding.controller'
import { getAuthStatus } from '@/controllers/dashboard/auth.dashboard.controller'
import { asegurarBaseDePrueba } from '../commission/_mundoComisiones'

const tag = `d9alta${randomUUID().slice(0, 8)}`
const CONTRASENA = 'Contrasena-9281'
const correo = (n: string) => `${tag}-${n}@example.test`
const orgs: string[] = []
let superadmin = ''

beforeAll(async () => {
  asegurarBaseDePrueba()
  jest.spyOn(emailService, 'sendTeamInvitation').mockResolvedValue(true as never)
  superadmin = (await prisma.staff.create({ data: { email: correo('soporte'), firstName: 'Soporte', lastName: 'QA' } })).id
})
afterAll(async () => {
  jest.restoreAllMocks()
  const venues = (await prisma.venue.findMany({ where: { organizationId: { in: orgs } }, select: { id: true } })).map(v => v.id)
  if (venues.length) {
    await prisma.invitation.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.activityLog.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  }
  if (orgs.length) {
    await prisma.staffOrganization.deleteMany({ where: { organizationId: { in: orgs } } })
    await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  }
  await prisma.staff.deleteMany({ where: { email: { startsWith: tag } } })
  await prisma.$disconnect()
})

/** Una dueña que se registró sola. Con `sucursalPropia`, el asistente ya le creó la suya (por el camino real del alta). */
async function altaPropia(
  nombre: string,
  { sucursalPropia = false, terminada = null as Date | null, progreso = {} as Record<string, unknown> } = {},
) {
  const email = correo(nombre)
  const org = await prisma.organization.create({
    data: { name: `${tag} ${nombre}`, email, phone: '5512345678', onboardingCompletedAt: terminada },
  })
  orgs.push(org.id)
  const staff = await prisma.staff.create({
    data: { email, firstName: 'Duena', lastName: 'QA', emailVerified: true, password: hashSync(CONTRASENA, 4) },
  })
  await prisma.staffOrganization.create({ data: { staffId: staff.id, organizationId: org.id, role: 'OWNER', isPrimary: true } })
  await prisma.onboardingProgress.create({
    data: {
      organizationId: org.id,
      wizardVersion: 2,
      completedSteps: [2],
      v2SetupData: sucursalPropia ? { step2: { businessName: `${tag} ${nombre} propia` } } : {},
      ...progreso,
    },
  })
  const propia = sucursalPropia ? await ensureVenueForOnboarding(org.id, staff.id) : null
  return { orgId: org.id, staffId: staff.id, email, propia }
}

/** El equipo, desde SUPERADMIN. */
async function sucursalDelEquipo(nombre: string, organization: Record<string, unknown>, duena?: string, role: StaffRole = 'OWNER') {
  const res: any = { status: jest.fn().mockReturnThis(), json: jest.fn() }
  const next = jest.fn()
  const body = {
    organization,
    venue: { name: `${tag} ${nombre} equipo`, venueType: 'SALON' },
    ...(duena ? { team: { owner: { email: duena, firstName: 'Duena', lastName: 'QA', role } } } : {}),
  }
  await createVenueWizard({ body, authContext: { userId: superadmin } } as any, res, next)
  expect(next).not.toHaveBeenCalled()
  const r = res.json.mock.calls[0][0]
  if (!orgs.includes(r.organizationId)) orgs.push(r.organizationId)
  const invitacion = await prisma.invitation.findFirst({ where: { venueId: r.venueId } })
  return { orgId: r.organizationId as string, venueId: r.venueId as string, token: invitacion?.token ?? '' }
}
const aceptar = (token: string) => acceptInvitation(token, { firstName: 'Duena', lastName: 'QA', password: CONTRASENA } as any)

async function sesionDelPanel(staffId: string, orgId: string, sucursal = 'pending') {
  const res: any = { json: jest.fn(), cookie: jest.fn(), clearCookie: jest.fn(), setHeader: jest.fn() }
  res.status = jest.fn().mockReturnValue(res)
  await getAuthStatus({ cookies: { accessToken: generateAccessToken(staffId, orgId, sucursal, 'OWNER') } } as any, res)
  const { authenticated, user } = res.json.mock.calls[0][0]
  expect(authenticated).toBe(true)
  const cookie = res.cookie.mock.calls.find((c: unknown[]) => c[0] === 'accessToken')?.[1]
  return {
    ...(user as { onboardingCompleted: boolean; wizardVersion: number | null; venues: { id: string; status: string }[] }),
    /** La sucursal de la sesión nueva que recibió, o null si se quedó con la que traía. */
    sucursalNueva: cookie ? (decode(cookie) as { venueId: string }).venueId : null,
  }
}
/** Todo lo que leen los barridos, la barrera y los correos del alta. */
const marcas = (orgId: string) =>
  prisma.organization.findUniqueOrThrow({
    where: { id: orgId },
    select: { onboardingCompletedAt: true, onboardingProgress: true },
  })

describe('la dueña con su alta a medias acepta la sucursal que le creó el equipo', () => {
  it.each([
    ['sin sucursal propia', false],
    ['con la sucursal provisional de su alta', true],
  ])('🔴 %s: antes de aceptar sigue en su alta; al aceptar entra a su panel', async (_caso, sucursalPropia) => {
    const duena = await altaPropia(sucursalPropia ? 'con' : 'sin', { sucursalPropia })
    const antes = await marcas(duena.orgId)
    const equipo = await sucursalDelEquipo(sucursalPropia ? 'con' : 'sin', { mode: 'existing', id: duena.orgId }, duena.email)

    expect(await sesionDelPanel(duena.staffId, duena.orgId)).toMatchObject({ onboardingCompleted: false, wizardVersion: 2 })

    await aceptar(equipo.token)
    const user = await sesionDelPanel(duena.staffId, duena.orgId)
    // Las dos siguen en ONBOARDING: si `onboardingCompleted` sale en falso, el panel la manda a `/setup`.
    expect(user.venues.map(v => v.status)).toEqual(sucursalPropia ? ['ONBOARDING', 'ONBOARDING'] : ['ONBOARDING'])
    expect(user.venues.map(v => v.id)).toContain(equipo.venueId)
    expect(user.onboardingCompleted).toBe(true)
    // La sesión nueva es la de la sucursal del equipo, no la de la provisional.
    expect(user.sucursalNueva).toBe(equipo.venueId)

    expect(await marcas(duena.orgId)).toEqual(antes)
  })

  it('🔴 con la sesión de su alta abierta (sin sucursal), recibe la de la sucursal del equipo; ni antes de aceptar ni si ya traía una', async () => {
    const duena = await altaPropia('sesion')
    const equipo = await sucursalDelEquipo('sesion', { mode: 'existing', id: duena.orgId }, duena.email)
    expect((await sesionDelPanel(duena.staffId, duena.orgId)).sucursalNueva).toBeNull()

    await aceptar(equipo.token)
    // Sin esto entraba a su panel con una sesión sin sucursal: el asistente y Google Calendar le fallaban hasta 24 h.
    expect((await sesionDelPanel(duena.staffId, duena.orgId)).sucursalNueva).toBe(equipo.venueId)
    expect((await sesionDelPanel(duena.staffId, duena.orgId, equipo.venueId)).sucursalNueva).toBeNull()

    await prisma.staffVenue.updateMany({ where: { staffId: duena.staffId, venueId: equipo.venueId }, data: { active: false } })
    expect((await sesionDelPanel(duena.staffId, duena.orgId)).sucursalNueva).toBeNull()
  })

  it('si la quitan de esa sucursal, vuelve a su alta', async () => {
    const duena = await altaPropia('quitada', { sucursalPropia: true })
    const equipo = await sucursalDelEquipo('quitada', { mode: 'existing', id: duena.orgId }, duena.email)
    await aceptar(equipo.token)
    await prisma.staffVenue.updateMany({ where: { staffId: duena.staffId, venueId: equipo.venueId }, data: { active: false } })
    expect((await sesionDelPanel(duena.staffId, duena.orgId)).onboardingCompleted).toBe(false)
  })
})

describe('💰 el alta que está pagando o ya pagó se sigue recuperando', () => {
  it('con el cobro en vuelo, la barrera sigue frenando otra compra en la sucursal del equipo', async () => {
    const duena = await altaPropia('cobrando', {
      sucursalPropia: true,
      progreso: { planActivationStatus: 'IN_PROGRESS', planActivationLeaseUntil: new Date(Date.now() + 10 * 60_000) },
    })
    const equipo = await sucursalDelEquipo('cobrando', { mode: 'existing', id: duena.orgId }, duena.email)
    await aceptar(equipo.token)
    expect((await sesionDelPanel(duena.staffId, duena.orgId)).onboardingCompleted).toBe(true)

    for (const venueId of [equipo.venueId, duena.propia!.id]) {
      const { rechazo } = await prisma.$transaction(tx => barreraDeCobrosEnCurso(tx, venueId, false))
      expect(rechazo).toMatchObject({ statusCode: 409, code: 'ONBOARDING_BILLING_IN_PROGRESS' })
    }
  })

  it.each([
    ['sin cerrar', 'pagada', null],
    ['cerrada a medias (falta la marca de la organización)', 'mitad', new Date('2026-12-01T12:00:00.000Z')],
  ])('con el plan ya cobrado y el alta %s, el barrido la sigue tomando', async (_caso, nombre, completedAt) => {
    const duena = await altaPropia(nombre, { sucursalPropia: true, progreso: { planActivationStatus: 'ACTIVE', completedAt } })
    const equipo = await sucursalDelEquipo(nombre, { mode: 'existing', id: duena.orgId }, duena.email)
    await aceptar(equipo.token)
    expect((await sesionDelPanel(duena.staffId, duena.orgId)).onboardingCompleted).toBe(true)
    await prisma.onboardingProgress.update({
      where: { organizationId: duena.orgId },
      data: { updatedAt: new Date(Date.now() - 60 * 60_000) },
    })

    const terminar = jest.fn().mockResolvedValue({ estado: 'NADA' })
    const nada = jest.fn().mockResolvedValue('NADA')
    const job = new AltasAMedioPagoJob({
      cron: { start: jest.fn(), stop: jest.fn() },
      resolver: nada,
      terminar,
      terminarConCompra: nada as never,
    })
    // Va por lotes con cursor: se le dan vueltas por si otra suite dejó altas en esta base.
    for (let i = 0; i < 40 && !terminar.mock.calls.some(([id]) => id === duena.orgId); i++) await job.runNow()
    expect(terminar).toHaveBeenCalledWith(duena.orgId)
  })
})

describe('lo que no cambia', () => {
  it('una organización ya terminada conserva su fecha original', async () => {
    const terminada = new Date('2026-03-01T10:00:00.000Z')
    const duena = await altaPropia('lista', { terminada })
    const equipo = await sucursalDelEquipo('lista', { mode: 'existing', id: duena.orgId }, duena.email)
    await aceptar(equipo.token)
    expect((await marcas(duena.orgId)).onboardingCompletedAt).toEqual(terminada)
    expect((await sesionDelPanel(duena.staffId, duena.orgId)).onboardingCompleted).toBe(true)
  })

  it('sin dueña capturada: nadie aceptó nada y ella sigue en su alta', async () => {
    const duena = await altaPropia('sola', { sucursalPropia: true })
    await sucursalDelEquipo('sola', { mode: 'existing', id: duena.orgId })
    expect((await marcas(duena.orgId)).onboardingCompletedAt).toBeNull()
    expect(await sesionDelPanel(duena.staffId, duena.orgId)).toMatchObject({ onboardingCompleted: false, wizardVersion: 2 })
  })

  it('organización nueva: nace terminada y su dueña entra a su panel', async () => {
    const nueva = { mode: 'new', name: `${tag} nueva`, email: correo('nueva-org'), phone: '5512345678' }
    const equipo = await sucursalDelEquipo('nueva', nueva, correo('nueva'))
    expect((await marcas(equipo.orgId)).onboardingCompletedAt).toBeInstanceOf(Date)
    await aceptar(equipo.token)
    const { id } = await prisma.staff.findUniqueOrThrow({ where: { email: correo('nueva') }, select: { id: true } })
    expect((await sesionDelPanel(id, equipo.orgId)).onboardingCompleted).toBe(true)
  })

  it('invitada como gerente y no como dueña: su alta sigue pendiente, igual que hoy', async () => {
    const duena = await altaPropia('gerente', { sucursalPropia: true })
    const equipo = await sucursalDelEquipo('gerente', { mode: 'existing', id: duena.orgId }, duena.email, 'MANAGER')
    await aceptar(equipo.token)
    expect((await sesionDelPanel(duena.staffId, duena.orgId)).onboardingCompleted).toBe(false)
  })
})
