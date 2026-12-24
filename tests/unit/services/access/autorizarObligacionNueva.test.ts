/**
 * V5-A paso 4 (diseño v5.1): la regla común que TODO camino pasa antes de abrir una confirmación de pago.
 *
 * Orden: candado por negocio (sin espera) → alta económica en curso → expirar confirmaciones abiertas → inventario de
 * Stripe → compatibilidad → recién entonces crear. Cada paso que falla detiene los siguientes.
 */
import { prismaMock } from '../../../__helpers__/setup'

let mockListos = false
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get PLANES_LIBRES_LISTOS() {
    return mockListos
  },
}))
const mockListSessions = jest.fn()
const mockCustomer = jest.fn()
const mockBalanceGuard = jest.fn()
jest.mock('@/services/launchCampaigns/hybridFundingGraph', () => ({
  assertHybridBalanceUsable: (...args: unknown[]) => mockBalanceGuard(...args),
}))
const mockExpire = jest.fn()
const mockRetrieveSession = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  stripe: {
    customers: { retrieve: (...args: unknown[]) => mockCustomer(...args) },
    checkout: {
      sessions: {
        list: (...a: unknown[]) => mockListSessions(...a),
        expire: (...a: unknown[]) => mockExpire(...a),
        retrieve: (...a: unknown[]) => mockRetrieveSession(...a),
      },
    },
  },
}))
const mockInventario = jest.fn()
jest.mock('@/services/access/inventarioDeObligaciones', () => ({ inventarioDeObligaciones: (...a: unknown[]) => mockInventario(...a) }))
const mockRegistrar = jest.fn()
const mockAvisar = jest.fn()
jest.mock('@/services/access/conflictosDeObligacion.service', () => ({
  registrarConflictoDeObligacion: (...a: unknown[]) => mockRegistrar(...a),
  avisarConflictoCreado: (...a: unknown[]) => mockAvisar(...a),
}))
jest.mock('stripe')
// Planes editables F2, Task 12a: la regla común lee la vigente (estricta y sin caché) antes de tocar Stripe.
const mockRepartos = jest.fn()
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  repartosPublicados: (...a: unknown[]) => mockRepartos(...a),
  olvidarRepartos: () => undefined,
}))

import { autorizarObligacionNueva, hayConfirmacionesAbiertas, esDePlan } from '@/services/access/autorizarObligacionNueva'
import { funcionesClasicas, REPARTOS_V1, REPARTO_V1, type Repartos } from '@/services/access/repartoDePlanes'
import { ofertaRota } from '@/services/billing/planOffer'

const crear = jest.fn()
const correr = (intencion: Parameters<typeof autorizarObligacionNueva>[2] = { tipo: 'PLAN', tier: 'PRO' }) =>
  autorizarObligacionNueva('cven1', 'cus_1', intencion, crear)

beforeEach(() => {
  mockListos = false
  mockRepartos.mockReset().mockResolvedValue(REPARTOS_V1)
  mockCustomer.mockReset().mockResolvedValue({ id: 'cus_1', balance: -1000 })
  mockBalanceGuard.mockReset().mockResolvedValue(undefined)
  crear.mockReset().mockResolvedValue('https://checkout.stripe.com/c/pay/cs_nueva')
  mockListSessions.mockReset().mockResolvedValue({ data: [], has_more: false })
  mockExpire.mockReset().mockResolvedValue({ status: 'expired' })
  mockRetrieveSession.mockReset()
  mockInventario.mockReset().mockResolvedValue({ vivas: [], detalle: {}, conCambiosProgramados: [] })
  mockRegistrar.mockReset().mockResolvedValue('CREADO')
  prismaMock.$transaction.mockImplementation(async (cb: (tx: never) => Promise<unknown>) => cb(prismaMock as never))
  prismaMock.$queryRaw.mockReset().mockResolvedValue([{ tomado: true }] as never)
  prismaMock.venue.findUnique.mockResolvedValue({
    organization: { onboardingCompletedAt: new Date(), onboardingProgress: { completedAt: new Date(), planActivationStatus: 'ACTIVE' } },
  } as never)
})

describe('autorizarObligacionNueva', () => {
  it('observes onboarding completion committed while hybrid acceptance waits for the organization lock', async () => {
    let release!: () => void, entered!: () => void
    const blocked = new Promise<void>(resolve => {
      release = resolve
    })
    const acquired = new Promise<void>(resolve => {
      entered = resolve
    })
    prismaMock.$queryRaw.mockResolvedValueOnce([{ tomado: true }] as never).mockImplementationOnce(async () => {
      entered()
      await blocked
      return []
    })
    const attempt = correr({ tipo: 'HYBRID', proyecciones: [{ tipo: 'FUNCION', featureCode: 'CFDI' }], reemplaza: [] })
    try {
      await acquired
      expect(mockListSessions).not.toHaveBeenCalled()
      prismaMock.venue.findUnique.mockResolvedValue({
        organization: { onboardingCompletedAt: null, onboardingProgress: { completedAt: new Date(), planActivationStatus: 'NONE' } },
      } as never)
    } finally {
      release()
    }
    await expect(attempt).rejects.toMatchObject({ code: 'ONBOARDING_BILLING_IN_PROGRESS' })
    expect(crear).not.toHaveBeenCalled()
  })
  it('🔴 HYBRID: el candado «stripe-obligaciones» va ANTES que el FOR UPDATE de la organización (el orden que la prueba local de B5 copia)', async () => {
    await correr({ tipo: 'HYBRID', proyecciones: [{ tipo: 'FUNCION', featureCode: 'CFDI' }], reemplaza: [] }).catch(() => undefined)
    const sentencias = (prismaMock.$queryRaw.mock.calls as unknown[][]).map(c => ({
      sql: (c[0] as string[]).join('?'),
      valores: c.slice(1),
    }))
    const candado = sentencias.findIndex(x => /pg_try_advisory_xact_lock/.test(x.sql) && x.valores.includes('stripe-obligaciones:cven1'))
    const organizacion = sentencias.findIndex(x => /"Organization"[\s\S]*FOR UPDATE OF o/.test(x.sql))
    // Si cambia, cámbialo también en `tests/integration/onboarding/pruebaLocal.integration.test.ts` (aceptacionHibrida) y revisa el
    // orden de candados de `empezarPruebaLocal` (obligaciones → organización): al revés habría deadlock.
    expect(candado).toBe(0)
    expect(organizacion).toBe(1)
  })
  it('blocks legacy checkouts too when a transferred customer balance has been reversed', async () => {
    prismaMock.hybridCreditAllocation.findFirst.mockResolvedValue({ id: 'credit' } as never)
    mockBalanceGuard.mockRejectedValue(Object.assign(new Error('Transferred credit reversed'), { code: 'HYBRID_TRANSFER_REVERSED' }))
    await expect(correr()).rejects.toMatchObject({ code: 'HYBRID_TRANSFER_REVERSED' })
    expect(mockBalanceGuard).toHaveBeenCalledWith('cven1', 'cus_1', -1000)
    expect(crear).not.toHaveBeenCalled()
  })
  it('compatible: crea DESPUÉS de todas las comprobaciones y devuelve lo creado', async () => {
    await expect(correr()).resolves.toBe('https://checkout.stripe.com/c/pay/cs_nueva')
    const orden = [prismaMock.$queryRaw, mockListSessions, mockInventario, crear].map(f => (f as jest.Mock).mock.invocationCallOrder[0])
    expect(orden).toEqual([...orden].sort((a, b) => a - b))
  })

  it('🔴 el candado es por NEGOCIO y sin espera: si otra compra lo tiene, 409 sin tocar Stripe', async () => {
    prismaMock.$queryRaw.mockResolvedValue([{ tomado: false }] as never)

    await expect(correr()).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_IN_PROGRESS' })
    const sql = (prismaMock.$queryRaw.mock.calls[0][0] as string[]).join('?')
    expect(sql).toMatch(/pg_try_advisory_xact_lock/)
    expect(prismaMock.$queryRaw.mock.calls[0].slice(1)).toContain('stripe-obligaciones:cven1')
    expect(mockListSessions).not.toHaveBeenCalled()
    expect(crear).not.toHaveBeenCalled()
  })

  it.each([
    [
      'marca temprana puesta sin marca de organización',
      { onboardingCompletedAt: null, onboardingProgress: { completedAt: new Date(), planActivationStatus: 'NONE' } },
    ],
    [
      'cobro de activate-plan en curso',
      {
        onboardingCompletedAt: null,
        onboardingProgress: {
          completedAt: null,
          planActivationStatus: 'IN_PROGRESS',
          planActivationLeaseUntil: new Date(Date.now() + 60_000),
        },
      },
    ],
  ])('🔴 alta económica en curso (%s): 409 y no se abre nada', async (_n, organization) => {
    prismaMock.venue.findUnique.mockResolvedValue({ organization } as never)

    await expect(correr()).rejects.toMatchObject({ statusCode: 409, code: 'ONBOARDING_BILLING_IN_PROGRESS' })
    expect(crear).not.toHaveBeenCalled()
  })

  it.each([
    [
      'marca temprana VIEJA sin marca de organización (Berthe en producción: alta del 8-dic-2025)',
      { onboardingCompletedAt: null, onboardingProgress: { completedAt: new Date('2025-12-08T18:00:00Z'), planActivationStatus: 'NONE' } },
    ],
    [
      'activate-plan IN_PROGRESS con el lease VENCIDO',
      {
        onboardingCompletedAt: null,
        onboardingProgress: {
          completedAt: null,
          planActivationStatus: 'IN_PROGRESS',
          planActivationLeaseUntil: new Date(Date.now() - 60_000),
        },
      },
    ],
  ])('🔴 sin un cobro que pueda estar EN VUELO (%s) NO se bloquea para siempre: protege lo vivo en Stripe', async (_n, organization) => {
    prismaMock.venue.findUnique.mockResolvedValue({ organization } as never)

    await expect(correr()).resolves.toBeDefined()
    expect(mockInventario).toHaveBeenCalled()
    expect(crear).toHaveBeenCalled()
  })

  it('🔴 V5-A paso 6: el PROPIO alta (que marca «cobro en curso» antes de cobrar) pasa por la regla sin bloquearse a sí misma', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({
      organization: { onboardingCompletedAt: null, onboardingProgress: { completedAt: null, planActivationStatus: 'IN_PROGRESS' } },
    } as never)

    await expect(
      autorizarObligacionNueva('cven1', 'cus_1', { tipo: 'PLAN', tier: 'PRO' }, crear, { desdeElAlta: true }),
    ).resolves.toBeDefined()
    expect(crear).toHaveBeenCalled()
  })

  it('…pero sigue sin cobrar encima de un plan vivo', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({
      organization: { onboardingCompletedAt: null, onboardingProgress: { completedAt: null, planActivationStatus: 'IN_PROGRESS' } },
    } as never)
    mockInventario.mockResolvedValue({
      vivas: [{ subscriptionId: 's_pro', proyecciones: [{ tipo: 'PLAN', tier: 'PRO' }] }],
      detalle: {},
      conCambiosProgramados: [],
    })

    await expect(
      autorizarObligacionNueva('cven1', 'cus_1', { tipo: 'PLAN', tier: 'PRO' }, crear, { desdeElAlta: true }),
    ).rejects.toMatchObject({
      code: 'PLAN_YA_CONTRATADO',
    })
    expect(crear).not.toHaveBeenCalled()
  })

  it('una organización anterior al wizard (sin progreso ni marca) NO se bloquea', async () => {
    prismaMock.venue.findUnique.mockResolvedValue({ organization: { onboardingCompletedAt: null, onboardingProgress: null } } as never)
    await expect(correr()).resolves.toBeDefined()
  })

  it('🔴 expira las confirmaciones abiertas NUESTRAS (también las legacy de plan) y deja las ajenas', async () => {
    mockListSessions.mockResolvedValue({
      data: [
        { id: 'cs_nueva_kind', metadata: { kind: 'PLAN_CHECKOUT' } },
        { id: 'cs_legacy', metadata: { tierCode: 'PLAN_PREMIUM', venueId: 'cven1' } },
        { id: 'cs_terminal', metadata: { terminalOrderId: 'to_1' } },
      ],
      has_more: false,
    })

    await correr()

    expect(mockListSessions).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_1', status: 'open' }), expect.anything())
    expect(mockExpire.mock.calls.map(c => c[0]).sort()).toEqual(['cs_legacy', 'cs_nueva_kind'])
  })

  it('🔴 si una abierta ya se COMPLETÓ (el expire falla y está complete): 409 y no se abre otra', async () => {
    mockListSessions.mockResolvedValue({ data: [{ id: 'cs_pagada', metadata: { kind: 'PLAN_CHECKOUT' } }], has_more: false })
    mockExpire.mockRejectedValue(new Error('session is not open'))
    mockRetrieveSession.mockResolvedValue({ id: 'cs_pagada', status: 'complete' })

    await expect(correr()).rejects.toMatchObject({ statusCode: 409, code: 'PURCHASE_ALREADY_COMPLETED' })
    expect(crear).not.toHaveBeenCalled()
  })

  it('si el expire falla pero ya está expirada, se sigue', async () => {
    mockListSessions.mockResolvedValue({ data: [{ id: 'cs_vieja', metadata: { kind: 'PLAN_CHECKOUT' } }], has_more: false })
    mockExpire.mockRejectedValue(new Error('session is not open'))
    mockRetrieveSession.mockResolvedValue({ id: 'cs_vieja', status: 'expired' })

    await expect(correr()).resolves.toBeDefined()
  })

  it('🔴 si no se pudo saber en qué quedó una abierta: 503 y no se abre otra', async () => {
    mockListSessions.mockResolvedValue({ data: [{ id: 'cs_x', metadata: { kind: 'PLAN_CHECKOUT' } }], has_more: false })
    mockExpire.mockRejectedValue(new Error('timeout'))
    mockRetrieveSession.mockRejectedValue(new Error('timeout'))

    await expect(correr()).rejects.toMatchObject({ statusCode: 503 })
    expect(crear).not.toHaveBeenCalled()
  })

  it('🔴 más confirmaciones abiertas de las que se ven (has_more): 503', async () => {
    mockListSessions.mockResolvedValue({ data: [], has_more: true })

    await expect(correr()).rejects.toMatchObject({ statusCode: 503 })
    expect(crear).not.toHaveBeenCalled()
  })

  it('🔴 incompatible con lo vivo en Stripe: 409 con el código y las suscripciones', async () => {
    mockInventario.mockResolvedValue({
      vivas: [{ subscriptionId: 's_pro', proyecciones: [{ tipo: 'PLAN', tier: 'PRO' }] }],
      detalle: {},
      conCambiosProgramados: [],
    })

    await expect(correr({ tipo: 'PLAN', tier: 'PREMIUM' })).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_YA_CONTRATADO' })
    expect(crear).not.toHaveBeenCalled()
  })

  // B4 P6: la pantalla de los planes nuevos no tiene «cambio de plan»: con una pestaña vieja, el texto de hoy la mandaba a buscarlo.
  it.each([
    [
      'apagado, el texto de hoy',
      false,
      'Este negocio ya tiene un plan que Stripe sigue cobrando (aunque esté suspendido). Para cambiarlo, usa el cambio de plan.',
    ],
    [
      'con planes libres, que nos escriba',
      true,
      'Tu negocio ya paga un plan con su tarjeta. Escríbenos y hacemos el cambio contigo; no se cobró nada.',
    ],
  ])('(B4 P6) ya paga un plan de hoy · %s', async (_caso, listos, message) => {
    mockListos = listos
    mockInventario.mockResolvedValue({
      vivas: [{ subscriptionId: 's_pro', proyecciones: [{ tipo: 'PLAN', tier: 'PRO' }] }],
      detalle: {},
      conCambiosProgramados: [],
    })
    await expect(correr({ tipo: 'PLAN', tier: 'PREMIUM' })).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_YA_CONTRATADO', message })
    expect(crear).not.toHaveBeenCalled()
  })

  it('🔴 lo DESCONOCIDO se registra como conflicto durable (una vez por suscripción) y bloquea', async () => {
    mockInventario.mockResolvedValue({
      vivas: [{ subscriptionId: 's_x', proyecciones: [{ tipo: 'DESCONOCIDO', productId: 'prod_misterio' }] }],
      detalle: { s_x: { status: 'active', customerId: 'cus_1', variosItems: false } },
      conCambiosProgramados: [],
    })

    await expect(correr()).rejects.toMatchObject({ statusCode: 409, code: 'OBLIGACION_DESCONOCIDA' })
    expect(mockRegistrar).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ venueId: 'cven1', subscriptionId: 's_x', kind: 'UNKNOWN_PRODUCT', customerId: 'cus_1' }),
    )
    expect(crear).not.toHaveBeenCalled()
  })

  it('🔴 el conflicto registrado SOBREVIVE al rechazo: la transacción confirma y el 409 sale después; se audita tras confirmar', async () => {
    let transaccion: 'CONFIRMADA' | 'REVERTIDA' | null = null
    prismaMock.$transaction.mockImplementation(async (cb: (tx: never) => Promise<unknown>) => {
      try {
        const r = await cb(prismaMock as never)
        transaccion = 'CONFIRMADA'
        return r
      } catch (e) {
        transaccion = 'REVERTIDA'
        throw e
      }
    })
    mockInventario.mockResolvedValue({
      vivas: [{ subscriptionId: 's_x', proyecciones: [{ tipo: 'DESCONOCIDO', productId: 'prod_misterio' }] }],
      detalle: { s_x: { status: 'active', customerId: 'cus_1', variosItems: false } },
      conCambiosProgramados: [],
    })

    await expect(correr()).rejects.toMatchObject({ code: 'OBLIGACION_DESCONOCIDA' })
    expect(transaccion).toBe('CONFIRMADA')
    // Codex C11: además de la bitácora, un correo a operaciones (los dos los hace el aviso, sólo al CREARLO).
    expect(mockAvisar).toHaveBeenCalledWith(
      expect.objectContaining({ venueId: expect.any(String), subscriptionId: 's_x', kind: 'UNKNOWN_PRODUCT' }),
    )
  })

  it('🔴 una obligación con cambios PROGRAMADOS no verificables bloquea: 409 CAMBIOS_PROGRAMADOS', async () => {
    mockInventario.mockResolvedValue({ vivas: [], detalle: {}, conCambiosProgramados: ['s_prog'] })

    await expect(correr()).rejects.toMatchObject({ statusCode: 409, code: 'CAMBIOS_PROGRAMADOS' })
    expect(crear).not.toHaveBeenCalled()
  })

  it('un error del inventario (503) se propaga tal cual', async () => {
    mockInventario.mockRejectedValue(Object.assign(new Error('no pude ver'), { statusCode: 503, code: 'OBLIGATIONS_UNVERIFIED' }))

    await expect(correr()).rejects.toMatchObject({ statusCode: 503, code: 'OBLIGATIONS_UNVERIFIED' })
    expect(crear).not.toHaveBeenCalled()
  })
})

describe('🔴 Codex C3: nada bajo el candado puede sobrevivir a su transacción', () => {
  it('Stripe sin reintentos del SDK; el inventario recibe el presupuesto; la transacción dura más que el peor caso', async () => {
    await correr()

    expect(mockListSessions).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ timeout: expect.any(Number), maxNetworkRetries: 0 }),
    )
    expect(mockInventario).toHaveBeenCalledWith('cven1', expect.objectContaining({ limite: expect.any(Number) }))
    expect((prismaMock.$transaction as jest.Mock).mock.calls[0][1].timeout).toBeGreaterThanOrEqual(150_000)
  })

  it('si las lecturas agotaron el presupuesto, NO se crea nada: 503', async () => {
    const ahora = Date.now()
    const reloj = jest.spyOn(Date, 'now')
    mockInventario.mockImplementation(async () => {
      reloj.mockReturnValue(ahora + 10 * 60_000)
      return { vivas: [], detalle: {}, conCambiosProgramados: [] }
    })

    await expect(correr()).rejects.toMatchObject({ statusCode: 503, code: 'OBLIGATIONS_UNVERIFIED' })
    expect(crear).not.toHaveBeenCalled()
    reloj.mockRestore()
  })
})

describe('hybrid durable admission alongside legacy checkout', () => {
  it('blocks legacy checkout while a hybrid provider result is unknown, even after its old lease would expire', async () => {
    prismaMock.hybridPurchase.findFirst.mockResolvedValueOnce({ id: 'hybrid-pending', status: 'REQUIRES_REVIEW' } as never)
    await expect(correr()).rejects.toMatchObject({ code: 'HYBRID_PURCHASE_IN_PROGRESS' })
    expect(mockListSessions).not.toHaveBeenCalled()
    expect(crear).not.toHaveBeenCalled()
  })
  it('passes the lock transaction and observed inventory to a new durable acceptance callback', async () => {
    prismaMock.hybridPurchase.findFirst.mockResolvedValue(null)
    await correr()
    // C1 (r19 #2): y, como tercer argumento, la marca del negocio que leyó la barrera.
    expect(crear).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ vivas: [] }), false)
  })

  it('(r20 #3, Astra 4) un paquete con tarjeta que trae Inventario y la dueña compra Premium en «Tu plan»: 409 PLAN_ABSORBE_SUELTA con el texto de B, sin crear nada', async () => {
    mockInventario.mockResolvedValue({
      vivas: [{ subscriptionId: 'sub_paq', proyecciones: [{ tipo: 'PAQUETE', featureCodes: ['INVENTORY_TRACKING'] }] }],
      detalle: {},
      conCambiosProgramados: [],
    })
    await expect(correr({ tipo: 'PLAN', tier: 'PREMIUM' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_ABSORBE_SUELTA',
      message: 'Ese plan incluye una función que ya pagas por separado. Escríbenos para hacer el cambio sin cobrarte dos veces.',
    })
    expect(crear).not.toHaveBeenCalled()
  })

  describe('Task 12a · lo que trae el plan que se compra es la VIGENTE', () => {
    // v3: INVENTORY_TRACKING entra a Pro y PROMOTIONS sale de Pro.
    const V3: Repartos = {
      vigente: 3,
      versiones: [
        { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
        {
          numero: 3,
          publicadaEn: new Date('2026-11-01T00:00:00Z'),
          ...funcionesClasicas({
            FREE: [],
            PRO: [...REPARTO_V1.PRO.filter(c => c !== 'PROMOTIONS'), 'INVENTORY_TRACKING'],
            PREMIUM: REPARTO_V1.PREMIUM,
          }),
        },
      ],
    }

    it('🔴 un Gratis que paga Inventario aparte y pide Pro (v3) queda frenado: PLAN_ABSORBE_SUELTA, sin crear nada', async () => {
      mockRepartos.mockResolvedValue(V3)
      mockInventario.mockResolvedValue({
        vivas: [{ subscriptionId: 'sub_inv', proyecciones: [{ tipo: 'FUNCION', featureCode: 'INVENTORY_TRACKING' }] }],
        detalle: {},
        conCambiosProgramados: [],
      })
      await expect(correr({ tipo: 'PLAN', tier: 'PRO' })).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_ABSORBE_SUELTA' })
      expect(mockRepartos).toHaveBeenCalledWith({ sinCache: true, estricto: true })
      // El inventario recibe las versiones: lo que da cada plan vivo sale de SU entrada.
      expect(mockInventario).toHaveBeenCalledWith('cven1', expect.objectContaining({ repartos: V3 }))
      expect(crear).not.toHaveBeenCalled()
    })

    it('con la v3 la promoción suelta ya no la absorbe Pro: la compra de Pro sigue', async () => {
      mockRepartos.mockResolvedValue(V3)
      mockInventario.mockResolvedValue({
        vivas: [{ subscriptionId: 'sub_promo', proyecciones: [{ tipo: 'FUNCION', featureCode: 'PROMOTIONS' }] }],
        detalle: {},
        conCambiosProgramados: [],
      })
      await expect(correr({ tipo: 'PLAN', tier: 'PRO' })).resolves.toBe('https://checkout.stripe.com/c/pay/cs_nueva')
    })

    it('🔴 Codex b23 #3: una aceptación de Pro v1 con la v3 vigente mide el solape con la v1 — Promociones suelta la absorbe Pro v1', async () => {
      mockRepartos.mockResolvedValue(V3)
      mockInventario.mockResolvedValue({
        vivas: [{ subscriptionId: 'sub_promo', proyecciones: [{ tipo: 'FUNCION', featureCode: 'PROMOTIONS' }] }],
        detalle: {},
        conCambiosProgramados: [],
      })
      await expect(
        autorizarObligacionNueva('cven1', 'cus_1', { tipo: 'PLAN', tier: 'PRO' }, crear, { versionDelPlan: 1 }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_ABSORBE_SUELTA' })
      expect(crear).not.toHaveBeenCalled()
    })

    it('🔴 Codex b23 r2 #1: una aceptación de Pro v1 con la v3 vigente también cuenta lo que la v3 agregó — Inventario suelto lo absorbe', async () => {
      // El acceso de una fila pagada da lo de su entrada Y lo que traiga cualquier versión posterior: la compra mide lo mismo.
      mockRepartos.mockResolvedValue(V3)
      mockInventario.mockResolvedValue({
        vivas: [{ subscriptionId: 'sub_inv', proyecciones: [{ tipo: 'FUNCION', featureCode: 'INVENTORY_TRACKING' }] }],
        detalle: {},
        conCambiosProgramados: [],
      })
      await expect(
        autorizarObligacionNueva('cven1', 'cus_1', { tipo: 'PLAN', tier: 'PRO' }, crear, { versionDelPlan: 1 }),
      ).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_ABSORBE_SUELTA' })
      expect(crear).not.toHaveBeenCalled()
    })

    it('🔴 Codex b23 #3: la versión cotizada no está publicada → 503 PLAN_NOT_CONFIGURED antes de tocar Stripe', async () => {
      mockRepartos.mockResolvedValue(V3)
      await expect(
        autorizarObligacionNueva('cven1', 'cus_1', { tipo: 'PLAN', tier: 'PRO' }, crear, { versionDelPlan: 2 }),
      ).rejects.toMatchObject({ statusCode: 503, code: 'PLAN_NOT_CONFIGURED' })
      expect(mockListSessions).not.toHaveBeenCalled()
      expect(crear).not.toHaveBeenCalled()
    })

    it('🔴 con la vigente dañada → 503 PLAN_NOT_CONFIGURED antes de tocar Stripe', async () => {
      mockRepartos.mockRejectedValue(ofertaRota('ver_rota', 'prueba'))
      await expect(correr()).rejects.toMatchObject({ statusCode: 503, code: 'PLAN_NOT_CONFIGURED' })
      expect(mockListSessions).not.toHaveBeenCalled()
      expect(mockExpire).not.toHaveBeenCalled()
      expect(crear).not.toHaveBeenCalled()
    })
  })
})

describe('Planes libres B4 (E10): nada clásico se vende encima de una obligación local', () => {
  const DIA = 86_400_000
  const prueba = { tipo: 'PRUEBA', endsAt: new Date(Date.now() + 20 * DIA), endedAt: null }
  const yaTerminoSuAlta = { onboardingCompletedAt: new Date(), onboardingProgress: null }
  // D8 parada 10 (a): la marca del negocio (la pone quien crea un contrato nuevo) viaja en la lectura del alta, que ya se hacía.
  const marcado = (conContratosNuevos: boolean, organization: object = yaTerminoSuAlta) =>
    prismaMock.venue.findUnique.mockResolvedValue({ conContratosNuevos, organization } as never)
  beforeEach(() => marcado(true))
  afterEach(() => prismaMock.contratoLocal.findMany.mockReset().mockResolvedValue([] as never))

  it('🔴 sin la marca (hoy, todos): ni una consulta de contratos, como develop', async () => {
    marcado(false)
    await expect(correr()).resolves.toBe('https://checkout.stripe.com/c/pay/cs_nueva')
    await expect(correr({ tipo: 'HYBRID', proyecciones: [{ tipo: 'PLAN', tier: 'PRO', featureCodes: [] }], reemplaza: [] })).resolves.toBe(
      'https://checkout.stripe.com/c/pay/cs_nueva',
    )
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
  })

  // Codex b1b r30 #2: la consulta de contratos iba ANTES de mirar el plazo del alta; si vencía en ese instante, se cerraba la liga.
  it('🔴 con el alta confirmando su pago → su 409 de siempre, antes de preguntar por contratos y sin cerrar la liga', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba] as never)
    marcado(true, {
      onboardingCompletedAt: null,
      onboardingProgress: {
        completedAt: null,
        planActivationStatus: 'IN_PROGRESS',
        planActivationLeaseUntil: new Date(Date.now() + 60_000),
      },
    })
    await expect(correr()).rejects.toMatchObject({ statusCode: 409, code: 'ONBOARDING_BILLING_IN_PROGRESS' })
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
    expect(mockListSessions).not.toHaveBeenCalled()
    expect(mockExpire).not.toHaveBeenCalled()
  })

  it('Checkout clásico de plan con una PRUEBA local → 409 PLAN_LOCAL_VIGENTE, sin tocar Stripe', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba] as never)
    await expect(correr()).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_LOCAL_VIGENTE' })
    expect(mockListSessions).not.toHaveBeenCalled()
    expect(mockInventario).not.toHaveBeenCalled()
    expect(crear).not.toHaveBeenCalled()
  })

  it('PREPAGO local + un cambio de plan clásico (aunque una fila PLAN_PREMIUM gane hoy) → 409; se lee bajo el candado', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([{ ...prueba, tipo: 'PREPAGO' }] as never)
    await expect(correr({ tipo: 'CAMBIO_DE_PLAN', subscriptionId: 'sub_1', tierDestino: 'PREMIUM' })).rejects.toMatchObject({
      code: 'PLAN_LOCAL_VIGENTE',
    })
    expect(prismaMock.contratoLocal.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(prismaMock.$queryRaw.mock.invocationCallOrder[0])
    expect(prismaMock.contratoLocal.findMany.mock.calls[0][0]).toMatchObject({ where: { venueId: 'cven1' } })
  })

  it('una compra HÍBRIDA sin plan (sólo funciones) con una PRUEBA local sí pasa (no pregunta por contratos locales)', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba] as never)
    await expect(correr({ tipo: 'HYBRID', proyecciones: [], reemplaza: [] })).resolves.toBe('https://checkout.stripe.com/c/pay/cs_nueva')
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
  })

  // D8 (Astra #9, el sentido inverso): una línea de PLAN por tier (una campaña híbrida) no se vende encima de una obligación local.
  it('🔴 una compra HÍBRIDA con una línea de PLAN y una PRUEBA local → 409 PLAN_LOCAL_VIGENTE, sin tocar Stripe', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba] as never)
    await expect(
      correr({ tipo: 'HYBRID', proyecciones: [{ tipo: 'PLAN', tier: 'PRO', featureCodes: [] }], reemplaza: [] }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_LOCAL_VIGENTE' })
    expect(mockListSessions).not.toHaveBeenCalled()
    expect(crear).not.toHaveBeenCalled()
  })

  // E2 (R31): la línea de un plan v2 (por su id, sin tier) es justo cómo se sale de la prueba con tarjeta. Qué se cobra hoy encima de
  // un contrato local lo decide `exigirQueSeCobreHoy` de la compra (con la tx, bajo el candado), no este 409 de los caminos clásicos.
  it('una compra HÍBRIDA con la línea de un plan v2 (planId, sin tier) y una PRUEBA local pasa a crear', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([prueba] as never)
    await expect(
      correr({
        tipo: 'HYBRID',
        proyecciones: [{ tipo: 'PLAN', tier: null, planId: 'PRO', featureCodes: [] }],
        reemplaza: [],
      }),
    ).resolves.toBe('https://checkout.stripe.com/c/pay/cs_nueva')
    expect(crear).toHaveBeenCalledTimes(1)
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
  })

  it('REGRESIÓN: la misma compra HÍBRIDA con plan, sin contratos locales (hoy), crea igual que antes', async () => {
    await expect(correr({ tipo: 'HYBRID', proyecciones: [{ tipo: 'PLAN', tier: 'PRO', featureCodes: [] }], reemplaza: [] })).resolves.toBe(
      'https://checkout.stripe.com/c/pay/cs_nueva',
    )
  })

  it('sin contratos locales, el Checkout clásico crea igual que antes', async () => {
    await expect(correr()).resolves.toBe('https://checkout.stripe.com/c/pay/cs_nueva')
    expect(crear).toHaveBeenCalledTimes(1)
  })
})

describe('C1: la marca para quien crea y leer Stripe sin vencer compras', () => {
  it('(r19 #2) crear recibe la marca que la barrera ya leyó, sin otra consulta del negocio', async () => {
    const hibrida = { tipo: 'HYBRID' as const, proyecciones: [{ tipo: 'FUNCION' as const, featureCode: 'CFDI' }], reemplaza: [] }
    await correr(hibrida)
    expect(crear).toHaveBeenLastCalledWith(prismaMock, expect.anything(), false)
    const lecturas = prismaMock.venue.findUnique.mock.calls.length

    prismaMock.venue.findUnique.mockResolvedValue({
      conContratosNuevos: true,
      organization: { onboardingCompletedAt: new Date(), onboardingProgress: { completedAt: new Date(), planActivationStatus: 'ACTIVE' } },
    } as never)
    await correr(hibrida)
    expect(crear).toHaveBeenLastCalledWith(prismaMock, expect.anything(), true)
    expect(prismaMock.venue.findUnique.mock.calls.length).toBe(lecturas * 2)
  })

  it('hayConfirmacionesAbiertas: sólo cuenta las que `cuales` reconoce y nunca vence nada', async () => {
    mockListSessions.mockResolvedValue({ data: [{ id: 'cs_funcion', metadata: { kind: 'HYBRID' } }], has_more: false })
    await expect(hayConfirmacionesAbiertas('cus_1', () => undefined, esDePlan)).resolves.toBe(false)
    mockListSessions.mockResolvedValue({
      data: [
        { id: 'cs_funcion', metadata: { kind: 'HYBRID' } },
        { id: 'cs_plan', metadata: { kind: 'PLAN_CHECKOUT' } },
      ],
      has_more: false,
    })
    await expect(hayConfirmacionesAbiertas('cus_1', () => undefined, esDePlan)).resolves.toBe(true)
    expect(mockListSessions).toHaveBeenCalledWith(expect.objectContaining({ customer: 'cus_1', status: 'open' }), expect.anything())
    expect(mockExpire).not.toHaveBeenCalled()
  })

  it('hayConfirmacionesAbiertas: una lista que no cabe en una página es 503, nunca «no hay»', async () => {
    mockListSessions.mockResolvedValue({ data: [], has_more: true })
    await expect(hayConfirmacionesAbiertas('cus_1', () => undefined, esDePlan)).rejects.toMatchObject({
      statusCode: 503,
      code: 'OBLIGATIONS_UNVERIFIED',
    })
  })
})
