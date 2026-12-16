// hz:be88a847:D1 · Aceptar una invitación (formulario y primera entrada con Google) y «Volver a activarlas» se repiten solas si
// Postgres las corta por un bloqueo mutuo (40P01). El cruce es DE VERDAD: las tres toman la invitación y luego el candado del tope
// de usuarios; un rival los toma al revés y espera más que ellas (`deadlock_timeout`), así la víctima es la acción probada.
import { InvitationStatus, Prisma, StaffRole } from '@prisma/client'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { isDeadlockError, REINTENTO_POR_INTERBLOQUEO } from '@/utils/serializableRetry'
import { lockSeatCap } from '@/services/access/seatCap.service'
import { loginWithGoogle } from '@/services/dashboard/googleOAuth.service'
import { reactivateSeatCapSuspended } from '@/services/dashboard/seatReconciliation.service'
import { acceptInvitation } from '@/services/invitation.service'

// El arnés de integración apaga `logAction`; aquí se cuenta la bitácora de verdad.
jest.mock('@/services/dashboard/activity-log.service', () => jest.requireActual('@/services/dashboard/activity-log.service'))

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

const marca = `cruce${Date.now()}${process.pid}`
const orgs: string[] = []
const venues: string[] = []
let n = 0
const correo = () => `${marca}-${++n}@example.test`

afterEach(() => {
  REINTENTO_POR_INTERBLOQUEO.intentos = 4
  jest.restoreAllMocks()
})

afterAll(async () => {
  const gente = (await prisma.staff.findMany({ where: { email: { startsWith: marca } }, select: { id: true }, take: 100 })).map(s => s.id)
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

async function negocio() {
  const id = `${marca}-${++n}`
  const org = await prisma.organization.create({ data: { name: id, email: `${id}@org.test`, phone: '5550000000' } })
  orgs.push(org.id)
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: id, slug: id, status: 'ACTIVE' } })
  venues.push(venue.id)
  const persona = () => prisma.staff.create({ data: { email: correo(), firstName: 'P', lastName: 'X', active: true, emailVerified: true } })
  const duena = await persona()
  await prisma.staffVenue.create({ data: { staffId: duena.id, venueId: venue.id, role: StaffRole.OWNER, active: true } })
  const invitacion = await prisma.invitation.create({
    data: {
      email: correo(),
      role: StaffRole.WAITER,
      organizationId: org.id,
      venueId: venue.id,
      invitedById: duena.id,
      expiresAt: new Date(Date.now() + 86_400_000),
    },
  })
  return { venueId: venue.id, duena, invitacion, persona }
}

interface Escenario {
  venueId: string
  invitacionId: string
  bitacora: string
  correr: () => Promise<unknown>
  hecho: () => Promise<void>
  nada: () => Promise<void>
}

/**
 * Corre la acción y la mete en un bloqueo mutuo real. Postgres revisa UNA vez por espera: la acción a 1 s, el rival a 2 s. Si la
 * máquina va tan lenta que el círculo se cierra después de la revisión de la acción, la víctima es el rival y no se probó nada: se
 * repite con un escenario nuevo.
 */
async function conCruce(
  armar: () => Promise<Escenario>,
  alGanar?: (rival: Prisma.TransactionClient, venueId: string) => Promise<unknown>,
): Promise<{ a: Escenario; r: PromiseSettledResult<unknown> }> {
  for (let vuelta = 1; ; vuelta++) {
    const a = await armar()
    let corriendo: Promise<PromiseSettledResult<unknown>[]> | undefined
    try {
      await prisma.$transaction(
        async rival => {
          await rival.$executeRawUnsafe(`SET LOCAL deadlock_timeout = '2s'`)
          await lockSeatCap(rival, [a.venueId])
          const [{ pid }] = await rival.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`
          corriendo = Promise.allSettled([a.correr()])
          const limite = Date.now() + 10_000
          for (;;) {
            const [{ c }] = await prisma.$queryRaw<
              { c: number }[]
            >`SELECT count(*)::int AS c FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`
            if (c > 0) break
            if (Date.now() > limite) throw new Error('la acción nunca llegó a esperar el candado del tope')
            await new Promise(r => setTimeout(r, 20))
          }
          // Se cierra el círculo: el rival espera la invitación que la acción ya tiene.
          await rival.$queryRaw`SELECT "id" FROM "Invitation" WHERE "id" = ${a.invitacionId} FOR UPDATE`
          await alGanar?.(rival, a.venueId)
        },
        { timeout: 30_000 },
      )
    } catch (error) {
      await corriendo
      if (!isDeadlockError(error) || vuelta >= 4) throw error
      continue
    }
    return { a, r: (await corriendo!)[0] }
  }
}

async function bitacoras(venueId: string, action: string): Promise<number> {
  for (let i = 0; i < 50; i++) {
    if (await prisma.activityLog.count({ where: { venueId, action } })) break // la de aceptar sale después del commit
    await new Promise(r => setTimeout(r, 50))
  }
  return prisma.activityLog.count({ where: { venueId, action } })
}

const sinRastro = async (email: string) => {
  // La cuenta y su membresía se escriben antes del candado del tope: también se deshacen.
  expect(await prisma.staff.count({ where: { email } })).toBe(0)
}

const ACCIONES: Record<string, () => Promise<Escenario>> = {
  acceptInvitation: async () => {
    const { venueId, invitacion } = await negocio()
    return {
      venueId,
      invitacionId: invitacion.id,
      bitacora: 'INVITATION_ACCEPTED',
      correr: () => acceptInvitation(invitacion.token, { firstName: 'Nueva', lastName: 'X', password: 'Clave-segura-123' }),
      hecho: async () => {
        expect(await prisma.staffVenue.count({ where: { venueId, active: true, staff: { email: invitacion.email } } })).toBe(1)
        expect((await prisma.invitation.findUniqueOrThrow({ where: { id: invitacion.id } })).status).toBe(InvitationStatus.ACCEPTED)
      },
      nada: () => sinRastro(invitacion.email),
    }
  },
  loginWithGoogle: async () => {
    const { venueId, invitacion } = await negocio()
    return {
      venueId,
      invitacionId: invitacion.id,
      bitacora: 'INVITATION_ACCEPTED',
      correr: () => {
        mockCorreoDeGoogle = invitacion.email
        return loginWithGoogle('id-token', false)
      },
      hecho: async () => {
        expect(await prisma.staffVenue.count({ where: { venueId, active: true, staff: { email: invitacion.email } } })).toBe(1)
        expect((await prisma.invitation.findUniqueOrThrow({ where: { id: invitacion.id } })).status).toBe(InvitationStatus.ACCEPTED)
      },
      nada: () => sinRastro(invitacion.email),
    }
  },
  reactivateSeatCapSuspended: async () => {
    const { venueId, duena, invitacion, persona } = await negocio()
    // Sin límite de usuarios: la persona apagada por el tope cabe.
    await prisma.venue.update({ where: { id: venueId }, data: { seatCapExempt: true } })
    const apagada = await prisma.staffVenue.create({
      data: {
        staffId: (await persona()).id,
        venueId,
        role: StaffRole.WAITER,
        active: false,
        endDate: new Date(),
        deactivatedBySeatCap: true,
      },
    })
    return {
      venueId,
      invitacionId: invitacion.id,
      bitacora: 'SEAT_CAP_RESTORED',
      correr: () =>
        reactivateSeatCapSuspended(venueId, {
          actorStaffId: duena.id,
          callerRole: StaffRole.OWNER,
          staffVenueIds: [apagada.id],
        }),
      hecho: async () => {
        expect(await prisma.staffVenue.findUniqueOrThrow({ where: { id: apagada.id } })).toMatchObject({
          active: true,
          deactivatedBySeatCap: false,
        })
      },
      nada: async () => {
        expect(await prisma.staffVenue.findUniqueOrThrow({ where: { id: apagada.id } })).toMatchObject({
          active: false,
          deactivatedBySeatCap: true,
        })
      },
    }
  },
}

describe.each(Object.keys(ACCIONES))('%s contra un bloqueo mutuo real', nombre => {
  it('se repite sola: termina bien, una sola vez y con una sola bitácora', async () => {
    const avisos = jest.spyOn(logger, 'warn')
    const { a, r } = await conCruce(ACCIONES[nombre])
    expect(r).toMatchObject({ status: 'fulfilled' })
    // Hubo cruce de verdad, y fue esta transacción la que se repitió.
    expect(avisos).toHaveBeenCalledWith(expect.stringContaining('40P01'), { etiqueta: nombre, intento: 1 })
    await a.hecho()
    expect(await bitacoras(a.venueId, a.bitacora)).toBe(1)
  })

  it('rojo: sin repetición, el mismo cruce sale como 40P01 y no guarda nada', async () => {
    REINTENTO_POR_INTERBLOQUEO.intentos = 1
    const { a, r } = await conCruce(ACCIONES[nombre])
    expect(r.status).toBe('rejected')
    expect(isDeadlockError((r as PromiseRejectedResult).reason)).toBe(true)
    expect(await prisma.activityLog.count({ where: { venueId: a.venueId, action: a.bitacora } })).toBe(0)
    expect((await prisma.invitation.findUniqueOrThrow({ where: { id: a.invitacionId } })).status).toBe(InvitationStatus.PENDING)
    await a.nada()
  })
})

// Codex r1 #1 y #2: si quien ganó el cruce BORRÓ el negocio, la repetición lo dice y no deja una cuenta sin acceso a nada.
it.each([
  ['acceptInvitation', 410, 'ya no existe'],
  ['loginWithGoogle', 409, 'ya no está disponible'],
])('%s: el cruce lo ganó el borrado del negocio ⇒ %s, y no nace ninguna cuenta', async (nombre, statusCode, mensaje) => {
  const avisos = jest.spyOn(logger, 'warn')
  const { a, r } = await conCruce(ACCIONES[nombre], (rival, venueId) => rival.venue.delete({ where: { id: venueId } }))
  expect(avisos).toHaveBeenCalledWith(expect.stringContaining('40P01'), { etiqueta: nombre, intento: 1 })
  expect(r).toMatchObject({ status: 'rejected', reason: { statusCode, message: expect.stringContaining(mensaje) } })
  await a.nada()
})

// Codex r3 #1: la misma puerta, con el negocio pasado a otra organización. Antes daba acceso a un negocio que ya no es de quien invitó.
it('loginWithGoogle: el cruce lo ganó el traslado a otra organización ⇒ 409, y no nace ninguna cuenta', async () => {
  const id = `${marca}-${++n}-otra`
  const otra = await prisma.organization.create({ data: { name: id, email: `${id}@org.test`, phone: '5550000000' } })
  orgs.push(otra.id)
  const avisos = jest.spyOn(logger, 'warn')
  const { a, r } = await conCruce(ACCIONES.loginWithGoogle, (rival, venueId) =>
    rival.venue.update({ where: { id: venueId }, data: { organizationId: otra.id } }),
  )
  expect(avisos).toHaveBeenCalledWith(expect.stringContaining('40P01'), { etiqueta: 'loginWithGoogle', intento: 1 })
  expect(r).toMatchObject({ status: 'rejected', reason: { statusCode: 409, message: expect.stringContaining('ya no está disponible') } })
  await a.nada()
})
