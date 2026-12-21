/**
 * Planes libres, B5 (E1 y E3): la prueba local sin tarjeta contra Postgres de verdad.
 *
 * - El alta (E1) se cierra con su PRUEBA en la MISMA transacción; si la escritura truena, no se cierra.
 * - Carreras reales con dos conexiones: la aceptación híbrida del mismo negocio (sus dos primeras sentencias, copiadas de
 *   `autorizarObligacionNueva`: candado de obligaciones SIN esperar y luego la organización), enviar y aceptar una invitación, y dos
 *   llamadas con llaves distintas. Nunca un deadlock y un solo ganador.
 * - La conversión de demo (E3) por la ruta HTTP real: con una liga válida, el cambio de estado y la PRUEBA van juntos; una inválida da
 *   409 y la demo sigue igual; sin `planId`, como hoy.
 *
 * El puntero de la oferta vigente es global: se guarda al empezar y se restaura al final. La versión de esta suite es propia (un número
 * que nadie más usa) y se publica sólo mientras corre.
 */
let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: new Proxy({}, { get: (_t, k) => (k === 'then' ? undefined : async () => true) }),
}))
jest.mock(
  '@/services/resend.service',
  () => new Proxy({ __esModule: true }, { get: (t, k) => (k in t ? (t as any)[k] : async () => true) }),
)
jest.mock('@/services/superadmin/kycReview.service', () => ({
  ...jest.requireActual('@/services/superadmin/kycReview.service'),
  notifySuperadminsNewKycSubmission: jest.fn().mockResolvedValue(undefined),
}))
// D8 (parada 3): lo que Stripe todavía puede cobrar se simula SÓLO donde la prueba lo pone; si no, el inventario de verdad (estos
// negocios no tienen nada ligado a Stripe, así que no le habla).
const mockInventario = jest.fn()
jest.mock('@/services/access/inventarioDeObligaciones', () => {
  const real = jest.requireActual('@/services/access/inventarioDeObligaciones')
  return { ...real, inventarioDeObligaciones: (...a: unknown[]) => mockInventario(...a) }
})
const conUnPlanQueStripeCobra = () =>
  mockInventario.mockResolvedValueOnce({
    vivas: [{ subscriptionId: 'sub_suspendido', proyecciones: [{ tipo: 'PLAN', tier: 'PRO' }] }],
    detalle: {},
    conCambiosProgramados: [],
    clientes: [],
  })

import jwt from 'jsonwebtoken'
import request from 'supertest'
import { StaffRole } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import * as contratoLocalService from '@/services/planesLibres/contratoLocal.service'
import { empezarPruebaLocal } from '@/services/planesLibres/pruebaLocal.service'
import { llaveDeCancelarElPlan } from '@/services/planesLibres/planQueManda'
import { acceptInvitation } from '@/services/invitation.service'
import { inviteTeamMember } from '@/services/dashboard/team.dashboard.service'
import { executeSeatReconciliation } from '@/services/dashboard/seatReconciliation.service'
import type { PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

const app = require('../../../src/app').default

jest.setTimeout(60_000)

const stamp = `${Date.now().toString(36)}${process.pid}`.toLowerCase()
const OFERTA = 800_000 + (Date.now() % 90_000)
const LIGA = `liga-b5-${stamp}`
const DIA = 86_400_000
let n = 0
const unico = (p: string) => `${p}-b5${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], staff: [] as string[], version: '' }
let punteroOriginal: { currentVersionId: string | null; revision: number } | null = null
let preparada = false

/** La v2 de la suite: Básico (sin tarjeta, 30 días), un OCULTO con su liga (14 días) y uno sin días; Pro y Premium piden tarjeta. */
function definicion(): PlanOfferDefinitionV2 {
  const d = definicionV2DePrueba()
  const basico = d.planes.find(p => p.id === 'BASICO_2')!
  const oculto = { ...basico, id: 'OCULTO_B5', displayName: 'Oculto', estado: 'OCULTO' as const, trialDays: 14, ligaToken: LIGA }
  const sinDias = { ...basico, id: 'SIN_DIAS', displayName: 'Sin días', trialDays: 0 }
  const planes = [d.planes[0], basico, oculto, sinDias, ...d.planes.slice(2)].map((p, rango) => ({ ...p, rango }))
  return { schemaVersion: 2, planes }
}

const apuntarA = (currentVersionId: string | null, revision: number) =>
  prisma.planOfferPointer.upsert({
    where: { id: 'vigente' },
    create: { id: 'vigente', currentVersionId, revision },
    update: { currentVersionId, revision },
  })

beforeAll(async () => {
  if (!/test/i.test(new URL(process.env.TEST_DATABASE_URL!).pathname)) throw new Error('Disposable DB required')
  const p = await prisma.planOfferPointer.findUnique({ where: { id: 'vigente' } })
  punteroOriginal = p ? { currentVersionId: p.currentVersionId, revision: p.revision } : null
  const v = await prisma.planOfferVersion.create({
    data: {
      status: 'PUBLISHED',
      number: OFERTA,
      definition: definicion() as object,
      createdById: 'b5-test',
      publishedById: 'b5-test',
      publishedAt: new Date(),
    },
  })
  ids.version = v.id
  preparada = true
  await apuntarA(v.id, OFERTA)
})

afterAll(async () => {
  if (!preparada) return
  const errores: string[] = []
  const paso = async (que: string, fn: () => Promise<unknown>) => {
    try {
      await fn()
    } catch (e) {
      errores.push(`${que}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  await paso('puntero', async () =>
    punteroOriginal ? apuntarA(punteroOriginal.currentVersionId, punteroOriginal.revision) : prisma.planOfferPointer.deleteMany({}),
  )
  await paso('bitácora', () =>
    prisma.activityLog.deleteMany({ where: { OR: [{ venueId: { in: ids.venues } }, { organizationId: { in: ids.orgs } }] } }),
  )
  await paso('invitaciones', () => prisma.invitation.deleteMany({ where: { organizationId: { in: ids.orgs } } }))
  // La cotización de una compra es inmutable (trigger, también al borrar): se apaga sólo en esta transacción, como reglaUnica.
  await paso('compras', () =>
    prisma.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL session_replication_role = replica`
      await tx.hybridPurchase.deleteMany({ where: { venueId: { in: ids.venues } } })
    }),
  )
  await paso('concesiones', () => prisma.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } }))
  await paso('contratos', () => prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } }))
  const nuevos = await prisma.staff.findMany({ where: { email: { contains: `b5${stamp}` } }, select: { id: true }, take: 100 })
  const personas = [...ids.staff, ...nuevos.map(s => s.id)]
  await paso('sesiones', () => prisma.session.deleteMany({ where: { staffId: { in: personas } } }))
  await paso('equipo', () => prisma.staffVenue.deleteMany({ where: { venueId: { in: ids.venues } } }))
  await paso('membresías', () => prisma.staffOrganization.deleteMany({ where: { organizationId: { in: ids.orgs } } }))
  await paso('progreso', () => prisma.onboardingProgress.deleteMany({ where: { organizationId: { in: ids.orgs } } }))
  await paso('clientes', () => prisma.customer.deleteMany({ where: { venueId: { in: ids.venues } } }))
  await paso('planes clásicos', () => prisma.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } }))
  await paso('negocios', () => prisma.venue.deleteMany({ where: { id: { in: ids.venues } } }))
  if (featuresCreadas.length) await paso('funciones', () => prisma.feature.deleteMany({ where: { id: { in: featuresCreadas } } }))
  await paso('organizaciones', () => prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } }))
  await paso('personas', () => prisma.staff.deleteMany({ where: { id: { in: personas } } }))
  await paso('versión', () => prisma.planOfferVersion.delete({ where: { id: ids.version } }))
  await prisma.$disconnect()
  if (errores.length) throw new Error(`Limpieza incompleta: ${errores.join(' · ')}`)
})

beforeEach(() => {
  mockListos = true
  jest.restoreAllMocks()
  mockInventario.mockReset().mockImplementation(jest.requireActual('@/services/access/inventarioDeObligaciones').inventarioDeObligaciones)
})

/** Una dueña con su organización, su negocio (ONBOARDING o TRIAL), su lugar de dueña y su alta con los términos aceptados. */
async function sembrar(status: 'ONBOARDING' | 'TRIAL' = 'ONBOARDING') {
  const id = unico('neg')
  const org = await prisma.organization.create({ data: { name: `Org ${id}`, email: `${id}@example.test`, phone: '5550000000' } })
  ids.orgs.push(org.id)
  const duena = await prisma.staff.create({ data: { email: `${unico('duena')}@example.test`, firstName: 'Dueña', lastName: 'Prueba' } })
  ids.staff.push(duena.id)
  await prisma.staffOrganization.create({ data: { staffId: duena.id, organizationId: org.id, role: 'OWNER', isPrimary: true } })
  const venue = await prisma.venue.create({ data: { organizationId: org.id, name: `Negocio ${id}`, slug: id, status } })
  ids.venues.push(venue.id)
  await prisma.staffVenue.create({ data: { staffId: duena.id, venueId: venue.id, role: StaffRole.OWNER, active: true } })
  await prisma.onboardingProgress.create({
    data: { organizationId: org.id, completedSteps: [], wizardVersion: 2, v2SetupData: {}, termsAcceptedAt: new Date() },
  })
  const token = jwt.sign({ sub: duena.id, orgId: org.id, venueId: venue.id, role: 'OWNER' }, process.env.ACCESS_TOKEN_SECRET as string, {
    expiresIn: '1h',
  })
  return { orgId: org.id, venueId: venue.id, staffId: duena.id, token }
}
type Negocio = Awaited<ReturnType<typeof sembrar>>

const featuresCreadas: string[] = []
const empezar = (a: Negocio, planId = 'BASICO_2', extra: { clientKey?: string; ligaToken?: string } = {}) =>
  empezarPruebaLocal(a.orgId, a.staffId, { planId, clientKey: extra.clientKey ?? unico('llave'), ligaToken: extra.ligaToken })
const pruebas = (venueId: string) => prisma.contratoLocal.findMany({ where: { venueId, tipo: 'PRUEBA' }, take: 5 })

async function estadoDelAlta(a: Negocio) {
  const [p, o, v] = await Promise.all([
    prisma.onboardingProgress.findUnique({ where: { organizationId: a.orgId }, select: { completedAt: true } }),
    prisma.organization.findUnique({ where: { id: a.orgId }, select: { onboardingCompletedAt: true } }),
    prisma.venue.findUnique({ where: { id: a.venueId }, select: { status: true } }),
  ])
  return { progreso: p?.completedAt ?? null, organizacion: o?.onboardingCompletedAt ?? null, venue: v?.status }
}
const altaAbierta = { progreso: null, organizacion: null, venue: 'ONBOARDING' }

function compuerta() {
  let abrir!: () => void
  const abierta = new Promise<void>(r => (abrir = r))
  return { abierta, abrir }
}
const espera = (ms: number) => new Promise(r => setTimeout(r, ms))

/** La prueba se detiene DENTRO de su transacción (ya con el candado de obligaciones y la organización), antes de escribir. */
function detenerLaPrueba() {
  const real = contratoLocalService.crearContratoLocal
  const llego = compuerta()
  const suelta = compuerta()
  jest.spyOn(contratoLocalService, 'crearContratoLocal').mockImplementation(async (tx, c) => {
    llego.abrir()
    await suelta.abierta
    return real(tx, c)
  })
  return { llego: llego.abierta, soltar: suelta.abrir }
}

/** Ola 3: retiene `plan-cancel-intent` en OTRA conexión (como «Terminar/Reactivar mi Pro» hablando con Stripe) mientras corre `fn`. */
async function conCandadoDeCancelarRetenido(venueId: string, fn: () => Promise<void>) {
  const tomado = compuerta()
  const suelto = compuerta()
  const retenedor = prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${llaveDeCancelarElPlan(venueId)}, 0))::text`
      tomado.abrir()
      await suelto.abierta
    },
    { timeout: 30_000 },
  )
  await tomado.abierta
  try {
    await fn()
  } finally {
    suelto.abrir()
    await retenedor
  }
}
const auditoriasDeLaPrueba = (venueId: string) => prisma.activityLog.count({ where: { venueId, action: 'PLAN_LOCAL_CREADO' } })

/** Las dos primeras sentencias de la aceptación híbrida (`autorizarObligacionNueva`, tipo HYBRID), con su compra pendiente. */
function aceptacionHibrida(a: Negocio, retener?: Promise<void>) {
  return prisma.$transaction(
    async tx => {
      const [candado] = await tx.$queryRaw<{ tomado: boolean }[]>`
        SELECT pg_try_advisory_xact_lock(hashtext(${`stripe-obligaciones:${a.venueId}`})) AS tomado`
      if (!candado?.tomado) return 'PURCHASE_IN_PROGRESS' as const
      const org = await tx.$queryRaw<{ id: string }[]>`
        SELECT o.id FROM "Organization" o JOIN "Venue" v ON v."organizationId" = o.id
        WHERE v.id = ${a.venueId} AND o."onboardingCompletedAt" IS NULL FOR UPDATE OF o`
      if (!org.length) return 'ALTA_YA_CERRADA' as const
      await tx.hybridPurchase.create({
        data: {
          venueId: a.venueId,
          quotedById: a.staffId,
          quote: {},
          quoteHash: 'b5',
          quoteExpiresAt: new Date(Date.now() + DIA),
          status: 'ACCEPTED',
        },
      })
      if (retener) await retener
      return 'ACEPTADA' as const
    },
    { timeout: 20_000 },
  )
}

describe('E1 · el alta con la prueba local', () => {
  it('cierra el alta y escribe la PRUEBA juntas: plan, funciones, usuarios, número de la vigente y 30 días', async () => {
    const a = await sembrar()
    const antes = Date.now()
    const r = await empezar(a)

    expect(r.yaExistia).toBe(false)
    const [c] = await pruebas(a.venueId)
    expect(c).toMatchObject({
      planId: 'BASICO_2',
      ofertaNumero: OFERTA,
      featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
      seatCap: 3,
      creadoPorId: a.staffId,
    })
    expect(c.startsAt.getTime()).toBeGreaterThanOrEqual(antes - 1000)
    expect(c.endsAt.getTime() - c.startsAt.getTime()).toBe(30 * DIA)
    const e = await estadoDelAlta(a)
    expect(e.progreso).not.toBeNull()
    expect(e.organizacion).not.toBeNull()
    expect(e.venue).toBe('ACTIVE')
    expect(await prisma.activityLog.count({ where: { venueId: a.venueId, action: 'PLAN_LOCAL_CREADO' } })).toBe(1)

    // Repetida después (otra llave, el alta ya terminada): la misma, sin mover el plazo.
    const otra = await empezar(a, 'BASICO_2', { clientKey: unico('otra') })
    expect(otra).toMatchObject({ yaExistia: true, contrato: { id: c.id, endsAt: c.endsAt } })
    expect(await pruebas(a.venueId)).toHaveLength(1)
  })

  it('dos llamadas a la vez con llaves distintas → UNA sola PRUEBA, la misma fecha para las dos', async () => {
    const a = await sembrar()
    const [r1, r2] = await Promise.all([empezar(a), empezar(a)])
    expect(r1.contrato.id).toBe(r2.contrato.id)
    expect(r1.contrato.endsAt.getTime()).toBe(r2.contrato.endsAt.getTime())
    expect([r1.yaExistia, r2.yaExistia].sort()).toEqual([false, true])
    expect(await pruebas(a.venueId)).toHaveLength(1)
  })

  it('🔴 si escribir la PRUEBA truena, el alta NO se cierra (todo-o-nada)', async () => {
    const a = await sembrar()
    jest.spyOn(contratoLocalService, 'crearContratoLocal').mockRejectedValueOnce(new Error('falla inyectada'))
    await expect(empezar(a)).rejects.toThrow('falla inyectada')
    expect(await estadoDelAlta(a)).toEqual(altaAbierta)
    expect(await pruebas(a.venueId)).toHaveLength(0)
  })

  // D8 (Codex b1b r4 #2): la prueba ya no intenta el candado de «Reactivar mi Pro»: con un plan que Stripe pueda cobrar no se da.
  it('🔴 con «Reactivar mi Pro» en curso, la prueba se escribe igual y el alta se cierra (ni espera ni 409)', async () => {
    const a = await sembrar()
    await conCandadoDeCancelarRetenido(a.venueId, async () => {
      await expect(empezar(a)).resolves.toMatchObject({ yaExistia: false })
    })
    expect(await pruebas(a.venueId)).toHaveLength(1)
    expect((await estadoDelAlta(a)).venue).toBe('ACTIVE')
  })

  it('interruptor apagado → 409 PLANES_LIBRES_APAGADO y nada cambia', async () => {
    const a = await sembrar()
    mockListos = false
    await expect(empezar(a)).rejects.toMatchObject({ statusCode: 409, code: 'PLANES_LIBRES_APAGADO' })
    expect(await estadoDelAlta(a)).toEqual(altaAbierta)
  })

  it('interruptor prendido pero la vigente es el respaldo (sin v2) → 409 PLANES_LIBRES_APAGADO', async () => {
    const a = await sembrar()
    await apuntarA(null, OFERTA)
    try {
      await expect(empezar(a)).rejects.toMatchObject({ statusCode: 409, code: 'PLANES_LIBRES_APAGADO' })
    } finally {
      await apuntarA(ids.version, OFERTA)
    }
    expect(await estadoDelAlta(a)).toEqual(altaAbierta)
  })

  it.each([
    ['PRO', 'pide tarjeta, 30 días'],
    ['SIN_DIAS', '0 días: la fecha chocaría con el CHECK endsAt > startsAt'],
  ])('%s (%s) → 409 PLAN_SIN_PRUEBA_LOCAL, sin llegar al escritor ni al CHECK de la fecha', async planId => {
    const a = await sembrar()
    const escritor = jest.spyOn(contratoLocalService, 'crearContratoLocal')
    await expect(empezar(a, planId)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_SIN_PRUEBA_LOCAL' })
    expect(escritor).not.toHaveBeenCalled()
    expect(await estadoDelAlta(a)).toEqual(altaAbierta)
  })

  it('un plan OCULTO sólo con SU liga: sin liga u otra → el mismo 409 PLAN_FUERA_DE_VENTA; con la suya → 14 días', async () => {
    const a = await sembrar()
    for (const ligaToken of [undefined, 'otra-liga']) {
      await expect(empezar(a, 'OCULTO_B5', { ligaToken })).rejects.toMatchObject({
        statusCode: 409,
        code: 'PLAN_FUERA_DE_VENTA',
        message: 'Este plan no está disponible por ahora. Escríbenos',
      })
    }
    const r = await empezar(a, 'OCULTO_B5', { ligaToken: LIGA })
    expect(r.contrato.planId).toBe('OCULTO_B5')
    expect(r.contrato.endsAt.getTime() - r.contrato.startsAt.getTime()).toBe(14 * DIA)
  })

  it('por HTTP: la ruta valida en español y contesta la prueba; con el interruptor apagado, 409', async () => {
    const a = await sembrar()
    const ruta = `/api/v1/onboarding/organizations/${a.orgId}/v2/start-local-trial`
    const auth = { Authorization: `Bearer ${a.token}` }

    const malo = await request(app).post(ruta).set(auth).send({ planId: 'BASICO_2', clientKey: 'corta' })
    expect(malo.status).toBe(400)
    expect(JSON.stringify(malo.body)).toContain('La llave de la petición no es válida.')

    mockListos = false
    const apagado = await request(app)
      .post(ruta)
      .set(auth)
      .send({ planId: 'BASICO_2', clientKey: unico('llave') })
    expect(apagado.status).toBe(409)
    expect(apagado.body).toMatchObject({ code: 'PLANES_LIBRES_APAGADO', message: 'Esta forma de empezar todavía no está disponible.' })

    mockListos = true
    const ok = await request(app)
      .post(ruta)
      .set(auth)
      .send({ planId: 'BASICO_2', clientKey: unico('llave'), language: 'en' })
    expect(ok.status).toBe(200)
    expect(ok.body.data).toMatchObject({ yaExistia: false, prueba: { planId: 'BASICO_2' } })
    // Codex D2 código r3 #5: el SERVIDOR cerró el alta: guarda el idioma del asistente, como «Entrar a Avoqado».
    expect(await prisma.venue.findUnique({ where: { id: a.venueId }, select: { language: true } })).toEqual({ language: 'en' })
    const otroIdioma = await request(app)
      .post(ruta)
      .set(auth)
      .send({ planId: 'BASICO_2', clientKey: unico('llave'), language: 'fr' })
    expect(otroIdioma.status).toBe(400)
  })
})

describe('E1 · carreras reales (dos conexiones)', () => {
  it('🔴 la aceptación híbrida llega primero y retiene: la prueba espera su candado y luego ve la compra pendiente → un solo ganador', async () => {
    const a = await sembrar()
    const retener = compuerta()
    const hibrida = aceptacionHibrida(a, retener.abierta)
    await espera(300) // la híbrida ya tiene el candado de obligaciones y la organización
    const prueba = empezar(a)
    await espera(500) // la prueba quedó esperando el candado de obligaciones
    retener.abrir()

    const [h, p] = await Promise.allSettled([hibrida, prueba])
    expect(h).toEqual({ status: 'fulfilled', value: 'ACEPTADA' })
    expect(p.status).toBe('rejected')
    expect((p as PromiseRejectedResult).reason).toMatchObject({ statusCode: 409, code: 'HYBRID_ACTIVATION_PENDING' })
    expect(await pruebas(a.venueId)).toHaveLength(0)
    expect(await estadoDelAlta(a)).toEqual(altaAbierta)
  })

  it('🔴 la prueba llega primero y retiene: la híbrida no espera (PURCHASE_IN_PROGRESS) y la prueba termina → un solo ganador', async () => {
    const a = await sembrar()
    const alto = detenerLaPrueba()
    const prueba = empezar(a)
    await alto.llego // la prueba ya tiene obligaciones + organización
    const h = await aceptacionHibrida(a)
    alto.soltar()

    expect(h).toBe('PURCHASE_IN_PROGRESS')
    await expect(prueba).resolves.toMatchObject({ yaExistia: false })
    expect(await prisma.hybridPurchase.count({ where: { venueId: a.venueId } })).toBe(0)
    expect((await estadoDelAlta(a)).venue).toBe('ACTIVE')
  })

  it('enviar una invitación mientras la prueba retiene sus candados: las dos terminan, sin deadlock', async () => {
    const a = await sembrar()
    const alto = detenerLaPrueba()
    const prueba = empezar(a)
    await alto.llego
    const invitar = inviteTeamMember(a.venueId, a.staffId, {
      email: `${unico('nueva')}@example.test`,
      firstName: 'Nueva',
      lastName: 'Persona',
      role: StaffRole.WAITER,
    })
    await espera(500)
    alto.soltar()

    const [p, i] = await Promise.allSettled([prueba, invitar])
    expect(p.status).toBe('fulfilled')
    expect(i.status).toBe('fulfilled')
    expect(await prisma.invitation.count({ where: { venueId: a.venueId, status: 'PENDING' } })).toBe(1)
  })

  it('aceptar una invitación mientras la prueba retiene sus candados: las dos terminan, sin deadlock', async () => {
    const a = await sembrar()
    const inv = await prisma.invitation.create({
      data: {
        email: `${unico('acepta')}@example.test`,
        role: StaffRole.WAITER,
        organizationId: a.orgId,
        venueId: a.venueId,
        invitedById: a.staffId,
        expiresAt: new Date(Date.now() + DIA),
      },
    })
    const alto = detenerLaPrueba()
    const prueba = empezar(a)
    await alto.llego
    const aceptar = acceptInvitation(inv.token, { firstName: 'Acepta', lastName: 'X', password: 'Prueba12345' })
    await espera(500)
    alto.soltar()

    const [p, r] = await Promise.allSettled([prueba, aceptar])
    expect(p.status).toBe('fulfilled')
    if (r.status === 'rejected') expect(String((r.reason as Error).message)).not.toMatch(/deadlock/i)
    expect(r.status).toBe('fulfilled')
    expect(await prisma.staffVenue.count({ where: { venueId: a.venueId, active: true } })).toBe(2)
  })

  it('🔴 la transacción del cierre NO toma invitaciones ni el tope de usuarios: confirma aunque otro los retenga', async () => {
    const a = await sembrar()
    const retener = compuerta()
    const tomados = compuerta()
    const ajeno = prisma.$transaction(
      async tx => {
        await tx.$queryRaw`SELECT "id" FROM "Invitation" WHERE "venueId" = ${a.venueId} AND "status" = 'PENDING' FOR UPDATE`
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`seat-cap:${a.venueId}`}))::text`
        tomados.abrir()
        await retener.abierta
      },
      { timeout: 20_000 },
    )
    await tomados.abierta
    const prueba = empezar(a)
    // El cierre confirma con el tope retenido por otro (no toma ese candado).
    let confirmada = false
    for (let i = 0; i < 40 && !confirmada; i++) {
      await espera(100)
      confirmada = (await pruebas(a.venueId)).length === 1 && (await estadoDelAlta(a)).venue === 'ACTIVE'
    }
    retener.abrir()
    await ajeno
    expect(confirmada).toBe(true)
    await expect(prueba).resolves.toMatchObject({ yaExistia: false })
  })
})

describe('E3 · convertir la demo con la prueba (ruta HTTP real)', () => {
  const documentos = {
    entityType: 'PERSONA_FISICA',
    idDocumentUrl: 'https://example.com/id.pdf',
    rfcDocumentUrl: 'https://example.com/rfc.pdf',
    comprobanteDomicilioUrl: 'https://example.com/domicilio.pdf',
    caratulaBancariaUrl: 'https://example.com/caratula.pdf',
  }
  const convertir = (a: Negocio, cuerpo: object) =>
    request(app)
      .post(`/api/v1/dashboard/venues/${a.venueId}/convert-from-demo`)
      .set({ Authorization: `Bearer ${a.token}` })
      .send({ ...documentos, ...cuerpo })
  const estado = async (venueId: string) => (await prisma.venue.findUnique({ where: { id: venueId }, select: { status: true } }))!.status

  it('con una liga válida: la demo deja de serlo y la PRUEBA queda escrita, juntas', async () => {
    const a = await sembrar('TRIAL')
    const r = await convertir(a, { planId: 'OCULTO_B5', ligaToken: LIGA })
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ status: 'PENDING_ACTIVATION', pruebaLocal: { planId: 'OCULTO_B5', yaExistia: false } })
    expect(await estado(a.venueId)).toBe('PENDING_ACTIVATION')
    const [c] = await pruebas(a.venueId)
    expect(c).toMatchObject({ planId: 'OCULTO_B5', ofertaNumero: OFERTA, creadoPorId: a.staffId })
  })

  // D8 (Codex b1b r7 #3 y parada 3): lo que Stripe todavía puede cobrar se revisa ANTES de limpiar la demo; si no, 409 con la demo ya
  // borrada.
  it('🔴 con un plan que Stripe todavía cobra (aunque esté suspendido): 409 ANTES de limpiar; la demo sigue con sus datos', async () => {
    const a = await sembrar('TRIAL')
    conUnPlanQueStripeCobra()
    const cliente = await prisma.customer.create({ data: { venueId: a.venueId, firstName: 'Demo', email: `${unico('c')}@demo.com` } })
    const r = await convertir(a, { planId: 'BASICO_2' })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'PLAN_CLASICO_CON_TARJETA' })
    expect(await estado(a.venueId)).toBe('TRIAL')
    expect(await pruebas(a.venueId)).toHaveLength(0)
    expect(await prisma.customer.findUnique({ where: { id: cliente.id } })).not.toBeNull()
  })

  it('🔴 con una liga inválida: 409 PLAN_FUERA_DE_VENTA y la demo sigue igual', async () => {
    const a = await sembrar('TRIAL')
    const r = await convertir(a, { planId: 'OCULTO_B5', ligaToken: 'liga-que-no-es' })
    expect(r.status).toBe(409)
    expect(r.body).toMatchObject({ code: 'PLAN_FUERA_DE_VENTA' })
    expect(await estado(a.venueId)).toBe('TRIAL')
    expect(await pruebas(a.venueId)).toHaveLength(0)
  })

  it('🔴 si escribir la PRUEBA truena, la demo sigue siendo demo (el cambio de estado va en la misma transacción)', async () => {
    const a = await sembrar('TRIAL')
    jest.spyOn(contratoLocalService, 'crearContratoLocal').mockRejectedValueOnce(new Error('falla inyectada'))
    const r = await convertir(a, { planId: 'BASICO_2' })
    expect(r.status).toBe(500)
    expect(await estado(a.venueId)).toBe('TRIAL')
    expect(await pruebas(a.venueId)).toHaveLength(0)
  })

  // D8 (Codex b1b r4 #2, regresión de la ola 3): con el intento del candado, la demo ya limpiada contestaba 409 y quedaba en
  // prueba sin sus datos. Sin él, la conversión pasa aunque «Reactivar mi Pro» retenga su candado (el plan que reactiva lo ve Stripe).
  it('🔴 con «Reactivar mi Pro» en curso, la conversión pasa entera (nunca la demo limpiada con un 409)', async () => {
    const a = await sembrar('TRIAL')
    const hecha: { r?: Awaited<ReturnType<typeof convertir>> } = {}
    await conCandadoDeCancelarRetenido(a.venueId, async () => {
      hecha.r = await convertir(a, { planId: 'BASICO_2' })
    })
    const r = hecha.r!
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ status: 'PENDING_ACTIVATION', pruebaLocal: { planId: 'BASICO_2', yaExistia: false } })
    expect(await pruebas(a.venueId)).toHaveLength(1)
    expect(await auditoriasDeLaPrueba(a.venueId)).toBe(1)
  })

  it('REGRESIÓN: sin planId, convierte como hoy (con la versión del editor, su plan Gratis) y no escribe ninguna PRUEBA', async () => {
    const a = await sembrar('TRIAL')
    const r = await convertir(a, { plan: { tier: 'FREE' } })
    expect(r.status).toBe(200)
    expect(r.body.data).not.toHaveProperty('pruebaLocal')
    expect(await estado(a.venueId)).toBe('PENDING_ACTIVATION')
    expect(await pruebas(a.venueId)).toHaveLength(0)
  })

  // D8 parada 12 «A»: el equipo se ajusta al confirmar la conversión, antes de contestarle a la dueña.
  it('🔴 con más equipo que el tope de la prueba: quien no cabe ya está apagado cuando la conversión contesta; la dueña se queda', async () => {
    const a = await sembrar('TRIAL')
    for (let i = 0; i < 3; i++) {
      const s = await prisma.staff.create({ data: { email: `${unico('mesero')}@example.test`, firstName: 'Mesero', lastName: `${i}` } })
      ids.staff.push(s.id)
      await prisma.staffVenue.create({ data: { staffId: s.id, venueId: a.venueId, role: StaffRole.WAITER, active: true } })
    }
    const r = await convertir(a, { planId: 'BASICO_2' })
    expect(r.status).toBe(200)
    expect(await prisma.staffVenue.count({ where: { venueId: a.venueId, active: true } })).toBe(3)
    expect(await prisma.staffVenue.count({ where: { venueId: a.venueId, active: false, deactivatedBySeatCap: true } })).toBe(1)
    expect(await prisma.staffVenue.findFirst({ where: { venueId: a.venueId, staffId: a.staffId } })).toMatchObject({ active: true })
  })

  it('aceptar una invitación mientras la conversión retiene sus candados: las dos terminan, sin deadlock', async () => {
    const a = await sembrar('TRIAL')
    const inv = await prisma.invitation.create({
      data: {
        email: `${unico('acepta')}@example.test`,
        role: StaffRole.WAITER,
        organizationId: a.orgId,
        venueId: a.venueId,
        invitedById: a.staffId,
        expiresAt: new Date(Date.now() + DIA),
      },
    })
    const alto = detenerLaPrueba()
    const conversion = convertir(a, { planId: 'BASICO_2' }).then(r => r)
    await alto.llego
    const aceptar = acceptInvitation(inv.token, { firstName: 'Acepta', lastName: 'X', password: 'Prueba12345' })
    await espera(500)
    alto.soltar()

    const [c, r] = await Promise.allSettled([conversion, aceptar])
    expect(c.status === 'fulfilled' && c.value.status).toBe(200)
    if (r.status === 'rejected') expect(String((r.reason as Error).message)).not.toMatch(/deadlock/i)
    expect(r.status).toBe('fulfilled')
    expect(await prisma.staffVenue.count({ where: { venueId: a.venueId, active: true } })).toBe(2)
  })

  // D8 paradas 11 y 12: el recorte del fin del Pro de esta demo no se protege de la conversión, porque llegar a media conversión deja lo
  // mismo que llegar un minuto antes: quien no cabía en Gratis queda apagado con su marca, la prueba activa, y la dueña lo regresa con
  // «Volver a activarlas» (nadie vuelve solo). Se comparan las PERSONAS, con la elección de la dueña y una de más que en la prueba (Codex
  // b1b r32 y r33 #1). Si esta igualdad se rompe, el argumento de la parada ya no vale.
  it('🔴 el aviso del fin del Pro a media conversión deja a las mismas personas que si llega justo antes', async () => {
    const conTresCajeras = async () => {
      const a = await sembrar('TRIAL')
      const fichas: Record<string, string> = {}
      // Ana es la que lleva más sin entrar y la que la dueña eligió conservar: sin su elección sería la primera en apagarse.
      for (const [i, nombre] of ['Ana', 'Berta', 'Clara'].entries()) {
        const s = await prisma.staff.create({
          data: {
            email: `${unico(nombre)}@example.test`,
            firstName: nombre,
            lastName: 'C',
            lastLoginAt: new Date(Date.now() - (9 - i) * DIA),
          },
        })
        ids.staff.push(s.id)
        const f = await prisma.staffVenue.create({ data: { staffId: s.id, venueId: a.venueId, role: StaffRole.CASHIER, active: true } })
        fichas[nombre] = f.id
      }
      const duena = await prisma.staffVenue.findFirstOrThrow({ where: { venueId: a.venueId, staffId: a.staffId } })
      await prisma.venue.update({
        where: { id: a.venueId },
        data: {
          pendingSeatReconciliation: {
            keepStaffVenueIds: [duena.id, fichas.Ana],
            scheduledFor: new Date().toISOString(),
            createdAt: new Date().toISOString(),
          },
        },
      })
      return a
    }
    const comoQuedo = async (a: Negocio) => {
      const equipo = await prisma.staffVenue.findMany({
        where: { venueId: a.venueId },
        select: { staffId: true, active: true, deactivatedBySeatCap: true, staff: { select: { firstName: true } } },
      })
      const quienes = (activa: boolean) =>
        equipo
          .filter(f => f.active === activa)
          .map(f => (f.staffId === a.staffId ? 'DUEÑA' : f.staff.firstName))
          .sort()
      const negocio = await prisma.venue.findUniqueOrThrow({
        where: { id: a.venueId },
        select: { pendingSeatReconciliation: true, planTier: true },
      })
      return {
        estado: await estado(a.venueId),
        pruebas: (await pruebas(a.venueId)).map(p => p.planId),
        activas: quienes(true),
        apagadas: quienes(false),
        porElTope: equipo.filter(f => f.deactivatedBySeatCap).length,
        ...negocio,
      }
    }

    const antes = await conTresCajeras()
    expect(await executeSeatReconciliation(antes.venueId)).toBe(2)
    expect((await convertir(antes, { planId: 'BASICO_2' })).status).toBe(200)

    const aMedias = await conTresCajeras()
    const alto = detenerLaPrueba()
    const conversion = convertir(aMedias, { planId: 'BASICO_2' }).then(r => r)
    await alto.llego
    const recorte = executeSeatReconciliation(aMedias.venueId)
    await espera(500)
    alto.soltar()
    expect((await conversion).status).toBe(200)
    await Promise.allSettled([recorte])

    const final = await comoQuedo(antes)
    expect(final).toMatchObject({
      estado: 'PENDING_ACTIVATION',
      pruebas: ['BASICO_2'],
      activas: ['Ana', 'DUEÑA'],
      apagadas: ['Berta', 'Clara'],
      porElTope: 2,
      pendingSeatReconciliation: null,
    })
    expect(await comoQuedo(aMedias)).toEqual(final)
  })
})
