/**
 * Planes libres B3 (I-2): el tope que leen restaurar y recortar sale ENTERO de la conexión de quien llama. Dentro de la
 * transacción no hay una segunda conexión que lea algo viejo ni se forme en la fila del pool mientras sostiene candados.
 */
import { prismaMock } from '../../../__helpers__/setup'
import { FREE_TIER_SEAT_CAP, getVenueSeatCap, topeDeUsuarios } from '@/services/access/seatCap.service'

const LEIDOS = ['venue', 'venueFeature', 'capabilityGrant', 'hybridContract', 'contratoLocal'] as const

/** Una transacción simulada: sin plan pagado, sin Básico, sin contratos nuevos (el camino clásico, que lee más). */
function txSimulada(filasPlan: unknown[] = []) {
  return {
    venue: {
      findUnique: jest.fn().mockResolvedValue({ seatCapExempt: false, organization: { seatCapExempt: false } }),
      findMany: jest.fn().mockResolvedValue([]),
    },
    venueFeature: { findMany: jest.fn().mockResolvedValue(filasPlan) },
    capabilityGrant: { findFirst: jest.fn().mockResolvedValue(null) },
    hybridContract: { findMany: jest.fn().mockResolvedValue([]) },
    contratoLocal: { findMany: jest.fn().mockResolvedValue([]) },
  }
}

function globalNoSeUso() {
  for (const modelo of LEIDOS)
    for (const [metodo, fn] of Object.entries(prismaMock[modelo] as Record<string, jest.Mock>))
      if (typeof fn === 'function' && 'mock' in fn)
        expect([`${modelo}.${metodo}`, fn.mock.calls.length]).toEqual([`${modelo}.${metodo}`, 0])
}

describe('topeDeUsuarios con una transacción', () => {
  beforeEach(() => jest.clearAllMocks())

  it('sin plan: Gratis, y cada lectura (negocio, plan clásico, contrato híbrido, Básico) va por la transacción', async () => {
    const tx = txSimulada()
    expect(await topeDeUsuarios('v1', new Date(), tx as never)).toBe(FREE_TIER_SEAT_CAP)
    expect(tx.venue.findUnique).toHaveBeenCalled()
    expect(tx.venueFeature.findMany).toHaveBeenCalled()
    expect(tx.capabilityGrant.findFirst).toHaveBeenCalled()
    expect(tx.hybridContract.findMany).toHaveBeenCalled()
    globalNoSeUso()
  })

  it('con Pro clásico vigente: sin límite, leído de la transacción', async () => {
    const tx = txSimulada([
      {
        active: true,
        suspendedAt: null,
        endDate: null,
        gracePeriodEndsAt: null,
        stripeSubscriptionId: 'sub_1',
        planOfferVersionNumber: 1,
        feature: { code: 'PLAN_PRO' },
      },
    ])
    expect(await topeDeUsuarios('v1', new Date(), tx as never)).toBeNull()
    globalNoSeUso()
  })

  // I-1: settleSeatsAfterHybridDelivery pasó de getVenueSeatCap a topeDeUsuarios; sin contratos nuevos, lo mismo.
  it.each([
    ['Gratis', txSimulada],
    [
      'Pro clásico',
      () =>
        txSimulada([
          {
            active: true,
            suspendedAt: null,
            endDate: null,
            gracePeriodEndsAt: null,
            stripeSubscriptionId: 's',
            planOfferVersionNumber: 1,
            feature: { code: 'PLAN_PRO' },
          },
        ]),
    ],
  ])('sin contratos nuevos contesta lo mismo que getVenueSeatCap (%s)', async (_n, hacer) => {
    const ahora = new Date()
    expect(await topeDeUsuarios('v1', ahora, hacer() as never)).toBe(await getVenueSeatCap('v1', hacer() as never, ahora))
  })

  it('negocio exento: sin límite y sin leer contratos', async () => {
    const tx = txSimulada()
    tx.venue.findUnique.mockResolvedValue({ seatCapExempt: true, organization: null })
    expect(await topeDeUsuarios('v1', new Date(), tx as never)).toBeNull()
    expect(tx.venue.findMany).not.toHaveBeenCalled()
  })
})

// D8 (Astra #1): sin hora de quien llama, el Básico se lee con la hora de SU lectura (como develop), no con la del inicio: uno que
// vence mientras se leen el plan clásico y los contratos nuevos ya no cuenta.
describe('getVenueSeatCap sin hora: cada lectura toma la suya', () => {
  afterEach(() => jest.useRealTimers())

  it('🔴 el Básico se pregunta con la hora de después de las lecturas anteriores', async () => {
    const inicio = new Date('2026-12-14T10:00:00.000Z')
    const despues = new Date('2026-12-14T10:00:00.400Z')
    jest.useFakeTimers({ now: inicio, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
    const tx = txSimulada()
    tx.capabilityGrant.findFirst.mockImplementation(async () => {
      jest.setSystemTime(despues) // las lecturas del plan clásico tardan
      return null
    })
    await getVenueSeatCap('v1', tx as never)
    const basico = tx.hybridContract.findMany.mock.calls.at(-1)![0] as { where: { grants: { some: { startsAt: { lte: Date } } } } }
    expect(basico.where.grants.some.startsAt.lte).toEqual(despues)
  })
})
