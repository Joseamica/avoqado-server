/**
 * Planes editables F2 (Task 23b, «B: una red al final», founder 1-dic): una publicación mete una función a un plan mientras un
 * negocio tiene una compra a medias, y el negocio termina pagándola aparte Y dentro del plan (Codex b23 r3 #1). No se cierra
 * puerta por puerta: el detector lo encuentra después (al entregar y cada día), deja UN conflicto pendiente por suscripción y avisa
 * a operaciones. Nada se cancela ni se devuelve solo (Decisión C).
 *
 * Corre con la regla real (`planDelNegocio` + `elPlanIncluye`) y el registro real de conflictos sobre una tabla en memoria; sólo
 * Stripe (el inventario), las versiones publicadas y el correo son dobles.
 */
const conflictos = new Map<string, Record<string, unknown>>()
/** Un `where` de igualdades, campo por campo (lo único que usan estas escrituras). */
const cumple = (fila: Record<string, unknown>, where: Record<string, unknown>) =>
  Object.entries(where).every(([k, v]) => (fila[k] ?? null) === (v ?? null))
const mockVenueFindMany = jest.fn()
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    venueFeature: { findMany: jest.fn() },
    hybridContract: { groupBy: jest.fn() },
    venue: { findMany: (...a: unknown[]) => mockVenueFindMany(...a) },
    // La semántica de la tabla que importa: `subscriptionId` único y el ON CONFLICT DO NOTHING de `createMany`.
    billingObligationConflict: {
      createMany: jest.fn(async ({ data: [fila] }: any) => {
        if (conflictos.has(fila.subscriptionId)) return { count: 0 }
        conflictos.set(fila.subscriptionId, { ...fila })
        return { count: 1 }
      }),
      updateMany: jest.fn(async ({ where, data }: any) => {
        const fila = conflictos.get(where.subscriptionId)
        if (!fila || !cumple(fila, where)) return { count: 0 }
        Object.assign(fila, data)
        return { count: 1 }
      }),
      update: jest.fn(async ({ where, data }: any) => Object.assign(conflictos.get(where.subscriptionId)!, data)),
      findMany: jest.fn(async ({ where }: any) => [...conflictos.values()].filter(fila => cumple(fila, where))),
    },
  },
}))
let mockRepartos: unknown
jest.mock('@/services/access/repartosDeLaOferta', () => ({
  __esModule: true,
  repartosPublicados: jest.fn(async () => mockRepartos),
  olvidarRepartos: jest.fn(),
}))
const mockInventario = jest.fn()
jest.mock('@/services/access/inventarioDeObligaciones', () => ({
  inventarioDeObligaciones: (...a: unknown[]) => mockInventario(...a),
}))
const mockSendOpsAlert = jest.fn()
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: (...a: unknown[]) => mockSendOpsAlert(...a) }))

import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { detectarPagadaAparte, detectarPagadaAparteDespues } from '@/services/billing/pagadaAparteQueElPlanDa'
import { PagadaAparteJob } from '@/jobs/pagada-aparte.job'
import { funcionesClasicas, REPARTOS_V1, REPARTO_V1, type Repartos } from '@/services/access/repartoDePlanes'
import type { ObligacionViva, Proyeccion } from '@/services/access/obligacionesDeCobro'

const filasDePlan = (prisma as any).venueFeature.findMany as jest.Mock
const contratosDePlan = (prisma as any).hybridContract.groupBy as jest.Mock

/** v2 sólo cambió precios (la lista es la v1); v3 mete CFDI e Inventario a Pro. */
const V3 = { ...REPARTO_V1, PRO: [...REPARTO_V1.PRO, 'CFDI', 'INVENTORY_TRACKING'].sort() }
const CON_V3: Repartos = {
  vigente: 3,
  versiones: [
    { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
    { numero: 2, publicadaEn: new Date('2026-12-01T00:00:00Z'), ...funcionesClasicas(REPARTO_V1) },
    { numero: 3, publicadaEn: new Date('2026-12-10T00:00:00Z'), ...funcionesClasicas(V3) },
  ],
}
/** Con el interruptor apagado una publicación sólo puede cambiar precios: toda versión trae la lista de la v1. */
const SOLO_PRECIOS: Repartos = {
  vigente: 2,
  versiones: [
    { numero: 1, publicadaEn: null, ...funcionesClasicas(REPARTO_V1) },
    { numero: 2, publicadaEn: new Date('2026-12-01T00:00:00Z'), ...funcionesClasicas(REPARTO_V1) },
  ],
}

const filaDePlan = (code: 'PLAN_PRO' | 'PLAN_PREMIUM', o: { stripe?: string | null; entrada?: number | null } = {}) => ({
  active: true,
  suspendedAt: null,
  endDate: null,
  gracePeriodEndsAt: null,
  stripeSubscriptionId: o.stripe ?? null,
  planOfferVersionNumber: o.entrada ?? null,
  feature: { code },
})
const viva = (subscriptionId: string, ...proyecciones: Proyeccion[]): ObligacionViva => ({ subscriptionId, proyecciones })
const plan = (tier: 'PRO' | 'PREMIUM'): Proyeccion => ({ tipo: 'PLAN', tier })
const suelta = (featureCode: string): Proyeccion => ({ tipo: 'FUNCION', featureCode })
const paquete = (...featureCodes: string[]): Proyeccion => ({ tipo: 'PAQUETE', featureCodes })

/** El negocio: sus filas de plan, lo vivo en Stripe (activo y sin fin programado, salvo `estados`) y las versiones publicadas. */
function negocio(o: {
  filas?: unknown[]
  vivas?: ObligacionViva[]
  repartos?: Repartos
  estados?: Record<string, { status?: string; terminaEn?: string | null }>
}) {
  filasDePlan.mockResolvedValue(o.filas ?? [])
  contratosDePlan.mockResolvedValue([])
  mockRepartos = o.repartos ?? REPARTOS_V1
  const vivas = o.vivas ?? []
  mockInventario.mockResolvedValue({
    vivas,
    detalle: Object.fromEntries(
      vivas.map(v => [v.subscriptionId, { customerId: 'cus_1', status: 'active', terminaEn: null, ...o.estados?.[v.subscriptionId] }]),
    ),
    conCambiosProgramados: [],
  })
}
/** Codex r3 #1: aceptó Pro en v2 y pagó CFDI aparte; la v3 (que mete CFDI a Pro) se publicó mientras pagaba. */
const casoCodexR3 = () =>
  negocio({
    filas: [filaDePlan('PLAN_PRO', { stripe: 'sub_pro', entrada: 2 })],
    vivas: [viva('sub_pro', plan('PRO')), viva('sub_cfdi', suelta('CFDI'))],
    repartos: CON_V3,
  })
const lineasDelAviso = () => mockSendOpsAlert.mock.calls.map(c => c[0].lines.join(' '))

beforeEach(() => {
  conflictos.clear()
  mockVenueFindMany.mockReset()
  mockInventario.mockReset()
  mockSendOpsAlert.mockResolvedValue(true)
})

describe('detectarPagadaAparte', () => {
  it('🔴 Codex r3 #1: Pro aceptado en v2 + CFDI aparte, se publica v3 con CFDI en Pro → conflicto pendiente y alerta', async () => {
    casoCodexR3()

    await expect(detectarPagadaAparte('v1', 'entregarSuscripcionDePlan')).resolves.toEqual(['CFDI'])

    expect(conflictos.get('sub_cfdi')).toMatchObject({
      venueId: 'v1',
      kind: 'DUPLICATE_FEATURE',
      status: 'PENDING',
      featureCode: 'CFDI',
      conflictsWith: ['sub_pro'],
      customerId: 'cus_1',
      detectedBy: 'entregarSuscripcionDePlan',
    })
    expect(conflictos.size).toBe(1)
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(1)
    expect(lineasDelAviso()[0]).toMatch(/sub_cfdi.*CFDI.*plan ya/)
    expect(lineasDelAviso()[0]).toMatch(/a mano/)
    // Decisión C: nada se cancela ni se devuelve solo; el detector no escribe nada más que el conflicto.
    expect(mockInventario).toHaveBeenCalledWith('v1')
  })

  it('el aviso repetido (la entrega y luego el trabajo diario) no duplica el conflicto ni la alerta', async () => {
    casoCodexR3()

    await detectarPagadaAparte('v1', 'entregarSuscripcionDePlan')
    await detectarPagadaAparte('v1', 'pagada-aparte.job')

    expect(conflictos.size).toBe(1)
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(1)
  })

  it('un conflicto que soporte ya resolvió a mano no se reabre ni vuelve a avisar', async () => {
    casoCodexR3()
    conflictos.set('sub_cfdi', { subscriptionId: 'sub_cfdi', status: 'RESOLVED', resolution: 'MANUAL' })

    await detectarPagadaAparte('v1', 'pagada-aparte.job')

    expect(conflictos.get('sub_cfdi')).toMatchObject({ status: 'RESOLVED', resolution: 'MANUAL' })
    expect(mockSendOpsAlert).not.toHaveBeenCalled()
  })

  it('un contrato híbrido sin plan con dos funciones que el plan ya da: UN conflicto, el primer código y la alerta los nombra todos', async () => {
    negocio({
      filas: [filaDePlan('PLAN_PRO', { stripe: 'sub_pro', entrada: 2 })],
      vivas: [viva('sub_pro', plan('PRO')), viva('sub_hibrido', paquete('INVENTORY_TRACKING', 'CFDI', 'COMMISSIONS'))],
      repartos: CON_V3,
    })

    await expect(detectarPagadaAparte('v1')).resolves.toEqual(['CFDI', 'INVENTORY_TRACKING'])

    expect(conflictos.get('sub_hibrido')).toMatchObject({ featureCode: 'CFDI', conflictsWith: ['sub_pro'] })
    expect(lineasDelAviso()[0]).toContain('CFDI, INVENTORY_TRACKING')
    expect(lineasDelAviso()[0]).not.toContain('COMMISSIONS')
  })

  it('un negocio sin solape (Pro con la v3 vigente y COMMISSIONS aparte, que Pro no trae en ninguna versión) no deja nada', async () => {
    negocio({
      filas: [filaDePlan('PLAN_PRO', { stripe: 'sub_pro' })],
      vivas: [viva('sub_pro', plan('PRO')), viva('sub_com', suelta('COMMISSIONS'))],
      repartos: CON_V3,
    })

    await expect(detectarPagadaAparte('v1')).resolves.toEqual([])
    expect(conflictos.size).toBe(0)
    expect(mockSendOpsAlert).not.toHaveBeenCalled()
  })

  describe('con el interruptor apagado no detecta nada en los datos de hoy', () => {
    it.each([
      [
        'Pro pagando con tarjeta',
        { filas: [filaDePlan('PLAN_PRO', { stripe: 'sub_pro', entrada: 2 })], vivas: [viva('sub_pro', plan('PRO'))] },
      ],
      [
        'Pro de cortesía (sin Stripe) que paga RESERVATIONS aparte',
        { filas: [filaDePlan('PLAN_PRO')], vivas: [viva('sub_r', suelta('RESERVATIONS'))] },
      ],
      ['Gratis que paga RESERVATIONS aparte', { filas: [], vivas: [viva('sub_r', suelta('RESERVATIONS'))] }],
      [
        'Pro pagando con tarjeta que paga CFDI aparte (Pro no lo trae)',
        {
          filas: [filaDePlan('PLAN_PRO', { stripe: 'sub_pro', entrada: 2 })],
          vivas: [viva('sub_pro', plan('PRO')), viva('sub_c', suelta('CFDI'))],
        },
      ],
      [
        'Premium pagando con tarjeta',
        { filas: [filaDePlan('PLAN_PREMIUM', { stripe: 'sub_prem' })], vivas: [viva('sub_prem', plan('PREMIUM'))] },
      ],
    ])('%s', async (_caso, datos) => {
      negocio({ ...datos, repartos: SOLO_PRECIOS })

      await expect(detectarPagadaAparte('v1')).resolves.toEqual([])
      expect(conflictos.size).toBe(0)
      expect(mockSendOpsAlert).not.toHaveBeenCalled()
    })

    it('sin plan pagado ni siquiera consulta Stripe (el trabajo diario visita a muchos)', async () => {
      negocio({ filas: [filaDePlan('PLAN_PRO')], vivas: [viva('sub_r', suelta('RESERVATIONS'))] })

      await detectarPagadaAparte('v1')
      expect(mockInventario).not.toHaveBeenCalled()
    })
  })

  describe('revisión: sólo cuenta lo que de verdad cobra (sin falsos positivos)', () => {
    it.each(['trialing', 'incomplete'])(
      'el plan en %s (una prueba, con o sin tarjeta) no cuenta: la suelta encimada no deja conflicto',
      async status => {
        negocio({
          filas: [filaDePlan('PLAN_PRO', { stripe: 'sub_pro', entrada: 2 })],
          vivas: [viva('sub_pro', plan('PRO')), viva('sub_cfdi', suelta('CFDI'))],
          repartos: CON_V3,
          estados: { sub_pro: { status } },
        })

        await expect(detectarPagadaAparte('v1')).resolves.toEqual([])
        expect(conflictos.size).toBe(0)
        expect(mockSendOpsAlert).not.toHaveBeenCalled()
      },
    )

    it('el plan con el cobro atrasado (past_due) sí cuenta', async () => {
      casoCodexR3()
      mockInventario.mockResolvedValue({
        ...(await mockInventario()),
        detalle: {
          sub_pro: { customerId: 'cus_1', status: 'past_due', terminaEn: null },
          sub_cfdi: { customerId: 'cus_1', status: 'active', terminaEn: null },
        },
      })

      await expect(detectarPagadaAparte('v1')).resolves.toEqual(['CFDI'])
    })

    it.each([
      ['ya tiene fin programado (cancel_at_period_end)', { terminaEn: '2026-12-31T00:00:00.000Z' }],
      ['está en prueba', { status: 'trialing' }],
      ['está incompleta', { status: 'incomplete' }],
      ['está en pausa', { status: 'paused' }],
    ])('la suelta que %s no deja conflicto', async (_caso, estado) => {
      negocio({
        filas: [filaDePlan('PLAN_PRO', { stripe: 'sub_pro', entrada: 2 })],
        vivas: [viva('sub_pro', plan('PRO')), viva('sub_cfdi', suelta('CFDI'))],
        repartos: CON_V3,
        estados: { sub_cfdi: estado },
      })

      await expect(detectarPagadaAparte('v1')).resolves.toEqual([])
      expect(conflictos.size).toBe(0)
    })
  })

  describe('revisión: el conflicto se cierra solo', () => {
    const pendiente = () =>
      conflictos.set('sub_cfdi', {
        venueId: 'v1',
        subscriptionId: 'sub_cfdi',
        kind: 'DUPLICATE_FEATURE',
        status: 'PENDING',
        resolution: null,
      })

    it('la suelta ya no está viva (soporte la canceló): se cierra como TERMINADA y no se reabre', async () => {
      pendiente()
      negocio({
        filas: [filaDePlan('PLAN_PRO', { stripe: 'sub_pro', entrada: 2 })],
        vivas: [viva('sub_pro', plan('PRO'))],
        repartos: CON_V3,
      })

      await detectarPagadaAparte('v1')

      expect(conflictos.get('sub_cfdi')).toMatchObject({ status: 'RESOLVED', resolution: 'TERMINADA' })
    })

    it('la suelta sigue viva pero ya no se encima: se cierra como ENTREGADA y se reabre (con su alerta) si vuelve el solape', async () => {
      pendiente()
      negocio({
        filas: [filaDePlan('PLAN_PRO', { stripe: 'sub_pro', entrada: 2 })],
        vivas: [viva('sub_pro', plan('PRO')), viva('sub_cfdi', suelta('CFDI'))],
        repartos: CON_V3,
        estados: { sub_cfdi: { terminaEn: '2026-12-31T00:00:00.000Z' } },
      })

      await detectarPagadaAparte('v1')
      expect(conflictos.get('sub_cfdi')).toMatchObject({ status: 'RESOLVED', resolution: 'ENTREGADA' })

      casoCodexR3() // se deshizo el fin programado: vuelve a cobrar dos veces
      await detectarPagadaAparte('v1')
      expect(conflictos.get('sub_cfdi')).toMatchObject({ status: 'PENDING', kind: 'DUPLICATE_FEATURE' })
      expect(mockSendOpsAlert).toHaveBeenCalledTimes(1)
    })

    it('el plan ya terminó (sin plan pagado) pero quedó un conflicto pendiente: lee Stripe y lo cierra', async () => {
      pendiente()
      negocio({ filas: [], vivas: [viva('sub_cfdi', suelta('CFDI'))], repartos: CON_V3 })

      await expect(detectarPagadaAparte('v1')).resolves.toEqual([])
      expect(conflictos.get('sub_cfdi')).toMatchObject({ status: 'RESOLVED', resolution: 'ENTREGADA' })
    })

    it('re-revisión: con ningún plan cobrando, la suelta de un conflicto abierto que quedó DESCONOCIDO se queda para una persona', async () => {
      pendiente()
      negocio({
        filas: [filaDePlan('PLAN_PRO', { stripe: 'sub_pro', entrada: 2 })],
        vivas: [viva('sub_pro', plan('PRO')), viva('sub_cfdi', { tipo: 'DESCONOCIDO', productId: 'prod_x' })],
        repartos: CON_V3,
        estados: { sub_pro: { status: 'trialing' } },
      })

      await detectarPagadaAparte('v1')

      expect(conflictos.get('sub_cfdi')).toMatchObject({ status: 'PENDING', resolution: null })
    })

    it('no toca conflictos de otra clase ni de otro negocio', async () => {
      conflictos.set('sub_x', { venueId: 'v1', subscriptionId: 'sub_x', kind: 'UNKNOWN_PRODUCT', status: 'PENDING', resolution: null })
      conflictos.set('sub_y', { venueId: 'v2', subscriptionId: 'sub_y', kind: 'DUPLICATE_FEATURE', status: 'PENDING', resolution: null })
      casoCodexR3()

      await detectarPagadaAparte('v1')

      expect(conflictos.get('sub_x')).toMatchObject({ status: 'PENDING' })
      expect(conflictos.get('sub_y')).toMatchObject({ status: 'PENDING' })
    })

    it('la alerta dice que al cancelarlo el conflicto se cierra solo', async () => {
      casoCodexR3()

      await detectarPagadaAparte('v1')

      expect(lineasDelAviso()[0]).toContain('al cancelarlo, el conflicto se cierra solo')
      expect(lineasDelAviso()[0]).not.toContain('marcar el conflicto como resuelto')
    })
  })

  it('revisión: plan y paquete en la MISMA suscripción híbrida → no choca consigo misma y la alerta pide quitar sólo ese renglón', async () => {
    negocio({
      filas: [filaDePlan('PLAN_PRO', { stripe: 'sub_hibrido', entrada: 2 })],
      vivas: [viva('sub_hibrido', plan('PRO'), paquete('CFDI'))],
      repartos: CON_V3,
    })

    await expect(detectarPagadaAparte('v1')).resolves.toEqual(['CFDI'])

    expect(conflictos.get('sub_hibrido')).toMatchObject({ kind: 'DUPLICATE_FEATURE', conflictsWith: [] })
    expect(lineasDelAviso()[0]).toMatch(/renglón/)
    expect(lineasDelAviso()[0]).toMatch(/nunca la suscripción entera/)
  })

  describe('planes libres (B4): quien paga un plan nuevo (contrato con `planId`), con su lista congelada', () => {
    const basico = (...featureCodes: string[]) => ({ tipo: 'PLAN' as const, tier: null, planId: 'BASICO_2', featureCodes })
    /** Un Básico por suscripción que trae Reservaciones, y lo que paga aparte. `concesion: false`: su factura no está pagada. */
    function conBasico(o: { aparte: Proyeccion; estados?: Parameters<typeof negocio>[0]['estados']; concesion?: boolean }) {
      negocio({
        vivas: [{ subscriptionId: 'sub_basico', proyecciones: [basico('RESERVATIONS')] }, viva('sub_aparte', o.aparte)],
        repartos: CON_V3,
        estados: o.estados,
      })
      contratosDePlan.mockImplementation(async ({ by }: any) =>
        by.includes('stripeSubscriptionId') && o.concesion !== false ? [{ stripeSubscriptionId: 'sub_basico' }] : [],
      )
    }

    it('🔴 paga aparte una función que su plan trae: un conflicto contra la suscripción de su plan, y su alerta', async () => {
      conBasico({ aparte: suelta('RESERVATIONS') })

      await expect(detectarPagadaAparte('v1')).resolves.toEqual(['RESERVATIONS'])

      expect(conflictos.get('sub_aparte')).toMatchObject({
        kind: 'DUPLICATE_FEATURE',
        status: 'PENDING',
        featureCode: 'RESERVATIONS',
        conflictsWith: ['sub_basico'],
      })
      expect(conflictos.has('sub_basico')).toBe(false)
      expect(lineasDelAviso()).toEqual([expect.stringContaining('RESERVATIONS')])
      // Su lectura: sólo contratos de plan por su id, sin terminar y con concesión vigente.
      expect(contratosDePlan).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            venueId: 'v1',
            endedAt: null,
            planId: { not: null },
            grants: { some: expect.objectContaining({ revokedAt: null }) },
          }),
        }),
      )
    })

    it('de un paquete aparte sólo cuenta lo que su lista trae', async () => {
      conBasico({ aparte: paquete('CFDI', 'RESERVATIONS') })

      await expect(detectarPagadaAparte('v1')).resolves.toEqual(['RESERVATIONS'])
    })

    it.each([
      ['una función que su lista no trae, aunque el Pro o el Gratis de la vigente sí', { aparte: paquete('CFDI', REPARTO_V1.FREE[0]) }],
      ['el plan nuevo en prueba todavía no cobra', { aparte: suelta('RESERVATIONS'), estados: { sub_basico: { status: 'trialing' } } }],
      ['la suelta ya tiene fin programado', { aparte: suelta('RESERVATIONS'), estados: { sub_aparte: { terminaEn: '2027-01-01' } } }],
    ])('%s: no deja nada', async (_caso, datos) => {
      conBasico(datos)

      await expect(detectarPagadaAparte('v1')).resolves.toEqual([])
      expect(conflictos.size).toBe(0)
      expect(mockSendOpsAlert).not.toHaveBeenCalled()
    })

    it('con la factura de su plan nuevo sin pagar (sin concesión vigente) no hay cobro doble: ni consulta Stripe', async () => {
      conBasico({ aparte: suelta('RESERVATIONS'), concesion: false })

      await expect(detectarPagadaAparte('v1')).resolves.toEqual([])
      expect(mockInventario).not.toHaveBeenCalled()
    })
  })

  it('🔴 en segundo plano: un fallo del detector nunca truena ni frena a quien entrega; sólo queda en el log', async () => {
    casoCodexR3()
    mockInventario.mockRejectedValue(new Error('Stripe no contestó'))

    expect(detectarPagadaAparteDespues('v1', 'entregarSuscripcionDePlan')).toBeUndefined()
    expect(mockInventario).not.toHaveBeenCalled() // ni siquiera empieza antes de que la entrega regrese
    await new Promise(r => setImmediate(r))
    await new Promise(r => setImmediate(r))

    expect(mockInventario).toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('pagada aparte'), expect.objectContaining({ venueId: 'v1' }))
  })
})

describe('el trabajo diario', () => {
  const sinCron = { start: jest.fn(), stop: jest.fn() }

  it('🔴 encuentra uno que la entrega no vio', async () => {
    casoCodexR3()
    mockVenueFindMany.mockResolvedValueOnce([{ id: 'v1' }]).mockResolvedValue([])

    await expect(new PagadaAparteJob({ cron: sinCron }).runNow()).resolves.toMatchObject({ revisados: 1, conSolape: 1, fallidos: 0 })

    expect(conflictos.get('sub_cfdi')).toMatchObject({ kind: 'DUPLICATE_FEATURE', detectedBy: 'pagada-aparte.job' })
    expect(mockSendOpsAlert).toHaveBeenCalledTimes(1)
  })

  it('sólo recorre negocios con plan pagado o contrato de plan, por páginas', async () => {
    negocio({})
    mockVenueFindMany.mockResolvedValue([])

    await new PagadaAparteJob({ cron: sinCron }).runNow()

    const consulta = mockVenueFindMany.mock.calls[0][0]
    expect(consulta.take).toBe(50)
    expect(consulta.orderBy).toEqual({ id: 'asc' })
    expect(JSON.stringify(consulta.where)).toContain('stripeSubscriptionId')
    expect(JSON.stringify(consulta.where)).toContain('hybridContracts')
    // Revisión: sólo filas de plan activas (no crece con cada negocio que alguna vez pagó).
    expect(JSON.stringify(consulta.where)).toContain('"active":true')
  })

  it('planes libres (B4): también los que tienen un contrato de plan nuevo sin terminar (no lleva nivel, sólo `planId`)', async () => {
    mockVenueFindMany.mockResolvedValue([])

    await new PagadaAparteJob({ cron: sinCron }).runNow()

    expect(mockVenueFindMany.mock.calls[0][0].where.OR).toContainEqual({
      hybridContracts: { some: { endedAt: null, OR: [{ planTier: { in: ['PRO', 'PREMIUM'] } }, { planId: { not: null } }] } },
    })
  })

  it('revisión: visita también los negocios con un conflicto DUPLICATE_FEATURE pendiente (para cerrarlo si ya no aplica)', async () => {
    negocio({})
    conflictos.set('sub_cfdi', { venueId: 'v9', subscriptionId: 'sub_cfdi', kind: 'DUPLICATE_FEATURE', status: 'PENDING' })
    mockVenueFindMany.mockResolvedValue([])

    await new PagadaAparteJob({ cron: sinCron }).runNow()

    expect(mockVenueFindMany.mock.calls[0][0].where.OR).toContainEqual({ id: { in: ['v9'] } })
  })

  it('un negocio que falla no detiene a los demás', async () => {
    casoCodexR3()
    mockInventario.mockRejectedValueOnce(new Error('Stripe no contestó'))
    mockVenueFindMany.mockResolvedValueOnce([{ id: 'v0' }, { id: 'v1' }]).mockResolvedValue([])

    await expect(new PagadaAparteJob({ cron: sinCron }).runNow()).resolves.toMatchObject({ revisados: 2, conSolape: 1, fallidos: 1 })
  })

  it('con tope por corrida: se detiene en 500, lo dice en el log y la siguiente corrida sigue desde ahí', async () => {
    negocio({})
    let n = 0
    mockVenueFindMany.mockImplementation(async () => Array.from({ length: 50 }, () => ({ id: `v${String(++n).padStart(4, '0')}` })))
    const job = new PagadaAparteJob({ cron: sinCron })

    await expect(job.runNow()).resolves.toMatchObject({ revisados: 500 })
    expect(mockVenueFindMany).toHaveBeenCalledTimes(10)
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('tope'), expect.objectContaining({ revisados: 500 }))

    await job.runNow()
    expect(mockVenueFindMany.mock.calls[10][0]).toMatchObject({ cursor: { id: 'v0500' }, skip: 1 })
  })
})
