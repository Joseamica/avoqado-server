/**
 * Planes libres, B5 (E1 y E3): la prueba local sin tarjeta. Una sola regla (`puedeEmpezarPruebaLocal`) para el alta y la demo, y
 * `empezarPruebaLocal`, que cierra el alta con la prueba dentro de la misma transacción (`terminarAltaCobrada`, simulado aquí: tiene
 * su suite y su prueba contra Postgres). La oferta vigente, el escritor del contrato y el restaurador se simulan.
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
}))
jest.mock('@/services/onboarding/terminarAltaCobrada', () => ({ terminarAltaCobrada: jest.fn() }))
jest.mock('@/services/onboarding/bienvenidaDelAlta', () => ({ mandarBienvenidaDelAlta: jest.fn() }))
jest.mock('@/services/planesLibres/contratoLocal.service', () => ({
  crearContratoLocal: jest.fn(),
}))
jest.mock('@/services/planesLibres/sinPlanQueStripeCobre', () => ({
  exigirQueStripeNoCobreUnPlan: jest.fn(),
  TIMEOUT_CON_STRIPE_MS: 90_000,
}))
jest.mock('@/services/planesLibres/planQueManda', () => {
  const real = jest.requireActual('@/services/planesLibres/planQueManda')
  return {
    tomarCandadoDeObligaciones: jest.fn().mockResolvedValue(true),
    planQueManda: jest.fn(),
    cobroEnCursoSiVencio: real.cobroEnCursoSiVencio,
    COBRO_EN_CURSO: real.COBRO_EN_CURSO,
    MENSAJE_COBRO_EN_CURSO: real.MENSAJE_COBRO_EN_CURSO,
    TIMEOUT_CON_ESPERA_DEL_CANDADO_MS: real.TIMEOUT_CON_ESPERA_DEL_CANDADO_MS,
  }
})

import { Prisma } from '@prisma/client'
import { ofertaVigente, type OfertaVigente } from '@/services/billing/planOffer'
import { MENSAJE_PLAN_FUERA_DE_VENTA, type PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { terminarAltaCobrada } from '@/services/onboarding/terminarAltaCobrada'
import { mandarBienvenidaDelAlta } from '@/services/onboarding/bienvenidaDelAlta'
import { crearContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { planQueManda, tomarCandadoDeObligaciones } from '@/services/planesLibres/planQueManda'
import { empezarPruebaLocal, escribirPruebaLocal, puedeEmpezarPruebaLocal } from '@/services/planesLibres/pruebaLocal.service'
import { exigirQueStripeNoCobreUnPlan } from '@/services/planesLibres/sinPlanQueStripeCobre'
import { ConflictError } from '@/errors/AppError'
import { definicionDePrueba, definicionV2DePrueba } from '@tests/__helpers__/planOfferFixtures'

const ORG = 'corg0000000000000000000001'
const VENUE = 'cvenue000000000000000000a'
const STAFF = 'cstaff000000000000000000a'
const DIA = 86_400_000
const LIGA = 'liga-buena-del-oculto'

function conOculto(): PlanOfferDefinitionV2 {
  const d = definicionV2DePrueba()
  const basico = d.planes.find(p => p.id === 'BASICO_2')!
  const oculto = { ...basico, id: 'OCULTO_B5', displayName: 'Oculto', estado: 'OCULTO' as const, trialDays: 14, ligaToken: LIGA }
  const sinCero = { ...basico, id: 'SIN_DIAS', displayName: 'Sin días', trialDays: 0 }
  const planes = [d.planes[0], basico, oculto, sinCero, ...d.planes.slice(2)].map((p, rango) => ({ ...p, rango }))
  return { schemaVersion: 2, planes }
}
const v2 = (definition: PlanOfferDefinitionV2 = conOculto()): OfertaVigente => ({
  number: 7,
  versionId: 'cver',
  definition,
  respaldo: false,
})
const respaldo = (): OfertaVigente => ({ number: 1, versionId: null, definition: definicionDePrueba(), respaldo: true })

const rechazo = (codigo: string) => expect.objectContaining({ ok: false, codigo })

beforeEach(() => {
  jest.clearAllMocks()
  mockListos = true
  ;(planQueManda as jest.Mock).mockResolvedValue({ fuente: 'NINGUNO', planId: 'FREE' })
})

describe('puedeEmpezarPruebaLocal — la misma regla para el alta y la demo', () => {
  it('con el interruptor apagado → PLANES_LIBRES_APAGADO, aunque el plan se venda', () => {
    mockListos = false
    expect(puedeEmpezarPruebaLocal(v2(), 'BASICO_2')).toEqual({
      ok: false,
      codigo: 'PLANES_LIBRES_APAGADO',
      mensaje: 'Esta forma de empezar todavía no está disponible.',
    })
  })

  it('sobre el respaldo o una v1 publicada → PLANES_LIBRES_APAGADO (el carril local nunca abre sobre la oferta clásica)', () => {
    expect(puedeEmpezarPruebaLocal(respaldo(), 'PRO')).toEqual(rechazo('PLANES_LIBRES_APAGADO'))
    expect(puedeEmpezarPruebaLocal({ ...respaldo(), respaldo: false, number: 3 }, 'PRO')).toEqual(rechazo('PLANES_LIBRES_APAGADO'))
  })

  it('un plan a la venta, sin tarjeta y con días → lo devuelve', () => {
    expect(puedeEmpezarPruebaLocal(v2(), 'BASICO_2')).toEqual({
      ok: true,
      plan: expect.objectContaining({ id: 'BASICO_2', trialDays: 30 }),
    })
  })

  it('OCULTO: sólo con SU liga; sin liga, con otra o con un id que no existe, el MISMO 409 (no dice si la liga existe)', () => {
    expect(puedeEmpezarPruebaLocal(v2(), 'OCULTO_B5', LIGA)).toEqual({ ok: true, plan: expect.objectContaining({ id: 'OCULTO_B5' }) })
    const fuera = { ok: false, codigo: 'PLAN_FUERA_DE_VENTA', mensaje: MENSAJE_PLAN_FUERA_DE_VENTA }
    expect(puedeEmpezarPruebaLocal(v2(), 'OCULTO_B5')).toEqual(fuera)
    expect(puedeEmpezarPruebaLocal(v2(), 'OCULTO_B5', 'otra-liga')).toEqual(fuera)
    expect(puedeEmpezarPruebaLocal(v2(), 'NO_EXISTE', LIGA)).toEqual(fuera)
  })

  it('pide tarjeta, no tiene días o es Gratis → PLAN_SIN_PRUEBA_LOCAL', () => {
    const mensaje = 'Este plan no tiene prueba gratis sin tarjeta. Elige otro plan o agrega tu tarjeta.'
    expect(puedeEmpezarPruebaLocal(v2(), 'PRO')).toEqual({ ok: false, codigo: 'PLAN_SIN_PRUEBA_LOCAL', mensaje })
    expect(puedeEmpezarPruebaLocal(v2(), 'SIN_DIAS')).toEqual(rechazo('PLAN_SIN_PRUEBA_LOCAL'))
    expect(puedeEmpezarPruebaLocal(v2(), 'FREE')).toEqual(rechazo('PLAN_SIN_PRUEBA_LOCAL'))
  })
})

describe('escribirPruebaLocal — dentro de la transacción de quien llama', () => {
  const tx = prismaMock as never

  it('congela funciones, usuarios y número de la vigente; dura trialDays desde ahora', async () => {
    ;(ofertaVigente as jest.Mock).mockResolvedValue(v2())
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
    ;(crearContratoLocal as jest.Mock).mockImplementation(async (_tx, c) => ({ id: 'cnuevo', ...c }))
    const antes = Date.now()

    const r = await escribirPruebaLocal(tx, VENUE, { planId: 'BASICO_2', clientKey: 'llave-12345', staffId: STAFF })

    expect(ofertaVigente).toHaveBeenCalledWith(tx)
    const c = (crearContratoLocal as jest.Mock).mock.calls[0][1]
    expect(c).toMatchObject({
      venueId: VENUE,
      tipo: 'PRUEBA',
      planId: 'BASICO_2',
      ofertaNumero: 7,
      featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
      seatCap: 3,
      clientKey: 'llave-12345',
      creadoPorId: STAFF,
    })
    expect(c.startsAt.getTime()).toBeGreaterThanOrEqual(antes)
    expect(c.endsAt.getTime() - c.startsAt.getTime()).toBe(30 * DIA)
    expect(r.yaExistia).toBe(false)
  })

  it('si el negocio ya tiene su PRUEBA (aunque haya terminado), la devuelve tal cual y no escribe', async () => {
    const vieja = { id: 'cvieja', tipo: 'PRUEBA', endedAt: new Date('2026-01-01') }
    prismaMock.contratoLocal.findFirst.mockResolvedValue(vieja)
    expect(await escribirPruebaLocal(tx, VENUE, { planId: 'BASICO_2', staffId: STAFF })).toEqual({ contrato: vieja, yaExistia: true })
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })

  // D8 (Codex b1b r4 #2): la prueba ya no INTENTA el candado de «Reactivar» (tras limpiar la demo daba 409); ese cruce lo corrige el
  // vigilante. Escribe con sólo el candado de obligaciones que ya tomó quien llama.
  it('🔴 escribe sin tomar ni intentar ningún candado propio', async () => {
    ;(ofertaVigente as jest.Mock).mockResolvedValue(v2())
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
    ;(crearContratoLocal as jest.Mock).mockImplementation(async (_tx, c) => ({ id: 'cnuevo', ...c }))
    expect((await escribirPruebaLocal(tx, VENUE, { planId: 'BASICO_2', staffId: STAFF })).yaExistia).toBe(false)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
  })

  // D8 (Codex b1b r9 #3): la conversión de demo decide oferta, plan y regla ANTES de limpiar; aquí ya no se vuelven a decidir.
  it('🔴 con la decisión previa de la demo no vuelve a leer la oferta ni la regla del plan pagado: escribe con lo decidido', async () => {
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
    prismaMock.venueFeature.findFirst.mockResolvedValue({ id: 'cvf' } as never) // un Pro con tarjeta que llegó después de decidir
    ;(crearContratoLocal as jest.Mock).mockImplementation(async (_tx, c) => ({ id: 'cnuevo', ...c }))
    const vigente = v2()
    const plan = (vigente.definition as PlanOfferDefinitionV2).planes.find(p => p.id === 'BASICO_2')! as never
    const r = await escribirPruebaLocal(tx, VENUE, { planId: 'BASICO_2', staffId: STAFF }, { vigente, plan })
    expect(r.yaExistia).toBe(false)
    expect(ofertaVigente).not.toHaveBeenCalled()
    expect(planQueManda).not.toHaveBeenCalled()
    expect(prismaMock.venueFeature.findFirst).not.toHaveBeenCalled()
    expect(crearContratoLocal).toHaveBeenCalledWith(tx, expect.objectContaining({ planId: 'BASICO_2', ofertaNumero: vigente.number }))
    prismaMock.venueFeature.findFirst.mockReset()
  })

  // C1 (Codex b1b r1 #1): una prueba local nunca nace encima de un plan pagado que ya manda.
  it.each(['CLASICO', 'HIBRIDO'])(
    'ya manda un plan %s pagado → 409 PLAN_YA_ACTIVO y no escribe (lo lee con la transacción)',
    async fuente => {
      ;(ofertaVigente as jest.Mock).mockResolvedValue(v2())
      prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
      ;(planQueManda as jest.Mock).mockResolvedValue({ fuente, planId: 'PRO' })
      prismaMock.venueFeature.findFirst.mockResolvedValue({ id: 'cvf' } as never)
      await expect(escribirPruebaLocal(tx, VENUE, { planId: 'BASICO_2', staffId: STAFF })).rejects.toMatchObject({
        statusCode: 409,
        code: 'PLAN_YA_ACTIVO',
      })
      expect((planQueManda as jest.Mock).mock.calls[0][0]).toBe(VENUE)
      expect((planQueManda as jest.Mock).mock.calls[0][2]).toBe(tx)
      expect(crearContratoLocal).not.toHaveBeenCalled()
    },
  )

  // R3 (Codex b1b r2 #3): un Pro clásico de prueba o regalado por el SUPERADMIN, sin suscripción de Stripe, no es un plan pagado.
  it('manda un CLASICO sin Stripe (prueba o regalo) y sin contrato híbrido → escribe la prueba local', async () => {
    ;(ofertaVigente as jest.Mock).mockResolvedValue(v2())
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
    ;(planQueManda as jest.Mock).mockResolvedValue({ fuente: 'CLASICO', planId: 'PRO' })
    prismaMock.venueFeature.findFirst.mockResolvedValue(null)
    prismaMock.hybridContract.findFirst.mockResolvedValue(null)
    ;(crearContratoLocal as jest.Mock).mockImplementation(async (_tx, c) => ({ id: 'cnuevo', ...c }))
    expect((await escribirPruebaLocal(tx, VENUE, { planId: 'BASICO_2', staffId: STAFF })).yaExistia).toBe(false)
    const pagada = prismaMock.venueFeature.findFirst.mock.calls[0][0] as { where: Record<string, unknown> }
    expect(pagada.where).toMatchObject({ venueId: VENUE, stripeSubscriptionId: { not: null } })
  })

  it('manda un CLASICO con un contrato híbrido vivo (cobro programado) → 409 PLAN_YA_ACTIVO', async () => {
    ;(ofertaVigente as jest.Mock).mockResolvedValue(v2())
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
    ;(planQueManda as jest.Mock).mockResolvedValue({ fuente: 'CLASICO', planId: 'PRO' })
    prismaMock.venueFeature.findFirst.mockResolvedValue(null)
    prismaMock.hybridContract.findFirst.mockResolvedValue({ id: 'chib' } as never)
    await expect(escribirPruebaLocal(tx, VENUE, { planId: 'BASICO_2', staffId: STAFF })).rejects.toMatchObject({ code: 'PLAN_YA_ACTIVO' })
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })

  it('la oferta cambió entre la revisión y el candado (plan retirado) → 409 y no escribe', async () => {
    const d = conOculto()
    d.planes = d.planes.map(p => (p.id === 'BASICO_2' ? { ...p, estado: 'RETIRADO' as const } : p))
    ;(ofertaVigente as jest.Mock).mockResolvedValue(v2(d))
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
    await expect(escribirPruebaLocal(tx, VENUE, { planId: 'BASICO_2', staffId: STAFF })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_FUERA_DE_VENTA',
    })
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })
})

describe('empezarPruebaLocal — el alta con la prueba (E1)', () => {
  const entrada = { planId: 'BASICO_2', clientKey: 'llave-12345' }
  const contrato = { id: 'cnuevo', tipo: 'PRUEBA', venueId: VENUE }

  beforeEach(() => {
    prismaMock.venue.findFirst.mockResolvedValue({ id: VENUE, status: 'ONBOARDING' })
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
    ;(ofertaVigente as jest.Mock).mockResolvedValue(v2())
    ;(crearContratoLocal as jest.Mock).mockResolvedValue(contrato)
  })

  /** Hace lo que hace el cierre real con sus dos ganchos: antes del candado de la organización, y dentro. */
  function cierreQueCorre(estado: 'TERMINADA' | 'YA_TERMINADA' = 'TERMINADA') {
    const orden: string[] = []
    ;(terminarAltaCobrada as jest.Mock).mockImplementation(async (_org, o) => {
      const tx = prismaMock
      await o.antesDelCierre(tx, VENUE)
      orden.push('organizacion FOR UPDATE')
      await o.dentroDelCierre(tx, VENUE)
      orden.push('completedAt')
      return { estado, venue: { id: VENUE, slug: 'negocio', name: 'Negocio', status: 'ACTIVE' } }
    })
    ;(tomarCandadoDeObligaciones as jest.Mock).mockImplementation(async () => (orden.push('obligaciones'), true))
    ;(crearContratoLocal as jest.Mock).mockImplementation(async () => (orden.push('contrato'), contrato))
    ;(exigirQueStripeNoCobreUnPlan as jest.Mock).mockImplementation(async () => void orden.push('stripe'))
    return orden
  }

  it('cierra el alta por «prueba-local» con el candado de obligaciones (esperando) antes que la organización; nadie vuelve solo', async () => {
    const orden = cierreQueCorre()
    const r = await empezarPruebaLocal(ORG, STAFF, entrada)

    expect(r).toEqual({ contrato, yaExistia: false })
    expect(terminarAltaCobrada).toHaveBeenCalledWith(ORG, expect.objectContaining({ via: 'prueba-local', staffId: STAFF }))
    expect(tomarCandadoDeObligaciones).toHaveBeenCalledWith(prismaMock, VENUE, { esperar: true })
    expect(orden).toEqual(['obligaciones', 'stripe', 'organizacion FOR UPDATE', 'contrato', 'completedAt'])
    expect(prismaMock.staffVenue.updateMany).not.toHaveBeenCalled()
  })

  // Codex D2 código r3 #5: el SERVIDOR cerró el alta sin el navegador: él manda la bienvenida (una vez, quien ganó) y guarda el idioma.
  it('🔴 al cerrar el alta con la prueba: la bienvenida una vez y el idioma del asistente', async () => {
    cierreQueCorre()
    await empezarPruebaLocal(ORG, STAFF, { ...entrada, language: 'en' })
    expect(terminarAltaCobrada).toHaveBeenCalledWith(ORG, expect.objectContaining({ via: 'prueba-local', language: 'en' }))
    expect(mandarBienvenidaDelAlta).toHaveBeenCalledTimes(1)
    expect(mandarBienvenidaDelAlta).toHaveBeenCalledWith(expect.objectContaining({ id: VENUE, slug: 'negocio' }))
  })

  it('si el alta ya estaba terminada (otra llamada ganó), no manda otra bienvenida', async () => {
    cierreQueCorre('YA_TERMINADA')
    prismaMock.contratoLocal.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(contrato as never)
    await empezarPruebaLocal(ORG, STAFF, entrada).catch(() => undefined)
    expect(mandarBienvenidaDelAlta).not.toHaveBeenCalled()
  })

  // D8 (parada 3, «A»): con el candado de obligaciones y ANTES de la organización, lo que Stripe todavía puede cobrar.
  it('🔴 Stripe todavía puede cobrarle un plan (suspendido, una compra abierta ya pagada) → 409 y no se escribe la prueba', async () => {
    const orden = cierreQueCorre()
    ;(exigirQueStripeNoCobreUnPlan as jest.Mock).mockRejectedValueOnce(new ConflictError('con tarjeta', 'PLAN_CLASICO_CON_TARJETA'))
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_CLASICO_CON_TARJETA' })
    expect(orden).toEqual(['obligaciones'])
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })

  it('con el interruptor apagado → 409 PLANES_LIBRES_APAGADO sin abrir la transacción', async () => {
    mockListos = false
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLANES_LIBRES_APAGADO',
      message: 'Esta forma de empezar todavía no está disponible.',
    })
    expect(terminarAltaCobrada).not.toHaveBeenCalled()
  })

  it('con un plan que pide tarjeta → 409 PLAN_SIN_PRUEBA_LOCAL sin abrir la transacción', async () => {
    await expect(empezarPruebaLocal(ORG, STAFF, { ...entrada, planId: 'PRO' })).rejects.toMatchObject({ code: 'PLAN_SIN_PRUEBA_LOCAL' })
    expect(terminarAltaCobrada).not.toHaveBeenCalled()
  })

  it('repetida (otra llave, otro navegador): devuelve la misma PRUEBA sin mover el plazo y sin tocar el alta', async () => {
    const previa = { id: 'cprevia', tipo: 'PRUEBA', endsAt: new Date('2026-12-30') }
    prismaMock.contratoLocal.findFirst.mockResolvedValue(previa)
    expect(await empezarPruebaLocal(ORG, STAFF, { ...entrada, clientKey: 'otra-llave-999' })).toEqual({
      contrato: previa,
      yaExistia: true,
    })
    expect(terminarAltaCobrada).not.toHaveBeenCalled()
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })

  it('otro cierre ganó mientras esperaba y dejó su PRUEBA: YA_TERMINADA → la misma PRUEBA', async () => {
    const ganadora = { id: 'cganadora', tipo: 'PRUEBA' }
    ;(terminarAltaCobrada as jest.Mock).mockResolvedValue({ estado: 'YA_TERMINADA', venue: { id: VENUE } })
    prismaMock.contratoLocal.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(ganadora)
    expect(await empezarPruebaLocal(ORG, STAFF, entrada)).toEqual({ contrato: ganadora, yaExistia: true })
  })

  it('el índice único de «una prueba por negocio» rechaza la segunda: se contesta la que quedó, nunca un 500', async () => {
    const ganadora = { id: 'cganadora', tipo: 'PRUEBA' }
    const choque = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'x' })
    ;(terminarAltaCobrada as jest.Mock).mockRejectedValue(choque)
    prismaMock.contratoLocal.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(ganadora)
    expect(await empezarPruebaLocal(ORG, STAFF, entrada)).toEqual({ contrato: ganadora, yaExistia: true })
  })

  it('🔴 el choque es de la llave de la petición (otro contrato del negocio ya la usa, sin PRUEBA) → 409 CLAVE_EN_USO, nunca 500', async () => {
    const choque = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', { code: 'P2002', clientVersion: 'x' })
    ;(terminarAltaCobrada as jest.Mock).mockRejectedValue(choque)
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null)
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({
      statusCode: 409,
      code: 'CLAVE_EN_USO',
      message: 'No pudimos empezar tu prueba. Intenta de nuevo.',
    })
  })

  it('el alta ya terminó por otro camino (sin PRUEBA) → 409 ONBOARDING_ALREADY_COMPLETED', async () => {
    ;(terminarAltaCobrada as jest.Mock).mockResolvedValue({ estado: 'YA_TERMINADA', venue: { id: VENUE } })
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({ statusCode: 409, code: 'ONBOARDING_ALREADY_COMPLETED' })
  })

  it.each([
    ['PLAN_NO_CONFIRMADO', 'PLAN_ACTIVATION_IN_PROGRESS'],
    ['CIERRE_EN_CURSO', 'PLAN_ACTIVATION_IN_PROGRESS'],
    ['SIN_TERMINOS', 'TERMS_NOT_ACCEPTED'],
    ['SIN_NEGOCIO', 'ONBOARDING_VENUE_MISSING'],
  ])('el cierre no pudo (%s) → 409 %s', async (motivo, code) => {
    ;(terminarAltaCobrada as jest.Mock).mockResolvedValue({ estado: 'NADA', motivo })
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({ statusCode: 409, code })
  })

  it('si la escritura de la prueba truena dentro del cierre, el error sube (el cierre no se completa)', async () => {
    ;(terminarAltaCobrada as jest.Mock).mockImplementation(async (_org, o) => {
      await o.antesDelCierre(prismaMock, VENUE)
      await o.dentroDelCierre(prismaMock, VENUE)
      return { estado: 'TERMINADA', venue: { id: VENUE } }
    })
    ;(crearContratoLocal as jest.Mock).mockRejectedValue(new Error('se cayó la base'))
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toThrow('se cayó la base')
  })

  // C3 (Codex b1b r1 #3): un negocio que sigue en demo se convierte desde su panel; la prueba no lo convierte a escondidas.
  it.each(['TRIAL', 'LIVE_DEMO'])('negocio en %s → 409 NEGOCIO_EN_DEMO antes de escribir', async status => {
    prismaMock.venue.findFirst.mockResolvedValue({ id: VENUE, status } as never)
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({
      statusCode: 409,
      code: 'NEGOCIO_EN_DEMO',
      message: 'Tu negocio todavía está en modo demo. Conviértelo desde tu panel para empezar tu prueba.',
    })
    expect(terminarAltaCobrada).not.toHaveBeenCalled()
  })

  // R4 (Codex b1b r2 #4): con el interruptor apagado, una demo sin prueba previa recibe el 409 de siempre, no el de la demo.
  it('demo sin prueba previa con el interruptor apagado → 409 PLANES_LIBRES_APAGADO (no NEGOCIO_EN_DEMO)', async () => {
    mockListos = false
    prismaMock.venue.findFirst.mockResolvedValue({ id: VENUE, status: 'TRIAL' } as never)
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({ statusCode: 409, code: 'PLANES_LIBRES_APAGADO' })
    expect(terminarAltaCobrada).not.toHaveBeenCalled()
  })

  // R6 (Codex b1b r2 NO-BLOQUEA #3): el SUPERADMIN pasó el negocio a demo después de la lectura de afuera: el cierre lo vuelve a leer.
  it('el negocio pasó a demo mientras esperaba: dentro del cierre → 409 NEGOCIO_EN_DEMO y no escribe la prueba', async () => {
    cierreQueCorre()
    prismaMock.venue.findUnique.mockResolvedValueOnce({ status: 'TRIAL' } as never)
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({ statusCode: 409, code: 'NEGOCIO_EN_DEMO' })
    expect(prismaMock.venue.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { id: VENUE } }))
    expect(crearContratoLocal).not.toHaveBeenCalled()
  })

  it.each(['PENDING_ACTIVATION', 'ONBOARDING'])('negocio en %s → sigue (regresión)', async status => {
    cierreQueCorre()
    prismaMock.venue.findFirst.mockResolvedValue({ id: VENUE, status } as never)
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).resolves.toEqual({ contrato, yaExistia: false })
  })

  // C1: el alta ya se pagó con tarjeta → la prueba no aplica, y no se escribe nada.
  it('el cierre dice PLAN_YA_PAGADO → 409 ONBOARDING_YA_PAGADA', async () => {
    ;(terminarAltaCobrada as jest.Mock).mockResolvedValue({ estado: 'NADA', motivo: 'PLAN_YA_PAGADO' })
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({
      statusCode: 409,
      code: 'ONBOARDING_YA_PAGADA',
      message: 'Tu plan ya está pagado. Termina tu registro para empezar a usarlo.',
    })
  })

  // F1: el cierre espera candados con su timeout propio; una espera vencida (también la de la organización) es 409, nunca 500.
  it('pasa el timeout propio al cierre', async () => {
    cierreQueCorre()
    await empezarPruebaLocal(ORG, STAFF, entrada)
    expect(terminarAltaCobrada).toHaveBeenCalledWith(ORG, expect.objectContaining({ timeoutMs: 90_000 }))
  })

  it('la espera del candado vence dentro del cierre (55P03) → 409 COBRO_EN_CURSO', async () => {
    const vencida = new Prisma.PrismaClientKnownRequestError('lock timeout', {
      code: 'P2010',
      clientVersion: 'x',
      meta: { code: '55P03' },
    })
    ;(terminarAltaCobrada as jest.Mock).mockRejectedValue(vencida)
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({
      statusCode: 409,
      code: 'COBRO_EN_CURSO',
      message: 'Hay un cobro en curso en este negocio. Intenta de nuevo en un minuto.',
    })
  })

  it('R5b: la transacción del cierre se agota esperando (P2028) → 409 COBRO_EN_CURSO', async () => {
    const agotada = new Prisma.PrismaClientKnownRequestError('Transaction already closed', { code: 'P2028', clientVersion: 'x' })
    ;(terminarAltaCobrada as jest.Mock).mockRejectedValue(agotada)
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
  })

  it('sin negocio en la organización → 409 ONBOARDING_VENUE_MISSING', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({ code: 'ONBOARDING_VENUE_MISSING' })
  })
})
