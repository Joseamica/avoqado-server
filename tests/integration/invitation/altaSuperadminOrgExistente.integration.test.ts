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
import request from 'supertest'
import { OAuth2Client } from 'google-auth-library'
import type { StaffRole, VenueStatus } from '@prisma/client'
import app from '@/app'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { generateAccessToken, generateImpersonationAccessToken } from '@/jwt.service'
import { olvidarCorteEnCache } from '@/utils/passwordChangeGuard'
import * as authService from '@/services/dashboard/auth.service'
import { loginWithGoogle } from '@/services/dashboard/googleOAuth.service'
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

type Usuario = { onboardingCompleted: boolean; wizardVersion: number | null; venues: { id: string; status: string }[] }
const sucursalDe = (token: string) => (decode(token) as { venueId: string }).venueId

/** Lo que contesta `/auth/status` a quien trae ESTE token. */
async function estadoCon(accessToken: string) {
  const res: any = { json: jest.fn(), cookie: jest.fn(), clearCookie: jest.fn(), setHeader: jest.fn() }
  res.status = jest.fn().mockReturnValue(res)
  await getAuthStatus({ cookies: { accessToken } } as any, res)
  const cookie = res.cookie.mock.calls.find((c: unknown[]) => c[0] === 'accessToken')?.[1]
  return {
    ...(res.json.mock.calls[0][0] as { authenticated: boolean; user: Usuario | null }),
    /** La sucursal de la sesión nueva que recibió, o null si se quedó con la que traía. */
    sucursalNueva: cookie ? sucursalDe(cookie) : null,
    tokenNuevo: cookie as string | undefined,
  }
}
async function sesionDelPanel(staffId: string, orgId: string, sucursal = 'pending') {
  const { authenticated, user, sucursalNueva, tokenNuevo } = await estadoCon(generateAccessToken(staffId, orgId, sucursal, 'OWNER'))
  expect(authenticated).toBe(true)
  return { ...(user as Usuario), sucursalNueva, tokenNuevo }
}
/** Entra con su contraseña, por el camino real: la sesión que le dan es la que se revisa después. */
const entrar = async (email: string) => (await authService.loginStaff({ email, password: CONTRASENA } as any)).accessToken
const orgNueva = (n: string) => ({ mode: 'new', name: `${tag} ${n}`, email: correo(`${n}-org`), phone: '5512345678' })
/** Entra con Google, que contesta que la persona es la de este correo. */
async function entrarConGoogle(email: string) {
  process.env.GOOGLE_CLIENT_ID = 'cliente-del-panel'
  const payload = { sub: `g-${email}`, email, name: 'Persona Google', given_name: 'Persona', family_name: 'Google', email_verified: true }
  jest.spyOn(OAuth2Client.prototype, 'verifyIdToken').mockResolvedValue({ getPayload: () => payload } as never)
  return loginWithGoogle('id-token', false)
}
/** Una cuenta que ya existe, sin ningún negocio ni sucursal. */
async function cuentaSola(nombre: string) {
  const email = correo(nombre)
  const { id } = await prisma.staff.create({
    data: { email, firstName: 'Persona', lastName: 'QA', emailVerified: true, password: hashSync(CONTRASENA, 4) },
  })
  return { staffId: id, email }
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

  // En su propio negocio manda como dueña aunque la ficha diga gerente (hz:0817eb11:D2). Con `onboardingCompleted` en falso, el panel la
  // mandaría al asistente: la sucursal del equipo ya le sale como OWNER (`soloTieneSuAltaAMedias`). Antes entraba por su ficha de gerente.
  it('invitada como gerente a su propio negocio: entra a su panel, y la marca de la organización tampoco se toca', async () => {
    const duena = await altaPropia('gerente', { sucursalPropia: true })
    const equipo = await sucursalDelEquipo('gerente', { mode: 'existing', id: duena.orgId }, duena.email, 'MANAGER')
    await aceptar(equipo.token)
    expect(await sesionDelPanel(duena.staffId, duena.orgId)).toMatchObject({ onboardingCompleted: true, sucursalNueva: equipo.venueId })
    expect((await marcas(duena.orgId)).onboardingCompletedAt).toBeNull()
  })
})

describe('hz:99e19f75:D22 · quien acepta con una sesión SIN sucursal recibe la de la sucursal que aceptó', () => {
  it.each([
    ['como gerente de un negocio que ya opera', 'a-gerente', 'MANAGER', 'ACTIVE'],
    ['como dueña de otro negocio recién creado', 'a-duena', 'OWNER', 'ONBOARDING'],
  ] as const)('🔴 a) con su propia alta a medias y sin sucursal propia, acepta %s', async (_caso, nombre, role, status) => {
    const duena = await altaPropia(nombre)
    const otro = await sucursalDelEquipo(nombre, orgNueva(nombre), duena.email, role)
    await prisma.venue.update({ where: { id: otro.venueId }, data: { status } })

    const token = await entrar(duena.email)
    expect(sucursalDe(token)).toBe('pending')
    expect((await estadoCon(token)).sucursalNueva).toBeNull()

    await aceptar(otro.token)
    const antes = await marcas(duena.orgId)
    const despues = await estadoCon(token)
    expect(despues.sucursalNueva).toBe(otro.venueId)
    // Su propia alta no se dio por terminada ni se tocó: sigue ahí para cuando quiera acabarla.
    expect(despues.user?.onboardingCompleted).toBe(false)
    expect(await marcas(duena.orgId)).toEqual(antes)
  })

  it('🔴 b) sin sucursales, entra primero con su cuenta y acepta en una organización creada desde SUPERADMIN', async () => {
    const persona = await cuentaSola('b-correo')
    const equipo = await sucursalDelEquipo('b-correo', orgNueva('b-correo'), persona.email)

    const token = await entrar(persona.email)
    expect(sucursalDe(token)).toBe('pending-invitation')
    expect((await estadoCon(token)).sucursalNueva).toBeNull()

    await aceptar(equipo.token)
    const despues = await estadoCon(token)
    expect(despues.sucursalNueva).toBe(equipo.venueId)
    expect(despues.user?.onboardingCompleted).toBe(true)
  })

  it('🔴 b) la cuenta NUEVA de Google con PIN obligatorio: entra sin sucursal, pone su PIN y acepta', async () => {
    const email = correo('b-google')
    const equipo = await sucursalDelEquipo('b-google', orgNueva('b-google'), email)
    await prisma.invitation.update({ where: { token: equipo.token }, data: { requirePin: true } })
    // La invitación deja una cuenta provisional, y con ella Google pide el formulario; la cuenta NUEVA es la de quien no tiene ninguna.
    await prisma.staff.delete({ where: { email } })

    const { accessToken, staff } = await entrarConGoogle(email)
    expect(sucursalDe(accessToken)).toBe('pending-invitation')
    expect((await estadoCon(accessToken)).sucursalNueva).toBeNull()

    await acceptInvitation(
      equipo.token,
      { firstName: 'Persona', lastName: 'Google', pin: '4827' } as any,
      { sesionStaffId: staff.id } as any,
    )
    expect((await estadoCon(accessToken)).sucursalNueva).toBe(equipo.venueId)
  })
})

describe('hz:99e19f75:D22 · cuál sucursal y a quién no', () => {
  const sesiones = (staffId: string) => prisma.session.count({ where: { staffId } })
  const asignar = (staffId: string, venueId: string, role: StaffRole, extra = {}) =>
    prisma.staffVenue.create({ data: { staffId, venueId, role, ...extra } })
  const ponerEstado = (venueId: string, status: VenueStatus) => prisma.venue.update({ where: { id: venueId }, data: { status } })

  it('🔴 una sucursal CERRADA no se elige ni deja un error en el registro: ni la aceptada ni la de un alta terminada', async () => {
    const errores = jest.spyOn(logger, 'error')
    // La que creó el equipo, en su propia organización (el camino de D9).
    const duena = await altaPropia('cerrada')
    const equipo = await sucursalDelEquipo('cerrada', { mode: 'existing', id: duena.orgId }, duena.email)
    await aceptar(equipo.token)
    await ponerEstado(equipo.venueId, 'CLOSED')
    errores.mockClear()
    expect(await sesionDelPanel(duena.staffId, duena.orgId)).toMatchObject({ sucursalNueva: null, onboardingCompleted: true })
    // La de su alta ya terminada (el camino de H0).
    const lista = await altaPropia('cerrada-h0', { sucursalPropia: true, terminada: new Date(), progreso: { completedAt: new Date() } })
    await ponerEstado(lista.propia!.id, 'CLOSED')
    expect((await sesionDelPanel(lista.staffId, lista.orgId)).sucursalNueva).toBeNull()
    expect(errores).not.toHaveBeenCalled()
    errores.mockRestore()

    // Con otra abierta, entra a la abierta aunque la cerrada sea la más nueva.
    const otra = await sucursalDelEquipo('cerrada-otra', orgNueva('cerrada-otra'))
    await asignar(duena.staffId, otra.venueId, 'MANAGER', { startDate: new Date('2026-01-01T12:00:00.000Z') })
    expect((await sesionDelPanel(duena.staffId, duena.orgId)).sucursalNueva).toBe(otra.venueId)
  })

  it.each([
    ['terminada', 'h0', new Date(), new Date()],
    ['cerrada a medias (falta la marca de la organización)', 'h0-mitad', new Date(), null],
  ])(
    'su propia alta, %s: en cuanto su sucursal deja de ser la provisional, es la suya (H0)',
    async (_caso, nombre, completedAt, terminada) => {
      const duena = await altaPropia(nombre, { sucursalPropia: true, terminada, progreso: { completedAt } })
      expect((await sesionDelPanel(duena.staffId, duena.orgId)).sucursalNueva).toBeNull()
      await ponerEstado(duena.propia!.id, 'ACTIVE')
      expect(await sesionDelPanel(duena.staffId, duena.orgId)).toMatchObject({
        sucursalNueva: duena.propia!.id,
        onboardingCompleted: terminada !== null,
      })
    },
  )

  it('con varias, la última que aceptó; y la misma si pregunta otra vez con la misma sesión', async () => {
    const persona = await cuentaSola('varias')
    const una = await sucursalDelEquipo('varias-1', orgNueva('varias-1'), persona.email)
    const dos = await sucursalDelEquipo('varias-2', orgNueva('varias-2'), persona.email, 'MANAGER')
    const token = await entrar(persona.email)
    // Acepta primero la más NUEVA: manda cuándo aceptó, no cuándo nació la sucursal.
    await aceptar(dos.token)
    await aceptar(una.token)
    expect((await estadoCon(token)).sucursalNueva).toBe(una.venueId)
    expect((await estadoCon(token)).sucursalNueva).toBe(una.venueId)
  })

  it('una suspendida sólo si no hay otra, y sólo para su dueña (igual que al entrar)', async () => {
    const persona = await cuentaSola('suspendida')
    const [vieja, nueva] = [await sucursalDelEquipo('susp-1', orgNueva('susp-1')), await sucursalDelEquipo('susp-2', orgNueva('susp-2'))]
    await asignar(persona.staffId, vieja.venueId, 'WAITER', { startDate: new Date('2026-01-01T12:00:00.000Z') })
    const { id } = await asignar(persona.staffId, nueva.venueId, 'OWNER')
    await ponerEstado(nueva.venueId, 'SUSPENDED')
    const sucursal = async () => (await sesionDelPanel(persona.staffId, nueva.orgId, 'pending-invitation')).sucursalNueva
    expect(await sucursal()).toBe(vieja.venueId)
    await prisma.staffVenue.updateMany({ where: { staffId: persona.staffId, venueId: vieja.venueId }, data: { active: false } })
    expect(await sucursal()).toBe(nueva.venueId)
    await prisma.staffVenue.update({ where: { id }, data: { role: 'MANAGER' } })
    const errores = jest.spyOn(logger, 'error')
    expect(await sucursal()).toBeNull()
    expect(errores).not.toHaveBeenCalled()
    errores.mockRestore()
  })

  it('quien sólo tiene la provisional de su propia alta sigue en su alta, sin sesión nueva', async () => {
    const duena = await altaPropia('provisional', { sucursalPropia: true })
    expect(await sesionDelPanel(duena.staffId, duena.orgId)).toMatchObject({
      onboardingCompleted: false,
      wizardVersion: 2,
      sucursalNueva: null,
    })
    expect(await sesiones(duena.staffId)).toBe(0)
  })

  it('con la provisional de su alta y otro negocio aceptado, la sesión va al otro negocio y su alta sigue pendiente', async () => {
    const duena = await altaPropia('dos', { sucursalPropia: true })
    const otro = await sucursalDelEquipo('dos', orgNueva('dos'), duena.email, 'MANAGER')
    await aceptar(otro.token)
    const user = await sesionDelPanel(duena.staffId, duena.orgId)
    expect(user).toMatchObject({ onboardingCompleted: false, sucursalNueva: otro.venueId })

    // Con la sesión ya en el otro negocio, su asistente sigue leyendo y guardando SU alta, no la del otro.
    const cookie = `accessToken=${user.tokenNuevo}`
    const suAlta = await request(app).get(`/api/v1/onboarding/organizations/${duena.orgId}/progress`).set('Cookie', cookie)
    expect(suAlta.status).toBe(200)
    const paso = await request(app)
      .put(`/api/v1/onboarding/organizations/${duena.orgId}/v2/step/2`)
      .set('Cookie', cookie)
      .send({ businessName: `${tag} con otro nombre` })
    expect(paso.status).toBe(200)
    expect((await marcas(duena.orgId)).onboardingProgress?.v2SetupData).toMatchObject({ step2: { businessName: `${tag} con otro nombre` } })
  })

  it('quien ya trae una sucursal en su sesión no se mueve, aunque después acepte otra', async () => {
    const persona = await cuentaSola('ya-trae')
    const una = await sucursalDelEquipo('ya-trae-1', orgNueva('ya-trae-1'), persona.email)
    await aceptar(una.token)
    const token = await entrar(persona.email)
    expect(sucursalDe(token)).toBe(una.venueId)
    const dos = await sucursalDelEquipo('ya-trae-2', orgNueva('ya-trae-2'), persona.email)
    await aceptar(dos.token)
    expect((await estadoCon(token)).sucursalNueva).toBeNull()
  })

  it('dada de baja: ni de la sucursal ni de la cuenta recibe sesión', async () => {
    const persona = await cuentaSola('baja')
    const equipo = await sucursalDelEquipo('baja', orgNueva('baja'), persona.email)
    const token = await entrar(persona.email)
    await aceptar(equipo.token)
    const errores = jest.spyOn(logger, 'error')
    await prisma.staff.update({ where: { id: persona.staffId }, data: { active: false } })
    expect(await estadoCon(token)).toMatchObject({ authenticated: false, sucursalNueva: null })
    await prisma.staff.update({ where: { id: persona.staffId }, data: { active: true } })
    await prisma.staffVenue.updateMany({ where: { staffId: persona.staffId }, data: { active: false } })
    expect((await estadoCon(token)).sucursalNueva).toBeNull()
    expect(await sesiones(persona.staffId)).toBe(0)
    expect(errores).not.toHaveBeenCalled()
    errores.mockRestore()
  })

  it('una sesión revocada no revive', async () => {
    const persona = await cuentaSola('revocada')
    const equipo = await sucursalDelEquipo('revocada', orgNueva('revocada'), persona.email)
    const token = await entrar(persona.email)
    await aceptar(equipo.token)
    // 5 s adelante: el token se compara por segundos enteros y aquí todo pasa en el mismo.
    await prisma.staff.update({ where: { id: persona.staffId }, data: { sessionsRevokedAt: new Date(Date.now() + 5_000) } })
    olvidarCorteEnCache(persona.staffId)
    expect(await estadoCon(token)).toMatchObject({ authenticated: false, user: null, sucursalNueva: null })
    expect(await sesiones(persona.staffId)).toBe(0)
  })

  it('«Ver como» no se renueva', async () => {
    const persona = await cuentaSola('ver-como')
    const equipo = await sucursalDelEquipo('ver-como', orgNueva('ver-como'), persona.email)
    await aceptar(equipo.token)
    await asignar(superadmin, equipo.venueId, 'SUPERADMIN')
    const act = {
      sub: superadmin,
      role: 'SUPERADMIN',
      mode: 'user',
      expiresAt: Math.floor(Date.now() / 1000) + 600,
      extensionsUsed: 0,
    } as const
    const token = generateImpersonationAccessToken(persona.staffId, equipo.orgId, 'pending', 'OWNER', act)
    expect(await estadoCon(token)).toMatchObject({ authenticated: true, sucursalNueva: null })
    expect(await sesiones(persona.staffId)).toBe(0)
  })

  it('si la renovación falla, contesta exactamente lo mismo que sin ella', async () => {
    const persona = await cuentaSola('falla')
    const equipo = await sucursalDelEquipo('falla', orgNueva('falla'), persona.email)
    const token = await entrar(persona.email)
    await aceptar(equipo.token)
    const falla = jest.spyOn(authService, 'switchVenueForStaff').mockRejectedValue(new Error('base caída'))
    const conFalla = await estadoCon(token)
    expect(falla).toHaveBeenCalledWith(persona.staffId, expect.any(String), equipo.venueId)
    falla.mockRestore()
    // La misma persona con una sesión que ya trae sucursal: ahí no hay renovación.
    expect(conFalla).toEqual(await estadoCon(generateAccessToken(persona.staffId, equipo.orgId, equipo.venueId, 'OWNER')))
    expect(conFalla).toMatchObject({ authenticated: true, sucursalNueva: null })
  })
})
