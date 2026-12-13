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
import { reactivateSeatCapDeactivated, reactivateSeatCapDeactivatedUpTo } from '@/services/dashboard/seatReconciliation.service'
import { acceptInvitation } from '@/services/invitation.service'
import { aTiempo, esperarBloqueado } from '@tests/__helpers__/candadosDePostgres'

const tag = `d13${randomUUID().slice(0, 8)}`
const ORG = cuid()
const ORG_ANTES = cuid() // de donde SOPORTE trasladó una tienda
const s: Record<string, string> = {}
let A = ''
let B = ''
let C = ''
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

/** Las dos formas de volver a un plan de pago: Pro/Premium (todas) y Básico (hasta su tope). */
async function volverAPlanDePago() {
  await reactivateSeatCapDeactivated(B)
  await reactivateSeatCapDeactivatedUpTo(B, 50)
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
  for (const nombre of ['A', 'B', 'C']) {
    const id = (
      await prisma.venue.create({ data: { organizationId: ORG, name: `${tag} ${nombre}`, slug: `${tag}-${nombre.toLowerCase()}` } })
    ).id
    if (nombre === 'A') A = id
    else if (nombre === 'B') B = id
    else C = id
  }
  await persona('owner', 'OWNER')
})

afterAll(async () => {
  const staffIds = Object.values(s)
  await prisma.invitation.deleteMany({ where: { organizationId: { in: [ORG, ORG_ANTES] } } })
  await prisma.activityLog.deleteMany({
    where: { OR: [{ organizationId: ORG }, { venueId: { in: [A, B, C] } }, { entityId: { in: staffIds } }] },
  })
  await prisma.staffVenue.deleteMany({ where: { venueId: { in: [A, B, C] } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: ORG } })
  await prisma.venue.deleteMany({ where: { organizationId: ORG } })
  await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
  await prisma.organization.deleteMany({ where: { id: { in: [ORG, ORG_ANTES] } } })
  await prisma.$disconnect()
})

describe('🔴 una baja a mano nunca la revive volver a un plan de pago (hz:4f44541a:D13)', () => {
  it('«Removido de organización»: la ficha suspendida por cupo sigue apagada y sin la marca', async () => {
    await prendidaEnAySuspendidaEnB('sacada')

    await removeFromOrganization(s.sacada, ORG)
    await volverAPlanDePago()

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

    await volverAPlanDePago()

    expect((await ficha('bajaVieja', B))?.active).toBe(false)
  })

  it('SUPERADMIN quitar de una sucursal: la suspendida por cupo de esa sucursal sigue apagada', async () => {
    await prendidaEnAySuspendidaEnB('quitadaDeB')

    await removeFromVenue(s.quitadaDeB, B)
    await volverAPlanDePago()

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
    await volverAPlanDePago()

    expect(retainedForAudit).toBe(true)
    expect(await ficha('borrada', B)).toEqual({ active: false, deactivatedBySeatCap: false })
    expect((await finDeB('borrada'))?.toISOString()).toBe(SUSPENDIDA_EL.toISOString())
  })

  it('SUPERADMIN editar la asignación con «inactiva»: la suspendida por cupo sigue apagada (Codex p1 #6)', async () => {
    await prendidaEnAySuspendidaEnB('editadaEnB')

    await updateVenueAssignment(s.editadaEnB, B, { active: false })
    await volverAPlanDePago()

    expect(await ficha('editadaEnB', B)).toEqual({ active: false, deactivatedBySeatCap: false })
  })

  it('regresión: a quien sí suspendió el tope (sin baja a mano) volver a un plan de pago lo prende', async () => {
    await prendidaEnAySuspendidaEnB('soloSuspendida')

    await reactivateSeatCapDeactivated(B)

    expect(await ficha('soloSuspendida', B)).toEqual({ active: true, deactivatedBySeatCap: false })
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
