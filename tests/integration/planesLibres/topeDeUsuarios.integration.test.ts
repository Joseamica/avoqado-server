// Planes libres, B4: el tope de usuarios de un contrato local contra Postgres de verdad, por las puertas reales de invitar y
// aceptar (formulario y Google), la reactivación de una asignación inactiva por una invitación a todas las sucursales, y que lo
// clásico contesta igual que antes (un Pro clásico gana a una cortesía nueva del mismo rango; reactivar en Gratis no se cuenta).
import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { getVenuePlanInfo } from '@/services/access/basePlan.service'
import { getVenueSeatCap, SEAT_CAP_REACHED_CODE, topeDeUsuarios } from '@/services/access/seatCap.service'
import { inviteTeamMember } from '@/services/dashboard/team.dashboard.service'
import { loginWithGoogle } from '@/services/dashboard/googleOAuth.service'
import { acceptInvitation } from '@/services/invitation.service'
import { planQueManda } from '@/services/planesLibres/planQueManda'
import { crearContratoLocal, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { REPARTO_V1 } from '@/services/access/repartoDePlanes'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: {
    sendInvitationEmail: jest.fn().mockResolvedValue(true),
    sendTeamInvitation: jest.fn().mockResolvedValue(true),
    sendEmail: jest.fn().mockResolvedValue(true),
  },
}))

let mockCorreoDeGoogle = ''
jest.mock('google-auth-library', () => ({
  OAuth2Client: jest.fn().mockImplementation(() => ({
    generateAuthUrl: jest.fn().mockReturnValue('https://accounts.google.test/auth'),
    getToken: jest.fn().mockResolvedValue({ tokens: { id_token: 'id-token' } }),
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

const stamp = `${Date.now()}${process.pid}`
const MIN = 60_000
const DIA = 86_400_000
const OFERTA = 800_000 + (Date.now() % 90_000)
let n = 0
const unico = (p: string) => `${p}-b4${stamp}-${++n}`
const ids = {
  orgs: [] as string[],
  venues: [] as string[],
  staff: [] as string[],
  oferta: '',
  features: [] as string[],
  versiones: [] as string[],
}

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'b4-test' },
  })
  ids.oferta = v.id
})

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.invitation.deleteMany({ where: { organizationId: { in: ids.orgs } } })
  const nuevos = await prisma.staff.findMany({ where: { email: { contains: `b4${stamp}` } }, select: { id: true }, take: 100 })
  const staff = [...ids.staff, ...nuevos.map(s => s.id)]
  await prisma.session.deleteMany({ where: { staffId: { in: staff } } })
  await prisma.staffVenue.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: { in: ids.orgs } } })
  await prisma.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.staff.deleteMany({ where: { id: { in: staff } } })
  await prisma.planOfferVersion.deleteMany({ where: { id: { in: [ids.oferta, ...ids.versiones] } } })
  await prisma.feature.deleteMany({ where: { id: { in: ids.features } } })
  await prisma.$disconnect()
})

async function organizacion() {
  const id = unico('org')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  ids.orgs.push(org.id)
  return org.id
}
async function sucursal(orgId: string) {
  const id = unico('neg')
  const venue = await prisma.venue.create({ data: { organizationId: orgId, name: `Negocio ${id}`, slug: id, status: 'ACTIVE' } })
  ids.venues.push(venue.id)
  return venue.id
}
async function persona(o: { password?: string } = {}) {
  const s = await prisma.staff.create({
    data: { email: `${unico('p')}@test.mx`, firstName: 'P', lastName: 'X', emailVerified: true, active: true, ...o },
  })
  ids.staff.push(s.id)
  return s
}
async function equipo(venueId: string, roles: StaffRole[]) {
  const filas = []
  for (const role of roles)
    filas.push(await prisma.staffVenue.create({ data: { staffId: (await persona()).id, venueId, role, active: true } }))
  return filas
}
const contrato = (venueId: string, o: Partial<NuevoContratoLocal> = {}): NuevoContratoLocal => ({
  venueId,
  tipo: 'PRUEBA',
  planId: 'BASICO_2',
  ofertaNumero: OFERTA,
  featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
  seatCap: 3,
  startsAt: new Date(Date.now() - MIN),
  endsAt: new Date(Date.now() + 30 * DIA),
  ...o,
})
const crear = (c: NuevoContratoLocal) => prisma.$transaction(tx => crearContratoLocal(tx, c))
const invitar = (venueId: string, dueña: string, email: string) =>
  inviteTeamMember(venueId, dueña, { email, firstName: 'In', lastName: 'Vitada', role: StaffRole.WAITER })

describe('PRUEBA del Básico (3 usuarios): invitar y aceptar por las puertas reales', () => {
  it('el 2º acepta por formulario, el 3º con Google, y el 4º → SEAT_CAP_REACHED', async () => {
    const orgId = await organizacion()
    const venueId = await sucursal(orgId)
    const [dueña] = await equipo(venueId, [StaffRole.OWNER])
    await crear(contrato(venueId))
    expect(await getVenueSeatCap(venueId)).toBe(3)
    expect(await topeDeUsuarios(venueId, new Date())).toBe(3)
    const info = await getVenuePlanInfo(venueId)
    expect(info).toMatchObject({ tier: 'FREE', planId: 'BASICO_2' })

    // 2º: invitación y aceptación por el formulario.
    const correo2 = `${unico('dos')}@test.mx`
    await invitar(venueId, dueña.staffId, correo2)
    const inv2 = await prisma.invitation.findFirstOrThrow({ where: { email: correo2, organizationId: orgId } })
    await acceptInvitation(inv2.token, { firstName: 'Dos', lastName: 'X', password: 'Clave-segura-123' })

    // 3º: invitación y aceptación con Google (cuenta provisional).
    const correo3 = `${unico('tres')}@test.mx`
    await invitar(venueId, dueña.staffId, correo3)
    mockCorreoDeGoogle = correo3
    await loginWithGoogle('id-token', false)
    expect(await prisma.staffVenue.count({ where: { venueId, active: true } })).toBe(3)

    // 4º: ya no cabe.
    await expect(invitar(venueId, dueña.staffId, `${unico('cuatro')}@test.mx`)).rejects.toMatchObject({ code: SEAT_CAP_REACHED_CODE })
  })

  it('una invitación pendiente ocupa lugar: con 2 activos + 1 pendiente, la siguiente → SEAT_CAP_REACHED', async () => {
    const orgId = await organizacion()
    const venueId = await sucursal(orgId)
    const [dueña] = await equipo(venueId, [StaffRole.OWNER, StaffRole.WAITER])
    await crear(contrato(venueId))
    await invitar(venueId, dueña.staffId, `${unico('pend')}@test.mx`)
    await expect(invitar(venueId, dueña.staffId, `${unico('otra')}@test.mx`)).rejects.toMatchObject({ code: SEAT_CAP_REACHED_CODE })
  })
})

describe('invitación a todas las sucursales que REACTIVA una asignación inactiva', () => {
  async function escenario(conContrato: boolean) {
    const orgId = await organizacion()
    const principal = await sucursal(orgId) // la de la invitación: vacía, cabe
    const llena = await sucursal(orgId)
    const [dueña] = await equipo(
      llena,
      conContrato ? [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER] : [StaffRole.OWNER, StaffRole.WAITER],
    )
    if (conContrato) await crear(contrato(llena))
    const regresa = await persona()
    await prisma.staffOrganization.create({
      data: { staffId: regresa.id, organizationId: orgId, role: 'MEMBER', isPrimary: true, isActive: true },
    })
    await prisma.staffVenue.create({ data: { staffId: regresa.id, venueId: llena, role: StaffRole.WAITER, active: false } })
    const inv = await prisma.invitation.create({
      data: {
        email: regresa.email,
        role: StaffRole.MANAGER,
        organizationId: orgId,
        venueId: principal,
        expiresAt: new Date(Date.now() + 7 * DIA),
        invitedById: dueña.staffId,
        permissions: { inviteToAllVenues: true },
      },
    })
    return { llena, regresa, aceptar: () => acceptInvitation(inv.token, {}, { sesionStaffId: regresa.id }) }
  }

  it('sucursal llena con tope de contrato nuevo → SEAT_CAP_REACHED y la asignación sigue inactiva', async () => {
    const { llena, regresa, aceptar } = await escenario(true)
    await expect(aceptar()).rejects.toMatchObject({ code: SEAT_CAP_REACHED_CODE })
    const sv = await prisma.staffVenue.findFirstOrThrow({ where: { staffId: regresa.id, venueId: llena } })
    expect(sv.active).toBe(false)
  })

  it('igual que antes: sucursal clásica (Gratis) llena, la reactivación no se cuenta y la invitación entra', async () => {
    const { llena, regresa, aceptar } = await escenario(false)
    await expect(aceptar()).resolves.toBeDefined()
    expect((await prisma.staffVenue.findFirstOrThrow({ where: { staffId: regresa.id, venueId: llena } })).active).toBe(true)
  })
})

describe('igual que antes: una fila clásica PLAN_PRO gana a una cortesía nueva del mismo rango', () => {
  it('CLASICO: sin límite y tier PRO, sin planId', async () => {
    const orgId = await organizacion()
    const venueId = await sucursal(orgId)
    let pro = await prisma.feature.findUnique({ where: { code: 'PLAN_PRO' } })
    if (!pro) {
      pro = await prisma.feature.create({ data: { code: 'PLAN_PRO', name: 'PLAN_PRO', category: 'OPERATIONS', monthlyPrice: 999 } })
      ids.features.push(pro.id)
    }
    await prisma.venueFeature.create({
      data: { venueId, featureId: pro.id, active: true, monthlyPrice: 0, startDate: new Date(Date.now() - DIA) },
    })
    // El rango del Pro clásico sale de la oferta vigente de esta base (con la v1, 1; con una v2, el suyo): la cortesía nombra un
    // plan de ESE mismo rango en su propia versión, para probar el empate (a igual rango gana lo clásico, que no termina).
    const clasico = await planQueManda(venueId, new Date())
    expect(clasico).toMatchObject({ fuente: 'CLASICO', planId: 'PRO' })
    const def = definicionV2DePrueba()
    const mismoRango = {
      ...def,
      planes: def.planes
        .filter(p => p.id === 'FREE' || p.id === 'PRO' || p.id === 'PREMIUM')
        .map(p => (p.id === 'PRO' ? { ...p, rango: clasico.rango } : p.id === 'PREMIUM' ? { ...p, rango: clasico.rango + 1 } : p)),
    }
    const numero = OFERTA + 1
    const version = await prisma.planOfferVersion.create({
      data: { status: 'SUPERSEDED', number: numero, definition: mismoRango as object, createdById: 'b4-test' },
    })
    ids.versiones.push(version.id)
    await crear(
      contrato(venueId, {
        tipo: 'CORTESIA',
        ofertaNumero: numero,
        planId: 'PRO',
        featureCodes: REPARTO_V1.PRO.slice(1),
        seatCap: 3,
        endsAt: new Date(Date.now() + 30 * DIA),
      }),
    )
    expect((await planQueManda(venueId, new Date())).fuente).toBe('CLASICO')
    expect(await getVenueSeatCap(venueId)).toBeNull()
    const info = await getVenuePlanInfo(venueId)
    expect(info.tier).toBe('PRO')
    expect(info).not.toHaveProperty('planId')
  })
})
