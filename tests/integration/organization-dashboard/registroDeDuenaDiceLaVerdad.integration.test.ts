/**
 * El registro de dueña del NEGOCIO (`StaffOrganization` OWNER) dice la verdad después de cada pantalla que cambia a la persona
 * (hz:0817eb11:D2). De él depende todo: quien lo tiene manda en todas las sucursales. Antes, bajarla de puesto o quitarla del equipo sólo
 * cambiaba sus fichas y por dentro seguía siendo la dueña.
 *
 *   ./scripts/avq-verify.sh avoqado-server npx jest --selectProjects=integration --runInBand --testPathPattern registroDeDuenaDiceLaVerdad --ci
 */
import bcrypt from 'bcryptjs'
import express from 'express'
import request from 'supertest'
import { OrgRole, StaffRole } from '@prisma/client'
import organizationConfigRouter from '@/routes/dashboard/organizationConfig.routes'
import { getUserAccess } from '@/services/access/access.service'
import { esSupervisorOMasDeLaOrganizacion } from '@/services/access/supervisorDeLaOrganizacion'
import { logAction } from '@/services/dashboard/activity-log.service'
import { hardDeleteTeamMember, removeTeamMember } from '@/services/dashboard/team.dashboard.service'
import { acceptInvitation } from '@/services/invitation.service'
import { processTeamInvites } from '@/services/onboarding/venueCreation.service'
import { esDuenoDeLaOrganizacion } from '@/services/staffOrganization.service'
import prisma from '@/utils/prismaClient'

const mockSesion: Record<string, unknown> = { role: 'OWNER' }
jest.mock('@/middlewares/authenticateToken.middleware', () => ({
  authenticateTokenMiddleware: (req: any, _res: any, next: any) => {
    // Quién llama viaja en la petición: dos dueñas pueden tocar a la vez.
    req.authContext = { ...mockSesion, userId: req.headers['x-quien'] }
    next()
  },
}))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: () => jest.fn(async () => true) }),
}))

const sufijo = `registro-${process.pid}-${Date.now()}`
let seq = 0
const unico = (n: string) => `${n}-${++seq}-${sufijo}`.toLowerCase()
const orgs: string[] = []

const app = express()
app.use(express.json())
app.use('/orgs/:orgId', organizationConfigRouter)
app.use((e: any, _req: any, res: any, _next: any) => res.status(e.statusCode ?? 500).json({ message: e.message }))

/** Un negocio con dos sucursales. */
async function negocio() {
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

async function persona(
  n: { orgId: string; centro: string; norte: string },
  o: { org?: OrgRole; puesto?: StaffRole | null; activa?: boolean; registro?: { isActive?: boolean; leftAt?: Date } } = {},
) {
  const { org = OrgRole.OWNER, puesto = StaffRole.OWNER, activa = true, registro = {} } = o
  const { id } = await prisma.staff.create({
    data: {
      email: `${unico('p')}@example.test`,
      firstName: 'Persona',
      lastName: 'Prueba',
      active: activa,
      organizations: { create: { organizationId: n.orgId, role: org, isPrimary: true, ...registro } },
      venues: { create: puesto ? [n.centro, n.norte].map(venueId => ({ venueId, role: puesto })) : [] },
    },
    select: { id: true },
  })
  return id
}
const registroDe = (staffId: string, organizationId: string) =>
  prisma.staffOrganization.findUniqueOrThrow({
    where: { staffId_organizationId: { staffId, organizationId } },
    select: { role: true, isActive: true, leftAt: true },
  })
const fichasDe = (staffId: string) =>
  prisma.staffVenue.findMany({ where: { staffId }, select: { id: true, venueId: true, role: true, active: true }, take: 10 })

const cambiar = (que: 'role' | 'status' | 'venues', orgId: string, quien: string, aQuien: string, body: object) =>
  request(app).patch(`/orgs/${orgId}/team/${aQuien}/${que}`).set('x-quien', quien).send(body)

afterAll(async () => {
  if (orgs.length) {
    await prisma.invitation.deleteMany({ where: { organizationId: { in: orgs } } })
    await prisma.staff.deleteMany({ where: { email: { endsWith: `${sufijo}@example.test` } } })
    await prisma.venue.deleteMany({ where: { organizationId: { in: orgs } } })
    await prisma.organization.deleteMany({ where: { id: { in: orgs } } })
  }
  await prisma.$disconnect()
})

describe('cambiarle el puesto en el equipo del negocio', () => {
  it('🔴 de Propietario a Cajera: deja de ser dueña de verdad, no sólo en la pantalla', async () => {
    const n = await negocio()
    const [duena, socia] = [await persona(n), await persona(n)]

    expect((await cambiar('role', n.orgId, duena, socia, { role: 'CASHIER' })).status).toBe(200)

    expect(await registroDe(socia, n.orgId)).toMatchObject({ role: OrgRole.MEMBER, isActive: true })
    expect(await esDuenoDeLaOrganizacion(socia, n.orgId)).toBe(false)
    expect((await getUserAccess(socia, n.centro)).role).toBe(StaffRole.CASHIER)
  })

  it('🔴 de Cajera a Propietario: queda dueña del negocio, como al invitarla con ese puesto', async () => {
    const n = await negocio()
    const [duena, cajera] = [await persona(n), await persona(n, { org: OrgRole.MEMBER, puesto: StaffRole.CASHIER })]

    expect((await cambiar('role', n.orgId, duena, cajera, { role: 'OWNER' })).status).toBe(200)
    expect(await esDuenoDeLaOrganizacion(cajera, n.orgId)).toBe(true)
  })

  it.each([
    ['es la única', {}],
    ['la otra es una invitada que no ha aceptado (su cuenta sigue apagada)', { activa: false }],
    ['la otra ya se fue', { registro: { leftAt: new Date() } }],
  ])('🔴 a la última dueña no se le baja el puesto: %s', async (caso, otra) => {
    const n = await negocio()
    const duena = await persona(n)
    if (caso !== 'es la única') await persona(n, otra)

    const res = await cambiar('role', n.orgId, duena, duena, { role: 'MANAGER' })

    expect({ status: res.status, error: res.body.error }).toEqual({ status: 409, error: 'last_owner' })
    expect(await registroDe(duena, n.orgId)).toMatchObject({ role: OrgRole.OWNER })
    expect((await fichasDe(duena)).map(f => f.role)).toEqual([StaffRole.OWNER, StaffRole.OWNER])
  })

  it('🔴 dos dueñas se bajan una a la otra a la vez: siempre queda una', async () => {
    for (let vez = 0; vez < 5; vez += 1) {
      const n = await negocio()
      const [a, b] = [await persona(n), await persona(n)]
      await Promise.all([cambiar('role', n.orgId, a, b, { role: 'CASHIER' }), cambiar('role', n.orgId, b, a, { role: 'CASHIER' })])
      const quedan = await prisma.staffOrganization.count({ where: { organizationId: n.orgId, role: OrgRole.OWNER, isActive: true } })
      expect(quedan).toBe(1)
    }
  })

  it('🔴 la hacen Propietaria justo cuando otra la baja a Mesera: si gana la bajada, deja de ser dueña también por dentro', async () => {
    const n = await negocio()
    const [duena, x] = [await persona(n), await persona(n, { org: OrgRole.MEMBER, puesto: StaffRole.CASHIER })]
    let bajada!: Promise<request.Response>
    await prisma.$transaction(
      async tx => {
        // El ascenso, sin confirmar todavía: tiene apartada a la dueña y X ya es OWNER por dentro y en sus fichas.
        await tx.$queryRaw`SELECT id FROM "StaffOrganization" WHERE "staffId" = ${duena} AND "organizationId" = ${n.orgId} FOR UPDATE`
        await tx.staffOrganization.updateMany({ where: { staffId: x, organizationId: n.orgId }, data: { role: OrgRole.OWNER } })
        await tx.staffVenue.updateMany({ where: { staffId: x }, data: { role: StaffRole.OWNER } })
        bajada = Promise.resolve(cambiar('role', n.orgId, duena, x, { role: 'WAITER' }))
        // Se confirma sólo cuando la bajada ya está detenida esperando ESTA transacción.
        for (let i = 0; ; i += 1) {
          // Sin esto, la transacción sigue viendo la lista de conexiones de su primera lectura.
          await tx.$executeRaw`SELECT pg_stat_clear_snapshot()`
          const [{ detenidas }] = await tx.$queryRaw<[{ detenidas: bigint }]>`
            SELECT count(*) AS detenidas FROM pg_stat_activity WHERE pg_backend_pid() = ANY (pg_blocking_pids(pid))`
          if (detenidas > 0n) break
          if (i === 100) throw new Error('la bajada nunca se detuvo por el candado')
          await new Promise(r => setTimeout(r, 50))
        }
      },
      { timeout: 15_000 },
    )
    expect((await bajada).status).toBe(200)
    expect((await fichasDe(x)).map(f => f.role)).toEqual([StaffRole.WAITER, StaffRole.WAITER])
    expect(await registroDe(x, n.orgId)).toMatchObject({ role: OrgRole.MEMBER, isActive: true })
  })

  // hz:4ee4657b:D3: con el registro ADMIN seguía abriendo y cambiando las pantallas de la organización, aunque ya fuera gerente o mesera.
  it.each([
    [StaffRole.MANAGER, OrgRole.ADMIN, OrgRole.MEMBER],
    [StaffRole.WAITER, OrgRole.ADMIN, OrgRole.MEMBER],
    [StaffRole.ADMIN, OrgRole.ADMIN, OrgRole.ADMIN],
    // Ser administradora en sus sucursales no la hace administradora de la organización: eso sólo lo da SOPORTE.
    [StaffRole.ADMIN, OrgRole.MEMBER, OrgRole.MEMBER],
    [StaffRole.CASHIER, OrgRole.VIEWER, OrgRole.VIEWER],
  ])('a %s, con registro %s en el negocio: queda %s', async (puesto, antes, despues) => {
    const n = await negocio()
    const [duena, otra] = [await persona(n), await persona(n, { org: antes, puesto: StaffRole.ADMIN })]
    expect((await cambiar('role', n.orgId, duena, otra, { role: puesto })).status).toBe(200)
    expect(await registroDe(otra, n.orgId)).toMatchObject({ role: despues, isActive: true })
    expect((await fichasDe(otra)).map(f => f.role)).toEqual([puesto, puesto])
    // Sólo SOPORTE se lo puede regresar: la Bitácora tiene que decir que lo tenía.
    expect(
      jest
        .mocked(logAction)
        .mock.calls.map(([a]) => a)
        .filter(a => a.entityId === otra),
    ).toEqual([
      expect.objectContaining({
        action: 'ROLE_UPDATED',
        data: { orgId: n.orgId, newRole: puesto, ...(antes !== despues && { previousOrgRole: antes }) },
      }),
    ])
    expect(await esSupervisorOMasDeLaOrganizacion({ userId: otra }, n.orgId)).toBe(
      puesto === StaffRole.MANAGER || puesto === StaffRole.ADMIN,
    )
  })

  it('🔴 bajarla en este negocio no le quita lo que administra en otro', async () => {
    const [n, otro] = [await negocio(), await negocio()]
    const [duena, admin] = [await persona(n), await persona(n, { org: OrgRole.ADMIN, puesto: StaffRole.ADMIN })]
    await prisma.staffOrganization.create({ data: { staffId: admin, organizationId: otro.orgId, role: OrgRole.ADMIN } })
    expect((await cambiar('role', n.orgId, duena, admin, { role: 'WAITER' })).status).toBe(200)
    expect(await registroDe(admin, otro.orgId)).toMatchObject({ role: OrgRole.ADMIN })
  })

  // Volver con un puesto menor es otra forma de bajarla: su registro ADMIN no puede revivir con la ficha nueva.
  it.each([
    ['🔴 dada de baja y regresa de Mesera', false, StaffRole.WAITER, OrgRole.MEMBER],
    ['dada de baja y regresa de Administradora', false, StaffRole.ADMIN, OrgRole.ADMIN],
    ['sigue activa y la invitan de Mesera', true, StaffRole.WAITER, OrgRole.ADMIN],
  ])('la invitan otra vez: %s', async (_caso, activa, puesto, queda) => {
    const [n, otro] = [await negocio(), await negocio()]
    const [duena, admin] = [await persona(n), await persona(n, { org: OrgRole.ADMIN, puesto: StaffRole.ADMIN })]
    await prisma.staffOrganization.create({ data: { staffId: admin, organizationId: otro.orgId, role: OrgRole.ADMIN } })
    const password = 'Zorro-verde-42'
    const { email } = await prisma.staff.update({ where: { id: admin }, data: { password: await bcrypt.hash(password, 4) } })
    if (!activa) expect((await cambiar('status', n.orgId, duena, admin, { active: false })).status).toBe(200)
    const { token } = await prisma.invitation.create({
      data: {
        email,
        role: puesto,
        organizationId: n.orgId,
        venueId: n.norte,
        invitedById: duena,
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    })
    await acceptInvitation(token, { password })
    expect(await registroDe(admin, n.orgId)).toMatchObject({ role: queda, isActive: true })
    expect(await registroDe(admin, otro.orgId)).toMatchObject({ role: OrgRole.ADMIN })
  })
})

describe('a una dueña del negocio no se le quitan las fichas mientras siga siendo dueña', () => {
  const ENTERA = { role: StaffRole.OWNER, active: true }
  let n: Awaited<ReturnType<typeof negocio>>, duena: string, socia: string
  beforeAll(async () => {
    n = await negocio()
    ;[duena, socia] = [await persona(n), await persona(n)]
  })
  afterEach(async () => expect(await fichasDe(socia)).toEqual([expect.objectContaining(ENTERA), expect.objectContaining(ENTERA)]))

  it('🔴 «Desactivar» en el equipo del negocio', async () => {
    const res = await cambiar('status', n.orgId, duena, socia, { active: false })
    expect({ status: res.status, error: res.body.error }).toEqual({ status: 409, error: 'org_owner' })
  })

  it('🔴 quitarle una sucursal', async () => {
    const res = await cambiar('venues', n.orgId, duena, socia, { venueIds: [n.centro] })
    expect({ status: res.status, error: res.body.error }).toEqual({ status: 409, error: 'org_owner' })
  })

  it('🔴 quitarla del equipo de una sucursal', async () => {
    const [ficha] = await fichasDe(socia)
    await expect(removeTeamMember(ficha.venueId, ficha.id, StaffRole.OWNER)).rejects.toMatchObject({ statusCode: 400 })
  })

  it('🔴 borrar para siempre la ficha menor de una dueña', async () => {
    const gerente = await persona(n, { puesto: StaffRole.MANAGER })
    const [ficha] = await fichasDe(gerente)
    await expect(hardDeleteTeamMember(ficha.venueId, ficha.id, true, duena)).rejects.toMatchObject({ statusCode: 409 })
    expect(await fichasDe(gerente)).toHaveLength(2)
  })

  it('ella misma sí puede quitarse de una sucursal: sabe que sigue entrando', async () => {
    const sola = await negocio()
    const unica = await persona(sola)
    expect((await cambiar('venues', sola.orgId, unica, unica, { venueIds: [sola.centro] })).status).toBe(200)
  })

  it('darle otra sucursal y «Activar» siguen pasando', async () => {
    expect((await cambiar('venues', n.orgId, duena, socia, { venueIds: [n.centro, n.norte] })).status).toBe(200)
    expect((await cambiar('status', n.orgId, duena, socia, { active: true })).status).toBe(200)
  })
})

it('a una cajera se le sigue pudiendo desactivar, quitar una sucursal y quitar del equipo', async () => {
  const n = await negocio()
  const duena = await persona(n)
  const cajera = () => persona(n, { org: OrgRole.MEMBER, puesto: StaffRole.CASHIER })
  expect((await cambiar('status', n.orgId, duena, await cajera(), { active: false })).status).toBe(200)
  expect((await cambiar('venues', n.orgId, duena, await cajera(), { venueIds: [n.centro] })).status).toBe(200)
  const [ficha] = await fichasDe(await cajera())
  await expect(removeTeamMember(ficha.venueId, ficha.id, StaffRole.OWNER)).resolves.toBeUndefined()
})

it.each([
  ['🔴 ya se había ido: vuelve como miembro', { isActive: false, leftAt: new Date() }, OrgRole.MEMBER],
  ['sigue siendo dueña: no se toca', {}, OrgRole.OWNER],
])('invitar desde el alta a una dueña que %s', async (_caso, registro, role) => {
  const n = await negocio()
  const duena = await persona(n)
  const otra = await persona(n, { puesto: null, registro })
  const { email } = await prisma.staff.findUniqueOrThrow({ where: { id: otra }, select: { email: true } })

  await processTeamInvites(n.centro, n.orgId, duena, [{ email, firstName: 'P', lastName: 'X', role: 'WAITER' }], 'Centro', 'Negocio')

  expect(await registroDe(otra, n.orgId)).toEqual({ role, isActive: true, leftAt: null })
})
