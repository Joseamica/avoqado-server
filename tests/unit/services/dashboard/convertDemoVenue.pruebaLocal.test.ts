/**
 * Planes libres, B5 (E3): convertir una demo con la prueba local sin tarjeta. Con `planId`, la regla de la prueba (la misma del alta)
 * se revisa ANTES de limpiar (un 409 deja la demo como estaba) y, en UNA transacción: candado de obligaciones → CAS de la demo →
 * PRUEBA; el tope de usuarios se restaura después. Sin `planId`, la conversión de siempre. Contra Postgres:
 * `tests/integration/onboarding/pruebaLocal.integration.test.ts`. El esquema de la ruta ya no quita `planId` ni `ligaToken`.
 */
const mockCleanDemoData = jest.fn()
jest.mock('@/services/onboarding/demoCleanup.service', () => ({
  ...jest.requireActual('@/services/onboarding/demoCleanup.service'),
  cleanDemoData: (...a: unknown[]) => mockCleanDemoData(...a),
}))
jest.mock('@/services/superadmin/kycReview.service', () => ({ notifySuperadminsNewKycSubmission: jest.fn().mockResolvedValue(undefined) }))
jest.mock('stripe', () => jest.fn().mockImplementation(() => ({})))
jest.mock('@/services/billing/planOffer', () => ({ ...jest.requireActual('@/services/billing/planOffer'), ofertaVigente: jest.fn() }))
jest.mock('@/services/planesLibres/pruebaLocal.service', () => ({
  ...jest.requireActual('@/services/planesLibres/pruebaLocal.service'),
  puedeEmpezarPruebaLocal: jest.fn(),
  escribirPruebaLocal: jest.fn(),
}))
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  tomarCandadoDeObligaciones: jest.fn(),
}))
jest.mock('@/services/planesLibres/contratoLocal.service', () => ({
  ...jest.requireActual('@/services/planesLibres/contratoLocal.service'),
  restaurarLugares: jest.fn().mockResolvedValue(0),
}))

import { VenueStatus } from '@prisma/client'
import logger from '@/config/logger'
import { prismaMock } from '@tests/__helpers__/setup'
import { convertDemoVenue } from '@/services/dashboard/venue.dashboard.service'
import { escribirPruebaLocal, puedeEmpezarPruebaLocal } from '@/services/planesLibres/pruebaLocal.service'
import { tomarCandadoDeObligaciones } from '@/services/planesLibres/planQueManda'
import { restaurarLugares } from '@/services/planesLibres/contratoLocal.service'
import { ofertaVigente } from '@/services/billing/planOffer'
import { convertDemoVenueSchema } from '@/schemas/dashboard/venue.schema'

const ORG_ID = 'clorgdemoprueba0000000001'
const VENUE_ID = 'clvenuedemoprueba00000001'
const STAFF_ID = 'clstaffdemoprueba00000001'
const documentos = {
  entityType: 'PERSONA_FISICA' as const,
  idDocumentUrl: 'https://example.com/id.pdf',
  rfcDocumentUrl: 'https://example.com/rfc.pdf',
  comprobanteDomicilioUrl: 'https://example.com/domicilio.pdf',
  caratulaBancariaUrl: 'https://example.com/caratula.pdf',
}
const convertido = { id: VENUE_ID, name: 'Negocio demo', slug: 'negocio-demo', status: VenueStatus.PENDING_ACTIVATION, features: [] }
const contrato = { id: 'clcontrato000000000000001', planId: 'BASICO_2', startsAt: new Date('2026-12-08'), endsAt: new Date('2027-01-07') }
const convertir = (extra: Record<string, unknown> = {}) =>
  convertDemoVenue(ORG_ID, VENUE_ID, STAFF_ID, { ...documentos, ...extra } as Parameters<typeof convertDemoVenue>[3])

let orden: string[]
function transaccion(cas = 1) {
  const tx = {
    venue: {
      updateMany: jest.fn().mockImplementation(async () => (orden.push('cas'), { count: cas })),
      findUniqueOrThrow: jest.fn().mockResolvedValue(convertido),
    },
  }
  prismaMock.$transaction.mockImplementationOnce((async (cb: (t: unknown) => unknown) => cb(tx)) as never)
  return tx
}

beforeEach(() => {
  jest.clearAllMocks()
  orden = []
  prismaMock.planOfferPointer.findUnique.mockReset().mockResolvedValue(null)
  prismaMock.venue.findFirst.mockResolvedValue({
    id: VENUE_ID,
    name: 'Negocio demo',
    slug: 'negocio-demo',
    status: VenueStatus.TRIAL,
  } as never)
  prismaMock.venue.update.mockResolvedValue(convertido as never)
  prismaMock.venueFeature.findMany.mockResolvedValue([])
  mockCleanDemoData.mockReset().mockImplementation(async () => (orden.push('limpieza'), { canalesEnLineaSinTarifa: [] }))
  ;(ofertaVigente as jest.Mock).mockResolvedValue({ number: 7, versionId: 'cv7', respaldo: false, definition: { schemaVersion: 2 } })
  ;(puedeEmpezarPruebaLocal as jest.Mock).mockReturnValue({ ok: true, plan: { id: 'BASICO_2' } })
  ;(tomarCandadoDeObligaciones as jest.Mock).mockImplementation(async () => (orden.push('obligaciones'), true))
  ;(escribirPruebaLocal as jest.Mock).mockImplementation(async () => (orden.push('prueba'), { contrato, yaExistia: false }))
})

describe('convertDemoVenue con planId (prueba local)', () => {
  it('limpia y luego, en UNA transacción: obligaciones → CAS → prueba; restaura los lugares y devuelve la prueba', async () => {
    const tx = transaccion()
    const r = await convertir({ planId: 'BASICO_2', ligaToken: 'liga-1' })

    expect(puedeEmpezarPruebaLocal).toHaveBeenCalledWith(expect.objectContaining({ number: 7 }), 'BASICO_2', 'liga-1')
    expect(orden).toEqual(['limpieza', 'obligaciones', 'cas', 'prueba'])
    expect(tomarCandadoDeObligaciones).toHaveBeenCalledWith(tx, VENUE_ID, { esperar: true })
    expect(tx.venue.updateMany).toHaveBeenCalledWith({
      where: { id: VENUE_ID, status: VenueStatus.TRIAL },
      data: expect.objectContaining({ status: VenueStatus.PENDING_ACTIVATION, kycStatus: 'PENDING_REVIEW' }),
    })
    expect(escribirPruebaLocal).toHaveBeenCalledWith(tx, VENUE_ID, { planId: 'BASICO_2', ligaToken: 'liga-1', staffId: STAFF_ID })
    expect(restaurarLugares).toHaveBeenCalledWith(VENUE_ID)
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
    expect(r).toMatchObject({ id: VENUE_ID, pruebaLocal: { id: contrato.id, planId: 'BASICO_2', yaExistia: false } })
  })

  it('🔴 restaurar los lugares falla DESPUÉS del commit → la respuesta sigue siendo el éxito con la prueba, y se grita', async () => {
    transaccion()
    ;(restaurarLugares as jest.Mock).mockRejectedValueOnce(new Error('seat-cap ocupado'))
    const r = await convertir({ planId: 'BASICO_2' })
    expect(r).toMatchObject({ id: VENUE_ID, pruebaLocal: { id: contrato.id, yaExistia: false } })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('🚨'),
      expect.objectContaining({ venueId: VENUE_ID, error: 'seat-cap ocupado' }),
    )
  })

  it('🔴 un plan que no pasa la regla → 409 con su código y la demo queda igual (ni limpieza ni transacción)', async () => {
    ;(puedeEmpezarPruebaLocal as jest.Mock).mockReturnValue({ ok: false, codigo: 'PLAN_FUERA_DE_VENTA', mensaje: 'fuera' })
    await expect(convertir({ planId: 'OCULTO_B5', ligaToken: 'mala' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_FUERA_DE_VENTA',
    })
    expect(mockCleanDemoData).not.toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
  })

  it('otra pestaña la convirtió (el CAS no mueve nada) → 409 VENUE_ALREADY_CONVERTED y no escribe la prueba', async () => {
    transaccion(0)
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toMatchObject({ statusCode: 409, code: 'VENUE_ALREADY_CONVERTED' })
    expect(escribirPruebaLocal).not.toHaveBeenCalled()
    expect(restaurarLugares).not.toHaveBeenCalled()
  })

  it('la limpieza ve que ya no es demo → 409 sin abrir la transacción', async () => {
    mockCleanDemoData.mockResolvedValue({ skippedReason: 'NOT_DEMO', canalesEnLineaSinTarifa: [] })
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toMatchObject({ code: 'VENUE_ALREADY_CONVERTED' })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('si la prueba truena dentro de la transacción, el error sube y no se restaura nada', async () => {
    transaccion()
    ;(escribirPruebaLocal as jest.Mock).mockRejectedValue(new Error('cambió la oferta'))
    await expect(convertir({ planId: 'BASICO_2' })).rejects.toThrow('cambió la oferta')
    expect(restaurarLugares).not.toHaveBeenCalled()
  })

  it('REGRESIÓN: sin planId, la conversión de siempre (sin regla de prueba ni transacción nueva)', async () => {
    const r = await convertir()
    expect(puedeEmpezarPruebaLocal).not.toHaveBeenCalled()
    expect(prismaMock.venue.update).toHaveBeenCalledTimes(1)
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(r).toEqual({ ...convertido, canalesEnLineaSinTarifa: [] })
  })
})

describe('convertDemoVenueSchema — planId y ligaToken llegan al servicio', () => {
  const cuerpo = (extra: Record<string, unknown>) => convertDemoVenueSchema.safeParse({ body: { ...documentos, ...extra } })

  it('los conserva cuando son válidos (validateRequest quita lo que el esquema no declara)', () => {
    const r = cuerpo({ planId: 'BASICO_2', ligaToken: 'x'.repeat(64) })
    expect(r.success && r.data.body).toMatchObject({ planId: 'BASICO_2', ligaToken: 'x'.repeat(64) })
  })

  it.each([
    [{ planId: 'basico' }, 'El plan no es válido.'],
    [{ planId: 'A' }, 'El plan no es válido.'],
    [{ ligaToken: '' }, 'La liga no es válida.'],
    [{ ligaToken: 'x'.repeat(65) }, 'La liga no es válida.'],
  ])('rechaza %j en español', (extra, mensaje) => {
    const r = cuerpo(extra)
    expect(r.success).toBe(false)
    expect(!r.success && r.error.issues.map(i => i.message)).toContain(mensaje)
  })
})
