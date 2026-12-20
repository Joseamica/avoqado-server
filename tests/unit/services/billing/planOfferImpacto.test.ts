/**
 * Planes editables F2, Task 13 (fix round 1, I1): quién ya paga aparte nunca espera a Stripe sin límite.
 *   - cada consulta lleva 5 s y sin reintentos;
 *   - la vista previa deja de preguntar a los 10 s y lo que falta sale `sinConfirmar` (nunca se tira);
 *   - el aviso tras publicar se rinde a los 8 s, y también si el conteo truena.
 * Lo que cuentan contra Postgres está en `plan-offer.vista-previa-funciones.integration.test.ts`; aquí la base y Stripe se simulan.
 */
const mockPuedeCobrar = jest.fn()
jest.mock('@/services/stripe.service', () => ({ suscripcionPuedeCobrar: (...a: unknown[]) => mockPuedeCobrar(...a) }))
const mockRepartos = jest.fn()
jest.mock('@/services/access/repartosDeLaOferta', () => ({ repartosPublicados: (...a: unknown[]) => mockRepartos(...a) }))
jest.mock('@/services/access/basePlan.service', () => ({
  planMasAltoWhere: () => ({}),
  venuesWithFeatureAccess: jest.fn(),
  venuesWithCommissionsAccess: jest.fn(),
}))

import logger from '@/config/logger'
import { funcionesClasicas, REPARTO_V1, type Repartos } from '@/services/access/repartoDePlanes'
import {
  impactoEnLosNegocios,
  pagadasAparteTrasPublicar,
  PLAZO_DE_STRIPE_EN_LA_VISTA_PREVIA_MS,
  PLAZO_TRAS_PUBLICAR_MS,
  STRIPE_SIN_ESPERA,
} from '@/services/billing/planOfferImpacto'
import { prismaMock } from '@tests/__helpers__/setup'

/** v1 y la v2, que mete RESERVATIONS a Gratis. */
const REPARTOS: Repartos = {
  vigente: 2,
  versiones: [
    { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
    { numero: 2, publicadaEn: new Date('2026-12-01T00:00:00Z'), ...funcionesClasicas({ ...REPARTO_V1, FREE: ['RESERVATIONS'] }) },
  ],
}
const GANA_GRATIS = [{ plan: 'FREE' as const, gana: ['RESERVATIONS'], pierde: [] }]
/** `n` sueltas de RESERVATIONS con Stripe, cada una de su negocio. */
const sueltas = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `vf${String(i).padStart(3, '0')}`,
    venueId: `venue${String(i).padStart(3, '0')}`,
    stripeSubscriptionId: `sub_${i}`,
    venue: { name: `Negocio ${String(i).padStart(3, '0')}` },
  }))

let warn: jest.SpyInstance
beforeEach(() => {
  mockPuedeCobrar.mockReset().mockResolvedValue('SI')
  mockRepartos.mockReset().mockResolvedValue(REPARTOS)
  prismaMock.venueFeature.findMany.mockReset().mockResolvedValue([])
  prismaMock.hybridContract.findMany.mockReset().mockResolvedValue([])
  warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger)
})
afterEach(() => {
  jest.useRealTimers()
  jest.restoreAllMocks()
})

describe('cada consulta a Stripe', () => {
  it('lleva 5 s y sin los reintentos del SDK', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValueOnce(sueltas(1) as never)
    await impactoEnLosNegocios(GANA_GRATIS, REPARTOS.versiones[1].reparto)
    expect(STRIPE_SIN_ESPERA).toEqual({ timeout: 5_000, maxNetworkRetries: 0 })
    expect(mockPuedeCobrar).toHaveBeenCalledWith('sub_0', STRIPE_SIN_ESPERA)
  })
})

describe('la vista previa', () => {
  it('pasado su plazo ya no le pregunta a Stripe: lo que falta sale sinConfirmar, nunca se tira', async () => {
    let ahora = Date.now()
    jest.spyOn(Date, 'now').mockImplementation(() => ahora)
    // La primera tanda (10 a la vez) tarda más que el plazo entero.
    mockPuedeCobrar.mockImplementation(async () => {
      await Promise.resolve()
      ahora += PLAZO_DE_STRIPE_EN_LA_VISTA_PREVIA_MS + 1_000
      return 'SI'
    })
    prismaMock.venueFeature.findMany.mockResolvedValueOnce(sueltas(12) as never)

    const { pagadasAparte } = await impactoEnLosNegocios(GANA_GRATIS, REPARTOS.versiones[1].reparto)
    expect(mockPuedeCobrar).toHaveBeenCalledTimes(10)
    const [reservas] = pagadasAparte
    expect(reservas).toMatchObject({ code: 'RESERVATIONS', plan: 'FREE', total: 12, sinConfirmar: 2 })
    expect(reservas.negocios.filter(n => n.sinConfirmar).map(n => n.venueId)).toEqual(['venue010', 'venue011'])
  })
})

describe('el aviso tras publicar', () => {
  it('🔴 si Stripe no contesta, se rinde a los 8 s: sin el campo y con un aviso en el log', async () => {
    jest.useFakeTimers()
    mockPuedeCobrar.mockImplementation(() => new Promise(() => undefined)) // nunca contesta
    prismaMock.venueFeature.findMany.mockResolvedValueOnce(sueltas(1) as never)

    let resultado: unknown = 'pendiente'
    const respuesta = pagadasAparteTrasPublicar(2).then(r => (resultado = r))
    await jest.advanceTimersByTimeAsync(PLAZO_TRAS_PUBLICAR_MS - 1)
    expect(resultado).toBe('pendiente')
    await jest.advanceTimersByTimeAsync(1)
    await respuesta
    expect(resultado).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no se pudo contar'), { numero: 2, motivo: expect.stringContaining('8000') })
  })

  it('si el conteo truena: sin el campo y con un aviso en el log', async () => {
    prismaMock.venueFeature.findMany.mockRejectedValueOnce(new Error('base caída'))
    expect(await pagadasAparteTrasPublicar(2)).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('no se pudo contar'), { numero: 2, motivo: 'base caída' })
  })

  it('a tiempo: el resumen con el conteo de esa versión', async () => {
    prismaMock.venueFeature.findMany.mockResolvedValueOnce(sueltas(2) as never)
    expect(await pagadasAparteTrasPublicar(2)).toEqual([expect.objectContaining({ code: 'RESERVATIONS', plan: 'FREE', total: 2 })])
    // La v1 no metió nada a ningún plan.
    expect(await pagadasAparteTrasPublicar(1)).toBeUndefined()
  })
})

describe('P3 (planes libres): un contrato de un plan v2 no es una función pagada aparte', () => {
  it('sólo cuentan los contratos híbridos sin tier Y sin plan por su id (un Básico v2 trae `planId` y `planTier: null`)', async () => {
    await pagadasAparteTrasPublicar(2)
    expect(prismaMock.hybridContract.findMany).toHaveBeenCalled()
    for (const [arg] of prismaMock.hybridContract.findMany.mock.calls)
      expect((arg as { where: { AND: object[] } }).where.AND[0]).toEqual(expect.objectContaining({ planTier: null, planId: null }))
  })
})
