// Planes libres, B3: el escritor de los contratos locales contra Postgres de verdad — las concesiones que da y quita
// (`venueHasFeatureAccess`), el contrato terminado que no se reabre y dos carreras reales con dos conexiones: un cambio de plan
// que baja el tope mientras alguien acepta una invitación, y el recorte clásico que espera mientras entra una cortesía sin tope.
import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { lockSeatCap, topeDeUsuarios } from '@/services/access/seatCap.service'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import { acceptInvitation } from '@/services/invitation.service'
import { tomarCandadosDelPlan } from '@/services/planesLibres/planQueManda'
import {
  ajustarEquipoEn,
  crearContratoLocal,
  moverFinDelContratoLocal,
  terminarContratoLocal,
  type NuevoContratoLocal,
} from '@/services/planesLibres/contratoLocal.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendInvitationEmail: jest.fn().mockResolvedValue(true), sendTeamInvitation: jest.fn().mockResolvedValue(true) },
}))

const stamp = `${Date.now()}${process.pid}`
const MIN = 60_000
const DIA = 86_400_000
const OFERTA = 900_000 + (Date.now() % 90_000) // una versión propia, con un número que nadie más usa
let n = 0
const unico = (p: string) => `${p}-b3${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], staff: [] as string[], oferta: '', features: [] as string[] }

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicionV2DePrueba() as object, createdById: 'b3-test' },
  })
  ids.oferta = v.id
})

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.invitation.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.session.deleteMany({ where: { staffId: { in: ids.staff } } })
  await prisma.staffVenue.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.staffOrganization.deleteMany({ where: { organizationId: { in: ids.orgs } } })
  await prisma.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  const nuevos = await prisma.staff.findMany({ where: { email: { contains: `b3${stamp}` } }, select: { id: true }, take: 50 })
  await prisma.staff.deleteMany({ where: { id: { in: [...ids.staff, ...nuevos.map(s => s.id)] } } })
  await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  if (ids.features.length) await prisma.feature.deleteMany({ where: { id: { in: ids.features } } })
  await prisma.$disconnect()
})

async function negocio(o: { seatCapExempt?: boolean } = {}) {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  const venue = await prisma.venue.create({
    data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, seatCapExempt: o.seatCapExempt ?? false },
  })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return { venueId: venue.id, orgId: org.id }
}

/** Un equipo activo: la dueña primero, después los demás con su última entrada (el más reciente al final). */
async function equipo(venueId: string, roles: StaffRole[]) {
  const filas = []
  for (const [i, role] of roles.entries()) {
    const s = await prisma.staff.create({
      data: { email: `${unico('p')}@test.mx`, firstName: `P${i}`, lastName: 'X', lastLoginAt: new Date(Date.now() - (10 - i) * MIN) },
    })
    ids.staff.push(s.id)
    filas.push(await prisma.staffVenue.create({ data: { staffId: s.id, venueId, role, active: true } }))
  }
  return filas
}
const activos = (venueId: string) => prisma.staffVenue.count({ where: { venueId, active: true, role: { not: StaffRole.SUPERADMIN } } })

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

function compuerta() {
  let abrir!: () => void
  const abierta = new Promise<void>(r => (abrir = r))
  return { abierta, abrir }
}
const espera = (ms: number) => new Promise(r => setTimeout(r, ms))

const invitacion = (venueId: string, orgId: string, invitedById: string) =>
  prisma.invitation.create({
    data: {
      email: `${unico('inv')}@test.mx`,
      role: StaffRole.WAITER,
      organizationId: orgId,
      venueId,
      invitedById,
      expiresAt: new Date(Date.now() + DIA),
    },
  })

/** Ola 3: lo que retiene una aceptación de invitación en curso (su invitación FOR UPDATE y el candado del tope), en OTRA conexión. */
async function retenerComoAceptacion(venueId: string, invitacionId: string) {
  const tomado = compuerta()
  const suelto = compuerta()
  const retenedor = prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "id" = ${invitacionId} FOR UPDATE`
      await lockSeatCap(tx, [venueId])
      tomado.abrir()
      await suelto.abierta
    },
    { timeout: 20_000 },
  )
  await tomado.abierta
  return async () => {
    suelto.abrir()
    await retenedor
  }
}

describe('las concesiones del contrato local abren y cierran la función', () => {
  it('true con una concesión viva (aún en gracia) y false un minuto después de la gracia', async () => {
    const enGracia = await negocio()
    // Terminó hace 2 días: sus concesiones siguen 1 día más (fin + 3 días de gracia).
    await crear(contrato(enGracia.venueId, { startsAt: new Date(Date.now() - 32 * DIA), endsAt: new Date(Date.now() - 2 * DIA) }))
    expect(await venueHasFeatureAccess(enGracia.venueId, 'LOYALTY_PROGRAM')).toBe(true)

    const vencido = await negocio()
    // Terminó hace 3 días y 1 minuto: su gracia acabó hace un minuto.
    await crear(contrato(vencido.venueId, { startsAt: new Date(Date.now() - 33 * DIA), endsAt: new Date(Date.now() - 3 * DIA - MIN) }))
    const g = await prisma.capabilityGrant.findFirst({ where: { venueId: vencido.venueId, featureCode: 'LOYALTY_PROGRAM' } })
    expect(g!.endsAt.getTime()).toBeLessThan(Date.now())
    expect(await venueHasFeatureAccess(vencido.venueId, 'LOYALTY_PROGRAM')).toBe(false)
  })
})

describe('un contrato terminado no se reabre', () => {
  it('extender una PRUEBA terminada → 409 CONTRATO_TERMINADO y sus concesiones siguen recortadas', async () => {
    const { venueId } = await negocio()
    const c = await crear(contrato(venueId))
    const corte = new Date()
    await prisma.$transaction(tx => terminarContratoLocal(tx, c.id, corte))

    await expect(
      prisma.$transaction(tx => moverFinDelContratoLocal(tx, c.id, new Date(Date.now() + 60 * DIA), c.revision)),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CONTRATO_TERMINADO' })
    const concesiones = await prisma.capabilityGrant.findMany({ where: { localContractId: c.id }, take: 10 })
    expect(concesiones).toHaveLength(2)
    expect(concesiones.every(g => g.endsAt.getTime() === corte.getTime())).toBe(true)
    expect(await venueHasFeatureAccess(venueId, 'LOYALTY_PROGRAM')).toBe(false)
  })
})

describe('carreras reales (dos conexiones)', () => {
  it('aceptar una invitación mientras otro cambio baja el tope y recorta: los dos terminan, sin deadlock, equipo dentro del tope', async () => {
    const { venueId, orgId } = await negocio()
    const [duena] = await equipo(venueId, [StaffRole.OWNER, StaffRole.WAITER])
    const ilimitada = await crear(contrato(venueId, { tipo: 'CORTESIA', seatCap: null }))
    const inv = await prisma.invitation.create({
      data: {
        email: `${unico('nueva')}@test.mx`,
        role: StaffRole.WAITER,
        organizationId: orgId,
        venueId,
        invitedById: duena.staffId,
        expiresAt: new Date(Date.now() + DIA),
      },
    })

    const c = compuerta()
    let tope: number | null = -1
    const cambio = prisma.$transaction(
      async tx => {
        await tomarCandadosDelPlan(tx, venueId, { esperar: true })
        await terminarContratoLocal(tx, ilimitada.id, new Date())
        await crearContratoLocal(tx, contrato(venueId, { tipo: 'PREPAGO', seatCap: 2 }))
        tope = await topeDeUsuarios(venueId, new Date(), tx)
        await ajustarEquipoEn(tx, venueId, { cap: tope })
        await c.abierta
      },
      { timeout: 20_000 },
    )
    await espera(300) // el cambio ya tiene los candados
    const aceptar = acceptInvitation(inv.token, { firstName: 'Nueva', lastName: 'X', password: 'Prueba12345' })
    await espera(500) // la aceptación quedó esperando la invitación
    c.abrir()

    const [r1, r2] = await Promise.allSettled([cambio, aceptar])
    expect(r1.status).toBe('fulfilled')
    // La aceptación termina: o entró antes del recorte, o encontró su invitación ya revocada. Nunca un deadlock.
    if (r2.status === 'rejected') expect(String((r2.reason as Error).message)).not.toMatch(/deadlock/i)
    expect(tope).toBe(2)
    const pendientes = await prisma.invitation.count({ where: { venueId, status: 'PENDING' } })
    expect((await activos(venueId)) + pendientes).toBeLessThanOrEqual(2)
  }, 30_000)

  it('el recorte clásico que espera las invitaciones mientras entra una cortesía sin tope no apaga a nadie', async () => {
    const { venueId } = await negocio()
    await equipo(venueId, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER]) // Gratis = 2: sobran 2

    const c = compuerta()
    const cortesia = prisma.$transaction(
      async tx => {
        await tomarCandadosDelPlan(tx, venueId, { esperar: true })
        await crearContratoLocal(tx, contrato(venueId, { tipo: 'CORTESIA', seatCap: null }))
        await c.abierta
      },
      { timeout: 20_000 },
    )
    await espera(300)
    const recorte = executeSeatReconciliation(venueId) // el paso a Gratis llega en este momento
    await espera(500)
    c.abrir()

    await expect(cortesia).resolves.toBeUndefined()
    await expect(recorte).resolves.toBe(0)
    expect(await activos(venueId)).toBe(4)
  }, 30_000)

  // Ola 3 (Codex b1b r3 #3): un negocio exento no tiene nada que recortar: sale antes de la transacción, como develop.
  it('🔴 el recorte de un negocio exento devuelve 0 al instante aunque una aceptación retenga su invitación', async () => {
    const { venueId, orgId } = await negocio({ seatCapExempt: true })
    const [duena] = await equipo(venueId, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER])
    const soltar = await retenerComoAceptacion(venueId, (await invitacion(venueId, orgId, duena.staffId)).id)
    try {
      const t0 = Date.now()
      await expect(executeSeatReconciliation(venueId)).resolves.toBe(0)
      expect(Date.now() - t0).toBeLessThan(2_000)
    } finally {
      await soltar()
    }
    expect(await activos(venueId)).toBe(4)
  }, 30_000)
})

// Ola 11 (Codex b1d r11 #2): con un contrato vivo cuya versión no se puede leer, quien escribe el tier o recorta el equipo no decide con
// esa lectura: lanza LECTURA_INCOMPLETA y no escribe nada (quien lo llama lo repite después).
describe('ola 11 · ni el tier ni el recorte con una lectura incompleta', () => {
  const SIN_VERSION = 2_000_000_000 - 2 - (Number(stamp.slice(-6)) % 1_000_000)
  /** Un negocio marcado, con la copia en PRO y una cortesía sin tope viva que nombra una versión que no existe. */
  async function conCortesiaIlegible() {
    const { venueId } = await negocio()
    await prisma.contratoLocal.create({
      data: {
        ...contrato(venueId, { tipo: 'CORTESIA', ofertaNumero: SIN_VERSION, seatCap: null }),
        startsAt: new Date(Date.now() - DIA),
        inicioProcesadoEn: new Date(),
      },
    })
    await prisma.venue.update({ where: { id: venueId }, data: { conContratosNuevos: true, planTier: 'PRO' } })
    return venueId
  }
  const incompleta = { code: 'LECTURA_INCOMPLETA' }

  it('crear otro contrato (su sincronización del tier) lanza y no escribe ni el contrato ni el tier', async () => {
    const venueId = await conCortesiaIlegible()
    await expect(crear(contrato(venueId, { tipo: 'PREPAGO', startsAt: new Date(Date.now() + DIA) }))).rejects.toMatchObject(incompleta)
    expect(await prisma.contratoLocal.count({ where: { venueId } })).toBe(1)
    expect((await prisma.venue.findUniqueOrThrow({ where: { id: venueId } })).planTier).toBe('PRO')
  })

  it('el recorte del equipo lanza y no apaga a nadie', async () => {
    const venueId = await conCortesiaIlegible()
    await equipo(venueId, [StaffRole.OWNER, StaffRole.WAITER, StaffRole.WAITER, StaffRole.CASHIER]) // con Gratis sobrarían 2
    await expect(executeSeatReconciliation(venueId)).rejects.toMatchObject(incompleta)
    expect(await activos(venueId)).toBe(4)
  })
})
