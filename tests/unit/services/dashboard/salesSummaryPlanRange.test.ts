/**
 * El candado del plan Gratis («sólo hoy») del Resumen de ventas (hz:fefa11b6:D15, ajeno del carril E).
 * Con la zona guardada como «GMT-6» (altas viejas, no es IANA) `formatInTimeZone` truena y el GET respondía 500.
 * Lo usan el GET del resumen, el exportador de ventas detalladas y la tool `sales_by_channel`.
 */
jest.mock('@/utils/prismaClient', () => ({ __esModule: true, default: { venue: { findUnique: jest.fn() } } }))
jest.mock('@/services/access/basePlan.service', () => ({ venueHasFeatureAccess: jest.fn() }))

import prisma from '@/utils/prismaClient'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { rangoBloqueadoPorPlan } from '@/services/dashboard/salesSummaryPlanRange'

const venueFindUnique = (prisma as any).venue.findUnique as jest.Mock
const conPlan = venueHasFeatureAccess as jest.Mock

// 23-nov-2026, 12:00 en la Ciudad de México (UTC−6).
const AHORA = new Date('2026-11-23T18:00:00.000Z')
const HOY = { start: '2026-11-23T06:00:00.000Z', end: '2026-11-24T05:59:59.999Z' }
const AYER = { start: '2026-11-22T06:00:00.000Z', end: '2026-11-23T05:59:59.999Z' }

beforeEach(() => {
  jest.useFakeTimers({ now: AHORA, doNotFake: ['nextTick', 'setImmediate'] })
  venueFindUnique.mockReset()
  conPlan.mockReset().mockResolvedValue(false)
})
afterEach(() => jest.useRealTimers())

describe('rangoBloqueadoPorPlan · zona del negocio', () => {
  it('🔴 con la zona guardada como «GMT-6» no truena: usa la Ciudad de México y deja pasar «hoy»', async () => {
    venueFindUnique.mockResolvedValue({ timezone: 'GMT-6' })
    await expect(rangoBloqueadoPorPlan('v1', HOY.start, HOY.end)).resolves.toBe(false)
  })

  it('🔴 con «GMT-6», ayer sigue bloqueado para el plan Gratis', async () => {
    venueFindUnique.mockResolvedValue({ timezone: 'GMT-6' })
    await expect(rangoBloqueadoPorPlan('v1', AYER.start, AYER.end)).resolves.toBe(true)
  })

  // Regresión: lo de siempre.
  it('control · zona IANA válida: hoy pasa, ayer no', async () => {
    venueFindUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
    await expect(rangoBloqueadoPorPlan('v1', HOY.start, HOY.end)).resolves.toBe(false)
    await expect(rangoBloqueadoPorPlan('v1', AYER.start, AYER.end)).resolves.toBe(true)
  })

  it('control · sin zona guardada cae a la Ciudad de México', async () => {
    venueFindUnique.mockResolvedValue({ timezone: null })
    await expect(rangoBloqueadoPorPlan('v1', HOY.start, HOY.end)).resolves.toBe(false)
  })

  it('control · con el plan (ADVANCED_REPORTS) nunca bloquea ni lee la zona', async () => {
    conPlan.mockResolvedValue(true)
    await expect(rangoBloqueadoPorPlan('v1', AYER.start, AYER.end)).resolves.toBe(false)
    expect(venueFindUnique).not.toHaveBeenCalled()
  })

  it('control · fechas inválidas no bloquean (las rechaza quien valida)', async () => {
    venueFindUnique.mockResolvedValue({ timezone: 'GMT-6' })
    await expect(rangoBloqueadoPorPlan('v1', 'no-es-fecha', HOY.end)).resolves.toBe(false)
  })
})

/**
 * Día de negocio (hz:117e7d39:D6, foco 3): a la 1:30 a. m. del 6, «Hoy» del panel nuevo es el día de negocio del 5 (4:00 del 5 →
 * 3:59:59.999 del 6). El plan Gratis no lo bloquea, ni el «hoy» de calendario de un panel viejo; ayer completo sigue bloqueado.
 */
describe('rangoBloqueadoPorPlan · día de negocio a la 1:30 a. m.', () => {
  // 6-dic-2026, 1:30 a. m. en la Ciudad de México (UTC−6).
  const MADRUGADA = new Date('2026-12-06T07:30:00.000Z')

  beforeEach(() => {
    jest.setSystemTime(MADRUGADA)
    venueFindUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
  })

  it('🔴 el día de negocio de hoy (4:00 del 5 → 3:59:59.999 del 6) no se bloquea', async () => {
    await expect(rangoBloqueadoPorPlan('v1', '2026-12-05T10:00:00.000Z', '2026-12-06T09:59:59.999Z')).resolves.toBe(false)
  })

  it('el «hoy» de calendario de un panel viejo (el 6 de 0:00 a 23:59:59.999) tampoco', async () => {
    await expect(rangoBloqueadoPorPlan('v1', '2026-12-06T06:00:00.000Z', '2026-12-07T05:59:59.999Z')).resolves.toBe(false)
  })

  it('ayer completo sigue bloqueado: el 5 de calendario y el día de negocio del 4', async () => {
    await expect(rangoBloqueadoPorPlan('v1', '2026-12-05T06:00:00.000Z', '2026-12-06T05:59:59.999Z')).resolves.toBe(true)
    await expect(rangoBloqueadoPorPlan('v1', '2026-12-04T10:00:00.000Z', '2026-12-05T09:59:59.999Z')).resolves.toBe(true)
  })

  it('un rango que se sale del día de negocio de hoy (4:00 del 5 → 23:59 del 6) se bloquea', async () => {
    await expect(rangoBloqueadoPorPlan('v1', '2026-12-05T10:00:00.000Z', '2026-12-07T05:59:59.999Z')).resolves.toBe(true)
  })
})

// Ola r8 (H): el módulo carga sin llamar a otro módulo. Con `RESPUESTA_RANGO_FUERA_DEL_PLAN` calculando `nombreDeGratis(null)` al
// cargar, una prueba que simula `nombresDeLosPlanes` sin esa función tumbaba la carga de las rutas del panel
// (activate-plan.sinTarjeta.api). El texto se arma al responder (`respuestaRangoFueraDelPlan`), nunca al cargar.
describe('salesSummaryPlanRange · carga', () => {
  it('🔴 carga aunque `nombresDeLosPlanes` no traiga nada (no lo llama al cargar)', () => {
    jest.isolateModules(() => {
      jest.doMock('@/services/billing/nombresDeLosPlanes', () => ({}))
      expect(() => require('@/services/dashboard/salesSummaryPlanRange')).not.toThrow()
    })
  })
})
