// hz:f5c19a81:D1 · Pasar un negocio a otra organización se lleva sus invitaciones pendientes: las normales pasan a la nueva y las que
// darían poder sobre ella (Propietario y «a todas las sucursales») se cancelan. Y nadie queda con acceso a un negocio de una
// organización a la que no pertenece, tampoco si el traslado cae a media aceptación. Con el controlador y las dos puertas REALES
// (formulario y primera entrada con Google); los cruces se comprueban en `pg_stat_activity`, no se suponen por tiempos.
import { OrgRole, StaffRole } from '@prisma/client'
import type { Request, Response } from 'express'
import logger from '@/config/logger'
import { transferVenue } from '@/controllers/dashboard/venues.superadmin.controller'
import { lockSeatCap } from '@/services/access/seatCap.service'
import { loginWithGoogle } from '@/services/dashboard/googleOAuth.service'
import { inviteTeamMember } from '@/services/dashboard/team.dashboard.service'
import { acceptInvitation } from '@/services/invitation.service'
import { esDuenoDeLaOrganizacion } from '@/services/staffOrganization.service'
import prisma from '@/utils/prismaClient'
import { isDeadlockError } from '@/utils/serializableRetry'
import { aparcarLaSiguienteTransaccion, aTiempo, enEspera, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

// El arnés de integración apaga `logAction`; aquí se lee la bitácora de verdad.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendTeamInvitation: jest.fn().mockResolvedValue(true), sendEmail: jest.fn().mockResolvedValue(true) },
}))

let mockCorreoDeGoogle = ''
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({
    verifyIdToken: jest.fn().mockImplementation(async () => ({
      getPayload: () => ({
        sub: `g-${mockCorreoDeGoogle}`,
        email: mockCorreoDeGoogle,
        name: 'Persona Invitada',
        given_name: 'Persona',
        family_name: 'Invitada',
        email_verified: true,
      }),
    })),
  })),
}))
process.env.GOOGLE_CLIENT_ID = 'cliente-del-panel'
jest.setTimeout(60_000)

const marca = `traslado${Date.now()}${process.pid}`
const orgs: string[] = []
const venues: string[] = []
let n = 0
const correo = () => `${marca}-${++n}@example.test`

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  const gente = (
    await prisma.staff.findMany({ where: { OR: [{ email: { startsWith: marca } }, { lastName: marca }] }, select: { id: true }, take: 200 })
  ).map(s => s.id)
  await prisma.activityLog.deleteMany({ where: { OR: [{ venueId: { in: venues } }, { staffId: { in: gente } }] } })
  await prisma.invitation.deleteMany({ where: { organizationId: { in: orgs } } })
  await prisma.session.deleteMany({ where: { staffId: { in: gente } } })
  await prisma.staffVenue.deleteMany({ where: { venueId: { in: venues } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: { in: orgs } } })
  await prisma.venue.deleteMany({ where: { id: { in: venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  await prisma.staff.deleteMany({ where: { id: { in: gente } } })
  await prisma.$disconnect()
})

async function organizacion() {
  const id = `${marca}-${++n}`
  const { id: organizationId } = await prisma.organization.create({ data: { name: id, email: `${id}@org.test`, phone: '5550000000' } })
  orgs.push(organizationId)
  return organizationId
}

async function sucursal(organizationId: string) {
  const id = `${marca}-${++n}`
  const venue = await prisma.venue.create({ data: { organizationId, name: id, slug: id, status: 'ACTIVE', seatCapExempt: true } })
  venues.push(venue.id)
  return venue.id
}

/** A con dos sucursales (la que invita y otra) y su dueña; B, a donde se mueve una de ellas. */
async function escenario() {
  const A = await organizacion()
  const B = await organizacion()
  const principal = await sucursal(A)
  const secundaria = await sucursal(A)
  const duena = (await prisma.staff.create({ data: { email: correo(), firstName: 'P', lastName: 'X', active: true, emailVerified: true } }))
    .id
  await prisma.staffOrganization.create({ data: { staffId: duena, organizationId: A, role: OrgRole.OWNER, isPrimary: true } })
  await prisma.staffVenue.create({ data: { staffId: duena, venueId: principal, role: StaffRole.OWNER } })
  const invitar = (
    o: { role?: StaffRole; aTodas?: boolean; venueId?: string; vencida?: boolean; status?: 'ACCEPTED'; email?: string } = {},
  ) =>
    prisma.invitation.create({
      data: {
        email: o.email ?? correo(),
        role: o.role ?? StaffRole.WAITER,
        organizationId: A,
        venueId: o.venueId ?? principal,
        invitedById: duena,
        permissions: o.aTodas ? { inviteToAllVenues: true } : undefined,
        status: o.status,
        expiresAt: new Date(Date.now() + (o.vencida ? -1 : 1) * 86_400_000),
      },
    })
  return { A, B, principal, secundaria, duena, invitar }
}

type Invitada = { token: string; email: string }
const PUERTAS: Record<string, (inv: Invitada) => Promise<unknown>> = {
  formulario: inv => acceptInvitation(inv.token, { firstName: 'Nueva', lastName: 'X', password: 'Clave-segura-123' }),
  Google: inv => {
    mockCorreoDeGoogle = inv.email
    return loginWithGoogle('id-token', false)
  },
}
const puertas = Object.keys(PUERTAS)

/** El controlador REAL, sin HTTP: el error que pasó a `next`, o `{ status, body }`. */
async function trasladar(venueId: string, targetOrganizationId: string) {
  let error: unknown = null
  let status = 0
  let body: unknown = null
  const res = { status: (s: number) => ((status = s), res), json: (b: unknown) => ((body = b), res) } as unknown as Response
  const req = { params: { venueId }, body: { targetOrganizationId }, authContext: {} } as unknown as Request
  await transferVenue(req, res, (e?: unknown) => (error = e))
  return error ?? { status, body }
}
const LISTO = { status: 200, body: { success: true } }

const invitacion = (id: string) =>
  prisma.invitation.findUniqueOrThrow({ where: { id }, select: { organizationId: true, status: true, venueId: true } })
const membresias = async (email: string) =>
  (
    await prisma.staffOrganization.findMany({
      where: { staff: { email }, isActive: true },
      select: { organizationId: true, role: true },
      take: 10,
    })
  ).sort((a, b) => a.organizationId.localeCompare(b.organizationId))
const accesos = async (email: string) =>
  (await prisma.staffVenue.findMany({ where: { staff: { email }, active: true }, select: { venueId: true }, take: 10 }))
    .map(f => f.venueId)
    .sort()
/** Sucursales a las que entra sin ser de su organización: siempre vacío. */
async function accesosSinMembresia(email: string) {
  const suyas = (await membresias(email)).map(m => m.organizationId)
  return prisma.staffVenue.count({ where: { staff: { email }, active: true, venue: { organizationId: { notIn: suyas } } } })
}
async function bitacoraDelTraslado(venueId: string) {
  const where = { venueId, action: 'VENUE_TRANSFERRED' }
  for (let i = 0; i < 50 && !(await prisma.activityLog.count({ where })); i++) await new Promise(r => setTimeout(r, 50))
  return prisma.activityLog.findMany({ where, select: { data: true }, take: 5 })
}

describe('el traslado se lleva las invitaciones pendientes', () => {
  it.each(puertas)('una normal pasa a la organización nueva y se acepta ahí, con membresía sólo ahí (%s)', async puerta => {
    const { B, principal, duena, invitar } = await escenario()
    const suelta = await invitar()
    // La de Equipo, entera: deja una cuenta provisional con membresía en la organización de antes.
    const email = correo()
    await inviteTeamMember(principal, duena, { email, firstName: 'Nueva', lastName: 'X', role: StaffRole.WAITER })
    const deEquipo = await prisma.invitation.findFirstOrThrow({ where: { email } })

    expect(await trasladar(principal, B)).toMatchObject(LISTO)
    for (const inv of [suelta, deEquipo]) {
      expect(await invitacion(inv.id)).toEqual({ organizationId: B, status: 'PENDING', venueId: principal })
      await PUERTAS[puerta](inv)
      expect((await invitacion(inv.id)).status).toBe('ACCEPTED')
      expect(await membresias(inv.email)).toEqual([{ organizationId: B, role: OrgRole.MEMBER }])
      expect(await accesos(inv.email)).toEqual([principal])
    }
  })

  it('las de Propietario y las de «a todas» se cancelan; las demás pendientes se mueven; las aceptadas y las de otra sucursal, igual', async () => {
    const { A, B, principal, secundaria, invitar } = await escenario()
    const canceladas = [
      await invitar({ role: StaffRole.OWNER }),
      await invitar({ role: StaffRole.ADMIN, aTodas: true }),
      await invitar({ role: StaffRole.OWNER, aTodas: true, vencida: true }),
    ]
    // La vencida sigue pendiente: «Reenviar» la revive.
    const movidas = [await invitar(), await invitar({ vencida: true }), await invitar({ role: StaffRole.SUPERADMIN })]
    const aceptada = await invitar({ status: 'ACCEPTED' })
    const deOtra = await invitar({ role: StaffRole.OWNER, venueId: secundaria })

    expect(await trasladar(principal, B)).toMatchObject(LISTO)

    for (const { id } of canceladas) expect(await invitacion(id)).toMatchObject({ status: 'REVOKED', organizationId: A })
    for (const { id } of movidas) expect(await invitacion(id)).toMatchObject({ status: 'PENDING', organizationId: B })
    expect(await invitacion(aceptada.id)).toMatchObject({ status: 'ACCEPTED', organizationId: A })
    expect(await invitacion(deOtra.id)).toMatchObject({ status: 'PENDING', organizationId: A })
    expect(await bitacoraDelTraslado(principal)).toEqual([
      { data: expect.objectContaining({ invitationsMoved: 3, invitationsRevoked: 3 }) },
    ])

    await expect(PUERTAS.formulario(canceladas[0])).rejects.toMatchObject({ statusCode: 404 })
    await expect(PUERTAS.Google(canceladas[1])).rejects.toMatchObject({ statusCode: 403 })
    for (const { email } of canceladas) expect(await prisma.staff.count({ where: { email } })).toBe(0)
  })

  it('una que ya traía la organización equivocada se cancela: un segundo traslado no la vuelve válida (Codex r1 #4)', async () => {
    const { A, B, principal, invitar } = await escenario()
    const inv = await invitar()
    // Trasladado antes de este arreglo: el negocio ya es de B y la invitación sigue diciendo A.
    await prisma.venue.update({ where: { id: principal }, data: { organizationId: B } })
    const C = await organizacion()

    expect(await trasladar(principal, C)).toMatchObject(LISTO)
    expect(await invitacion(inv.id)).toMatchObject({ status: 'REVOKED', organizationId: A })
    await expect(PUERTAS.formulario(inv)).rejects.toMatchObject({ statusCode: 404 })
    expect(await accesos(inv.email)).toEqual([])
  })
})

// Quien ya se fue (`leftAt`) no es dueño aunque su membresía esté activa: si el traslado la vuelve a prender, tiene que borrar esa fecha.
it('quien ya se había ido de la organización nueva vuelve a ella con su sucursal, y sigue siendo su dueño', async () => {
  const { B, principal, duena } = await escenario()
  await prisma.staffOrganization.create({ data: { staffId: duena, organizationId: B, isActive: false, leftAt: new Date() } })

  expect(await trasladar(principal, B)).toMatchObject(LISTO)
  expect(await esDuenoDeLaOrganizacion(duena, B)).toBe(true)
})

// La ficha de Propietario ya no basta para mandar en el negocio (hz:0817eb11:D2): sin esto, el destino recién creado se quedaba sin dueña.
describe('de quién es el negocio que recibe la sucursal', () => {
  const esDuenaDe = (staffId: string, organizationId: string) => esDuenoDeLaOrganizacion(staffId, organizationId)
  const otraDuena = async (organizationId: string, activa = true) => {
    const { id } = await prisma.staff.create({ data: { email: correo(), firstName: 'P', lastName: 'X', active: activa } })
    await prisma.staffOrganization.create({ data: { staffId: id, organizationId, role: OrgRole.OWNER } })
  }

  it('🔴 no tenía dueña: lo es la del negocio de antes', async () => {
    const { A, B, principal, duena } = await escenario()
    expect(await trasladar(principal, B)).toMatchObject({ status: 200, body: { targetHasOwner: true } })
    expect([await esDuenaDe(duena, A), await esDuenaDe(duena, B)]).toEqual([true, true])
  })

  it('sólo tenía una invitada que no ha aceptado: también', async () => {
    const { B, principal, duena } = await escenario()
    await otraDuena(B, false)
    expect(await trasladar(principal, B)).toMatchObject(LISTO)
    expect(await esDuenaDe(duena, B)).toBe(true)
  })

  it('🔴 ya tenía dueña: la que llega conserva su sucursal y no manda en las demás', async () => {
    const { B, principal, duena } = await escenario()
    await otraDuena(B)
    expect(await trasladar(principal, B)).toMatchObject(LISTO)
    expect(await esDuenaDe(duena, B)).toBe(false)
    expect(await accesos((await prisma.staff.findUniqueOrThrow({ where: { id: duena } })).email!)).toEqual([principal])
  })

  it('la dueña de UNA sucursal no se vuelve dueña del negocio nuevo; si nadie lo es, SOPORTE se entera', async () => {
    const { B, principal, duena } = await escenario()
    await prisma.staffVenue.updateMany({ where: { staffId: duena, venueId: principal }, data: { active: false } })
    const { id: socia } = await prisma.staff.create({ data: { email: correo(), firstName: 'P', lastName: 'X' } })
    await prisma.staffVenue.create({ data: { staffId: socia, venueId: principal, role: StaffRole.OWNER } })
    expect(await trasladar(principal, B)).toMatchObject({ status: 200, body: { targetHasOwner: false } })
    expect([await esDuenaDe(socia, B), await esDuenaDe(duena, B)]).toEqual([false, false])
  })
})

it.each([
  ['se fue', { isActive: false, leftAt: new Date() }, OrgRole.MEMBER],
  ['se fue, con la membresía todavía activa', { isActive: true, leftAt: new Date() }, OrgRole.MEMBER],
  ['tiene la membresía apagada, sin fecha', { isActive: false }, OrgRole.MEMBER],
  ['sigue activo', {}, OrgRole.OWNER],
])('un dueño de la organización nueva que en la sucursal es mesero, si %s', async (_caso, membresia, role) => {
  const { B, principal } = await escenario()
  const { id: staffId } = await prisma.staff.create({ data: { email: correo(), firstName: 'P', lastName: 'X' } })
  await prisma.staffOrganization.create({ data: { staffId, organizationId: B, role: OrgRole.OWNER, ...membresia } })
  await prisma.staffVenue.create({ data: { staffId, venueId: principal, role: StaffRole.WAITER } })

  expect(await trasladar(principal, B)).toMatchObject(LISTO)
  expect(await prisma.staffOrganization.findUnique({ where: { staffId_organizationId: { staffId, organizationId: B } } })).toMatchObject({
    role,
    isActive: true,
    leftAt: null,
  })
  expect(await esDuenoDeLaOrganizacion(staffId, B)).toBe(role === OrgRole.OWNER)
})

// Quien invita leyó la organización del negocio antes del traslado y escribe después (Codex r1 #1 y #3).
describe('trasladan el negocio mientras «Equipo» agrega a alguien', () => {
  /** El traslado, ya con el negocio tomado, espera su commit; `agregar` se queda esperando detrás; luego el traslado termina. */
  async function agregarDetrasDelTraslado(principal: string, B: string, agregar: () => Promise<unknown>) {
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const moviendo = enEspera(trasladar(principal, B))
      const pid = await aTiempo(aparcada.pid, 10_000, 'el traslado no llegó a su commit')
      const agregando = Promise.allSettled([agregar()])
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /./ })).not.toBeNull()
      aparcada.soltar()
      expect(await aTiempo(moviendo, 20_000, 'el traslado no terminó')).toMatchObject(LISTO)
      return (await aTiempo(agregando, 20_000, 'el alta no terminó'))[0]
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
  }

  it('por correo: no nace una invitación que nadie podría aceptar; pide intentar de nuevo', async () => {
    const { B, principal, duena } = await escenario()
    const email = correo()
    const r = await agregarDetrasDelTraslado(principal, B, () =>
      inviteTeamMember(principal, duena, { email, firstName: 'Nueva', lastName: 'X', role: StaffRole.WAITER }),
    )
    expect(r).toMatchObject({ status: 'rejected', reason: { statusCode: 409, code: 'VENUE_MOVED' } })
    expect(await prisma.invitation.count({ where: { email } })).toBe(0)
  })

  it.each([false, true])(
    '«Sólo TPV»: queda igual que si el traslado llegara después, con membresía en la nueva (a todas: %s)',
    async aTodas => {
      const { A, B, principal, secundaria, duena } = await escenario()
      // El traslado entra justo entre la invitación y la ficha: lo lanza la creación de la persona.
      const crear = prisma.staff.create.bind(prisma.staff)
      jest.spyOn(prisma.staff, 'create').mockImplementationOnce((async (a: never) => {
        const persona = await crear(a)
        expect(await trasladar(aTodas ? secundaria : principal, B)).toMatchObject(LISTO)
        return persona
      }) as never)
      const leer = prisma.venue.findMany.bind(prisma.venue)
      // «A todas» lee su lista después de crear a la persona: se le da la de antes del traslado.
      if (aTodas)
        jest
          .spyOn(prisma.venue, 'findMany')
          .mockImplementationOnce((() => leer({ where: { id: { in: [principal, secundaria] } } })) as never)
      const alta = await inviteTeamMember(principal, duena, {
        firstName: 'Caja',
        lastName: marca,
        role: StaffRole.ADMIN,
        type: 'tpv-only',
        pin: '483920',
        inviteToAllVenues: aTodas,
      })
      const { email } = alta.invitation
      expect(alta).toMatchObject({ invitation: { status: 'ACCEPTED' }, venuesAssigned: aTodas ? 2 : 1 })
      expect(await accesos(email)).toEqual((aTodas ? [principal, secundaria] : [principal]).sort())
      expect((await membresias(email)).map(m => m.organizationId)).toEqual([A, B].sort((x, y) => x.localeCompare(y)))
      expect(await accesosSinMembresia(email)).toBe(0)
      expect(await prisma.invitation.count({ where: { email, status: 'PENDING' } })).toBe(0)
    },
  )
})

// Las que ya estaban así (o una creada en pleno traslado): la invitación dice A y el negocio ya es de B.
describe('una invitación vieja, con el negocio ya en otra organización', () => {
  it.each([false, true])('el formulario la rechaza y no guarda nada (a todas las sucursales: %s)', async aTodas => {
    const { A, B, principal, invitar } = await escenario()
    const nueva = await invitar({ aTodas })
    const conCuenta = await prisma.staff.create({ data: { email: correo(), firstName: 'P', lastName: 'X', active: false } })
    const deAlguien = await invitar({ aTodas, email: conCuenta.email })
    await prisma.venue.update({ where: { id: principal }, data: { organizationId: B } })

    for (const inv of [nueva, deAlguien]) {
      await expect(PUERTAS.formulario(inv)).rejects.toMatchObject({
        statusCode: 410,
        message: 'Esta invitación ya no es válida. Pide una nueva a quien te invitó.',
      })
      expect(await invitacion(inv.id)).toMatchObject({ status: 'PENDING', organizationId: A })
      expect(await membresias(inv.email)).toEqual([])
      expect(await accesos(inv.email)).toEqual([])
    }
    expect(await prisma.staff.count({ where: { email: nueva.email } })).toBe(0)
    expect((await prisma.staff.findUniqueOrThrow({ where: { id: conCuenta.id } })).active).toBe(false)
  })
})

/**
 * Acepta «a todas las sucursales» y se queda esperando el tope de usuarios (lo tiene un rival), con la lista de sucursales ya leída.
 * Ahí se corre `enMedio`; el rival suelta cuando eso terminó o se quedó esperando a la aceptación.
 */
async function aMediaAceptacion(puerta: string, inv: Invitada, principal: string, enMedio: () => Promise<unknown>) {
  const enCurso = await prisma.$transaction(
    async rival => {
      await lockSeatCap(rival, [principal])
      const [{ pid }] = await rival.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
      const aceptando = enEspera(PUERTAS[puerta](inv))
      const esperando = await esperarBloqueado(prisma, { bloqueadoPor: [Number(pid)], consulta: /advisory/ })
      if (!esperando) throw new Error('la aceptación nunca llegó a esperar el candado del tope')
      const otro = enEspera(enMedio())
      await Promise.race([otro.catch(() => undefined), esperarBloqueado(prisma, { bloqueadoPor: [esperando.pid], consulta: /./ })])
      return { aceptando, otro }
    },
    { timeout: 30_000 },
  )
  const [aceptada, otro] = await aTiempo(Promise.allSettled([enCurso.aceptando, enCurso.otro]), 20_000, 'no terminaron')
  return { aceptada, otro }
}

describe.each(puertas)('la otra sucursal cambia a media aceptación «a todas» (%s)', puerta => {
  it('la trasladan: quien aceptó entra también a la organización nueva', async () => {
    const { A, B, principal, secundaria, invitar } = await escenario()
    const inv = await invitar({ role: StaffRole.ADMIN, aTodas: true })

    const { aceptada, otro } = await aMediaAceptacion(puerta, inv, principal, () => trasladar(secundaria, B))

    expect(aceptada).toMatchObject({ status: 'fulfilled' })
    expect(otro).toMatchObject({ status: 'fulfilled', value: LISTO })
    expect(await accesos(inv.email)).toEqual([principal, secundaria].sort())
    expect(await accesosSinMembresia(inv.email)).toBe(0)
    expect(await membresias(inv.email)).toEqual(
      [A, B].sort((a, b) => a.localeCompare(b)).map(organizationId => ({ organizationId, role: OrgRole.MEMBER })),
    )
  })

  it('la borran: la aceptación termina bien y el borrado espera', async () => {
    const { principal, secundaria, invitar } = await escenario()
    const inv = await invitar({ role: StaffRole.ADMIN, aTodas: true })

    const { aceptada, otro } = await aMediaAceptacion(puerta, inv, principal, () => prisma.venue.delete({ where: { id: secundaria } }))

    if (aceptada.status === 'rejected') throw aceptada.reason
    expect(otro).toMatchObject({ status: 'fulfilled' })
    expect(await accesos(inv.email)).toEqual([principal])
  })
})

// hz:10fba840:D4 · Ya aceptada, Google relee la cuenta con sus sucursales en varias consultas: si una se borra entre dos de ellas, la
// lectura tronaba con la persona ya dada de alta. El borrado pide la tabla entera, así cae SIEMPRE entre la ficha y su sucursal.
it.each(['nueva', 'provisional'])('borran la otra sucursal mientras Google relee la cuenta %s: entra igual', async cuenta => {
  const { principal, secundaria, invitar } = await escenario()
  const email = correo()
  if (cuenta === 'provisional') await prisma.staff.create({ data: { email, firstName: 'P', lastName: 'X', active: false } })
  const inv = await invitar({ role: StaffRole.ADMIN, aTodas: true, email })

  const { aceptada, otro } = await aMediaAceptacion('Google', inv, principal, () =>
    prisma.$transaction(async tx => {
      await tx.$executeRaw`LOCK TABLE "Venue" IN ACCESS EXCLUSIVE MODE`
      await tx.venue.delete({ where: { id: secundaria } })
    }),
  )

  if (aceptada.status === 'rejected') throw aceptada.reason
  expect(otro).toMatchObject({ status: 'fulfilled' })
  expect(aceptada.value).toMatchObject({ isNewUser: true, accessToken: expect.any(String) })
  expect(await accesos(email)).toEqual([principal])
})

describe.each(puertas)('trasladan el negocio y aceptan su invitación a la vez (%s)', puerta => {
  it('gana la aceptación: el traslado la espera y se lleva a la persona', async () => {
    const { A, B, principal, invitar } = await escenario()
    const inv = await invitar()
    const avisos = jest.spyOn(logger, 'warn')
    const aparcada = aparcarLaSiguienteTransaccion(prisma)
    try {
      const aceptando = enEspera(PUERTAS[puerta](inv))
      const pid = await aTiempo(aparcada.pid, 10_000, 'la aceptación no llegó a su commit')
      const moviendo = enEspera(trasladar(principal, B))
      // Espera la INVITACIÓN, no el negocio: el mismo orden que aceptar, así nunca se cruzan.
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /"Invitation"/ })).not.toBeNull()
      aparcada.soltar()
      await aTiempo(aceptando, 20_000, 'la aceptación no terminó')
      expect(await aTiempo(moviendo, 20_000, 'el traslado no terminó')).toMatchObject(LISTO)
    } finally {
      aparcada.soltar()
      aparcada.restaurar()
    }
    expect(await invitacion(inv.id)).toMatchObject({ status: 'ACCEPTED', organizationId: A })
    expect(await accesos(inv.email)).toEqual([principal])
    expect(await accesosSinMembresia(inv.email)).toBe(0)
    expect(avisos).not.toHaveBeenCalledWith(expect.stringContaining('40P01'), expect.anything())
  })

  it('gana el traslado: la normal entra a la organización nueva; la de Propietario ya no entra', async () => {
    for (const role of [StaffRole.WAITER, StaffRole.OWNER]) {
      const { B, principal, invitar } = await escenario()
      const inv = await invitar({ role })
      const aparcada = aparcarLaSiguienteTransaccion(prisma)
      let aceptada: PromiseSettledResult<unknown>
      try {
        const moviendo = enEspera(trasladar(principal, B))
        const pid = await aTiempo(aparcada.pid, 10_000, 'el traslado no llegó a su commit')
        const aceptando = Promise.allSettled([PUERTAS[puerta](inv)])
        expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /./ })).not.toBeNull()
        aparcada.soltar()
        expect(await aTiempo(moviendo, 20_000, 'el traslado no terminó')).toMatchObject(LISTO)
        aceptada = (await aTiempo(aceptando, 20_000, 'la aceptación no terminó'))[0]
      } finally {
        aparcada.soltar()
        aparcada.restaurar()
      }
      if (role === StaffRole.WAITER) {
        expect(aceptada).toMatchObject({ status: 'fulfilled' })
        expect(await membresias(inv.email)).toEqual([{ organizationId: B, role: OrgRole.MEMBER }])
        expect(await accesos(inv.email)).toEqual([principal])
      } else {
        expect(aceptada).toMatchObject({ status: 'rejected', reason: { statusCode: puerta === 'Google' ? 409 : 404 } })
        expect(await prisma.staff.count({ where: { email: inv.email } })).toBe(0)
        expect((await invitacion(inv.id)).status).toBe('REVOKED')
      }
    }
  })
})

// El cruce que el orden no cierra: quien ya tiene el negocio pide después la invitación (borrarlo; o aceptar una que nació entre la
// lectura de las pendientes y el candado del negocio). El rival espera más que el traslado (`deadlock_timeout`): la víctima es él.
it('un bloqueo mutuo real no llega a SOPORTE: el traslado se repite solo, con una sola bitácora', async () => {
  for (let vuelta = 1; ; vuelta++) {
    const { B, principal, invitar } = await escenario()
    const inv = await invitar()
    const avisos = jest.spyOn(logger, 'warn')
    let moviendo: Promise<unknown> | undefined
    try {
      await prisma.$transaction(
        async rival => {
          await rival.$executeRawUnsafe(`SET LOCAL deadlock_timeout = '3s'`)
          await rival.$queryRaw`SELECT "id" FROM "Venue" WHERE "id" = ${principal} FOR KEY SHARE`
          const [{ pid }] = await rival.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
          moviendo = enEspera(trasladar(principal, B))
          expect(await esperarBloqueado(prisma, { bloqueadoPor: [Number(pid)], consulta: /"Venue"/ })).not.toBeNull()
          await rival.$queryRaw`SELECT "id" FROM "Invitation" WHERE "id" = ${inv.id} FOR UPDATE`
        },
        { timeout: 30_000 },
      )
    } catch (error) {
      await moviendo
      if (!isDeadlockError(error) || vuelta >= 4) throw error
      continue // la máquina iba lenta y la víctima fue el rival: no se probó nada
    }
    expect(await moviendo).toMatchObject(LISTO)
    expect(avisos).toHaveBeenCalledWith(expect.stringContaining('40P01'), { etiqueta: 'transferVenue', intento: 1 })
    expect(await invitacion(inv.id)).toMatchObject({ status: 'PENDING', organizationId: B })
    expect(await bitacoraDelTraslado(principal)).toEqual([
      { data: expect.objectContaining({ invitationsMoved: 1, invitationsRevoked: 0 }) },
    ])
    return
  }
})
