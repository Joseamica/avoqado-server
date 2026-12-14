/**
 * hz:4f44541a:D13 · Una baja a mano no deja una puerta abierta: ni la marca de «suspendida por cupo» (que revive la ficha al
 * volver a un plan de pago) ni una invitación pendiente (que la revive al aceptarla). Contra Postgres real:
 *   cd Avoqado && AVQ_TREE=<worktree> ./scripts/avq-verify.sh avoqado-server npm run test:integration -- \
 *     --testPathPattern 'superadmin/removidoDeOrganizacion'
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { removeFromOrganization, removeFromVenue, updateVenueAssignment } from '@/services/superadmin/staff.superadmin.service'
import { deleteOrRetainStaffWithH1Provenance } from '@/services/superadmin/staffDeletion.service'
import { getVenueSeatStatus, reactivateSeatCapSuspended } from '@/services/dashboard/seatReconciliation.service'
import { removeTeamMember } from '@/services/dashboard/team.dashboard.service'
import { acceptInvitation } from '@/services/invitation.service'
import { aTiempo, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

const tag = `d13${randomUUID().slice(0, 8)}`
const ORG = cuid()
const ORG_ANTES = cuid() // de donde SOPORTE trasladó una tienda
const s: Record<string, string> = {}
let A = ''
let B = ''
let C = ''
let D = '' // plan Gratis (tope 2): el espacio de «Volver a activarlas»
let n = 0

async function persona(clave: string, role: 'OWNER' | 'MEMBER' = 'MEMBER') {
  s[clave] = (await prisma.staff.create({ data: { email: `${tag}-${clave}@example.test`, firstName: clave, lastName: tag } })).id
  await prisma.staffOrganization.create({ data: { staffId: s[clave], organizationId: ORG, role } })
}

/**
 * Cuándo la suspendió el tope del plan: su endDate, lo que lee la asistencia para no contarle faltas después. Una baja posterior
 * no lo mueve: lo conserva la base (disparador StaffVenue_sella_baja, D19).
 */
const SUSPENDIDA_EL = new Date('2026-12-01T18:00:00.000Z')

/** Prendida en A y suspendida por el tope del plan Gratis en B, como la deja `executeSeatReconciliation`. */
async function prendidaEnAySuspendidaEnB(clave: string) {
  await persona(clave)
  await prisma.staffVenue.create({ data: { staffId: s[clave], venueId: A, role: 'WAITER', pin: `${1000 + ++n}` } })
  await prisma.staffVenue.create({
    data: {
      staffId: s[clave],
      venueId: B,
      role: 'WAITER',
      pin: `${1000 + ++n}`,
      active: false,
      endDate: SUSPENDIDA_EL,
      deactivatedBySeatCap: true,
    },
  })
}

const finDeB = async (clave: string) =>
  (await prisma.staffVenue.findUnique({ where: { staffId_venueId: { staffId: s[clave], venueId: B } }, select: { endDate: true } }))
    ?.endDate

const ficha = (clave: string, venueId: string) =>
  prisma.staffVenue.findUnique({
    where: { staffId_venueId: { staffId: s[clave], venueId } },
    select: { active: true, deactivatedBySeatCap: true },
  })

const idDeFicha = async (clave: string, venueId: string) =>
  (await prisma.staffVenue.findUniqueOrThrow({ where: { staffId_venueId: { staffId: s[clave], venueId } }, select: { id: true } })).id

/** A quiénes enseña el aviso de Equipo como «apagadas por el plan» en esa sucursal. */
const delAviso = async (venueId: string) => (await getVenueSeatStatus(venueId)).suspendedByCap.people.map(p => p.id)

/**
 * La dueña toca «Volver a activarlas» en B (exenta del tope: caben todas) con TODAS las fichas de B en la lista, también la de
 * quien se dio de baja: aunque alguien la mandara (un panel viejo, el MCP), el servidor no la prende (hz:4f44541a:D13, rumbo B).
 */
async function laDuenaLasReactiva(venueId = B) {
  const todas = await prisma.staffVenue.findMany({ where: { venueId }, select: { id: true }, take: 100 })
  return reactivateSeatCapSuspended(venueId, { actorStaffId: s.owner, callerRole: 'OWNER', staffVenueIds: todas.map(f => f.id) })
}

/** La baja ya no sale en el aviso, y «Volver a activarlas» no la prende. */
async function volverAPlanDePago(clave: string) {
  expect(await delAviso(B)).not.toContain(await idDeFicha(clave, B))
  await laDuenaLasReactiva()
}

async function invitacion(
  clave: string,
  venueId: string,
  email = `${tag}-${clave}@example.test`,
  organizationId = ORG,
  permissions?: { inviteToAllVenues: boolean },
) {
  return prisma.invitation.create({
    data: {
      email,
      role: 'WAITER',
      organizationId,
      venueId,
      permissions,
      expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      invitedById: s.owner,
    },
  })
}

beforeAll(async () => {
  await prisma.organization.create({ data: { id: ORG, name: tag, email: `${tag}@example.test`, phone: '5500000000' } })
  await prisma.organization.create({
    data: { id: ORG_ANTES, name: `${tag} antes`, email: `${tag}-antes@example.test`, phone: '5500000000' },
  })
  for (const nombre of ['A', 'B', 'C', 'D']) {
    const id = (
      await prisma.venue.create({
        data: { organizationId: ORG, name: `${tag} ${nombre}`, slug: `${tag}-${nombre.toLowerCase()}`, seatCapExempt: nombre === 'B' },
      })
    ).id
    if (nombre === 'A') A = id
    else if (nombre === 'B') B = id
    else if (nombre === 'C') C = id
    else D = id
  }
  await persona('owner', 'OWNER')
})

afterAll(async () => {
  const staffIds = Object.values(s)
  await prisma.invitation.deleteMany({ where: { organizationId: { in: [ORG, ORG_ANTES] } } })
  await prisma.activityLog.deleteMany({
    where: { OR: [{ organizationId: ORG }, { venueId: { in: [A, B, C] } }, { entityId: { in: staffIds } }] },
  })
  await prisma.staffVenue.deleteMany({ where: { venueId: { in: [A, B, C, D] } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: ORG } })
  await prisma.venue.deleteMany({ where: { organizationId: ORG } })
  await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
  await prisma.organization.deleteMany({ where: { id: { in: [ORG, ORG_ANTES] } } })
  await prisma.$disconnect()
})

describe('🔴 una baja a mano nunca la revive «Volver a activarlas» (hz:4f44541a:D13)', () => {
  it('«Removido de organización»: la ficha suspendida por cupo sigue apagada y sin la marca', async () => {
    await prendidaEnAySuspendidaEnB('sacada')

    await removeFromOrganization(s.sacada, ORG)
    await volverAPlanDePago('sacada')

    expect(await ficha('sacada', A)).toEqual({ active: false, deactivatedBySeatCap: false })
    expect(await ficha('sacada', B)).toEqual({ active: false, deactivatedBySeatCap: false })
    // Su endDate sigue siendo el de la suspensión: moverlo a hoy le contaría faltas en días sin acceso (Codex c1 #3; lo
    // garantiza la base, disparador StaffVenue_sella_baja).
    expect((await finDeB('sacada'))?.toISOString()).toBe(SUSPENDIDA_EL.toISOString())
  })

  it('una baja de ANTES de D13 (membresía apagada, la marca se quedó): volver a un plan de pago no la prende (Codex c1 #5)', async () => {
    await prendidaEnAySuspendidaEnB('bajaVieja')
    // Así la dejaba «Removido de organización» antes de D13: la membresía apagada y la ficha suspendida con la marca.
    await prisma.staffOrganization.update({
      where: { staffId_organizationId: { staffId: s.bajaVieja, organizationId: ORG } },
      data: { isActive: false, leftAt: new Date() },
    })
    await prisma.staffVenue.update({
      where: { staffId_venueId: { staffId: s.bajaVieja, venueId: A } },
      data: { active: false, endDate: new Date(), pin: null, deactivatedBySeatCap: false },
    })

    await volverAPlanDePago('bajaVieja')

    expect((await ficha('bajaVieja', B))?.active).toBe(false)
  })

  it('SUPERADMIN quitar de una sucursal: la suspendida por cupo de esa sucursal sigue apagada', async () => {
    await prendidaEnAySuspendidaEnB('quitadaDeB')

    await removeFromVenue(s.quitadaDeB, B)
    await volverAPlanDePago('quitadaDeB')

    expect(await ficha('quitadaDeB', B)).toEqual({ active: false, deactivatedBySeatCap: false })
    expect((await ficha('quitadaDeB', A))?.active).toBe(true)
  })

  it('borrar la cuenta (conservada para la bitácora): ninguna ficha vuelve', async () => {
    await prendidaEnAySuspendidaEnB('borrada')
    // Con un renglón de la bitácora a su nombre la cuenta se conserva anonimizada, en vez de borrarse con sus fichas.
    await prisma.activityLog.create({
      data: {
        action: 'TEST',
        entity: 'Staff',
        entityId: s.borrada,
        actorType: 'HUMAN',
        staffId: s.borrada,
        actorStaffId: s.borrada,
        organizationId: ORG,
      },
    })

    const { retainedForAudit } = await deleteOrRetainStaffWithH1Provenance(s.borrada)
    await volverAPlanDePago('borrada')

    expect(retainedForAudit).toBe(true)
    expect(await ficha('borrada', B)).toEqual({ active: false, deactivatedBySeatCap: false })
    expect((await finDeB('borrada'))?.toISOString()).toBe(SUSPENDIDA_EL.toISOString())
  })

  it('SUPERADMIN editar la asignación con «inactiva»: la suspendida por cupo sigue apagada (Codex p1 #6)', async () => {
    await prendidaEnAySuspendidaEnB('editadaEnB')

    await updateVenueAssignment(s.editadaEnB, B, { active: false })
    await volverAPlanDePago('editadaEnB')

    expect(await ficha('editadaEnB', B)).toEqual({ active: false, deactivatedBySeatCap: false })
  })

  it('«Desactivar» en Equipo: la suspendida por cupo sale del aviso y no vuelve (Codex p2 #1)', async () => {
    await prendidaEnAySuspendidaEnB('desactivadaEnEquipo')

    await removeTeamMember(B, await idDeFicha('desactivadaEnEquipo', B), 'OWNER')
    await volverAPlanDePago('desactivadaEnEquipo')

    expect(await ficha('desactivadaEnEquipo', B)).toEqual({ active: false, deactivatedBySeatCap: false })
  })

  it('una cuenta apagada no sale en el aviso aunque su ficha conserve la marca (Codex p2 #1)', async () => {
    await prendidaEnAySuspendidaEnB('cuentaApagada')
    await prisma.staff.update({ where: { id: s.cuentaApagada }, data: { active: false } })

    await volverAPlanDePago('cuentaApagada')

    expect((await ficha('cuentaApagada', B))?.active).toBe(false)
  })

  it('regresión: a quien sólo suspendió el tope la dueña sí la vuelve a activar, con su bitácora a nombre de la dueña', async () => {
    await prendidaEnAySuspendidaEnB('soloSuspendida')
    const id = await idDeFicha('soloSuspendida', B)
    expect(await delAviso(B)).toContain(id)

    const r = await laDuenaLasReactiva()

    expect(r.restored).toContain(id)
    expect(await ficha('soloSuspendida', B)).toEqual({ active: true, deactivatedBySeatCap: false })
    const log = await prisma.activityLog.findFirst({ where: { venueId: B, action: 'SEAT_CAP_RESTORED' }, orderBy: { createdAt: 'desc' } })
    expect(log).toMatchObject({ staffId: s.owner, actorStaffId: s.owner, organizationId: ORG })
    expect(log?.data).toMatchObject({ reason: 'OWNER', cap: null })
    expect((log?.data as { restored: string[] }).restored).toContain(id)
  })
})

describe('🔴 «Volver a activarlas» respeta el espacio del plan Gratis (hz:4f44541a:D13, rumbo B)', () => {
  /** Una ficha de D: prendida o suspendida por el tope `minutos` antes. */
  async function fichaEnD(clave: string, suspendidaHaceMin?: number) {
    await persona(clave)
    const suspendida = suspendidaHaceMin !== undefined
    return (
      await prisma.staffVenue.create({
        data: {
          staffId: s[clave],
          venueId: D,
          role: 'WAITER',
          pin: `${1000 + ++n}`,
          ...(suspendida && {
            active: false,
            endDate: new Date(Date.now() - suspendidaHaceMin * 60_000),
            deactivatedBySeatCap: true,
          }),
        },
      })
    ).id
  }
  const prendidasEnD = () => prisma.staffVenue.count({ where: { venueId: D, active: true } })
  const reactivarEnD = (ids: string[]) => reactivateSeatCapSuspended(D, { actorStaffId: s.owner, callerRole: 'OWNER', staffVenueIds: ids })

  it('con 1 prendida y 1 invitación pendiente no cabe nadie; al cancelar la invitación vuelve la más reciente, y repetir no prende a otra', async () => {
    await fichaEnD('dActiva')
    const vieja = await fichaEnD('dVieja', 60)
    const reciente = await fichaEnD('dReciente', 5)
    const inv = await invitacion('dInvitada', D)

    expect((await reactivarEnD([vieja, reciente])).restored).toEqual([])
    expect(await prendidasEnD()).toBe(1)

    await prisma.invitation.update({ where: { id: inv.id }, data: { status: 'REVOKED' } })
    expect((await reactivarEnD([vieja, reciente])).restored).toEqual([reciente])
    expect((await reactivarEnD([vieja, reciente])).restored).toEqual([]) // ya no hay lugar: el segundo clic no prende a nadie
    expect(await prendidasEnD()).toBe(2)
    expect(await delAviso(D)).toEqual([vieja])
  })

  it('🔴 dos clics a la vez con un solo lugar libre prenden a una sola persona', async () => {
    await prisma.staffVenue.updateMany({ where: { venueId: D }, data: { active: false, deactivatedBySeatCap: false } })
    await fichaEnD('dSola')
    const x = await fichaEnD('dX', 10)
    const y = await fichaEnD('dY', 20)

    const [r1, r2] = await Promise.all([reactivarEnD([x, y]), reactivarEnD([x, y])])

    expect(r1.restored.length + r2.restored.length).toBe(1)
    expect(await prendidasEnD()).toBe(2)
  })
})

describe('🔴 «Removido de organización» cancela sus invitaciones pendientes de esa organización (hz:4f44541a:D13)', () => {
  it('la invitación vieja ya no se puede aceptar, aunque su correo traiga otras mayúsculas', async () => {
    await persona('conInvitacion')
    await prisma.staffVenue.create({ data: { staffId: s.conInvitacion, venueId: A, role: 'WAITER' } })
    const vieja = await invitacion('conInvitacion', C, `${tag}-CONINVITACION@Example.TEST`)

    await removeFromOrganization(s.conInvitacion, ORG)

    expect((await prisma.invitation.findUnique({ where: { id: vieja.id } }))?.status).toBe('REVOKED')
    await expect(acceptInvitation(vieja.token, {}, { sesionStaffId: s.conInvitacion })).rejects.toMatchObject({ statusCode: 404 })
    expect(await ficha('conInvitacion', C)).toBeNull()
    expect(
      (await prisma.staffOrganization.findUnique({ where: { staffId_organizationId: { staffId: s.conInvitacion, organizationId: ORG } } }))
        ?.isActive,
    ).toBe(false)
  })

  it('también la invitación a una tienda que SOPORTE trasladó aquí, que guarda la organización de antes (Codex p1 #2)', async () => {
    await persona('conTiendaTrasladada')
    const deAntes = await invitacion('conTiendaTrasladada', C, undefined, ORG_ANTES)

    await removeFromOrganization(s.conTiendaTrasladada, ORG)

    expect((await prisma.invitation.findUnique({ where: { id: deAntes.id } }))?.status).toBe('REVOKED')
  })

  it('regresión: la «a todas las tiendas» de OTRA organización se queda: aceptarla da las de su organización (Codex c1 #1)', async () => {
    await persona('conInvitacionDeOtraOrg')
    const deOtraOrg = await invitacion('conInvitacionDeOtraOrg', C, undefined, ORG_ANTES, { inviteToAllVenues: true })

    await removeFromOrganization(s.conInvitacionDeOtraOrg, ORG)

    expect((await prisma.invitation.findUnique({ where: { id: deOtraOrg.id } }))?.status).toBe('PENDING')
  })

  it('regresión: no toca las invitaciones de otra persona ni las ya aceptadas', async () => {
    await persona('otra')
    await persona('sacadaConAceptada')
    const deOtra = await invitacion('otra', C)
    const aceptada = await invitacion('sacadaConAceptada', A)
    await prisma.invitation.update({ where: { id: aceptada.id }, data: { status: 'ACCEPTED', acceptedAt: new Date() } })

    await removeFromOrganization(s.sacadaConAceptada, ORG)

    expect((await prisma.invitation.findUnique({ where: { id: deOtra.id } }))?.status).toBe('PENDING')
    expect((await prisma.invitation.findUnique({ where: { id: aceptada.id } }))?.status).toBe('ACCEPTED')
  })

  it('regresión: un guion bajo en el correo no alcanza la invitación de otra persona (Codex c2 #1)', async () => {
    // Prisma escribe «sin importar mayúsculas» como ILIKE, donde «_» es cualquier carácter: «con_guion» casaba con «conxguion».
    await persona('con_guion')
    const deOtra = await invitacion('otra', C, `${tag}-conxguion@example.test`)
    const propia = await invitacion('con_guion', C)

    await removeFromOrganization(s.con_guion, ORG)

    expect((await prisma.invitation.findUnique({ where: { id: deOtra.id } }))?.status).toBe('PENDING')
    expect((await prisma.invitation.findUnique({ where: { id: propia.id } }))?.status).toBe('REVOKED')
  })

  it('🔴 si la persona la está aceptando en ese instante, la baja espera (aunque pasen más de 5 s) y la ficha nueva queda apagada', async () => {
    await persona('aceptando')
    await prisma.staffVenue.create({ data: { staffId: s.aceptando, venueId: A, role: 'WAITER' } })
    const inv = await invitacion('aceptando', C)

    // La aceptación, con los mismos pasos que `acceptInvitation`: aparta la invitación, escribe la ficha nueva y la marca
    // aceptada sólo si sigue pendiente. Se queda abierta hasta que la baja esté esperando.
    let soltar: () => void = () => undefined
    const puedeSoltar = new Promise<void>(r => (soltar = r))
    let avisar: (pid: number) => void = () => undefined
    const pidAceptacion = new Promise<number>(r => (avisar = r))
    const aceptacion = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "token" = ${inv.token} AND "status" = 'PENDING' FOR UPDATE`
        await tx.staffVenue.create({ data: { staffId: s.aceptando, venueId: C, role: 'WAITER' } })
        await tx.invitation.updateMany({ where: { id: inv.id, status: 'PENDING' }, data: { status: 'ACCEPTED', acceptedAt: new Date() } })
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`
        avisar(Number(pid))
        await aTiempo(puedeSoltar, 20_000, 'nadie soltó la aceptación')
      },
      { timeout: 30_000 },
    )
    aceptacion.catch(() => undefined)
    let baja: ReturnType<typeof removeFromOrganization> | undefined
    try {
      const pid = await aTiempo(pidAceptacion, 10_000, 'la aceptación no apartó la invitación')
      baja = removeFromOrganization(s.aceptando, ORG)
      baja.catch(() => undefined)
      expect(await esperarBloqueado(prisma, { bloqueadoPor: [pid], consulta: /Invitation/i })).not.toBeNull()
      // Más que los 5 s de una transacción de Prisma sin plazo propio: la baja no debe vencer mientras espera (Codex c1 #4).
      await new Promise(r => setTimeout(r, 6_000))
    } finally {
      soltar()
    }
    await aTiempo(aceptacion, 10_000, 'la aceptación no terminó')
    await aTiempo(baja!, 10_000, 'la baja no terminó')

    expect((await ficha('aceptando', C))?.active).toBe(false)
    expect((await ficha('aceptando', A))?.active).toBe(false)
  })
})
