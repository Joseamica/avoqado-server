/**
 * Planes libres, B5 (E1 y E3): la prueba local sin tarjeta. Una sola regla (`puedeEmpezarPruebaLocal`) para el alta y la demo, y
 * `empezarPruebaLocal`, que cierra el alta con la prueba dentro de la misma transacción (`terminarAltaCobrada`, simulado aquí: tiene
 * su suite y su prueba contra Postgres). La oferta vigente, el escritor del contrato y el restaurador se simulan.
 */
import logger from '@/config/logger'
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
jest.mock('@/services/planesLibres/contratoLocal.service', () => ({
  crearContratoLocal: jest.fn(),
  restaurarLugares: jest.fn().mockResolvedValue(0),
}))
jest.mock('@/services/planesLibres/planQueManda', () => ({ tomarCandadoDeObligaciones: jest.fn().mockResolvedValue(true) }))

import { Prisma } from '@prisma/client'
import { ofertaVigente, type OfertaVigente } from '@/services/billing/planOffer'
import { MENSAJE_PLAN_FUERA_DE_VENTA, type PlanOfferDefinitionV2 } from '@/services/billing/planOfferV2'
import { terminarAltaCobrada } from '@/services/onboarding/terminarAltaCobrada'
import { crearContratoLocal, restaurarLugares } from '@/services/planesLibres/contratoLocal.service'
import { tomarCandadoDeObligaciones } from '@/services/planesLibres/planQueManda'
import { empezarPruebaLocal, escribirPruebaLocal, puedeEmpezarPruebaLocal } from '@/services/planesLibres/pruebaLocal.service'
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
    prismaMock.venue.findFirst.mockResolvedValue({ id: VENUE })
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
      return { estado, venue: { id: VENUE } }
    })
    ;(tomarCandadoDeObligaciones as jest.Mock).mockImplementation(async () => (orden.push('obligaciones'), true))
    ;(crearContratoLocal as jest.Mock).mockImplementation(async () => (orden.push('contrato'), contrato))
    return orden
  }

  it('cierra el alta por «prueba-local» con el candado de obligaciones (esperando) antes que la organización, y restaura después', async () => {
    const orden = cierreQueCorre()
    const r = await empezarPruebaLocal(ORG, STAFF, entrada)

    expect(r).toEqual({ contrato, yaExistia: false })
    expect(terminarAltaCobrada).toHaveBeenCalledWith(ORG, expect.objectContaining({ via: 'prueba-local', staffId: STAFF }))
    expect(tomarCandadoDeObligaciones).toHaveBeenCalledWith(prismaMock, VENUE, { esperar: true })
    expect(orden).toEqual(['obligaciones', 'organizacion FOR UPDATE', 'contrato', 'completedAt'])
    expect(restaurarLugares).toHaveBeenCalledWith(VENUE)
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
    expect(restaurarLugares).not.toHaveBeenCalled()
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

  it('🔴 restaurar los lugares falla DESPUÉS del commit → la respuesta sigue siendo el éxito con la prueba, y se grita', async () => {
    cierreQueCorre()
    ;(restaurarLugares as jest.Mock).mockRejectedValueOnce(new Error('seat-cap ocupado'))
    expect(await empezarPruebaLocal(ORG, STAFF, entrada)).toEqual({ contrato, yaExistia: false })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('🚨'),
      expect.objectContaining({ venueId: VENUE, error: 'seat-cap ocupado' }),
    )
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

  it('si la escritura de la prueba truena dentro del cierre, el error sube (el cierre no se completa) y no se restaura nada', async () => {
    ;(terminarAltaCobrada as jest.Mock).mockImplementation(async (_org, o) => {
      await o.antesDelCierre(prismaMock, VENUE)
      await o.dentroDelCierre(prismaMock, VENUE)
      return { estado: 'TERMINADA', venue: { id: VENUE } }
    })
    ;(crearContratoLocal as jest.Mock).mockRejectedValue(new Error('se cayó la base'))
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toThrow('se cayó la base')
    expect(restaurarLugares).not.toHaveBeenCalled()
  })

  it('sin negocio en la organización → 409 ONBOARDING_VENUE_MISSING', async () => {
    prismaMock.venue.findFirst.mockResolvedValue(null)
    await expect(empezarPruebaLocal(ORG, STAFF, entrada)).rejects.toMatchObject({ code: 'ONBOARDING_VENUE_MISSING' })
  })
})
