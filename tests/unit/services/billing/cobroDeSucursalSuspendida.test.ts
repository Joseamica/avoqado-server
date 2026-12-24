/**
 * hz:627e2d60:D8 — suspender una sucursal no detenía la renovación de su plan: Stripe la seguía cobrando. Decisión del founder (22-dic):
 * suspender detiene la renovación; al reactivar antes de la fecha pagada, vuelve; si la fecha pasó suspendida, se contrata otra vez.
 *
 * Stripe es un doble EN MEMORIA que guarda lo que se le escribe: las pruebas leen el estado final, no sólo las llamadas.
 */
import { VenueStatus } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'

const enStripe = new Map<string, any>()
const mockUpdate = jest.fn(async (id: string, p: any) => {
  const s = enStripe.get(id)
  const metadata = { ...s.metadata }
  for (const [k, v] of Object.entries(p.metadata ?? {})) {
    if (v === '') delete metadata[k]
    else metadata[k] = v
  }
  enStripe.set(id, {
    ...s,
    ...p,
    pause_collection: p.pause_collection === '' ? null : (p.pause_collection ?? s.pause_collection),
    metadata,
  })
  return enStripe.get(id)
})
const mockCancel = jest.fn(async (id: string) => {
  enStripe.set(id, { ...enStripe.get(id), status: 'canceled' })
  return enStripe.get(id)
})
const mockSearch = jest.fn()
jest.mock('@/services/stripe.service', () => ({
  ...jest.requireActual('@/services/stripe.service'),
  stripe: {
    subscriptions: {
      retrieve: jest.fn(async (id: string) => enStripe.get(id)),
      update: (...a: [string, any]) => mockUpdate(...a),
      cancel: (...a: [string]) => mockCancel(...a),
      search: (...a: unknown[]) => mockSearch(...a),
    },
  },
}))
jest.mock('stripe')
const mockInventario = jest.fn()
jest.mock('@/services/access/inventarioDeObligaciones', () => ({ inventarioDeObligaciones: (...a: unknown[]) => mockInventario(...a) }))
const mockAbrirCasos = jest.fn()
jest.mock('@/services/moneyCases/abrirCasos', () => ({ abrirCasos: (...a: unknown[]) => mockAbrirCasos(...a) }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ logAction: jest.fn() }))

import {
  CATEGORIA_COBRADA_SUSPENDIDA,
  CATEGORIA_SIN_PODER_PAUSAR,
  barrerCobrosDeSuspendidas,
  conciliarCobroDeLaSucursal,
  conciliarSinFrenar,
} from '@/services/billing/cobroDeSucursalSuspendida'
import { logAction } from '@/services/dashboard/activity-log.service'

const V = 'cven000000000000000000001'
const seg = (iso: string) => Date.parse(iso) / 1000
const AHORA = new Date('2027-01-10T18:00:00Z')

/** Una suscripción que se renueva el 15 de enero, pagada desde el 15 de diciembre. */
const alta = (id: string, over: Record<string, unknown> = {}) =>
  enStripe.set(id, {
    id,
    status: 'active',
    metadata: { venueId: V },
    pause_collection: null,
    cancel_at_period_end: false,
    items: { data: [{ current_period_start: seg('2026-12-15T12:00:00Z'), current_period_end: seg('2027-01-15T12:00:00Z') }] },
    latest_invoice: { id: `in_${id}_1`, status: 'paid', amount_paid: 115884, billing_reason: 'subscription_create', currency: 'mxn' },
    ...over,
  })
/** Llega la fecha de cobro: periodo nuevo con su factura. */
const pasaLaFecha = (id: string, factura: Record<string, unknown>) =>
  enStripe.set(id, {
    ...enStripe.get(id),
    items: { data: [{ current_period_start: seg('2027-01-15T12:00:00Z'), current_period_end: seg('2027-02-15T12:00:00Z') }] },
    latest_invoice: { id: `in_${id}_2`, amount_paid: 0, billing_reason: 'subscription_cycle', currency: 'mxn', ...factura },
  })
const sucursal = (status: VenueStatus, statusChangedAt = new Date('2027-01-10T17:59:00Z')) =>
  prismaMock.venue.findUnique.mockResolvedValue({ status, statusChangedAt } as never)

beforeEach(() => {
  jest.useFakeTimers({ now: AHORA, doNotFake: ['nextTick', 'setImmediate', 'setTimeout'] })
  enStripe.clear()
  jest.clearAllMocks()
  mockAbrirCasos.mockResolvedValue(1)
  mockInventario.mockImplementation(async () => ({
    vivas: [...enStripe.values()].filter(s => s.status !== 'canceled').map(s => ({ subscriptionId: s.id })),
  }))
  mockSearch.mockImplementation(async function* () {
    for (const s of enStripe.values()) if (s.metadata.pausaPorSuspension) yield s
  } as never)
  prismaMock.$transaction.mockImplementation(async (f: any) => f(prismaMock))
  prismaMock.$queryRaw.mockResolvedValue([] as never)
  prismaMock.venue.findMany.mockResolvedValue([] as never)
})
afterEach(() => jest.useRealTimers())

describe('conciliarCobroDeLaSucursal', () => {
  it('al suspender pausa el cobro de todo lo vivo, sin cancelarlo', async () => {
    alta('s_plan')
    alta('s_suelta', { status: 'past_due' })
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    for (const id of ['s_plan', 's_suelta']) {
      expect(enStripe.get(id).pause_collection).toEqual({ behavior: 'void' })
      expect(enStripe.get(id).cancel_at_period_end).toBe(false)
    }
    expect(mockCancel).not.toHaveBeenCalled()
    expect(mockAbrirCasos).not.toHaveBeenCalled()
  })

  it.each([VenueStatus.ADMIN_SUSPENDED, VenueStatus.CLOSED])('también en %s', async status => {
    alta('s_plan')
    sucursal(status)
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan').pause_collection).toEqual({ behavior: 'void' })
  })

  it('repetirla no vuelve a escribir en Stripe', async () => {
    alta('s_plan')
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    await conciliarCobroDeLaSucursal(V)
    expect(mockUpdate).toHaveBeenCalledTimes(1)
  })

  it('al reactivar antes de la fecha quita la pausa y la marca', async () => {
    alta('s_plan')
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    sucursal(VenueStatus.ACTIVE)
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan')).toMatchObject({ status: 'active', pause_collection: null, metadata: { venueId: V } })
    expect(enStripe.get('s_plan').metadata.pausaPorSuspension).toBeUndefined()
  })

  it('la cancelación que pidió el dueño se conserva al suspender y al reactivar', async () => {
    alta('s_plan', { cancel_at_period_end: true })
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    sucursal(VenueStatus.ACTIVE)
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan').cancel_at_period_end).toBe(true)
  })

  it.each([
    ['sigue suspendida', VenueStatus.SUSPENDED, undefined],
    ['se reactivó después', VenueStatus.ACTIVE, new Date('2027-01-15T12:30:00Z')],
  ])('si la fecha pasó en pausa y %s, el plan termina: nadie pagó ese periodo', async (_n, status, cambio) => {
    alta('s_plan')
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    pasaLaFecha('s_plan', { status: 'void' })
    sucursal(status, cambio)
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan').status).toBe('canceled')
    expect(mockCancel).toHaveBeenCalledWith('s_plan', { invoice_now: false, prorate: false }, expect.anything())
    expect(mockAbrirCasos).not.toHaveBeenCalled()
  })

  it('suspendida y con la factura de ese periodo todavía en borrador, no termina el plan hasta que Stripe la anula', async () => {
    alta('s_plan')
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    pasaLaFecha('s_plan', { status: 'draft' })
    const enPausa = enStripe.get('s_plan')
    jest.mocked(logAction).mockClear()
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan')).toBe(enPausa) // el mismo objeto: ni cancelada, ni sin pausa, ni escrita
    expect(enPausa.pause_collection).toEqual({ behavior: 'void' })
    expect(logAction).not.toHaveBeenCalled()
    pasaLaFecha('s_plan', { status: 'void' })
    await conciliarCobroDeLaSucursal(V) // la revisión de la hora siguiente
    expect(enStripe.get('s_plan').status).toBe('canceled')
  })

  it('reactivada con esa factura todavía en borrador, el plan termina al momento', async () => {
    alta('s_plan')
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    pasaLaFecha('s_plan', { status: 'draft' })
    sucursal(VenueStatus.ACTIVE, new Date('2027-01-15T12:30:00Z'))
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan').status).toBe('canceled')
  })

  it('si se reactivó a tiempo pero Stripe falló hasta después de la fecha, el plan NO termina', async () => {
    alta('s_plan')
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    sucursal(VenueStatus.ACTIVE, new Date('2027-01-15T11:50:00Z'))
    mockUpdate.mockRejectedValueOnce(new Error('Stripe no contestó'))
    await expect(conciliarCobroDeLaSucursal(V)).rejects.toThrow()
    pasaLaFecha('s_plan', { status: 'draft' })
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan')).toMatchObject({ status: 'active', pause_collection: null })
    expect(mockCancel).not.toHaveBeenCalled()
  })

  it('si suspende justo tras la renovación (factura en borrador), espera a que se cobre: pausar ahí la anula y regala el periodo', async () => {
    alta('s_plan')
    pasaLaFecha('s_plan', { status: 'draft' })
    sucursal(VenueStatus.SUSPENDED, new Date('2027-01-15T12:10:00Z'))
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan')).toMatchObject({ pause_collection: null, metadata: { venueId: V } })
    pasaLaFecha('s_plan', { status: 'paid', amount_paid: 115884 })
    await conciliarCobroDeLaSucursal(V) // el barrido de la hora siguiente
    expect(enStripe.get('s_plan').pause_collection).toEqual({ behavior: 'void' })
    expect(mockAbrirCasos).not.toHaveBeenCalled() // se renovó ANTES de suspender: no es un cobro indebido
  })

  it('quien ya debía ANTES de suspender no pierde su plan: su periodo empezó antes de la pausa', async () => {
    alta('s_plan')
    enStripe.set('s_plan', {
      ...enStripe.get('s_plan'),
      status: 'past_due',
      latest_invoice: { id: 'in_deuda', status: 'open', amount_paid: 0 },
    })
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    await conciliarCobroDeLaSucursal(V) // el barrido de la hora siguiente
    expect(mockCancel).not.toHaveBeenCalled()
    sucursal(VenueStatus.ACTIVE, new Date('2027-01-10T18:30:00Z'))
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan')).toMatchObject({ status: 'past_due', pause_collection: null })
    expect(mockCancel).not.toHaveBeenCalled()
  })

  it('un periodo que SÍ se pagó no se cancela: al reactivar sigue', async () => {
    alta('s_plan')
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    pasaLaFecha('s_plan', { status: 'paid', amount_paid: 115884 })
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan')).toMatchObject({ status: 'active', pause_collection: { behavior: 'void' } })
    sucursal(VenueStatus.ACTIVE, new Date('2027-01-15T12:30:00Z')) // reactivada DESPUÉS de la fecha: sólo la salva el pago
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan')).toMatchObject({ status: 'active', pause_collection: null })
    expect(mockCancel).not.toHaveBeenCalled()
  })

  it('si se renovó estando suspendida (antes de este arreglo), la pausa y abre un caso con lo cobrado', async () => {
    alta('s_plan')
    pasaLaFecha('s_plan', { status: 'paid', amount_paid: 115884 })
    sucursal(VenueStatus.SUSPENDED, new Date('2027-01-02T00:00:00Z'))
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan').pause_collection).toEqual({ behavior: 'void' })
    const [, casos] = mockAbrirCasos.mock.calls[0]
    expect(casos).toHaveLength(1)
    expect(casos[0]).toMatchObject({ category: CATEGORIA_COBRADA_SUSPENDIDA, key: 'in_s_plan_2', venueId: V })
    expect(String(casos[0].amount)).toBe('1158.84')
  })

  it('una sucursal que opera y nunca se suspendió no se toca', async () => {
    alta('s_plan')
    alta('s_pausada', { pause_collection: { behavior: 'mark_uncollectible', resumes_at: seg('2027-02-01T00:00:00Z') } })
    sucursal(VenueStatus.ACTIVE)
    await conciliarCobroDeLaSucursal(V)
    expect(mockUpdate).not.toHaveBeenCalled()
    expect(mockCancel).not.toHaveBeenCalled()
  })

  it('una pausa anterior con fecha se regresa al reactivar', async () => {
    const anterior = { behavior: 'mark_uncollectible', resumes_at: seg('2027-03-01T00:00:00Z') }
    alta('s_plan', { pause_collection: anterior })
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan').pause_collection).toEqual({ behavior: 'void' })
    sucursal(VenueStatus.ACTIVE)
    await conciliarCobroDeLaSucursal(V)
    expect(enStripe.get('s_plan').pause_collection).toEqual(anterior)
  })

  it('no toca una compra sin su primer pago ni la suscripción de otra sucursal', async () => {
    alta('s_incompleta', { status: 'incomplete' })
    alta('s_ajena', { metadata: { venueId: 'cven000000000000000000002' } })
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    expect(mockUpdate).not.toHaveBeenCalled()
  })

  it('si una falla, las demás se pausan igual y el error se dice', async () => {
    alta('s_1')
    alta('s_2')
    sucursal(VenueStatus.SUSPENDED)
    mockUpdate.mockRejectedValueOnce(new Error('Stripe no contestó'))
    await expect(conciliarCobroDeLaSucursal(V)).rejects.toThrow('Stripe no contestó')
    expect(enStripe.get('s_2').pause_collection).toEqual({ behavior: 'void' })
  })
})

describe('conciliarSinFrenar', () => {
  const HORA = 3_600_000
  /** Una corrida por hora; `falla[i]` dice si en ésa Stripe no contesta. Cada caso usa su sucursal: la cuenta de fallas vive en memoria. */
  const horas = async (venueId: string, falla: boolean[]) => {
    const bueno = mockInventario.getMockImplementation()!
    for (const f of falla) {
      mockInventario.mockImplementation(f ? async () => Promise.reject(new Error('503')) : bueno)
      await expect(conciliarSinFrenar(venueId)).resolves.toBeUndefined()
      jest.setSystemTime(Date.now() + HORA)
    }
  }

  it.each([
    ['una falla suelta tras semanas suspendida no es un caso', 'cven00000000000000000000a', [true], 0],
    ['dos fallas con un acierto en medio, tampoco', 'cven00000000000000000000b', [true, true, false, true, true], 0],
    ['tres fallas seguidas, una por hora: caso de dinero', 'cven00000000000000000000c', [true, true, true], 1],
  ])('nunca lanza; %s', async (_n, venueId, falla, casos) => {
    sucursal(VenueStatus.SUSPENDED, new Date('2026-12-20T17:00:00Z'))
    await horas(venueId, falla)
    expect(mockAbrirCasos).toHaveBeenCalledTimes(casos)
    if (casos) expect(mockAbrirCasos.mock.calls[0][1][0]).toMatchObject({ category: CATEGORIA_SIN_PODER_PAUSAR, venueId })
  })

  it('una falla de cuando ya operaba no cuenta para la siguiente suspensión', async () => {
    const venueId = 'cven00000000000000000000e'
    sucursal(VenueStatus.ACTIVE)
    await horas(venueId, [true]) // falló al reactivar; semanas después la suspenden y falla UNA vez
    jest.setSystemTime(Date.now() + 20 * 24 * HORA)
    sucursal(VenueStatus.SUSPENDED, new Date(Date.now() - 1000))
    await horas(venueId, [true])
    expect(mockAbrirCasos).not.toHaveBeenCalled()
  })

  it('si ya opera no es un caso, aunque falle tres horas', async () => {
    sucursal(VenueStatus.ACTIVE)
    await horas('cven00000000000000000000d', [true, true, true])
    expect(mockAbrirCasos).not.toHaveBeenCalled()
  })
})

describe('barrerCobrosDeSuspendidas', () => {
  it('recupera una reanudación que falló: la marca se busca aunque la sucursal ya opere', async () => {
    alta('s_plan')
    sucursal(VenueStatus.SUSPENDED)
    await conciliarCobroDeLaSucursal(V)
    sucursal(VenueStatus.ACTIVE)
    await barrerCobrosDeSuspendidas()
    expect(enStripe.get('s_plan').pause_collection).toBeNull()
  })

  it('revisa las suspendidas aunque la búsqueda de Stripe falle, y una sucursal que falla no frena a la otra', async () => {
    alta('s_plan')
    sucursal(VenueStatus.SUSPENDED)
    mockSearch.mockImplementation(() => {
      throw new Error('search caído')
    })
    prismaMock.venue.findMany.mockResolvedValueOnce([{ id: 'cven000000000000000000009' }, { id: V }] as never)
    const inventarioBueno = mockInventario.getMockImplementation()!
    mockInventario.mockRejectedValueOnce(new Error('503')).mockImplementation(inventarioBueno)
    await barrerCobrosDeSuspendidas()
    expect(enStripe.get('s_plan').pause_collection).toEqual({ behavior: 'void' })
  })
})
