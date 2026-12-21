/**
 * 🔴 R1/R2 de la campaña 3DS: el barrido de las altas que se quedaron «esperando al banco» sin nadie en la pantalla.
 * La decisión de cada alta la toma `cerrarAltaSinNavegador` (probada en la suite de planActivation); aquí sólo se prueba
 * QUÉ altas se revisan y que una que falla no detiene a las demás.
 */
jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: { onboardingProgress: { findMany: jest.fn() }, venue: { findMany: jest.fn() } },
}))
jest.mock('@/config/logger', () => ({ __esModule: true, default: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } }))
jest.mock('@/observability/jobContext', () => ({ scheduleJob: jest.fn(() => ({ start: jest.fn(), stop: jest.fn() })) }))
jest.mock('@/services/onboarding/terminarAltaCobrada', () => ({ terminarAltaCobrada: jest.fn() }))
jest.mock('@/services/onboarding/bienvenidaDelAlta', () => ({ mandarBienvenidaDelAlta: jest.fn() }))

import prisma from '@/utils/prismaClient'
import { AltasAMedioPagoJob, terminarConLaCompraDelAlta } from '@/jobs/altas-a-medio-pago.job'
import { terminarAltaCobrada } from '@/services/onboarding/terminarAltaCobrada'
import { mandarBienvenidaDelAlta } from '@/services/onboarding/bienvenidaDelAlta'

let resolver: jest.Mock
let terminar: jest.Mock
let terminarConCompra: jest.Mock
const nuevoJob = () => new AltasAMedioPagoJob({ cron: { start: jest.fn(), stop: jest.fn() }, resolver, terminar, terminarConCompra })
const venues = () => prisma.venue.findMany as jest.Mock
const findMany = () => prisma.onboardingProgress.findMany as jest.Mock
/** Las consultas de cada lote: el de «esperando al banco» (IN_PROGRESS) y el de H0 (plan ACTIVE sin terminar). */
const consultasDel = (estado: string) => findMany().mock.calls.filter(c => c[0].where.planActivationStatus === estado)

beforeEach(() => {
  jest.clearAllMocks()
  resolver = jest.fn().mockResolvedValue('NADA')
  terminar = jest.fn().mockResolvedValue({ estado: 'NADA', motivo: 'CIERRE_EN_CURSO' })
  terminarConCompra = jest.fn().mockResolvedValue({ estado: 'NADA', motivo: 'CIERRE_EN_CURSO' })
  findMany().mockResolvedValue([])
  venues().mockResolvedValue([])
})

describe('altas-a-medio-pago', () => {
  it('J.1 revisa sólo altas a medio pago, con suscripción (o de una versión del editor sin su id, B2 Task 5), sin lease vivo y quietas 15 min; lote acotado', async () => {
    const ahora = Date.now()
    await nuevoJob().runNow()

    const { where, take } = consultasDel('IN_PROGRESS')[0][0]
    expect(take).toBe(25)
    expect(where).toMatchObject({ completedAt: null, planActivationStatus: 'IN_PROGRESS' })
    expect(where).not.toHaveProperty('planStripeSubscriptionId')
    expect(where.AND).toEqual([
      { OR: [{ planStripeSubscriptionId: { not: null } }, { planStripeSubscriptionId: null, planOfferVersionNumber: { gte: 2 } }] },
    ])
    expect(where.OR).toEqual([{ planActivationLeaseUntil: null }, { planActivationLeaseUntil: { lt: expect.any(Date) } }])
    const quieta = where.updatedAt.lt.getTime()
    expect(ahora - quieta).toBeGreaterThanOrEqual(15 * 60_000 - 1_000)
    expect(ahora - quieta).toBeLessThanOrEqual(15 * 60_000 + 5_000)
  })

  it('J.2 una alta que falla no detiene a las demás', async () => {
    findMany().mockImplementation(async ({ where }: { where: { planActivationStatus: string } }) =>
      where.planActivationStatus === 'IN_PROGRESS'
        ? [
            { id: 'op-1', organizationId: 'org-1' },
            { id: 'op-2', organizationId: 'org-2' },
          ]
        : [],
    )
    resolver.mockRejectedValueOnce(new Error('Stripe no contestó')).mockResolvedValueOnce('CERRADA')

    const r = await nuevoJob().runNow()

    expect(resolver).toHaveBeenCalledWith('org-1')
    expect(resolver).toHaveBeenCalledWith('org-2')
    expect(r).toEqual({ revisadas: 2, cerradas: 1, liberadas: 0, terminadas: 0, fallidas: 1 })
  })

  it('J.3 el cursor rota: la siguiente corrida empieza después de la última revisada', async () => {
    const job = nuevoJob()
    findMany().mockImplementationOnce(async () => [{ id: 'op-1', organizationId: 'org-1' }])
    await job.runNow()
    await job.runNow()

    expect(consultasDel('IN_PROGRESS')[1][0]).toMatchObject({ cursor: { id: 'op-1' }, skip: 1 })
  })

  describe('🔴 H0: el plan ACTIVE con el alta sin terminar (o a medias) se termina aquí', () => {
    it('J.4 revisa el plan ACTIVE sin terminar o con la organización sin terminar, quieto 2 min; lote acotado', async () => {
      const ahora = Date.now()
      await nuevoJob().runNow()

      const { where, take } = consultasDel('ACTIVE')[0][0]
      expect(take).toBe(25)
      expect(where.OR).toEqual([{ completedAt: null }, { organization: { onboardingCompletedAt: null } }])
      const quieta = where.updatedAt.lt.getTime()
      expect(ahora - quieta).toBeGreaterThanOrEqual(2 * 60_000 - 1_000)
      expect(ahora - quieta).toBeLessThanOrEqual(2 * 60_000 + 5_000)
    })

    it('J.5 cada una se termina con el cierre compartido; una que falla no detiene a las demás', async () => {
      findMany().mockImplementation(async ({ where }: { where: { planActivationStatus: string } }) =>
        where.planActivationStatus === 'ACTIVE'
          ? [
              { id: 'op-7', organizationId: 'org-7' },
              { id: 'op-8', organizationId: 'org-8' },
            ]
          : [],
      )
      terminar.mockRejectedValueOnce(new Error('base caída')).mockResolvedValueOnce({ estado: 'TERMINADA', venue: { id: 'v-8' } })

      const r = await nuevoJob().runNow()

      expect(terminar).toHaveBeenCalledWith('org-7')
      expect(terminar).toHaveBeenCalledWith('org-8')
      expect(resolver).not.toHaveBeenCalled()
      expect(r).toEqual({ revisadas: 2, cerradas: 0, liberadas: 0, terminadas: 1, fallidas: 1 })
    })

    it('J.6 su cursor es independiente del lote IN_PROGRESS', async () => {
      const job = nuevoJob()
      findMany().mockImplementation(async ({ where }: { where: { planActivationStatus: string } }) =>
        where.planActivationStatus === 'ACTIVE' ? [{ id: 'op-9', organizationId: 'org-9' }] : [],
      )
      await job.runNow()
      await job.runNow()

      expect(consultasDel('ACTIVE')[1][0]).toMatchObject({ cursor: { id: 'op-9' }, skip: 1 })
      expect(consultasDel('IN_PROGRESS')[1][0].cursor).toBeUndefined()
    })
  })

  describe('Planes libres D2 (Codex código r1 #1): el alta pagada con una compra de «Tu plan» se termina aquí si la entrega no pudo', () => {
    it('J.7 revisa negocios en el alta (asistente nuevo) con una compra ENTREGADA quieta 2 min; lote acotado y la compra más nueva', async () => {
      const ahora = Date.now()
      await nuevoJob().runNow()

      const { where, take, select } = venues().mock.calls[0][0]
      expect(take).toBe(25)
      // r3 #1: también el cierre a medias del navegador (tomó su candado y activó la sucursal, organización sin terminar); una
      // sucursal activa sin ese candado (un alta vieja) no.
      expect(where.OR).toEqual([
        { status: 'ONBOARDING' },
        { status: 'ACTIVE', organization: { onboardingProgress: { is: { completedAt: { not: null } } } } },
      ])
      expect(where.status).toBeUndefined()
      expect(select.status).toBe(true)
      // Codex D2 código r2 #2: sólo organizaciones con el alta sin terminar (una sucursal nueva de un alta ya terminada no entra).
      expect(where.organization).toEqual({ onboardingCompletedAt: null, onboardingProgress: { is: { wizardVersion: 2 } } })
      const quieta = where.hybridPurchases.some.updatedAt.lt.getTime()
      expect(where.hybridPurchases.some.status).toBe('COMPLETED')
      expect(ahora - quieta).toBeGreaterThanOrEqual(2 * 60_000 - 1_000)
      expect(ahora - quieta).toBeLessThanOrEqual(2 * 60_000 + 5_000)
      expect(select.hybridPurchases).toMatchObject({ where: { status: 'COMPLETED' }, take: 1 })
    })

    it('J.8 cada una se termina con su compra; una que falla no detiene a las demás; su cursor es suyo', async () => {
      venues().mockResolvedValue([
        { id: 'v-1', organizationId: 'org-1', status: 'ONBOARDING', hybridPurchases: [{ id: 'hp-1' }] },
        { id: 'v-2', organizationId: 'org-2', status: 'ACTIVE', hybridPurchases: [{ id: 'hp-2' }] },
      ])
      terminarConCompra.mockRejectedValueOnce(new Error('base caída')).mockResolvedValueOnce({ estado: 'TERMINADA', venue: { id: 'v-2' } })
      const job = nuevoJob()

      const r = await job.runNow()

      // La bienvenida sólo si el barrido activa la sucursal: con ella ya activa, el navegador ya la mandó.
      expect(terminarConCompra).toHaveBeenCalledWith('org-1', 'hp-1', { bienvenida: true })
      expect(terminarConCompra).toHaveBeenCalledWith('org-2', 'hp-2', { bienvenida: false })
      expect(terminar).not.toHaveBeenCalled()
      expect(r).toEqual({ revisadas: 2, cerradas: 0, liberadas: 0, terminadas: 1, fallidas: 1 })
      await job.runNow()
      expect(venues().mock.calls[1][0]).toMatchObject({ cursor: { id: 'v-2' }, skip: 1 })
      expect(consultasDel('ACTIVE')[1][0].cursor).toBeUndefined()
    })

    // Codex D2 código r3 #5: aquí el alta la cierra el SERVIDOR sin el navegador, así que manda la bienvenida; sólo quien la terminó.
    it('J.9 el cierre del barrido con la compra manda la bienvenida sólo si él terminó el alta', async () => {
      const venue = { id: 'v-1', slug: 'negocio', name: 'Negocio', status: 'ACTIVE' }
      ;(terminarAltaCobrada as jest.Mock).mockResolvedValueOnce({ estado: 'TERMINADA', venue })
      await expect(terminarConLaCompraDelAlta('org-1', 'hp-1', { bienvenida: true })).resolves.toMatchObject({ estado: 'TERMINADA' })
      expect(terminarAltaCobrada).toHaveBeenCalledWith('org-1', { via: 'compra-del-alta', compraId: 'hp-1', repararParcial: true })
      expect(mandarBienvenidaDelAlta).toHaveBeenCalledWith(venue)
      ;(terminarAltaCobrada as jest.Mock).mockResolvedValueOnce({ estado: 'YA_TERMINADA', venue })
      await terminarConLaCompraDelAlta('org-1', 'hp-1', { bienvenida: true })
      ;(terminarAltaCobrada as jest.Mock).mockResolvedValueOnce({ estado: 'TERMINADA', venue })
      await terminarConLaCompraDelAlta('org-1', 'hp-1', { bienvenida: false })
      expect(mandarBienvenidaDelAlta).toHaveBeenCalledTimes(1)
    })
  })
})
