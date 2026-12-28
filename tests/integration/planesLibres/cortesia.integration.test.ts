// Planes libres, B6 (E9): cortesía, extender prueba y corregir un fin contra Postgres de verdad — quién manda después, el tope, las
// concesiones que se mueven o se revocan, la auditoría en la misma transacción (si falla, no queda nada) y que una cortesía con
// AUTO_REORDER sí corre el autorreorden (la concesión local es real), mientras que un negocio sólo exento sigue en `not_premium`.
// La vigente y el interruptor se simulan (no se toca el puntero compartido); la versión existe de verdad con su número.
import { StaffRole, type VerificationStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { topeDeUsuarios } from '@/services/access/seatCap.service'
import * as auditoria from '@/services/activityAudit.service'
import { ofertaVigente } from '@/services/billing/planOffer'
import type { PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { runAutoReorderForVenue } from '@/services/dashboard/autoReorder.service'
import { crearContratoLocal, type NuevoContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { corregirFin, darCortesia, extenderPrueba } from '@/services/planesLibres/cortesia.service'
import { llaveDeCancelarElPlan, planQueManda } from '@/services/planesLibres/planQueManda'
import * as avisosDelPlan from '@/services/planesLibres/avisosDelPlan.service'
import { diaLocal } from '@/services/planesLibres/avisosDelPlan.service'
import { definicionV2DePrueba } from '../../__helpers__/planOfferFixtures'

let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  ofertaVigente: jest.fn(),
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

const stamp = `${Date.now()}${process.pid}`
const MIN = 60_000
const DIA = 86_400_000
const OFERTA = 800_000 + (Date.now() % 90_000)
let n = 0
const unico = (p: string) => `${p}-b6${stamp}-${++n}`
const ids = { orgs: [] as string[], venues: [] as string[], staff: [] as string[], oferta: '', duena: '' }

function definicion(): PlanOfferDefinitionV2 {
  const d = definicionV2DePrueba()
  const basico = d.planes.find(p => p.id === 'BASICO_2')!
  const regalo = { ...basico, id: 'REGALO_B6', displayName: 'Regalo', estado: 'OCULTO' as const, features: ['AUTO_REORDER'], usuarios: 5 }
  return { schemaVersion: 2, planes: [...d.planes, regalo].map((p, rango) => ({ ...p, rango })) }
}

beforeAll(async () => {
  const v = await prisma.planOfferVersion.create({
    data: { status: 'SUPERSEDED', number: OFERTA, definition: definicion() as object, createdById: 'b6-test' },
  })
  ids.oferta = v.id
  const s = await prisma.staff.create({ data: { email: `${unico('su')}@test.mx`, firstName: 'Su', lastName: 'Per' } })
  ids.staff.push(s.id)
  ids.duena = s.id
})

beforeEach(() => {
  mockListos = true
  mockInventario.mockReset().mockImplementation(jest.requireActual('@/services/access/inventarioDeObligaciones').inventarioDeObligaciones)
  ;(ofertaVigente as jest.Mock).mockResolvedValue({ number: OFERTA, versionId: ids.oferta, definition: definicion(), respaldo: false })
})

afterEach(() => jest.restoreAllMocks())

afterAll(async () => {
  await prisma.activityLog.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.invitation.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.staffVenue.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.capabilityGrant.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.contratoLocal.deleteMany({ where: { venueId: { in: ids.venues } } })
  await prisma.venueFeature.deleteMany({ where: { venueId: { in: ids.venues } } })
  if (featuresCreadas.length) await prisma.feature.deleteMany({ where: { id: { in: featuresCreadas } } })
  await prisma.venue.deleteMany({ where: { id: { in: ids.venues } } })
  await prisma.organization.deleteMany({ where: { id: { in: ids.orgs } } })
  await prisma.staff.deleteMany({ where: { id: { in: ids.staff } } })
  await prisma.planOfferVersion.delete({ where: { id: ids.oferta } })
  await prisma.$disconnect()
})

/** `altaSinTerminar`: aceptó los términos y se quedó en la pantalla de la tarjeta, con sus documentos en ese estado. */
async function negocio(o: { seatCapExempt?: boolean; altaSinTerminar?: VerificationStatus } = {}) {
  const id = unico('neg')
  const org = await prisma.organization.create({
    data: {
      name: `Org ${id}`,
      email: `${id}@example.test`,
      phone: '5550000000',
      ...(o.altaSinTerminar && {
        onboardingProgress: { create: { wizardVersion: 2, completedSteps: [], termsAcceptedAt: new Date() } },
      }),
    },
  })
  const venue = await prisma.venue.create({
    data: {
      organizationId: org.id,
      name: `Negocio ${id}`,
      slug: id,
      seatCapExempt: o.seatCapExempt ?? false,
      ...(o.altaSinTerminar && { status: 'ONBOARDING', kycStatus: o.altaSinTerminar }),
    },
  })
  ids.orgs.push(org.id)
  ids.venues.push(venue.id)
  return venue.id
}

async function persona(venueId: string, role: StaffRole, o: { active?: boolean; deactivatedBySeatCap?: boolean } = {}) {
  const s = await prisma.staff.create({
    data: { email: `${unico('p')}@test.mx`, firstName: 'P', lastName: 'X', lastLoginAt: new Date(Date.now() - MIN) },
  })
  ids.staff.push(s.id)
  return prisma.staffVenue.create({
    data: { staffId: s.id, venueId, role, active: o.active ?? true, deactivatedBySeatCap: o.deactivatedBySeatCap ?? false },
  })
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
const logs = (venueId: string, action: string) => prisma.activityLog.findMany({ where: { venueId, action }, take: 10 })

/** Ola 2b: retiene `plan-cancel-intent` en OTRA conexión (como `setCancelIntent` hablando con Stripe) mientras corre `fn`. */
async function conCandadoDeCancelarRetenido(venueId: string, fn: () => Promise<void>) {
  let tomado!: () => void
  let soltar!: () => void
  const yaTomado = new Promise<void>(r => (tomado = r))
  const suelto = new Promise<void>(r => (soltar = r))
  const retenedor = prisma.$transaction(
    async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${llaveDeCancelarElPlan(venueId)}, 0))::text`
      tomado()
      await suelto
    },
    { timeout: 30_000 },
  )
  await yaTomado
  try {
    await fn()
  } finally {
    soltar()
    await retenedor
  }
}

const featuresCreadas: string[] = []
/** Un Pro clásico en el negocio: con `stripeSubscriptionId` (pagado con tarjeta) o sin él (prueba o regalo del SUPERADMIN). */
async function conProClasico(venueId: string, o: { conTarjeta: boolean }) {
  let pro = await prisma.feature.findUnique({ where: { code: 'PLAN_PRO' } })
  if (!pro) {
    pro = await prisma.feature.create({ data: { code: 'PLAN_PRO', name: 'PLAN_PRO', category: 'OPERATIONS', monthlyPrice: 1 } })
    featuresCreadas.push(pro.id)
  }
  await prisma.venueFeature.create({
    data: {
      venueId,
      featureId: pro.id,
      active: true,
      monthlyPrice: 0,
      startDate: new Date(Date.now() - DIA),
      ...(o.conTarjeta ? { stripeSubscriptionId: unico('sub_test') } : {}),
    },
  })
}

// D8 (rumbo B del founder, 14-dic, y su parada 3 «A»): un solo plan cobrando a la vez, decidido por lo que Stripe todavía puede cobrar.
describe('un solo plan cobrando a la vez', () => {
  it('🔴 Stripe todavía puede cobrarle un Pro (aunque esté suspendido): la cortesía se niega (409), sin contrato ni auditoría', async () => {
    const venueId = await negocio()
    conUnPlanQueStripeCobra()
    await expect(darCortesia(venueId, ids.duena, { planId: 'PRO', hasta: new Date(Date.now() + 30 * DIA) })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_CLASICO_CON_TARJETA',
    })
    expect(mockInventario).toHaveBeenCalledWith(venueId, { limite: expect.any(Number) })
    expect(await prisma.contratoLocal.count({ where: { venueId } })).toBe(0)
    expect(await logs(venueId, 'PLAN_LOCAL_CORTESIA')).toHaveLength(0)
  })

  it('🔴 extender la prueba también pregunta: con un plan que Stripe cobra no se mueve su fin', async () => {
    const venueId = await negocio()
    const prueba = await crear(contrato(venueId))
    conUnPlanQueStripeCobra()
    await expect(extenderPrueba(venueId, ids.duena, { dias: 10 })).rejects.toMatchObject({ code: 'PLAN_CLASICO_CON_TARJETA' })
    expect((await prisma.contratoLocal.findUnique({ where: { id: prueba.id } }))!.endsAt).toEqual(prueba.endsAt)
  })

  it('un Pro clásico sin Stripe (prueba o regalo del SUPERADMIN) no lo impide: la cortesía se da', async () => {
    const regalo = await negocio()
    await conProClasico(regalo, { conTarjeta: false })
    await expect(darCortesia(regalo, ids.duena, { planId: 'PRO', hasta: new Date(Date.now() + 30 * DIA) })).resolves.toMatchObject({
      tipo: 'CORTESIA',
    })
  })
})

describe('darCortesia', () => {
  // D8: nadie vuelve solo (rumbo B de hz:4f44541a:D13): la dueña la regresa con «Volver a activarlas»; la marca se queda.
  it('una cortesía PRO de 30 días manda sobre una PRUEBA BASICO_2 y sube el tope a sin límite; quien el tope apagó sigue apagada', async () => {
    const venueId = await negocio()
    await crear(contrato(venueId))
    await persona(venueId, StaffRole.OWNER)
    const apagada = await persona(venueId, StaffRole.WAITER, { active: false, deactivatedBySeatCap: true })
    expect(await topeDeUsuarios(venueId, new Date())).toBe(3)

    const c = await darCortesia(venueId, ids.duena, { planId: 'PRO', hasta: new Date(Date.now() + 30 * DIA) })

    const manda = await planQueManda(venueId, new Date())
    expect(manda).toMatchObject({ fuente: 'LOCAL', tipo: 'CORTESIA', planId: 'PRO', contratoId: c.id })
    expect(await topeDeUsuarios(venueId, new Date())).toBeNull()
    expect(await prisma.staffVenue.findUnique({ where: { id: apagada.id } })).toMatchObject({ active: false, deactivatedBySeatCap: true })
    const [a] = await logs(venueId, 'PLAN_LOCAL_CORTESIA')
    expect(a).toMatchObject({ staffId: ids.duena, entityId: c.id })
    expect(a.data).toMatchObject({ antes: { planId: 'BASICO_2', tope: 3 }, despues: { planId: 'PRO', tope: null } })
    expect(await logs(venueId, 'PLAN_LOCAL_CREADO')).toHaveLength(2)
    expect((await prisma.venue.findUnique({ where: { id: venueId } }))!.planTier).toBe('PRO')
  })

  it('si su auditoría falla, no queda ni el contrato ni sus concesiones ni la auditoría de B3', async () => {
    const venueId = await negocio()
    const real = auditoria.writeLegacyActivityAuditTx
    jest.spyOn(auditoria, 'writeLegacyActivityAuditTx').mockImplementation(async (tx, input) => {
      if (input.action === 'PLAN_LOCAL_CORTESIA') throw new Error('la auditoría no se pudo escribir')
      return real(tx, input)
    })
    await expect(darCortesia(venueId, ids.duena, { planId: 'PRO', hasta: new Date(Date.now() + 30 * DIA) })).rejects.toThrow(
      'la auditoría no se pudo escribir',
    )
    expect(await prisma.contratoLocal.count({ where: { venueId } })).toBe(0)
    expect(await prisma.capabilityGrant.count({ where: { venueId } })).toBe(0)
    expect(await prisma.activityLog.count({ where: { venueId } })).toBe(0)
  })

  // R1 (Codex b1b r2 #1): «Terminar/Reactivar mi Pro» (setCancelIntent) retiene su candado mientras habla con Stripe. Con el
  // candado tomado en OTRA conexión, la cortesía no espera ni escribe: 409; suelto, pasa.
  it('con el candado de «Terminar/Reactivar mi Pro» tomado en otra conexión → 409 COBRO_EN_CURSO sin escribir; suelto, pasa', async () => {
    const venueId = await negocio()
    await conCandadoDeCancelarRetenido(venueId, async () => {
      await expect(darCortesia(venueId, ids.duena, { planId: 'PRO', hasta: new Date(Date.now() + DIA) })).rejects.toMatchObject({
        statusCode: 409,
        code: 'COBRO_EN_CURSO',
      })
      expect(await prisma.contratoLocal.count({ where: { venueId } })).toBe(0)
      expect(await prisma.activityLog.count({ where: { venueId } })).toBe(0)
    })
    const c = await darCortesia(venueId, ids.duena, { planId: 'PRO', hasta: new Date(Date.now() + DIA) })
    expect(await planQueManda(venueId, new Date())).toMatchObject({ fuente: 'LOCAL', tipo: 'CORTESIA', contratoId: c.id })
  })

  it('con el interruptor apagado → 409 PLANES_LIBRES_APAGADO y no escribe nada', async () => {
    const venueId = await negocio()
    mockListos = false
    await expect(darCortesia(venueId, ids.duena, { planId: 'PRO', hasta: new Date(Date.now() + DIA) })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLANES_LIBRES_APAGADO',
    })
    expect(await prisma.contratoLocal.count({ where: { venueId } })).toBe(0)
  })

  // Como los regalos clásicos (D1, 5-nov): si no, con el plan ya dado el panel lo regresaría a `/setup` y el POS le diría «Termina de
  // crear tu cuenta».
  describe('a quien se quedó en la pantalla de la tarjeta', () => {
    const alta = async (venueId: string) => {
      const v = await prisma.venue.findUniqueOrThrow({
        where: { id: venueId },
        select: { status: true, organization: { select: { onboardingCompletedAt: true, onboardingProgress: true } } },
      })
      const { onboardingCompletedAt, onboardingProgress } = v.organization
      return { negocio: v.status, organizacion: !!onboardingCompletedAt, progreso: !!onboardingProgress?.completedAt }
    }

    it('🔴 la cortesía le termina el alta: negocio ACTIVE y organización con su fecha', async () => {
      const venueId = await negocio({ altaSinTerminar: 'NOT_SUBMITTED' })
      expect(await alta(venueId)).toEqual({ negocio: 'ONBOARDING', organizacion: false, progreso: false })

      const c = await darCortesia(venueId, ids.duena, { planId: 'PRO', hasta: new Date(Date.now() + 30 * DIA) })

      expect(await alta(venueId)).toEqual({ negocio: 'ACTIVE', organizacion: true, progreso: true })
      expect(await planQueManda(venueId, new Date())).toMatchObject({ tipo: 'CORTESIA', planId: 'PRO', contratoId: c.id })
    })

    it('🔴 con sus documentos en revisión sigue en ONBOARDING (lo activa el SUPERADMIN al revisarlos) y la cortesía queda dada', async () => {
      const venueId = await negocio({ altaSinTerminar: 'PENDING_REVIEW' })

      const c = await darCortesia(venueId, ids.duena, { planId: 'PRO', hasta: new Date(Date.now() + 30 * DIA) })

      expect(await alta(venueId)).toEqual({ negocio: 'ONBOARDING', organizacion: false, progreso: false })
      expect(await planQueManda(venueId, new Date())).toMatchObject({ tipo: 'CORTESIA', planId: 'PRO', contratoId: c.id })
    })
  })
})

describe('extenderPrueba', () => {
  it('extender 10 días mueve el fin del contrato y de sus concesiones (fin + gracia), con su auditoría', async () => {
    const venueId = await negocio()
    const p = await crear(contrato(venueId))
    mockListos = false // opera lo que ya existe: el interruptor no importa

    const c = await extenderPrueba(venueId, ids.duena, { dias: 10 })

    const fin = p.endsAt.getTime() + 10 * DIA
    expect(c.endsAt.getTime()).toBe(fin)
    expect(c.revision).toBe(p.revision + 1)
    const concesiones = await prisma.capabilityGrant.findMany({ where: { localContractId: p.id }, take: 10 })
    expect(concesiones).toHaveLength(2)
    expect(concesiones.every(g => g.endsAt.getTime() === fin + 3 * DIA)).toBe(true)
    const [a] = await logs(venueId, 'PLAN_LOCAL_PRUEBA_EXTENDIDA')
    expect(a.data).toMatchObject({ dias: 10, antes: { endsAt: p.endsAt.toISOString() } })
  })
})

describe('«Terminar/Reactivar mi Pro» en curso: extender y corregir también ceden (ola 2b)', () => {
  it('extenderPrueba con el candado retenido → 409 sin mover ni auditar; suelto, extiende', async () => {
    const venueId = await negocio()
    const p = await crear(contrato(venueId))
    await conCandadoDeCancelarRetenido(venueId, async () => {
      await expect(extenderPrueba(venueId, ids.duena, { dias: 10 })).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
      expect((await prisma.contratoLocal.findUnique({ where: { id: p.id } }))!.revision).toBe(p.revision)
      expect(await logs(venueId, 'PLAN_LOCAL_PRUEBA_EXTENDIDA')).toHaveLength(0)
    })
    const c = await extenderPrueba(venueId, ids.duena, { dias: 10 })
    expect(c.endsAt.getTime()).toBe(p.endsAt.getTime() + 10 * DIA)
  })

  it('corregirFin con el candado retenido → 409 sin mover ni auditar; suelto, corrige', async () => {
    const venueId = await negocio()
    const p = await crear(contrato(venueId, { tipo: 'CORTESIA', planId: 'PRO', seatCap: null }))
    const hasta = new Date(Date.now() + 40 * DIA)
    await conCandadoDeCancelarRetenido(venueId, async () => {
      await expect(corregirFin(p.id, ids.duena, { hasta, revision: p.revision, motivo: 'x' })).rejects.toMatchObject({
        statusCode: 409,
        code: 'COBRO_EN_CURSO',
      })
      expect((await prisma.contratoLocal.findUnique({ where: { id: p.id } }))!.revision).toBe(p.revision)
      expect(await logs(venueId, 'PLAN_LOCAL_FIN_CORREGIDO')).toHaveLength(0)
    })
    const c = await corregirFin(p.id, ids.duena, { hasta, revision: p.revision, motivo: 'x' })
    expect(c.endsAt).toEqual(hasta)
  })
})

describe('corregirFin', () => {
  it('con una revisión vieja → 409 CONTRATO_CAMBIO y no cambia nada', async () => {
    const venueId = await negocio()
    const p = await crear(contrato(venueId, { tipo: 'CORTESIA', planId: 'PRO', seatCap: null }))
    await corregirFin(p.id, ids.duena, { hasta: new Date(Date.now() + 40 * DIA), revision: p.revision, motivo: 'primera' })

    await expect(
      corregirFin(p.id, ids.duena, { hasta: new Date(Date.now() + 50 * DIA), revision: p.revision, motivo: 'vieja' }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'CONTRATO_CAMBIO' })
    expect(await logs(venueId, 'PLAN_LOCAL_FIN_CORREGIDO')).toHaveLength(1)
  })

  it('con el interruptor apagado corre; un PREPAGO futuro corregido a antes de su inicio se termina y revoca sus concesiones', async () => {
    const venueId = await negocio()
    const inicio = new Date(Date.now() + 10 * DIA)
    const p = await crear(contrato(venueId, { tipo: 'PREPAGO', startsAt: inicio, endsAt: new Date(inicio.getTime() + 30 * DIA) }))
    mockListos = false

    const c = await corregirFin(p.id, ids.duena, { hasta: new Date(inicio.getTime() - DIA), revision: p.revision, motivo: 'se canceló' })

    expect(c.endedAt).not.toBeNull()
    const concesiones = await prisma.capabilityGrant.findMany({ where: { localContractId: p.id }, take: 10 })
    expect(concesiones.length).toBeGreaterThan(0)
    expect(concesiones.every(g => g.revokedAt !== null)).toBe(true)
    const [a] = await logs(venueId, 'PLAN_LOCAL_FIN_CORREGIDO')
    expect(a.data).toMatchObject({ motivo: 'se canceló', tipo: 'PREPAGO', despues: { terminado: true } })
    expect(await logs(venueId, 'PLAN_LOCAL_TERMINADO')).toHaveLength(1)
  })
})

describe('autorreorden con una cortesía que trae AUTO_REORDER (sin cambiar autoReorder.service)', () => {
  const config = { enabled: true, dailyCapMxn: null, minUrgency: 'LOW' as const }
  const sinSugerencias = { getReorderSuggestions: jest.fn().mockResolvedValue({ suggestions: [] }) } as never

  it('un negocio GRATIS con la cortesía pasa los dos candados (llega a buscar sugerencias); uno sólo exento sigue en not_premium', async () => {
    const conCortesia = await negocio()
    // Desde develop (hz:78a44aa6:D3), la corrida vuelve a leer el ajuste guardado del negocio dentro de su transacción.
    await prisma.venue.update({ where: { id: conCortesia }, data: { autoReorderConfig: config } })
    expect(await runAutoReorderForVenue(conCortesia, config, sinSugerencias)).toMatchObject({ ran: false })
    await darCortesia(conCortesia, ids.duena, { planId: 'REGALO_B6', hasta: new Date(Date.now() + 30 * DIA) })
    expect(await runAutoReorderForVenue(conCortesia, config, sinSugerencias)).toMatchObject({ ran: true, reason: 'nothing_low' })

    const exento = await negocio({ seatCapExempt: true })
    expect(await runAutoReorderForVenue(exento, config, sinSugerencias)).toMatchObject({ ran: false, reason: 'not_premium' })
  })
})

// Ola 6 (Codex b1d r6 #3): dar una cortesía, extender la prueba y corregir un fin registran el aviso del día DENTRO de su transacción,
// con su reloj: si el cambio cae fuera de la pasada del día (p. ej. a las 21:00) y el plan termina hoy, el VENCE_HOY queda PENDIENTE al
// confirmar (lo manda el reintento de 5 min); si la transacción se deshace, no queda ni el cambio ni el aviso.
describe('ola 6 · el aviso del día va en la MISMA transacción del cambio (Codex b1d r6 #3)', () => {
  const ZONA = 'America/Mexico_City'
  // Siempre las 21:00 de la zona, y sólo `Date` (los temporizadores siguen de verdad): «terminó ayer» y «termina hoy» son días de
  // calendario, y entre las 23:58 y las 24:00 «hace un día más dos minutos» ya es hoy (corrida 51254303281, hz:develop0:8209a1e9). A
  // las 21:00 en UTC ya es mañana: un aviso que cuente el día en UTC sale rojo a cualquier hora que corra la prueba.
  beforeEach(() => {
    jest.useFakeTimers({
      now: diaLocal(new Date(), ZONA).getTime() + 27 * 60 * MIN, // 21:00 en UTC−6
      doNotFake: [
        'hrtime',
        'nextTick',
        'performance',
        'queueMicrotask',
        'setImmediate',
        'clearImmediate',
        'setInterval',
        'clearInterval',
        'setTimeout',
        'clearTimeout',
      ],
    })
  })
  afterEach(() => jest.useRealTimers())
  const avisos = (venueId: string) => prisma.avisoDelPlan.findMany({ where: { venueId }, take: 10 })
  const pendiente = (fin: Date) => [expect.objectContaining({ tipo: 'VENCE_HOY', paraFecha: diaLocal(fin, ZONA), estado: 'PENDIENTE' })]
  const fallaLaAuditoria = (action: string) => {
    const real = auditoria.writeLegacyActivityAuditTx
    return jest.spyOn(auditoria, 'writeLegacyActivityAuditTx').mockImplementation(async (tx, input) => {
      if (input.action === action) throw new Error('la auditoría no se pudo escribir')
      return real(tx, input)
    })
  }

  it('darCortesia que termina hoy: VENCE_HOY PENDIENTE al confirmar; si su auditoría falla, ni la cortesía ni el aviso', async () => {
    const venueId = await negocio()
    const hasta = new Date(Date.now() + 2 * MIN)
    const falla = fallaLaAuditoria('PLAN_LOCAL_CORTESIA')
    await expect(darCortesia(venueId, ids.duena, { planId: 'PRO', hasta })).rejects.toThrow('la auditoría no se pudo escribir')
    expect(await prisma.contratoLocal.count({ where: { venueId } })).toBe(0)
    expect(await avisos(venueId)).toEqual([])
    falla.mockRestore()

    await darCortesia(venueId, ids.duena, { planId: 'PRO', hasta })
    expect(await avisos(venueId)).toEqual(pendiente(hasta))
  })

  it('extenderPrueba hasta hoy (la prueba terminó ayer y sigue en su gracia): VENCE_HOY PENDIENTE al confirmar', async () => {
    const venueId = await negocio()
    await crear(contrato(venueId, { startsAt: new Date(Date.now() - 30 * DIA), endsAt: new Date(Date.now() - DIA + 2 * MIN) }))
    expect(await avisos(venueId)).toEqual([])

    const c = await extenderPrueba(venueId, ids.duena, { dias: 1 })

    expect(await avisos(venueId)).toEqual(pendiente(c.endsAt))
  })

  it('corregirFin a hoy: si su auditoría falla, ni el fin nuevo ni el aviso; si el registro del aviso falla, la corrección tampoco se confirma', async () => {
    const venueId = await negocio()
    const p = await crear(contrato(venueId, { tipo: 'CORTESIA', planId: 'PRO', seatCap: null }))
    const hasta = new Date(Date.now() + 2 * MIN)
    const corregir = () => corregirFin(p.id, ids.duena, { hasta, revision: p.revision, motivo: 'termina hoy' })
    const fin = async () => (await prisma.contratoLocal.findUniqueOrThrow({ where: { id: p.id } })).endsAt

    const falla = fallaLaAuditoria('PLAN_LOCAL_FIN_CORREGIDO')
    await expect(corregir()).rejects.toThrow('la auditoría no se pudo escribir')
    expect(await fin()).toEqual(p.endsAt)
    expect(await avisos(venueId)).toEqual([])
    falla.mockRestore()

    const sinAviso = jest.spyOn(avisosDelPlan, 'registrarAvisoDelDia').mockRejectedValueOnce(new Error('se cayó la conexión'))
    await expect(corregir()).rejects.toThrow('se cayó la conexión')
    expect(await fin()).toEqual(p.endsAt)
    sinAviso.mockRestore()

    await corregir()
    expect(await fin()).toEqual(hasta)
    expect(await avisos(venueId)).toEqual(pendiente(hasta))
  })
})
