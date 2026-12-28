import { definicionDePrueba, definicionV2DePrueba, idsDeLaVersion, punteroA } from '@tests/__helpers__/planOfferFixtures'
import * as nombres from '@/services/billing/nombresDeLosPlanes'
import * as planQueManda from '@/services/planesLibres/planQueManda'
import { PlanWinbackJob } from '@/jobs/plan-winback.job'
import prisma from '@/utils/prismaClient'
import emailService from '@/services/email.service'
import * as planNotification from '@/services/access/planNotification.service'

// Make retry transparent: just invoke the wrapped fn (deterministic, no backoff).
jest.mock('@/utils/retry', () => ({
  __esModule: true,
  retry: (fn: () => unknown) => fn(),
  shouldRetryDbConnectionError: jest.fn(),
}))

jest.mock('@/services/access/planNotification.service', () => ({
  __esModule: true,
  resolvePlanNotificationTarget: jest.fn(),
}))
const mockEstado = jest.fn()
const mockCancelo = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  __esModule: true,
  suscripcionVigente: async (id: string) => ({ status: await mockEstado(id), yaCancelo: mockCancelo(id) }),
}))
let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))

const mockPrisma = prisma as unknown as {
  venueFeature: { findMany: jest.Mock; update: jest.Mock }
}

const DIA = 86400000
const FIN_DE_GRACIA = new Date(Date.now() - 3 * DIA)

const vfRow = (overrides: Record<string, unknown> = {}) => ({
  id: 'vf1',
  venueId: 'v1',
  venue: { slug: 'bar-slug' },
  stripeSubscriptionId: 'sub_1',
  feature: { code: 'PLAN_PRO' },
  gracePeriodEndsAt: FIN_DE_GRACIA,
  suspendedAt: FIN_DE_GRACIA,
  ...overrides,
})

describe('PlanWinbackJob.runNow', () => {
  let sendSpy: jest.SpyInstance

  beforeEach(() => {
    jest.clearAllMocks()
    sendSpy = jest.spyOn(emailService, 'sendPlanWinbackEmail').mockResolvedValue(true)
    ;(planNotification.resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({
      email: 'owner@x.com',
      locale: 'es',
      venueName: 'Bar',
      ownerName: 'Ana',
    })
    mockPrisma.venueFeature.update.mockResolvedValue({})
    mockEstado.mockReset().mockResolvedValue('past_due')
    mockCancelo.mockReset().mockReturnValue(false)
  })

  afterEach(() => sendSpy.mockRestore())

  // The DB `where` does the date/suspension/dedup filtering. Assert the filter is
  // correct (this is the part the plan flagged for verification), then assert the
  // send behavior over the rows the query returns.
  it('filters: planes pagados, suspended ~3 days ago, winbackSentAt null, still suspended (active:false)', async () => {
    mockPrisma.venueFeature.findMany.mockResolvedValue([])

    await new PlanWinbackJob().runNow()

    const arg = mockPrisma.venueFeature.findMany.mock.calls[0][0]
    expect(arg.where.feature).toEqual({ code: { in: ['PLAN_PRO', 'PLAN_PREMIUM'] } })
    // Sin sello, o con el de una suspensión anterior (de antes de la ventana): quien pagó y volvió a caer recibe el suyo.
    expect(arg.where.OR).toEqual([{ winbackSentAt: null }, { winbackSentAt: { lt: arg.where.suspendedAt.gte } }])
    expect(arg.where.stripeSubscriptionId).toEqual({ not: null })
    expect(arg.where.active).toBe(false)
    // suspendedAt window: not null, between 4 and 2 days ago
    expect(arg.where.suspendedAt.not).toBeNull()
    expect(arg.where.suspendedAt.gte).toBeInstanceOf(Date)
    expect(arg.where.suspendedAt.lte).toBeInstanceOf(Date)
    const fourDaysAgoMs = Date.now() - 4 * 86400000
    const twoDaysAgoMs = Date.now() - 2 * 86400000
    expect(Math.abs(arg.where.suspendedAt.gte.getTime() - fourDaysAgoMs)).toBeLessThan(5000)
    expect(Math.abs(arg.where.suspendedAt.lte.getTime() - twoDaysAgoMs)).toBeLessThan(5000)
  })

  // El correo pide pagar la factura pendiente: sólo a quien Stripe dice que todavía la debe y la puede pagar.
  it.each(['canceled', 'incomplete_expired', 'active', 'incomplete'])('🔴 Stripe dice «%s» → ni sale ni se sella', async estado => {
    mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow()])
    mockEstado.mockResolvedValue(estado)

    await new PlanWinbackJob().runNow()

    expect(mockEstado).toHaveBeenCalledWith('sub_1')
    expect(sendSpy).not.toHaveBeenCalled()
    expect(mockPrisma.venueFeature.update).not.toHaveBeenCalled()
  })

  it('🔴 hz:126035cb:D25: ya la había cancelado → ni sale ni se sella; al que no canceló sí le llega', async () => {
    mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow(), vfRow({ id: 'vf2', stripeSubscriptionId: 'sub_2' })])
    mockCancelo.mockImplementation((id: string) => id === 'sub_1')

    await new PlanWinbackJob().runNow()

    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect(mockPrisma.venueFeature.update.mock.calls.map(([q]) => q.where.id)).toEqual(['vf2'])
  })

  it('Stripe no contesta → no sale ni se sella (mañana se reintenta) y el siguiente negocio sí se atiende', async () => {
    mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow(), vfRow({ id: 'vf2', stripeSubscriptionId: 'sub_2' })])
    mockEstado.mockRejectedValueOnce(new Error('Stripe caído')).mockResolvedValueOnce('unpaid')

    await new PlanWinbackJob().runNow()

    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect(mockPrisma.venueFeature.update.mock.calls.map(([q]) => q.where.id)).toEqual(['vf2'])
  })

  it('🔴 suspendida tarde (4.º intento, gracia vencida hace semanas) → la fecha es 7 días después de suspender, nunca una que ya pasó', async () => {
    const suspendedAt = new Date(Date.now() - 3 * DIA)
    mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow({ gracePeriodEndsAt: new Date(Date.now() - 15 * DIA), suspendedAt })])

    await new PlanWinbackJob().runNow()

    expect(sendSpy.mock.calls[0][1].cancelsAt).toEqual(new Date(suspendedAt.getTime() + 7 * DIA))
  })

  // 1. NEW FEATURE TESTS
  it('suspended ~3 days ago & winbackSentAt null → sends + stamps winbackSentAt', async () => {
    // Query already encodes the window/dedup; returning a row means it matched.
    mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow()])

    await new PlanWinbackJob().runNow()

    expect(sendSpy).toHaveBeenCalledTimes(1)
    const [to, data] = sendSpy.mock.calls[0]
    expect(to).toBe('owner@x.com')
    expect(data).toMatchObject({ locale: 'es', venueName: 'Bar' })
    expect(data.reactivateUrl).toContain('bar-slug')
    // La misma fecha que ya dijo «Tu suscripción ha sido suspendida»: gracia + 7 días.
    expect(data.cancelsAt).toEqual(new Date(FIN_DE_GRACIA.getTime() + 7 * DIA))
    expect(mockPrisma.venueFeature.update).toHaveBeenCalledWith({
      where: { id: 'vf1' },
      data: { winbackSentAt: expect.any(Date) },
    })
  })

  it('🔴 Codex cobranza r1 #12: a Premium también le llega, con su nombre', async () => {
    mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow({ feature: { code: 'PLAN_PREMIUM' } })])

    await new PlanWinbackJob().runNow()

    expect(sendSpy.mock.calls[0][1]).toMatchObject({ planName: 'Premium' })
  })

  it('🔴 si el correo no sale (`false`), no se sella: mañana se reintenta', async () => {
    mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow()])
    sendSpy.mockResolvedValue(false)

    await new PlanWinbackJob().runNow()

    expect(sendSpy).toHaveBeenCalledTimes(1)
    expect(mockPrisma.venueFeature.update).not.toHaveBeenCalled()
  })

  it('B4: la v2 «Plus» da el nombre del plan al correo de regreso; sin versión, Pro', async () => {
    const pointer = (prisma as any).planOfferPointer.findUnique as jest.Mock
    mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow()])
    pointer.mockResolvedValue(punteroA('ver_v2', 2, definicionDePrueba({ ids: idsDeLaVersion('v2'), nombres: { PRO: 'Plus' } })))
    await new PlanWinbackJob().runNow()
    expect(sendSpy.mock.calls[0][1]).toMatchObject({ planName: 'Plus' })
    sendSpy.mockClear()
    pointer.mockResolvedValue(null)
    await new PlanWinbackJob().runNow()
    expect(sendSpy.mock.calls[0][1]).toMatchObject({ planName: 'Pro' })
  })

  // Ola r8 (D, Codex coherencia r6 #2): «Vuelve a Pro» no se ofrece si la oferta vigente ya no vende Pro, ni a quien ya tiene un plan
  // nuevo (el estado común). Apagado, como develop.
  describe('ola r8 · D: sólo se ofrece volver a un plan que se vende, a quien no tiene un plan nuevo', () => {
    const conPro = (estado: 'EN_VENTA' | 'RETIRADO') => {
      const definition = definicionV2DePrueba()
      definition.planes = definition.planes.map(p => (p.id === 'PRO' ? { ...p, estado } : p))
      return jest
        .spyOn(nombres, 'vigenteV2ParaMostrar')
        .mockResolvedValue({ number: 2, versionId: 'v2', definition, respaldo: false } as never)
    }
    const manda = (fuente: 'LOCAL' | 'HIBRIDO' | 'CLASICO' | 'NINGUNO') =>
      jest.spyOn(planQueManda, 'estadoDelPlan').mockResolvedValue({ manda: { fuente } } as never)
    afterEach(() => {
      mockListos = false
      jest.restoreAllMocks()
    })

    // Ola r9 (B, Codex r7 #2): lo deciden la vigente v2 y la marca de contratos nuevos, con el interruptor apagado o prendido.
    it.each([false, true])(
      'interruptor %s: Pro retirado en la v2 → no sale ni se sella; Pro en venta y sin plan nuevo → sale',
      async listos => {
        mockListos = listos
        mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow()])
        manda('NINGUNO')
        conPro('RETIRADO')
        await new PlanWinbackJob().runNow()
        expect(sendSpy).not.toHaveBeenCalled()
        expect(mockPrisma.venueFeature.update).not.toHaveBeenCalled()
        conPro('EN_VENTA')
        await new PlanWinbackJob().runNow()
        expect(sendSpy).toHaveBeenCalledTimes(1)
      },
    )

    it.each([false, true])('interruptor %s: con contratos nuevos y un plan nuevo (regalado o con tarjeta) no sale', async listos => {
      mockListos = listos
      mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow({ venue: { slug: 'bar-slug', conContratosNuevos: true } })])
      conPro('EN_VENTA')
      for (const fuente of ['LOCAL', 'HIBRIDO'] as const) {
        manda(fuente)
        await new PlanWinbackJob().runNow()
      }
      expect(sendSpy).not.toHaveBeenCalled()
    })

    it('la oferta vigente se lee una sola vez por pasada', async () => {
      mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow(), vfRow({ id: 'vf2', venueId: 'v2' })])
      const oferta = conPro('EN_VENTA')
      manda('NINGUNO')
      await new PlanWinbackJob().runNow()
      expect(sendSpy).toHaveBeenCalledTimes(2)
      expect(oferta).toHaveBeenCalledTimes(1)
    })

    it.each([false, true])(
      'interruptor %s, oferta v1 y sin contratos nuevos, como develop: no lee el estado común y sale',
      async listos => {
        mockListos = listos
        mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow()])
        const estado = manda('LOCAL')
        jest.spyOn(nombres, 'vigenteV2ParaMostrar').mockResolvedValue(null)
        await new PlanWinbackJob().runNow()
        expect(sendSpy).toHaveBeenCalledTimes(1)
        expect(estado).not.toHaveBeenCalled()
      },
    )
  })

  it('sends to multiple eligible venues', async () => {
    mockPrisma.venueFeature.findMany.mockResolvedValue([
      vfRow({ id: 'vf1', venueId: 'v1', venue: { slug: 'a' } }),
      vfRow({ id: 'vf2', venueId: 'v2', venue: { slug: 'b' } }),
    ])

    await new PlanWinbackJob().runNow()

    expect(sendSpy).toHaveBeenCalledTimes(2)
    expect(mockPrisma.venueFeature.update).toHaveBeenCalledTimes(2)
  })

  // 2. SKIP / EDGE CASES — these are excluded by the DB query (empty result),
  // proving the job does nothing when the filter matches nothing.
  it('suspended ~10 days ago → excluded by window → no send', async () => {
    // Outside the 2-4 day window → query returns nothing.
    mockPrisma.venueFeature.findMany.mockResolvedValue([])

    await new PlanWinbackJob().runNow()

    expect(sendSpy).not.toHaveBeenCalled()
    expect(mockPrisma.venueFeature.update).not.toHaveBeenCalled()
  })

  it('winbackSentAt already set → excluded by dedup filter → no send', async () => {
    mockPrisma.venueFeature.findMany.mockResolvedValue([])

    await new PlanWinbackJob().runNow()

    expect(sendSpy).not.toHaveBeenCalled()
    // confirm the dedup filter is part of the query
    expect(mockPrisma.venueFeature.findMany.mock.calls[0][0].where.OR[0]).toEqual({ winbackSentAt: null })
  })

  it('reactivated venue (active:true) → excluded by active:false filter → no send', async () => {
    mockPrisma.venueFeature.findMany.mockResolvedValue([])

    await new PlanWinbackJob().runNow()

    expect(sendSpy).not.toHaveBeenCalled()
    expect(mockPrisma.venueFeature.findMany.mock.calls[0][0].where.active).toBe(false)
  })

  it('null recipient → skip, no throw, no stamp', async () => {
    mockPrisma.venueFeature.findMany.mockResolvedValue([vfRow()])
    ;(planNotification.resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({
      email: null,
      locale: 'es',
      venueName: 'Bar',
      ownerName: null,
    })

    await expect(new PlanWinbackJob().runNow()).resolves.toBeUndefined()

    expect(sendSpy).not.toHaveBeenCalled()
    expect(mockPrisma.venueFeature.update).not.toHaveBeenCalled()
  })

  // REGRESSION: one failing row must not abort the batch
  it('isolates a per-venue email failure so the rest of the batch still sends', async () => {
    mockPrisma.venueFeature.findMany.mockResolvedValue([
      vfRow({ id: 'vf1', venueId: 'v1', venue: { slug: 'a' } }),
      vfRow({ id: 'vf2', venueId: 'v2', venue: { slug: 'b' } }),
    ])
    sendSpy.mockRejectedValueOnce(new Error('Resend 500')).mockResolvedValueOnce(true)

    await expect(new PlanWinbackJob().runNow()).resolves.toBeUndefined()

    expect(sendSpy).toHaveBeenCalledTimes(2)
    // only the successful one is stamped
    expect(mockPrisma.venueFeature.update).toHaveBeenCalledTimes(1)
    expect(mockPrisma.venueFeature.update).toHaveBeenCalledWith({
      where: { id: 'vf2' },
      data: { winbackSentAt: expect.any(Date) },
    })
  })
})
