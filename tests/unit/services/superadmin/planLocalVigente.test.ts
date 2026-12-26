/**
 * Planes libres (B4, E10 · r4 #6 y r5 #6): el SUPERADMIN no da ni activa un plan clásico encima de una obligación local (prueba,
 * prepago o cortesía nueva): 409 `PLAN_LOCAL_VIGENTE`, dentro del candado de obligaciones y sin escribir nada. Lo que QUITA
 * cobertura (desactivar el Pro clásico, pasar a Gratis) sigue pasando como hoy.
 */
import { prismaMock } from '../../../__helpers__/setup'

const mockExigir = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  exigirSinObligacionViva: (...a: unknown[]) => mockExigir(...a),
}))
jest.mock('@/services/onboarding/terminarAltaCobrada', () => ({
  __esModule: true,
  terminarAltaPorPlanRegalado: jest.fn().mockResolvedValue(true),
}))
jest.mock('@/services/dashboard/planState.service', () => ({
  __esModule: true,
  getPlanState: jest.fn().mockResolvedValue({ hasPlan: true }),
}))
jest.mock('stripe')
jest.mock('@/services/planesLibres/contratoLocal.service', () => ({
  ...jest.requireActual('@/services/planesLibres/contratoLocal.service'),
  sincronizarTierDelNegocio: jest.fn().mockResolvedValue(undefined),
}))
// Ola 6 (Codex b1d r6 #3): el aviso del día tiene sus propias pruebas; aquí sólo importa dónde y con qué se registra.
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({ registrarAvisoDelDia: jest.fn().mockResolvedValue(undefined) }))
import { sincronizarTierDelNegocio } from '@/services/planesLibres/contratoLocal.service'
import { registrarAvisoDelDia } from '@/services/planesLibres/avisosDelPlan.service'
import * as interruptor from '@/services/billing/planesLibresListos'

import {
  activateVenuePlan,
  adjustVenuePlanEndDate,
  deactivateVenuePlan,
  grantVenuePlanTrial,
} from '@/services/superadmin/subscription.service'
import {
  assignCompPlan,
  disableFeatureForVenue,
  enableFeatureForVenue,
  extendPlanTrial,
  grantTrialForVenue,
} from '@/services/dashboard/superadmin.service'

const PRO = { id: 'feature-pro', code: 'PLAN_PRO', monthlyPrice: 1158.84 }
const PREMIUM = { id: 'feature-premium', code: 'PLAN_PREMIUM', monthlyPrice: 2318.84 }
const DIA = 86_400_000
const obligacion = (tipo: string) => ({ tipo, endsAt: new Date(Date.now() + 20 * DIA), endedAt: null })

/** D8 parada 10 (a): la marca del negocio viaja en la lectura que cada puerta ya hace (o en su `FOR UPDATE`). */
const marcado = (conContratosNuevos: boolean) => {
  prismaMock.$queryRaw.mockReset().mockResolvedValue([{ id: 'cven1', conContratosNuevos }] as never)
  prismaMock.venue.findUnique.mockResolvedValue({ id: 'cven1', conContratosNuevos } as never)
}

beforeEach(() => {
  mockExigir.mockReset().mockResolvedValue(undefined)
  marcado(true)
  prismaMock.$executeRaw.mockReset().mockResolvedValue(0 as never)
  prismaMock.$transaction.mockImplementation(async (cb: (tx: never) => Promise<unknown>) => cb(prismaMock as never))
  prismaMock.venue.findFirst.mockResolvedValue({ id: 'cven1', name: 'N', slug: 'n', planTier: null, features: [], staff: [] } as never)
  prismaMock.feature.findUnique.mockResolvedValue(PRO as never)
  prismaMock.feature.findMany.mockResolvedValue([PRO, PREMIUM] as never)
  prismaMock.venueFeature.findFirst.mockResolvedValue(null as never)
  prismaMock.venueFeature.findUnique.mockResolvedValue(null as never)
  prismaMock.venueFeature.findMany.mockReset().mockResolvedValue([] as never)
  prismaMock.venueFeature.updateMany.mockReset().mockResolvedValue({ count: 1 } as never)
  prismaMock.venueFeature.create.mockReset().mockResolvedValue({ id: 'vf-nueva' } as never)
  prismaMock.contratoLocal.findMany.mockReset().mockResolvedValue([obligacion('PRUEBA')] as never)
})

describe('con una PRUEBA local vigente, las puertas que dan un plan clásico → 409 PLAN_LOCAL_VIGENTE', () => {
  it.each([
    ['«Activar» desde Suscripciones (activateVenuePlan)', () => activateVenuePlan('cven1', 'sa-1')],
    ['prueba desde Suscripciones (grantVenuePlanTrial)', () => grantVenuePlanTrial('cven1', 30, 'sa-1')],
    ['prueba genérica con PLAN_PRO (grantTrialForVenue)', () => grantTrialForVenue('cven1', 'PLAN_PRO', 30, 'sa-1')],
    ['«Dar días de prueba» (extendPlanTrial → grantTrialForVenue)', () => extendPlanTrial('cven1', 'PRO', 30, 'sa-1')],
    ['«Asignar plan comp» Pro (assignCompPlan)', () => assignCompPlan('cven1', 'PRO', 'sa-1')],
    ['encender PLAN_PREMIUM por la ruta genérica (→ assignCompPlan)', () => enableFeatureForVenue('cven1', 'PLAN_PREMIUM', 'sa-1')],
  ])('%s', async (_puerta, dar) => {
    await expect(dar()).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_LOCAL_VIGENTE',
      message: 'Este negocio tiene un plan nuevo vigente. Termínalo o espera a que venza antes de activar un plan clásico.',
    })
    expect(prismaMock.venueFeature.create).not.toHaveBeenCalled()
    expect(prismaMock.venueFeature.updateMany).not.toHaveBeenCalled()
    // Bajo el candado de obligaciones: se lee DESPUÉS de tomarlo, con la transacción.
    const candado = prismaMock.$queryRaw.mock.invocationCallOrder[0]
    expect(prismaMock.contratoLocal.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(candado)
  })

  it('un PREPAGO o una CORTESIA también; una PRORROGA sola no es obligación', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([obligacion('PREPAGO')] as never)
    await expect(activateVenuePlan('cven1', 'sa-1')).rejects.toMatchObject({ code: 'PLAN_LOCAL_VIGENTE' })
    prismaMock.contratoLocal.findMany.mockResolvedValue([obligacion('CORTESIA')] as never)
    await expect(assignCompPlan('cven1', 'PREMIUM', 'sa-1')).rejects.toMatchObject({ code: 'PLAN_LOCAL_VIGENTE' })
    prismaMock.contratoLocal.findMany.mockResolvedValue([obligacion('PRORROGA')] as never)
    await expect(activateVenuePlan('cven1', 'sa-1')).resolves.toBeDefined()
  })
})

describe('lo que quita cobertura sigue pasando (r5 #6)', () => {
  it('deactivateVenuePlan con una cortesía nueva vigente sí apaga el Pro clásico', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([obligacion('CORTESIA')] as never)
    await expect(deactivateVenuePlan('cven1', 'sa-1')).resolves.toBeDefined()
    expect(prismaMock.venueFeature.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ active: false }) }),
    )
  })

  // C10 (Codex b1b r1 #10): con un plan local vivo, apagar el Pro clásico vuelve a calcular el tier que leen las apps viejas.
  it('deactivateVenuePlan con un contrato local vivo sincroniza el tier dentro de la misma transacción', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([obligacion('CORTESIA')] as never)
    prismaMock.contratoLocal.findFirst.mockResolvedValue({ id: 'cloc1' } as never)
    await deactivateVenuePlan('cven1', 'sa-1')
    expect(sincronizarTierDelNegocio).toHaveBeenCalledWith(prismaMock, 'cven1', expect.any(Date))
    // Ola 7: ya no se pregunta si hay un contrato local vivo antes de recalcular (con la marca, siempre).
    expect(prismaMock.venueFeature.updateMany.mock.invocationCallOrder[0]).toBeLessThan(
      (sincronizarTierDelNegocio as jest.Mock).mock.invocationCallOrder[0],
    )
  })

  it('(Codex b1d r6 #3) apagar el Pro clásico de un negocio con contratos nuevos registra el aviso del día en la misma transacción, con el reloj del tier', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([obligacion('CORTESIA')] as never)
    prismaMock.contratoLocal.findFirst.mockResolvedValue({ id: 'cloc1' } as never)
    await deactivateVenuePlan('cven1', 'sa-1')
    const reloj = (sincronizarTierDelNegocio as jest.Mock).mock.calls.at(-1)[2]
    expect(registrarAvisoDelDia).toHaveBeenCalledWith('cven1', reloj, prismaMock)
    expect((registrarAvisoDelDia as jest.Mock).mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      (sincronizarTierDelNegocio as jest.Mock).mock.invocationCallOrder.at(-1) as number,
    )
    // Sin la marca de contratos nuevos, como antes: ni tier ni aviso.
    ;(registrarAvisoDelDia as jest.Mock).mockClear()
    marcado(false)
    await deactivateVenuePlan('cven1', 'sa-1')
    expect(registrarAvisoDelDia).not.toHaveBeenCalled()
  })

  // Ola 7 (Codex b1d r7 #1, ruling): con la marca, el tier se recalcula aunque ya no haya contrato local vivo (`planQueManda` lee el
  // clásico). Antes esta prueba pedía lo contrario («sin contrato local vivo no toca el tier»).
  it('(ola 7) deactivateVenuePlan con la marca y sin contrato local vivo (ya terminó) también recalcula el tier', async () => {
    prismaMock.contratoLocal.findFirst.mockResolvedValue(null as never)
    ;(sincronizarTierDelNegocio as jest.Mock).mockClear()
    await deactivateVenuePlan('cven1', 'sa-1')
    expect(sincronizarTierDelNegocio).toHaveBeenCalledWith(prismaMock, 'cven1', expect.any(Date))
  })

  it('REGRESIÓN: deactivateVenuePlan en un negocio sólo clásico no toca el tier (como antes)', async () => {
    marcado(false)
    ;(sincronizarTierDelNegocio as jest.Mock).mockClear()
    await deactivateVenuePlan('cven1', 'sa-1')
    expect(sincronizarTierDelNegocio).not.toHaveBeenCalled()
  })

  it('«Asignar plan comp» Gratis (quita el clásico) no pregunta por contratos locales', async () => {
    await expect(assignCompPlan('cven1', 'FREE', 'sa-1')).resolves.toBeDefined()
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
  })
})

describe('«Ajustar vigencia» del Pro clásico con una obligación local (M-1)', () => {
  const filaPro = { id: 'vf-pro', endDate: new Date(Date.now() + 10 * DIA), stripeSubscriptionId: null }

  it('alargar (+días) da cobertura clásica → 409 PLAN_LOCAL_VIGENTE bajo el candado, sin escribir', async () => {
    prismaMock.venueFeature.findFirst.mockResolvedValue(filaPro as never)
    await expect(adjustVenuePlanEndDate('cven1', 15, 'sa-1')).rejects.toMatchObject({ statusCode: 409, code: 'PLAN_LOCAL_VIGENTE' })
    expect(prismaMock.venueFeature.updateMany).not.toHaveBeenCalled()
    const candado = prismaMock.$queryRaw.mock.invocationCallOrder[0]
    expect(prismaMock.contratoLocal.findMany.mock.invocationCallOrder[0]).toBeGreaterThan(candado)
  })

  it('acortar (−días) quita cobertura: sigue pasando y no pregunta por contratos locales', async () => {
    prismaMock.venueFeature.findFirst.mockResolvedValue(filaPro as never)
    await expect(adjustVenuePlanEndDate('cven1', -5, 'sa-1')).resolves.toBeDefined()
    expect(prismaMock.venueFeature.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'vf-pro', stripeSubscriptionId: null } }),
    )
    expect(prismaMock.contratoLocal.findMany).not.toHaveBeenCalled()
  })
})

// Ola 6b (misma familia que la ola 6): mover el fin hacia atrás y pasar a Gratis quitan cobertura clásica. En un negocio con contratos
// nuevos, en su MISMA transacción: los candados del plan (obligaciones → invitaciones → tope) antes de las filas, un reloj leído después,
// el tier que leen las apps viejas (si hay un plan local vivo) y el aviso del día. Un negocio sólo clásico queda como hoy.
describe('ola 6b · los escritores clásicos del SUPERADMIN que quitan cobertura recalculan bajo los candados del plan', () => {
  const orden = (s: RegExp) => {
    const i = prismaMock.$queryRaw.mock.calls.findIndex(([sql]: unknown[]) => s.test((sql as string[]).join('?')))
    return i < 0 ? -1 : prismaMock.$queryRaw.mock.invocationCallOrder[i]
  }
  const invitaciones = () => orden(/FROM "Invitation" WHERE "venueId" = \? AND "status" = 'PENDING' FOR UPDATE/)
  const quitan: Array<[string, () => Promise<unknown>]> = [
    ['mover el fin hacia atrás (adjustVenuePlanEndDate −5)', () => adjustVenuePlanEndDate('cven1', -5, 'sa-1')],
    ['pasar a Gratis (assignCompPlan FREE)', () => assignCompPlan('cven1', 'FREE', 'sa-1')],
    // Ola 7 (Codex b1d r7 #1): «Desactivar función» con un código de plan pasa por los mismos candados, recálculo y aviso.
    ['apagar la función PLAN_PRO (disableFeatureForVenue)', () => disableFeatureForVenue('cven1', 'PLAN_PRO', 'sa-1')],
    // Ola 8 (re-revisión de la ola 7): también con PLAN_PREMIUM, la fila del código pedido.
    [
      'apagar la función PLAN_PREMIUM (disableFeatureForVenue)',
      () => {
        prismaMock.feature.findUnique.mockResolvedValue(PREMIUM as never)
        return disableFeatureForVenue('cven1', 'PLAN_PREMIUM', 'sa-1')
      },
    ],
  ]
  beforeEach(() => {
    prismaMock.venueFeature.findUnique.mockResolvedValue({ id: 'vf-pro', stripeSubscriptionId: null } as never)
    prismaMock.venueFeature.findFirst.mockResolvedValue({
      id: 'vf-pro',
      endDate: new Date(Date.now() + 10 * DIA),
      stripeSubscriptionId: null,
    } as never)
    prismaMock.venueFeature.findMany.mockResolvedValue([
      { id: 'vf-pro', featureId: PRO.id, active: true, stripeSubscriptionId: null },
    ] as never)
    prismaMock.contratoLocal.findFirst.mockReset().mockResolvedValue({ id: 'cloc1' } as never)
  })

  it.each(quitan)(
    '%s, con un plan local vivo: candados → fila → tier → aviso del día, con el mismo reloj y la misma transacción',
    async (_q, quitar) => {
      await quitar()
      expect(prismaMock.venueFeature.updateMany).toHaveBeenCalled()
      expect(sincronizarTierDelNegocio).toHaveBeenCalledWith(prismaMock, 'cven1', expect.any(Date))
      const reloj = (sincronizarTierDelNegocio as jest.Mock).mock.calls.at(-1)[2]
      expect(registrarAvisoDelDia).toHaveBeenCalledWith('cven1', reloj, prismaMock)
      const enOrden = [
        invitaciones(),
        prismaMock.venueFeature.updateMany.mock.invocationCallOrder[0],
        (sincronizarTierDelNegocio as jest.Mock).mock.invocationCallOrder.at(-1),
        (registrarAvisoDelDia as jest.Mock).mock.invocationCallOrder.at(-1),
      ]
      expect(enOrden[0]).toBeGreaterThan(0)
      expect([...enOrden].sort((a, b) => (a as number) - (b as number))).toEqual(enOrden)
    },
  )

  it('pasar a Gratis toma los candados del plan antes de la fila del negocio (`FOR UPDATE`), el orden de los demás escritores', async () => {
    await assignCompPlan('cven1', 'FREE', 'sa-1')
    expect(invitaciones()).toBeGreaterThan(0)
    expect(invitaciones()).toBeLessThan(orden(/FROM "Venue" WHERE id = \? FOR UPDATE/))
  })

  it.each(quitan)(
    '(ola 7) %s con la marca y sin contrato local vivo (ya terminó): también recalcula el tier y registra el aviso',
    async (_q, quitar) => {
      prismaMock.contratoLocal.findFirst.mockResolvedValue(null as never)
      await quitar()
      expect(invitaciones()).toBeGreaterThan(0)
      expect(sincronizarTierDelNegocio).toHaveBeenCalledWith(prismaMock, 'cven1', expect.any(Date))
      const reloj = (sincronizarTierDelNegocio as jest.Mock).mock.calls.at(-1)[2]
      expect(registrarAvisoDelDia).toHaveBeenCalledWith('cven1', reloj, prismaMock)
    },
  )

  it('(ola 7) apagar una función que no es plan sigue como hoy: sin transacción, candados del plan, tier ni aviso', async () => {
    prismaMock.feature.findUnique.mockResolvedValue({ id: 'feature-loyalty', code: 'LOYALTY_PROGRAM' } as never)
    await disableFeatureForVenue('cven1', 'LOYALTY_PROGRAM', 'sa-1')
    expect(prismaMock.venueFeature.updateMany).toHaveBeenCalled()
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
    expect(sincronizarTierDelNegocio).not.toHaveBeenCalled()
    expect(registrarAvisoDelDia).not.toHaveBeenCalled()
  })

  it.each(quitan)('%s en un negocio sólo clásico: como hoy (ni candados del plan, ni tier, ni aviso)', async (_q, quitar) => {
    marcado(false)
    await quitar()
    expect(prismaMock.venueFeature.updateMany).toHaveBeenCalled()
    expect(invitaciones()).toBe(-1)
    expect(sincronizarTierDelNegocio).not.toHaveBeenCalled()
    expect(registrarAvisoDelDia).not.toHaveBeenCalled()
  })
})

// Ola 8 (Codex b1d r8 #1): lo que DA cobertura clásica también recalcula con la marca, aunque el contrato local ya haya terminado: sin
// eso `Venue.planTier` se quedaba en Gratis con un Pro recién activado. Misma transacción, candados del plan antes de la fila, reloj
// después, tier y aviso del día. Un negocio sólo clásico queda como hoy. Y una espera de candado vencida es 409 `COBRO_EN_CURSO`.
describe('ola 8 · los escritores clásicos del SUPERADMIN que DAN cobertura recalculan bajo los candados del plan', () => {
  const orden = (s: RegExp) => {
    const i = prismaMock.$queryRaw.mock.calls.findIndex(([sql]: unknown[]) => s.test((sql as string[]).join('?')))
    return i < 0 ? -1 : prismaMock.$queryRaw.mock.invocationCallOrder[i]
  }
  const invitaciones = () => orden(/FROM "Invitation" WHERE "venueId" = \? AND "status" = 'PENDING' FOR UPDATE/)
  const primera = (m: jest.Mock) => m.mock.invocationCallOrder[0] ?? Infinity
  const escritura = () =>
    Math.min(
      primera(prismaMock.venueFeature.updateMany as unknown as jest.Mock),
      primera(prismaMock.venueFeature.create as unknown as jest.Mock),
    )
  const dan: Array<[string, () => Promise<unknown>]> = [
    ['«Activar» (activateVenuePlan)', () => activateVenuePlan('cven1', 'sa-1')],
    ['prueba desde Suscripciones (grantVenuePlanTrial)', () => grantVenuePlanTrial('cven1', 30, 'sa-1')],
    ['prueba genérica PLAN_PRO (grantTrialForVenue)', () => grantTrialForVenue('cven1', 'PLAN_PRO', 30, 'sa-1')],
    ['«Asignar plan comp» Pro (assignCompPlan)', () => assignCompPlan('cven1', 'PRO', 'sa-1')],
    ['«Asignar plan comp» Premium (assignCompPlan)', () => assignCompPlan('cven1', 'PREMIUM', 'sa-1')],
  ]
  beforeEach(() => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([] as never)
  })

  it.each(dan)('%s con la marca: candados → fila → tier → aviso del día, con el mismo reloj y la misma transacción', async (_q, dar) => {
    await dar()
    expect(sincronizarTierDelNegocio).toHaveBeenCalledWith(prismaMock, 'cven1', expect.any(Date))
    const reloj = (sincronizarTierDelNegocio as jest.Mock).mock.calls.at(-1)[2]
    expect(registrarAvisoDelDia).toHaveBeenCalledWith('cven1', reloj, prismaMock)
    const enOrden = [
      invitaciones(),
      escritura(),
      (sincronizarTierDelNegocio as jest.Mock).mock.invocationCallOrder.at(-1),
      (registrarAvisoDelDia as jest.Mock).mock.invocationCallOrder.at(-1),
    ]
    expect(enOrden[0]).toBeGreaterThan(0)
    expect(enOrden[1]).toBeLessThan(Infinity)
    expect([...enOrden].sort((a, b) => (a as number) - (b as number))).toEqual(enOrden)
  })

  it.each(dan)('%s en un negocio sólo clásico: como hoy (ni candados del plan, ni tier, ni aviso)', async (_q, dar) => {
    marcado(false)
    await dar()
    expect(invitaciones()).toBe(-1)
    expect(sincronizarTierDelNegocio).not.toHaveBeenCalled()
    expect(registrarAvisoDelDia).not.toHaveBeenCalled()
  })

  it.each<[string, () => Promise<unknown>]>([
    ...dan,
    ['«Desactivar plan» (deactivateVenuePlan)', () => deactivateVenuePlan('cven1', 'sa-1')],
    ['pasar a Gratis (assignCompPlan FREE)', () => assignCompPlan('cven1', 'FREE', 'sa-1')],
    [
      'apagar la función PLAN_PRO (disableFeatureForVenue)',
      () => {
        prismaMock.venueFeature.findUnique.mockResolvedValue({ id: 'vf-pro', stripeSubscriptionId: null } as never)
        return disableFeatureForVenue('cven1', 'PLAN_PRO', 'sa-1')
      },
    ],
  ])('%s: una espera de candado vencida → 409 COBRO_EN_CURSO, con la transacción de 30 s', async (_q, escribir) => {
    prismaMock.$transaction.mockRejectedValueOnce(Object.assign(new Error('lock timeout'), { code: '55P03' }) as never)
    await expect(escribir()).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
    expect(prismaMock.$transaction.mock.calls[0][1]).toMatchObject({ timeout: 30_000 })
  })
})

describe('igual que antes: sin contratos locales', () => {
  it('activar, dar prueba y cortesía conceden como hoy', async () => {
    prismaMock.contratoLocal.findMany.mockResolvedValue([] as never)
    await activateVenuePlan('cven1', 'sa-1')
    await grantTrialForVenue('cven1', 'PLAN_PRO', 30, 'sa-1')
    await assignCompPlan('cven1', 'PRO', 'sa-1')
    expect(prismaMock.venueFeature.create).toHaveBeenCalledTimes(3)
  })

  // Codex b1b r31 #1: si la consulta de contratos fallara, fallaría lo que ya funciona. Con el interruptor apagado: prendido,
  // `grantTrialForVenue` pregunta siempre, a propósito.
  it('🔴 con el interruptor apagado y sin la marca, ninguna puerta consulta contratos: aunque esa consulta fallara, todo concede y quita como hoy', async () => {
    const apagado = jest.replaceProperty(interruptor, 'PLANES_LIBRES_LISTOS', false)
    marcado(false)
    prismaMock.contratoLocal.findMany.mockRejectedValue(new Error('P2024') as never)
    prismaMock.contratoLocal.findFirst.mockRejectedValue(new Error('P2024') as never)
    await activateVenuePlan('cven1', 'sa-1')
    await grantTrialForVenue('cven1', 'PLAN_PRO', 30, 'sa-1')
    await assignCompPlan('cven1', 'PRO', 'sa-1')
    await deactivateVenuePlan('cven1', 'sa-1')
    prismaMock.venueFeature.findFirst.mockResolvedValue({ id: 'vf-pro', endDate: null, stripeSubscriptionId: null } as never)
    await adjustVenuePlanEndDate('cven1', 15, 'sa-1')
    expect(prismaMock.venueFeature.create).toHaveBeenCalledTimes(3)
    prismaMock.contratoLocal.findFirst.mockReset().mockResolvedValue(null as never)
    apagado.restore()
  })
})
