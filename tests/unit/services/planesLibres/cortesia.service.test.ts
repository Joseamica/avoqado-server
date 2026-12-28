/**
 * Planes libres, B6 (E9): las tres correcciones a mano del SUPERADMIN sobre los contratos locales — dar una cortesía, extender la
 * prueba y corregir un fin. Aquí se mide la orquestación (candados primero, la auditoría propia en la misma transacción, el tope
 * antes y después, el interruptor sólo para crear); lo que hacen las concesiones de verdad se prueba contra Postgres en
 * `tests/integration/planesLibres/cortesia.integration.test.ts`. El escritor de B3, los candados y el tope se simulan.
 */
import { prismaMock } from '@tests/__helpers__/setup'

let mockListos = true
jest.mock('@/services/billing/planesLibresListos', () => ({
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
jest.mock('@/services/billing/planOffer', () => ({
  ...jest.requireActual('@/services/billing/planOffer'),
  ofertaVigente: jest.fn(),
  tomarCandadoDeLaOferta: jest.fn(),
}))
jest.mock('@/services/onboarding/terminarAltaCobrada', () => ({ terminarAltaCobrada: jest.fn(), terminarAltaPorPlanRegalado: jest.fn() }))
jest.mock('@/services/planesLibres/contratoLocal.service', () => ({
  prepagoNoSeAlarga: jest.requireActual('@/services/planesLibres/contratoLocal.service').prepagoNoSeAlarga,
  crearContratoLocal: jest.fn(),
  moverFinDelContratoLocal: jest.fn(),
  ajustarEquipoEn: jest.fn().mockResolvedValue(0),
  seleccionPorAplicar: jest.fn().mockResolvedValue(null),
  marcarSeleccionUsada: jest.fn(),
}))
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  tomarCandadosDelPlan: jest.fn().mockResolvedValue(true),
  tomarCandadoDeObligaciones: jest.fn().mockResolvedValue(true),
  intentarCandadoDeCancelarElPlan: jest.fn().mockResolvedValue(true),
  planQueManda: jest.fn(),
  TIMEOUT_CON_ESPERA_DEL_CANDADO_MS: 30_000,
}))
jest.mock('@/services/planesLibres/sinPlanQueStripeCobre', () => ({
  exigirQueStripeNoCobreUnPlan: jest.fn(),
  TIMEOUT_CON_STRIPE_MS: 90_000,
}))
jest.mock('@/services/access/seatCap.service', () => ({ topeDeUsuarios: jest.fn(), topeYContrato: jest.fn() }))
jest.mock('@/services/activityAudit.service', () => ({ writeLegacyActivityAuditTx: jest.fn().mockResolvedValue(undefined) }))
// Codex b1d r6 #3: el aviso del día ya no se registra aquí después del commit (lo registra el escritor, en la transacción).
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({ registrarAvisoDelDia: jest.fn().mockResolvedValue(undefined) }))

import { topeDeUsuarios, topeYContrato } from '@/services/access/seatCap.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { ofertaVigente, tomarCandadoDeLaOferta, type OfertaVigente } from '@/services/billing/planOffer'
import type { PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import {
  ajustarEquipoEn,
  crearContratoLocal,
  marcarSeleccionUsada,
  moverFinDelContratoLocal,
  seleccionPorAplicar,
} from '@/services/planesLibres/contratoLocal.service'
import { terminarAltaPorPlanRegalado } from '@/services/onboarding/terminarAltaCobrada'
import { cambiarElPlan, corregirFin, darCortesia, extenderPrueba } from '@/services/planesLibres/cortesia.service'
import {
  intentarCandadoDeCancelarElPlan,
  planQueManda,
  tomarCandadoDeObligaciones,
  tomarCandadosDelPlan,
} from '@/services/planesLibres/planQueManda'
import { exigirQueStripeNoCobreUnPlan } from '@/services/planesLibres/sinPlanQueStripeCobre'
import { registrarAvisoDelDia } from '@/services/planesLibres/avisosDelPlan.service'
import { ConflictError } from '@/errors/AppError'
import { definicionDePrueba, definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'

const VENUE = 'cvenue000000000000000000a'
const STAFF = 'cstaff000000000000000000a'
const CONTRATO = 'ccontrato0000000000000001'
const DIA = 86_400_000

function conOculto(): PlanOfferDefinitionV2 {
  const d = definicionV2DePrueba()
  const basico = d.planes.find(p => p.id === 'BASICO_2')!
  const oculto = { ...basico, id: 'REGALO_B6', displayName: 'Regalo', estado: 'OCULTO' as const, features: ['AUTO_REORDER'], usuarios: 5 }
  const planes = [...d.planes, oculto].map((p, rango) => ({ ...p, rango }))
  return { schemaVersion: 2, planes }
}
const v2 = (): OfertaVigente => ({ number: 7, versionId: 'cver', definition: conOculto(), respaldo: false })
const respaldo = (): OfertaVigente => ({ number: 1, versionId: null, definition: definicionDePrueba(), respaldo: true })

const contratoLocal = (o: Record<string, unknown> = {}) => ({
  id: CONTRATO,
  venueId: VENUE,
  tipo: 'PRUEBA',
  planId: 'BASICO_2',
  ofertaNumero: 7,
  featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
  seatCap: 3,
  startsAt: new Date(Date.now() - 5 * DIA),
  endsAt: new Date(Date.now() + 25 * DIA),
  endedAt: null,
  revision: 4,
  ...o,
})

/** El orden en que pasaron las cosas, para comprobar que los candados van primero. */
let orden: string[] = []
const tx = prismaMock

beforeEach(() => {
  jest.clearAllMocks()
  mockListos = true
  orden = []
  ;(ofertaVigente as jest.Mock).mockResolvedValue(v2())
  ;(tomarCandadosDelPlan as jest.Mock).mockImplementation(async () => {
    orden.push('candados')
    return true
  })
  ;(intentarCandadoDeCancelarElPlan as jest.Mock).mockImplementation(async () => {
    orden.push('candado de cancelar el plan')
    return true
  })
  ;(tomarCandadoDeObligaciones as jest.Mock).mockImplementation(async () => {
    orden.push('obligaciones')
    return true
  })
  ;(exigirQueStripeNoCobreUnPlan as jest.Mock).mockImplementation(async () => {
    orden.push('stripe')
  })
  ;(planQueManda as jest.Mock).mockResolvedValue({ fuente: 'LOCAL', planId: 'BASICO_2', seatCap: 3 })
  ;(topeDeUsuarios as jest.Mock).mockResolvedValueOnce(3).mockResolvedValueOnce(3)
  // C1: el tope de después sale de topeYContrato (la MISMA lectura que topeDeUsuarios, más el contrato que lo dio).
  ;(topeYContrato as jest.Mock).mockImplementation(async (v: string, db: unknown, ahora?: Date) => ({
    cap: await (topeDeUsuarios as jest.Mock)(v, ahora ?? new Date(), db),
  }))
  ;(tomarCandadoDeLaOferta as jest.Mock).mockImplementation(async () => {
    orden.push('oferta')
  })
  ;(crearContratoLocal as jest.Mock).mockImplementation(async (_tx, c) => {
    orden.push('escribe')
    return { id: 'cnueva', revision: 0, endedAt: null, ...c }
  })
  // mockReset: un «Once» que una prueba dejó sin gastar (la de revisión vieja rechaza antes de llamarlo) no pasa a la siguiente.
  ;(moverFinDelContratoLocal as jest.Mock).mockReset().mockImplementation(async (_tx, id, endsAt, revision) => {
    orden.push('escribe')
    return contratoLocal({ id, endsAt, revision: revision + 1 })
  })
  ;(writeLegacyActivityAuditTx as jest.Mock).mockImplementation(async () => {
    orden.push('auditoria')
  })
  prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE } as never)
  prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
  prismaMock.contratoLocal.findUnique.mockResolvedValue(contratoLocal() as never)
})

const auditoria = (action: string) =>
  (writeLegacyActivityAuditTx as jest.Mock).mock.calls.find(([, a]) => a.action === action)?.[1] as Record<string, any> | undefined

describe('darCortesia — crea cobertura nueva: pide el interruptor y una v2 vigente', () => {
  const hasta = () => new Date(Date.now() + 30 * DIA)

  it('una cortesía de 30 días: candados → escribe CORTESIA desde ahora con lo del plan → su auditoría con antes y después', async () => {
    const h = hasta()
    const antes = Date.now()
    const c = await darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: h })

    expect(tomarCandadosDelPlan).toHaveBeenCalledWith(tx, VENUE, { esperar: true })
    const nuevo = (crearContratoLocal as jest.Mock).mock.calls[0][1]
    const pro = conOculto().planes.find(p => p.id === 'PRO')!
    expect(nuevo).toMatchObject({
      venueId: VENUE,
      tipo: 'CORTESIA',
      planId: 'PRO',
      ofertaNumero: 7,
      featureCodes: pro.features,
      seatCap: null,
      endsAt: h,
      creadoPorId: STAFF,
    })
    expect(nuevo.startsAt.getTime()).toBeGreaterThanOrEqual(antes)
    expect(orden).toEqual(['obligaciones', 'candado de cancelar el plan', 'stripe', 'candados', 'escribe', 'auditoria'])
    expect(intentarCandadoDeCancelarElPlan).toHaveBeenCalledWith(tx, VENUE)
    const a = auditoria('PLAN_LOCAL_CORTESIA')!
    expect(a).toMatchObject({ staffId: STAFF, venueId: VENUE, entity: 'ContratoLocal', entityId: 'cnueva' })
    expect(a.data).toMatchObject({
      antes: { planId: 'BASICO_2', fuente: 'LOCAL', tope: 3 },
      despues: { planId: 'PRO', hasta: h.toISOString() },
    })
    expect(c).toMatchObject({ id: 'cnueva', tipo: 'CORTESIA' })
  })

  // D8: nadie vuelve solo (rumbo B de hz:4f44541a:D13); la dueña los regresa desde Equipo. Sólo se audita el tope nuevo.
  it('el tope sube (3 → sin límite): no recorta ni prende a nadie, y audita el tope nuevo', async () => {
    ;(topeDeUsuarios as jest.Mock).mockReset().mockResolvedValueOnce(3).mockResolvedValueOnce(null)
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })).resolves.toMatchObject({ id: 'cnueva' })
    expect(ajustarEquipoEn).not.toHaveBeenCalled()
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
    expect(auditoria('PLAN_LOCAL_CORTESIA')!.data).toMatchObject({ antes: { tope: 3 }, despues: { tope: null } })
  })

  // R1 (Codex b1b r2 #1): «Reactivar» (setCancelIntent) comprueba que no haya plan local bajo SU candado y luego habla con Stripe.
  // La cortesía INTENTA ese mismo candado (sin esperar: no puede formar ciclo); ocupado → 409 COBRO_EN_CURSO y no escribe nada.
  it('R1: «Terminar/Reactivar mi Pro» está en curso (candado ocupado) → 409 COBRO_EN_CURSO y no escribe ni audita', async () => {
    ;(intentarCandadoDeCancelarElPlan as jest.Mock).mockResolvedValue(false)
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })).rejects.toMatchObject({
      statusCode: 409,
      code: 'COBRO_EN_CURSO',
      message: 'Hay un cobro en curso en este negocio. Intenta de nuevo en un minuto.',
    })
    expect(crearContratoLocal).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
  })

  // R5b: varias esperas pueden sumar el plazo de la transacción (P2028): 409, nunca 500.
  it('R5b: la transacción se agota esperando (P2028) → 409 COBRO_EN_CURSO', async () => {
    prismaMock.$transaction.mockRejectedValueOnce(Object.assign(new Error('Transaction already closed'), { code: 'P2028' }))
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })).rejects.toMatchObject({
      statusCode: 409,
      code: 'COBRO_EN_CURSO',
    })
  })

  it('un plan OCULTO de la vigente también se puede regalar', async () => {
    await darCortesia(VENUE, STAFF, { planId: 'REGALO_B6', hasta: hasta() })
    expect((crearContratoLocal as jest.Mock).mock.calls[0][1]).toMatchObject({
      planId: 'REGALO_B6',
      featureCodes: ['AUTO_REORDER'],
      seatCap: 5,
    })
  })

  it.each([
    ['el interruptor apagado', () => (mockListos = false)],
    ['sin v2 (el respaldo)', () => (ofertaVigente as jest.Mock).mockResolvedValue(respaldo())],
    ['una v1 publicada', () => (ofertaVigente as jest.Mock).mockResolvedValue({ ...respaldo(), respaldo: false, number: 3 })],
  ])('con %s → 409 PLANES_LIBRES_APAGADO y no escribe', async (_n, preparar) => {
    preparar()
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLANES_LIBRES_APAGADO',
    })
    expect(crearContratoLocal).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
  })

  // C7 (Codex b1b r1 #7): con el interruptor apagado, el 409 sale ANTES de abrir la transacción y de tomar candados.
  it('con el interruptor apagado → 409 sin abrir la transacción ni tomar candados', async () => {
    mockListos = false
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLANES_LIBRES_APAGADO',
    })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(tomarCandadosDelPlan).not.toHaveBeenCalled()
  })

  it('la v2 se retira entre la revisión de afuera y la de adentro: la de adentro (con tx) decide, 409 y no escribe', async () => {
    ;(ofertaVigente as jest.Mock).mockReset().mockResolvedValueOnce(v2()).mockResolvedValueOnce(respaldo())
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })).rejects.toMatchObject({ code: 'PLANES_LIBRES_APAGADO' })
    expect((ofertaVigente as jest.Mock).mock.calls[1][0]).toBe(tx)
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })

  // F1: la transacción que espera los candados lleva su `timeout` propio (el lock_timeout de 15 s vence antes).
  it('la transacción lleva su timeout propio: el de los candados más las lecturas de Stripe', async () => {
    await darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })
    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), { timeout: 90_000 })
    // Codex b1b r12 #7: lo que puede fallar se revisa ANTES de Stripe; un plan que no existe no le toca a Stripe.
    await expect(darCortesia(VENUE, STAFF, { planId: 'NO_EXISTE', hasta: hasta() })).rejects.toMatchObject({ statusCode: 404 })
    expect(exigirQueStripeNoCobreUnPlan).toHaveBeenCalledTimes(1)
  })

  it.each(['TRIAL', 'LIVE_DEMO'])('a un negocio en demo (%s) no se le da → 409 NEGOCIO_EN_DEMO, sin hablar con Stripe', async status => {
    prismaMock.venue.findUnique.mockResolvedValue({ id: VENUE, status } as never)
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })).rejects.toMatchObject({ code: 'NEGOCIO_EN_DEMO' })
    expect(exigirQueStripeNoCobreUnPlan).not.toHaveBeenCalled()
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })

  it('un plan que la vigente no trae → 404 PLAN_NO_ENCONTRADO; Gratis → 400', async () => {
    await expect(darCortesia(VENUE, STAFF, { planId: 'NO_EXISTE', hasta: hasta() })).rejects.toMatchObject({
      statusCode: 404,
      code: 'PLAN_NO_ENCONTRADO',
    })
    await expect(darCortesia(VENUE, STAFF, { planId: 'FREE', hasta: hasta() })).rejects.toMatchObject({ statusCode: 400 })
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })

  it('`hasta` en el pasado o ahora → 400 y ni siquiera toma candados', async () => {
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: new Date(Date.now() - 1000) })).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(tomarCandadosDelPlan).not.toHaveBeenCalled()
  })

  it('un negocio que no existe → 404', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(null)
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })).rejects.toMatchObject({ statusCode: 404 })
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })

  it('ya tiene una cortesía viva del MISMO plan → 409 CORTESIA_VIGENTE; de OTRO plan sí crea otra', async () => {
    prismaMock.contratoLocal.findFirst.mockResolvedValueOnce(contratoLocal({ tipo: 'CORTESIA', planId: 'PRO' }) as never)
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CORTESIA_VIGENTE',
      message: 'Este negocio ya tiene una cortesía de ese plan. Corrige su fecha de fin.',
    })
    const filtro = prismaMock.contratoLocal.findFirst.mock.calls[0][0] as any
    expect(filtro.where).toMatchObject({ venueId: VENUE, tipo: 'CORTESIA', planId: 'PRO', endedAt: null })
    expect(crearContratoLocal).not.toHaveBeenCalled()

    prismaMock.contratoLocal.findFirst.mockResolvedValueOnce(null)
    await darCortesia(VENUE, STAFF, { planId: 'PREMIUM', hasta: hasta() })
    expect(crearContratoLocal).toHaveBeenCalledTimes(1)
  })

  it('si la auditoría falla, el error sale (la transacción revierte el contrato) y el alta ni se toca', async () => {
    ;(writeLegacyActivityAuditTx as jest.Mock).mockRejectedValueOnce(new Error('audit'))
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })).rejects.toThrow('audit')
    expect(terminarAltaPorPlanRegalado).not.toHaveBeenCalled()
  })

  // D1 (5-nov), como los regalos clásicos. Qué negocio cuenta como «atorado» y su cierre se prueban contra Postgres.
  it('ya confirmada, saca del alta a quien se quedó a medias, con quien la dio', async () => {
    prismaMock.$transaction.mockImplementationOnce(async (cb: (t: typeof tx) => Promise<unknown>) => {
      const r = await cb(tx)
      orden.push('confirma')
      return r
    })
    ;(terminarAltaPorPlanRegalado as jest.Mock).mockImplementationOnce(async () => orden.push('alta'))
    await darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })
    expect(orden.slice(-3)).toEqual(['auditoria', 'confirma', 'alta'])
    expect(terminarAltaPorPlanRegalado).toHaveBeenCalledWith(VENUE, STAFF)
  })

  it('🔴 si ese cierre falla (el de verdad, sin base), la cortesía contesta su contrato igual', async () => {
    const deVerdad = jest.requireActual('@/services/onboarding/terminarAltaCobrada').terminarAltaPorPlanRegalado
    ;(terminarAltaPorPlanRegalado as jest.Mock).mockImplementationOnce(async (...a: unknown[]) => {
      prismaMock.venue.findUnique.mockRejectedValueOnce(new Error('sin base'))
      return deVerdad(...a)
    })
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: hasta() })).resolves.toMatchObject({ id: 'cnueva', tipo: 'CORTESIA' })
    expect(await (terminarAltaPorPlanRegalado as jest.Mock).mock.results[0]?.value).toBe(false)
  })
})

describe('extenderPrueba — opera lo que ya existe: corre con el interruptor como esté', () => {
  it('con el interruptor apagado mueve el fin de la PRUEBA `dias` desde su fin, con la revisión leída dentro del candado', async () => {
    mockListos = false
    const p = contratoLocal()
    prismaMock.contratoLocal.findFirst.mockResolvedValue(p as never)

    const c = await extenderPrueba(VENUE, STAFF, { dias: 10 })

    expect(prismaMock.contratoLocal.findFirst.mock.calls[0][0]).toMatchObject({ where: { venueId: VENUE, tipo: 'PRUEBA' } })
    expect(moverFinDelContratoLocal).toHaveBeenCalledWith(tx, CONTRATO, new Date(p.endsAt.getTime() + 10 * DIA), 4, STAFF)
    expect(orden).toEqual(['obligaciones', 'candado de cancelar el plan', 'stripe', 'candados', 'escribe', 'auditoria'])
    expect(auditoria('PLAN_LOCAL_PRUEBA_EXTENDIDA')).toMatchObject({
      staffId: STAFF,
      venueId: VENUE,
      entityId: CONTRATO,
      // M2: `antes` lleva el tope, igual que `despues`.
      data: { dias: 10, antes: { endsAt: p.endsAt.toISOString(), revision: 4, tope: 3 }, despues: { revision: 5, tope: 3 } },
    })
    expect(c.revision).toBe(5)
  })

  it('una prueba cuyo fin ya pasó (sin terminar) se extiende desde SU fin, no desde ahora', async () => {
    const p = contratoLocal({ startsAt: new Date(Date.now() - 40 * DIA), endsAt: new Date(Date.now() - 10 * DIA) })
    prismaMock.contratoLocal.findFirst.mockResolvedValue(p as never)
    await extenderPrueba(VENUE, STAFF, { dias: 5 })
    expect((moverFinDelContratoLocal as jest.Mock).mock.calls[0][2]).toEqual(new Date(p.endsAt.getTime() + 5 * DIA))
  })

  it('sin prueba → 404 SIN_PRUEBA; una prueba terminada → 409 CONTRATO_TERMINADO', async () => {
    await expect(extenderPrueba(VENUE, STAFF, { dias: 10 })).rejects.toMatchObject({
      statusCode: 404,
      code: 'SIN_PRUEBA',
      message: 'Este negocio no tiene una prueba que extender.',
    })
    prismaMock.contratoLocal.findFirst.mockResolvedValue(contratoLocal({ endedAt: new Date() }) as never)
    await expect(extenderPrueba(VENUE, STAFF, { dias: 10 })).rejects.toMatchObject({ statusCode: 409, code: 'CONTRATO_TERMINADO' })
    expect(moverFinDelContratoLocal).not.toHaveBeenCalled()
  })

  it.each([0, 366, 1.5])('dias = %p → 400', async dias => {
    await expect(extenderPrueba(VENUE, STAFF, { dias })).rejects.toMatchObject({ statusCode: 400 })
  })
})

// Ola 2b: extender o corregir un fin también revive un contrato local; con «Terminar/Reactivar mi Pro» en curso, 409 sin escribir.
describe('«Terminar/Reactivar mi Pro» en curso (candado ocupado): extender y corregir también ceden', () => {
  beforeEach(() => (intentarCandadoDeCancelarElPlan as jest.Mock).mockResolvedValue(false))

  it.each([
    ['extenderPrueba', () => extenderPrueba(VENUE, STAFF, { dias: 10 })],
    ['corregirFin', () => corregirFin(CONTRATO, STAFF, { hasta: new Date(Date.now() + 3 * DIA), revision: 4, motivo: 'x' })],
  ])('%s → 409 COBRO_EN_CURSO y no mueve ni audita', async (_n, correr) => {
    prismaMock.contratoLocal.findFirst.mockResolvedValue(contratoLocal() as never)
    await expect(correr()).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
    expect(moverFinDelContratoLocal).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
  })
})

// D8 (parada 3, «A» del founder, 14-dic): dar, extender o alargar un plan local pregunta primero a Stripe (con el candado de
// obligaciones y antes de las filas); acortarlo no. Lo que la revisión hace contra Stripe está en sinPlanQueStripeCobre.test.ts.
describe('un solo plan cobrando a la vez: la revisión de Stripe antes de dar cobertura', () => {
  const rechazo = { statusCode: 409, code: 'PLAN_CLASICO_CON_TARJETA' }
  const stripeDiceQueSi = () =>
    (exigirQueStripeNoCobreUnPlan as jest.Mock).mockRejectedValueOnce(new ConflictError('con tarjeta', 'PLAN_CLASICO_CON_TARJETA'))

  it('🔴 darCortesia: obligaciones → Stripe → las filas; si Stripe puede cobrar un plan → 409 y no escribe ni audita', async () => {
    stripeDiceQueSi()
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: new Date(Date.now() + 30 * DIA) })).rejects.toMatchObject(rechazo)
    expect(exigirQueStripeNoCobreUnPlan).toHaveBeenCalledWith(tx, VENUE)
    expect(orden).toEqual(['obligaciones', 'candado de cancelar el plan']) // Stripe dijo que sí: ni una fila se tomó
    expect(crearContratoLocal).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
  })

  it('🔴 extenderPrueba → 409 y no mueve su fin', async () => {
    stripeDiceQueSi()
    prismaMock.contratoLocal.findFirst.mockResolvedValue(contratoLocal() as never)
    await expect(extenderPrueba(VENUE, STAFF, { dias: 10 })).rejects.toMatchObject(rechazo)
    expect(moverFinDelContratoLocal).not.toHaveBeenCalled()
  })

  it('🔴 corregirFin hacia adelante pregunta a Stripe (409); hacia atrás (cortesía negativa) no le pregunta', async () => {
    stripeDiceQueSi()
    const despues = new Date(Date.now() + 40 * DIA)
    await expect(corregirFin(CONTRATO, STAFF, { hasta: despues, revision: 4, motivo: 'x' })).rejects.toMatchObject(rechazo)
    expect(moverFinDelContratoLocal).not.toHaveBeenCalled()
    ;(exigirQueStripeNoCobreUnPlan as jest.Mock).mockClear()
    const antes = new Date(Date.now() + 3 * DIA)
    await corregirFin(CONTRATO, STAFF, { hasta: antes, revision: 4, motivo: 'se acortó' })
    expect(exigirQueStripeNoCobreUnPlan).not.toHaveBeenCalled()
    expect(moverFinDelContratoLocal).toHaveBeenCalledWith(tx, CONTRATO, antes, 4, STAFF)
  })

  it('🔴 (Codex C r5) corregirFin de un PREPAGO hacia adelante → 409 PREPAGO_NO_SE_ALARGA ANTES de hablar con Stripe; hacia atrás, sí', async () => {
    prismaMock.contratoLocal.findUnique.mockResolvedValue(contratoLocal({ tipo: 'PREPAGO' }) as never)
    await expect(corregirFin(CONTRATO, STAFF, { hasta: new Date(Date.now() + 40 * DIA), revision: 4, motivo: 'x' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PREPAGO_NO_SE_ALARGA',
      message: 'Un plan pagado no se alarga: para dar días de más, da una cortesía.',
    })
    expect(exigirQueStripeNoCobreUnPlan).not.toHaveBeenCalled()
    expect(moverFinDelContratoLocal).not.toHaveBeenCalled()
    const antes = new Date(Date.now() + 3 * DIA)
    await corregirFin(CONTRATO, STAFF, { hasta: antes, revision: 4, motivo: 'se acortó' })
    expect(exigirQueStripeNoCobreUnPlan).not.toHaveBeenCalled()
    expect(moverFinDelContratoLocal).toHaveBeenCalledWith(tx, CONTRATO, antes, 4, STAFF)
  })

  it('🔴 corregirFin con una revisión vieja (pantalla vieja) → 409 CONTRATO_CAMBIO ANTES de hablar con Stripe', async () => {
    const despues = new Date(Date.now() + 40 * DIA)
    await expect(corregirFin(CONTRATO, STAFF, { hasta: despues, revision: 3, motivo: 'x' })).rejects.toMatchObject({
      code: 'CONTRATO_CAMBIO',
    })
    expect(exigirQueStripeNoCobreUnPlan).not.toHaveBeenCalled()
    expect(moverFinDelContratoLocal).not.toHaveBeenCalled()
  })
})

describe('corregirFin — PRUEBA, PREPAGO o CORTESIA; también hacia atrás', () => {
  const hasta = new Date(Date.now() + 3 * DIA)

  it('con el interruptor apagado corre: candados del negocio del contrato → mueve con la revisión que mandó → su auditoría', async () => {
    mockListos = false
    const c = await corregirFin(CONTRATO, STAFF, { hasta, revision: 4, motivo: 'Se acordó otra fecha' })
    expect(tomarCandadosDelPlan).toHaveBeenCalledWith(tx, VENUE, { esperar: true })
    expect(moverFinDelContratoLocal).toHaveBeenCalledWith(tx, CONTRATO, hasta, 4, STAFF)
    expect(orden).toEqual(['obligaciones', 'candado de cancelar el plan', 'candados', 'escribe', 'auditoria'])
    expect(auditoria('PLAN_LOCAL_FIN_CORREGIDO')).toMatchObject({
      staffId: STAFF,
      venueId: VENUE,
      entityId: CONTRATO,
      data: { motivo: 'Se acordó otra fecha', antes: { revision: 4 }, despues: { endsAt: hasta.toISOString(), revision: 5 } },
    })
    expect(c.endsAt).toEqual(hasta)
  })

  it('el tope baja (cortesía sin límite corregida hacia atrás): recorta DENTRO de la transacción con el tope nuevo', async () => {
    ;(topeDeUsuarios as jest.Mock).mockReset().mockResolvedValueOnce(null).mockResolvedValueOnce(2)
    await corregirFin(CONTRATO, STAFF, { hasta, revision: 4, motivo: 'cortesía negativa' })
    expect(ajustarEquipoEn).toHaveBeenCalledWith(tx, VENUE, { cap: 2 })
  })

  // M1: cuando la corrección TERMINA el contrato (hasta ≤ inicio), la fila guarda también el `hasta` que se pidió.
  it('corregir en o antes del inicio lo termina y la auditoría guarda el `pedido`', async () => {
    const pedido = new Date(Date.now() - 10 * DIA)
    const inicio = contratoLocal().startsAt
    ;(moverFinDelContratoLocal as jest.Mock).mockImplementationOnce(async (_tx, id, _endsAt, revision) =>
      contratoLocal({ id, endsAt: inicio, endedAt: new Date(), revision: revision + 1 }),
    )
    await corregirFin(CONTRATO, STAFF, { hasta: pedido, revision: 4, motivo: 'cortesía negativa' })
    expect(auditoria('PLAN_LOCAL_FIN_CORREGIDO')).toMatchObject({
      data: { despues: { terminado: true, pedido: pedido.toISOString(), endsAt: inicio.toISOString() } },
    })
  })

  it('(Codex C r7 #3) el mismo fin: el escritor no cambia nada (misma revisión) y no queda PLAN_LOCAL_FIN_CORREGIDO; devuelve el contrato tal cual', async () => {
    const actual = contratoLocal({ tipo: 'PREPAGO' })
    prismaMock.contratoLocal.findUnique.mockResolvedValue(actual as never)
    ;(moverFinDelContratoLocal as jest.Mock).mockImplementationOnce(async () => {
      orden.push('escribe')
      return actual
    })
    await expect(corregirFin(CONTRATO, STAFF, { hasta: actual.endsAt, revision: 4, motivo: 'la misma' })).resolves.toEqual(actual)
    expect(moverFinDelContratoLocal).toHaveBeenCalledWith(tx, CONTRATO, actual.endsAt, 4, STAFF)
    expect(auditoria('PLAN_LOCAL_FIN_CORREGIDO')).toBeUndefined()
  })

  it('revisión vieja → el 409 CONTRATO_CAMBIO del escritor sale tal cual y no audita', async () => {
    const { ConflictError } = jest.requireActual('@/errors/AppError')
    ;(moverFinDelContratoLocal as jest.Mock).mockRejectedValueOnce(
      new ConflictError('El plan cambió mientras tanto. Vuelve a cargarlo.', 'CONTRATO_CAMBIO'),
    )
    await expect(corregirFin(CONTRATO, STAFF, { hasta, revision: 1, motivo: 'otra' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'CONTRATO_CAMBIO',
    })
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
  })

  it('(Codex b1d r6 #3) ya no registra el aviso del día después del commit: lo registra el escritor del fin dentro de la transacción', async () => {
    await corregirFin(CONTRATO, STAFF, { hasta, revision: 4, motivo: 'termina hoy' })
    expect(registrarAvisoDelDia).not.toHaveBeenCalled()
  })

  it('un contrato que no existe → 404; una PRORROGA → 400 (se corrige su contrato de origen)', async () => {
    prismaMock.contratoLocal.findUnique.mockResolvedValueOnce(null)
    await expect(corregirFin(CONTRATO, STAFF, { hasta, revision: 4, motivo: 'otra' })).rejects.toMatchObject({ statusCode: 404 })
    prismaMock.contratoLocal.findUnique.mockResolvedValue(contratoLocal({ tipo: 'PRORROGA' }) as never)
    await expect(corregirFin(CONTRATO, STAFF, { hasta, revision: 4, motivo: 'otra' })).rejects.toMatchObject({ statusCode: 400 })
    expect(moverFinDelContratoLocal).not.toHaveBeenCalled()
  })
})

describe('C1: cambiarElPlan exportado y genérico (r7 #11, r8 #8, r13 #1, r7 #10)', () => {
  const sinNada = async () => ({ resultado: { intento: 'cintento', yaEstaba: false }, auditar: async () => undefined })

  it('cambiarElPlan devuelve el resultado de escribir; darCortesia, extenderPrueba y corregirFin siguen devolviendo su ContratoLocal', async () => {
    await expect(cambiarElPlan(VENUE, async () => ({ daCobertura: false }), sinNada)).resolves.toEqual({
      intento: 'cintento',
      yaEstaba: false,
    })
    await expect(darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: new Date(Date.now() + 30 * DIA) })).resolves.toMatchObject({
      id: 'cnueva',
    })
    prismaMock.contratoLocal.findFirst.mockResolvedValue(contratoLocal() as never)
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(3)
    await expect(extenderPrueba(VENUE, STAFF, { dias: 5 })).resolves.toMatchObject({ id: CONTRATO, revision: 5 })
    await expect(corregirFin(CONTRATO, STAFF, { hasta: new Date(Date.now() + 3 * DIA), revision: 4, motivo: 'x' })).resolves.toMatchObject({
      id: CONTRATO,
    })
  })

  it('conLaOferta toma plan-offer-publish después de Stripe y antes de las invitaciones (orden de llamadas); sin ella, no lo toma', async () => {
    await cambiarElPlan(VENUE, async () => ({ daCobertura: true }), sinNada, { conLaOferta: true })
    expect(orden).toEqual(['obligaciones', 'candado de cancelar el plan', 'stripe', 'oferta', 'candados'])
    expect(tomarCandadoDeLaOferta).toHaveBeenCalledWith(tx)
    orden = []
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(3)
    await cambiarElPlan(VENUE, async () => ({ daCobertura: true }), sinNada)
    expect(orden).toEqual(['obligaciones', 'candado de cancelar el plan', 'stripe', 'candados'])
  })

  it('sinVencerCompras y las funcionesDelPlan de revisar pasan a la revisión de Stripe; sin la opción, darCortesia la llama como hoy (vence la liga)', async () => {
    await cambiarElPlan(VENUE, async () => ({ daCobertura: true, funcionesDelPlan: ['INVENTORY_TRACKING'] }), sinNada, {
      sinVencerCompras: true,
    })
    expect((exigirQueStripeNoCobreUnPlan as jest.Mock).mock.calls[0]).toEqual([
      tx,
      VENUE,
      { sinVencerCompras: true, funcionesDelPlan: ['INVENTORY_TRACKING'] },
    ])
    ;(exigirQueStripeNoCobreUnPlan as jest.Mock).mockClear()
    ;(topeDeUsuarios as jest.Mock).mockResolvedValue(3)
    await darCortesia(VENUE, STAFF, { planId: 'PRO', hasta: new Date(Date.now() + 30 * DIA) })
    expect((exigirQueStripeNoCobreUnPlan as jest.Mock).mock.calls[0]).toEqual([tx, VENUE])
  })

  it('el tope baja con un contrato LOCAL que trae selección: recorta con ella y la marca usada; sin selección, como B', async () => {
    const nuevo = { fuente: 'LOCAL', contratoId: 'cprepago', seatCap: 2 }
    ;(topeDeUsuarios as jest.Mock).mockReset().mockResolvedValueOnce(null)
    ;(topeYContrato as jest.Mock).mockResolvedValueOnce({ cap: 2, nuevo })
    ;(seleccionPorAplicar as jest.Mock).mockResolvedValueOnce({ fuente: 'LOCAL', contratoId: 'cprepago', keep: ['sv_cajera'] })
    await cambiarElPlan(VENUE, async () => ({ daCobertura: false }), sinNada)
    expect(topeYContrato).toHaveBeenCalledWith(VENUE, tx)
    expect(seleccionPorAplicar).toHaveBeenCalledWith(tx, VENUE, nuevo)
    expect(ajustarEquipoEn).toHaveBeenCalledWith(tx, VENUE, { cap: 2, keepStaffVenueIds: ['sv_cajera'] })
    expect(marcarSeleccionUsada).toHaveBeenCalledWith(
      tx,
      { fuente: 'LOCAL', contratoId: 'cprepago', keep: ['sv_cajera'] },
      expect.any(Date),
    )

    jest.clearAllMocks()
    ;(topeDeUsuarios as jest.Mock).mockReset().mockResolvedValueOnce(null)
    ;(topeYContrato as jest.Mock).mockResolvedValueOnce({ cap: 2 })
    await cambiarElPlan(VENUE, async () => ({ daCobertura: false }), sinNada)
    expect(ajustarEquipoEn).toHaveBeenCalledWith(tx, VENUE, { cap: 2 })
    expect(marcarSeleccionUsada).not.toHaveBeenCalled()
  })
})
