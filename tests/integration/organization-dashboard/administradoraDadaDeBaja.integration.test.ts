/**
 * Quien administra el negocio (`StaffOrganization` ADMIN, que sólo pone SOPORTE) deja de administrarlo cuando la dan de baja (hz:52db422d:D1) o la
 * bajan de puesto (hz:4ee4657b:D3), aunque su sesión siga abierta: su registro sólo cuenta mientras sea Administradora en alguna sucursal
 * activa de este negocio, y vuelve con su puesto. Antes cada puerta le creía al registro sin mirar sus fichas.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern administradoraDadaDeBaja --ci
 */
import bcrypt from 'bcryptjs'
import express from 'express'
import request from 'supertest'
import { OrgRole, StaffRole } from '@prisma/client'
import { ROLE_HIERARCHY } from '@/lib/permissions'
import organizationConfigRouter from '@/routes/dashboard/organizationConfig.routes'
import organizationDashboardRouter from '@/routes/dashboard/organizationDashboard.routes'
import { hardDeleteTeamMember, removeTeamMember, updateTeamMember } from '@/services/dashboard/team.dashboard.service'
import { acceptInvitation } from '@/services/invitation.service'
import { resolveMasterCatalogAccess } from '@/services/master-catalog/masterCatalogAccess.service'
import { grantVenueAccessForOrg } from '@/services/organization-dashboard/orgVenueAccess.service'
import { revisarCambioDeSucursales } from '@/services/organization-dashboard/reglasDeSucursalesDeUnaPersona'
import prisma from '@/utils/prismaClient'

jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    // La sesión abierta: dice quién es y en qué negocio entró; lo demás lo dice la base.
    req.authContext = { role: 'ADMIN', userId: req.headers['x-quien'], orgId: req.headers['x-negocio'] }
    next()
  },
}))

const sufijo = `baja-${process.pid}-${Date.now()}`
let seq = 0
const unico = (n: string) => `${n}-${++seq}-${sufijo}`.toLowerCase()
const orgs: string[] = []

const app = express()
app.use(express.json())
app.use('/orgs/:orgId', organizationConfigRouter)
app.use('/orgs', organizationDashboardRouter)
app.use((e: any, _req: any, res: any, _next: any) => res.status(e.statusCode ?? 500).json({ message: e.message }))

type Negocio = { orgId: string; centro: string; norte: string }

async function negocio(): Promise<Negocio> {
  const name = unico('org')
  const { id: orgId } = await prisma.organization.create({
    data: { name, email: `${name}@example.test`, phone: '5500000000', seatCapExempt: true },
    select: { id: true },
  })
  orgs.push(orgId)
  const [centro, norte] = await Promise.all(
    ['centro', 'norte'].map(async n => {
      const slug = unico(n)
      return (await prisma.venue.create({ data: { organizationId: orgId, name: slug, slug, status: 'ACTIVE' }, select: { id: true } })).id
    }),
  )
  return { orgId, centro, norte }
}

async function persona(n: Negocio, org: OrgRole, fichas: Array<{ venueId: string; role: StaffRole; active?: boolean }>) {
  const { id } = await prisma.staff.create({
    data: {
      email: `${unico('p')}@example.test`,
      firstName: 'Persona',
      lastName: 'Prueba',
      organizations: { create: { organizationId: n.orgId, role: org, isPrimary: true } },
      venues: { create: fichas },
    },
    select: { id: true },
  })
  return id
}
const enLasDos = (n: Negocio, role: StaffRole, active = true) => [n.centro, n.norte].map(venueId => ({ venueId, role, active }))

/** Un negocio con su dueña y una administradora del negocio que trabaja en las dos sucursales. */
async function conAdministradora() {
  const n = await negocio()
  const duena = await persona(n, OrgRole.OWNER, enLasDos(n, StaffRole.OWNER))
  return { n, duena, admin: await persona(n, OrgRole.ADMIN, enLasDos(n, StaffRole.ADMIN)) }
}

/** Qué le abren hoy, con la sesión que ya tenía, las tres puertas que leen ese registro. */
async function puertas(staffId: string, orgId: string, capability: 'MUTATE_CONTENT' | 'READ_CONTENT' = 'MUTATE_CONTENT') {
  const sesion = { 'x-quien': staffId, 'x-negocio': orgId }
  const [zona, terminal, catalogo] = await Promise.all([
    request(app).post(`/orgs/${orgId}/zones`).set(sesion).send({}),
    request(app).delete(`/orgs/${orgId}/terminals/no-existe`).set(sesion),
    resolveMasterCatalogAccess({
      organizationId: orgId,
      principal: { type: 'HUMAN', staffId, impersonating: false },
      capability,
      requiredGate: 'CORE',
    }),
  ])
  return {
    zona: zona.status === 403 ? 'cerrada' : `abierta ${zona.status}`,
    terminal: terminal.status === 403 ? 'cerrada' : `abierta ${terminal.status}`,
    // Sin el catálogo contratado, a quien sí puede le contesta eso; a quien no, que su puesto no alcanza.
    catalogo: catalogo.reasonCode === 'ROLE_DENIED' ? 'cerrada' : `abierta ${catalogo.reasonCode}`,
  }
}
const ABIERTAS = { zona: 'abierta 400', terminal: 'abierta 404', catalogo: 'abierta ENTITLEMENT_MISSING' }
const CERRADAS = { zona: 'cerrada', terminal: 'cerrada', catalogo: 'cerrada' }

const cambiar = (que: 'role' | 'status' | 'venues', orgId: string, quien: string, aQuien: string, body: object) =>
  request(app).patch(`/orgs/${orgId}/team/${aQuien}/${que}`).set({ 'x-quien': quien, 'x-negocio': orgId }).send(body)
const fichaEn = async (staffId: string, venueId: string) =>
  (await prisma.staffVenue.findFirstOrThrow({ where: { staffId, venueId }, select: { id: true } })).id

afterAll(async () => {
  if (orgs.length) {
    await prisma.invitation.deleteMany({ where: { organizationId: { in: orgs } } })
    await prisma.staff.deleteMany({ where: { email: { endsWith: `${sufijo}@example.test` } } })
    await prisma.venue.deleteMany({ where: { organizationId: { in: orgs } } })
    await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  }
  await prisma.$disconnect()
})

describe('dada de baja, con la sesión abierta', () => {
  it('🔴 «Desactivar» le cierra las tres puertas y «Activar» se las devuelve todas', async () => {
    const { n, duena, admin } = await conAdministradora()
    expect(await puertas(admin, n.orgId)).toEqual(ABIERTAS)

    expect((await cambiar('status', n.orgId, duena, admin, { active: false })).status).toBe(200)
    expect(await puertas(admin, n.orgId)).toEqual(CERRADAS)

    expect((await cambiar('status', n.orgId, duena, admin, { active: true })).status).toBe(200)
    expect(await puertas(admin, n.orgId)).toEqual(ABIERTAS)
  })

  it('🔴 quitarle todas las sucursales, también', async () => {
    const { n, duena, admin } = await conAdministradora()
    expect((await cambiar('venues', n.orgId, duena, admin, { venueIds: [] })).status).toBe(200)
    expect(await puertas(admin, n.orgId)).toEqual(CERRADAS)
  })

  it('🔴 quitarla del equipo de cada sucursal: con una le basta; sin ninguna, se cierran', async () => {
    const { n, admin } = await conAdministradora()
    await removeTeamMember(n.centro, await fichaEn(admin, n.centro))
    expect(await puertas(admin, n.orgId)).toEqual(ABIERTAS)
    await removeTeamMember(n.norte, await fichaEn(admin, n.norte))
    expect(await puertas(admin, n.orgId)).toEqual(CERRADAS)
  })

  it.each<[string, (n: Negocio, duena: string, admin: string) => Promise<unknown>]>([
    [
      'la eliminan permanentemente de sus dos sucursales',
      async (n, duena, admin) => {
        for (const v of [n.centro, n.norte]) await hardDeleteTeamMember(v, await fichaEn(admin, v), true, duena)
      },
    ],
    [
      'la desactivan y después sus sucursales se trasladan a otro negocio',
      async (n, duena, admin) => {
        await cambiar('status', n.orgId, duena, admin, { active: false })
        await prisma.venue.updateMany({ where: { organizationId: n.orgId }, data: { organizationId: (await negocio()).orgId } })
      },
    ],
  ])('🔴 sin ficha que mirar tampoco cuenta: %s', async (_caso, pasa) => {
    const { n, duena, admin } = await conAdministradora()
    await pasa(n, duena, admin)
    expect(await puertas(admin, n.orgId)).toEqual(CERRADAS)
  })

  it('🔴 seguir activa en OTRO negocio no le abre éste', async () => {
    const { n, duena, admin } = await conAdministradora()
    const otro = await negocio()
    await prisma.staffVenue.create({ data: { staffId: admin, venueId: otro.centro, role: StaffRole.ADMIN } })
    await cambiar('status', n.orgId, duena, admin, { active: false })
    expect(await puertas(admin, n.orgId)).toEqual(CERRADAS)
  })

  it('🔴 quien sólo consulta el catálogo del negocio (VIEWER) tampoco lo sigue leyendo', async () => {
    const n = await negocio()
    const lectora = await persona(n, OrgRole.VIEWER, enLasDos(n, StaffRole.VIEWER))
    expect((await puertas(lectora, n.orgId, 'READ_CONTENT')).catalogo).toBe(ABIERTAS.catalogo)
    await prisma.staffVenue.updateMany({ where: { staffId: lectora, venueId: { in: [n.centro, n.norte] } }, data: { active: false } })
    expect((await puertas(lectora, n.orgId, 'READ_CONTENT')).catalogo).toBe('cerrada')
  })
})

// Bajarla de puesto también le quita administrar el negocio (founder, 2-ene-2027, «A»), la bajen por donde la bajen.
describe('la bajan de puesto, con la sesión abierta', () => {
  it('🔴 a Mesera en el equipo del negocio se le cierran las tres, y de regreso a Administradora las recupera', async () => {
    const { n, duena, admin } = await conAdministradora()
    expect((await cambiar('role', n.orgId, duena, admin, { role: 'WAITER' })).status).toBe(200)
    expect(await puertas(admin, n.orgId)).toEqual(CERRADAS)
    expect((await cambiar('role', n.orgId, duena, admin, { role: 'ADMIN' })).status).toBe(200)
    expect(await puertas(admin, n.orgId)).toEqual(ABIERTAS)
  })

  it('a Gerente le queda lo que puede cualquier gerente', async () => {
    const { n, duena, admin } = await conAdministradora()
    const gerente = await persona(n, OrgRole.MEMBER, enLasDos(n, StaffRole.MANAGER))
    expect((await cambiar('role', n.orgId, duena, admin, { role: 'MANAGER' })).status).toBe(200)
    expect(await puertas(admin, n.orgId)).toEqual({ ...CERRADAS, zona: ABIERTAS.zona })
    expect(await puertas(gerente, n.orgId)).toEqual({ ...CERRADAS, zona: ABIERTAS.zona })
  })

  // El cuarto lector: con su registro ADMIN, la ya bajada a gerente movía de sucursal a una Administradora donde ella nunca ha trabajado.
  it('🔴 a Gerente ya no le cambia las sucursales a una Administradora', async () => {
    const n = await negocio()
    const duena = await persona(n, OrgRole.OWNER, enLasDos(n, StaffRole.OWNER))
    const admin = await persona(n, OrgRole.ADMIN, [{ venueId: n.centro, role: StaffRole.ADMIN }])
    const otra = await persona(n, OrgRole.MEMBER, [{ venueId: n.norte, role: StaffRole.ADMIN }])
    const quitarleNorte = () =>
      revisarCambioDeSucursales({
        orgId: n.orgId,
        staffId: otra,
        sesion: { userId: admin },
        nivelDelActorEnSucursal: ROLE_HIERARCHY.MANAGER,
        filasDelObjetivo: [{ venueId: n.norte, role: 'ADMIN', active: true }],
        sucursalesPedidas: [],
        rolQueSeDa: 'ADMIN',
      })
    expect(await quitarleNorte()).toBeNull()
    expect((await cambiar('role', n.orgId, duena, admin, { role: 'MANAGER' })).status).toBe(200)
    expect(await quitarleNorte()).toMatchObject({ status: 403, body: { error: 'role_above' } })
  })

  it('a Gerente puede quitarse a sí misma una sucursal, como cualquier gerente, pero no la última ni darse otra', async () => {
    const { n, duena, admin } = await conAdministradora()
    expect((await cambiar('role', n.orgId, duena, admin, { role: 'MANAGER' })).status).toBe(200)
    const quedarseCon = (sucursalesPedidas: string[], activas = [n.centro, n.norte]) =>
      revisarCambioDeSucursales({
        orgId: n.orgId,
        staffId: admin,
        sesion: { userId: admin },
        nivelDelActorEnSucursal: ROLE_HIERARCHY.MANAGER,
        filasDelObjetivo: activas.map(venueId => ({ venueId, role: 'MANAGER', active: true })),
        sucursalesPedidas,
        rolQueSeDa: 'MANAGER',
      })
    expect(await quedarseCon([n.centro])).toBeNull()
    expect(await quedarseCon([])).toMatchObject({ status: 409, body: { error: 'last_access' } })
    expect(await quedarseCon([n.centro, n.norte], [n.centro])).toMatchObject({ status: 403, body: { error: 'self_assignment' } })
  })

  it('🔴 en el equipo de cada sucursal: con ser Administradora en una le basta; en ninguna, se cierran', async () => {
    const { n, admin } = await conAdministradora()
    await updateTeamMember(n.centro, await fichaEn(admin, n.centro), { role: StaffRole.CASHIER })
    expect(await puertas(admin, n.orgId)).toEqual(ABIERTAS)
    await updateTeamMember(n.norte, await fichaEn(admin, n.norte), { role: StaffRole.CASHIER })
    expect(await puertas(admin, n.orgId)).toEqual(CERRADAS)
  })

  it.each<[string, (n: Negocio, duena: string, admin: string) => Promise<unknown>]>([
    [
      'la invitan de Mesera y acepta',
      async (n, duena, admin) => {
        const password = 'Zorro-verde-42'
        const { email } = await prisma.staff.update({ where: { id: admin }, data: { password: await bcrypt.hash(password, 4) } })
        const expiresAt = new Date(Date.now() + 86_400_000)
        const { token } = await prisma.invitation.create({
          data: { email, role: StaffRole.WAITER, organizationId: n.orgId, venueId: n.norte, invitedById: duena, expiresAt },
        })
        await acceptInvitation(token, { password })
      },
    ],
    [
      '«Dar acceso» a una sucursal, de Mesera',
      (n, duena, admin) => grantVenueAccessForOrg(n.orgId, n.norte, [{ staffId: admin, role: StaffRole.WAITER }], { staffId: duena }),
    ],
    [
      'la prenden de Mesera en el equipo de una sucursal',
      async (n, _duena, admin) => updateTeamMember(n.norte, await fichaEn(admin, n.norte), { role: StaffRole.WAITER, active: true }),
    ],
  ])('🔴 dada de baja, regresa con un puesto menor: %s', async (_caso, regresa) => {
    const { n, duena, admin } = await conAdministradora()
    expect((await cambiar('status', n.orgId, duena, admin, { active: false })).status).toBe(200)
    await regresa(n, duena, admin)
    expect(await prisma.staffVenue.findMany({ where: { staffId: admin, active: true }, select: { role: true } })).toEqual([
      { role: 'WAITER' },
    ])
    expect(await puertas(admin, n.orgId)).toEqual(CERRADAS)
  })

  it('🔴 ser Administradora en OTRO negocio no le abre éste', async () => {
    const { n, duena, admin } = await conAdministradora()
    const otro = await negocio()
    await prisma.staffVenue.create({ data: { staffId: admin, venueId: otro.centro, role: StaffRole.ADMIN } })
    await cambiar('role', n.orgId, duena, admin, { role: 'WAITER' })
    await prisma.staffVenue.updateMany({ where: { staffId: admin, venueId: otro.centro }, data: { role: StaffRole.ADMIN } })
    expect(await puertas(admin, n.orgId)).toEqual(CERRADAS)
  })
})

describe('a quien sigue activa no le cambia nada', () => {
  it.each<[string, OrgRole, (n: Negocio) => Array<{ venueId: string; role: StaffRole; active?: boolean }>]>([
    ['la dueña del negocio con sus fichas apagadas', OrgRole.OWNER, n => enLasDos(n, StaffRole.OWNER, false)],
    ['la administradora que en su sucursal es Propietaria', OrgRole.ADMIN, n => [{ venueId: n.norte, role: StaffRole.OWNER }]],
    [
      'la administradora que en la otra sucursal es cajera',
      OrgRole.ADMIN,
      n => [
        { venueId: n.centro, role: StaffRole.CASHIER },
        { venueId: n.norte, role: StaffRole.ADMIN },
      ],
    ],
  ])('%s', async (_caso, org, fichas) => {
    const n = await negocio()
    expect(await puertas(await persona(n, org, fichas(n)), n.orgId)).toEqual(ABIERTAS)
  })
})
